'use strict';
const {t}=require('../shared/i18n-main.mjs');

// This registers only the packaged app in the current user's login items.
// Never take a service type, path, arguments, or service name from IPC.
function createLoginItem({app, platform=process.platform, busy, standardProfile=true}={}) {
  let registrationFailed=false;
  const unavailable=message=>({enabled:false,available:false,message});
  function read() {
    if (platform!=='darwin' || app?.isPackaged!==true) return null;
    // mainAppService starts the app without --user-data-dir. A test profile
    // must neither register a different identity nor unregister the real one.
    if (standardProfile!==true)
      return unavailable(t('main.loginItem.separateProfile'));
    try {
      const {status,openAtLogin}=app.getLoginItemSettings({type:'mainAppService'});
      if (status==='requires-approval') {
        registrationFailed=false;
        return unavailable(t('main.loginItem.requiresApproval'));
      }
      if (status==='not-found' && openAtLogin===false)
        return {enabled:false,available:typeof app.setLoginItemSettings==='function',
          message:registrationFailed?t('main.loginItem.regPendingCheckApp')
            :t('main.loginItem.notFound')};
      if ((status==='enabled' && openAtLogin===true) || (status==='not-registered' && openAtLogin===false)) {
        const available=typeof app.setLoginItemSettings==='function';
        if (openAtLogin) registrationFailed=false;
        return {enabled:openAtLogin,available,message:!available?t('main.loginItem.cannotChange'):
          registrationFailed?t('main.loginItem.regPending'):''};
      }
    } catch {}
    return unavailable(t('main.loginItem.cannotVerify'));
  }

  function set(value) {
    const before=read();
    if (!before?.available || typeof value!=='boolean' || before.enabled===value || busy?.()!==false) return before;
    registrationFailed=value;
    try {app.setLoginItemSettings({type:'mainAppService',openAtLogin:value});}
    catch {} // Even a failed call can change the OS state. Always read it back.
    const after=read();
    if (after?.available && !after.message && after.enabled!==value)
      after.message=t('main.loginItem.changePending');
    return after;
  }
  return Object.freeze({read,set});
}

module.exports={createLoginItem};
