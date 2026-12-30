'use strict';
const {createEnrollment}=require('./login-enrollment.cjs');
const {t}=require('../shared/i18n-main.mjs');

// Only the standard profile of the administrator-selected account is eligible.
// In particular, a test --user-data-dir cannot grant system login access.
const agentPath='/Library/PrivilegedHelperTools/local.uniremote.firstlogin/UniLoginAgent.app';
function firstLoginSettings({dir,pairing,enabled,approved,ready,installed,foreground,confirm,open,
                             checkAccess,storage=createEnrollment}) {
  let busy=false,revision=0,accessNotice='';
  const verified=()=>{
    try {return installed()===true;} catch {return false;}
  };
  function reason(active) {
    if (!active) return t('main.firstLogin.unverifiedAgent');
    if (!enabled()) return t('main.firstLogin.enableSharingFirst');
    if (!approved()) return t('main.firstLogin.enableLoginItemFirst');
    if (!ready()) return t('main.firstLogin.grantAppPermissionsFirst');
    return '';
  }
  const grants=storage({dir,pairing,eligible:()=>foreground() && !reason(verified())});
  function read() {
    const active=verified();
    const peer=grants.recordedPeer();
    const peers=grants.recordedPeers?.()??(peer?[peer]:[]);
    if (!active && !peer) return null;
    let message=reason(active);
    const eligible=!busy && !message;
    if (peer && grants.read()!==peer) message=t('main.firstLogin.recordInvalid');
    else if (peer && active && !approved())
      message=t('main.firstLogin.loginItemInactive');
    else if (!message) message=busy?t('main.firstLogin.checking'):peer
      ?t('main.firstLogin.savedPendingReboot')
      :accessNotice || t('main.firstLogin.checkBeforeGrant');
    return {installed:active,enabledPeer:peer,enabledPeers:peers,eligible,message};
  }
  function revoke(peer) {
    revision++;
    accessNotice='';
    if (!peer || !grants.recordedPeer()) grants.disable();
    else if (grants.recordedPeers?.().includes(peer) || grants.recordedPeer()===peer) grants.disable(peer);
  }
  async function change(peer) {
    if (busy || !foreground()) return;
    if (peer===null) return revoke();
    if (typeof peer!=='string' || !/^[a-f0-9]{64}$/.test(peer)) return;
    const status=read();
    if (!status?.eligible || status.enabledPeers.includes(peer)) return;
    const selected=pairing.trusted().filter(d=>d.id===peer && ['darwin','win32'].includes(d.platform));
    if (selected.length!==1) return;
    const request=++revision;
    busy=true;
    try {
      const yes=await confirm({type:'warning',buttons:[t('main.firstLogin.cancel'),t('main.firstLogin.allowMac')],defaultId:0,cancelId:0,
        message:t('main.firstLogin.confirmMessage'),
        detail:t('main.firstLogin.confirmDetail',{name:selected[0].name,idPrefix:peer.slice(0,12)})});
      const current=()=>revision===request && foreground() && !reason(verified());
      if (yes!==true || !current()) return;
      let result=null;
      try {result=await checkAccess();} catch {}
      if (!current()) return;
      if (result?.screen!==true || result.input!==true) {
        const missing=[];
        if (result?.screen===false) missing.push(t('main.firstLogin.permScreen'));
        if (result?.input===false) missing.push(t('main.firstLogin.permInput'));
        accessNotice=missing.length
          ? t('main.firstLogin.agentMissingPerms',{missing:missing.join(t('main.firstLogin.permSep'))})
          : t('main.firstLogin.agentUnverifiedPerms');
        return;
      }
      accessNotice='';
      grants.enable(peer,selected[0].platform);
    } finally {busy=false;}
  }
  async function permissions() {
    if (busy || !foreground() || !verified()) return;
    busy=true;
    try {
      accessNotice='';
      const error=await open(agentPath);
      if (error) throw Error(t('main.firstLogin.cannotOpenAgent'));
    } finally {busy=false;}
  }
  return {read,revoke,change,permissions,get busy(){return busy;},active:()=>grants.read()!==null};
}
module.exports={firstLoginSettings};
