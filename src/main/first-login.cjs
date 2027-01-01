'use strict';
const {createEnrollment,validInstallation}=require('./login-enrollment.cjs');
const {t}=require('../shared/i18n-main.mjs');

// Only created for the packaged, standard host profile. Service installation,
// local opt-in and each trusted controller's grant are independent decisions.
function firstLoginSettings({dir,pairing,enabled,approved,ready,installation,installationAsync,installer,foreground,
                             available=foreground,confirm,storage=createEnrollment}) {
  let busy=false,revision=0,notice='';
  function verified() {
    try {const id=installation();return validInstallation(id)?id:null;} catch {return null;}
  }
  function prerequisite() {
    if (enabled()!==true) return t('main.firstLogin.enableSharingFirst');
    if (approved()!==true) return t('main.firstLogin.enableLoginItemFirst');
    if (ready()!==true) return t('main.firstLogin.grantAppPermissionsFirst');
    return '';
  }
  function current() {
    const id=grants.mode();
    return !!id && verified()===id;
  }
  const grants=storage({dir,pairing,eligible:()=>foreground() && current() && !prerequisite()});
  // The old independent agent accepted a boolean marker. Disarm it before
  // restoring ordinary hosting. Never write a new approval during migration.
  function migrate() {
    try {grants.migrateLegacy();} catch {notice=t('main.firstLogin.cleanupFailed');}
  }
  function describe(present,id) {
    const saved=grants.mode();
    const on=!!saved && saved===id;
    const peers=grants.recordedPeers();
    const problem=installer.problem();
    const reason=prerequisite();
    let message=notice;
    if (busy) message=t('main.firstLogin.checking');
    else if (!message && on) {
      if (peers.length && grants.read()!==peers[0]) message=t('main.firstLogin.recordInvalid');
      else if (!approved()) message=t('main.firstLogin.loginItemInactive');
      else message=reason || (peers.length ? t('main.firstLogin.savedPendingReboot'):t('main.firstLogin.checkBeforeGrant'));
    } else if (!message) {
      message=problem || (saved || peers.length ? t('main.firstLogin.unverifiedAgent') :
        reason || (present ? t('main.firstLogin.offInstalled') : ''));
    }
    return {installed:!!id,enabled:on,enabledPeer:peers[0]??null,enabledPeers:peers,
      eligible:on && !busy && !reason,canEnable:!busy && !on && !problem && !reason,
      canRemove:!busy && !on && !problem && present,busy,message};
  }
  function read() {
    const present=installer.present();
    return describe(present,present ? verified() : null);
  }
  // A refresh may span a focus change, revocation or Installer run. Share only
  // a pending UI read. An action always makes its own current authorization check.
  let probe;
  function refresh() {
    const present=installer.present();
    if (busy || (!present && (!installer.loaded || installer.problem()))) {
      probe=undefined;
      return Promise.resolve(describe(present,null));
    }
    if (probe?.revision===revision && probe.present===present) return probe.result;
    const request={revision,present};
    probe=request;
    request.result=Promise.resolve().then(()=>{
      if (!present) return installer.loaded();
      return installationAsync ? installationAsync() : verified();
    }).catch(()=>null).then(result=>{
      if (probe!==request || revision!==request.revision || busy) return null;
      probe=undefined;
      if (installer.present()!==present) return refresh();
      return describe(present || result===true,present && validInstallation(result) ? result : null);
    });
    return request.result;
  }
  function revoke(peer) {
    revision++;
    notice='';
    grants.disable(peer);
  }
  async function configure(action) {
    if (busy || !foreground() || !['enable','disable','remove'].includes(action)) return;
    if (action==='disable') {revoke();return;}
    const remove=action==='remove',present=installer.present();
    const before=present ? verified() : null;
    const checkLoaded=remove && !present && typeof installer.loaded==='function';
    const status=describe(present || checkLoaded,before);
    if (remove ? !status.canRemove : !status.canEnable) return;
    const request=++revision;
    const allowed=()=>request===revision && available() && !installer.problem() &&
      (remove ? installer.present()===present : !prerequisite());
    busy=true;
    notice='';
    try {
      if (checkLoaded && (await installer.loaded()!==true || !foreground() || !allowed())) return;
      const yes=await confirm({type:'warning',defaultId:0,cancelId:0,
        buttons:[t('main.firstLogin.cancel'),t('main.firstLogin.openInstaller')],
        message:t(remove?'main.firstLogin.removeTitle':'main.firstLogin.enableTitle'),
        detail:t(remove?'main.firstLogin.removeDetail':'main.firstLogin.enableDetail')});
      if (yes!==true || !foreground() || !allowed() || current()) return;
      // Clear every prior grant before changing a protected job. Abandoning
      // Installer must never enable an older or partially installed service.
      grants.disable();
      if (await installer.open(action,()=>allowed() && !grants.mode())!==true) {
        notice=t(remove?'main.firstLogin.removeIncomplete':'main.firstLogin.notEnabled');return;
      }
      if (revision!==request) return;
      if (remove) {
        const unloaded=!installer.loaded || await installer.loaded()===false;
        if (revision===request) notice=t(unloaded && !installer.present() ?
          'main.firstLogin.removed':'main.firstLogin.removeIncomplete');
        return;
      }
      const fresh=verified();
      if (!fresh || fresh===before || !available() || prerequisite()) {
        notice=t('main.firstLogin.notEnabled');return;
      }
      grants.activate(fresh);
      if (request!==revision || grants.mode()!==fresh || !available() || prerequisite()) {
        grants.disable();
        notice=t('main.firstLogin.notEnabled');
      }
    } catch {
      notice=t('main.firstLogin.setupFailed');
    } finally {busy=false;}
  }
  async function change(peer) {
    if (busy || !foreground()) return;
    if (peer===null) return revoke();
    if (typeof peer!=='string' || !/^[a-f0-9]{64}$/.test(peer)) return;
    const status=read();
    if (!status.eligible || status.enabledPeers.includes(peer)) return;
    const selected=pairing.trusted().filter(d=>d.id===peer && ['darwin','win32'].includes(d.platform));
    if (selected.length!==1) return;
    const request=++revision;
    const installation=grants.mode();
    busy=true;
    notice='';
    try {
      const yes=await confirm({type:'warning',buttons:[t('main.firstLogin.cancel'),t('main.firstLogin.allowMac')],defaultId:0,cancelId:0,
        message:t('main.firstLogin.confirmMessage'),
        detail:t('main.firstLogin.confirmDetail',{name:selected[0].name,idPrefix:peer.slice(0,12)})});
      if (yes!==true || revision!==request || !foreground() || !current() || installation!==grants.mode() || prerequisite()) return;
      grants.enable(peer,selected[0].platform);
    } finally {busy=false;}
  }
  return {read,refresh,revoke,change,configure,migrate,get busy(){return busy;},active:()=>grants.read()!==null && current()};
}
module.exports={firstLoginSettings};
