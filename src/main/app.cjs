'use strict';
const {app,BrowserWindow,Menu,ipcMain,screen,systemPreferences,shell,
  powerSaveBlocker,powerMonitor,dialog,globalShortcut,nativeTheme} = require('electron');
const {sharingPreference}=require('./sharing-preference.cjs');
const {themePreference,normalizeTheme,windowBackground}=require('./theme-preference.cjs');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const os=require('node:os');
const {makePairing}=require('./pairing.cjs');
const {controllerMenu}=require('./controller-menu.cjs');
const {discover,allowed,interfaces,PORT}=require('./discovery.cjs');
const {nativeVideo}=require('./native-video.cjs');
const {macConsole}=require('./mac-console.cjs');
const {createWindowLease}=require('./login-window-source.cjs');
const {prepareDetachedLogin}=require('./detached-login.cjs');
const {outputPolicy,SLEEP_MESSAGE}=require('./output-policy.cjs');
const {installHostWindow}=require('./host-window.cjs');
const {installUIRecovery}=require('./ui-recovery.cjs');
const {installFullscreen,fullscreenMenu,measureMacFullscreenTopInset,createMacFullscreenTopMonitor}=require('./window-fullscreen.cjs');
const {createAgentAccess}=require('./login-agent-access.cjs');
const {createLoginItem}=require('./login-item.cjs');
const {firstLoginSettings}=require('./first-login.cjs');
const {setTimeout:wait}=require('node:timers/promises');
const {makePermissions}=require('./mac-permissions.cjs');
const {consoleMode,sameScreen}=require('./console-state.cjs');
const {createVirtualDisplay}=require('./virtual-display.cjs');
const {createWinDisplay}=require('./win-display.cjs');
const {Controller}=require('./session.cjs');
const {selectHostDisplay,currentPrimary}=require('./host-display.cjs');
const {createExporter}=require('./export.cjs');
const {createInput}=require('./input.cjs');
const {createHudOverlayController}=require('./hud-overlay.cjs');
const {createWifiProbe}=require('./wifi-probe.cjs');
const {createServiceHostIpc,createStopEventWatcher,parseStopEventName,isWinSessionLocked}=require('./win-service-host.cjs');
const {createWinServiceClient,isProcessElevated}=require('./win-service-client.cjs');

const page=path.join(__dirname,'../renderer/index.html');
const isMac=process.platform==='darwin';
const isWin=process.platform==='win32';
const review=isMac && app.isPackaged && app.commandLine.hasSwitch('review-login');
const macBackgroundHost=isMac && app.isPackaged && app.commandLine.hasSwitch('background-host');
const winServiceHost=isWin && (app.commandLine?.hasSwitch?.('service-host') || process.argv.includes('--service-host'));
const backgroundHost=macBackgroundHost || winServiceHost;
const detachedHost=macBackgroundHost && process.argv.includes('--detached-host');
const background=review || backgroundHost;
// Only fixed phases. No content, device identifiers, input or auth metrics.
function status(phase) {
  if (!background) return;
  try {require('node:fs').writeSync(1,JSON.stringify({phase,pid:process.pid,version:app.getVersion()})+'\n');}
  catch {}
}
function installPermissions(wc,controller,state) {
  const origin=pathToFileURL(page).href;
  function permitted(sender,name,details) {
    if (sender!==wc || sender.isDestroyed() || !details?.isMainFrame ||
        sender.getURL()!==origin || (details.requestingUrl && details.requestingUrl!==origin)) return false;
    if (name==='clipboard-sanitized-write') return !state.session;
    const c=controller.active;
    if (!c?.link.ready || state.session!==c.view) return false;
    return name==='local-network' || name==='local-network-access';
  }
  wc.session.setPermissionCheckHandler((w,n,_o,d)=>permitted(w,n,d));
  wc.session.setPermissionRequestHandler((w,n,cb,d)=>cb(permitted(w,n,d)));
}
function buildWindow({show=true,partition}={}) {
  const dark=nativeTheme?.shouldUseDarkColors===true;
  const win=new BrowserWindow({title:'Uni Remote',width:960,height:640,minWidth:840,minHeight:560,
    backgroundColor:windowBackground(dark),show,autoHideMenuBar:true,
    ...(isMac ? {titleBarStyle:'hiddenInset',trafficLightPosition:{x:16,y:18}} : {}),
    ...(!isMac && app.isPackaged ? {icon:path.join(process.resourcesPath,'uni-remote.png')} : {}),
    webPreferences:{partition,preload:path.join(__dirname,'preload.cjs'),nodeIntegration:false,
      sandbox:true,contextIsolation:true,webSecurity:true,backgroundThrottling:false,
      webviewTag:false,spellcheck:false,devTools:!app.isPackaged}});
  if (!isMac) {
    win.setMenu?.(null);
    win.removeMenu?.();
  }
  const wc=win.webContents;
  wc.setWindowOpenHandler(()=>({action:'deny'}));
  wc.on('will-navigate',e=>e.preventDefault());
  wc.on('will-attach-webview',e=>e.preventDefault());
  wc.session.setPermissionRequestHandler((_wc,_p,cb)=>cb(false));
  wc.session.setPermissionCheckHandler(()=>false);
  return win;
}
const access=makePermissions({platform:process.platform,systemPreferences});
const permissions=access.check;

// Local preflight for support and build verification. Does not ask for access,
// start listeners, capture pixels, create device credentials or inject input.
async function diagnostic() {
  const win=buildWindow({show:false,partition:'diagnostic'});
  const p=permissions();
  const primary=currentPrimary(screen);
  const info={name:'Uni Remote',platform:process.platform,arch:process.arch,
    version:app.getVersion(),electron:process.versions.electron,permissions:p,
    display:primary ? {width:Math.round(primary.bounds.width*primary.scaleFactor),
      height:Math.round(primary.bounds.height*primary.scaleFactor),hz:primary.displayFrequency}:null,
    privateInterfaces:interfaces().length};
  const ready=new Promise((resolve,reject)=>{
    const guard=setTimeout(()=>reject(Error('UI 启动超时')),8000);
    ipcMain.on('uni:cmd',(event,action)=>{
      if(event.sender!==win.webContents || action!=='initial') return;
      clearTimeout(guard);resolve();
    });
  });
  await Promise.all([win.loadFile(page),ready]);
  info.interfaceReady=true;
  const current=macConsole(app.isPackaged);
  if (current) {
    info.session=current.session();
    info.canPost=access.canPost();
    info.primarySupport=!!current.display;
    if (primary && current.display?.sleepingPrimary) {
      info.sleepingPrimary=current.display.sleepingPrimary(primary.id>>>0)===true;
    }
    if (current.display?.reusable) info.reusableVirtualModes=await current.display.reusable();
    info.firstLoginInstalled=current.firstLoginInstalled?.()===true;
    // Diagnostics run with an isolated profile but report the OS registration.
    info.loginItem=createLoginItem({app, platform:process.platform, busy:()=>true}).read();
    info.preLogin=require('./login-readiness.cjs').readLoginReadiness();
    info.osLocked=powerMonitor.getSystemIdleState(1)==='locked';
    if (process.argv.includes('--diagnose-session') && p.screen && info.session.locked && current.inventory) {
      info.authenticationSurface=await current.inventory();
    }
  }
  info.nativeVideo=!!nativeVideo(win,app.isPackaged);
  if (process.platform==='win32') {
    const winDisplay=createWinDisplay(app.isPackaged);
    info.primarySupport=!!winDisplay;
  }
  info.inputBindingsLoaded=typeof createInput(screen,{outputReady:outputPolicy(current).ready}).handle==='function';
  console.log(JSON.stringify(info));
  win.destroy();
}

async function boot() {
  const dir=app.getPath('userData');
  const pref=sharingPreference(dir);
  const themePref=themePreference(dir);
  let themeMode=themePref.read();
  if (nativeTheme) nativeTheme.themeSource=themeMode;
  const name=(os.hostname().replace(/\.local$/i,'').replace(/[\p{Cc}\p{Cf}]/gu,'').trim()||'电脑').slice(0,64);
  const platform=process.platform;
  const machine=macConsole(app.isPackaged);
  const output=outputPolicy(machine);
  const win=buildWindow({show:!background && (!machine || output.ready())});
  const native=nativeVideo(win,app.isPackaged);
  const winDisplay=platform==='win32' && native ? createWinDisplay(app.isPackaged) : null;
  const displayApi=isMac ? machine?.display : winDisplay;
  const primary=native && displayApi ? createVirtualDisplay({api:displayApi,screen,
    onRestoreError:message=>{if(!disposed) warn(message);}}):null;
  const canAuthenticate=!!(native && machine?.inventory);
  const options={dir,name,platform,nativeVideo:!!native,nativeAudio:native?.audioHost===true,nativeHdr:native?.hdrHost===true,independentDisplay:!!primary,localPath:machine?.localPath,
    onLocalNetworkDenied:()=>{state.localNetworkDenied=true;},
    classifyControl:native?.classifyControl,
    lockScreen:canAuthenticate,displayHints:typeof machine?.display?.reusable==='function'};
  const defaultDir=path.join(app.getPath('appData'),'Uni Remote');
  let canChoose=()=>false;
  let local=()=>consoleMode({session:machine?.session(),requiresSession:true,
    lockEvent:powerMonitor.getSystemIdleState(1)==='locked'})==='desktop';
  const selection=isMac && app.isPackaged ? controllerMenu({app,win,dialog,dir,defaultDir,options,local:()=>local(),canChoose:()=>canChoose()}) : null;
  const selected=selection ? await selection.start() : {pairing:await makePairing(options)};
  if (!selected || win.isDestroyed()) {app.quit();return;}
  let {pairing}=selected;
  const {valid}=selected;
  const viewerProfile=typeof valid==='function';
  const wc=win.webContents;
  const wifiProbe=createWifiProbe({platform});
  const state={name,platform,version:app.getVersion(),theme:themeMode,nativeVideo:!!native,
    nativeAudio:native?.audioViewer===true,
    nativeHdr:native?.hdrViewer===true,
    hudOverlay:native?.hudOverlay===true,exportChunks:true,addresses:[],port:PORT,enabled:false,devices:[],trusted:[],
    permissions:permissions(),canPost:access.canPost(),wifi:wifiProbe.current(),session:null,error:''};
  let serviceHostState=null;
  let winService=null;
  if (isWin && !viewerProfile) {
    state.winService={
      supported:false,
      installed:false,
      running:false,
      mode:'user',
      elevated:isProcessElevated({platform}),
      busy:false,
      error:''
    };
  }
  const serviceActive=()=>state.winService?.mode==='service';
  if (review && app.commandLine.hasSwitch('review-headless') && native) {
    const target=app.commandLine.getSwitchValue('review-login');
    if (allowed(target)) state.reviewTarget=target+':'+PORT;
  }
  const trialRole=native?.trialLib && isMac && app.isPackaged &&
    process.argv.includes('--flash-lab') && pairing.trusted().length===1
      ? (review && !backgroundHost && state.reviewTarget?'viewer':detachedHost && !review && !viewerProfile?'host':null)
      : null;
  const trialPeer=trialRole?pairing.trusted()[0].id:null;
  state.flashAvailable=trialRole==='viewer';
  let controller,server,lan,blocker,loginWindow,listenEpoch=0,disposed=false,activeDisplay,hostingChanges=0,preVirtualBounds=null;
  let permissionsPending=false,permissionEpoch=0;
  // User login items run after a graphical login. They cannot establish
  // pre-login access and must never be enabled as a side effect of hosting.
  const standardProfile=isMac && app.isPackaged && dir===defaultDir && !viewerProfile;
  state.viewerProfile=viewerProfile;
  const loginItem=createLoginItem({app,platform,standardProfile,busy:()=>disposed || !!state.session});
  state.standardProfile=standardProfile;
  const installed=()=>machine?.firstLoginInstalled?.()===true;
  const firstLogin=standardProfile
    ? firstLoginSettings({dir,pairing,enabled:()=>state.enabled,
        installed,checkAccess:createAgentAccess({installed}),
        approved:()=>loginItem.read()?.enabled===true,
        ready:()=>{
          const p=permissions();
          return canAuthenticate && p.screen && p.input && access.canPost()===true;
        },
        foreground:()=>!state.session && available() && !win.isDestroyed() && win.isFocused(),
        confirm:async options=>(await dialog.showMessageBox(win,options)).response===1,
        open:target=>shell.openPath(target)}) : null;
  function readStartup() {
    state.loginItem=viewerProfile?null:loginItem.read();
    state.firstLogin=firstLogin?.read()??null;
    if (state.loginItem) state.preLogin=require('./login-readiness.cjs').readLoginReadiness();
  }
  // On win32, do not latch locked=true at boot: cold-boot logon fires
  // WTS_SESSION_LOGON (not WTS_SESSION_UNLOCK), and live winDesktopState()===2
  // already enforces lock-screen blocking dynamically without latching.
  let locked=isWin ? false : powerMonitor.getSystemIdleState(1)==='locked', suspended=false,recovery;
  function mode() {
    try {
      if (recovery && !recovery.ready()) return 'blocked';
      const lockState=isWin ? isWinSessionLocked(native,locked,controller?.active?.video ?? null) : locked;
      return consoleMode({session:machine?.session(),lockEvent:lockState,asleep:suspended,disposed,canAuthenticate,requiresSession:isMac});
    } catch {return 'blocked';}
  }
  const available=()=>!disposed && !suspended && !(isWin ? isWinSessionLocked(native,locked,controller?.active?.video ?? null) : locked) && (!machine || mode()==='desktop');
  local=()=>available() && mode()==='desktop' && !state.session && !firstLogin?.busy;
  canChoose=()=>!hostingChanges && !server && !state.enabled;
  readStartup();
  const canHost=()=>!viewerProfile && state.enabled && !firstLogin?.busy && mode()!=='blocked';
  wc.on('before-input-event',(_event,key)=>{
    const watching=state.session?.role==='viewer' && state.session.phase==='streaming';
    const localMacShortcut=isMac && key.meta && (
      ['KeyW','KeyQ'].includes(key.code) ||
      (key.control && !key.alt && !key.shift && key.code==='KeyF')
    );
    wc.setIgnoreMenuShortcuts(watching && !localMacShortcut);
  });
  function stopBlocker() {
    if (blocker===undefined) return;
    const id=blocker;
    blocker=undefined;
    try {powerSaveBlocker.stop(id);} catch {}
  }
  function startBlocker(type) {
    stopBlocker();
    if (!disposed) blocker=powerSaveBlocker.start(type);
  }
  const emit=(type,body)=>{
    if (type==='begin' && body?.role==='viewer' && !body.authentication) startBlocker('prevent-app-suspension');
    if (!disposed && !wc.isDestroyed() && (!recovery || recovery.ready())) wc.send('uni:event',type,body);
  };
  function endActivity() {
    const current=loginWindow;
    loginWindow=undefined;
    current?.release();
  }
  let previousPhase, fullscreenTopMonitor;
  function syncFullscreenTopInset() {
    if (platform!=='darwin' || !state.fullscreen || win.isDestroyed()) {
      state.fullscreenTopInset=0;
      return;
    }
    const measured=fullscreenTopMonitor?.getTopInset?.() ?? measureMacFullscreenTopInset({platform,win,screen});
    if (typeof measured==='number' && Number.isFinite(measured) && measured>=0) {
      state.fullscreenTopInset=measured;
    } else {
      delete state.fullscreenTopInset;
    }
  }
  function update(){
    if (state.session?.phase==='handoff') {
      activeDisplay=undefined;
      endActivity();
    }
    if (serviceActive() && serviceHostState) {
      state.enabled=serviceHostState.enabled===true;
      state.trusted=Array.isArray(serviceHostState.trusted) ? serviceHostState.trusted : [];
      if (!controller.active) state.session=serviceHostState.session || null;
    } else {
      state.trusted=pairing.trusted();
    }
    state.addresses=interfaces().map(i=>i.address);
    if (background) {
      const s=state.session;
      const phase=!s ? (state.error?'failed':'idle') : s.phase==='streaming' ?
        (!s.authentication?'desktop':s.loginControl?'confirmed':'preview') :
        ['login','connecting','negotiating','handoff'].includes(s.phase)?s.phase:'blocked';
      if (phase!==previousPhase) {previousPhase=phase;status(phase);}
    }
    fullscreenTopMonitor?.sync();
    syncFullscreenTopInset();
    emit('state',state);
  }
  function warn(message) { state.error=message; update(); }
  function refreshWifi() {
    void wifiProbe.refresh(info=>{
      if (disposed) return;
      if (JSON.stringify(state.wifi)===JSON.stringify(info)) return;
      state.wifi=info;
      update();
    });
  }
  refreshWifi();
  let hudOverlay;
  fullscreenTopMonitor=createMacFullscreenTopMonitor({
    platform,
    win,
    screen,
    state,
    onChange:(active,topInset)=>{
      if (typeof topInset==='number' && Number.isFinite(topInset) && topInset>=0) {
        state.fullscreenTopInset=topInset;
      }
      emit('fullscreenTop',{
        active,
        ...(typeof topInset==='number' && Number.isFinite(topInset) && topInset>=0 ? {topInset} : {})
      });
    },
    onInsetChange:topInset=>{
      if (typeof topInset==='number' && Number.isFinite(topInset) && topInset>=0 &&
          state.fullscreenTopInset!==topInset) {
        state.fullscreenTopInset=topInset;
        emit('fullscreenTop',{active:fullscreenTopMonitor.isActive(),topInset});
      }
    }
  });
  const setFullscreen=installFullscreen({win,state,changed:()=>{
    if (!state.fullscreen) hudOverlay?.clear();
    fullscreenTopMonitor.sync();
    syncFullscreenTopInset();
    emit('state',state);
  }});
  const exportStats=createExporter({
    getSession:()=>disposed || state.session?.authentication ? null : state.session,
    pick:options=>dialog.showSaveDialog(win,options),
    request:payload=>emit('exportPull',payload),
    notify:(id,message,token)=>emit('exportResult',{id,message,token})
  });
  const onEnd=(_role,{resuming=false}={})=>{
    hudOverlay?.clear();
    fullscreenTopMonitor?.stop();
    endActivity();
    exportStats.cancel();
    activeDisplay=undefined;
    const savedBounds=preVirtualBounds;
    preVirtualBounds=null;
    if (platform==='win32') { try { native?.winVddSetHdr?.(false); } catch {} }
    const released=primary?.release();
    stopBlocker();
    if(!disposed) {
      if (!wc.isDestroyed()) wc.setIgnoreMenuShortcuts(false);
      globalShortcut.unregister('CommandOrControl+Alt+Shift+Escape');
      if (resuming) return;
      if (output.ready() && win.isFullScreen()) win.setFullScreen(false);
      win.setTitle('Uni Remote');
      if (savedBounds) {
        Promise.resolve(released).catch(()=>{}).finally(()=>{
          if (disposed || win.isDestroyed() || state.session || primary?.active || win.isMinimized()) return;
          const restored=currentPrimary(screen);
          const area=restored?.workArea ?? restored?.bounds;
          if (!area || !(area.width>0) || !(area.height>0)) return;
          const w=Math.min(savedBounds.width,area.width);
          const h=Math.min(savedBounds.height,area.height);
          const x=Math.round(Math.min(Math.max(savedBounds.x,area.x),area.x+Math.max(0,area.width-w)));
          const y=Math.round(Math.min(Math.max(savedBounds.y,area.y),area.y+Math.max(0,area.height-h)));
          try { win.setPosition(x,y); } catch {}
        });
      }
    }
  };
  async function prepare(useNative,settings,authentication=false,mayCreateLoginDisplay=false,loginMode) {
    if (useNative!==true) throw Error('仅支持原生视频链路，拒绝兼容回退连接。');
    const saved=controller.active;
    const inSession=()=>saved===controller.active && state.enabled && mode()===(authentication?'login':'desktop');
    const needsLayout=!authentication && settings.virtual===true;
    // A just-created screen may be online before it becomes drawable.
    // Native code checks ownership and every mutation while registering it.
    // No capture or input is granted until an independent final read below.
    const alive=()=>inSession() && (needsLayout || output.ready());
    if (!inSession()) throw Error('系统会话已改变，请重新连接。');
    if (authentication && (!saved.link.loginRequired || !saved.link.trustedReconnect))
      throw Error('系统登录仅向双方已记住的设备开放。');
    const independentLogin=authentication && mayCreateLoginDisplay===true && !!loginMode && !!primary;
    // A missing output is distinct from a sleeping physical display. The
    // privileged and Aqua agents both revalidate the hardware before creation.
    if (detachedHost && machine?.physicallyDetached?.()!==true)
      throw Error('被控 Mac 已接入显示器或状态未知，已停止本次无屏测试。');
    const detachedLogin=detachedHost && independentLogin;
    let provision=independentLogin && !output.ready() && machine?.loginOutput?.eligible()===true;
    if (!provision && !detachedLogin) output.requireReady(needsLayout || independentLogin);
    permissionEpoch++;
    state.permissions=permissions();
    if (!state.permissions.screen) throw Error('请在被控 Mac 上允许屏幕录制，再退出并重新打开应用。');
    if (!state.permissions.input) throw Error('请在被控 Mac 的辅助功能中授权 Uni Remote。');
    state.canPost=access.canPost();
    if (state.canPost===false) throw Error('macOS 未允许 Uni Remote 投递键鼠事件。请检查辅助功能权限后重开应用。');
    if (settings.virtual && (authentication || !primary))
      throw Error('当前系统不能创建独立主屏。');
    let display;
    if (authentication) {
      if (loginWindow) throw Error('登录画面已在准备中。');
      const authorized=()=>{
        if (!inSession() || (detachedLogin && machine.physicallyDetached()!==true) ||
            !saved.link.ready || !saved.link.trustedReconnect || !saved.link.loginRequired ||
            saved.view.role!=='host' || saved.view.phase!=='negotiating' || !saved.view.authentication) return false;
        const p=permissions();
        return p.screen && p.input && access.canPost()===true;
      };
      const trace=(label,value)=>{
        if (detachedLogin && Number.isSafeInteger(value)) status('login-'+label+'-'+value);
      };
      if (detachedLogin) {
        provision=await prepareDetachedLogin({machine,authorized,mode:loginMode,trace})!==null;
        if (!authorized() || loginWindow) throw Error('无屏会话已失效。');
      }
      // Desktop quality is negotiated on the new TLS connection after login.
      loginWindow=createWindowLease({authorized,loginOutput:machine?.loginOutput,
        outputBound:detachedLogin?()=>machine.detachedDrawable():undefined,
        mode:provision?loginMode:null,trace});
      display=await loginWindow.prepare();
      if (!authorized() || display.id!==0 || !loginWindow?.bound() || !output.ready())
        throw Error('系统登录窗口已失效。');
      const bound=loginWindow;
      const input=createInput(screen,{displayId:0,loginSurface:display,
        outputReady:turn=>loginWindow===bound && (turn?.consoleLogin===true || mode()==='login') && bound.bound() && output.ready(),
        authorize:turn=>{
          const ok=alive() && saved.link.ready && saved.link.trustedReconnect &&
            saved.view.loginControl===true && saved.view.phase==='streaming' &&
            permissions().screen && permissions().input && access.canPost()===true;
          if (turn && ok) turn.consoleLogin=true;
          return ok;
        },
        loginOwner:()=>saved.video?.loginOwner?.()??0});
      activeDisplay=display;
      win.setTitle('系统登录 · Uni Remote');
      return {input,display,virtual:false};
    }
    if (settings.virtual && !win.isDestroyed() && !win.isMinimized()) {
      preVirtualBounds=win.getBounds();
    }
    display=await selectHostDisplay({screen,primary,settings,alive});
    const hz=primary?.verifiedHz;
    if (saved.trial && (!needsLayout || !Number.isFinite(hz) || Math.abs(hz-120)>=1 || !primary.valid())) {
      throw Error('未能独立确认 4K 120 Hz 主屏。');
    }
    if (primary?.valid() && Number.isFinite(hz)) {
      // Chromium may round 119.88 to 119. Apply the independently verified
      // mode refresh rate to desktop capture pacing, not only lab trials.
      display={...display,displayFrequency:hz};
    }
    output.requireReady();
    if (needsLayout) output.requireReady(true);
    if (!alive()) throw Error('会话已结束');
    if (currentPrimary(screen)?.id!==display.id) {
      throw Error('未找到可共享的主屏，请检查录屏权限和显示器连接。');
    }
    if (!permissions().screen || !permissions().input || access.canPost()===false || !sameScreen(display,currentPrimary(screen)))
      throw Error('准备期间权限或显示模式已改变。');
    const ownWindow=!isMac && !win.isDestroyed() ? {
      hwnd:win.getNativeWindowHandle(),
      isDestroyed:()=>win.isDestroyed(),
      minimize:()=>{if(!win.isDestroyed()) win.minimize();},
      toggleMaximize:()=>{
        if (win.isDestroyed()) return;
        if (win.isMaximized()) win.unmaximize();
        else win.maximize();
      },
      close:()=>{if(!win.isDestroyed()) win.close();},
      isMaximized:()=>!win.isDestroyed() && win.isMaximized(),
      unmaximize:()=>{if(!win.isDestroyed()) win.unmaximize();},
      focus:()=>{if(!win.isDestroyed()) win.focus();}
    } : undefined;
    const input=createInput(screen,{displayId:display.id,ownWindow,
      authorize:turn=>{
        const ok=inSession();
        if (turn && ok) turn.consoleDesktop=true;
        return ok;
      },
      outputReady:turn=>(turn?.consoleDesktop===true || mode()==='desktop') &&
        sameScreen(display,turn?.display ?? currentPrimary(screen)) && output.ready()});
    activeDisplay=display;
    if (!authentication) startBlocker('prevent-display-sleep');
    win.setTitle(authentication?'系统登录 · Uni Remote':'正在共享主屏 · Uni Remote');
    if (!authentication) {
      if (!backgroundHost && !win.isVisible() && output.ready()) win.showInactive();
      if (settings.virtual && output.ready() && !win.isDestroyed() && !win.isMinimized()) {
        const bounds=win.getBounds();
        win.setPosition(Math.round(display.bounds.x+Math.max(0,display.bounds.width-bounds.width)/2),
          Math.round(display.bounds.y+Math.max(0,display.bounds.height-bounds.height)/2));
      }
      saved.view.shortcut=globalShortcut.register('CommandOrControl+Alt+Shift+Escape',()=>controller.stop());
    }
    return {input,display,virtual:settings.virtual===true};
  }
  async function inspectDisplays() {
    // Read only active Uni Remote mode codes. This helper cannot change
    // the display arrangement or enumerate apps, windows or device names.
    if (!canHost() || mode()!=='login') return null;
    const modes=await machine?.display?.reusable?.();
    return canHost() && mode()==='login' ? modes : null;
  }
  const trialAllowed=trialRole ? (role,link)=>{
    if (disposed || role!==trialRole || !link.ready || !link.trustedReconnect || link.loginRequired ||
        link.firstLogin || link.peerId!==trialPeer || mode()!=='desktop' ||
        !pairing.trusted().some(p=>p.id===trialPeer && p.platform==='darwin')) return false;
    return role==='host'?state.enabled && machine?.physicallyDetached?.()===true
      :!state.enabled && available() && !win.isDestroyed() && (!viewerProfile || valid());
  }:undefined;
  controller=new Controller({pairing,native,state,emit,update,prepare,onEnd,inspectDisplays,trialAllowed,
    manualLoginConfirmation:isMac,canResume:()=>available() && (!viewerProfile || valid()),onPair:role=>{
    if(role==='host' && available() && !backgroundHost && !win.isVisible() && output.ready()) {
      win.showInactive();
    }
  }});
  installPermissions(wc,controller,state);
  hudOverlay=createHudOverlayController({
    getViewer:()=>controller.active?.view?.role==='viewer' && controller.active.native ? controller.active.video : null,
    isAllowed:()=>!disposed && state.fullscreen===true && state.session?.role==='viewer' &&
      state.session.phase==='streaming' && !state.session.authentication && !controller.active?.trial
  });

  async function enable(value,restore=false) {
    if (viewerProfile || selection?.busy) return;
    if (serviceActive() && value) return;
    ++hostingChanges;
    try {await setHosting(value,restore);} finally {--hostingChanges;}
  }
  async function setHosting(value,restore) {
    if (value && state.enabled && server) return;
    const epoch=++listenEpoch;
    if(!value) {
      state.enabled=false;
      const oldServer=server; server=undefined;
      if (oldServer) {
        await new Promise(resolve=>{
          let done=false;
          const finish=()=>{if(!done){done=true;resolve();}};
          oldServer.once('close',finish);
          try { oldServer.close(finish); } catch { finish(); }
        });
      }
      if(state.session?.role==='host') controller.stop();
      try {firstLogin?.revoke();} catch {warn('首次登录授权清除失败，请检查此应用的数据目录。');}
    } else if (!server) {
      if (isMac && !machine) {
        warn('无法核实 macOS 登录状态，已禁止被控。请更新原生组件。');
        return;
      }
      try {
        // The pre-login listener (macOS) or stopping SYSTEM service (Windows)
        // may briefly hold port 49762 during handoff. Retry only on restore.
        let listener;
        const retries=restore && (firstLogin?.active() || isWin) ? 16 : 0;
        const retryDelayMs=isWin ? 250 : 300;
        for (let attempt=0;;attempt++) {
          if (disposed || epoch!==listenEpoch) return;
          try {
            listener=await pairing.listen({host:'0.0.0.0',port:PORT,
              allowAddress:ip=>allowed(ip) && canHost(),isLocked:()=>mode()!=='desktop',
              onSession:(link,ip)=>canHost()?controller.incoming(link,ip):link.close()});
            break;
          } catch (error) {
            if (error?.code!=='EADDRINUSE' || attempt>=retries) throw error;
            await wait(retryDelayMs);
          }
        }
        if (disposed || epoch!==listenEpoch) return listener.close();
        server=listener;
        listener.on('error',()=>{
          if (server!==listener) return;
          void enable(false);
          warn('接入服务中断，已关闭允许被控。');
        });
        state.enabled=true;
      } catch {
        if (epoch===listenEpoch) warn('无法开启接入，请检查防火墙与端口 '+PORT+' 是否被占用。');
        return;
      }
    }
    if (disposed) return;
    // Rewriting unchanged consent on login would revoke the broker's
    // authorization snapshot while it is confirming the handoff.
    try { if (!restore) pref.save(state.enabled); }
    catch {
      warn(state.enabled?'允许被控已临时开启，无法保存设置。':'当前接入已停止，设置保存失败。重启可能恢复旧授权，请检查应用数据目录。');
    }
    readStartup();update();lan?.refresh();
  }
  function enforceHostPermissions() {
    if (state.session?.role==='host' && activeDisplay &&
        (!state.permissions.screen || !state.permissions.input || state.canPost===false)) {
      if (isMac) controller.active?.input?.freeze?.();
      controller.stop('系统权限已更改，请重新检查并连接。');
      return true;
    }
    return false;
  }
  function checkDisplayAndNetwork() {
    if (state.session?.role==='host' && activeDisplay && !state.session.authentication &&
        (!sameScreen(activeDisplay,currentPrimary(screen)) || (primary?.active && !primary.valid()))) {
      if (isMac) controller.active?.input?.freeze?.();
      controller.stop('主屏已更改，请重新检查并连接。');
    }
    if (state.session?.host && !allowed(state.session.host)) controller.stop('网络已变更，请重新连接。');
  }
  function checkEnvironment() {
    if (disposed) return;
    const before=JSON.stringify([state.permissions,state.canPost,state.addresses,state.nativeHdr]);
    if (state.session?.role!=='viewer') {
      permissionEpoch++;
      state.permissions=permissions();
      state.canPost=access.canPost();
    }
    state.nativeHdr=native?.hdrViewer===true;
    state.addresses=interfaces().map(i=>i.address);
    reconcileConsole();
    if (!enforceHostPermissions()) checkDisplayAndNetwork();
    else if (state.session?.host && !allowed(state.session.host)) controller.stop('网络已变更，请重新连接。');
    if (before!==JSON.stringify([state.permissions,state.canPost,state.addresses,state.nativeHdr])) update();
  }
  function pollEnvironment() {
    if (disposed) return;
    if (isWin && locked && typeof native?.winDesktopState==='function' && native.winDesktopState(null)===0) {
      locked=false;
    }
    const beforeAddresses=JSON.stringify(state.addresses);
    state.addresses=interfaces().map(i=>i.address);
    reconcileConsole();
    checkDisplayAndNetwork();
    if (!disposed && beforeAddresses!==JSON.stringify(state.addresses)) update();
    if (disposed || viewerProfile || state.session?.role==='viewer' || permissionsPending) return;
    const sessionAtStart=state.session;
    const epoch=permissionEpoch;
    permissionsPending=true;
    Promise.all([access.checkAsync(),access.canPostAsync()]).then(([nextPermissions,nextCanPost])=>{
      if (disposed || state.session!==sessionAtStart || epoch!==permissionEpoch) return;
      const before=JSON.stringify([state.permissions,state.canPost]);
      state.permissions=nextPermissions;
      state.canPost=nextCanPost;
      enforceHostPermissions();
      if (!disposed && before!==JSON.stringify([state.permissions,state.canPost])) update();
    },()=>{}).finally(()=>{permissionsPending=false;});
  }
  function reconcileConsole() {
    if (disposed || !state.session) return;
    if (controller.active?.trial && !trialAllowed?.(state.session.role,controller.active.link)) {
      controller.active.input?.freeze?.();
      controller.stop('性能对照授权或环境已变化。');
      return;
    }
    if (viewerProfile && !valid()) {
      controller.stop('主控资料或信任记录已改变，连接已停止。请重新打开应用。');
      return;
    }
    const actual=mode();
    if (state.session.role==='host' && state.session.authentication && actual==='desktop') {
      // The authenticated console may retire the temporary output while
      // unlocking. Announce the new state only after the manual confirmation.
      controller.active?.input?.freeze?.();
      controller.consoleReady();
      return;
    }
    if (state.session.role==='host' && activeDisplay &&
        (!output.ready() || (state.session.authentication && actual==='login' && !loginWindow?.bound()))) {
      controller.active?.input?.freeze?.();
      controller.stop(SLEEP_MESSAGE);
      return;
    }
    if (state.session.role==='host' && state.session.authentication) {
      if (actual!=='login') {
        controller.active?.input?.freeze?.();
        controller.endLoginMedia();
      }
    } else if (state.session.role==='host' ? actual!=='desktop' : !available()) {
      controller.active?.input?.freeze?.();
      controller.stop('系统锁定或睡眠，桌面共享已停止。');
    }
  }
  async function showPermission(which) {
    if(!isMac || state.session) return;
    if (!access.request(which)[which] || (which==='input' && access.canPost()===false)) {
      const pane=which==='screen'?'ScreenCapture':'Accessibility';
      await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_'+pane);
    }
    checkEnvironment();
  }
  function failedRevocation() {
    void enable(false);
    warn('接入已停止。首次登录授权未能完整清除，重启前请检查设置并重新撤销。');
  }
  async function configureFirstLogin(action,payload) {
    if (!firstLogin || firstLogin.busy || state.session || !available() || !win.isFocused()) return;
    try {
      if (action!=='firstLogin' && payload!==undefined) return;
      const operation=action==='firstLogin'?firstLogin.change(payload):firstLogin.permissions();
      if (firstLogin.busy && !disposed) {state.firstLogin=firstLogin.read();update();}
      await operation;
    } catch {
      if (action==='firstLogin' && payload===null) failedRevocation();
      else warn('更新首次登录设置失败，请检查已安装的组件及授权。');
    }
    if (!disposed) {readStartup();update();}
  }
  function applyWinServiceStatus(wsStatus,errorText) {
    if (!state.winService) return;
    const running=wsStatus?.running===true;
    state.winService.supported=wsStatus?.supported===true;
    state.winService.installed=wsStatus?.installed===true;
    state.winService.running=running;
    state.winService.mode=running ? 'service' : 'user';
    if (errorText!==undefined) state.winService.error=errorText;
    if (!running) {
      const hadServiceSession=Boolean(serviceHostState?.session && !controller.active);
      serviceHostState=null;
      if (hadServiceSession) state.session=null;
    }
  }
  function applyServiceHostSnapshot(snapshot) {
    if (disposed || !snapshot || !serviceActive()) return;
    const prevPairingId=serviceHostState?.session?.phase==='pairing' ? serviceHostState.session.id : null;
    serviceHostState=snapshot;
    if (state.winService) state.winService.error='';
    if (snapshot.session?.phase==='pairing' && snapshot.session.id!==prevPairingId &&
        available() && !win.isDestroyed() && !win.isVisible()) {
      win.showInactive();
    }
    update();
  }
  function handleServicePipeDisconnect() {
    if (disposed || !winService || !state.winService || state.winService.busy) return;
    void winService.queryStatus().then(wsStatus=>{
      if (disposed || !state.winService || state.winService.busy) return;
      const wasService=serviceActive();
      applyWinServiceStatus(wsStatus);
      if (wasService && !serviceActive()) {
        if (!controller.active) state.session=null;
        state.enabled=false;
        lan?.refresh();
        update();
      }
    }).catch(()=>{});
  }
  async function reloadLocalPairing() {
    if (controller.active || server) return;
    try {
      const fresh=await makePairing(options);
      if (disposed || controller.active || server) return;
      pairing=fresh;
      controller.pairing=fresh;
      state.trusted=pairing.trusted();
    } catch {
      warn('未能重新读取信任设备列表，请稍后刷新。');
    }
  }
  async function handleWinServiceAction(action) {
    if (!winService || !state.winService) return {ok:false,error:'当前系统不支持 Windows 系统服务模式。'};
    if (state.winService.busy) return {ok:false,error:'正在切换运行模式，请稍候。'};
    if (action==='refresh') {
      state.winService.error='';
      const wsStatus=await winService.queryStatus();
      const wasService=serviceActive();
      applyWinServiceStatus(wsStatus,wsStatus.error || '');
      if (serviceActive()) {
        try {
          await winService.connectPipe({keepReconnecting:true});
          const snap=await winService.sendCommand('status',{},{timeoutMs:2500});
          if (snap) serviceHostState=snap;
        } catch {}
      } else if (wasService) {
        winService.disconnectPipe();
        await reloadLocalPairing();
      }
      lan?.refresh();
      update();
      return {ok:true,winService:{...state.winService}};
    }
    const hasActiveSession=()=>Boolean(controller.active || serviceHostState?.session || state.session);
    if (action==='install' || action==='start') {
      if (hasActiveSession()) {
        state.winService.error='当前有正在进行的连接，请先断开后再切换为系统服务模式。';
        update();
        return {ok:false,error:state.winService.error};
      }
      state.winService.busy=true;
      state.winService.error='';
      update();
      const result=await winService.enableService({
        userData:dir,
        appDir:app.isPackaged ? '' : app.getAppPath(),
        electronExe:process.execPath,
        hasActiveSession,
        stopLocalHost:async()=>{
          const wasEnabled=state.enabled===true || Boolean(server);
          if (wasEnabled) await enable(false,true);
          return wasEnabled;
        },
        restoreLocalHost:async()=>{
          if (!disposed) await enable(true,true);
        }
      });
      if (disposed) return {ok:false,error:'窗口已关闭'};
      state.winService.busy=false;
      if (result.status) applyWinServiceStatus(result.status,result.ok ? '' : (result.error || ''));
      else state.winService.error=result.ok ? '' : (result.error || '');
      if (result.ok && result.hostStatus) serviceHostState=result.hostStatus;
      lan?.refresh();
      update();
      return {ok:result.ok,error:result.error || '',winService:{...state.winService}};
    }
    if (action==='stop' || action==='uninstall') {
      if (hasActiveSession()) {
        state.winService.error='当前有正在进行的连接，请先断开后再切换运行模式。';
        update();
        return {ok:false,error:state.winService.error};
      }
      const wasRunning=serviceActive() || state.winService.running===true;
      state.winService.busy=true;
      state.winService.error='';
      update();
      const result=await winService.disableService({
        userData:dir,
        uninstall:action==='uninstall',
        hasActiveSession,
        reloadUserData:wasRunning ? reloadLocalPairing : undefined,
        startLocalHost:wasRunning ? async()=>{
          if (disposed) return;
          // Service has already exited 0; transition out of service mode before
          // calling enable(true, true) so enable()'s serviceActive() guard allows bind.
          applyWinServiceStatus({
            ...state.winService,
            running:false,
            installed:action==='uninstall' ? false : state.winService.installed
          },'');
          if (pref.read()) await enable(true,true);
        } : undefined
      });
      if (disposed) return {ok:false,error:'窗口已关闭'};
      state.winService.busy=false;
      if (result.status) applyWinServiceStatus(result.status,result.ok ? '' : (result.error || ''));
      else state.winService.error=result.ok ? '' : (result.error || '');
      if (result.ok && wasRunning) {
        serviceHostState=null;
        if (!controller.active) state.session=null;
        if (!server) state.enabled=false;
      }
      lan?.refresh();
      update();
      return {ok:result.ok,error:result.error || '',winService:{...state.winService}};
    }
    return {ok:false,error:'不支持的服务操作。'};
  }
  if (isWin && !viewerProfile) {
    winService=createWinServiceClient({
      platform,
      packaged:app.isPackaged,
      resourcesPath:process.resourcesPath,
      nativeVideo:native,
      onStatus:applyServiceHostSnapshot,
      onDisconnect:handleServicePipeDisconnect
    });
    state.winService.supported=winService.supported;
  }
  const handleWinServiceIpc=async(event,payload)=>{
    if (disposed || event.sender!==wc || event.senderFrame!==wc.mainFrame) {
      return {ok:false,error:'无效的窗口请求。'};
    }
    if (!isWin || viewerProfile || !winService) {
      return {ok:false,error:'当前系统不支持 Windows 系统服务模式。'};
    }
    const action=payload && typeof payload==='object' && !Array.isArray(payload) ? payload.action : null;
    if (!['install','start','stop','uninstall','refresh'].includes(action)) {
      return {ok:false,error:'不支持的服务操作。'};
    }
    return handleWinServiceAction(action);
  };
  ipcMain.handle('uni-remote:win-service',handleWinServiceIpc);

  function handle(event,action,payload,id) {
    if(disposed || event.sender!==wc || event.senderFrame!==wc.mainFrame || selection?.busy) return;
    if (recovery && !recovery.ready() && action!=='stop') return;
    if (viewerProfile && ['loginItem','firstLogin','firstPermissions','allow','permission','forget'].includes(action)) return;
    try {
      switch(action) {
        case 'initial': return update();
        case 'refresh':
          state.localNetworkDenied=false;
          state.error='';
          if (winService) void handleWinServiceAction('refresh').catch(()=>{});
          readStartup();checkEnvironment();refreshWifi();lan?.refresh();return update();
        case 'loginItem':
          if (isMac && available() && win.isFocused() && !state.session && typeof payload==='boolean') {
            state.loginItem=loginItem.set(payload);
            if (!payload && !state.loginItem?.enabled) {
              try {firstLogin?.revoke();} catch {failedRevocation();}
            }
            state.firstLogin=firstLogin?.read()??null;
          }
          return update();
        case 'firstLogin':
        case 'firstPermissions':
          if (id===undefined) void configureFirstLogin(action,payload);
          return;
        case 'stop':
          if (serviceActive() && !controller.active && serviceHostState?.session?.id===id) {
            const cmd=serviceHostState.session.phase==='pairing' ? 'reject' : 'stopSession';
            void winService.sendCommand(cmd,{id}).then(applyServiceHostSnapshot).catch(err=>warn(err.message || '停止服务会话失败'));
            return;
          }
          controller.cancel(id); return;
        case 'approve':
          if (serviceActive() && !controller.active && serviceHostState?.session?.id===id &&
              serviceHostState.session.phase==='pairing') {
            const args={id,remember:payload===true};
            if (typeof serviceHostState.session.code==='string') args.code=serviceHostState.session.code;
            void winService.sendCommand('approve',args).then(applyServiceHostSnapshot).catch(err=>warn(err.message || '批准配对失败'));
            return;
          }
          controller.command(id,action,payload); return;
        case 'confirmLoginSurface':
          if (payload===null && available() && win.isFocused() && win.isVisible() && !win.isMinimized() &&
              state.session?.id===id && state.session?.role==='viewer' && state.session.authentication &&
              (!viewerProfile || valid())) controller.command(id,action,payload);
          return;
        case 'exportStats': void exportStats(id,payload); return;
        case 'exportChunk': exportStats.chunk(id,payload); return;
        case 'exportCancel': exportStats.cancel(id,payload); return;
        case 'layout':
          controller.command(id,action,payload);
          if (controller.active?.id===id) hudOverlay?.onLayout(payload,state.fullscreen===true);
          return;
        case 'hudFrame':
          if (controller.active?.id===id) hudOverlay?.onFrame(payload);
          return;
        case 'hudClear':
          if (controller.active?.id===id) hudOverlay?.clear();
          return;
        case 'fullscreen': return setFullscreen(payload,id);
        case 'theme':
          if (id===undefined && ['system','dark','light'].includes(payload)) {
            themeMode=normalizeTheme(payload);
            state.theme=themeMode;
            if (nativeTheme) nativeTheme.themeSource=themeMode;
            if (!win.isDestroyed()) win.setBackgroundColor(windowBackground(nativeTheme?.shouldUseDarkColors===true));
            try { themePref.save(themeMode); } catch {}
            update();
          }
          return;
        case 'allow':
          if(typeof payload==='boolean' && (!state.session || !payload)) {
            state.error='';
            if (serviceActive()) {
              void winService.sendCommand('setEnabled',{enabled:payload})
                .then(applyServiceHostSnapshot)
                .catch(err=>warn(err.message || '无法更新系统服务接入设置'));
            } else {
              void enable(payload).catch(()=>warn('无法保存接入设置'));
            }
          }
          return;
        case 'permission':
          if(['input','screen'].includes(payload)) void showPermission(payload).catch(()=>warn('请打开系统设置，手动授权。'));
          return;
        case 'forget':
          if(typeof payload==='string') {
            if (serviceActive()) {
              void winService.sendCommand('forget',{id:payload})
                .then(snap=>{
                  try { pairing.forget(payload); } catch {}
                  applyServiceHostSnapshot(snap);
                })
                .catch(err=>warn(err.message || '无法移除系统服务中的信任设备'));
              return;
            }
            try { pairing.forget(payload);firstLogin?.revoke(payload);readStartup();update(); }
            catch {
              void enable(false);
              warn('当前已撤销并关闭接入，但无法保存撤销记录。重启可能恢复旧信任，请检查存储后重新撤销。');
            }
          }
          return;
        case 'flash':
          if (id!==undefined || !state.flashAvailable || state.enabled || state.session ||
              typeof payload!=='string' ||
              !win.isFocused() || !win.isVisible() || win.isMinimized() || !available() ||
              (viewerProfile && !valid()) || !pairing.trusted().some(p=>p.id===trialPeer)) return;
          state.error='';
          controller.connect(app.commandLine.getSwitchValue('review-login'),PORT,
            {width:3840,height:2160,fps:120,virtual:true,cursorMode:'local'},payload);
          return;
        case 'connect':
          if (state.session || firstLogin?.busy) return;
          if (review) status('ui-connect-request');
          // Two attempts can fail the same preflight check before a session
          // exists. Deliver the reset even when there is no connecting phase.
          if (state.error || state.localNetworkDenied) {
            state.error='';state.localNetworkDenied=false;update();
          }
          if (viewerProfile && !valid()) return warn('主控资料或信任记录已改变，请重新打开应用。');
          if (!available()) {
            warn('无法确认本机桌面已解锁。若解锁后仍无法连接，请退出并重新打开 Uni Remote。');
            return;
          }
          refreshWifi();
          controller.connect(payload.host,payload.port,payload.quality);
          return;
        default: controller.command(id,action,payload);
      }
    } catch(error) {warn(error.message || '操作失败，请重试。');}
  }
  ipcMain.on('uni:cmd',handle);
  const check=setInterval(pollEnvironment,2500);
  const gate=setInterval(reconcileConsole,250);
  const powerEvents={
    'suspend':()=>{suspended=true;},
    'resume':()=>{suspended=false;locked=isWin ? (typeof native?.winDesktopState==='function' ? false : locked) : (locked || powerMonitor.getSystemIdleState(1)==='locked');},
    'lock-screen':()=>{locked=true;},
    'unlock-screen':()=>{locked=false;}
  };
  const handlers=Object.entries(powerEvents).map(([event,change])=>[event,()=>{
    change();
    if (event==='lock-screen' || event==='suspend') {
      controller.active?.input?.freeze?.();
      controller.stop('系统锁定或睡眠，共享已停止。');
    }
    else checkEnvironment();
    lan?.refresh();
  }]);
  for(const [event,handlePower] of handlers) powerMonitor.on(event,handlePower);
  const displayEvents=['display-removed','display-added','display-metrics-changed'];
  for(const event of displayEvents) screen.on(event,checkEnvironment);
  win.on('focus',()=>{
    if (disposed) return;
    checkEnvironment();
    if (!state.session && isMac) {readStartup();refreshWifi();update();}
  });
  installHostWindow({app,win,dialog,powerMonitor,platform,state,available:()=>available() && (review || !machine || output.ready()),busy:()=>firstLogin?.busy===true,
    stopHosting:session=>{
      if (controller.active?.view!==session) return;
      controller.stop('本次共享已停止。「允许被控」仍开启，可从已配对的电脑重新连接。');
    }});
  if (review) {
    win.once('focus',()=>status('ui-window-active'));
    win.once('close',()=>status('ui-close'));
    app.once('before-quit',()=>status('ui-quit'));
  }
  recovery=installUIRecovery({app,win,powerMonitor,trace:status,
    stop:()=>{
      controller.stop('界面未响应，已停止连接。');
      exportStats.cancel();
    },
    reload:()=>win.loadFile(page),
    restored:()=>{
      if (disposed) return;
      state.error='界面已恢复，请重新连接。';
      checkEnvironment();
      update();
    }
  });
  wc.on('did-start-loading',()=>controller.stop());
  const onThemeUpdated=()=>{
    if (!disposed && !win.isDestroyed()) win.setBackgroundColor(windowBackground(nativeTheme?.shouldUseDarkColors===true));
  };
  nativeTheme?.on?.('updated',onThemeUpdated);
  const onBeforeQuit=()=>{
    stopBlocker();
    if (platform==='win32') { try { native?.winVddSetHdr?.(false); } catch {} }
    try { primary?.release(); } catch {}
  };
  app.once('before-quit',onBeforeQuit);
  win.once('closed',()=>{
    disposed=true; ++listenEpoch;
    stopBlocker();
    app.off('before-quit',onBeforeQuit);
    hudOverlay?.clear();
    fullscreenTopMonitor?.destroy();
    endActivity();
    ipcMain.off('uni:cmd',handle);
    ipcMain.removeHandler('uni-remote:win-service');
    winService?.close();
    nativeTheme?.off?.('updated',onThemeUpdated);
    clearInterval(check);
    clearInterval(gate);
    for(const [event,handlePower] of handlers) powerMonitor.off(event,handlePower);
    for(const event of displayEvents) screen.off(event,checkEnvironment);
    controller.stop(); try { primary?.release(); } catch {} server?.close(); lan?.close();
  });
  await win.loadFile(page);
  if (disposed) return;
  if (winService) {
    const wsStatus=await winService.queryStatus();
    if (disposed) return;
    applyWinServiceStatus(wsStatus,wsStatus.error || '');
    if (serviceActive()) {
      try {
        await winService.connectPipe({keepReconnecting:true});
        const snap=await winService.sendCommand('status',{},{timeoutMs:2500});
        if (!disposed && snap) serviceHostState=snap;
      } catch {}
    }
  }
  lan=discover({identity:{name,platform,id:pairing.id},advertise:()=>!serviceActive() && canHost(),
    update:devices=>{state.devices=devices;update();},warn});
  if (!viewerProfile && !serviceActive() && pref.read()) await enable(true,true);
  if (!disposed && selection) {
    Menu.setApplicationMenu(Menu.buildFromTemplate([{role:'appMenu'},selection.menu(pairing.id,warn),{role:'editMenu'},fullscreenMenu()]));
  }
  update();
  if (backgroundHost && state.enabled) status('listening');
  if (review) {
    const host=app.commandLine.getSwitchValue('review-login');
    // Wait for the verified launcher's explicit signal. Connect only to a
    // single already pinned Mac. The owner opens the system preview in-app.
    process.once('SIGUSR2',()=>{
      if (disposed || win.isDestroyed() || state.session || !available() || !allowed(host) ||
          state.enabled || (viewerProfile && !valid())) return;
      const pins=pairing.trusted();
      if (pins.length!==1 || pins[0].platform!=='darwin') return;
      try {
        const link=pairing.dial({host,port:PORT,expectedId:pins[0].id});
        link.on('pair',()=>link.close('请核对已有设备信任。'));
        link.on('ready',()=>{
          if (!link.loginRequired || !link.nativeVideo || !link.trustedReconnect ||
              link.peerId!==pins[0].id) link.close('目标不是已受信的系统登录窗口。');
        });
        const independent=app.commandLine.hasSwitch('review-headless');
        controller.attach(link,'viewer',host,{width:3840,height:2160,fps:120,cursorMode:'local',
          ...(independent?{virtual:true}:{})},PORT);
      } catch {warn('无法启动登录预览，请重新连接。');}
    });
    // Launching the review process in the background must not alter the
    // current Space or keyboard focus. The owner opens it from the Dock.
    // The normal activate handler then shows a regular interactive window.
    status('waiting');
  }
}

// Headless Windows NT AUTHORITY\SYSTEM Service Host runtime (--background-host --service-host).
// Creates ZERO BrowserWindows, never opens dialogs/links/DevTools, binds outbound-only
// UDP discovery on ephemeral port 0, routes input through InputWin in UniVideo.dll, and
// serves sanitized host controls over an ACL-protected local named pipe.
async function bootWinServiceHost() {
  const dir=app.getPath('userData');
  const pref=sharingPreference(dir);
  const name=(os.hostname().replace(/\.local$/i,'').replace(/[\p{Cc}\p{Cf}]/gu,'').trim()||'电脑').slice(0,64);
  const native=nativeVideo(null,app.isPackaged);
  const winDisplay=native ? createWinDisplay(app.isPackaged) : null;
  const primary=native && winDisplay ? createVirtualDisplay({api:winDisplay,screen,
    onRestoreError:message=>{if(!disposed) warn(message);}}) : null;
  const options={dir,name,platform:'win32',nativeVideo:!!native,
    nativeAudio:native?.audioHost===true,nativeHdr:native?.hdrHost===true,
    independentDisplay:!!primary,classifyControl:native?.classifyControl,
    lockScreen:false,displayHints:false};
  const pairing=await makePairing(options);
  const state={name,platform:'win32',version:app.getVersion(),nativeVideo:!!native,
    nativeAudio:native?.audioHost===true,nativeHdr:native?.hdrHost===true,
    addresses:interfaces().map(i=>i.address),port:PORT,enabled:false,devices:[],
    trusted:pairing.trusted(),permissions:{screen:true,input:true},canPost:true,
    session:null,error:''};

  let controller,server,lan,blocker,activeDisplay,activeInput,ipcServer,stopWatcher;
  let listenEpoch=0,disposed=false,shuttingDown=false,hostingChanges=0,previousPhase;
  // Never latch locked=true at cold boot on Windows (WTS_SESSION_LOGON does not
  // emit powerMonitor 'unlock-screen'); live winDesktopState()===2 gates boot lock.
  let locked=false, suspended=false;

  function mode() {
    try {
      const lockState=isWinSessionLocked(native,locked,controller?.active?.video ?? null);
      return consoleMode({lockEvent:lockState,asleep:suspended,disposed,canAuthenticate:false,requiresSession:false});
    } catch {return 'blocked';}
  }
  const canHost=()=>!disposed && state.enabled && mode()==='desktop';

  function stopBlocker() {
    if (blocker===undefined) return;
    const id=blocker;
    blocker=undefined;
    try {powerSaveBlocker.stop(id);} catch {}
  }
  function startBlocker(type) {
    stopBlocker();
    if (!disposed) blocker=powerSaveBlocker.start(type);
  }
  function currentHostDisplay() {
    const d=activeDisplay || currentPrimary(screen);
    if (!d) return null;
    const scale=d.scaleFactor || 1;
    return {
      id:d.id,
      width:Math.round((d.bounds?.width || 0)*scale),
      height:Math.round((d.bounds?.height || 0)*scale),
      scaleFactor:scale,
      hz:d.displayFrequency || 0,
      virtual:Boolean(primary?.active)
    };
  }
  function getStatusSnapshot() {
    return {
      mode:'service',
      pid:process.pid,
      enabled:state.enabled===true,
      listening:Boolean(server),
      addresses:state.addresses,
      port:PORT,
      name:state.name,
      id:pairing.id,
      error:state.error,
      session:state.session,
      trusted:pairing.trusted(),
      hostDisplay:currentHostDisplay()
    };
  }
  function update() {
    state.trusted=pairing.trusted();
    state.addresses=interfaces().map(i=>i.address);
    const s=state.session;
    const phase=!s ? (state.error ? 'failed' : 'idle')
      : s.phase==='streaming' ? 'desktop'
      : ['connecting','negotiating','pairing'].includes(s.phase) ? s.phase : 'blocked';
    if (phase!==previousPhase) {previousPhase=phase;status(phase);}
    ipcServer?.notifyStatus();
  }
  function warn(message) {
    state.error=message;
    update();
  }
  function shutdownActiveInput() {
    const inp=activeInput;
    activeInput=undefined;
    if (inp) {
      try { inp.shutdown?.(); } catch {}
    }
  }
  const onEnd=()=>{
    shutdownActiveInput();
    activeDisplay=undefined;
    try { native?.winVddSetHdr?.(false); } catch {}
    try { primary?.release(); } catch {}
    stopBlocker();
  };

  async function prepare(useNative,settings,authentication=false) {
    if (useNative!==true) throw Error('仅支持原生视频链路，拒绝兼容回退连接。');
    if (authentication===true) throw Error('Windows 系统服务模式不支持锁屏登录会话。');
    const saved=controller.active;
    const inSession=()=>saved===controller.active && state.enabled && mode()==='desktop';
    const alive=()=>inSession();
    if (!inSession()) throw Error('系统会话已改变，请重新连接。');
    if (settings.virtual && !primary) throw Error('当前系统不能创建独立主屏。');
    let display=await selectHostDisplay({screen,primary,settings,alive});
    const hz=primary?.verifiedHz;
    if (primary?.valid() && Number.isFinite(hz)) {
      display={...display,displayFrequency:hz};
    }
    if (!alive()) throw Error('会话已结束');
    if (currentPrimary(screen)?.id!==display.id) {
      throw Error('未找到可共享的主屏，请检查显示器连接。');
    }
    if (!sameScreen(display,currentPrimary(screen))) {
      throw Error('准备期间显示模式已改变。');
    }
    shutdownActiveInput();
    const input=createInput(screen,{
      displayId:display.id,
      platform:'win32',
      serviceHost:true,
      nativeVideo:native,
      authorize:turn=>{
        const ok=inSession();
        if (turn && ok) turn.consoleDesktop=true;
        return ok;
      },
      outputReady:turn=>(turn?.consoleDesktop===true || mode()==='desktop') &&
        sameScreen(display,turn?.display ?? currentPrimary(screen))
    });
    activeInput=input;
    activeDisplay=display;
    startBlocker('prevent-display-sleep');
    return {input,display,virtual:settings.virtual===true};
  }

  controller=new Controller({
    pairing,native,state,
    emit:()=>{},
    update,prepare,onEnd,
    manualLoginConfirmation:false,
    canResume:()=>false,
    onPair:()=>update()
  });

  async function enable(value,restore=false) {
    if (disposed) return;
    ++hostingChanges;
    try { await setHosting(value,restore); } finally { --hostingChanges; }
  }
  async function setHosting(value,restore) {
    if (value && state.enabled && server) return;
    const epoch=++listenEpoch;
    if (!value) {
      state.enabled=false;
      const oldServer=server; server=undefined;
      if (oldServer) {
        await new Promise(resolve=>{
          let done=false;
          const finish=()=>{if(!done){done=true;resolve();}};
          oldServer.once('close',finish);
          try { oldServer.close(finish); } catch { finish(); }
        });
      }
      if (state.session?.role==='host') controller.stop();
    } else if (!server) {
      try {
        // Retry transient EADDRINUSE up to 16x250ms for clean GUI -> Service port 49762 handoff.
        let listener;
        const retries=16;
        for (let attempt=0;;attempt++) {
          if (disposed || epoch!==listenEpoch) return;
          try {
            listener=await pairing.listen({host:'0.0.0.0',port:PORT,
              allowAddress:ip=>allowed(ip) && canHost(),
              isLocked:()=>mode()!=='desktop',
              onSession:(link,ip)=>canHost()?controller.incoming(link,ip):link.close()});
            break;
          } catch (error) {
            if (error?.code!=='EADDRINUSE' || attempt>=retries) throw error;
            await wait(250);
          }
        }
        if (disposed || epoch!==listenEpoch) return listener.close();
        server=listener;
        listener.on('error',()=>{
          if (server!==listener) return;
          void enable(false);
          warn('接入服务中断，已关闭允许被控。');
        });
        state.enabled=true;
        state.error='';
      } catch {
        if (epoch===listenEpoch) warn('无法开启接入，请检查防火墙与端口 '+PORT+' 是否被占用。');
        return;
      }
    }
    if (disposed) return;
    try { if (!restore) pref.save(state.enabled); }
    catch { warn(state.enabled ? '允许被控已临时开启，无法保存设置。' : '当前接入已停止，设置保存失败。'); }
    update();
    lan?.refresh();
  }

  function checkDisplayAndNetwork() {
    if (state.session?.role==='host' && activeDisplay &&
        (!sameScreen(activeDisplay,currentPrimary(screen)) || (primary?.active && !primary.valid()))) {
      controller.active?.input?.freeze?.();
      controller.stop('主屏已更改，请重新检查并连接。');
    }
    if (state.session?.host && !allowed(state.session.host)) {
      controller.stop('网络已变更，请重新连接。');
    }
  }
  function reconcileConsole() {
    if (disposed || !state.session) return;
    if (mode()!=='desktop') {
      controller.active?.input?.freeze?.();
      controller.stop('系统锁定或睡眠，桌面共享已停止。');
    }
  }
  function pollEnvironment() {
    if (disposed) return;
    if (locked && typeof native?.winDesktopState==='function' && native.winDesktopState(null)===0) {
      locked=false;
    }
    const beforeAddresses=JSON.stringify(state.addresses);
    state.addresses=interfaces().map(i=>i.address);
    reconcileConsole();
    checkDisplayAndNetwork();
    if (!disposed && beforeAddresses!==JSON.stringify(state.addresses)) update();
  }

  const check=setInterval(pollEnvironment,2500);
  const gate=setInterval(reconcileConsole,250);
  const powerEvents={
    'suspend':()=>{suspended=true;},
    'resume':()=>{suspended=false;locked=typeof native?.winDesktopState==='function' ? false : locked;},
    'lock-screen':()=>{locked=true;},
    'unlock-screen':()=>{locked=false;}
  };
  const handlers=Object.entries(powerEvents).map(([event,change])=>[event,()=>{
    change();
    if (event==='lock-screen' || event==='suspend') {
      controller.active?.input?.freeze?.();
      controller.stop('系统锁定或睡眠，共享已停止。');
    } else {
      pollEnvironment();
    }
    lan?.refresh();
  }]);
  for (const [event,handlePower] of handlers) powerMonitor.on(event,handlePower);
  const displayEvents=['display-removed','display-added','display-metrics-changed'];
  for (const event of displayEvents) screen.on(event,pollEnvironment);

  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown=true;
    disposed=true;
    ++listenEpoch;
    const failsafe=setTimeout(()=>app.exit(0),1800);
    failsafe.unref?.();
    clearInterval(check);
    clearInterval(gate);
    for (const [event,handlePower] of handlers) powerMonitor.off(event,handlePower);
    for (const event of displayEvents) screen.off(event,pollEnvironment);
    try { stopWatcher?.close(); } catch {}
    try { controller.active?.input?.freeze?.(); } catch {}
    try { controller.stop(); } catch {}
    shutdownActiveInput();
    try { native?.winInputShutdown?.(); } catch {}
    try { native?.winVddSetHdr?.(false); } catch {}
    try {
      const released=primary?.release?.();
      if (released && typeof released.then==='function') {
        await Promise.race([released.catch(()=>{}),wait(1200)]);
      }
    } catch {}
    try { lan?.close(); } catch {}
    try {
      if (server) {
        const s=server; server=undefined;
        await Promise.race([
          new Promise(resolve=>{try{s.close(()=>resolve());}catch{resolve();}}),
          wait(400)
        ]);
      }
    } catch {}
    try {
      if (ipcServer) {
        await Promise.race([ipcServer.close(),wait(400)]);
      }
    } catch {}
    stopBlocker();
    clearTimeout(failsafe);
    app.exit(0);
  }

  const onSignal=()=>void shutdown();
  process.on('SIGTERM',onSignal);
  process.on('SIGINT',onSignal);
  app.once('before-quit',()=>{
    stopBlocker();
    shutdownActiveInput();
    try { native?.winInputShutdown?.(); } catch {}
    try { native?.winVddSetHdr?.(false); } catch {}
    try { primary?.release?.(); } catch {}
  });

  ipcServer=createServiceHostIpc({
    getStatus:getStatusSnapshot,
    setEnabled:async enabled=>{
      state.error='';
      await enable(enabled,false);
    },
    approve:async({id,code,remember})=>{
      const s=state.session;
      if (!s || s.phase!=='pairing') throw Error('当前没有待确认的配对请求');
      if (id && s.id!==id) throw Error('配对会话已变化，请刷新重试');
      if (code && s.code && s.code!==code) throw Error('配对码不匹配');
      controller.command(s.id,'approve',remember===true);
      update();
    },
    reject:async({id})=>{
      const s=state.session;
      if (s && s.phase==='pairing' && (!id || s.id===id)) {
        controller.cancel(s.id);
        update();
      }
    },
    stopSession:async({id})=>{
      const s=state.session;
      if (s && (!id || s.id===id)) {
        controller.stop('本次共享已停止。「允许被控」仍开启，可从已配对的电脑重新连接。');
        update();
      }
    },
    forget:async peerId=>{
      pairing.forget(peerId);
      update();
    },
    onError:err=>{
      try { console.error('[win-service-host] ipc error:',err?.message || err); } catch {}
    }
  });
  try { await ipcServer.ready; } catch {}

  const stopEventName=parseStopEventName(process.argv,app.commandLine?.getSwitchValue?.('stop-event'));
  stopWatcher=createStopEventWatcher({
    eventName:stopEventName,
    onStop:()=>void shutdown()
  });

  lan=discover({
    identity:{name,platform:'win32',id:pairing.id},
    advertise:canHost,
    warn:()=>{},
    outboundOnly:true
  });
  if (pref.read()) await enable(true,true);
  update();
  if (state.enabled) status('listening');
}

function launch() {
  app.setName('Uni Remote');
  if (winServiceHost) {
    // Disable Chromium GPU process under NT AUTHORITY\SYSTEM; UniVideo.dll uses
    // direct D3D11/DXGI/NVENC and this process creates zero BrowserWindows.
    app.disableHardwareAcceleration();
    if (!app.requestSingleInstanceLock()) return app.exit(0);
    app.on('window-all-closed',e=>e.preventDefault());
    app.whenReady().then(()=>bootWinServiceHost()).catch(()=>{
      status('boot-failed');
      app.exit(70);
    });
    return;
  }
  if (isMac && app.isPackaged && (process.argv.includes('--check-locked-source') ||
      process.argv.includes('--check-paired-window'))) {
    // Explicit short-lived diagnostics. Never create a browser window.
    app.setActivationPolicy('prohibited');
    if (!app.requestSingleInstanceLock()) return app.exit(73);
    app.whenReady().then(()=>require('./locked-source-check.cjs').check(app))
      .catch(()=>app.exit(70));
    return;
  }
  if (process.argv.includes('--diagnose')) {
    app.setActivationPolicy?.('accessory');
    app.whenReady().then(diagnostic).then(()=>app.exit(0),error=>{console.error(error);app.exit(1);});
  } else if(!app.requestSingleInstanceLock()) app.quit();
  else {
    app.on('window-all-closed',()=>app.quit());
    app.whenReady().then(()=>{
      Menu.setApplicationMenu(isMac ? Menu.buildFromTemplate([{role:'appMenu'},{role:'editMenu'},fullscreenMenu()]) : null);
      return boot();
    }).catch(error=>{
      if (background) {status('boot-failed');return app.exit(70);}
      dialog.showErrorBox('Uni Remote 启动失败',error.message);
      app.quit();
    });
  }
}
module.exports={launch,buildWindow,page,installPermissions,isWinSessionLocked};
