'use strict';
const {app,BrowserWindow,Menu,ipcMain,screen,systemPreferences,shell,
  powerSaveBlocker,powerMonitor,dialog,globalShortcut,nativeTheme} = require('electron');
const {sharingPreference}=require('./sharing-preference.cjs');
const {themePreference,normalizeTheme,windowBackground}=require('./theme-preference.cjs');
const {localePreference,normalizeLocale}=require('./locale-preference.cjs');
const {LOCALES,normalizeLanguage,resolveLocale,getLocale,setLocale,t,translateKnownMessage}=require('../shared/i18n.mjs');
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
const {createSessionPower}=require('./session-power.cjs');
const {macDisplayRoute,routeMatches,sleeping,wakeAfterConsent,tryExtension}=require('./mac-display-route.cjs');
const {outputPolicy,SLEEP_MESSAGE}=require('./output-policy.cjs');
const {installHostWindow}=require('./host-window.cjs');
const {stopIncoming,mergeServiceState,stopServiceSession}=require('./host-lifecycle.cjs');
const {installUIRecovery}=require('./ui-recovery.cjs');
const {installFullscreen,fullscreenMenu,measureMacFullscreenTopInset,createMacFullscreenTopMonitor}=require('./window-fullscreen.cjs');
const {createLoginItem}=require('./login-item.cjs');
const {firstLoginSettings}=require('./first-login.cjs');
const {setTimeout:wait}=require('node:timers/promises');
const {makePermissions}=require('./mac-permissions.cjs');
const {consoleMode,sameScreen}=require('./console-state.cjs');
const {createVirtualDisplay}=require('./virtual-display.cjs');
const {createWinDisplay}=require('./win-display.cjs');
const {Controller}=require('./session.cjs');
const {readControllerDisplay}=require('./controller-display.cjs');
const {selectHostDisplay,settleHostDisplays,currentPrimary}=require('./host-display.cjs');
const {createExporter}=require('./export.cjs');
const {createInput}=require('./input.cjs');
const {createHudOverlayController}=require('./hud-overlay.cjs');
const {createWifiProbe}=require('./wifi-probe.cjs');
const {createServiceHostIpc,createStopEventWatcher,parseStopEventName,isWinSessionLocked}=require('./win-service-host.cjs');
const {createWinServiceClient,isProcessElevated}=require('./win-service-client.cjs');
const {createWinViewerLease}=require('./win-viewer-lease.cjs');

const page=path.join(__dirname,'../renderer/index.html');
const isMac=process.platform==='darwin';
const isWin=process.platform==='win32';
const review=isMac && app.isPackaged && app.commandLine.hasSwitch('review-login');
const macBackgroundHost=isMac && app.isPackaged && app.commandLine.hasSwitch('background-host');
const winServiceHost=isWin && (app.commandLine?.hasSwitch?.('service-host') || process.argv.includes('--service-host'));
const backgroundHost=macBackgroundHost || winServiceHost;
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
function detectSystemLocale() {
  try {
    const preferred=typeof app.getPreferredSystemLanguages==='function'
      ? app.getPreferredSystemLanguages() : null;
    const tag=(Array.isArray(preferred) && preferred.find(v=>typeof v==='string' && v.trim())) ||
      (typeof app.getLocale==='function' ? app.getLocale() : '');
    return normalizeLanguage(tag,'zh-CN');
  } catch {
    return 'zh-CN';
  }
}
function buildApplicationMenu(connectMenu=null) {
  if (!isMac) return null;
  return Menu.buildFromTemplate([
    {
      label:'Uni Remote',
      submenu:[
        {role:'about',label:t('menu.about')},
        {type:'separator'},
        {role:'services',label:t('menu.services')},
        {type:'separator'},
        {role:'hide',label:t('menu.hide')},
        {role:'hideOthers',label:t('menu.hideOthers')},
        {role:'unhide',label:t('menu.unhide')},
        {type:'separator'},
        {role:'quit',label:t('menu.quit')}
      ]
    },
    ...(connectMenu ? [connectMenu] : []),
    {
      label:t('menu.edit'),
      submenu:[
        {role:'undo',label:t('menu.undo')},
        {role:'redo',label:t('menu.redo')},
        {type:'separator'},
        {role:'cut',label:t('menu.cut')},
        {role:'copy',label:t('menu.copy')},
        {role:'paste',label:t('menu.paste')},
        {role:'delete',label:t('menu.delete')},
        {role:'selectAll',label:t('menu.selectAll')}
      ]
    },
    fullscreenMenu()
  ]);
}
function applyApplicationMenu(connectMenu=null) {
  Menu.setApplicationMenu(buildApplicationMenu(connectMenu));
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
    const guard=setTimeout(()=>reject(Error(t('core.app.uiBootTimeout'))),8000);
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
    info.physicalState=current.physicalState?.();
    info.extensionSupport=typeof current.display?.openExtension==='function';
    info.headlessRecovery=typeof current.refreshDetached==='function' &&
      typeof current.refreshDetachedDesktop==='function' && !!current.loginOutput;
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
  const localePref=localePreference(dir);
  const systemLocale=detectSystemLocale();
  let localeMode=localePref.read();
  setLocale(resolveLocale(localeMode,systemLocale));
  const name=(os.hostname().replace(/\.local$/i,'').replace(/[\p{Cc}\p{Cf}]/gu,'').trim()||t('core.app.defaultDeviceName')).slice(0,64);
  const platform=process.platform;
  const machine=macConsole(app.isPackaged);
  const output=outputPolicy(machine);
  const win=buildWindow({show:!background && (!machine || output.ready())});
  const native=nativeVideo(win,app.isPackaged);
  const winDisplay=platform==='win32' && native ? createWinDisplay(app.isPackaged) : null;
  const displayApi=isMac ? machine?.display : winDisplay;
  const primary=native && displayApi ? createVirtualDisplay({api:displayApi,screen,
    onRestoreError:message=>{if(!disposed) warn(message);}}):null;
  const winLoginViewer=isWin && native?.directTlsViewer===true && native.loginViewer===true;
  const canViewLogin=winLoginViewer || !!(isMac && native && machine?.inventory);
  const canAuthenticate=isMac && canViewLogin && machine?.canHostLogin===true;
  let serviceHostState=null,winService=null,viewerLease=null;
  let serviceChecking=isWin,serviceConfirmed=false,serviceQueryFailed=false,needsLocalReload=false;
  const serviceActive=()=>state.winService?.mode==='service';
  function serviceTrust() {
    if (serviceActive()) return winService?.connected && winService.lastHostStatus || {};
    // Do not open a potentially stale copy of the sharing pins until the
    // service status and, after a handoff, the local identity are known.
    return serviceConfirmed && !serviceQueryFailed && !needsLocalReload ? null : {};
  }
  const options={dir,name,platform,displayRecovery:true,nativeVideo:!!native,nativeAudio:native?.audioHost===true,nativeHdr:native?.hdrHost===true,independentDisplay:!!primary,localPath:machine?.localPath,
    serviceTrust:isWin ? serviceTrust : undefined,
    viewerIndependentDisplay:isWin ? native?.directTlsViewer===true : undefined,
    onLocalNetworkDenied:()=>{state.localNetworkDenied=true;},
    classifyControl:native?.classifyControl,
    lockScreen:canViewLogin,winLoginViewer,hostLockScreen:canAuthenticate,
    unlockContinuation:isMac,
    lockedCapture:isMac && native?.lockedCapture===true,
    captureRoute:()=>{
      try {
        const physical=machine?.physicalState?.();
        if (physical===1 && primary && machine.physicallyDetached?.()) return 'headless';
        if (physical===2 && output.ready()) return 'primary';
      } catch { /* Untested display layouts retain the separate preview. */ }
    },
    ownsDesktop:isMac && typeof machine?.ownsDesktop==='function'
      ? ()=>canHost() && mode()==='desktop' && machine.ownsDesktop() : undefined,
    displayHints:typeof machine?.display?.reusable==='function'};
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
  const topExclusionCache=new Map();
  const controllerDisplay=()=>readControllerDisplay({win,screen,native,platform,topExclusionCache});
  const state={name,platform,version:app.getVersion(),theme:themeMode,locale:localeMode,systemLocale,controllerDisplay:controllerDisplay(),nativeVideo:!!native,
    nativeViewer:!!native && (!isWin || native.directTlsViewer===true),
    canViewLogin,canHostLogin:canAuthenticate,
    nativeAudio:native?.audioViewer===true,
    nativeHdr:native?.hdrViewer===true,
    hudOverlay:native?.hudOverlay===true,exportChunks:true,addresses:[],port:PORT,enabled:false,devices:[],trusted:[],
    permissions:permissions(),canPost:access.canPost(),wifi:wifiProbe.current(),session:null,error:''};
  if (isWin && !viewerProfile) {
    state.winService={
      supported:false,
      installed:false,
      running:false,
      mode:'user',
      elevated:isProcessElevated({platform}),
      busy:false,
      error:'',hostError:''
    };
  }
  if (review && app.commandLine.hasSwitch('review-headless') && native) {
    const target=app.commandLine.getSwitchValue('review-login');
    if (allowed(target)) state.reviewTarget=target+':'+PORT;
  }
  const trialRole=native?.trialLib && isMac && app.isPackaged &&
    process.argv.includes('--flash-lab') && pairing.trusted().length===1
      ? (review && !backgroundHost && state.reviewTarget?'viewer':
        macBackgroundHost && !review && !viewerProfile && machine?.physicallyDetached?.()===true?'host':null)
      : null;
  const trialPeer=trialRole?pairing.trusted()[0].id:null;
  state.flashAvailable=trialRole==='viewer';
  let controller,server,lan,loginWindow,listenEpoch=0,disposed=false,activeDisplay,activeRoute,hostingChanges=0,preVirtualBounds=null;
  const selectedDisplay=route=>route==='extension' ? primary?.currentExtension() : currentPrimary(screen);
  const sourceReady=()=>primary?.extended ? !!primary.currentExtension() : output.ready();
  let permissionsPending=false,permissionEpoch=0;
  // User login items run after a graphical login. They cannot establish
  // pre-login access and must never be enabled as a side effect of hosting.
  const standardProfile=isMac && app.isPackaged && dir===defaultDir && !viewerProfile;
  state.viewerProfile=viewerProfile;
  const loginItem=createLoginItem({app,platform,standardProfile,busy:()=>disposed || !!state.session});
  state.standardProfile=standardProfile;
  const firstLogin=standardProfile
    ? firstLoginSettings({dir,pairing,enabled:()=>state.enabled,
        installation:()=>machine?.firstLoginInstallation?.(),
        installationAsync:machine?.firstLoginInstallationAsync,
        installer:require('./mac-login-installer.cjs').macLoginInstaller({machine}),
        approved:()=>loginItem.read()?.enabled===true,
        ready:()=>{
          const p=permissions();
          return canAuthenticate && p.screen && p.input && access.canPost()===true;
        },
        available:()=>!state.session && !hostingChanges && !state.listenerPending && available() && !win.isDestroyed(),
        foreground:()=>!state.session && !hostingChanges && !state.listenerPending && available() &&
          !win.isDestroyed() && win.isVisible() && !win.isMinimized() && win.isFocused(),
        confirm:async options=>(await dialog.showMessageBox(win,options)).response===1}) : null;
  let startupRead=0;
  function refreshFirstLogin() {
    if (!firstLogin) state.firstLogin=null;
    else {
      const ticket=++startupRead;
      void firstLogin.refresh().then(snapshot=>{
        if (disposed || ticket!==startupRead || !snapshot) return;
        state.firstLogin=snapshot;
        if (!state.session) update();
      });
    }
  }
  function readStartup() {
    state.loginItem=viewerProfile?null:loginItem.read();
    refreshFirstLogin();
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
  canChoose=()=>!hostingChanges && !server && !state.enabled && !firstLogin?.busy;
  firstLogin?.migrate();
  readStartup();
  const canHost=()=>!viewerProfile && !state.listenerPending && !serviceActive() && !serviceQueryFailed && !viewerLease?.busy() &&
    state.enabled && !firstLogin?.busy && mode()!=='blocked';
  wc.on('before-input-event',(_event,key)=>{
    const watching=state.session?.role==='viewer' && state.session.phase==='streaming';
    const localMacShortcut=isMac && key.meta && (
      ['KeyW','KeyQ'].includes(key.code) ||
      (key.control && !key.alt && !key.shift && key.code==='KeyF')
    );
    wc.setIgnoreMenuShortcuts(watching && !localMacShortcut);
  });
  const {start:holdPower,stop:stopBlocker}=createSessionPower(powerSaveBlocker);
  function startBlocker(type) {
    if (!disposed) holdPower(type,activeRoute);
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
    if (disposed) return;
    if (state.session?.phase==='handoff') {
      activeDisplay=activeRoute=undefined;
      endActivity();
    }
    if (serviceActive() && serviceHostState) {
      mergeServiceState(state,serviceHostState,controller.active);
    }
    if (isWin) {
      try { state.trusted=pairing.viewerTrusted(); }
      catch {
        state.trusted=[];
        needsLocalReload=true;
        state.error=t('core.app.reloadTrustedFailed');
      }
      state.viewerPending=serviceChecking || viewerLease?.pending===true;
      state.viewerBusy=!!(state.winService?.busy || (!state.viewerPending && viewerLease?.busy()));
      state.viewerUnavailable=winViewerIssue();
    } else state.trusted=pairing.trusted();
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
  function rebuildMenu() {
    if (disposed) return;
    applyApplicationMenu(selection ? selection.menu(pairing.id,warn) : null);
  }
  function syncWindowTitle() {
    if (disposed || win.isDestroyed()) return;
    if (state.session?.role==='host' && activeDisplay) {
      win.setTitle(state.session.authentication ? t('core.app.titleSystemLogin') : t('core.app.titleSharingPrimary'));
    } else {
      win.setTitle('Uni Remote');
    }
  }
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
    state.controllerDisplay=controllerDisplay();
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
  const onEnd=(role,{resuming=false,keepDisplay=false}={})=>{
    if (role==='viewer' && !resuming) viewerLease?.end();
    // A topology reset retires only this stream. Keep the original window position.
    hudOverlay?.clear();
    fullscreenTopMonitor?.stop();
    endActivity();
    exportStats.cancel();
    activeDisplay=activeRoute=undefined;
    const savedBounds=preVirtualBounds;
    if (!resuming) preVirtualBounds=null;
    if (isWin && role==='host') { try { native?.winVddSetHdr?.(false); } catch {} }
    const released=keepDisplay ? null : primary?.release();
    if (!keepDisplay) stopBlocker(released);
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
    if (useNative!==true) throw Error(t('core.app.nativeVideoOnly'));
    const saved=controller.active;
    const inSession=()=>saved===controller.active && state.enabled && mode()===(authentication?'login':'desktop');
    const needsLayout=!authentication && settings.virtual===true;
    // A just-created screen may be online before it becomes drawable.
    // Native code checks ownership and every mutation while registering it.
    // No capture or input is granted until an independent final read below.
    const alive=()=>inSession() && (needsLayout || sourceReady());
    if (!inSession()) throw Error(t('core.app.systemSessionChanged'));
    if (authentication && (!saved.link.loginRequired || !saved.link.trustedReconnect))
      throw Error(t('core.app.loginTrustedOnly'));
    if (saved.reconfigured && !saved.carried) await settleHostDisplays({screen,primary,machine,alive:inSession});
    const independentLogin=authentication && mayCreateLoginDisplay===true && !!loginMode && !!primary;
    const route=isMac ? await macDisplayRoute({machine,independent:needsLayout || independentLogin,alive:inSession}) : null;
    if (!inSession()) throw Error(t('core.app.systemSessionChanged'));
    const detachedLogin=authentication && route==='headless';
    const extension=!authentication && route==='extension';
    // The display owner can outlive a locked window binding. Capture remains
    // restricted until both peers have verified the console transition.
    let provision=false;
    permissionEpoch++;
    state.permissions=permissions();
    if (!state.permissions.screen) throw Error(t('core.app.needScreenPermission'));
    if (!state.permissions.input) throw Error(t('core.app.needInputPermission'));
    state.canPost=access.canPost();
    if (state.canPost===false) throw Error(t('core.app.cannotPostInput'));
    if (settings.virtual && (authentication || !primary))
      throw Error(t('core.app.noVirtualPrimary'));
    const stillAuthorized=()=>inSession() && saved.link.ready && saved.view.role==='host' &&
      (!authentication || (saved.link.loginRequired && saved.link.trustedReconnect &&
        pairing.trustedLoginPeer(saved.link.peerId,'host',saved.link.peer?.platform))) &&
      permissions().screen && permissions().input && access.canPost()===true;
    const wake=()=>wakeAfterConsent({machine,authorized:stillAuthorized,ask:saved.askWake,locked:authentication});
    if (route==='physical' && sleeping(machine)) await wake();
    if (!route || route==='physical') output.requireReady();
    if (!inSession()) throw Error(t('core.app.systemSessionChanged'));
    let display;
    if (authentication) {
      if (loginWindow) throw Error(t('core.app.loginAlreadyPreparing'));
      const authorized=()=>{
        if (!inSession() || !routeMatches(machine,route) ||
            !saved.link.ready || !saved.link.trustedReconnect || !saved.link.loginRequired ||
            saved.view.role!=='host' || saved.view.phase!=='negotiating' || !saved.view.authentication) return false;
        const p=permissions();
        return p.screen && p.input && access.canPost()===true;
      };
      const trace=(label,value)=>{
        if (detachedLogin && Number.isSafeInteger(value)) status('login-'+label+'-'+value);
      };
      if (detachedLogin) {
        const keepAwake=saved.lockedCapture?.route==='headless' ? ()=>{
          activeRoute=route;
          startBlocker('prevent-display-sleep');
        } : undefined;
        provision=await prepareDetachedLogin({machine,authorized,mode:loginMode,trace,keepAwake})!==null;
        if (!authorized() || loginWindow) throw Error(t('core.app.detachedSessionExpired'));
      }
      let lockedDisplay;
      if (saved.lockedCapture) {
        if (saved.lockedCapture.route==='headless' && detachedLogin && independentLogin) {
          // Acquire the desktop-owned screen once. Never let the login-only
          // window lease close it during the authenticated media switch.
          if (!preVirtualBounds && !win.isDestroyed() && !win.isMinimized()) preVirtualBounds=win.getBounds();
          trace('acquiring',1);
          lockedDisplay=await primary.acquire(loginMode,()=>stillAuthorized() && machine.physicallyDetached());
          if (!primary.valid() || !sameScreen(lockedDisplay,selectedDisplay(route)))
            throw Error(t('main.outputPolicy.changed'));
          lockedDisplay={...lockedDisplay,displayFrequency:primary.verifiedHz??lockedDisplay.displayFrequency};
          trace('acquired',1);
          provision=false;
        } else if (saved.lockedCapture.route==='primary' && route==='physical' && !independentLogin) {
          lockedDisplay=selectedDisplay(route);
        }
        if (!lockedDisplay?.id || !authorized()) throw Error(t('core.app.loginWindowExpired'));
      }
      const loginOutput=detachedLogin ? {...machine.loginOutput,detached:true} : machine?.loginOutput;
      const prepareLogin=async()=>{
        const extensionLogin=route==='extension' && sleeping(machine);
        if (extensionLogin) {
          await primary.acquire(loginMode,authorized,{extension:true});
          if (!authorized() || !primary.currentExtension()) throw Error(t('main.outputPolicy.changed'));
        }
        if (!authorized() || loginWindow) throw Error(t('core.app.loginAlreadyPreparing'));
        loginWindow=createWindowLease({authorized,loginOutput,prepareLoginWindow:machine?.prepareLoginWindow,
          outputBound:lockedDisplay ? ()=>sameScreen(lockedDisplay,selectedDisplay(route)) &&
              (!detachedLogin || primary.valid()) :
            detachedLogin ? ()=>machine.detachedDrawable() :
            extensionLogin ? ()=>!!primary.currentExtension() : ()=>routeMatches(machine,route) && output.ready(),
          mode:provision?loginMode:null,extension:extensionLogin,trace});
        return loginWindow.prepare();
      };
      display=await tryExtension({machine,authorized:stillAuthorized,acquire:prepareLogin,
        cleanup:()=>{endActivity();return primary?.release();},wake});
      if (!authorized() || display.id!==0 || !loginWindow?.bound() || !sourceReady() ||
          (lockedDisplay && !sameScreen({...display,id:lockedDisplay.id,scaleFactor:lockedDisplay.scaleFactor},lockedDisplay)))
        throw Error(t('core.app.loginWindowExpired'));
      const bound=loginWindow;
      const input=createInput(screen,{displayId:0,loginSurface:display,
        outputReady:turn=>loginWindow===bound && (turn?.consoleLogin===true || mode()==='login') && bound.bound() && sourceReady(),
        authorize:turn=>{
          const ok=alive() && saved.link.ready && saved.link.trustedReconnect &&
            saved.view.loginControl===true && saved.view.phase==='streaming' &&
            permissions().screen && permissions().input && access.canPost()===true;
          if (turn && ok) turn.consoleLogin=true;
          return ok;
        },
        loginOwner:()=>saved.video?.loginOwner?.()??0});
      activeDisplay=display;
      win.setTitle(t('core.app.titleSystemLogin'));
      return {input,display:lockedDisplay??display,virtual:false};
    }
    if (route==='headless') {
      if (machine.detachedRetiring?.()===true || (!output.ready() && machine.bareConsole?.()!==true)) {
        const authorized=()=>inSession() && saved.link.ready && saved.view.role==='host' &&
          routeMatches(machine,route) && permissions().screen && permissions().input && access.canPost()===true;
        await prepareDetachedLogin({machine,authorized,desktop:true,
          keepAwake:()=>{activeRoute=route;startBlocker('prevent-display-sleep');},
          mode:{width:settings.width,height:settings.height,fps:Math.max(60,settings.fps)}});
        if (!authorized()) throw Error(t('core.app.detachedSessionExpired'));
      }
      output.requireReady(true);
    }
    if (settings.virtual && !extension && !preVirtualBounds && !win.isDestroyed() && !win.isMinimized()) {
      preVirtualBounds=win.getBounds();
    }
    const acquire=()=>selectHostDisplay({screen,primary,settings,alive,macRoute:route});
    if (saved.carried) {
      const pinned=saved.carried.display;
      if (!machine?.ownsDesktop?.() || !pinned || !sameScreen(pinned,selectedDisplay(route)) ||
          (needsLayout ? route!=='headless' || !primary?.valid() : route!=='physical') ||
          saved.carried.route!==(needsLayout?'headless':'primary'))
        throw Error(t('main.outputPolicy.changed'));
      display=pinned;
    } else {
      display=extension ? await tryExtension({machine,authorized:stillAuthorized,acquire,
        cleanup:()=>primary.release(),wake}) : await acquire();
    }
    const hz=primary?.verifiedHz;
    if (saved.trial && (!needsLayout || !Number.isFinite(hz) || Math.abs(hz-120)>=1 || !primary.valid())) {
      throw Error(t('core.app.trial4k120Failed'));
    }
    if (primary?.valid() && Number.isFinite(hz)) {
      // Chromium may round 119.88 to 119. Apply the independently verified
      // mode refresh rate to desktop capture pacing, not only lab trials.
      display={...display,displayFrequency:hz};
    }
    if (!extension) output.requireReady(needsLayout);
    if (!alive()) throw Error(t('core.app.sessionEnded'));
    if (isMac && (!routeMatches(machine,route) || (needsLayout && !primary.valid())))
      throw Error(t('main.outputPolicy.changed'));
    const liveDisplay=()=>selectedDisplay(route);
    if (liveDisplay()?.id!==display.id) throw Error(t('core.app.noShareablePrimaryMac'));
    if (!permissions().screen || !permissions().input || access.canPost()===false || !sameScreen(display,liveDisplay()))
      throw Error(t('core.app.permOrDisplayChanged'));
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
    const input=createInput(screen,{displayId:display.id,ownWindow,getDisplay:extension?liveDisplay:undefined,
      authorize:turn=>{
        const ok=inSession();
        if (turn && ok) turn.consoleDesktop=true;
        return ok;
      },
      outputReady:turn=>(turn?.consoleDesktop===true || mode()==='desktop') &&
        sameScreen(display,extension ? liveDisplay() : turn?.display ?? liveDisplay()) && sourceReady()});
    activeDisplay=display;
    activeRoute=route;
    startBlocker(extension?'prevent-app-suspension':'prevent-display-sleep');
    win.setTitle(t(extension?'core.app.titleSharingExtension':'core.app.titleSharingPrimary'));
    if (!authentication) {
      if (!extension && !backgroundHost && !win.isVisible() && output.ready()) win.showInactive();
      if (settings.virtual && !extension && output.ready() && !win.isDestroyed() && !win.isMinimized()) {
        const bounds=win.getBounds();
        win.setPosition(Math.round(display.bounds.x+Math.max(0,display.bounds.width-bounds.width)/2),
          Math.round(display.bounds.y+Math.max(0,display.bounds.height-bounds.height)/2));
      }
      saved.view.shortcut=globalShortcut.register('CommandOrControl+Alt+Shift+Escape',()=>controller.stop());
    }
    return {input,display,virtual:settings.virtual===true,
      displayChanged:()=>inSession() && (!sameScreen(display,liveDisplay()) || !sourceReady() ||
        (needsLayout && !primary.valid()) || (isMac && !routeMatches(machine,route)))};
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
    manualLoginConfirmation:isMac || winLoginViewer,canResume:()=>available() && (!viewerProfile || valid()),onPair:role=>{
    if(role==='host' && available() && !backgroundHost && !win.isVisible() && output.ready()) {
      win.showInactive();
    }
  }});
  controller.on('cursor',payload=>emit('cursor',payload));
  installPermissions(wc,controller,state);
  hudOverlay=createHudOverlayController({
    getViewer:()=>controller.active?.view?.role==='viewer' && controller.active.native ? controller.active.video : null,
    isAllowed:()=>!disposed && state.fullscreen===true && state.session?.role==='viewer' &&
      state.session.phase==='streaming' && !state.session.authentication && !controller.active?.trial
  });

  async function enable(value,restore=false) {
    if (viewerProfile || selection?.busy) return;
    if ((serviceActive() || serviceQueryFailed) && value) return;
    ++hostingChanges;
    try {
      if (value && needsLocalReload) await reloadLocalPairing();
      if (!disposed && !(value && serviceActive())) await setHosting(value,restore);
    } finally {--hostingChanges;}
  }
  async function setHosting(value,restore) {
    if (value && state.enabled && server) return;
    const epoch=++listenEpoch;
    const waiting=t('core.app.listenerHandoff');
    if (state.listenerPending) {
      delete state.listenerPending;
      if (state.error===waiting) state.error='';
    }
    if(!value) {
      const oldServer=server; server=undefined;
      stopIncoming(state,oldServer,controller);
      try {firstLogin?.revoke();} catch {warn(t('core.app.firstLoginRevokeFailed'));}
    } else if (!server) {
      if (isMac && !machine) {
        warn(t('core.app.macLoginStateUnverified'));
        return;
      }
      try {
        // The pre-login listener (macOS) or stopping SYSTEM service (Windows)
        // may briefly hold port 49762 during handoff. Retry only on restore.
        let listener;
        const handoff=restore && isMac && firstLogin?.active();
        const retries=restore && isWin ? 16 : 0;
        for (let attempt=0;;attempt++) {
          if (disposed || epoch!==listenEpoch) return;
          try {
            listener=await pairing.listen({host:'0.0.0.0',port:PORT,
              allowAddress:ip=>epoch===listenEpoch && allowed(ip) && canHost(),isLocked:()=>mode()!=='desktop',
              onSession:(link,ip)=>epoch===listenEpoch && canHost()?controller.incoming(link,ip):link.close()});
            break;
          } catch (error) {
            if (error?.code!=='EADDRINUSE') throw error;
            if (disposed || epoch!==listenEpoch) return;
            if (handoff) {
              if (!pref.read() || !firstLogin.active()) throw error;
              // The login broker can hold the listener until the viewer
              // acknowledges the console transition. Keep the existing
              // sharing choice cancellable without advertising an open port.
              if (!state.listenerPending) {
                state.listenerPending=true;
                state.enabled=true;
                warn(waiting);
              }
              await wait(Math.min(2000,250*2**Math.min(3,attempt)));
              if (disposed || epoch!==listenEpoch) return;
              if (!pref.read() || !firstLogin.active()) throw error;
            } else {
              if (attempt>=retries) throw error;
              await wait(250);
            }
          }
        }
        if (disposed || epoch!==listenEpoch) return listener.close();
        server=listener;
        listener.on('error',()=>{
          if (server!==listener) return;
          void enable(false);
          warn(t('core.app.listenerInterrupted'));
        });
        state.enabled=true;
        if (state.listenerPending) {
          delete state.listenerPending;
          if (state.error===waiting) state.error='';
        }
      } catch {
        if (epoch===listenEpoch) {
          if (state.listenerPending) {delete state.listenerPending;state.enabled=false;}
          warn(t('core.app.listenerStartFailed',{port:PORT}));
        }
        return;
      }
    }
    if (disposed) return;
    // Rewriting unchanged consent on login would revoke the broker's
    // authorization snapshot while it is confirming the handoff.
    try { if (!restore) pref.save(state.enabled); }
    catch {
      warn(state.enabled?t('core.app.sharingSaveFailedEnabled'):t('core.app.sharingSaveFailedDisabled'));
    }
    readStartup();update();lan?.refresh();
  }
  function enforceHostPermissions() {
    if (state.session?.role==='host' && activeDisplay &&
        (!state.permissions.screen || !state.permissions.input || state.canPost===false)) {
      if (isMac) controller.active?.input?.freeze?.();
      controller.stop(t('core.app.permissionsChanged'));
      return true;
    }
    return false;
  }
  function checkDisplayAndNetwork() {
    if (state.session?.role==='host' && activeDisplay && !state.session.authentication &&
        (!sameScreen(activeDisplay,selectedDisplay(activeRoute)) || (primary?.active && !primary.valid()) ||
          (isMac && !routeMatches(machine,activeRoute)))) {
      if (isMac) controller.active?.input?.freeze?.();
      if (!controller.recoverDisplay()) controller.stop(t('core.app.primaryDisplayChanged'));
    }
    if (state.session?.host && !allowed(state.session.host)) controller.stop(t('core.app.networkChanged'));
  }
  function checkEnvironment(event,display) {
    if (disposed) return;
    const before=JSON.stringify([state.permissions,state.canPost,state.addresses,state.nativeHdr,state.controllerDisplay]);
    if (state.session?.role!=='viewer') {
      permissionEpoch++;
      state.permissions=permissions();
      state.canPost=access.canPost();
    }
    if (display) topExclusionCache.delete(display.id);
    state.controllerDisplay=controllerDisplay();
    state.nativeHdr=native?.hdrViewer===true;
    state.addresses=interfaces().map(i=>i.address);
    reconcileConsole();
    if (!enforceHostPermissions()) checkDisplayAndNetwork();
    else if (state.session?.host && !allowed(state.session.host)) controller.stop(t('core.app.networkChanged'));
    if (before!==JSON.stringify([state.permissions,state.canPost,state.addresses,state.nativeHdr,state.controllerDisplay])) update();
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
      controller.stop(t('core.app.trialChanged'));
      return;
    }
    if (viewerProfile && !valid()) {
      controller.stop(t('core.app.profileChangedStopped'));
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
        (!sourceReady() || (state.session.authentication && actual==='login' && !loginWindow?.bound()))) {
      controller.active?.input?.freeze?.();
      if (state.session.authentication && ['streaming','handoff'].includes(state.session.phase)) {
        // WindowServer may retire loginwindow before reporting the unlock.
        // Revoke input immediately, but keep the control link for that signal.
        controller.endLoginMedia();
      } else if (actual!=='desktop' || !controller.recoverDisplay()) controller.stop(translateKnownMessage(SLEEP_MESSAGE));
      return;
    }
    if (state.session.role==='host' && state.session.authentication) {
      if (actual!=='login') {
        controller.active?.input?.freeze?.();
        controller.endLoginMedia();
      }
    } else if (state.session.role==='host' ? actual!=='desktop' : !available()) {
      controller.active?.input?.freeze?.();
      controller.stop(t('core.app.lockedOrSleepDesktop'));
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
    warn(t('core.app.firstLoginPartialRevoke'));
  }
  async function configureFirstLogin(action,payload) {
    if (!firstLogin || firstLogin.busy || state.session || !available() || !win.isFocused()) return;
    try {
      if (action==='revokeFirstLogin') {
        if (typeof payload!=='string' || !/^[a-f0-9]{64}$/.test(payload) ||
            !firstLogin.read()?.enabledPeers.includes(payload)) return;
        firstLogin.revoke(payload);
        if (!disposed) {readStartup();update();}
        return;
      }
      const operation=action==='firstLoginMode'?firstLogin.configure(payload):firstLogin.change(payload);
      if (firstLogin.busy && !disposed) {
        ++startupRead;
        state.firstLogin={...state.firstLogin,busy:true,canEnable:false,canRemove:false,eligible:false,
          message:t('main.firstLogin.checking')};
        update();
      }
      await operation;
    } catch {
      if (action==='revokeFirstLogin' || (action==='firstLogin' && payload===null) ||
          (action==='firstLoginMode' && payload==='disable')) failedRevocation();
      else warn(t('core.app.firstLoginUpdateFailed'));
    }
    if (!disposed) {readStartup();update();}
  }
  function winViewerIssue() {
    if (native && !state.nativeViewer) return t('main.session.winViewerUnavailable');
    if (serviceQueryFailed) return t('main.winServiceClient.queryFailed');
    if (!serviceActive() && needsLocalReload) return t('core.app.reloadTrustedFailed');
    return viewerLease?.issue() || '';
  }
  function applyWinServiceStatus(wsStatus,errorText) {
    if (!state.winService) return;
    serviceQueryFailed=Boolean(wsStatus?.supported && wsStatus.error);
    if (serviceQueryFailed) {
      state.winService.error=wsStatus.error;
      return;
    }
    serviceConfirmed=true;
    const running=wsStatus?.running===true;
    if (running) {
      needsLocalReload=true;
      if (!serviceActive() && (server || hostingChanges)) {
        ++listenEpoch;
        const oldServer=server;
        server=undefined;
        stopIncoming(state,oldServer,controller);
      }
    }
    state.winService.supported=wsStatus?.supported===true;
    state.winService.installed=wsStatus?.installed===true;
    state.winService.running=running;
    state.winService.mode=running ? 'service' : 'user';
    if (errorText!==undefined) state.winService.error=errorText;
    if (!running) {
      mergeServiceState(state,null,controller.active);
      const hadServiceSession=Boolean(serviceHostState?.session && !controller.active);
      serviceHostState=null;
      if (hadServiceSession) state.session=null;
      if (!server) state.enabled=false;
    }
    viewerLease?.changed();
  }
  function applyServiceHostSnapshot(snapshot) {
    if (disposed || !snapshot || !winService?.connected) return;
    if (!serviceActive()) {
      // A service restarted outside the app. Confirm via SCM before
      // switching roles, and prevent any unreserved viewer from continuing.
      if (!serviceChecking && !state.winService.busy) {
        if (controller.active?.view?.role==='viewer') controller.stop(t('main.winServiceHost.notViewerOwner'));
        void handleWinServiceAction('refresh').catch(()=>{});
      }
      return;
    }
    snapshot=winService.lastHostStatus || snapshot;
    const prevPairingId=serviceHostState?.session?.phase==='pairing' ? serviceHostState.session.id : null;
    serviceHostState=snapshot;
    viewerLease?.changed();
    if (snapshot.session?.phase==='pairing' && snapshot.session.id!==prevPairingId &&
        available() && !win.isDestroyed() && !win.isVisible()) {
      win.showInactive();
    }
    update();
  }
  function handleServicePipeDisconnect() {
    if (disposed || !winService || !state.winService) return;
    viewerLease?.changed();
    update();
    if (state.winService.busy || serviceChecking) return;
    void handleWinServiceAction('refresh').catch(()=>{});
  }
  async function reloadLocalPairing() {
    if (disposed || controller.active || server) throw Error(t('core.app.reloadTrustedFailed'));
    try {
      const fresh=await makePairing(options);
      if (disposed || controller.active || server) throw Error();
      pairing=fresh;
      controller.pairing=fresh;
      state.trusted=pairing.trusted();
      needsLocalReload=false;
    } catch {
      needsLocalReload=true;
      throw Error(t('core.app.reloadTrustedFailed'));
    }
  }
  async function refreshWinService() {
    serviceChecking=true;
    update();
    try {
      const status=await winService.queryStatus();
      if (disposed) return {ok:false,error:t('core.app.windowClosed')};
      const wasService=serviceActive();
      applyWinServiceStatus(status,status.error || '');
      if (serviceQueryFailed) return {ok:false,error:status.error};
      if (serviceActive()) {
        try {
          const connected=winService.connected;
          await winService.connectPipe({keepReconnecting:true});
          if (!connected) void winService.sendCommand('setLocale',{locale:getLocale()}).catch(()=>{});
          const snapshot=await winService.sendCommand('status',{},{autoConnect:false,timeoutMs:2500});
          if (!snapshot || !winService.connected) throw Error();
          applyServiceHostSnapshot(snapshot);
        } catch {
          return {ok:false,error:t('main.winServiceClient.pipeConnectFailed')};
        }
      } else if (wasService || needsLocalReload) {
        winService.disconnectPipe();
        try { await reloadLocalPairing(); }
        catch (error) { warn(error.message);return {ok:false,error:error.message}; }
      }
      return {ok:true,winService:{...state.winService}};
    } finally {
      serviceChecking=false;
      if (!disposed) { lan?.refresh();update(); }
    }
  }
  async function handleWinServiceAction(action) {
    if (!winService || !state.winService) return {ok:false,error:t('core.app.winServiceUnsupported')};
    if (state.winService.busy || serviceChecking || viewerLease?.pending)
      return {ok:false,error:t('core.app.winServiceBusy')};
    if (action==='refresh') return refreshWinService();
    const hasActiveSession=()=>Boolean(controller.active || serviceHostState?.session || state.session || viewerLease?.busy());
    if (action==='install' || action==='start') {
      if (hasActiveSession()) {
        state.winService.error=t('core.app.winServiceActiveSessionEnable');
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
      if (disposed) return {ok:false,error:t('core.app.windowClosed')};
      state.winService.busy=false;
      if (result.status) applyWinServiceStatus(result.status,result.ok ? '' : (result.error || ''));
      else state.winService.error=result.ok ? '' : (result.error || '');
      if (result.ok && result.hostStatus) serviceHostState=result.hostStatus;
      if (result.ok && serviceActive()) {
        void winService.sendCommand('setLocale',{locale:getLocale()}).catch(()=>{});
      }
      lan?.refresh();
      update();
      return {ok:result.ok,error:result.error || '',winService:{...state.winService}};
    }
    if (action==='stop' || action==='uninstall') {
      if (hasActiveSession()) {
        state.winService.error=t('core.app.winServiceActiveSessionDisable');
        update();
        return {ok:false,error:state.winService.error};
      }
      const wasRunning=serviceActive() || state.winService.running===true;
      state.winService.busy=true;
      state.winService.error='';
      update();
      const result=await winService.disableService({
        userData:dir,
        wasRunning,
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
      if (disposed) return {ok:false,error:t('core.app.windowClosed')};
      state.winService.busy=false;
      if (result.status) applyWinServiceStatus(result.status,result.ok ? '' : (result.error || ''));
      else state.winService.error=result.ok ? '' : (result.error || '');
      if (wasRunning && !serviceActive()) {
        serviceHostState=null;
        if (!controller.active) state.session=null;
        if (!server) state.enabled=false;
      }
      lan?.refresh();
      update();
      return {ok:result.ok,error:result.error || '',winService:{...state.winService}};
    }
    return {ok:false,error:t('core.app.winServiceUnsupportedAction')};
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
    viewerLease=createWinViewerLease({
      client:winService,serviceActive,update,warn,
      async refresh() {
        const result=await refreshWinService();
        if (!result.ok) throw Error(result.error);
      },
      available:()=>available() && !state.session && !controller.active && !serviceChecking &&
        !state.winService.busy && !winViewerIssue() && (!recovery || recovery.ready()),
      connect:({host,port,quality})=>controller.connect(host,port,quality),
      stop:message=>{ if (controller.active?.view?.role==='viewer') controller.stop(message); }
    });
  }
  const handleWinServiceIpc=async(event,payload)=>{
    if (disposed || event.sender!==wc || event.senderFrame!==wc.mainFrame) {
      return {ok:false,error:t('core.app.invalidWindowRequest')};
    }
    if (!isWin || viewerProfile || !winService) {
      return {ok:false,error:t('core.app.winServiceUnsupported')};
    }
    const action=payload && typeof payload==='object' && !Array.isArray(payload) ? payload.action : null;
    if (!['install','start','stop','uninstall','refresh'].includes(action)) {
      return {ok:false,error:t('core.app.winServiceUnsupportedAction')};
    }
    return handleWinServiceAction(action);
  };
  ipcMain.handle('uni-remote:win-service',handleWinServiceIpc);

  function handle(event,action,payload,id) {
    if(disposed || event.sender!==wc || event.senderFrame!==wc.mainFrame || selection?.busy) return;
    if (recovery && !recovery.ready() && action!=='stop') return;
    if ((state.winService?.busy || serviceChecking || viewerLease?.pending) &&
        ['allow','connect','forget'].includes(action)) return;
    if (viewerProfile && ['loginItem','firstLogin','firstLoginMode','revokeFirstLogin','allow','permission','forget'].includes(action)) return;
    if (firstLogin?.busy && ['loginItem','allow','connect','forget'].includes(action)) return;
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
            refreshFirstLogin();
          }
          return update();
        case 'firstLogin':
        case 'firstLoginMode':
        case 'revokeFirstLogin':
          if (id===undefined) void configureFirstLogin(action,payload);
          return;
        case 'stop':
          if (!id) { viewerLease?.cancelPending(); return; }
          if (typeof id!=='string') return;
          if (serviceActive() && !controller.active && serviceHostState?.session?.id===id) {
            const cmd=serviceHostState.session.phase==='pairing' ? 'reject' : 'stopSession';
            void winService.sendCommand(cmd,{id}).then(applyServiceHostSnapshot).catch(err=>warn(err.message || t('core.app.winServiceStopSessionFailed')));
            return;
          }
          controller.cancel(id); return;
        case 'approve':
          if (typeof id!=='string' || !id) return;
          if (serviceActive() && !controller.active && serviceHostState?.session?.id===id &&
              serviceHostState.session.phase==='pairing') {
            const args={id,remember:payload===true};
            if (typeof serviceHostState.session.code==='string') args.code=serviceHostState.session.code;
            void winService.sendCommand('approve',args).then(applyServiceHostSnapshot).catch(err=>warn(err.message || t('core.app.winServiceApproveFailed')));
            return;
          }
          controller.command(id,action,payload); return;
        case 'openLogin':
          if (isWin && (!winLoginViewer || state.session?.id!==id || state.session?.role!=='viewer' ||
              state.session.phase!=='login' || !state.session.authentication ||
              (state.session.peer?.platform!=='darwin' && !(state.session.windowsLock===true &&
                state.session.peer?.platform==='win32' && !state.session.firstLogin)) ||
              (payload!==null && !Number.isSafeInteger(payload)))) return;
          // Focus can change after a genuine click but before IPC delivery.
          // A retry requires another click, never a deferred approval.
          if (isWin && (!available() || !win.isFocused() || !win.isVisible() || win.isMinimized()))
            return emit('loginOpenDeclined',{id});
          controller.command(id,action,payload); return;
        case 'wakeDisplay':
          if (payload===null && state.session?.id===id && state.session?.role==='viewer' &&
              state.session.phase==='wake' && available() && win.isFocused() && win.isVisible() && !win.isMinimized())
            controller.command(id,action,null);
          return;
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
        case 'locale':
          if (id===undefined && LOCALES.includes(payload)) {
            localeMode=normalizeLocale(payload);
            state.locale=localeMode;
            const resolved=resolveLocale(localeMode,systemLocale);
            setLocale(resolved);
            try { localePref.save(localeMode); } catch {}
            rebuildMenu();
            syncWindowTitle();
            readStartup();
            if (state.error) state.error=translateKnownMessage(state.error,resolved);
            if (state.winService?.error) state.winService.error=translateKnownMessage(state.winService.error,resolved);
            if (serviceActive() && winService) {
              void winService.sendCommand('setLocale',{locale:resolved}).catch(()=>{});
            }
            update();
          }
          return;
        case 'allow':
          if(typeof payload==='boolean' && (!state.session || !payload)) {
            state.error='';
            if (serviceActive()) {
              void winService.sendCommand('setEnabled',{enabled:payload})
                .then(applyServiceHostSnapshot)
                .catch(err=>warn(err.message || t('core.app.winServiceSetEnabledFailed')));
            } else {
              void enable(payload).catch(()=>warn(t('core.app.saveAccessSettingFailed')));
            }
          }
          return;
        case 'permission':
          if(['input','screen'].includes(payload)) void showPermission(payload).catch(()=>warn(t('core.app.openSystemSettingsManual')));
          return;
        case 'forget':
          if(typeof payload==='string') {
            if (serviceActive()) {
              const shared=serviceHostState?.trusted?.some(peer=>peer.id===payload);
              try { pairing.forget(payload); }
              catch { warn(t('core.app.winServiceForgetFailed')); }
              update();
              if (shared) {
                void winService.sendCommand('forget',{id:payload})
                  .then(applyServiceHostSnapshot)
                  .catch(err=>warn(err.message || t('core.app.winServiceForgetFailed')));
              }
              return;
            }
            try { pairing.forget(payload);firstLogin?.revoke(payload);readStartup();update(); }
            catch {
              void enable(false);
              warn(t('core.app.forgetSaveFailed'));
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
          if (viewerProfile && !valid()) return warn(t('core.app.profileChangedReopen'));
          if (!available()) {
            warn(t('core.app.cannotVerifyUnlocked'));
            return;
          }
          refreshWifi();
          if (viewerLease) {
            const issue=winViewerIssue();
            if (issue) return warn(issue);
            void viewerLease.dial(payload).catch(error=>warn(error.message || t('core.app.actionFailedRetry')));
          } else controller.connect(payload.host,payload.port,payload.quality);
          return;
        default: controller.command(id,action,payload);
      }
    } catch(error) {warn(error.message || t('core.app.actionFailedRetry'));}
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
      viewerLease?.cancelPending();
      controller.active?.input?.freeze?.();
      controller.stop(t('core.app.lockedOrSleepSharing'));
    }
    else checkEnvironment();
    lan?.refresh();
  }]);
  for(const [event,handlePower] of handlers) powerMonitor.on(event,handlePower);
  const displayEvents=['display-removed','display-added','display-metrics-changed'];
  for(const event of displayEvents) screen.on(event,checkEnvironment);
  let displayTimer;
  const checkWindowDisplay=()=>{
    if (disposed || win.isDestroyed()) return;
    const next=controllerDisplay();
    const supported=native?.hdrViewer===true;
    if (state.nativeHdr===supported && JSON.stringify(state.controllerDisplay)===JSON.stringify(next)) return;
    state.controllerDisplay=next;
    state.nativeHdr=supported;
    update();
  };
  const refreshWindowDisplay=()=>{
    clearTimeout(displayTimer);
    displayTimer=setTimeout(checkWindowDisplay,100);
  };
  win.once('ready-to-show',checkWindowDisplay);
  win.on('move',refreshWindowDisplay);
  win.on('resize',refreshWindowDisplay);
  win.on('focus',()=>{
    if (disposed) return;
    checkEnvironment();
    if (!state.session && isMac) {readStartup();refreshWifi();update();}
  });
  const stopService=session=>stopServiceSession(winService,session.id,snapshot=>{
    if (serviceHostState?.session?.id===session.id) applyServiceHostSnapshot(snapshot);
  });
  const onStopError=error=>warn(error?.message || t('core.app.winServiceStopSessionFailed'));
  installHostWindow({app,win,dialog,powerMonitor,platform,state,available:()=>available() && (review || !machine || output.ready()),busy:()=>firstLogin?.busy===true,
    stopService,onStopError,
    stopHosting:session=>{
      if (controller.active?.view!==session) return;
      controller.stop(t('core.app.sharingStoppedKeepEnabled'));
    }});
  if (review) {
    win.once('focus',()=>status('ui-window-active'));
    win.once('close',()=>status('ui-close'));
    app.once('before-quit',()=>status('ui-quit'));
  }
  recovery=installUIRecovery({app,win,powerMonitor,trace:status,
    stop:()=>{
      viewerLease?.cancelPending();
      if (serviceActive() && serviceHostState?.session)
        void stopService(serviceHostState.session).catch(onStopError);
      controller.stop(t('core.app.uiUnresponsiveStopped'));
      exportStats.cancel();
    },
    reload:()=>win.loadFile(page),
    restored:()=>{
      if (disposed) return;
      state.error=t('core.app.uiRestoredReconnect');
      checkEnvironment();
      update();
    }
  });
  wc.on('did-start-loading',()=>{viewerLease?.cancelPending();controller.stop();});
  const onThemeUpdated=()=>{
    if (!disposed && !win.isDestroyed()) win.setBackgroundColor(windowBackground(nativeTheme?.shouldUseDarkColors===true));
  };
  nativeTheme?.on?.('updated',onThemeUpdated);
  const onBeforeQuit=()=>{
    stopBlocker();
    if (isWin && controller.active?.view?.role==='host') { try { native?.winVddSetHdr?.(false); } catch {} }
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
    viewerLease?.cancelPending();
    winService?.close();
    nativeTheme?.off?.('updated',onThemeUpdated);
    clearInterval(check);
    clearInterval(gate);
    for(const [event,handlePower] of handlers) powerMonitor.off(event,handlePower);
    for(const event of displayEvents) screen.off(event,checkEnvironment);
    win.off('ready-to-show',checkWindowDisplay);
    win.off('move',refreshWindowDisplay);
    win.off('resize',refreshWindowDisplay);
    clearTimeout(displayTimer);
    controller.stop(); try { primary?.release(); } catch {} server?.close(); lan?.close();
  });
  await win.loadFile(page);
  if (disposed) return;
  if (winService) await refreshWinService();
  if (disposed) return;
  lan=discover({identity:{name,platform,id:pairing.id},advertise:()=>!serviceActive() && canHost(),
    update:devices=>{state.devices=devices;update();},warn});
  if (!viewerProfile && !serviceActive() && !serviceQueryFailed && !needsLocalReload && pref.read()) await enable(true,true);
  if (!disposed) rebuildMenu();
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
        link.on('pair',()=>link.close(t('core.app.verifyExistingTrust')));
        link.on('ready',()=>{
          if (!link.loginRequired || !link.nativeVideo || !link.trustedReconnect ||
              link.peerId!==pins[0].id) link.close(t('core.app.notTrustedLoginWindow'));
        });
        const independent=app.commandLine.hasSwitch('review-headless');
        controller.attach(link,'viewer',host,{width:3840,height:2160,fps:120,cursorMode:'local',
          ...(independent?{virtual:true}:{})},PORT);
      } catch {warn(t('core.app.loginPreviewStartFailed'));}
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
  const systemLocale=detectSystemLocale();
  const localePref=localePreference(dir);
  setLocale(resolveLocale(localePref.read(),systemLocale));
  const name=(os.hostname().replace(/\.local$/i,'').replace(/[\p{Cc}\p{Cf}]/gu,'').trim()||t('core.app.defaultDeviceName')).slice(0,64);
  const native=nativeVideo(null,app.isPackaged);
  const winDisplay=native ? createWinDisplay(app.isPackaged) : null;
  const primary=native && winDisplay ? createVirtualDisplay({api:winDisplay,screen,
    onRestoreError:message=>{if(!disposed) warn(message);}}) : null;
  const winLoginHost=native?.loginHost===true;
  const options={dir,name,platform:'win32',displayRecovery:true,nativeVideo:!!native,
    nativeAudio:native?.audioHost===true,nativeHdr:native?.hdrHost===true,
    independentDisplay:!!primary,classifyControl:native?.classifyControl,
    lockScreen:winLoginHost,hostLockScreen:winLoginHost,winLoginHost,displayHints:false};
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
      if (disposed || suspended) return 'blocked';
      if (winLoginHost && native.winLoginAvailable()===true) return 'login';
      return isWinSessionLocked(native,locked,null) ? 'blocked' : 'desktop';
    } catch {return 'blocked';}
  }
  const canHost=()=>!disposed && state.enabled && !ipcServer?.viewerReserved && mode()!=='blocked';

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
    if (useNative!==true) throw Error(t('core.app.nativeVideoOnly'));
    const saved=controller.active;
    if (authentication===true) {
      const display=currentPrimary(screen);
      const authorized=()=>winLoginHost && saved && controller.active===saved && !ipcServer?.viewerReserved &&
        state.enabled && saved.link.ready && saved.link.windowsLock===true && saved.link.trustedReconnect &&
        saved.link.loginRequired && !saved.link.firstLogin && saved.view.role==='host' &&
        saved.view.authentication && pairing.trustedLoginPeer(saved.link.peerId,'host') &&
        mode()==='login' && sameScreen(display,currentPrimary(screen));
      if (!display || settings.virtual || !authorized()) throw Error(t('core.app.systemSessionChanged'));
      shutdownActiveInput();
      const canInput=()=>authorized() && saved.view.loginControl===true && saved.view.phase==='streaming' &&
        saved.video?.loginVisible?.()===true;
      // A separate login worker binding prevents a reset, failure or stale
      // endpoint from falling back to ordinary input on the next desktop.
      const bridge={
        loginInputOnly:true, winInputInit:native.winInputInit, winInputShutdown:native.winInputShutdown,
        winLoginAvailable:canInput,
        winInputSend:(...args)=>canInput() ? saved.video.loginInput(...args) : -1
      };
      const input=createInput(screen,{displayId:display.id,platform:'win32',serviceHost:true,nativeVideo:bridge,
        authorize:canInput,outputReady:canInput});
      activeInput=input;
      activeDisplay=display;
      return {input,display,virtual:false};
    }
    const inSession=()=>saved===controller.active && state.enabled && mode()==='desktop';
    const alive=()=>inSession();
    if (!inSession()) throw Error(t('core.app.systemSessionChanged'));
    if (settings.virtual && !primary) throw Error(t('core.app.noVirtualPrimary'));
    if (saved.reconfigured) await settleHostDisplays({screen,primary,alive});
    let display=await selectHostDisplay({screen,primary,settings,alive});
    const hz=primary?.verifiedHz;
    if (primary?.valid() && Number.isFinite(hz)) {
      display={...display,displayFrequency:hz};
    }
    if (!alive()) throw Error(t('core.app.sessionEnded'));
    if (currentPrimary(screen)?.id!==display.id) {
      throw Error(t('core.app.noShareablePrimaryWin'));
    }
    if (!sameScreen(display,currentPrimary(screen))) {
      throw Error(t('core.app.displayModeChanged'));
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
    return {input,display,virtual:settings.virtual===true,
      displayChanged:()=>inSession() && (!sameScreen(display,currentPrimary(screen)) ||
        (settings.virtual && !primary.valid()))};
  }

  controller=new Controller({
    pairing,native,state,
    emit:()=>{},
    update,prepare,onEnd,
    manualLoginConfirmation:winLoginHost,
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
      const oldServer=server; server=undefined;
      stopIncoming(state,oldServer,controller);
    } else if (!server) {
      try {
        // Retry transient EADDRINUSE up to 16x250ms for clean GUI -> Service port 49762 handoff.
        let listener;
        const retries=16;
        for (let attempt=0;;attempt++) {
          if (disposed || epoch!==listenEpoch) return;
          try {
            listener=await pairing.listen({host:'0.0.0.0',port:PORT,
              allowAddress:ip=>epoch===listenEpoch && allowed(ip) && canHost(),
              isLocked:()=>mode()!=='desktop',
              onSession:(link,ip)=>epoch===listenEpoch && canHost()?controller.incoming(link,ip):link.close()});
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
          warn(t('core.app.listenerInterrupted'));
        });
        state.enabled=true;
        state.error='';
      } catch {
        if (epoch===listenEpoch) warn(t('core.app.listenerStartFailed',{port:PORT}));
        return;
      }
    }
    if (disposed) return;
    try { if (!restore) pref.save(state.enabled); }
    catch { warn(state.enabled ? t('core.app.sharingSaveFailedEnabled') : t('core.app.serviceSharingSaveFailedDisabled')); }
    update();
    lan?.refresh();
  }

  function checkDisplayAndNetwork() {
    if (state.session?.role==='host' && activeDisplay &&
        (!sameScreen(activeDisplay,currentPrimary(screen)) || (primary?.active && !primary.valid()))) {
      controller.active?.input?.freeze?.();
      if (!controller.recoverDisplay()) controller.stop(t('core.app.primaryDisplayChanged'));
    }
    if (state.session?.host && !allowed(state.session.host)) {
      controller.stop(t('core.app.networkChanged'));
    }
  }
  function reconcileConsole() {
    if (disposed || !state.session) return;
    const actual=mode();
    if (state.session.authentication) {
      if (actual==='login') return;
      controller.active?.input?.freeze?.();
      if (actual==='desktop' && native.winDesktopState(null)===0) controller.consoleReady();
      else if (suspended) controller.stop(t('core.app.lockedOrSleepDesktop'));
      else controller.endLoginMedia();
      return;
    }
    if (actual!=='desktop') {
      controller.active?.input?.freeze?.();
      controller.stop(t('core.app.lockedOrSleepDesktop'));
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
      controller.stop(t('core.app.lockedOrSleepSharing'));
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
    setLocale:async nextLocale=>{
      setLocale(resolveLocale(normalizeLocale(nextLocale),systemLocale));
      update();
    },
    approve:async({id,code,remember})=>{
      const s=state.session;
      if (!s || s.phase!=='pairing') throw Error(t('core.app.noPendingPairing'));
      if (id && s.id!==id) throw Error(t('core.app.pairingSessionChanged'));
      if (code && s.code && s.code!==code) throw Error(t('core.app.pairingCodeMismatch'));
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
        controller.stop(t('core.app.sharingStoppedKeepEnabled'));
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
      const systemLocale=detectSystemLocale();
      let initialPref='system';
      try { initialPref=localePreference(app.getPath('userData')).read(); } catch {}
      setLocale(resolveLocale(initialPref,systemLocale));
      applyApplicationMenu(null);
      return boot();
    }).catch(error=>{
      if (background) {status('boot-failed');return app.exit(70);}
      dialog.showErrorBox(t('core.app.launchFailedTitle'),error.message);
      app.quit();
    });
  }
}
module.exports={launch,buildWindow,buildApplicationMenu,detectSystemLocale,page,installPermissions,isWinSessionLocked};
