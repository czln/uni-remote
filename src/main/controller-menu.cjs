'use strict';
const {createControllerProfile}=require('./controller-profile.cjs');
const {sharingPreference}=require('./sharing-preference.cjs');
const {makePairing}=require('./pairing.cjs');
const {t}=require('../shared/i18n.mjs');

// Native local actions only. Never pass a locator, directory name, certificate
// or command-line switch through a renderer, URL, discovery packet or IPC.
const unavailable=()=>t('core.controller.unavailable');
const busy=()=>t('core.controller.busy');
const switched=()=>t('core.controller.switched');
function safeToSwitch(app,defaultDir) {
  try {
    const setting=app.getLoginItemSettings({type:'mainAppService'});
    return setting.openAtLogin===false && ['not-registered','not-found'].includes(setting.status) &&
      !sharingPreference(defaultDir).read();
  } catch {return false;}
}
const requireState=ok=>{if(!ok) throw Error(unavailable());};
const prompt=(message,detail,accept)=>({type:'question',message,detail,
  buttons:[t('core.common.cancel'),accept],cancelId:0,defaultId:0,noLink:true});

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
    catch {
      committed=false;
      const err=Error(switched());
      err.code='PROFILE_SWITCHED';
      throw err;
    }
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
          const message=conflict?t('core.controller.conflictTitle'):unavailable();
          const details=conflict?t('core.controller.recoveryDetailConflict'):t('core.controller.recoveryDetail');
          if (!foreground() && !await recoveryWindow()) return null;
          requireState(unchanged());
          if (!await confirm(prompt(message,details,t('core.controller.restoreAction'))) || !foreground()) return null;
          requireState(unchanged() && (!idle())===conflict && store.clear());
          active=false;initial=null;
        } catch {throw Error(unavailable());}
      }
    }
    return {pairing:await create(options)};
  }
  async function change(action,identity,warn) {
    if (pending || committed || !foreground()) return;
    if (!canChoose() || !idle()) return warn(busy());
    pending=true;
    try {
      const guard=store.present()?store.guardSelection():()=>!store.present();
      const before=current();
      requireState(guard());
      requireState(!standard || same(before,initial));
      const stillLocal=()=>foreground() && canChoose() && idle() && guard() && same(before,current());
      if (action==='restore') {
        if (!standard || !active || !before) return;
        if (!await confirm(prompt(t('core.controller.restoreTitle'),t('core.controller.restoreDetail'),t('core.controller.restoreAction')))) return;
        if (!stillLocal()) return;
        requireState(store.clear());
      } else {
        let target=dir;
        if (action==='select' && standard && !active) {
          const choice=await dialog.showOpenDialog(win,{title:t('core.controller.selectDialogTitle'),
            buttonLabel:t('core.controller.selectDialogButton'),properties:['openDirectory','dontAddToRecent','noResolveAliases']});
          if (choice.canceled || !stillLocal()) return;
          requireState(choice.filePaths.length===1);
          target=choice.filePaths[0];
        } else if (action!=='current' || standard) return;
        // Require explicit local consent before reading the two files.
        const detail=before?t('core.controller.useDetailReplace'):t('core.controller.useDetail');
        if (!await confirm(prompt(t('core.controller.useTitle'),detail,t('core.controller.useAccept'))) || !stillLocal()) return;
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
      if (!win.isDestroyed()) {
        const switchedMsg=switched();
        warn(error?.code==='PROFILE_SWITCHED' || error?.message===switchedMsg ? switchedMsg : unavailable());
      }
    } finally {pending=false;}
  }
  function menu(identity,warn) {
    const [label,action]=active?[t('core.controller.restoreAction'),'restore']:standard?
      [t('core.controller.menuSelect'),'select']:[t('core.controller.menuCurrent'),'current'];
    return {label:t('menu.connect'),submenu:[{label,click:()=>change(action,identity,warn)}]};
  }
  return {start,menu,get busy(){return pending||committed;}};
}
module.exports={controllerMenu,safeToSwitch};
