'use strict';

const TOP_TRIGGER_EDGE_PX=4;
const NOTCH_STRIP_MIN_PX=20;
const NOTCH_KEEPALIVE_PX=115;
const FULL_KEEPALIVE_PX=137;
const DEFAULT_POLL_MS=80;

function validRect(r) {
  return Boolean(r) &&
    Number.isFinite(r.x) && Number.isFinite(r.y) &&
    Number.isFinite(r.width) && Number.isFinite(r.height) &&
    r.width>0 && r.height>0;
}

// Pure cursor classifier for macOS native fullscreen top-edge detection.
// On notch MacBooks, the fullscreen window starts below the notch/menu-bar
// strip (winBounds.y > displayBounds.y), so hovering the menu bar or the
// top 4 pt triggers reveal without falsely firing on remote desktop tabs
// inside the webview (e.g. clientY = 15..35). Once revealed (active === true),
// a deeper keepalive zone covers both macOS's sliding native titlebar and
// Uni Remote's .bar so moving down onto .bar buttons never collapses it.
function classifyFullscreenTopCursor({cursor,winBounds,displayBounds,active=false}={}) {
  if (!cursor || !Number.isFinite(cursor.x) || !Number.isFinite(cursor.y)) return false;
  if (!validRect(winBounds) || !validRect(displayBounds)) return false;
  if (cursor.x<displayBounds.x || cursor.x>=displayBounds.x+displayBounds.width) return false;
  if (cursor.y<displayBounds.y || cursor.y>=displayBounds.y+displayBounds.height) return false;
  const topGap=Math.max(0,winBounds.y-displayBounds.y);
  const triggerBottomY=displayBounds.y+Math.max(TOP_TRIGGER_EDGE_PX,topGap+TOP_TRIGGER_EDGE_PX);
  if (cursor.y<=triggerBottomY) return true;
  if (!active) return false;
  const hasNotchStrip=topGap>=NOTCH_STRIP_MIN_PX ||
    (displayBounds.height-winBounds.height)>=NOTCH_STRIP_MIN_PX;
  const keepBottomY=winBounds.y+(hasNotchStrip ? NOTCH_KEEPALIVE_PX : FULL_KEEPALIVE_PX);
  return cursor.y<=keepBottomY;
}

function createMacFullscreenTopMonitor({
  platform=process.platform,
  win,
  screen,
  state,
  onChange,
  pollIntervalMs=DEFAULT_POLL_MS
}={}) {
  let timer=null;
  let active=false;
  let stopped=false;

  const intervalMs=Number.isFinite(pollIntervalMs) && pollIntervalMs>=16
    ? pollIntervalMs : DEFAULT_POLL_MS;

  const isEligible=()=>!stopped &&
    platform==='darwin' &&
    Boolean(win) && !win.isDestroyed?.() &&
    state?.fullscreen===true &&
    state?.session?.role==='viewer' &&
    state?.session?.phase==='streaming' &&
    !state?.session?.authentication;

  function setActive(next) {
    const target=Boolean(next);
    if (active===target) return;
    active=target;
    if (!stopped && !win?.isDestroyed?.()) {
      try { onChange?.(active); } catch {}
    }
  }

  function stop(notify=true) {
    if (timer!==null) {
      clearInterval(timer);
      timer=null;
    }
    if (active) {
      if (notify) setActive(false);
      else active=false;
    }
  }

  function poll() {
    if (!isEligible()) {
      stop(true);
      return false;
    }
    try {
      if (win.isMinimized?.()===true || win.isVisible?.()===false || win.isFocused?.()===false) {
        setActive(false);
        return false;
      }
      const winBounds=win.getBounds?.();
      const display=winBounds && screen?.getDisplayMatching?.(winBounds);
      const displayBounds=display?.bounds;
      const cursor=screen?.getCursorScreenPoint?.();
      const next=classifyFullscreenTopCursor({cursor,winBounds,displayBounds,active});
      setActive(next);
      return next;
    } catch {
      return active;
    }
  }

  function sync() {
    if (!isEligible()) {
      stop(true);
      return false;
    }
    if (timer===null) {
      timer=setInterval(poll,intervalMs);
      timer.unref?.();
    }
    return true;
  }

  function destroy() {
    stopped=true;
    stop(false);
  }

  return {
    sync,
    poll,
    stop:()=>stop(true),
    destroy,
    isRunning:()=>timer!==null,
    isActive:()=>active
  };
}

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
module.exports={installFullscreen,fullscreenMenu,classifyFullscreenTopCursor,createMacFullscreenTopMonitor};
