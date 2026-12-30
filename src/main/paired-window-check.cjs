'use strict';

// One explicitly requested, bounded diagnostic. The viewer never creates a
// window, approves a pair, invokes onReady, or requests a desktop handoff.
const fs=require('node:fs');
const path=require('node:path');
const net=require('node:net');
const {setTimeout:wait}=require('node:timers/promises');
const {makePairing}=require('./pairing.cjs');
const {Controller}=require('./session.cjs');
const {createControllerProfile}=require('./controller-profile.cjs');
const {nativeVideo}=require('./native-video.cjs');
const {files,decodeFlags,macConsole}=require('./mac-console.cjs');
const {createWindowLease}=require('./login-window-source.cjs');
const {prepareDetachedLogin}=require('./detached-login.cjs');
const {makePermissions}=require('./mac-permissions.cjs');
const {sharingPreference}=require('./sharing-preference.cjs');
const {interfaces,allowed,PORT}=require('./discovery.cjs');
const {t}=require('../shared/i18n-main.mjs');

function guardHost(dir) {
  // Require the existing local identity and a single explicit Mac pin before
  // letting the standard pairing loader touch this already-created profile.
  const stat=(file,limit)=>{
    const s=fs.lstatSync(file,{bigint:true});
    if (!s.isFile() || s.uid!==BigInt(process.getuid()) || s.nlink!==1n ||
        (s.mode&0o077n)!==0n || !s.size || s.size>BigInt(limit)) throw Error();
    return [s.dev,s.ino,s.ctimeNs,s.mtimeNs,s.size].join(',');
  };
  const trusted=path.join(dir,'trusted.json');
  const snapshot=()=>{
    if (fs.realpathSync.native(dir)!==dir) throw Error();
    return stat(path.join(dir,'identity.json'),65536)+'/'+stat(trusted,1048576);
  };
  const before=snapshot();
  const saved=JSON.parse(fs.readFileSync(trusted,'utf8'));
  if (!Array.isArray(saved?.peers) || saved.peers.length!==1 || saved.peers[0]?.platform!=='darwin')
    throw Error();
  return ()=>snapshot()===before;
}

async function run({app,mode,peer,report}) {
  const viewer=mode==='viewer';
  const headless=app.commandLine.hasSwitch('trial-headless');
  const desktop={width:3840,height:2160,fps:60,virtual:true};
  // The marker prevents accidental cross-use with a normal paired client.
  // It is not an authorization signal. TLS pins and host opt-in are mandatory.
  const marker=asViewer=>'Uni Remote · headless-preview-v1-'+(asViewer?'viewer':'host');
  let done=false,controller,server,poll,prepareWindow,receiver,guardTimer,signal;
  let hostSteps,inventory,lease,leaseReady=false;
  const completed=new Promise(resolve=>{signal=resolve;});
  const deadline=performance.now()+18000;
  const rect=Buffer.alloc(16);
  function finish(phase,status) {
    if (done) return;
    done=true;
    clearTimeout(deadlineTimer);
    clearInterval(guardTimer);
    clearInterval(poll);
    try {if (hostSteps) report({phase:'closing',status:hostSteps(false),output:inventory()});} catch {}
    // A socket EOF may reach the controller first. Sample the native result
    // before teardown, even when the last event came from the control link.
    try {
      const value=receiver?.read();
      if (value) {phase='received';status=value;}
    } catch {}
    try {report({phase,status});} catch {}
    try {prepareWindow?.(3,rect);} catch {}
    try {receiver?.release();} catch {}
    try {controller?.stop();} catch {}
    try {lease?.release();} catch {}
    try {server?.close();} catch {}
    signal();
    app.exit(0);
  }
  const fail=status=>finish('error',status);
  const deadlineTimer=setTimeout(()=>fail(-100),18000);
  let stage=-101;
  try {
    if (!app.isPackaged || process.platform!=='darwin' || process.getuid()<501 ||
        process.getuid()!==process.geteuid() || !['host-window','host-display','host-main','viewer'].includes(mode))
      return fail(-101);
    if (headless && ((!viewer && mode!=='host-main') || !process.argv.includes('--trial-headless') ||
        app.commandLine.hasSwitch('trial-sample-only'))) return fail(-101);
    const home=app.getPath('home');
    const dir=app.getPath('userData');
    const defaultDir=path.join(app.getPath('appData'),'Uni Remote');
    const candidates=interfaces().filter(i=>allowed(peer,[i]));
    if (!candidates.length || (!viewer && candidates.length!==1)) return fail(-102);
    const address=candidates[0].address;
    stage=-103;
    if (!viewer && dir!==defaultDir) return fail(stage);
    const profile=viewer ? createControllerProfile({home,defaultDir}).inspect(dir) : null;
    const validFiles=viewer ? profile.valid : guardHost(dir);
    const shared=viewer ? null : sharingPreference(dir);
    const access=viewer ? null : makePermissions();
    stage=-104;
    const lib=require('koffi').load(files(true).video);
    const flags=lib.func('int ur_console_flags()');
    const hostVideo=viewer ? null : nativeVideo(null,true);
    const machine=viewer ? null : macConsole(true);
    if (!viewer) {
      if (!hostVideo || !machine?.canHostLogin) return fail(stage);
      if (!headless) prepareWindow=machine.prepareLoginWindow;
      else if (!machine?.loginOutput || typeof machine.physicallyDetached!=='function') return fail(-117);
    }
    const valid=()=>{
      try {
        if (done || performance.now()>=deadline || !validFiles()) return false;
        const s=decodeFlags(flags());
        if (!s.known || !s.console || !s.loginDone || s.locked===viewer) return false;
        if (!interfaces().some(i=>i.address===address && allowed(peer,[i]))) return false;
        if (viewer) return true;
        if (headless && (machine.physicallyDetached()!==true ||
            (leaseReady && (!lease?.bound() || machine.outputState()!==1)))) return false;
        const p=access.check();
        return shared.read() && p.screen && p.input && access.canPost()===true;
      } catch {return false;}
    };
    if (!valid()) return fail(-105);
    stage=-106;
    const pairing=await makePairing({dir,name:headless?marker(viewer):'Uni Remote',platform:'darwin',
      nativeVideo:true,independentDisplay:headless,
      lockScreen:true,timeoutMs:6500,heartbeatMs:1000,...(viewer?{viewerProfile:profile}:{})});
    const trusted=pairing.trusted();
    if (!valid() || trusted.length!==1 || trusted[0].platform!=='darwin' || trusted[0].id===pairing.id)
      return fail(stage);
    const pin=trusted[0].id;
    const state={enabled:!viewer,devices:[{host:peer,port:PORT,id:pin}],addresses:[address],session:null};
    const bound=link=>valid() && link?.peerId===pin && link.trustedReconnect && link.nativeVideo &&
      link.loginRequired && link.lockScreen && !link.firstLogin && link.peer?.platform==='darwin' &&
      (!headless || (link.independentDisplay===true && link.peer.name===marker(!viewer) && !link.displayHints));
    let connected=false,requested=false,negotiated=false,media=false;
    const authorize=()=>bound(controller.active?.link) && controller.active.link.ready &&
      state.session?.authentication===true && !state.session.firstLogin;
    // Register first, so a non-login hello or an unexpected command closes
    // the session before the standard controller can negotiate anything.
    function pinLink(link) {
      if (connected) {link.close();return false;}
      connected=true;
      link.on('pair',()=>fail(-107));
      link.on('ready',()=>{
        if (!bound(link)) return fail(-108);
        report({phase:'trusted',status:1});
      });
      link.on('message',msg=>{
        const expected=viewer ? msg.type==='videoReady' && msg.virtual===undefined :
          msg.type==='start' && msg.stats===false && msg.video==='metal' &&
          (headless ? msg.loginDisplay===true && msg.loginMode===7 && Object.keys(msg).length===7 &&
            msg.settings?.width===1920 && msg.settings.height===1080 && msg.settings.fps===30 &&
            Object.keys(msg.settings).length===3 : msg.loginDisplay===undefined && msg.loginMode===undefined);
        if (!authorize() || negotiated || !expected || msg.authentication!==true) return fail(-109);
        negotiated=true;
      });
      return true;
    }
    if (viewer) {
      const dial=pairing.dial;
      pairing.dial=opts=>{
        if (connected || !valid() || opts.host!==peer || opts.expectedId!==pin || opts.port!==PORT) throw Error();
        const link=dial(opts);
        pinLink(link);
        return link;
      };
    }
    const update=()=>{
      if (done || !viewer || requested || state.session?.phase!=='login') return;
      if (!authorize()) return fail(-108);
      requested=true;
      const id=state.session.id;
      queueMicrotask(()=>{
        if (done) return;
        if (!authorize() || state.session.id!==id || state.session.phase!=='login') return fail(-108);
        controller.command(id,'openLogin');
      });
    };
    async function prepare(native,settings,authentication,allowDisplay,loginMode) {
      if (viewer || !authorize() || !native || !authentication || allowDisplay!==headless || settings.virtual)
        throw Error(t('main.pairedWindowCheck.invalidLoginPreview'));
      const topology=lib.func('int ur_preview_topology()');
      const summary=lib.func('uint32_t ur_preview_steps(bool)');
      hostSteps=summary;
      inventory=topology;
      summary(true);
      report({phase:'before',status:topology()});
      if (headless) {
        const authorized=()=>authorize() && negotiated && !media && state.session?.role==='host' &&
          state.session.phase==='negotiating' && controller.active?.starting===true;
        if (lease || !authorized() || loginMode?.width!==desktop.width ||
            loginMode.height!==desktop.height || loginMode.fps!==desktop.fps) {
          fail(-117);throw Error(t('main.pairedWindowCheck.invalidHeadlessPreview'));
        }
        const trace=(phase,code)=>{
          if (done || !Number.isSafeInteger(code) ||
              !['detached','refresh','output','selection','opening','sourceState'].includes(phase)) return;
          report({phase:phase==='selection'?'windowSelection':phase,status:code});
        };
        let preparedMode;
        try {
          preparedMode=await prepareDetachedLogin({machine,authorized,mode:loginMode,trace});
          if (!authorized() || (preparedMode===null ? machine.outputState()!==1 :
              preparedMode?.width!==desktop.width || preparedMode.height!==desktop.height ||
              preparedMode.fps!==desktop.fps || machine.loginOutput.eligible()!==true)) throw Error();
        } catch {
          fail(-118);throw Error(t('main.pairedWindowCheck.headlessUnverified'));
        }
        report({phase:'provision',status:preparedMode?1:0});
        lease=createWindowLease({authorized,prepareLoginWindow:machine.prepareLoginWindow,
          loginOutput:{...machine.loginOutput,detached:true},mode:preparedMode,
          outputBound:()=>machine.detachedDrawable(),trace});
        try {
          const display=await lease.prepare();
          leaseReady=true;
          if (!authorized() || !lease.bound() || display.id!==0) throw Error();
          report({phase:'selection',status:summary(false)});
          report({phase:'source',status:1,width:display.bounds.width,height:display.bounds.height});
          return {display,input:{handle(){return false;},releaseAll(){return true;}}};
        } catch {
          fail(-119);throw Error(t('main.pairedWindowCheck.headlessStopped'));
        }
      }
      if (lib.func('int ur_output_state()')()!==1) {
        fail(-116);
        throw Error(t('main.pairedWindowCheck.outputNotReady'));
      }
      if (app.commandLine.hasSwitch('trial-sample-only')) {
        const trial=lib.func('int ur_preview_trial(int)');
        let code=trial(mode==='host-window'?4:5);
        while (!code) {
          await wait(40);
          if (!authorize()) {
            trial(3);
            throw Error(t('main.pairedWindowCheck.sessionEnded'));
          }
          code=trial(0);
        }
        finish('sample',code);
        throw Error(t('main.pairedWindowCheck.localSampleDone'));
      }
      let status=prepareWindow(mode==='host-window'?1:mode==='host-main'?4:2,rect);
      while (status===0) {
        await wait(35);
        if (!authorize()) throw Error(t('main.pairedWindowCheck.loginPreviewEnded'));
        status=prepareWindow(0,rect);
      }
      report({phase:'selection',status:summary(false)});
      if (status!==1) {finish('source',status);throw Error(t('main.pairedWindowCheck.loginWindowUnavailable'));}
      const [x,y,width,height]=[0,4,8,12].map(i=>rect.readInt32LE(i));
      if (!authorize() || width<16 || height<16) throw Error(t('main.pairedWindowCheck.loginWindowChanged'));
      report({phase:'source',status,width,height});
      return {display:{id:0,scaleFactor:1,displayFrequency:30,bounds:{x,y,width,height}},
        input:{handle(){return false;},releaseAll(){return true;}}};
    }
    function native(options) {
      const {format,socket,role,authentication,displayId}=options;
      const {width,height}=format;
      if (media || !negotiated || !authorize() || !authentication || role!==(viewer?'viewer':'host') ||
          socket.remoteAddress!==peer || format.codec!=='H265' || format.fps!==30 || format.kbps!==40000 ||
          (!viewer && displayId!==0)) throw Error(t('main.pairedWindowCheck.invalidPreview'));
      media=true;
      report({phase:'media',status:1,width,height});
      if (!viewer) {
        return hostVideo({...options,onReady(){
          if (!authorize()) return fail(-108);
          report({phase:'sent',status:1,width,height});
          options.onReady();
        },onError(error){
          const statusMap={'-1':0,'-2':1,'-3':2,'-4':3,'-5':4,'-6':5,'-7':6,'-9':7};
          let code=Object.hasOwn(statusMap,String(error?.nativeStatus)) ? statusMap[String(error.nativeStatus)] : -1;
          if (code<0 && error?.code==='LOGIN_FRAME_UNAVAILABLE') code=7;
          if (code<0 && typeof error?.message==='string') {
            const keys=[
              'main.nativeVideo.err.connectionLost','main.nativeVideo.err.captureFailed',
              'main.nativeVideo.err.encodeFailed','main.nativeVideo.err.decodeFailed',
              'main.nativeVideo.err.metalFailed','main.nativeVideo.err.protocolError',
              'main.nativeVideo.err.timeout','main.nativeVideo.loginFrameUnavailable'
            ];
            code=keys.findIndex(k=>error.message===t(k,null,'zh-CN') || error.message===t(k,null,'en'));
          }
          fail(code<0?-110:-121-code);
        }});
      }
      const open=lib.func('void *ur_preview_receiver(int,int,void *)');
      const read=lib.func('int ur_preview_received(void *)');
      const release=lib.func('void ur_preview_release(void *)');
      const fd=Buffer.alloc(4,0xff);
      const handle=open(width,height,fd);
      if (!handle) throw Error(t('main.pairedWindowCheck.decoderUnavailable'));
      let pipe,closed=false;
      receiver={
        read:()=>closed?0:read(handle),
        release(){
          if (closed) return;
          closed=true;
          clearInterval(poll);
          if (pipe) {socket.unpipe(pipe);pipe.unpipe(socket);pipe.destroy();}
          else {try {fs.closeSync(fd.readInt32LE());} catch {}}
          release(handle);
        }
      };
      try {
        pipe=new net.Socket({fd:fd.readInt32LE(),readable:true,writable:true,allowHalfOpen:false});
        const close=()=>finish('ended',-111);
        pipe.once('error',close);
        pipe.once('close',close);
        socket.once('close',close);
        socket.once('error',close);
        socket.pipe(pipe).pipe(socket);
        poll=setInterval(()=>{
          if (done) return;
          const result=receiver.read();
          if (result) finish('received',result);
        },10);
      } catch {finish('error',-112);throw Error(t('main.pairedWindowCheck.pipeUnavailable'));}
      return {stop:()=>finish('ended',-111)};
    }
    controller=new Controller({state,pairing,native,prepare,update,canResume:()=>false,
      isLocal:ip=>ip===peer && valid(),onPair:()=>fail(-107),onEnd:()=>finish('ended',-113),emit(){}});
    guardTimer=setInterval(()=>{if (!valid()) fail(-105);},75);
    stage=-114;
    if (viewer) {
      report({phase:'dialing',status:0});
      controller.connect(peer,PORT,headless?desktop:{width:1920,height:1080,fps:30});
    } else {
      server=await pairing.listen({host:address,port:PORT,allowAddress:ip=>ip===peer && valid(),
        isLocked:()=>valid()?true:null,onSession(link,ip) {
          if (ip!==peer || !bound(link) || !pinLink(link)) {link.close();return;}
          controller.incoming(link,ip);
        }});
      server.on('error',()=>fail(-114));
      report({phase:'listening',status:1});
    }
    return await completed;
  } catch {fail(stage);}
}

module.exports={run};
