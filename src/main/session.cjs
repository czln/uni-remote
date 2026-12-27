'use strict';

const {randomUUID} = require('node:crypto');
const {allowed,PORT} = require('./discovery.cjs');
const {HOST_STATS_INTERVAL_MS,sanitizeHostStats,sanitizeControlRtt} = require('./metrics.cjs');
const {resolveFormat,validateFormat,LOGIN_FRAME_UNAVAILABLE}=require('./native-video.cjs');
const LOGIN_MS=120000, HANDOFF_MS=8000, REDIAL_MS=450;
const DESKTOP_START_MS=30000, DESKTOP_ATTEMPTS=16, MAX_REDIAL_MS=2000;
const NEAR_4K=[3520,1980];
const NEAR_4K_ERROR='3520 × 1980 需要两端都支持该原生档位，请更新 Uni Remote 或选择其他分辨率。';
const HDR_NOTICE_MAC_VIRTUAL='macOS 独立主屏不支持 HDR，已自动回退为 SDR';
const HDR_NOTICE_HOST_SDR='对端当前显示模式不支持 HDR，已自动回退为 SDR';
const HDR_FALLBACK_REASONS=new Set(['mac-virtual','host-sdr']);
// Append only. The original display-mode codes 1–8 are already on the wire.
const SIZES = [[1920,1080],[2560,1600],[3024,1964],[3840,2160],NEAR_4K];
// A one-based, paired 60/120 Hz display-mode table shared with the native
// boot service. This sizes the fallback display, never the login video.
const LOGIN_MODES=SIZES.flatMap(([width,height])=>[60,120].map(fps=>({width,height,fps})));
// Reuse the same append-only mode codes as loginMode. No raw system fields
// are forwarded. One entry per virtual size reports its highest usable Hz.
function usableDisplays(probed) {
  if (!Array.isArray(probed) || probed.length>SIZES.length) return [];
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
  if (!Array.isArray(codes) || codes.length>SIZES.length) throw Error('invalid display list');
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
  if (native!==true) throw Error('仅支持原生视频链路。');
  if (!q || !SIZES.some(([w,h]) => w === q.width && h === q.height) ||
      ![30,60,120].includes(q.fps)) throw Error('请选择支持的画质和帧率');
  if (q.virtual!==undefined && q.virtual!==true)
    throw Error('独立主屏需要双方使用支持该功能的原生版本。');
  if (q.virtualExclusive!==undefined && typeof q.virtualExclusive!=='boolean')
    throw Error('独立主屏物理屏设置无效。');
  if (q.cursorMode!==undefined && !['local','remote'].includes(q.cursorMode))
    throw Error('鼠标显示模式无效。');
  if (q.latestFrame!==undefined && typeof q.latestFrame!=='boolean')
    throw Error('最新帧策略设置无效。');
  if (q.encoderSlots!==undefined && q.encoderSlots!==1 && q.encoderSlots!==2)
    throw Error('编码流水模式设置无效。');
  if (q.audio!==undefined && typeof q.audio!=='boolean')
    throw Error('音频传输设置无效。');
  if (q.hdr!==undefined && typeof q.hdr!=='boolean')
    throw Error('HDR 视频设置无效。');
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
class Controller {
  constructor({pairing, state, update, emit, prepare, onEnd, onPair, native, inspectDisplays, trialAllowed, manualLoginConfirmation=false, canResume=()=>true, isLocal = allowed, now = () => performance.now()}) {
    Object.assign(this,{pairing, state, update, emit, prepare, onEnd, onPair, native, inspectDisplays, canResume, isLocal, now});
    this.trialAllowed=trialAllowed;
    this.manualLoginConfirmation=manualLoginConfirmation===true;
    this.pendingResume=null;
  }
  connect(host,port,q,profileName) {
    if (this.active) throw Error('已有连接，请先断开');
    if (!this.native) throw Error('当前设备缺少原生视频组件，无法发起连接。');
    if (!this.isLocal(host) || !Number.isInteger(port) || port<1024 || port>65535) {
      throw Error('仅可连接同一局域网内的其他电脑，请检查 IP 和端口');
    }
    const settings = quality(q,true);
    if (q.audio===false) settings.audio=false;
    if (q.hdr===true) settings.hdr=true;
    let expectedId = this.state.devices.find(d=> d.host === host && d.port === port)?.id;
    if (profileName!==undefined) {
      if (settings.latestFrame) throw Error('性能对照不能混用连接偏好的最新帧策略。');
      if (settings.encoderSlots===1) throw Error('性能对照不能混用连接偏好的单帧零排队编码。');
      if (!this.trialAllowed || !this.native?.trialLib) throw Error('未开启无屏对照。');
      require('./flash-profile.cjs').profile(profileName);
      const pins=this.pairing.trusted();
      if (pins.length!==1 || pins[0].platform!=='darwin' || !pins[0].id ||
          (expectedId && expectedId!==pins[0].id))
        throw Error('无屏对照仅可连接已配对的目标 Mac。');
      expectedId=pins[0].id;
      settings.trial=profileName;
    }
    this.attach(this.pairing.dial({host,port,expectedId}), 'viewer', host, settings,port);
  }
  incoming(session,host) {
    if (!this.state.enabled || this.active || !this.isLocal(host)) return session.close('当前无法接入');
    this.attach(session,'host',host);
  }
  // One authenticated connection owns this permission. Recheck both clocks
  // because the main loop may not yet have delivered its expiration timer.
  liveLogin(c) {
    const {link,view}=c;
    try {
      return this.active===c && this.state.session===view && !c.cancelled && !c.waiting &&
        c.manualLogin && c.native && c.mediaReady && c.gotDescription && view.authentication===true &&
        link.ready && link.loginRequired===true && link.trustedReconnect===true &&
        link.nativeVideo===true && link.lockScreen===true && !!c.loginPeer && link.peerId===c.loginPeer &&
        (view.role==='viewer' ? c.requested : view.role==='host' && this.state.enabled && c.offered) &&
        this.now()<c.loginExpires && Date.now()<view.loginDeadlineMs &&
        this.pairing.trusted().some(peer=>peer.id===c.loginPeer);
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
      if (handoff.firstLogin) {
        // Discovery can veto an address change, never redirect a retry.
        if (this.state.devices.some(d=>d.id===handoff.target
          ? d.host!==host || d.port!==handoff.port : d.host===host && d.port===handoff.port)) return false;
        if (handoff.addresses!==JSON.stringify([...(this.state.addresses||[])].sort())) return false;
      }
      return this.now()<handoff.expires && this.canResume() && this.isLocal(host) &&
        this.pairing.trusted().some(p=>p.id===handoff.target);
    } catch {return false;}
  }
  limitHandoff(handoff,ms) {
    clearTimeout(handoff.deadline);
    handoff.expires=this.now()+ms;
    handoff.deadline=setTimeout(()=>{
      if (this.active?.handoff!==handoff) return;
      this.stop(this.active.loginFrameLost ? LOGIN_FRAME_UNAVAILABLE :
        handoff.firstLogin ? '等待桌面服务启动超时，请重新连接。' : '系统登录状态未确认或交接超时，请重新连接。');
    },ms);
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
  attach(link,role,host,settings,port,resume) {
    let requested=settings;
    // A capability belongs only to this authenticated connection. In particular
    // the new desktop host must advertise it again after login.
    const unsupported=()=>role==='viewer' && requested.width===NEAR_4K[0] &&
      (link.nativeVideo!==true || link.near4k!==true);
    const id=resume?.nextId || randomUUID();
    const view=resume ? {id,role,host,phase:'handoff',authentication:true,peer:resume.peer,
        ...(resume.firstLogin?{firstLogin:true}:{})}
      : {id,role,host,phase:'connecting',peer:{name:host,platform:''}};
    const current=this.active={id,link,view,handoff:resume};
    const canTrial=(name,selected)=>this.active===current && !!this.native?.trialLib &&
      !view.authentication && this.trialAllowed?.(role,link)===true &&
      require('./flash-profile.cjs').eligible(link,selected,name);
    this.state.session=view;
    this.state.error='';
    const show = (phase,peer=link.peer,code) => {
      if (this.active!==current) return;
      Object.assign(view,{phase,peer,code});
      this.update();
    };
    const resetWinVddHdr=()=>{
      if (!current.winVddHdrArmed) return;
      current.winVddHdrArmed=false;
      try { this.native?.winVddSetHdr?.(false); } catch {}
    };
    link.on('close',reason=>{
      if (this.active!==current) return;
      delete view.loginControl;
      delete view.hostDesktopState;
      clearTimeout(current.timeout);
      clearTimeout(current.authDeadline);
      const released=releaseOnClose(current.input,current.resetFailed);
      if (role==='viewer' && view.authentication && current.video?.loginBlank?.()) current.loginFrameLost=true;
      current.video?.stop();
      resetWinVddHdr();
      if (!released) return this.finish(current,'共享已停止，部分键鼠按键未能释放。请在本机按下并松开相关按键，检查系统权限。');
      const handoff=current.handoff;
      const initial=current.resume && role==='viewer' && link.peerId && handoff;
      const retry=resume?.firstLogin && handoff===resume && !current.cancelled &&
        !link.peerId && link.connectionRefused===true;
      if (!initial && !retry)
        return this.finish(current,current.loginFrameLost && !current.localStop ? LOGIN_FRAME_UNAVAILABLE :
          current.remoteError || (current.localStop ? '' : reason));
      if (retry && handoff.attempts>=DESKTOP_ATTEMPTS)
        return this.finish(current,'等待桌面服务启动超时，请重新连接。');

      // No media or credentials cross this boundary. Keep one cancellable
      // handoff and one deadline even if the desktop service is still starting.
      const pending=this.active={id,link,view,handoff,waiting:true};
      if (initial) {
        this.pendingResume=id;
        handoff.nextId=randomUUID();
        handoff.attempts=0;
        this.onEnd(role,{resuming:true});
      }
      this.update();
      if (this.active!==pending) return;
      const backoff=Math.min(MAX_REDIAL_MS,REDIAL_MS*2**handoff.attempts);
      handoff.redial=setTimeout(()=>{
        if (this.active!==pending) return;
        if (!this.mayResume(host,handoff))
          return this.finish(pending,'已取消自动重连，请核对设备信任与本机状态。');
        try {
          handoff.attempts++;
          const next=this.pairing.dial({host,port,expectedId:handoff.target});
          if (this.active!==pending) return next.close();
          this.attach(next,role,host,requested,port,handoff);
        } catch {this.finish(pending,'系统已解锁，请重新连接。');}
      },backoff);
    });
    link.on('pair',({code,peer})=>{
      if (requested?.trial) return link.close('无屏对照不能建立新配对。');
      if (resume) return link.close('信任已更改，已取消自动重连。');
      if (unsupported()) return link.close(NEAR_4K_ERROR);
      show('pairing',peer,code);
      this.onPair(role);
    });
    function authorizeLogin() {
      return link.trustedReconnect===true && link.lockScreen===true && link.nativeVideo===true;
    }
    const canSuggest=()=>this.active===current && link.ready && view.authentication &&
      link.loginRequired===true && !link.firstLogin && link.displayHints===true &&
      link.independentDisplay===true && authorizeLogin();
    const startDeadline=()=>{
      clearTimeout(current.timeout);
      current.timeout=setTimeout(()=>{
        const received=role==='viewer' && current.gotDescription;
        if (view.authentication) return link.close(role==='viewer' && received ? LOGIN_FRAME_UNAVAILABLE : '系统登录窗口暂不可用，已停止连接。');
        if (current.trial) return link.close('对照未能呈现首帧，请保持窗口可见后重试。');
        link.close('原生视频未能呈现首帧，请检查主屏、授权和硬件编解码。');
      },current.trial && !view.authentication ? 85000 : 25000);
    };
    const startViewer=()=>{
      if (this.active!==current || !link.ready || role!=='viewer' || current.requested) return;
      if (!this.native || link.nativeVideo!==true)
        return link.close('对方未启用原生视频链路，无法建立连接。');
      current.native=true;
      if (view.authentication && !authorizeLogin()) return link.close('设备信任已失效。');
      if (unsupported()) return link.close(NEAR_4K_ERROR);
      if (requested.virtual && !link.independentDisplay)
        return link.close('对方不支持独立主屏，请更新应用或选择原主屏。');
      current.requested=true;
      if (!view.authentication && requested.latestFrame===true && !requested.trial)
        view.latestFrameRequested=true;
      if (!view.authentication && requested.encoderSlots===1 && !requested.trial)
        view.encoderSlotsRequested=1;
      show('negotiating');
      startDeadline();
      settings=view.authentication?{width:1920,height:1080,fps:30}:quality(requested,true);
      if (view.authentication || link.peer?.platform!=='win32' ||
          requested.virtual!==true || requested.virtualExclusive!==true) {
        delete settings.virtualExclusive;
      }
      const auth=view.authentication?{authentication:true}:{};
      const fallback={};
      if (view.authentication && requested.virtual===true && link.independentDisplay===true) {
        fallback.loginDisplay=true;
        fallback.loginMode=1+LOGIN_MODES.findIndex(m=>m.width===requested.width && m.height===requested.height &&
          m.fps===(requested.fps===120?120:60));
      }
      if (!view.authentication && requested.trial!==undefined) {
        if (!canTrial(requested.trial,settings))
          return link.close('仅已配对 Mac 的 4K120 独立主屏支持本次性能对照。');
        current.trial=requested.trial;
        startDeadline();
      }
      const wantDirectTls=!view.authentication && !current.trial &&
        (this.native?.directTlsViewer ?? this.native?.directTls)===true &&
        typeof link.directMediaMaterial==='function';
      if (wantDirectTls) current.directTlsRequested=true;
      const wantAudio=!view.authentication && !current.trial && requested.audio!==false &&
        this.native?.audioViewer===true && link.nativeAudio===true;
      if (wantAudio) current.audioRequested=true;
      const wantHdr=!view.authentication && !current.trial && requested.hdr===true &&
        this.native?.hdrViewer===true && link.nativeHdr===true;
      if (wantHdr) current.hdrRequested=true;
      const wantDesktopState=!view.authentication && !current.trial && link.desktopState===true;
      if (wantDesktopState) current.desktopStateNegotiated=true;
      link.send({type:'start',settings,stats:!view.authentication,...auth,...fallback,
        ...(current.trial?{trial:current.trial}:{}),video:'metal',
        ...(wantDirectTls?{directTls:true}:{}),
        ...(wantAudio?{audio:true}:{}),
        ...(wantHdr?{hdr:true}:{}),
        ...(wantDesktopState?{desktopState:true}:{})});
      this.emit('begin',{id,role,settings,...auth,native:true});
    };
    link.on('ready',()=>{
      if (this.active!==current) return;
      if (requested?.trial && (link.firstLogin || !link.trustedReconnect ||
          !link.independentDisplay || !link.nativeVideo || link.peer?.platform!=='darwin'))
        return link.close('无屏对照只支持已配对 Mac 的桌面和锁屏重连。');
      if (link.firstLogin && (role!=='viewer' || !link.loginRequired || !authorizeLogin()))
        return link.close('首次登录需要双方已记住的设备。');
      if (resume) {
        if (link.peerId!==resume.target || !link.trustedReconnect || !link.nativeVideo ||
            link.loginRequired || !this.mayResume(host,resume))
          return link.close('未能核实会话状态，已取消自动重连。');
        clearTimeout(resume.deadline);
        current.handoff=null;
        this.pendingResume=null;
        delete view.authentication;
        delete view.firstLogin;
      }
      if (!this.native || link.nativeVideo!==true)
        return link.close('对方未启用原生视频链路，无法建立连接。');
      current.native=true;
      if (link.loginRequired) {
        if (!authorizeLogin()) return link.close('锁屏连接需要双方已记住的设备。');
        if (unsupported()) return link.close(NEAR_4K_ERROR);
        view.authentication=true;
        if (link.firstLogin===true) {
          view.firstLogin=true;
          current.addresses=JSON.stringify([...(this.state.addresses||[])].sort());
        }
        view.loginDeadlineMs=Date.now()+LOGIN_MS;
        if (this.manualLoginConfirmation) {
          current.manualLogin=true;
          current.loginPeer=link.peerId;
          current.loginExpires=this.now()+LOGIN_MS;
          view.loginControl=false;
        }
        current.authDeadline=setTimeout(()=>link.close('系统登录已超时。'),LOGIN_MS);
        if (role==='viewer') current.openLogin=code=>{
          if (code!=null) {
            const option=current.choices?.find(r=>r.code===code);
            if (requested.trial || !option || !canSuggest() || !requested.virtual || link.near4k!==true)
              return link.close('所选独立主屏已失效，请重新连接。');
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
        this.onPair(role);
      }
    });
    link.on('latency',raw=>{
      if (this.active!==current || !link.ready || view.authentication || role!=='viewer') return;
      const ms=sanitizeControlRtt(raw);
      if (ms!==null) this.emit('controlRtt',{id,ms});
    });
    link.on('loginMediaEnded',()=>{
      if (this.active!==current) return;
      if (role==='viewer' && view.authentication && !current.mediaReady && current.gotDescription)
        return this.stop(LOGIN_FRAME_UNAVAILABLE);
      this.endLoginMedia(role==='viewer' && current.video?.loginBlank?.()===true);
    });
    link.on('message',msg=>{
      if (this.active!==current || !link.ready) return;
      const fail = error=>{
        if (this.active!==current) return;
        link.send({type:'failure',message:error.message});
        link.close(error.message);
      };
      if (msg.trial!==undefined && (view.authentication || link.loginRequired ||
          !['start','videoReady'].includes(msg.type))) return fail(Error('对照请求无效。'));
      if (current.trial && msg.type==='input') return link.close('性能对照不接受外部输入。');
      // Only the desktop host changes capture policy. Older hosts ignore
      // the optional request and leave the confirmation out of videoReady.
      if ((msg.settings?.latestFrame!==undefined && (role!=='host' || msg.type!=='start' ||
            msg.video!=='metal' || view.authentication || link.loginRequired || msg.trial!==undefined ||
            msg.settings.latestFrame!==true || ![60,120].includes(msg.settings.fps))) ||
          (msg.latestFrame!==undefined && (role!=='viewer' || msg.type!=='videoReady' ||
            !current.native || !current.requested || current.gotDescription || current.trial ||
            view.authentication || link.loginRequired || settings?.latestFrame!==true ||
            msg.latestFrame!==true || ![60,120].includes(msg.format?.fps))))
        return fail(Error('未协商最新帧策略。'));
      if ((msg.settings?.encoderSlots!==undefined && (role!=='host' || msg.type!=='start' ||
            msg.video!=='metal' || view.authentication || link.loginRequired || msg.trial!==undefined ||
            msg.settings.encoderSlots!==1 || ![60,120].includes(msg.settings.fps))) ||
          (msg.encoderSlots!==undefined && (role!=='viewer' || msg.type!=='videoReady' ||
            !current.native || !current.requested || current.gotDescription || current.trial ||
            view.authentication || link.loginRequired || settings?.encoderSlots!==1 ||
            msg.encoderSlots!==1 || ![60,120].includes(msg.format?.fps))))
        return fail(Error('未协商编码流水模式。'));
      if ((msg.directTls!==undefined && (role!=='host' || msg.type!=='start' ||
            msg.video!=='metal' || view.authentication || link.loginRequired ||
            msg.trial!==undefined || msg.directTls!==true)) ||
          (msg.directPort!==undefined && (role!=='viewer' || msg.type!=='videoReady' ||
            !current.native || !current.requested || current.gotDescription || current.trial ||
            view.authentication || link.loginRequired || current.directTlsRequested!==true ||
            !Number.isInteger(msg.directPort) || msg.directPort<1024 || msg.directPort>65535)))
        return fail(Error('未协商原生直连传输。'));
      if (msg.settings?.audio!==undefined ||
          (msg.audio!==undefined && (
            role==='host'
              ? (msg.type!=='start' || msg.video!=='metal' || view.authentication ||
                 link.loginRequired || msg.trial!==undefined || msg.audio!==true)
              : (msg.type!=='videoReady' || !current.native || !current.requested ||
                 current.gotDescription || current.trial || view.authentication ||
                 link.loginRequired || current.audioRequested!==true || msg.audio!==true))))
        return fail(Error('未协商音频传输。'));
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
        return fail(Error('未协商 HDR 视频模式。'));
      if (msg.settings?.desktopState!==undefined ||
          (msg.desktopState!==undefined && (
            role!=='host' || msg.type!=='start' || msg.video!=='metal' ||
            view.authentication || link.loginRequired || msg.trial!==undefined ||
            msg.desktopState!==true)))
        return fail(Error('未协商桌面状态通知。'));
      // Login always has a local pointer. A separate desktop exchange must
      // explicitly confirm which end draws it, including after a handoff.
      if ((msg.settings?.cursorMode!==undefined && (view.authentication || role!=='host' ||
            msg.type!=='start' || msg.video!=='metal')) ||
          (msg.cursorMode!==undefined && (view.authentication || role!=='viewer' ||
            msg.type!=='videoReady' || !current.native || !current.requested ||
            !['local','remote'].includes(msg.cursorMode) || msg.cursorMode!==settings?.cursorMode)))
        return fail(Error('未协商鼠标显示模式。'));
      const hasLoginDisplayOptions=msg.loginDisplay!==undefined || msg.loginMode!==undefined;
      if ((hasLoginDisplayOptions && (role!=='host' || msg.type!=='start' || !view.authentication || view.phase!=='login' ||
          msg.loginDisplay!==true || link.independentDisplay!==true)) ||
          msg.settings?.loginMode!==undefined || msg.settings?.loginDisplay!==undefined)
        return fail(Error('未获准创建登录主屏。'));
      if (msg.type==='queryDisplays') {
        if (Object.keys(msg).length!==1 || role!=='host' || !canSuggest() || view.phase!=='login' ||
            current.queried || current.starting) return link.close('独立主屏查询无效。');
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
            Object.keys(msg).length!==2) return link.close('独立主屏建议无效。');
        current.queryPending=false;
        // A quick confirmation can race the single host reply. Do not
        // change the chosen mode, restart the deadline or touch the stream.
        if (current.requested || view.phase!=='login') return;
        let options;
        try { options=displayChoices(msg.modes,requested); }
        catch { return link.close('独立主屏建议无效。'); }
        if (options) {
          current.choices=options.alternatives.map(item=>({...item}));
          view.displayOptions=options;
          this.update();
        }
        return;
      }
      if (msg.type==='failure') {
        if (typeof msg.message==='string') current.remoteError='对方提示：'+msg.message.slice(0,160);
        return link.close('对方无法建立会话');
      }
      if (role==='viewer' && view.authentication && msg.type==='consoleReady' &&
          current.mediaReady && (view.phase==='streaming' || view.phase==='handoff') && authorizeLogin()) {
        if (!this.confirmedLogin(current)) return this.stop('登录画面尚未确认。');
        current.loginFrameLost=false;
        this.endLoginMedia();
        if (this.active!==current || !link.ready) return;
        if (view.firstLogin) {
          // The boot service has positively confirmed console ownership. Only
          // now may the signed-in user's separate desktop service take longer.
          const handoff=current.handoff;
          handoff.firstLogin=true;
          handoff.port=port;
          handoff.addresses=current.addresses;
          if (!this.mayResume(host,handoff)) return link.close('无法核实桌面接入状态。');
          this.limitHandoff(handoff,DESKTOP_START_MS);
        }
        if (link.send({type:'consoleConfirmed'})===false) return link.close('无法确认系统登录状态。');
        current.resume=true;
        current.localStop=true;
        return link.close();
      }
      if (view.authentication && view.phase==='handoff') {
        if (role==='host' && current.consoleAnnounced && msg.type==='consoleConfirmed') this.stop();
        return; // Discard in-flight input and media messages from the old surface.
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
        const alive=()=>this.active===current && link.ready;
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
            if (role==='viewer' && view.authentication && error?.message===LOGIN_FRAME_UNAVAILABLE) {
              if (!current.mediaReady) return this.stop(LOGIN_FRAME_UNAVAILABLE);
              return this.endLoginMedia(true);
            }
            if (view.authentication && current.mediaReady) this.endLoginMedia();
            else fail(error);
          },
          onReady:()=>{
            if (!alive() || current.mediaReady || view.phase!=='negotiating') return;
            if (view.authentication && !loginVisible(current.video))
              return this.stop(LOGIN_FRAME_UNAVAILABLE);
            current.mediaReady=true;
            if (role==='viewer' && !view.authentication && !current.trial) link.sampleDesktopRtt?.();
            if (current.manualLogin) {
              if (!this.liveLogin(current)) return this.stop('登录授权已失效。');
              // The preview is ready. Keep the original two-minute limit,
              // but do not use the first-frame deadline for user consent.
              clearTimeout(current.timeout);
            } else if (role==='viewer') link.send({type:'watching'});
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
        if (directTls) {
          current.video=this.native(makeOptions({directTls,...(directPort?{directPort}:{})}));
          return current.video?.directPort;
        }
        const opened=link.openVideo(socket=>{
          if (!alive()) return socket.destroy();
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
        if (!opened) throw Error('无法建立原生视频连接。');
      };
      if (role==='viewer' && current.native && current.requested && msg.type==='videoReady' && !current.gotDescription) {
        try {
          if (msg.trial!==current.trial || (current.trial && (!canTrial(current.trial,settings) ||
              msg.cursorMode!=='local'))) throw Error('双方未确认同一对照方案。');
          if ((msg.authentication===true)!==!!view.authentication || (msg.virtual===true)!==!!settings.virtual)
            throw Error('对方的屏幕类型与请求不一致。');
          const format=validateFormat(settings,msg.format);
          if (settings.virtual && (format.width!==settings.width || format.height!==settings.height || format.fps!==settings.fps))
            throw Error('独立主屏没有达到请求的显示模式。');
          current.gotDescription=true;
          const directPort=msg.directPort;
          let directMaterial;
          if (directPort!==undefined) {
            directMaterial=link.directMediaMaterial?.();
            if (!directMaterial) throw Error('无法获取原生直连凭证。');
          }
          const audio=msg.audio===true && current.audioRequested===true &&
            !view.authentication && !current.trial;
          const hdr=msg.hdr===true && current.hdrRequested===true &&
            !view.authentication && !current.trial;
          let hdrNotice='';
          if (!view.authentication && !current.trial && requested.hdr===true && !hdr) {
            if (msg.hdrFallback==='mac-virtual' ||
                (link.peer?.platform==='darwin' && settings.virtual===true)) {
              hdrNotice=HDR_NOTICE_MAC_VIRTUAL;
            } else if (msg.hdrFallback==='host-sdr' ||
                (this.native?.hdrViewer===true && !link.nativeHdr) ||
                current.hdrRequested===true) {
              hdrNotice=HDR_NOTICE_HOST_SDR;
            }
          }
          view.video={width:format.width,height:format.height,fps:format.fps,
            ...(settings.virtual?{virtual:true}:{}),
            ...(msg.latestFrame?{latestFrame:true}:{}),
            ...(msg.encoderSlots===1?{encoderSlots:1}:{}),
            ...(directPort!==undefined?{directTls:true}:{}),
            ...(audio?{audio:true}:{}),
            ...(hdr?{hdr:true}:{}),
            ...(msg.cursorMode?{cursorMode:msg.cursorMode}:{})};
          if (hdrNotice) view.hdrNotice=hdrNotice;
          else delete view.hdrNotice;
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
        current.statsRequested=!view.authentication && msg.stats===true;
        if (!!view.authentication!==(msg.authentication===true)) return fail(Error('需要重新核对当前系统状态。'));
        let loginMode;
        if (hasLoginDisplayOptions) {
          const code=msg.loginMode===undefined ? 1 : msg.loginMode;
          if (!Number.isInteger(code) || code<1 || code>LOGIN_MODES.length)
            return fail(Error('登录主屏显示模式无效。'));
          loginMode={...LOGIN_MODES[code-1]};
        }
        if (view.authentication) {
          if (!authorizeLogin() || msg.video!=='metal' || msg.settings?.virtual ||
              msg.settings?.width!==1920 || msg.settings?.height!==1080 || msg.settings?.fps!==30) {
            return fail(Error('无法建立独立的系统登录会话。'));
          }
          show('negotiating');
          startDeadline();
        }
        if (msg.video!=='metal' || link.nativeVideo!==true || !this.native)
          return fail(Error('仅支持原生视频链路，拒绝兼容回退连接。'));
        Promise.resolve().then(async()=>{
          current.native=true;
          const settings=quality(msg.settings,true);
          if (this.active!==current) return;
          if (msg.trial!==undefined) {
            if (!canTrial(msg.trial,settings) || this.native.localCursor!==true)
              throw Error('当前会话不能参与无屏对照。');
            current.trial=msg.trial;
            startDeadline();
          }
          if (settings.virtual && !link.independentDisplay) throw Error('双方未协商独立主屏。');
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
          const format=resolveFormat(settings,source.display);
          if (settings.virtual) {
            if (!source.virtual || format.width!==settings.width || format.height!==settings.height || format.fps!==settings.fps)
              throw Error('系统没有应用请求的独立主屏模式。');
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
          if (directMaterial && (!Number.isInteger(directPort) || directPort<1024 || directPort>65535))
            throw Error('原生直连端口无效。');
          if (this.active!==current || !link.ready) return;
          link.send({type:'videoReady',format,...(settings.virtual?{virtual:true}:{}),
            ...(latestFrame?{latestFrame:true}:{}),
            ...(encoderSlots===1?{encoderSlots:1}:{}),
            ...(directMaterial?{directPort}:{}),
            ...(audio?{audio:true}:{}),
            ...(useHdr?{hdr:true}:{}),
            ...(hdrFallback?{hdrFallback}:{}),
            ...(current.trial?{trial:current.trial}:{}),
            ...(cursorMode?{cursorMode}:{}),
            ...(view.authentication?{authentication:true}:{})});
        }).catch(error=>{resetWinVddHdr();fail(error);});
        return;
      }
      if (role==='host' && view.phase==='negotiating' && msg.type==='watching' && current.input && current.gotDescription && current.offered) {
        if (current.watching) return link.close('重复的就绪消息');
        if (current.manualLogin) {
          if (current.confirming || Object.keys(msg).length!==2 || msg.loginControl!==true ||
              !this.liveLogin(current) || !loginVisible(current.video))
            return link.close('未确认当前系统登录画面。');
          current.confirming=true;
          let confirmed=false;
          try {confirmed=current.video.confirmLoginSurface()===true;} catch {}
          if (!confirmed || view.phase!=='negotiating' || !this.liveLogin(current) || !loginVisible(current.video))
            return link.close('系统登录画面已失效。');
          view.loginControl=true;
        }
        current.watching=true;
        if (current.mediaReady) {clearTimeout(current.timeout);show('streaming');syncHostDesktopState();}
        return;
      }
      if (role==='host' && msg.type==='input' && current.manualLogin) {
        if (!current.watching || view.loginControl!==true) return;
        if (!this.liveLogin(current)) return this.stop('登录授权已失效。');
      }
      if (role==='host' && msg.type==='input' && current.watching && !current.mediaReady) return;
      if (role==='host' && msg.type==='input' && view.phase==='streaming' && current.input && this.state.enabled) {
        try {
          if (view.authentication && msg.event?.type!=='reset' && !loginVisible(current.video)) {
            this.endLoginMedia();
            return;
          }
          const accepted=current.input.handle(msg.event);
          if (!view.authentication && accepted===true && msg.event?.type!=='reset' && current.native && msg.mark) {
            current.video?.input?.(msg.mark);
          }
          if (accepted === false && msg.event?.type === 'reset') {
            current.resetFailed = true;
            fail(Error('重置键鼠失败，共享已停止。请检查被控端的输入权限。'));
          }
        } catch (err) {
          if (view.authentication) this.endLoginMedia();
          else fail(err);
        }
        return;
      }
      if (msg.type==='hostDesktopState') {
        if (role!=='viewer' || view.authentication || current.trial ||
            !current.desktopStateNegotiated || view.phase!=='streaming' ||
            Object.keys(msg).length!==2 ||
            (msg.state!=='uacBlocked' && msg.state!=='normal')) {
          return link.close('会话消息无效');
        }
        if (msg.state==='uacBlocked') view.hostDesktopState='uacBlocked';
        else delete view.hostDesktopState;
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
      link.close('会话消息无效');
    });
    this.update();
  }
  command(id,action,payload) {
    const c=this.active;
    if (!c || id!==c.id) return;
    const {view,link} = c;
    if (action==='approve' && view.phase==='pairing' && link.approve(payload===true)) {
      view.phase='waiting'; this.update(); return;
    }
    if (!link.ready || view.phase==='handoff') return;
    if (action==='openLogin' && view.authentication && view.phase==='login' && view.role==='viewer') {
      c.openLogin?.(payload); return;
    }
    if (action==='confirmLoginSurface') {
      if (!c.manualLogin || payload!==null || view.role!=='viewer' || view.phase!=='streaming' ||
          c.confirming || view.loginControl===true) return;
      if (!this.liveLogin(c) || !loginVisible(c.video)) return this.stop(LOGIN_FRAME_UNAVAILABLE);
      c.confirming=true;
      let sent=false;
      try {sent=link.send({type:'watching',loginControl:true})!==false;} catch {}
      if (this.active!==c) return;
      if (!sent || view.phase!=='streaming' || !this.liveLogin(c) || !loginVisible(c.video))
        return this.stop('系统登录画面未能确认。');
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
        c.video?.setAudio?.(payload.enabled,volume);
        view.audioMuted=!payload.enabled;
        view.audioVolume=volume;
        this.update();
      }
    }
    if (action==='input' && view.phase==='streaming') {
      if (c.trial) return;
      if (view.authentication) {
        if (c.manualLogin && view.loginControl!==true) return;
        if (c.manualLogin && !this.liveLogin(c)) return this.stop('登录授权已失效。');
        // A reset contains no user data and may be needed after focus loss.
        // Never forward renderer-supplied fields on this privileged path.
        if (payload?.type==='reset') return link.send({type:'input',event:{type:'reset'}});
        if (!c.mediaReady || !loginVisible(c.video)) return this.endLoginMedia(true);
        return link.send({type:'input',event:payload});
      }
      const mark=c.native && payload?.type!=='reset' && c.video?.input?.();
      link.send({type:'input',event:payload,...(mark ? {mark} : {})});
    }
  }
  endLoginMedia(frameLost=false) {
    const c=this.active;
    if (!c?.view.authentication || c.view.phase==='handoff') return;
    if (c.view.phase!=='streaming') return this.stop('系统登录窗口已关闭。');
    if (!this.confirmedLogin(c)) return this.stop(frameLost ? LOGIN_FRAME_UNAVAILABLE : '登录画面尚未确认。');
    delete c.view.loginControl;
    c.view.phase='handoff';
    if (frameLost && c.view.role==='viewer') {
      c.loginFrameLost=true;
      // Drop all input before releasing pending keys. If a login transition
      // caused the loss, only consoleReady on this trusted link may resume.
      let released=false;
      try {released=c.link.ready && c.link.send({type:'input',event:{type:'reset'}})!==false;} catch {}
      if (this.active!==c) return;
      if (!released) return this.stop(LOGIN_FRAME_UNAVAILABLE);
    }
    delete c.view.video;
    delete c.view.loginDeadlineMs;
    clearTimeout(c.authDeadline);
    if (!releaseOnClose(c.input,c.resetFailed)) return this.stop('登录会话输入释放失败。');
    c.input=null;
    const video=c.video;
    c.video=null;
    video?.stop();
    if (this.active!==c) return;
    // Losing video alone never proves a successful sign-in. Both modes
    // get the same short deadline until the trusted host confirms it.
    c.handoff={target:c.link.peerId,peer:c.view.peer,...(c.manualLogin?{confirmed:true}:{})};
    this.limitHandoff(c.handoff,HANDOFF_MS);
    this.update();
  }
  consoleReady() {
    const c=this.active;
    if (!c?.view.authentication || c.view.role!=='host' || c.consoleAnnounced) return;
    if (!this.confirmedLogin(c) || !c.link.ready || !c.link.trustedReconnect || !c.mediaReady ||
        !['streaming','handoff'].includes(c.view.phase)) return this.stop();
    c.consoleAnnounced=true;
    if (c.link.send({type:'consoleReady'})===false) return this.stop();
    if (this.active===c) this.endLoginMedia();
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
      this.active.localStop=!message;
      this.active.link.close(message);
    }
  }
}
module.exports={Controller,quality,PORT};
