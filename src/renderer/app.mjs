import {canViewLogin,createUI} from './ui.mjs';
import {attachInput} from './pointer.mjs';
import {createPerformancePanel} from './performance.mjs';
import {createHudCanvasRenderer} from './hud-canvas.mjs';
import {createHistory} from './history.mjs';
import {createExportSender} from './export-chunks.mjs';
import {t} from '../shared/i18n.mjs';
import '../shared/i18n-ui.mjs';

export function computeFullscreenTopInset(win, platform, measuredInset) {
  if (platform !== 'darwin') return 0;
  if (typeof measuredInset === 'number' && Number.isFinite(measuredInset) && measuredInset >= 0) {
    return Math.round(measuredInset);
  }
  // Fallback when main-process display/window metrics are not yet available:
  // on notch MacBooks, screen.height - innerHeight reflects the notch strip
  // that already hosts the menu bar, so only native fullscreen titlebar
  // clearance (~32 pt on macOS 26/27) is needed. On non-notch displays both
  // the menu bar (~25 pt) and titlebar (~32 pt) slide inside the window.
  const screenH = win?.screen?.height;
  const innerH = win?.innerHeight;
  if (Number.isFinite(screenH) && Number.isFinite(innerH) &&
      screenH > 0 && innerH > 0 && screenH - innerH >= 20) {
    return 32;
  }
  return 57;
}

export function createFullscreenBar({
  stage,
  bar,
  win = window,
  doc = document,
  onChange,
  revealEdgePx = 3,
  immediateEdgePx = 2,
  revealDelayMs = 120,
  hideZonePx = 72,
  hideDelayMs = 500
} = {}) {
  let active = false;
  let revealed = false;
  let revealTimer = null;
  let hideTimer = null;
  let pointerY = Infinity;
  let pointerLeftTop = false;
  let externalTopHover = false;
  let dragging = false;
  let lastMoveY = Infinity;
  let lastMoveAt = -Infinity;
  let movingUp = false;
  let ac = null;
  let currentPlatform;
  let topInset = 0;
  let measuredTopInset;
  let measuredNotchStrip;

  const topLeaveEdgePx = Math.max(revealEdgePx, 24);
  const currentNotchStrip = () => {
    const screenH = win?.screen?.height;
    const innerH = win?.innerHeight;
    if (!Number.isFinite(screenH) || !Number.isFinite(innerH) || screenH <= 0 || innerH <= 0) {
      return null;
    }
    return screenH - innerH >= 20;
  };
  const setMeasuredInset = val => {
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      measuredTopInset = Math.round(val);
      measuredNotchStrip = currentNotchStrip();
    } else if (val === null) {
      measuredTopInset = undefined;
      measuredNotchStrip = undefined;
    }
  };
  const isAuth = () => Boolean(stage?.classList?.contains?.('authentication') ||
    stage?.classList?.has?.('authentication'));
  const stageTop = stage?.querySelector?.('.stage-top');
  // While a Windows notice is being read or dismissed, auto-hiding the
  // toolbar would move the button and the native cutout under the pointer.
  const topControls = () => currentPlatform === 'win32' && stageTop ? stageTop : bar;
  const inBar = node => Boolean(node && (node === bar || topControls()?.contains?.(node)));
  const hasBarFocus = () => inBar(doc?.activeElement);
  const canAutoHide = () => !externalTopHover && !hasBarFocus();
  const effectiveHideZone = () => {
    const rect = topControls()?.getBoundingClientRect?.();
    const bottom = rect && Number.isFinite(rect.bottom) && rect.bottom > 0
      ? rect.bottom
      : (rect && Number.isFinite(rect.top) && Number.isFinite(rect.height) && rect.height > 0
        ? rect.top + rect.height
        : 0);
    return Math.max(hideZonePx, bottom + 24, topInset + hideZonePx);
  };
  function syncTopInset() {
    const next = active ? computeFullscreenTopInset(win, currentPlatform, measuredTopInset) : 0;
    if (next === topInset) return false;
    topInset = next;
    if (next > 0) stage?.style?.setProperty?.('--fullscreen-bar-inset', `${next}px`);
    else stage?.style?.removeProperty?.('--fullscreen-bar-inset');
    return true;
  }

  function clearReveal() {
    if (revealTimer !== null) {
      clearTimeout(revealTimer);
      revealTimer = null;
    }
  }
  function clearHide() {
    if (hideTimer !== null) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  }
  function clearTimers() {
    clearReveal();
    clearHide();
  }
  function setRevealed(next) {
    const target = active && !isAuth() && Boolean(next);
    if (revealed === target) return false;
    revealed = target;
    stage?.classList?.toggle('bar-revealed', revealed);
    onChange?.();
    return true;
  }
  function scheduleHide() {
    if (!active || !revealed || hideTimer !== null || !canAutoHide()) return;
    hideTimer = setTimeout(() => {
      hideTimer = null;
      if (active && canAutoHide() && pointerY > effectiveHideZone()) setRevealed(false);
    }, hideDelayMs);
  }
  function onPointerDown(e) {
    if (!active || isAuth()) return;
    dragging = (e?.buttons || 0) !== 0;
  }
  function onPointerUp(e) {
    const wasDragging = dragging;
    dragging = (e?.buttons || 0) !== 0;
    if (wasDragging && !dragging && externalTopHover && active && !isAuth() && !revealed) {
      clearTimers();
      setRevealed(true);
    }
  }
  function onPointerCancel() {
    dragging = false;
  }
  function onPointerMove(e) {
    if (!active || isAuth()) return;
    const y = e?.clientY;
    if (!Number.isFinite(y)) return;
    const prevY = lastMoveY;
    lastMoveY = y;
    lastMoveAt = Date.now();
    movingUp = Number.isFinite(prevY) && y < prevY;
    pointerY = y;
    pointerLeftTop = false;
    const buttons = e?.buttons || 0;
    dragging = buttons !== 0;
    const zone = effectiveHideZone();
    if (buttons !== 0) {
      clearReveal();
      if (revealed && y > zone && !inBar(e?.target) && canAutoHide()) scheduleHide();
      return;
    }
    if (!revealed) {
      if (y >= 0 && y <= immediateEdgePx) {
        clearReveal();
        setRevealed(true);
      } else if (y > immediateEdgePx && y <= revealEdgePx) {
        if (revealTimer === null) {
          revealTimer = setTimeout(() => {
            revealTimer = null;
            if (active && !isAuth() && pointerY >= 0 && pointerY <= revealEdgePx) setRevealed(true);
          }, revealDelayMs);
        }
      } else {
        clearReveal();
      }
      return;
    }
    if (y <= zone || inBar(e?.target) || !canAutoHide()) {
      clearHide();
    } else {
      scheduleHide();
    }
  }
  function onTopLeave(e) {
    if (!active || isAuth() || (e?.buttons || 0) !== 0 || dragging) return;
    const y = e?.clientY;
    if (!Number.isFinite(y)) return;
    const sideExit = Number.isFinite(e?.clientX) && Number.isFinite(win?.innerWidth) &&
      win.innerWidth > 0 && (e.clientX <= 0 || e.clientX >= win.innerWidth);
    const recentUpward = !sideExit && movingUp && Date.now() - lastMoveAt <= 250;
    if (y > revealEdgePx && !(y <= topLeaveEdgePx && recentUpward)) return;
    pointerY = 0;
    pointerLeftTop = true;
    clearTimers();
    setRevealed(true);
  }
  function setExternalTopHover(enabled, nextMeasuredInset) {
    const next = Boolean(enabled);
    const prev = externalTopHover;
    if (nextMeasuredInset !== undefined) setMeasuredInset(nextMeasuredInset);
    const insetChanged = active ? syncTopInset() : false;
    externalTopHover = next;
    if (!active || isAuth()) {
      externalTopHover = false;
      return false;
    }
    if (next) {
      clearTimers();
      if (dragging) {
        if (insetChanged && revealed) onChange?.();
        return false;
      }
      const changed = setRevealed(true);
      if (!changed && insetChanged && revealed) onChange?.();
      return changed;
    }
    if (insetChanged && revealed) onChange?.();
    if (prev && revealed) {
      if (pointerLeftTop) {
        pointerLeftTop = false;
        pointerY = Infinity;
      }
      if (pointerY > effectiveHideZone()) scheduleHide();
    }
    return false;
  }
  function onResize() {
    if (!active) return;
    if (measuredTopInset !== undefined && measuredNotchStrip !== null) {
      const nextNotch = currentNotchStrip();
      if (nextNotch !== null && nextNotch !== measuredNotchStrip) {
        measuredTopInset = undefined;
        measuredNotchStrip = undefined;
      }
    }
    if (syncTopInset() && revealed) onChange?.();
  }
  function onBarFocusIn() {
    if (!active || isAuth()) return;
    clearTimers();
    setRevealed(true);
  }
  function onBarFocusOut(e) {
    if (!active || !revealed) return;
    if (inBar(e?.relatedTarget)) return;
    if (canAutoHide() && pointerY > effectiveHideZone()) scheduleHide();
  }
  function onWindowBlur() {
    dragging = false;
    clearReveal();
    if (active && revealed && canAutoHide() && pointerY > effectiveHideZone()) scheduleHide();
  }
  function detach() {
    clearTimers();
    ac?.abort();
    ac = null;
    pointerY = Infinity;
    pointerLeftTop = false;
    externalTopHover = false;
    dragging = false;
    lastMoveY = Infinity;
    lastMoveAt = -Infinity;
    movingUp = false;
  }
  function attach() {
    ac = new AbortController();
    const {signal} = ac;
    win?.addEventListener('pointerdown', onPointerDown, {passive: true, signal});
    win?.addEventListener('pointerup', onPointerUp, {passive: true, signal});
    win?.addEventListener('pointercancel', onPointerCancel, {passive: true, signal});
    win?.addEventListener('pointermove', onPointerMove, {passive: true, signal});
    win?.addEventListener('resize', onResize, {passive: true, signal});
    win?.addEventListener('blur', onWindowBlur, {signal});
    doc?.documentElement?.addEventListener?.('mouseleave', onTopLeave, {passive: true, signal});
    bar?.addEventListener('focusin', onBarFocusIn, {signal});
    bar?.addEventListener('focusout', onBarFocusOut, {signal});
  }
  function setActive(enabled, platform = currentPlatform, nextMeasuredInset) {
    currentPlatform = platform;
    if (nextMeasuredInset !== undefined) setMeasuredInset(nextMeasuredInset);
    const want = Boolean(enabled) && !isAuth();
    if (want === active) {
      if (!want) {
        measuredTopInset = undefined;
        measuredNotchStrip = undefined;
      }
      const insetChanged = syncTopInset();
      if (!want) {
        externalTopHover = false;
        dragging = false;
        pointerLeftTop = false;
        stage?.classList?.remove('fullscreen-immersive');
        stage?.classList?.remove('bar-revealed');
      } else if (insetChanged && revealed) {
        onChange?.();
      }
      return false;
    }
    active = want;
    revealed = false;
    if (!active) {
      measuredTopInset = undefined;
      measuredNotchStrip = undefined;
    }
    syncTopInset();
    if (active) {
      attach();
      stage?.classList?.add('fullscreen-immersive');
      stage?.classList?.remove('bar-revealed');
    } else {
      detach();
      stage?.classList?.remove('fullscreen-immersive');
      stage?.classList?.remove('bar-revealed');
    }
    onChange?.();
    return true;
  }
  return {
    setActive,
    setExternalTopHover,
    isActive: () => active,
    isRevealed: () => revealed,
    topInset: () => topInset,
    destroy: () => setActive(false)
  };
}

export function bootApp() {
  const {command,listen,winServiceAction}=window.uni;
  let session,media,history,loginRequest,exportChunks,platform,hudOverlaySupported,panel;
  let loginAllowed=false;
  // A preview approval belongs to one login stream. A desktop handoff
  // always changes the local session id, even on the same control socket.
  const loginMatches=()=>loginAllowed && !!loginRequest && loginRequest.id===session?.id &&
    loginRequest.peer===session.peer?.id &&
    (platform!=='win32' || (loginRequest.started===session.loginStartedMs &&
      loginRequest.deadline===session.loginDeadlineMs &&
      (Number.isSafeInteger(loginRequest.started) && loginRequest.deadline===undefined ||
       Number.isSafeInteger(loginRequest.deadline) && Date.now()<loginRequest.deadline)));
  let latestStatsRow,statsDirty=false;
  const ui=createUI({
    connect:(host,port,quality)=>command('connect',{host,port,quality}),
    flash:name=>{if (!session) command('flash',name);},
    forget:id=>command('forget',id),
    setEnabled:enabled=>command('allow',enabled),
    setLoginItem:enabled=>command('loginItem',enabled),
    firstLoginMode:action=>{if (!session) command('firstLoginMode',action);},
    firstLogin:id=>{if (!session) command('firstLogin',id);},
    revokeFirstLogin:id=>{if (!session) command('revokeFirstLogin',id);},
    approve:remember=>command('approve',remember,session?.id),
    wakeDisplay:id=>{if (session?.id===id && session.phase==='wake') command('wakeDisplay',null,id);},
    openLogin:(id,code=null)=>{
      if (!loginAllowed || session?.id!==id || session.phase!=='login' || loginRequest) return;
      if (document.hidden || !document.hasFocus() || !navigator.userActivation?.isActive) return ui.retryLogin(id);
      loginRequest={id, peer:session.peer.id, started:session.loginStartedMs, deadline:session.loginDeadlineMs, confirming:false};
      if (command('openLogin',code,id)===false) {
        loginRequest=undefined;
        ui.retryLogin(id);
      }
    },
    confirmLoginSurface:id=>{
      if (!watching() || session.authentication!==true || session.loginControl===true ||
          !media || !id || session.id!==id || document.hidden ||
          !document.hasFocus() || !navigator.userActivation?.isActive) return;
      loginRequest.confirming=true;
      command('confirmLoginSurface',null,session.id);
    },
    stop:()=>command('stop',null,session?.id),
    fullscreen:enabled=>command('fullscreen',enabled,session?.id),
    setAudio:(enabled,volume)=>{
      if (!diagnostics() || session.trial || session.video?.audio!==true) return;
      const payload=volume===undefined ? {enabled:Boolean(enabled)} : {enabled:Boolean(enabled),volume};
      command('setAudio',payload,session.id);
    },
    refresh:()=>command('refresh'),
    permission:kind=>command('permission',kind),
    setTheme:mode=>command('theme',mode),
    setLocale:mode=>command('locale',mode),
    onLocaleChange:()=>panel?.refreshLocale?.(),
    winServiceAction:payload=>{if (!session) return winServiceAction?.(payload);},
    onNoticeToggle:()=>media?.layout?.()
  });
  const watching=()=>session?.role==='viewer' && session.phase==='streaming' &&
    (!session.authentication || loginMatches());
  const diagnostics=()=>watching() && !session.authentication;
  // Windows draws the DOM controls through cutouts in the child HWND.
  // Only Metal accepts a composited HUD bitmap.
  const canUseCanvasHud=()=>platform==='darwin' && hudOverlaySupported!==false;
  const stage=document.getElementById('stage');
  const stageBar=stage?.querySelector?.('.bar');
  const stageTop=stage?.querySelector?.('.stage-top');
  const toast=document.getElementById('toast');
  const hudCanvas=createHudCanvasRenderer();
  let cachedHudDipRect=null;
  let hudFrameSent=false;
  let hudMicrotaskQueued=false;
  let hudScrollTimer=null;
  let hudRenderEpoch=0;

  const cancelHudRender=()=>{
    hudRenderEpoch++;
    hudMicrotaskQueued=false;
    if (hudScrollTimer!==null) {
      clearTimeout(hudScrollTimer);
      hudScrollTimer=null;
    }
  };
  const flushBarStats=()=>{
    if (!statsDirty) return;
    statsDirty=false;
    ui.stats(latestStatsRow);
  };
  function computeClippedHudRect(r, p) {
    if (!r || !p || r.x > 0.5 || r.y > 0.5 || !(r.width >= 1) || !(r.height >= 1) || !(p.width > 0) || !(p.height > 0)) {
      return null;
    }
    const maxW=Math.floor(r.x + r.width);
    const maxH=Math.floor(r.y + r.height);
    const left=Math.max(0, Math.floor(p.x));
    const top=Math.max(0, Math.floor(p.y));
    const right=Math.min(maxW, Math.ceil(p.x + p.width));
    const bottom=Math.min(maxH, Math.ceil(p.y + p.height));
    const width=right - left;
    const height=bottom - top;
    if (width < 1 || height < 1 || width > 4096 || height > 4096) return null;
    return [left, top, width, height];
  }
  function computeTopOverlayRect() {
    if (!fullscreenBar.isActive()) return null;
    const nodes=[];
    const barRevealed=fullscreenBar.isRevealed() && stageBar && stageBar.hidden!==true;
    if (barRevealed) nodes.push(stageBar);
    const hdrNotice=document.getElementById('hdr-notice');
    if (hdrNotice?.hidden===false) nodes.push(hdrNotice);
    const uacNotice=document.getElementById('uac-notice');
    if (uacNotice?.hidden===false) nodes.push(uacNotice);
    if (platform==='win32' && toast?.hidden===false && toast.parentElement===stageTop) nodes.push(toast);
    if (!nodes.length) return null;
    let minX=Infinity, minY=Infinity, maxX=-Infinity, maxY=-Infinity;
    for (const node of nodes) {
      const rect=node.getBoundingClientRect?.();
      if (!rect) continue;
      const x=Number.isFinite(rect.x) ? rect.x : rect.left;
      const y=Number.isFinite(rect.y) ? rect.y : rect.top;
      const w=rect.width;
      const h=rect.height;
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h) ||
          w<=0 || h<=0) continue;
      const left=Math.max(0, x);
      const top=Math.max(0, y);
      const right=Math.max(left, x + w);
      const bottom=Math.max(top, y + h);
      if (right<=left || bottom<=top) continue;
      if (left<minX) minX=left;
      if (top<minY) minY=top;
      if (right>maxX) maxX=right;
      if (bottom>maxY) maxY=bottom;
    }
    if (!Number.isFinite(minX) || maxX<=minX || maxY<=minY) return null;
    // Extend the Metal chrome cutout all the way to y = 0 whenever .bar is
    // revealed so Metal never renders remote desktop pixels behind or between
    // macOS's sliding titlebar and .bar (backed by .stage-top's opaque fill).
    if (barRevealed) minY=0;
    return {x:minX, y:minY, w:maxX-minX, h:maxY-minY};
  }
  const hasTopOverlay=()=>computeTopOverlayRect()!==null;
  const wantCanvasOverlay=()=>Boolean(
    diagnostics() && !session.trial && fullscreenBar.isActive() && !fullscreenBar.isRevealed() &&
    !hasTopOverlay() && panel.isOpen() && cachedHudDipRect && canUseCanvasHud() && hudCanvas.isSupported()
  );
  function renderAndSendHudFrame(targetId) {
    if (!wantCanvasOverlay() || session?.id!==targetId) return false;
    const dpr=Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
    const frame=hudCanvas.render(panel.getCanvasSnapshot(), {
      rect: cachedHudDipRect,
      dpr,
      scrollTop: panel.getScrollTop(),
      layoutHints: panel.getLayoutHints(),
      hovered: panel.getHoveredControl()
    });
    if (!frame) {
      if (hudFrameSent) {
        hudFrameSent=false;
        command('hudClear', null, targetId);
      }
      return false;
    }
    hudFrameSent=true;
    command('hudFrame', frame, targetId);
    return true;
  }
  const fullscreenBar=createFullscreenBar({
    stage,
    bar:stageBar,
    onChange:()=>{
      if (!fullscreenBar.isActive() || fullscreenBar.isRevealed()) {
        cancelHudRender();
        panel.setCanvasOverlayMode(false);
        flushBarStats();
      }
      media?.layout?.();
    }
  });
  const inputPaused=()=>session?.hostDesktopState==='uacBlocked';
  const reset=attachInput(ui.video,data=>{
    if (!watching() || inputPaused() || session.trial) return;
    if (session.authentication) {
      if (!media || (platform==='win32' && !loginRequest.confirming)) return;
      if (data.type!=='reset' && session.loginControl!==true) return;
    }
    command('input',data,session.id);
  },{
    isLogin:()=>session?.authentication===true,
    isFullscreen:()=>fullscreenBar.isActive(),
    isPaused:inputPaused,
    getPlatform:()=>platform,
    getPeerPlatform:()=>session?.peer?.platform,
    swapCtrlMeta:()=>ui.swapCtrlMeta()
  });
  const notifyHudDirty=({structural=false,scroll=false}={})=>{
    if (!diagnostics() || session.trial || !fullscreenBar.isActive() || fullscreenBar.isRevealed() ||
        hasTopOverlay() || !panel.isOpen() || !canUseCanvasHud() || !hudCanvas.isSupported()) return;
    const targetId=session.id;
    if (structural || !cachedHudDipRect) {
      media?.layout?.();
      return;
    }
    if (scroll) {
      if (hudScrollTimer!==null) return;
      const myEpoch=hudRenderEpoch;
      hudScrollTimer=setTimeout(()=>{
        hudScrollTimer=null;
        if (myEpoch===hudRenderEpoch) renderAndSendHudFrame(targetId);
      }, 16);
      return;
    }
    if (hudMicrotaskQueued) return;
    hudMicrotaskQueued=true;
    const myEpoch=hudRenderEpoch;
    queueMicrotask(()=>{
      hudMicrotaskQueued=false;
      if (myEpoch===hudRenderEpoch) renderAndSendHudFrame(targetId);
    });
  };
  panel=createPerformancePanel({
    video:ui.video, onResetInput:()=>{if (diagnostics()) reset();},
    onSync:enabled=>{if (diagnostics()) command('displaySync',enabled,session.id);},
    onHudDirty:notifyHudDirty,
    onVisibilityChange:isOpen=>{
      if (!isOpen) {
        cancelHudRender();
        panel.setCanvasOverlayMode(false);
        cachedHudDipRect=null;
        hudFrameSent=false;
        media?.layout?.();
      } else if (!cachedHudDipRect) {
        media?.layout?.();
      }
    },
    onExport() {
      return diagnostics() && exporter.begin(session.id,history?.snapshot(),exportChunks);
    }
  });
  const exporter=createExportSender(command,message=>panel.exportResult(message));
  window.addEventListener('keydown',e=>{
    if (!watching() || e.code!=='KeyS' || !e.shiftKey || e.altKey || !(e.ctrlKey || e.metaKey)) return;
    if (platform==='win32' && e.metaKey) return; // Win+Shift+S belongs to Windows.
    e.preventDefault();
    e.stopImmediatePropagation();
    if(!e.repeat && diagnostics()) panel.toggle();
  },true);

  function nativeView(id) {
    const video=ui.video;
    const hud=document.getElementById('perf-hud');
    // The native layout ABI takes client-area DIPs. The Windows viewer applies
    // the current monitor's DPI itself, including after a display change.
    function layout() {
      if (!watching() || id!==session.id || !session.video) return;
      const {width,height}=session.video;
      video.dataset.nativeWidth=String(width);
      video.dataset.nativeHeight=String(height);
      const r=video.getBoundingClientRect();
      if (platform==='win32' && session.authentication) {
        // The login toolbar stays in the normal flow, even in fullscreen.
        // Never give a sign-in surface a HUD or floating-chrome exclusion.
        if (r.y>=40 && r.width>=1 && r.height>=1) command('layout',[r.x,r.y,r.width,r.height,0,0,0,0],id);
        return;
      }
      if (platform==='win32' && !hud.hidden && stageTop) {
        // Desktop notices can wrap. Measure them before carving the HUD
        // hole so neither panel obscures the other, even in immersive mode.
        const top=stageTop.getBoundingClientRect().height;
        stage.style?.setProperty?.('--viewer-hud-top', Math.max(60, Math.ceil(top)+9)+'px');
      }
      const p=hud.hidden ? {x:0,y:0,width:0,height:0} : hud.getBoundingClientRect();
      const topOverlay=computeTopOverlayRect();
      const layoutRect=topOverlay
        ? [r.x,r.y,r.width,r.height,p.x,p.y,p.width,p.height,topOverlay.x,topOverlay.y,topOverlay.w,topOverlay.h]
        : [r.x,r.y,r.width,r.height,p.x,p.y,p.width,p.height];
      command('layout',layoutRect,id);
      const dipRect=computeClippedHudRect(r, p);
      const useCanvas=Boolean(
        diagnostics() && !session.trial && fullscreenBar.isActive() && !fullscreenBar.isRevealed() &&
        topOverlay===null && panel.isOpen() && dipRect && canUseCanvasHud() && hudCanvas.isSupported()
      );
      if (useCanvas) {
        cachedHudDipRect=dipRect;
        panel.setCanvasOverlayMode(true);
        panel.refreshLayoutHints(p);
        renderAndSendHudFrame(id);
      } else {
        cancelHudRender();
        cachedHudDipRect=null;
        panel.setCanvasOverlayMode(false);
        if (hudFrameSent) {
          hudFrameSent=false;
          if (dipRect) command('hudClear', null, id);
        }
      }
    }
    const observer=new ResizeObserver(layout);
    observer.observe(video);
    observer.observe(hud);
    if (stageTop) observer.observe(stageTop);
    window.addEventListener('resize',layout);
    return {layout,stop(){
      observer.disconnect();
      window.removeEventListener('resize',layout);
      if (platform==='win32') stage?.style?.removeProperty?.('--viewer-hud-top');
      delete video.dataset.nativeWidth;
      delete video.dataset.nativeHeight;
    }};
  }
  function sampleRow(id,sample) {
    if(!history || session?.id!==id || session.authentication || session.trial?.paused) return;
    const row=history.push(sample);
    latestStatsRow=row;
    if (fullscreenBar.isActive() && !fullscreenBar.isRevealed()) {
      statsDirty=true;
    } else {
      statsDirty=false;
      ui.stats(row);
    }
    panel.push(row,history.correction?.());
  }
  function clearSession() {
    cancelHudRender();
    cachedHudDipRect=null;
    hudFrameSent=false;
    latestStatsRow=undefined;
    statsDirty=false;
    panel.setCanvasOverlayMode(false);
    hudCanvas.destroy();
    exporter.cancel();
    media?.stop();media=undefined;
    fullscreenBar.setActive(false);
    history?.clear();history=undefined;
    panel.reset();
    reset();
    loginRequest=undefined;
    loginAllowed=false;
    ui.stats();
  }
  listen((type,payload)=>{
    if(type==='state') {
      const next=payload.session;
      const handoff=next?.authentication && next.phase==='handoff' && session?.phase!=='handoff';
      if(handoff || session?.id!==next?.id || !!session?.authentication!==!!next?.authentication) {
        clearSession();
      } else if (next?.trial && next.role==='viewer' && next.video &&
          (next.trial.trial!==session?.trial?.trial || next.trial.phase!==session?.trial?.phase ||
           !!next.trial.paused!==!!session?.trial?.paused)) {
        // The session persists across transports. The old samples do not.
        exporter.cancel();
        history?.clear();
        history=createHistory();
        panel.reset(true);
        panel.setTarget(next.video,true);
        latestStatsRow=undefined;
        statsDirty=false;
        ui.stats();
      }
      const wasPaused=inputPaused();
      session=next;
      // Session has already reset the host. Drop held keys, captured buttons
      // and pending motion locally before the secure desktop resumes.
      if (!wasPaused && inputPaused()) reset();
      if (typeof payload.platform==='string' && payload.platform) platform=payload.platform;
      if ('hudOverlay' in payload) hudOverlaySupported=payload.hudOverlay===true;
      exportChunks=payload.exportChunks===true;
      loginAllowed=canViewLogin(payload);
      if (!diagnostics()) exporter.cancel();
      const stalePreview=platform==='win32' && session?.authentication===true && session.phase==='streaming' &&
        (!media || !loginMatches() || (session.loginControl===true && !loginRequest.confirming));
      if (session?.role==='viewer' && session.authentication && (!loginAllowed || stalePreview)) {
        clearSession();
        command('stop',null,session.id);
        if (stalePreview) payload={...payload,canViewLogin:false};
      }
      ui.render(payload);
      panel.setPlatform?.(payload.platform);
      if ('wifi' in payload) panel.setWifiInfo?.(payload.wifi);
      if (diagnostics()) {
        if (session.video) panel.setFormat(session.video);
        panel.setLatestFrame(session.latestFrameRequested,session.video?.latestFrame);
        panel.setEncoderSlots?.(session.encoderSlotsRequested,session.video?.encoderSlots);
      }
      if (!fullscreenBar.setActive(payload.fullscreen===true && diagnostics(), payload.platform, payload.fullscreenTopInset)) media?.layout?.();
      return;
    }
    if(type==='fullscreenTop') {
      fullscreenBar.setExternalTopHover(payload?.active===true, payload?.topInset);
      return;
    }
    if(!session || session.id!==payload.id) return;
    if (type==='loginOpenDeclined' && platform==='win32' && session.phase==='login' && loginMatches()) {
      loginRequest=undefined;
      ui.retryLogin(session.id);
      return;
    }
    // Login has a separate native-only stream. No session metrics,
    // history, export callbacks or diagnostics are active on it.
    if(session.authentication || (type==='begin' && payload.authentication)) {
      if (type!=='begin') return;
      if (session.authentication!==true || payload.authentication!==true || payload.native!==true ||
          (platform==='win32' && session.phase!=='negotiating') ||
          session.role!=='viewer' || payload.role!=='viewer' || !loginMatches() || media) {
        if (platform==='win32') clearSession();
        command('stop',null,session.id);
        return;
      }
      try {
        media=nativeView(session.id);
        media.layout();
      } catch {
        command('failure',t('ui.app.loginViewFailed'),session.id);
      }
      return;
    }
    if(type==='begin') {
      if (payload.native!==true) {
        command('failure',t('ui.app.nativeRequired'),payload.id);
        return;
      }
      try {
        if(payload.role==='viewer') {
          history=createHistory();
          panel.setTarget(payload.settings,true);
        }
        media=nativeView(payload.id);
        if (platform==='win32') media.layout();
      }
      catch { command('failure',t('ui.app.videoCreateFailed'),session.id); }
    }
    if(type==='cursor' && session.role==='viewer' && session.phase==='streaming' &&
        !session.trial && session.video?.cursorMode==='local') ui.setCursor(payload.cursor);
    if(type==='nativeStats' && session.video) sampleRow(payload.id,payload.sample);
    if(type==='controlRtt') history?.ping(payload.ms);
    if(type==='hostStats') history?.host(payload.sample);
    if(type==='exportPull' && diagnostics()) exporter.pull(payload);
    if(type==='exportResult' && diagnostics()) exporter.result(payload);
  });
  window.addEventListener('pagehide',clearSession);
  return {clearSession,fullscreenBar};
}

if (typeof window!=='undefined' && window.uni) bootApp();
