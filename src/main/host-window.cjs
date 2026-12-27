'use strict';
const {t}=require('../shared/i18n-main.mjs');

// A Mac host in use is also the only way back into an unattended machine.
// Closing that session stops input and video immediately and returns to the
// visible dashboard. The user can still quit, or disable incoming requests.
function installHostWindow({app,win,dialog,powerMonitor,platform=process.platform,
                            state,available,busy=()=>false,stopHosting,stopService,onStopError}) {
  const mac=platform==='darwin';
  const service=()=>platform==='win32' && state.winService?.mode==='service';
  const protect=(mac && app.isPackaged===true) || platform==='win32';
  const wc=win.webContents;
  let stopping=false,asking=false,unavailable=false;
  let pendingStop=null;
  const stop=()=>{stopping=true;};
  const suspend=()=>{unavailable=true;};
  const resume=()=>{unavailable=false;};
  const alive=()=>!stopping && !unavailable && !win.isDestroyed() && !wc.isDestroyed() && !wc.isCrashed();
  function reveal() {
    if (asking || !alive() || busy() || !available()) return;
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    if (!win.isFocused()) win.focus();
  }
  function close(event) {
    if (!app.isPackaged && !service()) return;
    if (event.defaultPrevented || !alive() || state.enabled!==true || !available()) return;
    const session=state.session;
    const fromService=service();
    if (pendingStop) return event.preventDefault();
    if (session) {
      if (fromService && session.role==='host') {
        // The service outlives this window. Keep the dashboard open until
        // its acknowledgement arrives, including when the request fails.
        event.preventDefault();
        pendingStop=session.id;
        Promise.resolve().then(()=>stopService(session)).catch(error=>{
          if (alive() && state.session?.id===session.id) onStopError?.(error);
        }).finally(()=>{pendingStop=null;});
        return;
      }
      if (session.role==='host' && session.phase==='streaming' && !session.authentication &&
          !asking && !busy() && typeof stopHosting==='function') {
        // Never block a close on a failed or asynchronous teardown.
        try { stopHosting(session); } catch { return; }
        if (alive() && state.session===null) event.preventDefault();
      }
      return;
    }
    if (asking || busy()) return event.preventDefault();
    let choice;
    asking=true;
    try {
      choice=dialog.showMessageBoxSync(win,{
        type:'question',buttons:[t('main.hostWindow.cancel'),t('main.hostWindow.minimizeKeepHosting'),
          t(fromService?'main.hostWindow.quitManager':'main.hostWindow.quitApp')],
        defaultId:0,cancelId:0,noLink:true,
        message:t(fromService?'main.hostWindow.serviceMessage':'main.hostWindow.closeMessage'),
        detail:fromService ? t('main.hostWindow.serviceDetail') : mac
          ? t(state.canHostLogin===false?'main.hostWindow.closeDetailMacDesktop':'main.hostWindow.closeDetailMac')
          : t('main.hostWindow.closeDetailWin')
      });
    } catch {
      // A failed dialog is never affirmative consent to close or minimize.
    } finally {asking=false;}
    // A native sheet can run a nested event loop. A quit, renderer failure,
    // new session or permission prompt takes precedence over a stale decision.
    if (!alive()) return;
    const idle=fromService===service() && !state.session && state.enabled===true && !busy() && available();
    if (choice===2 && idle) return;
    event.preventDefault();
    if (choice===1 && idle) win.minimize();
  }
  function dispose() {
    stop();
    app.off('before-quit',stop);
    app.off('second-instance',reveal);
    if (mac) app.off('activate',reveal);
    if (protect) {
      powerMonitor.off('shutdown',stop);
      wc.off('render-process-gone',suspend);
      win.off('unresponsive',suspend);
      wc.off('did-finish-load',resume);
      win.off('responsive',resume);
      win.off('close',close);
    }
    win.off('closed',dispose);
  }
  app.on('before-quit',stop);
  app.on('second-instance',reveal);
  if (mac) app.on('activate',reveal);
  if (protect) {
    powerMonitor.on('shutdown',stop);
    // Do not ask for a hosting decision while the page cannot answer.
    // Unlike quit/shutdown this condition can recover in the same window.
    wc.prependListener('render-process-gone',suspend);
    win.prependListener('unresponsive',suspend);
    wc.on('did-finish-load',resume);
    win.on('responsive',resume);
    win.on('close',close);
  }
  win.once('closed',dispose);
  return dispose;
}
module.exports={installHostWindow};
