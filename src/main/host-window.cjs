'use strict';

// A Mac host in use is also the only way back into an unattended machine.
// Closing that session stops input and video immediately and returns to the
// visible dashboard. The user can still quit, or disable incoming requests.
function installHostWindow({app,win,dialog,powerMonitor,platform=process.platform,
                            state,available,busy=()=>false,stopHosting}) {
  const mac=platform==='darwin';
  const protect=mac && app.isPackaged===true;
  const wc=win.webContents;
  let stopping=false,asking=false;
  const stop=()=>{stopping=true;};
  const alive=()=>!stopping && !win.isDestroyed() && !wc.isDestroyed() && !wc.isCrashed();
  function reveal() {
    if (asking || !alive() || busy() || !available()) return;
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    if (!win.isFocused()) win.focus();
  }
  function close(event) {
    if (event.defaultPrevented || !alive() || state.enabled!==true || !available()) return;
    const session=state.session;
    if (session) {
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
        type:'question',buttons:['取消','最小化并继续允许被控','退出应用'],
        defaultId:0,cancelId:0,noLink:true,
        message:'关闭窗口后，还要允许其他设备连接吗？',
        detail:'最小化后，Uni Remote 仍在程序坞中运行，锁屏时也可接收已配对设备的请求。退出后，此桌面将无法接入，直到重新打开应用。'
      });
    } catch {
      // A failed dialog is never affirmative consent to close or minimize.
    } finally {asking=false;}
    // A native sheet can run a nested event loop. A quit, renderer failure,
    // new session or permission prompt takes precedence over a stale decision.
    if (!alive()) return;
    const idle=!state.session && state.enabled===true && !busy() && available();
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
      wc.off('render-process-gone',stop);
      win.off('unresponsive',stop);
      win.off('close',close);
    }
    win.off('closed',dispose);
  }
  app.on('before-quit',stop);
  app.on('second-instance',reveal);
  if (mac) app.on('activate',reveal);
  if (protect) {
    powerMonitor.on('shutdown',stop);
    // The application's existing failure handlers immediately call close().
    wc.prependListener('render-process-gone',stop);
    win.prependListener('unresponsive',stop);
    win.on('close',close);
  }
  win.once('closed',dispose);
  return dispose;
}
module.exports={installHostWindow};
