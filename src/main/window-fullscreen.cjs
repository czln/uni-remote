'use strict';

const os=require('node:os');
const {t}=require('../shared/i18n.mjs');

const TOP_TRIGGER_EDGE_PX=4;
const NOTCH_STRIP_MIN_PX=20;
const BAR_HEIGHT_PX=51;
const KEEPALIVE_MARGIN_PX=24;
const MIN_MENU_BAR_PX=20;
const MAX_MENU_BAR_PX=48;
const MIN_TITLEBAR_PX=20;
const MAX_TITLEBAR_PX=48;
const DEFAULT_POLL_MS=80;

function validRect(r) {
  return Boolean(r) &&
    Number.isFinite(r.x) && Number.isFinite(r.y) &&
    Number.isFinite(r.width) && Number.isFinite(r.height) &&
    r.width>0 && r.height>0;
}

function parseDarwinMajor(osRelease) {
  const major=Number.parseInt(String(osRelease??''),10);
  return Number.isFinite(major) && major>0 ? major : null;
}

// macOS native fullscreen titlebar height (NSToolbarFullScreenWindow):
//   - macOS 26 Tahoe / 27+ (Darwin >= 25): 32 pt (Liquid Glass NSWindow titlebar)
//   - macOS 11 Big Sur .. 15 Sequoia (Darwin 20..24): 28 pt
//   - macOS <= 10.15 Catalina (Darwin < 20): 22 pt
// When an explicit measured NSWindow titlebar height is available (e.g. from
// non-hiddenInset win.getBounds() vs getContentBounds()), prefer it directly.
function macTitlebarHeight({platform=process.platform,osRelease=os.release(),titlebarHeight}={}) {
  if (platform!=='darwin') return 0;
  if (typeof titlebarHeight==='number' && Number.isFinite(titlebarHeight) &&
      titlebarHeight>=MIN_TITLEBAR_PX && titlebarHeight<=MAX_TITLEBAR_PX) {
    return Math.round(titlebarHeight);
  }
  const major=parseDarwinMajor(osRelease);
  if (major!==null) {
    if (major>=25) return 32;
    if (major>=20) return 28;
    return 22;
  }
  return 32;
}

function measureWindowTitlebarDelta(win) {
  try {
    if (!win || win.isDestroyed?.() || win.isFullScreen?.()===true) return null;
    const bounds=win.getBounds?.();
    const content=win.getContentBounds?.();
    if (!validRect(bounds) || !validRect(content)) return null;
    const delta=Math.round(bounds.height-content.height);
    return delta>=MIN_TITLEBAR_PX && delta<=MAX_TITLEBAR_PX ? delta : null;
  } catch {
    return null;
  }
}

// Compute the exact vertical inset (in points) inside the fullscreen window
// content area occupied by macOS's sliding native fullscreen chrome:
//   - Notched MacBooks or permanent-menubar displays (winBounds sits below the
//     menu bar strip): only the native titlebar slides inside winBounds.
//   - Non-notched / external displays (winBounds covers the full display):
//     both the menu bar (derived from display.workArea.y - display.bounds.y
//     when visible, including Accessibility Large menu bar) and titlebar slide
//     inside winBounds.
function computeMacFullscreenTopInset({
  winBounds,
  displayBounds,
  displayWorkArea,
  platform=process.platform,
  osRelease=os.release(),
  titlebarHeight
}={}) {
  if (platform!=='darwin') return 0;
  if (!validRect(winBounds) || !validRect(displayBounds)) return null;
  const tbH=macTitlebarHeight({platform,osRelease,titlebarHeight});
  const topGap=Math.max(0,winBounds.y-displayBounds.y);
  const heightDiff=Math.max(0,displayBounds.height-winBounds.height);
  const hasOutsideMenuBar=topGap>=NOTCH_STRIP_MIN_PX || heightDiff>=NOTCH_STRIP_MIN_PX;
  if (hasOutsideMenuBar) return tbH;
  let menuBarH=null;
  if (validRect(displayWorkArea)) {
    const workTop=Math.round(displayWorkArea.y-displayBounds.y);
    if (workTop>=MIN_MENU_BAR_PX && workTop<=MAX_MENU_BAR_PX) menuBarH=workTop;
  }
  if (menuBarH===null) {
    const major=parseDarwinMajor(osRelease);
    menuBarH=(major!==null && major<23) ? 24 : 25;
  }
  return menuBarH+tbH;
}

function measureMacFullscreenTopInset({
  platform=process.platform,
  win,
  screen,
  osRelease=os.release(),
  titlebarHeight
}={}) {
  if (platform!=='darwin') return 0;
  if (!win || win.isDestroyed?.()) return null;
  try {
    const winBounds=win.getBounds?.();
    const display=winBounds && screen?.getDisplayMatching?.(winBounds);
    if (!validRect(winBounds) || !validRect(display?.bounds)) return null;
    const measuredTb=titlebarHeight ?? measureWindowTitlebarDelta(win);
    return computeMacFullscreenTopInset({
      winBounds,
      displayBounds:display.bounds,
      displayWorkArea:display.workArea,
      platform,
      osRelease,
      titlebarHeight:measuredTb
    });
  } catch {
    return null;
  }
}

// Pure cursor classifier for macOS native fullscreen top-edge detection.
// On notch MacBooks, the fullscreen window starts below the notch/menu-bar
// strip (winBounds.y > displayBounds.y), so hovering the menu bar or the
// top 4 pt triggers reveal without falsely firing on remote desktop tabs
// inside the webview (e.g. clientY = 15..35). Once revealed (active === true),
// a deeper keepalive zone covers both macOS's sliding native chrome and
// Uni Remote's .bar so moving down onto .bar buttons never collapses it.
function classifyFullscreenTopCursor({
  cursor,
  winBounds,
  displayBounds,
  displayWorkArea,
  active=false,
  osRelease=os.release(),
  titlebarHeight
}={}) {
  if (!cursor || !Number.isFinite(cursor.x) || !Number.isFinite(cursor.y)) return false;
  if (!validRect(winBounds) || !validRect(displayBounds)) return false;
  if (cursor.x<displayBounds.x || cursor.x>=displayBounds.x+displayBounds.width) return false;
  if (cursor.y<displayBounds.y || cursor.y>=displayBounds.y+displayBounds.height) return false;
  const topGap=Math.max(0,winBounds.y-displayBounds.y);
  const triggerBottomY=displayBounds.y+Math.max(TOP_TRIGGER_EDGE_PX,topGap+TOP_TRIGGER_EDGE_PX);
  if (cursor.y<=triggerBottomY) return true;
  if (!active) return false;
  const topInset=computeMacFullscreenTopInset({
    winBounds,
    displayBounds,
    displayWorkArea,
    platform:'darwin',
    osRelease,
    titlebarHeight
  });
  const keepBottomY=winBounds.y+(Number.isFinite(topInset) ? topInset : 32)+BAR_HEIGHT_PX+KEEPALIVE_MARGIN_PX;
  return cursor.y<=keepBottomY;
}

function createMacFullscreenTopMonitor({
  platform=process.platform,
  win,
  screen,
  state,
  onChange,
  onInsetChange,
  pollIntervalMs=DEFAULT_POLL_MS,
  osRelease=os.release(),
  titlebarHeight
}={}) {
  let timer=null;
  let active=false;
  let stopped=false;
  let lastTopInset=null;
  let cachedWindowTitlebar=titlebarHeight ?? measureWindowTitlebarDelta(win);

  const intervalMs=Number.isFinite(pollIntervalMs) && pollIntervalMs>=16
    ? pollIntervalMs : DEFAULT_POLL_MS;

  const isEligible=()=>!stopped &&
    platform==='darwin' &&
    Boolean(win) && !win.isDestroyed?.() &&
    state?.fullscreen===true &&
    state?.session?.role==='viewer' &&
    state?.session?.phase==='streaming' &&
    !state?.session?.authentication;

  function setActive(next,topInset=lastTopInset) {
    const target=Boolean(next);
    if (active===target) return;
    active=target;
    if (!stopped && !win?.isDestroyed?.()) {
      try { onChange?.(active,topInset); } catch {}
    }
  }

  function stop(notify=true) {
    if (timer!==null) {
      clearInterval(timer);
      timer=null;
    }
    if (active) {
      if (notify) setActive(false,lastTopInset);
      else active=false;
    }
    lastTopInset=null;
  }

  function poll() {
    if (!isEligible()) {
      stop(true);
      return false;
    }
    try {
      if (win.isMinimized?.()===true || win.isVisible?.()===false || win.isFocused?.()===false) {
        setActive(false,lastTopInset);
        return false;
      }
      const winBounds=win.getBounds?.();
      const display=winBounds && screen?.getDisplayMatching?.(winBounds);
      const displayBounds=display?.bounds;
      const displayWorkArea=display?.workArea;
      const topInset=computeMacFullscreenTopInset({
        winBounds,
        displayBounds,
        displayWorkArea,
        platform,
        osRelease,
        titlebarHeight:cachedWindowTitlebar
      });
      const insetChanged=topInset!==null && topInset!==lastTopInset;
      if (topInset!==null) lastTopInset=topInset;
      const cursor=screen?.getCursorScreenPoint?.();
      const next=classifyFullscreenTopCursor({
        cursor,
        winBounds,
        displayBounds,
        displayWorkArea,
        active,
        osRelease,
        titlebarHeight:cachedWindowTitlebar
      });
      if (next!==active) {
        setActive(next,lastTopInset);
      } else if (insetChanged && !stopped && !win?.isDestroyed?.()) {
        try { onInsetChange?.(lastTopInset); } catch {}
      }
      return next;
    } catch {
      return active;
    }
  }

  function sync() {
    if (cachedWindowTitlebar===null && platform==='darwin') {
      cachedWindowTitlebar=measureWindowTitlebarDelta(win);
    }
    if (!isEligible()) {
      stop(true);
      return false;
    }
    const measured=measureMacFullscreenTopInset({
      platform,
      win,
      screen,
      osRelease,
      titlebarHeight:cachedWindowTitlebar
    });
    if (measured!==null) lastTopInset=measured;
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
    isActive:()=>active,
    getTopInset:()=>lastTopInset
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
  return {label:t('menu.view'),submenu:[{role:'togglefullscreen',accelerator:'Control+Command+F'}]};
}
module.exports={
  installFullscreen,
  fullscreenMenu,
  macTitlebarHeight,
  computeMacFullscreenTopInset,
  measureMacFullscreenTopInset,
  classifyFullscreenTopCursor,
  createMacFullscreenTopMonitor
};
