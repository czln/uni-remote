'use strict';

// A renderer that stops responding must lose remote control immediately.
// Keep the last native window alive. Never quit the app or take focus to
// recover the page, and never resume a previous remote session.
const reasons=new Set(['clean-exit','abnormal-exit','killed','crashed','oom',
  'launch-failed','integrity-failure','memory-eviction']);
function installUIRecovery({app,win,powerMonitor,stop,reload,trace=()=>{},restored=()=>{}}) {
  const wc=win.webContents;
  let state='ready',retry,attempted=false,reset;
  const alive=()=>state!=='closed' && !win.isDestroyed() && !wc.isDestroyed();
  function stopOnce() {
    if (state!=='ready') return;
    state='blocked';
    stop();
  }
  function unresponsive() {
    if (!alive() || state!=='ready') return;
    trace('ui-unresponsive');
    stopOnce();
    if (!alive() || state!=='blocked') return;
    retry=setTimeout(recover,5000);
  }
  function gone(_event,details) {
    if (!alive()) return;
    const reason=details?.reason;
    trace('ui-gone-'+(reasons.has(reason)?reason:'unknown'));
    stopOnce();
    if (!alive()) return;
    clearTimeout(reset);
    clearTimeout(retry);
    state='gone';
    if (attempted) {trace('ui-retry-limit');return;}
    retry=setTimeout(recover,250);
  }
  function recover() {
    if (!alive() || !['blocked','gone'].includes(state) || attempted) return;
    attempted=true;
    state='loading';
    trace('ui-reloading');
    function failed() {
      if (alive() && state==='loading') {state='gone';trace('ui-reload-failed');}
    }
    try {Promise.resolve(reload()).catch(failed);} catch {failed();}
  }
  function resolved() {
    clearTimeout(retry);
    state='ready';
    trace('ui-restored');
    if (attempted) {
      clearTimeout(reset);
      reset=setTimeout(()=>{attempted=false;},30000);
      reset.unref?.();
    }
    restored();
  }
  function responsive() {
    if (alive() && state==='blocked') resolved();
  }
  function loaded() {
    if (alive() && state==='loading' && !wc.isCrashed?.()) resolved();
  }
  function dispose() {
    if (state==='closed') return;
    state='closed';
    clearTimeout(retry);
    clearTimeout(reset);
    app.off('before-quit',dispose);
    powerMonitor.off('shutdown',dispose);
    win.off('closed',dispose);
    win.off('unresponsive',unresponsive);
    win.off('responsive',responsive);
    wc.off('render-process-gone',gone);
    wc.off('did-finish-load',loaded);
  }
  app.on('before-quit',dispose);
  powerMonitor.on('shutdown',dispose);
  win.on('closed',dispose);
  win.on('unresponsive',unresponsive);
  win.on('responsive',responsive);
  wc.on('render-process-gone',gone);
  wc.on('did-finish-load',loaded);
  return {ready:()=>state==='ready' && alive(),dispose};
}
module.exports={installUIRecovery};
