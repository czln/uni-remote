'use strict';

// Green window button, the native menu and our own buttons all operate
// on the same BrowserWindow. On macOS a transition is asynchronous.
function installFullscreen({win,state,changed}) {
  const set=value=>{
    if (win.isDestroyed() || state.fullscreen===value) return;
    state.fullscreen=value;
    changed();
  };
  const entered=()=>set(true);
  const left=()=>set(false);
  const sync=()=>{if (!win.isDestroyed()) set(win.isFullScreen());};
  state.fullscreen=win.isFullScreen();
  win.on('enter-full-screen',entered);
  win.on('leave-full-screen',left);
  win.on('focus',sync);
  win.once('closed',()=>{
    win.off('enter-full-screen',entered);
    win.off('leave-full-screen',left);
    win.off('focus',sync);
  });
  return (requested,sourceId)=>{
    if (typeof requested!=='boolean' || win.isDestroyed()) return;
    const session=state.session;
    if (session ? (session.role!=='viewer' || session.phase!=='streaming' || sourceId!==session.id)
        : sourceId!==undefined) return;
    // Explicit targets make repeated clicks on an exit button harmless.
    if (win.isFullScreen()!==requested) win.setFullScreen(requested);
    else sync();
  };
}

function fullscreenMenu() {
  return {label:'显示',submenu:[{role:'togglefullscreen',accelerator:'Control+Command+F'}]};
}
module.exports={installFullscreen,fullscreenMenu};
