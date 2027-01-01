'use strict';

const {EventEmitter}=require('node:events');
const {createCursorCache,cursorMessage,readCursor}=require('./cursor-png.cjs');
const {randomUUID} = require('node:crypto');
const {allowed,PORT} = require('./discovery.cjs');
const {HOST_STATS_INTERVAL_MS,sanitizeHostStats,sanitizeControlRtt} = require('./metrics.cjs');
const {resolveFormat,validateFormat,loginFrameUnavailableMessage,isLoginFrameUnavailable}=require('./native-video.cjs');
const {t,translateKnownMessage}=require('../shared/i18n-main.mjs');
const {DISPLAY_SIZES,supportedSize}=require('./host-display.cjs');
const REDIAL_MS=450, MAX_REDIAL_MS=2000;
const HDR_FALLBACK_REASONS=new Set(['mac-virtual','host-sdr']);
// A one-based, paired 60/120 Hz display-mode table shared with the native
// boot service. This sizes the fallback display, never the login video.
const LOGIN_MODES=DISPLAY_SIZES.flatMap(([width,height])=>[60,120].map(fps=>({width,height,fps})));
// Reuse the same append-only mode codes as loginMode. No raw system fields
// are forwarded. One entry per virtual size reports its highest usable Hz.
function usableDisplays(probed) {
  if (!Array.isArray(probed) || probed.length>DISPLAY_SIZES.length) return [];
  const widths=new Set(), codes=[];
  for (const item of probed) {
    const code=1+LOGIN_MODES.findIndex(m=>m.width===item?.width && m.height===item?.height && m.fps===item?.hz);
    if (!code || widths.has(item.width)) return [];
    widths.add(item.width);
    codes.push(code);
  }
  return codes.sort((a,b)=>a-b);
}

function displayChoices(codes,request) {
  if (!Array.isArray(codes) || codes.length>DISPLAY_SIZES.length) throw Error('invalid display list');
  const alternatives=[];
  let previous=0;
  for (const code of codes) {
    if (!Number.isInteger(code) || code<1 || code>LOGIN_MODES.length ||
        Math.ceil(code/2)<=Math.ceil(previous/2)) throw Error('invalid display mode');
    const {width,height,fps}=LOGIN_MODES[code-1];
    alternatives.push({code,width,height,fps:Math.min(request.fps,fps)});
    previous=code;
  }
  if (!alternatives.length || alternatives.some(r=>r.width===request.width &&
      r.height===request.height && r.fps===request.fps)) return;
  const {width,height,fps}=request;
  return {requested:{width,height,fps},alternatives};
}

function quality(q,native=true) {
  if (native!==true) throw Error(t('main.session.nativeOnly'));
  if (!q || !supportedSize(q.width,q.height) ||
      ![30,60,120].includes(q.fps)) throw Error(t('main.session.invalidQuality'));
  if (q.virtual!==undefined && q.virtual!==true)
    throw Error(t('main.session.virtualNeedsNative'));
  if (q.virtualExclusive!==undefined && typeof q.virtualExclusive!=='boolean')
    throw Error(t('main.session.invalidVirtualExclusive'));
  if (q.cursorMode!==undefined && !['local','remote'].includes(q.cursorMode))
    throw Error(t('main.session.invalidCursorMode'));
  if (q.latestFrame!==undefined && typeof q.latestFrame!=='boolean')
    throw Error(t('main.session.invalidLatestFrame'));
  if (q.encoderSlots!==undefined && q.encoderSlots!==1 && q.encoderSlots!==2)
    throw Error(t('main.session.invalidEncoderSlots'));
  if (q.audio!==undefined && typeof q.audio!=='boolean')
    throw Error(t('main.session.invalidAudio'));
  if (q.hdr!==undefined && typeof q.hdr!=='boolean')
    throw Error(t('main.session.invalidHdr'));
  return {width:q.width,height:q.height,fps:q.fps,
    ...(q.fps>=60 && q.latestFrame===true?{latestFrame:true}:{}),
    ...(q.fps>=60 && q.encoderSlots===1?{encoderSlots:1}:{}),
    ...(q.virtual?{virtual:true}:{}),
    ...(q.virtual===true && q.virtualExclusive===true?{virtualExclusive:true}:{}),
    ...(q.cursorMode?{cursorMode:q.cursorMode}:{})};
}

// Retry immediately, while this session still owns its input object. No delayed
// key-up from an old session may affect a newly connected controller.
function releaseOnClose(input, resetFailed) {
  if (!input) return true;
  for (let attempt = resetFailed ? 1 : 0; attempt < 2; attempt++) {
    try {
      if (input.releaseAll() !== false) return true;
    } catch { /* Continue teardown even if a native binding failed. */ }
  }
  return false;
}

function loginVisible(video) {
  try {return video?.loginVisible?.()===true;} catch {return false;}
}

// Capture and native input are capabilities of the current, authenticated host session only.
// A renderer message must carry the local, unguessable session id even after a reconnect.
class Controller extends EventEmitter {
  constructor({pairing, state, update, emit, prepare, onEnd, onPair, native, inspectDisplays, trialAllowed, manualLoginConfirmation=false, canResume=()=>true, isLocal = allowed, now = () => performance.now()}) {
    super();
    for (const type of ['begin','controlRtt','nativeStats','hostStats'])
      this.on(type,payload=>emit(type,payload));
    Object.assign(this,{pairing, state, update, prepare, onEnd, onPair, native, inspectDisplays, canResume, isLocal, now});
    this.trialAllowed=trialAllowed;
    this.manualLoginConfirmation=manualLoginConfirmation===true;
    this.pendingResume=null;
  }
  connect(host,port,q,profileName) {
    if (this.active) throw Error(t('main.session.alreadyConnected'));
    if (!this.native) throw Error(t('main.session.missingNativeVideo'));
    // The first Windows DLL exposed host-only Direct TLS and an inert ur_open.
    // Reject that configuration before dialling or prompting for a new pairing.
    if (this.state.platform==='win32' && this.native.directTlsViewer!==true)
      throw Error(t('main.session.winViewerUnavailable'));
    if (!this.isLocal(host) || !Number.isInteger(port) || port<1024 || port>65535) {
      throw Error(t('main.session.lanOnly'));
    }
    const settings = quality(q,true);
    if (q.audio===false) settings.audio=false;
    if (q.hdr===true) settings.hdr=true;
    let expectedId = this.state.devices.find(d=> d.host === host && d.port === port)?.id;
    if (profileName!==undefined) {
      if (this.state.platform==='win32') throw Error(t('main.session.trialDisabled'));
      if (settings.latestFrame) throw Error(t('main.session.trialNoLatestFrame'));
      if (settings.encoderSlots===1) throw Error(t('main.session.trialNoSingleSlot'));
      if (!this.trialAllowed || !this.native?.trialLib) throw Error(t('main.session.trialDisabled'));
      require('./flash-profile.cjs').profile(profileName);
      const pins=this.pairing.trusted();
      if (pins.length!==1 || pins[0].platform!=='darwin' || !pins[0].id ||
          (expectedId && expectedId!==pins[0].id))
        throw Error(t('main.session.trialPairedMacOnly'));
      expectedId=pins[0].id;
      settings.trial=profileName;
    }
    this.attach(this.pairing.dial({host,port,expectedId}), 'viewer', host, settings,port);
  }
  incoming(session,host) {
    if (!this.state.enabled || this.active || !this.isLocal(host)) return session.close(t('main.session.cannotAcceptNow'));
    this.attach(session,'host',host);
  }
  trustedLoginPeer(peerId,role,platform) {
    try {
      if (typeof this.pairing.trustedLoginPeer==='function')
        return this.pairing.trustedLoginPeer(peerId,role,platform)===true;
      // Windows can have separate, outbound-only pins while SYSTEM hosts.
      // A list of ordinary sharing approvals is insufficient in that mode.
      return this.state.platform!=='win32' && this.pairing.trusted().some(peer=>peer.id===peerId);
    } catch {return false;}
  }
  loginControlState(video) {
    try {
      // Windows can have an old visible present while the new layout is
      // pending. On macOS the ordinary visible path needs just one FFI call.
      if (this.state.platform==='win32' && video?.loginLayoutPending?.()===true) return 'pending';
      if (!loginVisible(video)) {
        if (this.state.platform==='darwin' && video?.loginLayoutPending?.()===true) return 'pending';
        return 'unavailable';
      }
      if (this.state.platform==='win32' && video?.loginCanControl?.()!==true) return 'unavailable';
      return 'visible';
    } catch {return 'unavailable';}
  }
  liveLockedPeer(c) {
    const {link,view}=c;
    return this.active===c && !c.cancelled && this.state.platform==='darwin' &&
      c.manualLogin && this.native?.lockedCapture===true &&
      (view.role==='viewer' || this.state.enabled) && link.ready && link.lockScreen &&
      link.trustedReconnect && link.loginRequired && link.unlockContinuation && !link.firstLogin &&
      view.authentication && !view.firstLogin && link.peer?.platform==='darwin' &&
      !!link.peerId && c.loginPeer===link.peerId && link.peer?.id===link.peerId &&
      this.trustedLoginPeer(link.peerId,view.role,'darwin');
  }
  // Consent belongs to one live, authenticated connection. Operator time
  // is independent of the heartbeat and of the media setup watchdog.
  liveLogin(c) {
    const {link,view}=c;
    try {
      return this.active===c && this.state.session===view && !c.cancelled && !c.waiting &&
        c.manualLogin && c.native && c.mediaReady && c.gotDescription && view.authentication===true &&
        link.ready && link.loginRequired===true && link.trustedReconnect===true &&
        link.nativeVideo===true && link.lockScreen===true && !!c.loginPeer && link.peerId===c.loginPeer &&
        (view.role==='viewer' ? c.requested : view.role==='host' && this.state.enabled && c.offered) &&
        c.loginStarted===view.loginStartedMs &&
        this.trustedLoginPeer(c.loginPeer,view.role,link.peer?.platform);
    } catch {return false;}
  }
  confirmedLogin(c) {
    if (!c.manualLogin) return true;
    // Only the exact, already-confirmed stream may await an independent
    // console transition after its last frame. Never re-enable input here.
    if (c.view.phase==='handoff') return c.handoff?.confirmed===true;
    return c.view.loginControl===true && this.liveLogin(c);
  }
  mayResume(host,handoff) {
    try {
      if (handoff.addresses!==undefined) {
        // Discovery can veto an address change, never redirect a retry.
        if (this.state.devices?.some(d=>d.id===handoff.target
          ? d.host!==host || d.port!==handoff.port : d.host===host && d.port===handoff.port)) return false;
        if (handoff.addresses!==JSON.stringify([...(this.state.addresses||[])].sort())) return false;
      }
      return this.canResume() && this.isLocal(host) &&
        this.trustedLoginPeer(handoff.target,'viewer',handoff.peer?.platform);
    } catch {return false;}
  }
  finish(current,message) {
    if (this.active!==current) return;
    clearTimeout(current.handoff?.deadline);
    clearTimeout(current.handoff?.redial);
    this.active=null;
    this.pendingResume=null;
    delete current.view.hostDesktopState;
    this.state.session=null;
    this.state.error=message;
    this.onEnd(current.view.role);
    this.update();
  }
  attach(link,role,host,settings,port,resume,restart,carried) {
    let requested=settings;
    const winViewer=role==='viewer' && this.state.platform==='win32';
    // A capability belongs only to this authenticated connection. In particular
    // the new desktop host must advertise it again after login.
    const unsupported=()=>{
      if (role!=='viewer') return;
      if (requested.width===3520 && requested.height===1980 && (link.nativeVideo!==true || link.near4k!==true))
        return t('main.session.near4kUnsupported');
    };
    const id=resume?.nextId || randomUUID();
    const view=resume ? {id,role,host,phase:'handoff',authentication:true,peer:resume.peer,
        ...(resume.firstLogin?{firstLogin:true}:{})}
      : {id,role,host,phase:'connecting',peer:{name:host,platform:''}};
    const reconfigured=!!restart;
    const macViewer=role==='viewer' && this.state.platform==='darwin';
    if (macViewer && (restart==='unlock' || resume?.peer?.platform==='darwin'))
      view.desktopTransition='opening';
    const current=this.active={id,link,view,handoff:resume,reconfigured};
    if (carried) {
      current.carried=carried;
      current.video=carried.video;
      if (macViewer) view.keepPicture=true;
    }
    let cursorInterval,cursorAfterInput,sentCursors;
    const syncCursor=()=>this.active===current && link.ready && !current.resetting && !current.cancelled &&
      view.phase==='streaming' && !view.authentication && !current.trial && current.cursorMode==='local';
    const pollCursor=()=>{
      if (!sentCursors || !syncCursor()) return;
      const snapshot=current.video.pollCursor();
      if (!snapshot) return;
      const msg=cursorMessage(snapshot,sentCursors);
      if (link.send(msg)!==false && msg.png) sentCursors?.set(msg.id,snapshot.scale);
    };
    current.stopCursor=()=>{
      clearInterval(cursorInterval);
      clearTimeout(cursorAfterInput);
      sentCursors?.clear();
      sentCursors=cursorInterval=cursorAfterInput=undefined;
    };
    const handlers=[];
    const listen=(name,handler)=>{handlers.push([name,handler]);link.on(name,handler);};
    const retire=()=>{
      current.stopCursor();
      for (const [name,handler] of handlers) link.off(name,handler);
      handlers.length=0;
    };
    const canTrial=(name,selected)=>this.active===current && !!this.native?.trialLib &&
      !view.authentication && this.trialAllowed?.(role,link)===true &&
      require('./flash-profile.cjs').eligible(link,selected,name);
    this.state.session=view;
    this.state.error='';
    const show = (phase,peer=link.peer,code) => {
      if (this.active!==current) return;
      if (phase==='streaming') {
        delete view.desktopTransition;
        delete view.keepPicture;
      }
      Object.assign(view,{phase,peer,code});
      this.update();
      if (role==='host' && syncCursor() && !cursorInterval && current.video?.pollCursor) {
        sentCursors=createCursorCache();
        cursorInterval=setInterval(pollCursor,16);
        cursorInterval.unref?.();
        pollCursor();
      }
    };
    const resetWinVddHdr=()=>{
      if (!current.winVddHdrArmed) return;
      current.winVddHdrArmed=false;
      try { this.native?.winVddSetHdr?.(false); } catch {}
    };
    listen('close',reason=>{
      current.stopCursor();
      if (this.active!==current) return;
      current.waitWake?.(false);
      current.waitWake=null;
      delete view.loginControl;
      delete view.hostDesktopState;
      clearTimeout(current.timeout);
      const released=releaseOnClose(current.input,current.resetFailed);
      if (role==='viewer' && view.authentication && current.video?.loginBlank?.()) current.loginFrameLost=true;
      current.video?.stop();
      resetWinVddHdr();
      if (!released) return this.finish(current,t('main.session.releaseInputFailed'));
      const handoff=current.handoff;
      const initial=current.resume && role==='viewer' && link.peerId && handoff;
      const retry=resume && handoff===resume && !current.cancelled &&
        !link.peerId && (link.connectionRefused===true || link.connectUnavailable===true);
      if (!initial && !retry)
        return this.finish(current,current.loginFrameLost && !current.localStop ? loginFrameUnavailableMessage() :
          current.remoteError || (current.localStop ? '' : reason));
      // Only transport failures before a peer speaks are retryable. A changed
      // pin, an explicit refusal or a re-lock always ends the handoff.
      const pending=this.active={id,link,view,handoff,waiting:true};
      if (initial) {
        this.pendingResume=id;
        handoff.nextId=randomUUID();
        handoff.attempts=0;
        this.onEnd(role,{resuming:true});
      }
      this.update();
      if (this.active!==pending) return;
      const backoff=Math.min(MAX_REDIAL_MS,REDIAL_MS*2**Math.min(3,handoff.attempts));
      handoff.redial=setTimeout(()=>{
        if (this.active!==pending) return;
        if (!this.mayResume(host,handoff))
          return this.finish(pending,t('main.session.autoReconnectCancelled'));
        try {
          handoff.attempts++;
          const next=this.pairing.dial({host,port,expectedId:handoff.target});
          if (this.active!==pending) return next.close();
          this.attach(next,role,host,requested,port,handoff);
        } catch {this.finish(pending,t('main.session.unlockedReconnect'));}
      },backoff);
    });
    listen('pair',({code,peer})=>{
      if (requested?.trial) return link.close(t('main.session.trialNoNewPair'));
      if (resume) return link.close(t('main.session.trustChangedCancelResume'));
      const issue=unsupported();
      if (issue) return link.close(issue);
      show('pairing',peer,code);
      this.onPair(role);
    });
    const authorizeLogin=()=>{
      if (link.trustedReconnect!==true || link.lockScreen!==true || link.nativeVideo!==true) return false;
      if (this.state.platform==='win32' || link.peer?.platform==='win32') {
        const viewer=role==='viewer';
        const windowsSource=viewer ? link.peer?.platform==='win32' : this.state.platform==='win32';
        const source=windowsSource
          ? link.windowsLock===true && !link.firstLogin && (viewer || this.native?.loginHost===true)
          : (viewer ? link.peer?.platform==='darwin' : this.state.platform==='darwin' && !link.firstLogin);
        return source && (!winViewer || this.native?.loginViewer===true) &&
          this.manualLoginConfirmation && typeof this.pairing?.trustedLoginPeer==='function' &&
          !!link.peerId && link.peer?.id===link.peerId && this.trustedLoginPeer(link.peerId,role,link.peer.platform);
      }
      return true;
    };
    const canSuggest=()=>this.active===current && link.ready && view.authentication &&
      link.loginRequired===true && !link.firstLogin && link.displayHints===true &&
      link.independentDisplay===true && authorizeLogin();
    const startDeadline=()=>{
      clearTimeout(current.timeout);
      current.timeout=setTimeout(()=>{
        const received=role==='viewer' && current.gotDescription;
        if (view.authentication) return link.close(role==='viewer' && received ? loginFrameUnavailableMessage() : t('main.session.loginWindowUnavailable'));
        if (current.trial) return link.close(t('main.session.trialNoFirstFrame'));
        link.close(t('main.session.noFirstFrame'));
      },current.trial && !view.authentication ? 85000 : 25000);
    };
    current.askWake=()=>{
      if (this.active!==current || !link.ready || role!=='host' || view.phase!=='negotiating' ||
          current.waitWake || current.gotDescription || this.state.platform!=='darwin' || !this.state.enabled)
        return Promise.resolve(false);
      clearTimeout(current.timeout);
      current.wakeToken=randomUUID();
      return new Promise(resolve=>{
        current.waitWake=resolve;
        if (link.send({type:'wakeRequired',token:current.wakeToken})===false) {
          current.waitWake=null;
          resolve(false);
        }
      });
    };
    const startViewer=()=>{
      if (this.active!==current || !link.ready || role!=='viewer' || current.requested) return;
      if (!this.native || link.nativeVideo!==true)
        return link.close(t('main.session.peerNoNativeVideo'));
      current.native=true;
      if (view.authentication && !authorizeLogin()) return link.close(t('main.session.trustExpired'));
      const issue=unsupported();
      if (issue) return link.close(issue);
      if (requested.virtual && !link.independentDisplay)
        return link.close(t('main.session.peerNoVirtual'));
      current.requested=true;
      if (!view.authentication && requested.latestFrame===true && !requested.trial)
        view.latestFrameRequested=true;
      if (!view.authentication && requested.encoderSlots===1 && !requested.trial)
        view.encoderSlotsRequested=1;
      show('negotiating');
      startDeadline();
      const unified=macViewer && view.authentication && !view.firstLogin && current.manualLogin &&
        link.unlockContinuation && this.native.lockedCapture===true && !requested.trial &&
        (requested.virtual ? link.lockedCapture==='headless' :
          link.lockedCapture==='primary' && !requested.hdr);
      settings=view.authentication
        ? unified ? {width:requested.width,height:requested.height,fps:requested.fps} : {width:1920,height:1080,fps:30}
        : quality(requested,true);
      if (view.authentication || link.peer?.platform!=='win32' ||
          requested.virtual!==true || requested.virtualExclusive!==true) {
        delete settings.virtualExclusive;
      }
      const auth=view.authentication?{authentication:true}:{};
      const fallback={};
      if (unified) {
        current.lockedCapture={route:link.lockedCapture};
        fallback.lockedCapture={latestFrame:requested.latestFrame===true,singleSlot:requested.encoderSlots===1};
      }
      if (view.authentication && requested.virtual===true && link.independentDisplay===true) {
        fallback.loginDisplay=true;
        const {width,height}=requested;
        const fps=requested.fps===120 ? 120 : 60;
        const index=LOGIN_MODES.findIndex(m=>m.width===width && m.height===height && m.fps===fps);
        if (index>=0) fallback.loginMode=index+1;
        else if (view.firstLogin) fallback.loginMode=fps===120 ? 2 : 1;
        else fallback.loginSize={width,height,fps};
      }
      if (!view.authentication && requested.trial!==undefined) {
        if (!canTrial(requested.trial,settings))
          return link.close(t('main.session.trialMac4k120Only'));
        current.trial=requested.trial;
        startDeadline();
      }
      const wantDirectTls=!view.authentication && !current.trial && !carried &&
        (this.native?.directTlsViewer ?? this.native?.directTls)===true &&
        typeof link.directMediaMaterial==='function';
      if (winViewer && !view.authentication && !wantDirectTls) return link.close(t('main.session.winViewerDirectRequired'));
      if (wantDirectTls) current.directTlsRequested=true;
      const wantAudio=!view.authentication && !current.trial && requested.audio!==false &&
        this.native?.audioViewer===true && link.nativeAudio===true;
      if (wantAudio) current.audioRequested=true;
      const wantHdr=!view.authentication && !current.trial && requested.hdr===true &&
        this.native?.hdrViewer===true && link.nativeHdr===true;
      if (wantHdr) current.hdrRequested=true;
      const wantDesktopState=!view.authentication && !current.trial && link.desktopState===true;
      if (wantDesktopState) current.desktopStateNegotiated=true;
      // "metal" is the original native HEVC protocol identifier on both
      // platforms. The local renderer is reported independently in metrics.
      current.reconfigurable=!view.authentication && !current.trial && link.displayRecovery===true;
      const sent=link.send({type:'start',settings,stats:!view.authentication,...auth,...fallback,
        ...(carried?{resumeCapture:true}:{}),
        ...(current.reconfigurable?{displayRecovery:true}:{}),
        ...(current.trial?{trial:current.trial}:{}),video:'metal',
        ...(wantDirectTls?{directTls:true}:{}),
        ...(wantAudio?{audio:true}:{}),
        ...(wantHdr?{hdr:true}:{}),
        ...(wantDesktopState?{desktopState:true}:{})});
      if (sent===false) return link.close(t('main.session.cannotOpenNativeVideo'));
      if (this.active===current) this.emit('begin',{id,role,settings,...auth,native:true});
    };
    const ready=()=>{
      if (this.active!==current) return;
      if (winViewer && this.native?.directTlsViewer!==true)
        return link.close(t('main.session.winViewerUnavailable'));
      if (winViewer && requested?.trial!==undefined) return link.close(t('main.session.trialDisabled'));
      if (requested?.trial && (link.firstLogin || !link.trustedReconnect ||
          !link.independentDisplay || !link.nativeVideo || link.peer?.platform!=='darwin'))
        return link.close(t('main.session.trialMacDesktopOnly'));
      if (link.firstLogin && (role!=='viewer' || !link.loginRequired || !authorizeLogin()))
        return link.close(t('main.session.firstLoginNeedsTrust'));
      if (resume) {
        if (link.peerId!==resume.target || !link.trustedReconnect || !link.nativeVideo ||
            (winViewer && (link.peer?.platform!==resume.peer?.platform || link.peer.id!==resume.target)) ||
            link.loginRequired || !this.mayResume(host,resume))
          return link.close(t('main.session.sessionUnverifiedCancelResume'));
        clearTimeout(resume.deadline);
        current.handoff=null;
        this.pendingResume=null;
        delete view.authentication;
        delete view.firstLogin;
      }
      if (!this.native || link.nativeVideo!==true)
        return link.close(t('main.session.peerNoNativeVideo'));
      current.native=true;
      if (link.loginRequired) {
        if (!authorizeLogin()) return link.close(t('main.session.lockScreenNeedsTrust'));
        const issue=unsupported();
        if (issue) return link.close(issue);
        view.authentication=true;
        if (link.windowsLock===true) view.windowsLock=true;
        if (link.firstLogin===true) view.firstLogin=true;
        if (link.firstLogin===true || link.unlockContinuation===true) {
          current.addresses=JSON.stringify([...(this.state.addresses||[])].sort());
        }
        view.loginStartedMs=Date.now();
        if (this.manualLoginConfirmation) {
          current.manualLogin=true;
          current.loginPeer=link.peerId;
          current.loginStarted=view.loginStartedMs;
          view.loginControl=false;
        }
        if (role==='viewer') current.openLogin=code=>{
          if (code!=null) {
            const option=current.choices?.find(r=>r.code===code);
            if (requested.trial || !option || !canSuggest() || !requested.virtual || link.near4k!==true)
              return link.close(t('main.session.virtualDisplayExpired'));
            requested={...requested,width:option.width,height:option.height,fps:option.fps};
          }
          delete view.displayOptions;
          delete current.choices;
          startViewer();
        };
        show('login');
        // Do not block authentication on a local display query. A new
        // connection always validates the requested mode from scratch.
        if (role==='viewer' && !requested.trial && requested.virtual && canSuggest() && view.phase==='login' && !current.requested) {
          current.queryPending=true;
          link.send({type:'queryDisplays'});
        }
        return;
      }
      if (role==='viewer') startViewer();
      else {
        show('negotiating');
        startDeadline();
        if (!reconfigured) this.onPair(role);
      }
    };
    listen('ready',ready);
    listen('latency',raw=>{
      if (this.active!==current || !link.ready || view.authentication || role!=='viewer') return;
      const ms=sanitizeControlRtt(raw);
      if (ms!==null) this.emit('controlRtt',{id,ms});
    });
    listen('loginMediaEnded',()=>{
      if (this.active!==current) return;
      if (role==='viewer' && view.authentication && !current.mediaReady && current.gotDescription)
        return this.stop(loginFrameUnavailableMessage());
      this.endLoginMedia(role==='viewer' && current.video?.loginBlank?.()===true);
    });
    // Keep the authenticated control link, including a one-time approval.
    // The viewer's acknowledgement drains input sent for the old coordinate
    // space before the host accepts a new start and new media proof.
    const rebuild=token=>{
      if (this.active!==current || !link.ready || !current.reconfigurable || view.authentication ||
          !link.beginDisplayEpoch?.(token)) return this.stop(t('main.session.sessionUnverifiedCancelResume'));
      this.onEnd(role,{resuming:true});
      if (this.active!==current || !link.ready) return;
      if (role==='viewer' && link.send({type:'displayResetAck',token})===false)
        return this.stop(t('main.session.cannotOpenNativeVideo'));
      retire();
      this.attach(link,role,host,requested,port,null,'display');
    };
    // The original control socket remains pinned. The acknowledgement is a
    // barrier on that ordered socket: all earlier input belongs to login.
    // A fresh local id also invalidates pending renderer commands.
    const continueDesktop=offer=>{
      if (this.active!==current || !link.ready || !current.continueUnlock ||
          !current.handoff?.confirmed || current.handoff.target!==link.peerId ||
          view.phase!=='handoff' || !this.isLocal(host) ||
          !this.trustedLoginPeer(link.peerId,role,'darwin') ||
          (role==='host' && !this.state.enabled) || !link.beginUnlockEpoch?.(offer))
        return link.close(t('main.session.cannotVerifyDesktopResume'));
      clearTimeout(current.timeout);
      if (role==='viewer' && link.send({type:'consoleConfirmed',token:offer.token})===false)
        return link.close(t('main.session.cannotConfirmLoginState'));
      if (this.active!==current || !link.ready) return;
      const stream=current.lockedCapture && {...current.lockedCapture,video:current.video};
      this.onEnd(role,{resuming:true,...(stream?{keepDisplay:true}:{})});
      if (this.active!==current || !link.ready) return;
      retire();
      this.attach(link,role,host,requested,port,null,'unlock',stream);
    };
    const pause=()=>{
      if (current.resetting) return;
      current.resetting=true;
      current.stopCursor();
      clearTimeout(current.timeout);
      // Release keys while the original source is still valid on a media
      // interruption. A changed output or console has already frozen input.
      const released=releaseOnClose(current.input,current.resetFailed);
      current.input?.freeze?.();
      if (!released) return this.stop(t('main.session.releaseInputFailed'));
      const video=current.video;
      current.video=null;
      current.input=null;
      delete view.video;
      view.phase='reconfiguring';
      this.update();
      video?.stop();
    };
    current.recoverDisplay=()=>{
      if (this.active!==current || !link.ready || !current.reconfigurable ||
          view.authentication || !(current.mediaReady || (role==='host' && current.offered)) || current.trial) return false;
      if (current.resetting) return true;
      if (role==='host') {
        current.resetToken=randomUUID();
        if (link.send({type:'displayReset',token:current.resetToken})===false) return false;
      } else if (link.send({type:'displayInterrupted'})===false) return false;
      pause();
      return true;
    };
    listen('desktopMediaEnded',()=>{
      if (this.active!==current || !link.ready || current.resetting) return;
      if (!current.mediaReady || !current.recoverDisplay()) this.stop(t('main.mediaTls.interrupted'));
    });
    listen('message',msg=>{
      if (this.active!==current || !link.ready) return;
      if (msg.type==='cursor') {
        if (role==='viewer' && syncCursor()) {
          const cursor=readCursor(msg);
          if (cursor) this.emit('cursor',{id,cursor});
        }
        return;
      }
      if (current.reconfigurable && !view.authentication) {
        if (role==='viewer' && msg.type==='displayReset' && typeof msg.token==='string' &&
            /^[a-f0-9-]{36}$/.test(msg.token)) {
          pause();
          return rebuild(msg.token);
        }
        if (role==='host' && msg.type==='displayResetAck' && current.resetting && msg.token===current.resetToken)
          return rebuild(msg.token);
        if (role==='host' && msg.type==='displayInterrupted' && current.offered) {
          if (!current.recoverDisplay()) this.stop(t('main.mediaTls.interrupted'));
          return;
        }
        if (current.resetting && msg.type!=='failure') return;
      }
      if (role==='viewer' && msg.type==='wakeRequired' && link.peer?.platform==='darwin' &&
          view.phase==='negotiating' && current.requested && !current.gotDescription &&
          typeof msg.token==='string' && /^[a-f0-9-]{36}$/.test(msg.token)) {
        clearTimeout(current.timeout);
        current.acceptWake=()=>{
          if (this.active!==current || !link.ready || view.phase!=='wake' ||
              (view.authentication && !authorizeLogin())) return;
          current.acceptWake=null;
          show('negotiating');
          startDeadline();
          if (link.send({type:'wakeConfirmed',token:msg.token})===false) this.stop(t('main.outputPolicy.sleep'));
        };
        show('wake');
        return;
      }
      if (role==='host' && msg.type==='wakeConfirmed' && current.waitWake && msg.token===current.wakeToken &&
          !current.gotDescription && view.phase==='negotiating') {
        const complete=current.waitWake;
        current.waitWake=current.wakeToken=null;
        startDeadline();
        complete(true);
        return;
      }
      const fail = error=>{
        if (this.active!==current) return;
        link.send({type:'failure',message:error.message});
        link.close(error.message);
      };
      const startMessage=role==='host' && msg.type==='start' && !current.starting;
      const videoMessage=role==='viewer' && msg.type==='videoReady' && current.requested && !current.gotDescription;
      if ((msg.lockedCapture!==undefined && (!startMessage || !view.authentication || view.firstLogin ||
          !current.manualLogin || !this.native?.lockedCapture || !link.unlockContinuation ||
          !['primary','headless'].includes(link.lockedCapture))) ||
          (msg.lockedPort!==undefined && (!videoMessage || !current.lockedCapture ||
            !Number.isInteger(msg.lockedPort) || msg.lockedPort<1024 || msg.lockedPort>65535)) ||
          (videoMessage && current.lockedCapture && msg.lockedPort===undefined) ||
          (msg.resumeCapture!==undefined && (!(startMessage || videoMessage) || !carried || msg.resumeCapture!==true)) ||
          ((startMessage || videoMessage) && carried && (msg.resumeCapture!==true ||
            msg.directTls!==undefined || msg.directPort!==undefined || msg.trial!==undefined)) ||
          (msg.firstDesktopFrame!==undefined && (!current.lockedCapture || msg.type!=='consoleReady' || role!=='viewer')))
        return link.close(t('main.session.loginSurfaceInvalid'));
      if (msg.systemNotice!==undefined && (msg.systemNotice!==true || role!=='viewer' ||
          msg.type!=='videoReady' || !current.requested || current.gotDescription ||
          !current.manualLogin || !view.firstLogin || !view.authentication || msg.authentication!==true ||
          !link.firstLogin || link.peer?.platform!=='darwin' || !authorizeLogin()))
        return link.close(t('main.session.loginSurfaceInvalid'));
      if (msg.trial!==undefined && (view.authentication || link.loginRequired ||
          !['start','videoReady'].includes(msg.type))) return fail(Error(t('main.session.invalidTrialRequest')));
      if (current.trial && msg.type==='input') return link.close(t('main.session.trialNoInput'));
      // Only the desktop host changes capture policy. Older hosts ignore
      // the optional request and leave the confirmation out of videoReady.
      if ((msg.settings?.latestFrame!==undefined && (role!=='host' || msg.type!=='start' ||
            msg.video!=='metal' || view.authentication || link.loginRequired || msg.trial!==undefined ||
            msg.settings.latestFrame!==true || ![60,120].includes(msg.settings.fps))) ||
          (msg.latestFrame!==undefined && (role!=='viewer' || msg.type!=='videoReady' ||
            !current.native || !current.requested || current.gotDescription || current.trial ||
            view.authentication || link.loginRequired || settings?.latestFrame!==true ||
            msg.latestFrame!==true || ![60,120].includes(msg.format?.fps))))
        return fail(Error(t('main.session.unnegotiatedLatestFrame')));
      if ((msg.settings?.encoderSlots!==undefined && (role!=='host' || msg.type!=='start' ||
            msg.video!=='metal' || view.authentication || link.loginRequired || msg.trial!==undefined ||
            msg.settings.encoderSlots!==1 || ![60,120].includes(msg.settings.fps))) ||
          (msg.encoderSlots!==undefined && (role!=='viewer' || msg.type!=='videoReady' ||
            !current.native || !current.requested || current.gotDescription || current.trial ||
            view.authentication || link.loginRequired || settings?.encoderSlots!==1 ||
            msg.encoderSlots!==1 || ![60,120].includes(msg.format?.fps))))
        return fail(Error(t('main.session.unnegotiatedEncoderSlots')));
      if ((msg.directTls!==undefined && (role!=='host' || msg.type!=='start' ||
            msg.video!=='metal' || view.authentication || link.loginRequired ||
            msg.trial!==undefined || msg.directTls!==true)) ||
          (msg.directPort!==undefined && (role!=='viewer' || msg.type!=='videoReady' ||
            !current.native || !current.requested || current.gotDescription || current.trial ||
            view.authentication || link.loginRequired || current.directTlsRequested!==true ||
            !Number.isInteger(msg.directPort) || msg.directPort<1024 || msg.directPort>65535)))
        return fail(Error(t('main.session.unnegotiatedDirectTls')));
      if (msg.settings?.audio!==undefined ||
          (msg.audio!==undefined && (
            role==='host'
              ? (msg.type!=='start' || msg.video!=='metal' || view.authentication ||
                 link.loginRequired || msg.trial!==undefined || msg.audio!==true)
              : (msg.type!=='videoReady' || !current.native || !current.requested ||
                 current.gotDescription || current.trial || view.authentication ||
                 link.loginRequired || current.audioRequested!==true || msg.audio!==true))))
        return fail(Error(t('main.session.unnegotiatedAudio')));
      if (msg.settings?.hdr!==undefined || msg.settings?.hdrFallback!==undefined ||
          (msg.hdr!==undefined && (
            role==='host'
              ? (msg.type!=='start' || msg.video!=='metal' || view.authentication ||
                 link.loginRequired || msg.trial!==undefined || msg.hdr!==true)
              : (msg.type!=='videoReady' || !current.native || !current.requested ||
                 current.gotDescription || current.trial || view.authentication ||
                 link.loginRequired || current.hdrRequested!==true || msg.hdr!==true))) ||
          (msg.hdrFallback!==undefined && (
            role!=='viewer' || msg.type!=='videoReady' || !current.native || !current.requested ||
            current.gotDescription || current.trial || view.authentication ||
            link.loginRequired || current.hdrRequested!==true || msg.hdr===true ||
            !HDR_FALLBACK_REASONS.has(msg.hdrFallback))))
        return fail(Error(t('main.session.unnegotiatedHdr')));
      if (msg.settings?.desktopState!==undefined ||
          (msg.desktopState!==undefined && (
            role!=='host' || msg.type!=='start' || msg.video!=='metal' ||
            view.authentication || link.loginRequired || msg.trial!==undefined ||
            msg.desktopState!==true)))
        return fail(Error(t('main.session.unnegotiatedDesktopState')));
      // Login always has a local pointer. A separate desktop exchange must
      // explicitly confirm which end draws it, including after a handoff.
      if ((msg.settings?.cursorMode!==undefined && (view.authentication || role!=='host' ||
            msg.type!=='start' || msg.video!=='metal')) ||
          (msg.cursorMode!==undefined && (view.authentication || role!=='viewer' ||
            msg.type!=='videoReady' || !current.native || !current.requested ||
            !['local','remote'].includes(msg.cursorMode) || msg.cursorMode!==settings?.cursorMode)))
        return fail(Error(t('main.session.unnegotiatedCursorMode')));
      const hasLoginDisplayOptions=msg.loginDisplay!==undefined || msg.loginMode!==undefined || msg.loginSize!==undefined;
      if ((hasLoginDisplayOptions && (role!=='host' || msg.type!=='start' || !view.authentication || view.phase!=='login' ||
          msg.loginDisplay!==true || link.independentDisplay!==true)) ||
          msg.settings?.loginMode!==undefined || msg.settings?.loginDisplay!==undefined || msg.settings?.loginSize!==undefined)
        return fail(Error(t('main.session.loginDisplayNotAllowed')));
      if (msg.type==='queryDisplays') {
        if (Object.keys(msg).length!==1 || role!=='host' || !canSuggest() || view.phase!=='login' ||
            current.queried || current.starting) return link.close(t('main.session.invalidDisplayQuery'));
        current.queried=true;
        const pending=()=>canSuggest() && view.phase==='login' && !current.starting;
        void Promise.resolve().then(()=>pending()?this.inspectDisplays?.():null)
          .then(usableDisplays).catch(()=>[]).then(modes=>{
            if (pending()) link.send({type:'displayChoices',modes});
          });
        return;
      }
      if (msg.type==='displayChoices') {
        if (role!=='viewer' || !canSuggest() || !current.queryPending || !requested.virtual ||
            Object.keys(msg).length!==2) return link.close(t('main.session.invalidDisplayChoices'));
        current.queryPending=false;
        // A quick confirmation can race the single host reply. Do not
        // change the chosen mode, restart the deadline or touch the stream.
        if (current.requested || view.phase!=='login') return;
        let options;
        try { options=displayChoices(msg.modes,requested); }
        catch { return link.close(t('main.session.invalidDisplayChoices')); }
        if (options) {
          current.choices=options.alternatives.map(item=>({...item}));
          view.displayOptions=options;
          this.update();
        }
        return;
      }
      if (msg.type==='failure') {
        if (typeof msg.message==='string') {
          const raw=msg.message.slice(0,160);
          current.remoteError=t('session.peerErrorPrefix')+translateKnownMessage(raw);
        }
        return link.close(t('main.session.peerCannotEstablish'));
      }
      if (role==='viewer' && view.authentication && msg.type==='consoleReady' &&
          current.mediaReady && (view.phase==='streaming' || view.phase==='handoff') && authorizeLogin()) {
        if (!this.confirmedLogin(current)) return this.stop(t('main.session.loginUnconfirmed'));
        current.loginFrameLost=false;
        this.endLoginMedia();
        if (this.active!==current || !link.ready) return;
        const handoff=current.handoff;
        handoff.firstLogin=!!view.firstLogin;
        handoff.port=port;
        handoff.addresses=current.addresses??JSON.stringify([...(this.state.addresses||[])].sort());
        if (!this.mayResume(host,handoff)) return link.close(t('main.session.cannotVerifyDesktopResume'));
        if (current.continueUnlock || msg.desktop!==undefined) {
          if (!current.continueUnlock || !msg.desktop || Object.keys(msg).length!==(current.lockedCapture?3:2))
            return link.close(t('main.session.cannotVerifyDesktopResume'));
          if (current.lockedCapture) {
            if (!Number.isSafeInteger(msg.firstDesktopFrame) || msg.firstDesktopFrame<2)
              return link.close(t('main.session.cannotVerifyDesktopResume'));
            current.lockedCapture.first=msg.firstDesktopFrame;
          }
          return continueDesktop(msg.desktop);
        }
        if (link.send({type:'consoleConfirmed'})===false) return link.close(t('main.session.cannotConfirmLoginState'));
        current.resume=true;
        current.localStop=true;
        return link.close();
      }
      if (view.authentication && view.phase==='handoff') {
        if (role==='host' && current.consoleAnnounced && msg.type==='consoleConfirmed') {
          if (!current.continueUnlock) return this.stop();
          if (!current.unlockOffer || Object.keys(msg).length!==2 || msg.token!==current.unlockOffer.token)
            return link.close(t('main.session.cannotVerifyDesktopResume'));
          return continueDesktop(current.unlockOffer);
        }
        return; // Discard in-flight input and media messages from the old surface.
      }
      if (msg.type==='captureArmed') {
        if (role!=='host' || !carried || view.authentication || view.phase!=='negotiating' ||
            Object.keys(msg).length!==2 || msg.first!==carried.first || !current.armDesktop ||
            !this.state.enabled || !this.trustedLoginPeer(link.peerId,'host','darwin'))
          return link.close(t('main.session.cannotVerifyDesktopResume'));
        const arm=current.armDesktop;
        current.armDesktop=null;
        try {arm();} catch (error) {fail(error);}
        return;
      }
      const syncHostDesktopState=()=>{
        if (this.active!==current || !link.ready || role!=='host' || view.authentication ||
            current.trial || !current.desktopStateNegotiated || view.phase!=='streaming') return;
        const next=current.hostDesktopStateDesired==='uacBlocked' ? 'uacBlocked' : 'normal';
        if (next===current.hostDesktopStateSent) return;
        current.hostDesktopStateSent=next;
        link.send({type:'hostDesktopState',state:next});
      };
      const startNative=(format,display,cursorMode,latestFrame,encoderSlots,directTls,directPort,audio,hdr)=>{
        current.cursorMode=role==='host'?cursorMode:view.video?.cursorMode;
        const alive=()=>this.active===current && link.ready && !current.resetting;
        const hostPlatform=this.state?.platform || process.platform;
        const makeOptions=extra=>({role,format,
          ...(latestFrame?{latestFrame:true}:{}),
          ...(encoderSlots===1?{encoderSlots:1}:{}),
          ...(audio===true && !view.authentication && !current.trial?{audio:true}:{}),
          ...(hdr===true && !view.authentication && !current.trial?{hdr:true}:{}),
          ...(role==='host' && !view.authentication && cursorMode==='local'?{localCursor:true}:{}),
          ...(role==='host' && !view.authentication && !current.trial && hostPlatform==='win32' ? {
            onDesktopState:code=>{
              if (!alive() || view.authentication || current.trial) return;
              current.hostDesktopStateDesired=code===1 ? 'uacBlocked' : 'normal';
              syncHostDesktopState();
            }
          } : {}),
          displayId:display?.id,sourceHz:display?.displayFrequency,authentication:!!view.authentication,
          ...extra,
          onError:error=>{
            if (!alive()) return;
            if (current.lockedCapture) return this.stop(error.message);
            if (!view.authentication && current.mediaReady && [-1,-2].includes(error?.nativeStatus) &&
                current.recoverDisplay()) return;
            if (role==='viewer' && view.authentication && isLoginFrameUnavailable(error)) {
              if (!current.mediaReady) return this.stop(loginFrameUnavailableMessage());
              return this.endLoginMedia(true);
            }
            if (view.authentication && current.mediaReady) this.endLoginMedia();
            else fail(error);
          },
          onReady:()=>{
            if (!alive() || current.mediaReady || view.phase!=='negotiating') return;
            if (view.authentication && !loginVisible(current.video))
              return this.stop(loginFrameUnavailableMessage());
            current.mediaReady=true;
            if (role==='viewer' && !view.authentication && !current.trial) link.sampleDesktopRtt?.();
            if (current.manualLogin) {
              if (!this.liveLogin(current)) return this.stop(t('main.session.loginAuthExpired'));
              // The preview is ready. Human confirmation has no timer.
              clearTimeout(current.timeout);
            } else if (role==='viewer' && link.send({type:'watching'})===false) {
              return link.close(t('main.session.cannotOpenNativeVideo'));
            }
            if (role==='viewer' || current.watching) {
              clearTimeout(current.timeout);
              show('streaming');
              syncHostDesktopState();
            }
          },
          onSample:sample=>{
            if (!alive() || view.authentication || view.phase!=='streaming') return;
            if (role==='host') this.command(id,'hostStats',sample);
            else this.emit('nativeStats',{id,sample});
          }});
        if (carried) {
          const arm=()=>{
            if (!alive() || !carried.video?.resumeDesktop?.(carried.first,makeOptions({})))
              throw Error(t('main.session.cannotVerifyDesktopResume'));
          };
          // The viewer starts expecting the next sequence before the host
          // enables desktop capture. No new TLS or codec is created here.
          if (role==='host') current.armDesktop=arm;
          else {
            arm();
            if (link.send({type:'captureArmed',first:carried.first})===false)
              throw Error(t('main.session.cannotConfirmLoginState'));
          }
          return;
        }
        if (current.lockedCapture) {
          if (!view.authentication || !authorizeLogin() || !this.liveLockedPeer(current))
            throw Error(t('main.session.loginAuthExpired'));
          const credentials=link.lockedMediaMaterial?.();
          if (!credentials) throw Error(t('main.session.missingDirectCredentials'));
          const capture=current.lockedCapture;
          capture.display=display;
          current.video=this.native(makeOptions({directTls:credentials,directPort,lockedCapture:capture}));
          return current.video?.directPort;
        }
        if (directTls) {
          current.video=this.native(makeOptions({directTls,...(directPort?{directPort}:{})}));
          return current.video?.directPort;
        }
        if (view.authentication && !authorizeLogin()) throw Error(t('main.session.trustExpired'));
        const opened=link.openVideo(socket=>{
          if (!alive()) return socket.destroy();
          if (view.authentication && !authorizeLogin()) {
            socket.destroy();
            return link.close(t('main.session.trustExpired'));
          }
          try {
            const options=makeOptions({socket});
            if (current.trial) {
              const authorized=()=>alive() && !view.authentication && !link.loginRequired &&
                this.trialAllowed?.(role,link)===true;
              current.video=require('./flash-profile.cjs').openTrials({
                role,profileName:current.trial,native:this.native,options,authorized,
                onPhase:stage=>{
                  if (!authorized()) return;
                  view.trial=stage;
                  if (view.video) view.video.fps=stage.fps;
                  this.update();
                },
                onComplete:()=>{if (alive()) this.stop();}
              });
            } else current.video=this.native(options);
          } catch (error) { fail(error); }
        });
        if (!opened) throw Error(t('main.session.cannotOpenNativeVideo'));
      };
      if (role==='viewer' && current.native && current.requested && msg.type==='videoReady' && !current.gotDescription) {
        try {
          if (msg.trial!==current.trial || (current.trial && (!canTrial(current.trial,settings) ||
              msg.cursorMode!=='local'))) throw Error(t('main.session.trialProfileMismatch'));
          if ((msg.authentication===true)!==!!view.authentication || (msg.virtual===true)!==!!settings.virtual)
            throw Error(t('main.session.displayTypeMismatch'));
          const format=validateFormat(settings,msg.format);
          if (msg.systemNotice===true) view.systemNotice=true;
          if (view.authentication && !current.lockedCapture && format.kbps!==40000)
            throw Error(t('main.nativeVideo.invalidLoginParams'));
          if (current.lockedCapture?.route==='headless' &&
              (format.width!==settings.width || format.height!==settings.height || format.fps!==settings.fps))
            throw Error(t('main.session.virtualModeNotAppliedViewer'));
          if (settings.virtual && (format.width!==settings.width || format.height!==settings.height || format.fps!==settings.fps))
            throw Error(t('main.session.virtualModeNotAppliedViewer'));
          current.gotDescription=true;
          const directPort=msg.directPort??msg.lockedPort;
          if (winViewer && !view.authentication && directPort===undefined)
            throw Error(t('main.session.winViewerDirectRequired'));
          let directMaterial;
          if (msg.directPort!==undefined) {
            directMaterial=link.directMediaMaterial?.();
            if (!directMaterial) throw Error(t('main.session.missingDirectCredentials'));
          }
          const audio=msg.audio===true && current.audioRequested===true &&
            !view.authentication && !current.trial;
          const hdr=msg.hdr===true && current.hdrRequested===true &&
            !view.authentication && !current.trial;
          let hdrNoticeCode='';
          if (!view.authentication && !current.trial && requested.hdr===true && !hdr) {
            if (msg.hdrFallback==='mac-virtual' ||
                (link.peer?.platform==='darwin' && settings.virtual===true)) {
              hdrNoticeCode='mac-virtual';
            } else if (msg.hdrFallback==='host-sdr' ||
                (this.native?.hdrViewer===true && !link.nativeHdr) ||
                current.hdrRequested===true) {
              hdrNoticeCode='host-sdr';
            }
          }
          view.video={width:format.width,height:format.height,fps:format.fps,
            ...(settings.virtual?{virtual:true}:{}),
            ...(msg.latestFrame?{latestFrame:true}:{}),
            ...(msg.encoderSlots===1?{encoderSlots:1}:{}),
            ...((msg.directPort!==undefined || carried)?{directTls:true}:{}),
            ...(audio?{audio:true}:{}),
            ...(hdr?{hdr:true}:{}),
            ...(msg.cursorMode?{cursorMode:msg.cursorMode}:{})};
          if (hdrNoticeCode) {
            view.hdrNoticeCode=hdrNoticeCode;
            view.hdrNotice=hdrNoticeCode==='mac-virtual'
              ? t('main.session.hdrNoticeMacVirtual')
              : t('main.session.hdrNoticeHostSdr');
          } else {
            delete view.hdrNoticeCode;
            delete view.hdrNotice;
          }
          if (audio) {
            view.audioMuted=false;
            view.audioVolume=1;
          }
          startNative(format,undefined,undefined,undefined,undefined,directMaterial,directPort,audio,hdr);
        } catch (error) { fail(error); }
        return;
      }
      if (role==='host' && msg.type==='start' && !current.starting) {
        current.starting=true;
        current.reconfigurable=!view.authentication && !msg.trial && link.displayRecovery===true && msg.displayRecovery===true;
        current.statsRequested=!view.authentication && msg.stats===true;
        if (!!view.authentication!==(msg.authentication===true)) return fail(Error(t('main.session.recheckSystemState')));
        let loginMode;
        if (msg.loginSize!==undefined) {
          const size=msg.loginSize;
          if (msg.loginMode!==undefined || !size || typeof size!=='object' || Object.keys(size).length!==3 ||
              !supportedSize(size.width,size.height) || ![60,120].includes(size.fps))
            return fail(Error(t('main.session.invalidLoginDisplayMode')));
          loginMode={width:size.width,height:size.height,fps:size.fps};
        } else if (hasLoginDisplayOptions) {
          const code=msg.loginMode===undefined ? 1 : msg.loginMode;
          if (!Number.isInteger(code) || code<1 || code>LOGIN_MODES.length)
            return fail(Error(t('main.session.invalidLoginDisplayMode')));
          loginMode={...LOGIN_MODES[code-1]};
        }
        if (view.authentication) {
          if (!authorizeLogin() || msg.video!=='metal' || msg.settings?.virtual) {
            return fail(Error(t('main.session.cannotCreateLoginSession')));
          }
          if (msg.lockedCapture!==undefined) {
            const opts=msg.lockedCapture;
            const q=msg.settings;
            const headless=link.lockedCapture==='headless';
            if (!opts || typeof opts!=='object' || Object.keys(opts).length!==2 ||
                typeof opts.latestFrame!=='boolean' || typeof opts.singleSlot!=='boolean' ||
                !q || Object.keys(q).length!==3 || (q.fps===30 && (opts.latestFrame || opts.singleSlot)) ||
                headless!==!!loginMode || (headless && (loginMode.width!==q.width ||
                  loginMode.height!==q.height || loginMode.fps!==Math.max(60,q.fps))) ||
                !this.liveLockedPeer(current)) return fail(Error(t('main.session.cannotCreateLoginSession')));
            current.lockedCapture={route:link.lockedCapture,
              latestFrame:opts.latestFrame && this.native.latestFrame===true,
              encoderSlots:opts.singleSlot && this.native.singleSlotEncoder===true ? 1 : undefined};
          } else if (msg.settings?.width!==1920 || msg.settings?.height!==1080 || msg.settings?.fps!==30) {
            return fail(Error(t('main.session.cannotCreateLoginSession')));
          }
          show('negotiating');
          startDeadline();
        }
        if (msg.video!=='metal' || link.nativeVideo!==true || !this.native)
          return fail(Error(t('main.session.nativeOnlyRejectFallback')));
        Promise.resolve().then(async()=>{
          current.native=true;
          const settings=quality(msg.settings,true);
          if (this.active!==current) return;
          if (msg.trial!==undefined) {
            if (!canTrial(msg.trial,settings) || this.native.localCursor!==true)
              throw Error(t('main.session.cannotJoinTrial'));
            current.trial=msg.trial;
            startDeadline();
          }
          if (settings.virtual && !link.independentDisplay) throw Error(t('main.session.virtualNotNegotiated'));
          current.desktopStateNegotiated=msg.desktopState===true && !view.authentication && !current.trial;
          current.hostDesktopStateSent='normal';
          current.hostDesktopStateDesired='normal';
          const hostPlatform=this.state?.platform || process.platform;
          const wantHostHdr=msg.hdr===true && !view.authentication && !current.trial;
          let useHdr=false, hdrFallback='';
          if (wantHostHdr) {
            if (this.native.hdrHost!==true) {
              hdrFallback='host-sdr';
            } else if (hostPlatform==='darwin') {
              if (settings.virtual===true) hdrFallback='mac-virtual';
            } else if (hostPlatform==='win32' && settings.virtual===true) {
              if (this.native.winHdrSupported?.(true,0)===true &&
                  this.native.winVddSetHdr?.(true)===true) {
                current.winVddHdrArmed=true;
              } else {
                hdrFallback='host-sdr';
              }
            }
          }
          // The host must verify an empty console locally. Asking for an
          // independent desktop never grants permission to wake a monitor.
          const source=await this.prepare(true,settings,!!view.authentication,!!loginMode,loginMode);
          if (this.active!==current) {
            resetWinVddHdr();
            return;
          }
          current.input=source.input;
          current.displayChanged=source.displayChanged;
          const format=resolveFormat(settings,source.display);
          if (current.lockedCapture?.route==='headless' && (format.width!==settings.width ||
              format.height!==settings.height || format.fps!==settings.fps))
            throw Error(t('main.session.virtualModeNotAppliedHost'));
          if (settings.virtual) {
            if (!source.virtual || format.width!==settings.width || format.height!==settings.height || format.fps!==settings.fps)
              throw Error(t('main.session.virtualModeNotAppliedHost'));
          }
          if (wantHostHdr && !hdrFallback) {
            if (hostPlatform==='darwin') {
              if (this.native.displayHdr?.(source.display?.id)===true) useHdr=true;
              else hdrFallback='host-sdr';
            } else if (hostPlatform==='win32') {
              if (this.native.winHdrSupported?.(false,source.display?.id ?? 0)===true) {
                useHdr=true;
              } else {
                resetWinVddHdr();
                hdrFallback='host-sdr';
              }
            } else {
              hdrFallback='host-sdr';
            }
          }
          if (settings.virtual || useHdr) {
            view.video={width:format.width,height:format.height,fps:format.fps,
              ...(settings.virtual?{virtual:true}:{}),
              ...(useHdr?{hdr:true}:{})};
          }
          current.gotDescription=current.offered=true;
          const cursorMode=!view.authentication && this.native.localCursor===true ? settings.cursorMode : undefined;
          const latestFrame=settings.latestFrame===true && this.native.latestFrame===true &&
            !view.authentication && !current.trial && [60,120].includes(format.fps);
          const encoderSlots=settings.encoderSlots===1 && this.native.singleSlotEncoder===true &&
            !view.authentication && !current.trial && [60,120].includes(format.fps) ? 1 : undefined;
          const directMaterial=msg.directTls===true &&
            (this.native.directTlsHost ?? this.native.directTls)===true &&
            !view.authentication && !current.trial && typeof link.directMediaMaterial==='function'
            ? link.directMediaMaterial() : null;
          const audio=msg.audio===true && this.native.audioHost===true &&
            !view.authentication && !current.trial;
          const directPort=startNative(format,source.display,cursorMode,latestFrame,encoderSlots,directMaterial,undefined,audio,useHdr);
          if ((directMaterial || current.lockedCapture) && (!Number.isInteger(directPort) || directPort<1024 || directPort>65535))
            throw Error(t('main.session.invalidDirectPort'));
          if (this.active!==current || !link.ready) return;
          const sent=link.send({type:'videoReady',format,...(settings.virtual?{virtual:true}:{}),
            ...(current.lockedCapture?{lockedPort:directPort}:{}),
            ...(carried?{resumeCapture:true}:{}),
            ...(latestFrame?{latestFrame:true}:{}),
            ...(encoderSlots===1?{encoderSlots:1}:{}),
            ...(directMaterial?{directPort}:{}),
            ...(audio?{audio:true}:{}),
            ...(useHdr?{hdr:true}:{}),
            ...(hdrFallback?{hdrFallback}:{}),
            ...(current.trial?{trial:current.trial}:{}),
            ...(cursorMode?{cursorMode}:{}),
            ...(view.authentication?{authentication:true}:{})});
          if (sent===false) link.close(t('main.session.cannotOpenNativeVideo'));
        }).catch(error=>{resetWinVddHdr();fail(error);});
        return;
      }
      if (role==='host' && view.phase==='negotiating' && msg.type==='watching' && current.input && current.gotDescription && current.offered) {
        if (current.watching) return link.close(t('main.session.duplicateReady'));
        if (current.manualLogin) {
          const continuation=msg.unlockContinuation===true && link.unlockContinuation===true &&
            !link.firstLogin && link.peer?.platform==='darwin';
          if (current.confirming || (current.lockedCapture && !continuation) ||
              Object.keys(msg).length!==(continuation?3:2) || msg.loginControl!==true ||
              !this.liveLogin(current) || !loginVisible(current.video))
            return link.close(t('main.session.loginSurfaceUnconfirmed'));
          current.confirming=true;
          let confirmed=false;
          try {confirmed=current.video.confirmLoginSurface()===true;} catch {}
          if (!confirmed || view.phase!=='negotiating' || !this.liveLogin(current) || !loginVisible(current.video))
            return link.close(t('main.session.loginSurfaceInvalid'));
          current.continueUnlock=continuation;
          view.loginControl=true;
        }
        current.watching=true;
        if (current.mediaReady) {clearTimeout(current.timeout);show('streaming');syncHostDesktopState();}
        return;
      }
      if (role==='host' && msg.type==='input' && current.manualLogin) {
        if (!current.watching || view.loginControl!==true) return;
        if (!this.liveLogin(current)) return this.stop(t('main.session.loginAuthExpired'));
      }
      if (role==='host' && msg.type==='input' && current.watching && !current.mediaReady) return;
      if (role==='host' && msg.type==='input' && view.phase==='streaming' && current.input && this.state.enabled) {
        try {
          if (view.authentication && msg.event?.type!=='reset' && !loginVisible(current.video)) {
            this.endLoginMedia();
            return;
          }
          const accepted=current.input.handle(msg.event);
          if (cursorInterval && !cursorAfterInput && accepted!==false &&
              (msg.event?.type==='move' || msg.event?.type==='button')) {
            cursorAfterInput=setTimeout(()=>{cursorAfterInput=undefined;pollCursor();},4);
            cursorAfterInput.unref?.();
          }
          if (!view.authentication && accepted===true && msg.event?.type!=='reset' && current.native && msg.mark) {
            current.video?.input?.(msg.mark);
          }
          if (accepted === false && msg.event?.type === 'reset') {
            current.resetFailed = true;
            fail(Error(t('main.session.resetInputFailed')));
          }
        } catch (err) {
          if (view.authentication) this.endLoginMedia();
          else {
            // An input turn can observe a hot plug before Electron's event.
            // Drop that event and recover only a verified topology change.
            let changed=false;
            try {changed=current.displayChanged?.()===true;} catch {}
            if (!changed || !current.recoverDisplay()) fail(err);
          }
        }
        return;
      }
      if (msg.type==='hostDesktopState') {
        if (role!=='viewer' || view.authentication || current.trial ||
            !current.desktopStateNegotiated || view.phase!=='streaming' ||
            Object.keys(msg).length!==2 ||
            (msg.state!=='uacBlocked' && msg.state!=='normal')) {
          return link.close(t('main.session.invalidMessage'));
        }
        if (msg.state==='uacBlocked') {
          // Release any keys or buttons held before the inaccessible desktop.
          // The service's interactive secure desktop uses the normal state.
          const reset=view.hostDesktopState!=='uacBlocked';
          view.hostDesktopState='uacBlocked';
          if (reset && link.send({type:'input',event:{type:'reset'}})===false)
            return link.close(t('main.session.resetInputFailed'));
        } else delete view.hostDesktopState;
        this.update();
        return;
      }
      if (role==='viewer' && msg.type==='hostStats') {
        if (view.authentication || view.phase!=='streaming') return;
        const sample=sanitizeHostStats(msg.sample);
        if (!sample) return;
        const t=this.now();
        if (current.lastHostStats!=null && t-current.lastHostStats<HOST_STATS_INTERVAL_MS) return;
        current.lastHostStats=t;
        this.emit('hostStats',{id,sample});
        return;
      }
      link.close(t('main.session.invalidMessage'));
    });
    if (reconfigured) ready();
    else this.update();
  }
  recoverDisplay() {
    return this.active?.recoverDisplay?.()===true;
  }
  command(id,action,payload) {
    const c=this.active;
    if (!c || id!==c.id) return;
    const {view,link} = c;
    if (action==='approve' && view.phase==='pairing' && link.approve(payload===true)) {
      view.phase='waiting'; this.update(); return;
    }
    if (!link.ready || view.phase==='handoff' || c.resetting) return;
    if (action==='wakeDisplay' && payload===null && view.role==='viewer' && view.phase==='wake') {
      c.acceptWake?.();return;
    }
    if (action==='openLogin' && view.authentication && view.phase==='login' && view.role==='viewer') {
      c.openLogin?.(payload); return;
    }
    if (action==='confirmLoginSurface') {
      if (!c.manualLogin || payload!==null || view.role!=='viewer' || view.phase!=='streaming' ||
          c.confirming || view.loginControl===true) return;
      if (!this.liveLogin(c)) return this.stop(loginFrameUnavailableMessage());
      const surface=this.loginControlState(c.video);
      if (surface==='pending') return this.update(); // Require a fresh click after the redraw.
      if (surface!=='visible') return this.stop(loginFrameUnavailableMessage());
      c.confirming=true;
      let sent=false;
      c.continueUnlock=link.unlockContinuation===true && !link.firstLogin &&
        this.state.platform==='darwin' && link.peer?.platform==='darwin';
      try {sent=link.send({type:'watching',loginControl:true,...(c.continueUnlock?{unlockContinuation:true}:{})})!==false;} catch {}
      if (this.active!==c) return;
      if (!sent || view.phase!=='streaming' || !this.liveLogin(c) || this.loginControlState(c.video)!=='visible')
        return this.stop(t('main.session.loginSurfaceConfirmFailed'));
      view.loginControl=true;
      this.update();
      return;
    }
    if (view.role==='host' && action==='hostStats' && view.phase==='streaming' && c.statsRequested && this.state.enabled) {
      const sample=sanitizeHostStats(payload);
      if (!sample) return;
      const t=this.now();
      if (c.lastHostStatsSent!=null && t-c.lastHostStatsSent<HOST_STATS_INTERVAL_MS) return;
      c.lastHostStatsSent=t;
      // Generate a per-session ordinal here. The renderer cannot choose a
      // sequence number, and host clocks never cross the wire.
      sample.hostSampleId=c.hostSampleId=(c.hostSampleId??0)+1;
      link.send({type:'hostStats',sample});
    }
    if (action==='failure') {
      const message=String(payload).slice(0,160);
      link.send({type:'failure',message});
      link.close(message);
    }
    if (view.role!=='viewer') return;
    if (view.phase==='streaming' && c.native) {
      if (action==='layout') c.video?.layout(payload,this.state.fullscreen===true && !view.authentication);
      if (action==='displaySync' && !view.authentication && typeof payload==='boolean') c.video?.sync(payload);
      if (action==='setAudio' && !view.authentication && !c.trial && view.video?.audio===true &&
          payload && typeof payload==='object' && !Array.isArray(payload) && typeof payload.enabled==='boolean') {
        const volume=payload.volume===undefined ? (view.audioVolume ?? 1)
          : (typeof payload.volume==='number' && Number.isFinite(payload.volume) &&
             payload.volume>=0 && payload.volume<=1 ? payload.volume : null);
        if (volume===null) return;
        if (c.video?.setAudio?.(payload.enabled,volume)!==true) return;
        view.audioMuted=!payload.enabled;
        view.audioVolume=volume;
        this.update();
      }
    }
    if (action==='input' && view.phase==='streaming') {
      if (c.trial) return;
      if (view.hostDesktopState==='uacBlocked' && payload?.type!=='reset') return;
      if (view.authentication) {
        if (c.manualLogin && view.loginControl!==true) return;
        if (c.manualLogin && !this.liveLogin(c)) return this.stop(t('main.session.loginAuthExpired'));
        // A reset contains no user data and may be needed after focus loss.
        // Never forward renderer-supplied fields on this privileged path.
        if (payload?.type==='reset') return link.send({type:'input',event:{type:'reset'}});
        // Local occlusion or a fullscreen move is not a lost remote frame.
        // Release held controls once. Never queue events for later playback.
        const surface=c.mediaReady ? this.loginControlState(c.video) : 'unavailable';
        if (surface==='pending') {
          if (c.loginInputPaused) return;
          c.loginInputPaused=true;
          let sent=false;
          try {sent=link.send({type:'input',event:{type:'reset'}})!==false;} catch {}
          if (!sent && this.active===c) this.stop(t('main.session.resetInputFailed'));
          return;
        }
        c.loginInputPaused=false;
        if (surface!=='visible') return this.endLoginMedia(true);
        return link.send({type:'input',event:payload});
      }
      const mark=c.native && payload?.type!=='reset' && c.video?.input?.();
      link.send({type:'input',event:payload,...(mark ? {mark} : {})});
    }
  }
  endLoginMedia(frameLost=false) {
    const c=this.active;
    if (!c?.view.authentication || c.view.phase==='handoff') return;
    if (c.view.phase!=='streaming') return this.stop(t('main.session.loginWindowClosed'));
    if (!this.confirmedLogin(c)) return this.stop(frameLost ? loginFrameUnavailableMessage() : t('main.session.loginUnconfirmed'));
    delete c.view.loginControl;
    c.view.phase='handoff';
    if (c.view.role==='viewer' && this.state.platform==='darwin' && c.view.peer?.platform==='darwin')
      c.view.desktopTransition='verifying';
    if (c.lockedCapture) {
      if (frameLost && c.view.role==='viewer') return this.stop(loginFrameUnavailableMessage());
      if (frameLost || !c.continueUnlock || !this.liveLockedPeer(c))
        return this.stop(t('main.session.cannotVerifyDesktopResume'));
      if (c.view.role==='host') {
        const first=c.video?.holdForUnlock?.();
        if (!Number.isSafeInteger(first) || first<2) return this.stop(t('main.session.cannotVerifyDesktopResume'));
        c.lockedCapture.first=first;
      } else c.view.keepPicture=true;
    }
    if (frameLost && c.view.role==='viewer') {
      c.loginFrameLost=true;
      // Drop all input before releasing pending keys. If a login transition
      // caused the loss, only consoleReady on this trusted link may resume.
      let released=false;
      try {released=c.link.ready && c.link.send({type:'input',event:{type:'reset'}})!==false;} catch {}
      if (this.active!==c) return;
      if (!released) return this.stop(loginFrameUnavailableMessage());
    }
    delete c.view.video;
    delete c.view.loginStartedMs;
    if (!releaseOnClose(c.input,c.resetFailed)) return this.stop(t('main.session.loginInputReleaseFailed'));
    c.input=null;
    if (!c.lockedCapture) {
      const video=c.video;
      c.video=null;
      video?.stop();
    }
    if (this.active!==c) return;
    // Losing video alone never proves a successful sign-in.
    c.handoff={target:c.link.peerId,peer:c.view.peer,...(c.manualLogin?{confirmed:true}:{})};
    // Only the trusted consoleReady event can begin redial. While waiting,
    // keep observing the original link and let either side cancel.
    this.update();
  }
  consoleReady() {
    const c=this.active;
    if (!c?.view.authentication || c.view.role!=='host' || c.consoleAnnounced) return;
    if (!this.confirmedLogin(c) || !c.link.ready || !c.link.trustedReconnect || !c.mediaReady ||
        !['streaming','handoff'].includes(c.view.phase)) return this.stop();
    c.consoleAnnounced=true;
    this.endLoginMedia();
    if (this.active!==c || !c.link.ready) return;
    if (c.continueUnlock) {
      c.unlockOffer=c.link.offerUnlockedDesktop?.();
      if (!c.unlockOffer) return this.stop(t('main.session.cannotVerifyDesktopResume'));
      c.timeout=setTimeout(()=>{
        if (this.active===c) this.stop(t('main.session.cannotConfirmLoginState'));
      },10000);
    }
    if (c.link.send({type:'consoleReady',...(c.unlockOffer?{desktop:c.unlockOffer}:{}),
        ...(c.lockedCapture?{firstDesktopFrame:c.lockedCapture.first}:{})})===false) this.stop();
  }
  cancel(id) {
    if (id && (this.active?.id===id || this.pendingResume===id)) this.stop();
  }
  stop(message='') {
    if (this.active?.waiting) return this.finish(this.active,message);
    if (this.active) {
      delete this.active.view.loginControl;
      delete this.active.view.hostDesktopState;
      this.active.resume=false;
      this.active.cancelled=true;
      this.active.stopCursor?.();
      this.active.localStop=!message;
      this.active.link.close(message);
    }
  }
}
module.exports={Controller,quality,PORT};
