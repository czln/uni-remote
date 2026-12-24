'use strict';
const {app,BrowserWindow,Menu,ipcMain,desktopCapturer,screen,systemPreferences,shell,
  powerSaveBlocker,powerMonitor,dialog,globalShortcut} = require('electron');
const {sharingPreference}=require('./sharing-preference.cjs');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const os=require('node:os');
const {makePairing}=require('./pairing.cjs');
const {controllerMenu}=require('./controller-menu.cjs');
const {discover,allowed,interfaces,PORT}=require('./discovery.cjs');
const {nativeVideo}=require('./native-video.cjs');
const {macConsole}=require('./mac-console.cjs');
const {installHostWindow}=require('./host-window.cjs');
const {createAgentAccess}=require('./login-agent-access.cjs');
const {createLoginItem}=require('./login-item.cjs');
const {firstLoginSettings}=require('./first-login.cjs');
const {setTimeout:wait}=require('node:timers/promises');
const {makePermissions}=require('./mac-permissions.cjs');
const {consoleMode,sameScreen}=require('./console-state.cjs');
const {createVirtualDisplay}=require('./virtual-display.cjs');
const {Controller}=require('./session.cjs');
const {selectHostDisplay,currentPrimary}=require('./host-display.cjs');
const {createExporter}=require('./export.cjs');
const {createInput}=require('./input.cjs');

// A desktop responds to user input. Prefer the latest decoded frame over
// regular video cadence on a private LAN. See docs/validation.md for A/B data.
if(!app.commandLine.hasSwitch('force-fieldtrials')) {
  app.commandLine.appendSwitch('force-fieldtrials','WebRTC-ForcePlayoutDelay/min_ms:0,max_ms:0/');
}

const page=path.join(__dirname,'../renderer/index.html');
const isMac=process.platform==='darwin';
function installPermissions(wc,controller,state) {
  const origin=pathToFileURL(page).href;
  function permitted(sender,name,details,consume) {
    if (sender!==wc || sender.isDestroyed() || !details?.isMainFrame ||
        sender.getURL()!==origin || (details.requestingUrl && details.requestingUrl!==origin)) return false;
    if (name==='clipboard-sanitized-write') return !state.session;
    const c=controller.active;
    if (!c?.link.ready || state.session!==c.view) return false;
    if (name==='local-network' || name==='local-network-access') return true;
    if (c.native || name!=='display-capture' || c.view.role!=='host' || c.view.phase!=='negotiating' ||
        !state.enabled || !c.input || c.captureGranted || !state.permissions.screen || !state.permissions.input) return false;
    if (consume) {
      if (details.mediaTypes?.length!==1 || details.mediaTypes[0]!=='video') return false;
      c.captureGranted=true;
    }
    return true;
  }
  wc.session.setPermissionCheckHandler((w,n,_o,d)=>permitted(w,n,d,false));
  wc.session.setPermissionRequestHandler((w,n,cb,d)=>cb(permitted(w,n,d,true)));
}
function buildWindow({show=true,partition}={}) {
  const win=new BrowserWindow({title:'Uni Remote',width:1020,height:708,minWidth:860,minHeight:640,
    backgroundColor:'#f7f9fb',show,autoHideMenuBar:true,
    ...(!isMac && app.isPackaged ? {icon:path.join(process.resourcesPath,'uni-remote.png')} : {}),
    webPreferences:{partition,preload:path.join(__dirname,'preload.cjs'),nodeIntegration:false,
      sandbox:true,contextIsolation:true,webSecurity:true,backgroundThrottling:false,
      webviewTag:false,spellcheck:false,devTools:!app.isPackaged}});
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
  info.inputBindingsLoaded=typeof createInput(screen).handle==='function';
  console.log(JSON.stringify(info));
  win.destroy();
}

async function boot() {
  const dir=app.getPath('userData');
  const pref=sharingPreference(dir);
  const name=(os.hostname().replace(/\.local$/i,'').replace(/[\p{Cc}\p{Cf}]/gu,'').trim()||'电脑').slice(0,64);
  const platform=process.platform;
  const win=buildWindow();
  const native=nativeVideo(win,app.isPackaged);
  const machine=macConsole(app.isPackaged);
  const primary=native && machine?.display ? createVirtualDisplay({api:machine.display,screen,
    onRestoreError:message=>{if(!disposed) warn(message);}}):null;
  const canAuthenticate=!!(native && machine?.inventory);
  const options={dir,name,platform,nativeVideo:!!native,independentDisplay:!!primary,
    lockScreen:canAuthenticate,displayHints:typeof machine?.display?.reusable==='function'};
  const defaultDir=path.join(app.getPath('appData'),'Uni Remote');
  let canChoose=()=>false;
  let local=()=>consoleMode({session:machine?.session(),requiresSession:true,
    lockEvent:powerMonitor.getSystemIdleState(1)==='locked'})==='desktop';
  const selection=isMac && app.isPackaged ? controllerMenu({app,win,dialog,dir,defaultDir,options,local:()=>local(),canChoose:()=>canChoose()}) : null;
  const selected=selection ? await selection.start() : {pairing:await makePairing(options)};
  if (!selected || win.isDestroyed()) {app.quit();return;}
  const {pairing,valid}=selected;
  const viewerProfile=typeof valid==='function';
  const wc=win.webContents;
  const state={name,platform,version:app.getVersion(),nativeVideo:!!native,exportChunks:true,addresses:[],port:PORT,enabled:false,devices:[],trusted:[],
    permissions:permissions(),canPost:access.canPost(),session:null,error:''};
  let server,lan,blocker,listenEpoch=0,disposed=false,activeDisplay,hostingChanges=0;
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
  let locked=powerMonitor.getSystemIdleState(1)==='locked', suspended=false;
  function mode() {
    try {
      return consoleMode({session:machine?.session(),lockEvent:locked,asleep:suspended,disposed,canAuthenticate,requiresSession:isMac});
    } catch {return 'blocked';}
  }
  const available=()=>!disposed && !suspended && !locked && (!machine || mode()==='desktop');
  local=()=>available() && mode()==='desktop' && !state.session && !firstLogin?.busy;
  canChoose=()=>!hostingChanges && !server && !state.enabled;
  readStartup();
  const canHost=()=>!viewerProfile && state.enabled && !firstLogin?.busy && mode()!=='blocked';
  wc.on('before-input-event',(_event,key)=>{
    const watching=state.session?.role==='viewer' && state.session.phase==='streaming';
    wc.setIgnoreMenuShortcuts(watching && !(key.meta && ['KeyW','KeyQ'].includes(key.code)));
  });
  const emit=(type,body)=>{
    if (!disposed && !wc.isDestroyed()) wc.send('uni:event',type,body);
  };
  function update(){
    state.trusted=pairing.trusted();
    state.addresses=interfaces().map(i=>i.address);
    emit('state',state);
  }
  function warn(message) { state.error=message; update(); }
  const exportStats=createExporter({
    getSession:()=>disposed || state.session?.authentication ? null : state.session,
    pick:options=>dialog.showSaveDialog(win,options),
    request:payload=>emit('exportPull',payload),
    notify:(id,message,token)=>emit('exportResult',{id,message,token})
  });
  const onEnd=(_role,{resuming=false}={})=>{
    exportStats.cancel();
    activeDisplay=undefined;
    primary?.release();
    if (blocker!==undefined) {powerSaveBlocker.stop(blocker);blocker=undefined;}
    if(!disposed) {
      if (!wc.isDestroyed()) wc.setIgnoreMenuShortcuts(false);
      globalShortcut.unregister('CommandOrControl+Alt+Shift+Escape');
      if (resuming) return;
      if (win.isFullScreen()) win.setFullScreen(false);
      win.setTitle('Uni Remote');
    }
  };
  async function prepare(useNative,settings,authentication=false,mayCreateLoginDisplay=false,loginMode) {
    const saved=controller.active;
    const alive=()=>saved===controller.active && state.enabled && mode()===(authentication?'login':'desktop');
    if (!alive()) throw Error('系统会话已改变，请重新连接。');
    if (authentication && (!useNative || !saved.link.loginRequired || !saved.link.trustedReconnect))
      throw Error('系统登录仅向双方已记住的设备开放。');
    state.permissions=permissions();
    if (!state.permissions.screen) throw Error('请在被控 Mac 上允许屏幕录制，再退出并重新打开应用。');
    if (!state.permissions.input) throw Error('请在被控 Mac 的辅助功能中授权 Uni Remote。');
    state.canPost=access.canPost();
    if (state.canPost===false) throw Error('macOS 未允许 Uni Remote 投递键鼠事件。请检查辅助功能权限后重开应用。');
    if (settings.virtual && (authentication || !useNative || !primary))
      throw Error('当前系统不能创建独立主屏。');
    const display=await selectHostDisplay({screen,primary,settings,alive,authentication,loginMode,
      mayCreateLoginDisplay:mayCreateLoginDisplay===true && useNative && saved.link.independentDisplay===true});
    if (!alive()) throw Error('会话已结束');
    const sources=useNative ? [] : await desktopCapturer.getSources({types:['screen'],thumbnailSize:{width:0,height:0}});
    if (!alive()) throw Error('会话已结束');
    const source=sources.find(s=>s.display_id===String(display.id));
    if ((!useNative && !source) || currentPrimary(screen)?.id!==display.id) {
      throw Error('未找到可共享的主屏，请检查录屏权限和显示器连接。');
    }
    if (!permissions().screen || !permissions().input || access.canPost()===false || !sameScreen(display,currentPrimary(screen)))
      throw Error('准备期间权限或显示模式已改变。');
    const input=createInput(screen,{displayId:display.id,
      authorize:()=>alive() && sameScreen(display,currentPrimary(screen)),
      loginOwner:authentication ? ()=>saved.video?.loginOwner?.()??0 : undefined});
    activeDisplay=display;
    blocker=powerSaveBlocker.start('prevent-app-suspension');
    win.setTitle(authentication?'系统登录 · Uni Remote':'正在共享主屏 · Uni Remote');
    if (!authentication) {
      if (win.isMinimized()) win.restore();
      if (!win.isVisible()) win.show();
      if (settings.virtual) {
        const bounds=win.getBounds();
        win.setPosition(Math.round(display.bounds.x+Math.max(0,display.bounds.width-bounds.width)/2),
          Math.round(display.bounds.y+Math.max(0,display.bounds.height-bounds.height)/2));
      }
      saved.view.shortcut=globalShortcut.register('CommandOrControl+Alt+Shift+Escape',()=>controller.stop());
    }
    return {sourceId:source?.id,input,display,virtual:settings.virtual===true};
  }
  async function inspectDisplays() {
    // Read only active Uni Remote mode codes. This helper cannot change
    // the display arrangement or enumerate apps, windows or device names.
    if (!canHost() || mode()!=='login') return null;
    const modes=await machine?.display?.reusable?.();
    return canHost() && mode()==='login' ? modes : null;
  }
  const controller=new Controller({pairing,native,state,emit,update,prepare,onEnd,inspectDisplays,canResume:()=>available() && (!viewerProfile || valid()),onPair:role=>{
    if(role==='host' && available()) {
      if(win.isMinimized()) win.restore();
      win.show();
    }
  }});
  installPermissions(wc,controller,state);

  async function enable(value,restore=false) {
    if (viewerProfile || selection?.busy) return;
    ++hostingChanges;
    try {await setHosting(value,restore);} finally {--hostingChanges;}
  }
  async function setHosting(value,restore) {
    if (value && state.enabled && server) return;
    const epoch=++listenEpoch;
    if(!value) {
      state.enabled=false;
      server?.close(); server=undefined;
      if(state.session?.role==='host') controller.stop();
      try {firstLogin?.revoke();} catch {warn('首次登录授权清除失败，请检查此应用的数据目录。');}
    } else if (!server) {
      if (isMac && !machine) {
        warn('无法核实 macOS 登录状态，已禁止被控。请更新原生组件。');
        return;
      }
      try {
        // The pre-login listener relinquishes its port when LoginWindow
        // exits. Only retry this very short overlap on an existing opt-in.
        let listener;
        const retries=restore && firstLogin?.active()?16:0;
        for (let attempt=0;;attempt++) {
          if (disposed || epoch!==listenEpoch) return;
          try {
            listener=await pairing.listen({host:'0.0.0.0',port:PORT,
              allowAddress:ip=>allowed(ip) && canHost(),isLocked:()=>mode()!=='desktop',
              onSession:(link,ip)=>canHost()?controller.incoming(link,ip):link.close()});
            break;
          } catch (error) {
            if (error?.code!=='EADDRINUSE' || attempt>=retries) throw error;
            await wait(300);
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
  function checkEnvironment() {
    if (disposed) return;
    const before=JSON.stringify([state.permissions,state.canPost,state.addresses]);
    state.permissions=permissions();
    state.canPost=access.canPost();
    state.addresses=interfaces().map(i=>i.address);
    reconcileConsole();
    if (state.session?.role==='host' && activeDisplay) {
      if (!state.permissions.screen || !state.permissions.input || state.canPost===false) {
        controller.stop('系统权限已更改，请重新检查并连接。');
      } else if (!sameScreen(activeDisplay,currentPrimary(screen)) || (primary?.active && !primary.valid())) {
        // A monitor switch may be part of an unlock. Cut all access now,
        // retaining only the bounded, authenticated control handshake.
        if (state.session.authentication) controller.endLoginMedia();
        else controller.stop('主屏已更改，请重新检查并连接。');
      }
    }
    if(state.session?.host && !allowed(state.session.host)) controller.stop('网络已变更，请重新连接。');
    if(before!==JSON.stringify([state.permissions,state.canPost,state.addresses])) update();
  }
  function reconcileConsole() {
    if (disposed || !state.session) return;
    if (viewerProfile && !valid()) {
      controller.stop('主控资料或信任记录已改变，连接已停止。请重新打开应用。');
      return;
    }
    const actual=mode();
    if (state.session.role==='host' && state.session.authentication) {
      if (actual==='desktop') controller.consoleReady();
      else if (actual!=='login') controller.endLoginMedia();
    } else if (state.session.role==='host' ? actual!=='desktop' : !available()) {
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
  function handle(event,action,payload,id) {
    if(disposed || event.sender!==wc || event.senderFrame!==wc.mainFrame || selection?.busy) return;
    if (viewerProfile && ['loginItem','firstLogin','firstPermissions','allow','permission','forget'].includes(action)) return;
    try {
      switch(action) {
        case 'initial': return update();
        case 'refresh': readStartup();checkEnvironment();lan?.refresh();state.error='';return update();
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
        case 'stop': controller.cancel(id); return;
        case 'exportStats': void exportStats(id,payload); return;
        case 'exportChunk': exportStats.chunk(id,payload); return;
        case 'exportCancel': exportStats.cancel(id,payload); return;
        case 'fullscreen': if(state.session?.role==='viewer') win.setFullScreen(!win.isFullScreen());return;
        case 'allow':
          if(typeof payload==='boolean' && (!state.session || !payload)) {
            state.error=''; void enable(payload).catch(()=>warn('无法保存接入设置'));
          }
          return;
        case 'permission':
          if(['input','screen'].includes(payload)) void showPermission(payload).catch(()=>warn('请打开系统设置，手动授权。'));
          return;
        case 'forget':
          if(typeof payload==='string') {
            try { pairing.forget(payload);firstLogin?.revoke(payload);readStartup();update(); }
            catch {
              void enable(false);
              warn('当前已撤销并关闭接入，但无法保存撤销记录。重启可能恢复旧信任，请检查存储后重新撤销。');
            }
          }
          return;
        case 'connect':
          if (state.session || firstLogin?.busy) return;
          if (viewerProfile && !valid()) return warn('主控资料或信任记录已改变，请重新打开应用。');
          if (!available()) {
            warn('无法确认本机桌面已解锁。若解锁后仍无法连接，请退出并重新打开 Uni Remote。');
            return;
          }
          controller.connect(payload.host,payload.port,payload.quality);
          return;
        default: controller.command(id,action,payload);
      }
    } catch(error) {warn(error.message || '操作失败，请重试。');}
  }
  ipcMain.on('uni:cmd',handle);
  const check=setInterval(checkEnvironment,2500);
  const gate=setInterval(reconcileConsole,250);
  const powerEvents={
    'suspend':()=>{suspended=true;},
    'resume':()=>{suspended=false;locked=locked || powerMonitor.getSystemIdleState(1)==='locked';},
    'lock-screen':()=>{locked=true;},
    'unlock-screen':()=>{locked=false;}
  };
  const handlers=Object.entries(powerEvents).map(([event,change])=>[event,()=>{
    change();
    if (event==='lock-screen' || event==='suspend') controller.stop('系统锁定或睡眠，共享已停止。');
    else checkEnvironment();
    lan?.refresh();
  }]);
  for(const [event,handlePower] of handlers) powerMonitor.on(event,handlePower);
  const displayEvents=['display-removed','display-added','display-metrics-changed'];
  for(const event of displayEvents) screen.on(event,checkEnvironment);
  win.on('focus',()=>{
    if (disposed) return;
    checkEnvironment();
    if (!state.session && isMac) {readStartup();update();}
  });
  installHostWindow({app,win,dialog,powerMonitor,platform,state,available,busy:()=>firstLogin?.busy===true,
    stopHosting:session=>{
      if (controller.active?.view!==session) return;
      controller.stop('本次共享已停止。「允许被控」仍开启，可从已配对的电脑重新连接。');
    }});
  wc.on('render-process-gone',()=>{controller.stop();win.close();});
  win.on('unresponsive',()=>{
    controller.stop('界面未响应，共享已停止。');
    if (!wc.isDestroyed()) wc.forcefullyCrashRenderer();
  });
  wc.on('did-start-loading',()=>controller.stop());
  win.once('closed',()=>{
    disposed=true; ++listenEpoch;
    ipcMain.off('uni:cmd',handle);
    clearInterval(check);
    clearInterval(gate);
    for(const [event,handlePower] of handlers) powerMonitor.off(event,handlePower);
    for(const event of displayEvents) screen.off(event,checkEnvironment);
    controller.stop(); server?.close(); lan?.close();
  });
  await win.loadFile(page);
  if (disposed) return;
  lan=discover({identity:{name,platform,id:pairing.id},advertise:canHost,
    update:devices=>{state.devices=devices;update();},warn});
  if (!viewerProfile && pref.read()) await enable(true,true);
  if (!disposed && selection) {
    Menu.setApplicationMenu(Menu.buildFromTemplate([{role:'appMenu'},selection.menu(pairing.id,warn),{role:'editMenu'}]));
  }
  update();
}

function launch() {
  app.setName('Uni Remote');
  if (process.argv.includes('--diagnose')) {
    app.setActivationPolicy?.('accessory');
    app.whenReady().then(diagnostic).then(()=>app.exit(0),error=>{console.error(error);app.exit(1);});
  } else if(!app.requestSingleInstanceLock()) app.quit();
  else {
    app.on('window-all-closed',()=>app.quit());
    app.whenReady().then(()=>{
      Menu.setApplicationMenu(isMac ? Menu.buildFromTemplate([{role:'appMenu'},{role:'editMenu'}]) : null);
      return boot();
    }).catch(error=>{
      dialog.showErrorBox('Uni Remote 启动失败',error.message);
      app.quit();
    });
  }
}
module.exports={launch,buildWindow,page,installPermissions};
