import {createUI} from './ui.mjs';
import {startMedia} from './media.mjs';
import {attachInput} from './pointer.mjs';
import {createPerformancePanel} from './performance.mjs';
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
  let ac = null;
  let currentPlatform;
  let topInset = 0;

  const isAuth = () => Boolean(stage?.classList?.contains?.('authentication') ||
    stage?.classList?.has?.('authentication'));
  const inBar = node => Boolean(bar && node && (node === bar || bar.contains?.(node)));
  const hasBarFocus = () => inBar(doc?.activeElement);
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
    if (!active || !revealed || hideTimer !== null || hasBarFocus()) return;
    hideTimer = setTimeout(() => {
      hideTimer = null;
      if (active && !hasBarFocus() && pointerY > effectiveHideZone()) setRevealed(false);
    }, hideDelayMs);
  }
  function onPointerMove(e) {
    if (!active || isAuth()) return;
    const y = e?.clientY;
    if (!Number.isFinite(y)) return;
    pointerY = y;
    const buttons = e?.buttons || 0;
    const zone = effectiveHideZone();
    if (buttons !== 0) {
      clearReveal();
      if (revealed && y > zone && !inBar(e?.target) && !hasBarFocus()) scheduleHide();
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
    if (y <= zone || inBar(e?.target)) {
      clearHide();
    } else if (hasBarFocus()) {
      clearHide();
    } else {
      scheduleHide();
    }
  }
  function onTopLeave(e) {
    if (!active || isAuth() || (e?.buttons || 0) !== 0) return;
    const y = e?.clientY;
    if (!Number.isFinite(y) || y > revealEdgePx) return;
    pointerY = 0;
    clearTimers();
    setRevealed(true);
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
    if (pointerY > effectiveHideZone()) scheduleHide();
  }
  function onWindowBlur() {
    clearReveal();
    if (active && revealed && !hasBarFocus() && pointerY > effectiveHideZone()) scheduleHide();
  }
  function detach() {
    clearTimers();
    ac?.abort();
    ac = null;
    pointerY = Infinity;
  }
  function attach() {
    ac = new AbortController();
    const {signal} = ac;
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
    isActive: () => active,
    isRevealed: () => revealed,
    topInset: () => topInset,
    destroy: () => setActive(false)
  };
}

export function bootApp() {
  const {command,listen}=window.uni;
  let session,media,history,loginRequest,exportChunks;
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
    refresh:()=>command('refresh'),
    permission:kind=>command('permission',kind)
  });
  const watching=()=>session?.role==='viewer' && session.phase==='streaming';
  const diagnostics=()=>watching() && !session.authentication;
  const stage=document.getElementById('stage');
  const fullscreenBar=createFullscreenBar({
    stage,
    bar:stage?.querySelector?.('.bar'),
    onChange:()=>{media?.layout?.();}
  });
  const reset=attachInput(ui.video,data=>{
    if (watching() && !session.trial && (!session.authentication || (loginRequest===session.id && media &&
        (data.type==='reset' || session.loginControl===true)))) {
      command('input',data,session.id);
    }
  },{isLogin:()=>session?.authentication===true});
  let hudDirtyRaf=0;
  const cancelHudDirty=()=>{
    if (hudDirtyRaf && typeof cancelAnimationFrame==='function') cancelAnimationFrame(hudDirtyRaf);
    hudDirtyRaf=0;
  };
  const notifyHudDirty=()=>{
    if (!diagnostics() || !fullscreenBar.isActive() || fullscreenBar.isRevealed() || hudDirtyRaf) return;
    const targetId=session.id;
    const run=()=>{
      hudDirtyRaf=0;
      if (diagnostics() && session.id===targetId && fullscreenBar.isActive() && !fullscreenBar.isRevealed()) {
        command('hudDirty',null,targetId);
      }
    };
    if (typeof requestAnimationFrame==='function') hudDirtyRaf=requestAnimationFrame(run);
    else run();
  };
  const panel=createPerformancePanel({
    video:ui.video, onResetInput:()=>{if (diagnostics()) reset();},
    onSync:enabled=>{if (diagnostics()) command('displaySync',enabled,session.id);},
    onHudDirty:notifyHudDirty,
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
    ui.stats(row);
    panel.push(row,history.correction?.());
  }
  function clearSession() {
    cancelHudDirty();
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
        ui.stats();
      }
      session=next;
      exportChunks=payload.exportChunks===true;
      if (!diagnostics()) exporter.cancel();
      if (session?.role==='viewer' && session.authentication &&
          (!session.peer?.id || !payload.trusted?.some(peer=>peer.id===session.peer.id))) {
        loginRequest=undefined;
        command('stop',null,session.id);
      }
      ui.render(payload);
      if ('wifi' in payload) panel.setWifiInfo?.(payload.wifi);
      if (diagnostics()) {
        if (session.video) panel.setFormat(session.video);
        panel.setLatestFrame(session.latestFrameRequested,session.video?.latestFrame);
        panel.setEncoderSlots?.(session.encoderSlotsRequested,session.video?.encoderSlots);
      }
      if (!fullscreenBar.setActive(payload.fullscreen===true && diagnostics(), payload.platform)) media?.layout?.();
      return;
    }
    if(!session || session.id!==payload.id) return;
    // Login has a separate native-only stream. No WebRTC fallback, session
    // metrics, history, export callbacks or diagnostics are active on it.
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
      try {
        if(payload.role==='viewer') {
          history=createHistory();
          panel.setTarget(payload.settings,payload.native===true);
        }
        media=payload.native ? nativeView(payload.id)
          : startMedia(payload,ui.video,command,sample=>sampleRow(payload.id,{...sample,transport:'webrtc'}));
      }
      catch { command('failure','无法创建本地视频连接，请重启。',session.id); }
    }
    if(type==='nativeStats' && session.video) sampleRow(payload.id,payload.sample);
    if(type==='signal') media?.signal?.(payload.signal);
    if(type==='controlRtt') history?.ping(payload.ms);
    if(type==='hostStats') history?.host(payload.sample);
    if(type==='exportPull' && diagnostics()) exporter.pull(payload);
    if(type==='exportResult' && diagnostics()) exporter.result(payload);
  });
  window.addEventListener('pagehide',clearSession);
  return {clearSession,fullscreenBar};
}

if (typeof window!=='undefined' && window.uni) bootApp();
