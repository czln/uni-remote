'use strict';
const {createControllerProfile}=require('./controller-profile.cjs');
const {sharingPreference}=require('./sharing-preference.cjs');
const {makePairing}=require('./pairing.cjs');

// Native local actions only. Never pass a locator, directory name, certificate
// or command-line switch through a renderer, URL, discovery packet or IPC.
const unavailable='原主控资料不可用。请检查资料位置、权限和原配对。';
const busy='请先结束会话并在本机关闭「允许被控」和「登录后启动」，再切换主控资料。';
const switched='主控资料选择已变更，请退出并重新打开 Uni Remote。';
function safeToSwitch(app,defaultDir) {
  try {
    const setting=app.getLoginItemSettings({type:'mainAppService'});
    return setting.openAtLogin===false && ['not-registered','not-found'].includes(setting.status) &&
      !sharingPreference(defaultDir).read();
  } catch {return false;}
}
const requireState=ok=>{if(!ok) throw Error(unavailable);};
const prompt=(message,detail,accept)=>({type:'question',message,detail,
  buttons:['取消',accept],cancelId:0,defaultId:0,noLink:true});

function controllerMenu({app,win,dialog,dir,defaultDir,options,local,canChoose=()=>true,
    store=createControllerProfile({home:app.getPath('home'),defaultDir}),create=makePairing,
    idle=()=>safeToSwitch(app,defaultDir)}) {
  const standard=dir===defaultDir;
  let pending=false,committed=false,active=false,initial=null;
  const foreground=()=>!win.isDestroyed() && win.isVisible() && win.isFocused() && local();
  const same=(a,b)=>a?.dir===b?.dir && a?.id===b?.id;
  const current=()=>{
    if (!store.present()) return null;
    const selection=store.read();
    requireState(selection);
    return selection;
  };
  const confirm=async opts=>(await dialog.showMessageBox(win,opts)).response===1;
  function reopen() {
    // Never carry a development user-data-dir, debug flag or an argument
    // supplied by a second instance to the regular application.
    committed=true;
    try {app.relaunch({args:[]});app.quit();}
    catch {committed=false;throw Error(switched);}
  }
  async function createViewer(entry,unchanged) {
    const {valid,credentials,saved}=store.inspect(entry.dir);
    // Pin the same locator and pair of files for both TLS handshakes and
    // the live session. A replacement must not revive a revoked choice.
    let revoked=false;
    const authorized=()=>{
      if (!revoked) {
        try {revoked=!valid() || !unchanged();}
        catch {revoked=true;}
      }
      return !revoked;
    };
    const pairing=await create({...options,viewerProfile:{valid:authorized,credentials,saved}});
    requireState(authorized() && pairing.id===entry.id);
    active=true;
    return {pairing,valid(){
      try {if (!revoked && !pairing.trusted().length) revoked=true;}
      catch {revoked=true;}
      return authorized();
    }};
  }
  async function recoveryWindow() {
    // On a cold start the window can finish activating after its creation.
    // Never force it to the foreground or wait through a lock/unlock.
    if (win.isDestroyed() || !win.isVisible() || !local() || typeof win.once!=='function') return false;
    await new Promise(resolve=>{
      const finish=()=>{
        clearTimeout(timer);
        win.off('focus',finish);
        win.off('closed',finish);
        resolve();
      };
      const timer=setTimeout(finish,1500);
      win.once('focus',finish);
      win.once('closed',finish);
    });
    return foreground();
  }
  async function start() {
    if (standard) {
      let unchanged;
      try {
        if (store.present()) {
          unchanged=store.guardSelection();
          initial=store.read();
          requireState(initial && idle() && unchanged());
          const chosen=await createViewer(initial,unchanged);
          requireState(unchanged() && idle());
          return chosen;
        }
      } catch {
        // Invalid selections must not silently boot a different identity.
        // Leave a deliberate recovery action even if the old drive vanished.
        try {
          requireState(unchanged?.());
          const conflict=!idle();
          const message=conflict?'默认资料接入设置与仅作主控冲突。':unavailable;
          const details='选择返回会移除资料位置记录，保留原配对和默认资料。'+
            (conflict?'默认资料可能已开启被控，返回后会恢复原有接入和启动设置。':'');
          if (!foreground() && !await recoveryWindow()) return null;
          requireState(unchanged());
          if (!await confirm(prompt(message,details,'返回默认资料')) || !foreground()) return null;
          requireState(unchanged() && (!idle())===conflict && store.clear());
          active=false;initial=null;
        } catch {throw Error(unavailable);}
      }
    }
    return {pairing:await create(options)};
  }
  async function change(action,identity,warn) {
    if (pending || committed || !foreground()) return;
    if (!canChoose() || !idle()) return warn(busy);
    pending=true;
    try {
      const guard=store.present()?store.guardSelection():()=>!store.present();
      const before=current();
      requireState(guard());
      requireState(!standard || same(before,initial));
      const stillLocal=()=>foreground() && canChoose() && idle() && guard() && same(before,current());
      if (action==='restore') {
        if (!standard || !active || !before) return;
        if (!await confirm(prompt('返回默认资料？','只移除主控资料位置记录，原配对仍保留。应用将重新打开。','返回默认资料'))) return;
        if (!stillLocal()) return;
        requireState(store.clear());
      } else {
        let target=dir;
        if (action==='select' && standard && !active) {
          const choice=await dialog.showOpenDialog(win,{title:'选择已有 Uni Remote 主控资料',
            buttonLabel:'选择资料目录',properties:['openDirectory','dontAddToRecent','noResolveAliases']});
          if (choice.canceled || !stillLocal()) return;
          requireState(choice.filePaths.length===1);
          target=choice.filePaths[0];
        } else if (action!=='current' || standard) return;
        // Require explicit local consent before reading the two files.
        const detail=(before?'将替换上次的主控选择。':'')+
          '应用会在原位置核对身份与信任记录，只记住目录和公开指纹。以后直接打开应用时，仅可连接双方都记住的设备。'+
          '在「连接」菜单可返回默认资料。请只使用自己的配对目录。';
        if (!await confirm(prompt('使用这套主控资料并重新打开？',detail,'仅作主控')) || !stillLocal()) return;
        const profile=store.inspect(target);
        const checked=await create({...options,viewerProfile:profile});
        requireState(standard || checked.id===identity);
        if (!stillLocal()) return;
        requireState(profile.valid());
        store.ensureDefault();
        requireState(profile.valid() && stillLocal());
        store.set(target,checked.id);
        requireState(profile.valid() && same({dir:target,id:checked.id},current()));
      }
      reopen();
    } catch (error) {
      if (!win.isDestroyed()) warn(error?.message===switched?switched:unavailable);
    } finally {pending=false;}
  }
  function menu(identity,warn) {
    const [label,action]=active?['返回默认资料','restore']:standard?
      ['选择已有主控资料…','select']:['双击启动时使用当前主控资料…','current'];
    return {label:'连接',submenu:[{label,click:()=>change(action,identity,warn)}]};
  }
  return {start,menu,get busy(){return pending||committed;}};
}
module.exports={controllerMenu,safeToSwitch};
