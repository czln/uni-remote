'use strict';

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
      return unavailable('当前使用独立的配对资料。登录后启动会使用默认身份，请用默认身份打开应用后设置。');
    try {
      const {status,openAtLogin}=app.getLoginItemSettings({type:'mainAppService'});
      if (status==='requires-approval') {
        registrationFailed=false;
        return unavailable('请在「系统设置 → 通用 → 登录项与扩展」中批准或移除 Uni Remote。');
      }
      if (status==='not-found' && openAtLogin===false)
        return {enabled:false,available:typeof app.setLoginItemSettings==='function',
          message:registrationFailed?'注册尚未生效。请打开「系统设置 → 通用 → 登录项与扩展」核对当前应用。'
            :'macOS 找不到此登录项。可点开关注册，或在系统设置的「登录项与扩展」中添加当前应用。'};
      if ((status==='enabled' && openAtLogin===true) || (status==='not-registered' && openAtLogin===false)) {
        const available=typeof app.setLoginItemSettings==='function';
        if (openAtLogin) registrationFailed=false;
        return {enabled:openAtLogin,available,message:!available?'当前版本无法更改登录项。':
          registrationFailed?'注册尚未生效。请检查「系统设置 → 通用 → 登录项与扩展」。':''};
      }
    } catch {}
    return unavailable('无法确认登录项状态。请检查系统设置后返回。');
  }

  function set(value) {
    const before=read();
    if (!before?.available || typeof value!=='boolean' || before.enabled===value || busy?.()!==false) return before;
    registrationFailed=value;
    try {app.setLoginItemSettings({type:'mainAppService',openAtLogin:value});}
    catch {} // Even a failed call can change the OS state. Always read it back.
    const after=read();
    if (after?.available && !after.message && after.enabled!==value)
      after.message='更改尚未生效。请检查「系统设置 → 通用 → 登录项与扩展」。';
    return after;
  }
  return Object.freeze({read,set});
}

module.exports={createLoginItem};
