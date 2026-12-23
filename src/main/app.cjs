'use strict';
const {app,BrowserWindow,Menu,ipcMain,desktopCapturer,screen,systemPreferences,shell,
  powerSaveBlocker,powerMonitor,dialog,globalShortcut} = require('electron');
const fs=require('node:fs');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const os=require('node:os');
const {makePairing}=require('./pairing.cjs');
const {discover,allowed,interfaces,PORT}=require('./discovery.cjs');
const {Controller}=require('./session.cjs');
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
    if (name!=='display-capture' || c.view.role!=='host' || c.view.phase!=='negotiating' ||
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
function permissions() {
  return {screen: !isMac || systemPreferences.getMediaAccessStatus('screen')==='granted',
    input: !isMac || systemPreferences.isTrustedAccessibilityClient(false)};
}

// Local preflight for support and build verification. Does not ask for access,
// start listeners, capture pixels, create device credentials or inject input.
async function diagnostic() {
  const win=buildWindow({show:false,partition:'diagnostic'});
  const p=permissions();
  const primary=screen.getPrimaryDisplay();
  const info={name:'Uni Remote',platform:process.platform,arch:process.arch,
    version:app.getVersion(),electron:process.versions.electron,permissions:p,
    display:{width:Math.round(primary.bounds.width*primary.scaleFactor),
      height:Math.round(primary.bounds.height*primary.scaleFactor),hz:primary.displayFrequency},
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
  info.inputBindingsLoaded=typeof createInput(screen).handle==='function';
  console.log(JSON.stringify(info));
  win.destroy();
}

async function boot() {
  const dir=app.getPath('userData');
  const pref=path.join(dir,'sharing.json');
  const name=(os.hostname().replace(/\.local$/i,'').replace(/[\p{Cc}\p{Cf}]/gu,'').trim()||'电脑').slice(0,64);
  const platform=process.platform;
  const pairing=await makePairing({dir,name,platform});
  const win=buildWindow();
  const wc=win.webContents;
  const state={name,platform,addresses:[],port:PORT,enabled:false,devices:[],trusted:[],
    permissions:permissions(),session:null,error:''};
  let server,lan,blocker,listenEpoch=0,disposed=false,displayId;
  let locked=powerMonitor.getSystemIdleState(1)==='locked', suspended=false;
  const available=()=>!locked && !suspended && !disposed;
  const canHost=()=>state.enabled && available();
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
  const onEnd=()=>{
    displayId=undefined;
    if (blocker!==undefined) {powerSaveBlocker.stop(blocker);blocker=undefined;}
    if(!disposed) {
      if (!wc.isDestroyed()) wc.setIgnoreMenuShortcuts(false);
      globalShortcut.unregister('CommandOrControl+Alt+Shift+Escape');
      if (win.isFullScreen()) win.setFullScreen(false);
      win.setTitle('Uni Remote');
    }
  };
  async function prepare() {
    const saved=controller.active;
    if(!canHost()) throw Error('当前不可共享，请先解锁电脑并开启允许被控。');
    state.permissions=permissions();
    if (!state.permissions.screen) throw Error('请在被控 Mac 上允许屏幕录制，再退出并重新打开应用。');
    if (!state.permissions.input) throw Error('请在被控 Mac 的辅助功能中授权 Uni Remote。');
    const display=screen.getPrimaryDisplay();
    if (!display || display.id===-1) throw Error('没有可用的主显示器，请先连接显示器或启用虚拟屏。');
    const sources=await desktopCapturer.getSources({types:['screen'],thumbnailSize:{width:0,height:0}});
    if (saved!==controller.active || !canHost()) throw Error('会话已结束');
    const source=sources.find(s=>s.display_id===String(display.id));
    if (!source || screen.getPrimaryDisplay().id!==display.id) {
      throw Error('未找到可共享的主屏，请检查录屏权限和显示器连接。');
    }
    const input=createInput(screen,{displayId:display.id});
    displayId=display.id;
    blocker=powerSaveBlocker.start('prevent-app-suspension');
    win.setTitle('正在共享主屏 · Uni Remote');
    saved.view.shortcut=globalShortcut.register('CommandOrControl+Alt+Shift+Escape',()=>controller.stop());
    return {sourceId:source.id,input};
  }
  const controller=new Controller({pairing,state,emit,update,prepare,onEnd,onPair:role=>{
    if(role==='host' && !disposed) {
      if(win.isMinimized()) win.restore();
      win.show();
    }
  }});
  installPermissions(wc,controller,state);

  async function enable(value) {
    const epoch=++listenEpoch;
    if(!value) {
      state.enabled=false;
      server?.close(); server=undefined;
      if(state.session?.role==='host') controller.stop();
    } else if (!server) {
      try {
        const listener=await pairing.listen({host:'0.0.0.0',port:PORT,
          allowAddress: ip=>canHost() && allowed(ip),
          onSession:(link,ip)=>controller.incoming(link,ip)});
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
    try { fs.writeFileSync(pref,JSON.stringify({enabled:state.enabled}),{mode:0o600}); }
    catch {warn('本次设置未能保存，请检查应用数据目录是否可写。');}
    update(); lan?.refresh();
  }
  function checkEnvironment() {
    if (disposed) return;
    const before=JSON.stringify([state.permissions,state.addresses]);
    state.permissions=permissions();
    state.addresses=interfaces().map(i=>i.address);
    if (state.session?.role==='host' && displayId!==undefined &&
        (!state.permissions.screen || !state.permissions.input || screen.getPrimaryDisplay()?.id!==displayId)) {
      controller.stop('系统权限或主屏已更改，请重新检查并连接。');
    }
    if(state.session?.host && !allowed(state.session.host)) controller.stop('网络已变更，请重新连接。');
    if(before!==JSON.stringify([state.permissions,state.addresses])) update();
  }
  async function showPermission(which) {
    if(!isMac || state.session) return;
    if (which==='input') systemPreferences.isTrustedAccessibilityClient(true);
    if (which==='screen') {
      // Only request OS consent following an explicit local action. No image is sent.
      try { await desktopCapturer.getSources({types:['screen'],thumbnailSize:{width:0,height:0}}); } catch {}
    }
    if (!permissions()[which]) {
      const pane=which==='screen'?'ScreenCapture':'Accessibility';
      await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_'+pane);
    }
    checkEnvironment();
  }
  const exportStats=createExporter({
    getSession:()=>disposed ? null : state.session,
    pick:options=>dialog.showSaveDialog(win,options),
    notify:(id,message)=>emit('exportResult',{id,message})
  });
  function handle(event,action,payload,id) {
    if(disposed || event.sender!==wc || event.senderFrame!==wc.mainFrame) return;
    try {
      switch(action) {
        case 'initial': return update();
        case 'refresh': checkEnvironment();lan?.refresh();state.error='';return update();
        case 'stop': if(state.session?.id===id) controller.stop(); return;
        case 'exportStats': void exportStats(id,payload); return;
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
            try { pairing.forget(payload);update(); }
            catch {
              void enable(false);
              warn('当前已撤销并关闭接入，但无法保存撤销记录。重启可能恢复旧信任，请检查存储后重新撤销。');
            }
          }
          return;
        case 'connect':
          if(available() && !state.session) controller.connect(payload.host,payload.port,payload.quality);
          return;
        default: controller.command(id,action,payload);
      }
    } catch(error) {warn(error.message || '操作失败，请重试。');}
  }
  ipcMain.on('uni:cmd',handle);
  const check=setInterval(checkEnvironment,2500);
  const powerEvents={
    'suspend':()=>{suspended=true;},
    'resume':()=>{suspended=false;locked=locked || powerMonitor.getSystemIdleState(1)==='locked';},
    'lock-screen':()=>{locked=true;},
    'unlock-screen':()=>{locked=false;}
  };
  const handlers=Object.entries(powerEvents).map(([event,change])=>[event,()=>{
    change();
    if(!available()) controller.stop('系统锁定或睡眠，共享已停止。');
    else checkEnvironment();
    lan?.refresh();
  }]);
  for(const [event,handlePower] of handlers) powerMonitor.on(event,handlePower);
  const displayEvents=['display-removed','display-added','display-metrics-changed'];
  for(const event of displayEvents) screen.on(event,checkEnvironment);
  win.on('focus',checkEnvironment);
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
    for(const [event,handlePower] of handlers) powerMonitor.off(event,handlePower);
    for(const event of displayEvents) screen.off(event,checkEnvironment);
    controller.stop(); server?.close(); lan?.close();
  });
  await win.loadFile(page);
  if (disposed) return;
  lan=discover({identity:{name,platform,id:pairing.id},advertise:canHost,
    update:devices=>{state.devices=devices;update();},warn});
  let previouslyEnabled=false;
  try {previouslyEnabled=JSON.parse(fs.readFileSync(pref,'utf8')).enabled===true;} catch {}
  if(previouslyEnabled) await enable(true);
  update();
}

function launch() {
  app.setName('Uni Remote');
  if (process.argv.includes('--diagnose')) {
    app.setActivationPolicy?.('accessory');
    app.whenReady().then(diagnostic).then(()=>app.exit(0),error=>{console.error(error);app.exit(1);});
  } else if(!app.requestSingleInstanceLock()) app.quit();
  else {
    app.on('second-instance',()=>BrowserWindow.getAllWindows()[0]?.show());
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
