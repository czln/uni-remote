import {createUI} from './ui.mjs';
import {attachInput} from './pointer.mjs';
import {createPerformancePanel} from './performance.mjs';
import {createHudCanvasRenderer} from './hud-canvas.mjs';
import {createHistory} from './history.mjs';
import {createExportSender} from './export-chunks.mjs';

export function computeFullscreenTopInset(win, platform) {
  if (platform !== 'darwin') return 0;
  // In macOS native fullscreen, hovering the top edge slides down the native
  // titlebar (~32 pt) above the webview; on non-notch displays the macOS menu
  // bar (~25 pt) also slides inside the fullscreen bounds (~57 pt total).
  // On notch MacBooks, screen.height - innerHeight reflects the notch strip
  // that already hosts the menu bar, so only titlebar clearance is needed.
  const screenH = win?.screen?.height;
  const innerH = win?.innerHeight;
  if (Number.isFinite(screenH) && Number.isFinite(innerH) &&
      screenH > 0 && innerH > 0 && screenH - innerH >= 20) {
    return 38;
  }
  return 60;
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

  const topLeaveEdgePx = Math.max(revealEdgePx, 24);
  const isAuth = () => Boolean(stage?.classList?.contains?.('authentication') ||
    stage?.classList?.has?.('authentication'));
  const inBar = node => Boolean(bar && node && (node === bar || bar.contains?.(node)));
  const hasBarFocus = () => inBar(doc?.activeElement);
  const canAutoHide = () => !externalTopHover && !hasBarFocus();
  const effectiveHideZone = () => {
    const rect = bar?.getBoundingClientRect?.();
    const bottom = rect && Number.isFinite(rect.bottom) && rect.bottom > 0
      ? rect.bottom
      : (rect && Number.isFinite(rect.top) && Number.isFinite(rect.height) && rect.height > 0
        ? rect.top + rect.height
        : 0);
    return Math.max(hideZonePx, bottom + 24, topInset + hideZonePx);
  };
  function syncTopInset() {
    const next = active ? computeFullscreenTopInset(win, currentPlatform) : 0;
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
  function setExternalTopHover(enabled) {
    const next = Boolean(enabled);
    const prev = externalTopHover;
    externalTopHover = next;
    if (!active || isAuth()) {
      externalTopHover = false;
      return false;
    }
    if (next) {
      clearTimers();
      if (dragging) return false;
      return setRevealed(true);
    }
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
  function setActive(enabled, platform = currentPlatform) {
    currentPlatform = platform;
    const want = Boolean(enabled) && !isAuth();
    if (want === active) {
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
  const {command,listen}=window.uni;
  let session,media,history,loginRequest,exportChunks,platform,hudOverlaySupported;
  let latestStatsRow,statsDirty=false;
  const ui=createUI({
    connect:(host,port,quality)=>command('connect',{host,port,quality}),
    flash:name=>{if (!session) command('flash',name);},
    forget:id=>command('forget',id),
    setEnabled:enabled=>command('allow',enabled),
    setLoginItem:enabled=>command('loginItem',enabled),
    firstLogin:id=>{if (!session) command('firstLogin',id);},
    firstPermissions:()=>{if (!session) command('firstPermissions');},
    approve:remember=>command('approve',remember,session?.id),
    openLogin:(id,code=null)=>{
      if (session?.id!==id || !session.authentication || session.role!=='viewer' || session.phase!=='login') return;
      if (document.hidden || !document.hasFocus() || !navigator.userActivation?.isActive) return;
      loginRequest=id;
      command('openLogin',code,id);
    },
    confirmLoginSurface:id=>{
      if (!watching() || session.authentication!==true || session.loginControl===true ||
          !media || !id || loginRequest!==id || session.id!==id || document.hidden ||
          !document.hasFocus() || !navigator.userActivation?.isActive) return;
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
    setTheme:mode=>command('theme',mode)
  });
  const watching=()=>session?.role==='viewer' && session.phase==='streaming';
  const diagnostics=()=>watching() && !session.authentication;
  const canUseCanvasHud=()=>hudOverlaySupported===true || (hudOverlaySupported===undefined && platform==='darwin');
  const stage=document.getElementById('stage');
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
  const wantCanvasOverlay=()=>Boolean(
    diagnostics() && !session.trial && fullscreenBar.isActive() && !fullscreenBar.isRevealed() &&
    panel.isOpen() && cachedHudDipRect && canUseCanvasHud() && hudCanvas.isSupported()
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
    bar:stage?.querySelector?.('.bar'),
    onChange:()=>{
      if (!fullscreenBar.isActive() || fullscreenBar.isRevealed()) {
        cancelHudRender();
        panel.setCanvasOverlayMode(false);
        flushBarStats();
      }
      media?.layout?.();
    }
  });
  const reset=attachInput(ui.video,data=>{
    if (watching() && !session.trial && (!session.authentication || (loginRequest===session.id && media &&
        (data.type==='reset' || session.loginControl===true)))) {
      command('input',data,session.id);
    }
  },{isLogin:()=>session?.authentication===true,getPlatform:()=>platform});
  const notifyHudDirty=({structural=false,scroll=false}={})=>{
    if (!diagnostics() || session.trial || !fullscreenBar.isActive() || fullscreenBar.isRevealed() ||
        !panel.isOpen() || !canUseCanvasHud() || !hudCanvas.isSupported()) return;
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
  const panel=createPerformancePanel({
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
    e.preventDefault();
    e.stopImmediatePropagation();
    if(!e.repeat && diagnostics()) panel.toggle();
  },true);

  function nativeView(id) {
    const video=ui.video;
    const hud=document.getElementById('perf-hud');
    // DOM coordinates and AppKit points share the same origin after applying
    // the page zoom. Keep the native content out of the toolbar and HUD.
    function layout() {
      if (!watching() || id!==session.id || !session.video) return;
      const {width,height}=session.video;
      video.dataset.nativeWidth=String(width);
      video.dataset.nativeHeight=String(height);
      const r=video.getBoundingClientRect();
      const p=hud.getBoundingClientRect();
      command('layout',[r.x,r.y,r.width,r.height,p.x,p.y,p.width,p.height],id);
      const dipRect=computeClippedHudRect(r, p);
      const useCanvas=Boolean(
        diagnostics() && !session.trial && fullscreenBar.isActive() && !fullscreenBar.isRevealed() &&
        panel.isOpen() && dipRect && canUseCanvasHud() && hudCanvas.isSupported()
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
    window.addEventListener('resize',layout);
    return {layout,stop(){
      observer.disconnect();
      window.removeEventListener('resize',layout);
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
      session=next;
      if (typeof payload.platform==='string' && payload.platform) platform=payload.platform;
      if ('hudOverlay' in payload) hudOverlaySupported=payload.hudOverlay===true;
      exportChunks=payload.exportChunks===true;
      if (!diagnostics()) exporter.cancel();
      if (session?.role==='viewer' && session.authentication &&
          (!session.peer?.id || !payload.trusted?.some(peer=>peer.id===session.peer.id))) {
        loginRequest=undefined;
        command('stop',null,session.id);
      }
      ui.render(payload);
      panel.setPlatform?.(payload.platform);
      if ('wifi' in payload) panel.setWifiInfo?.(payload.wifi);
      if (diagnostics()) {
        if (session.video) panel.setFormat(session.video);
        panel.setLatestFrame(session.latestFrameRequested,session.video?.latestFrame);
        panel.setEncoderSlots?.(session.encoderSlotsRequested,session.video?.encoderSlots);
      }
      if (!fullscreenBar.setActive(payload.fullscreen===true && diagnostics(), payload.platform)) media?.layout?.();
      return;
    }
    if(type==='fullscreenTop') {
      fullscreenBar.setExternalTopHover(payload?.active===true);
      return;
    }
    if(!session || session.id!==payload.id) return;
    // Login has a separate native-only stream. No session metrics,
    // history, export callbacks or diagnostics are active on it.
    if(session.authentication || (type==='begin' && payload.authentication)) {
      if (type!=='begin') return;
      if (session.authentication!==true || payload.authentication!==true || payload.native!==true ||
          session.role!=='viewer' || payload.role!=='viewer' || loginRequest!==session.id || media) {
        command('stop',null,session.id);
        return;
      }
      try {
        media=nativeView(session.id);
        media.layout();
      } catch {
        command('failure','无法显示系统登录窗口，请重新连接。',session.id);
      }
      return;
    }
    if(type==='begin') {
      if (payload.native!==true) {
        command('failure','当前会话未启用原生视频链路，已断开。',payload.id);
        return;
      }
      try {
        if(payload.role==='viewer') {
          history=createHistory();
          panel.setTarget(payload.settings,true);
        }
        media=nativeView(payload.id);
      }
      catch { command('failure','无法创建本地视频连接，请重启。',session.id); }
    }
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
