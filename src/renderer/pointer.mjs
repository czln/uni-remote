// Co-ordinates are fractions of the actual image, not of the black letterbox.
export const MOVE_INTERVAL_MS = 2;

// The first-login receiver rejects the whole connection on unknown codes.
// Keep this set aligned with the physical keys in native/mac/first-login/Wire.mm.
const loginKeys=new Set(`
  Escape Backquote Digit1 Digit2 Digit3 Digit4 Digit5 Digit6 Digit7 Digit8 Digit9 Digit0 Minus Equal Backspace
  Tab KeyQ KeyW KeyE KeyR KeyT KeyY KeyU KeyI KeyO KeyP BracketLeft BracketRight Backslash
  KeyA KeyS KeyD KeyF KeyG KeyH KeyJ KeyK KeyL Semicolon Quote Enter
  IntlBackslash KeyZ KeyX KeyC KeyV KeyB KeyN KeyM Comma Period Slash Space ShiftLeft ShiftRight
  ArrowLeft ArrowRight ArrowDown ArrowUp Delete
  Numpad0 Numpad1 Numpad2 Numpad3 Numpad4 Numpad5 Numpad6 Numpad7 Numpad8 Numpad9
  NumpadDecimal NumpadDivide NumpadMultiply NumpadSubtract NumpadAdd NumpadEnter
`.trim().split(/\s+/));

function now() {
  return typeof performance === 'object' && performance && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

const EDGE_EPS = 1e-6;

export function mapPoint(rect,w,h,x,y,options) {
  // Older callers pass the drag-clamp flag as the sixth argument.
  const clamp=typeof options==='boolean' ? options : options?.clamp;
  const dpr=options?.dpr;
  const threshold=Number.isFinite(dpr) && dpr>0 ? 2.5/dpr : options?.fullscreen===true ? 2.5 : 1.5;
  if (!rect || ![w,h,rect.width,rect.height].every(v=>Number.isFinite(v)&& v>0)) return null;
  const scale=Math.min(rect.width/w,rect.height/h);
  let dw=rect.width-w*scale, dh=rect.height-h*scale;
  if (options?.fullscreen!==false && rect.width>=64 && rect.height>=64 && dw<=threshold && dh<=threshold &&
      dw/rect.width<=0.0025 && dh/rect.height<=0.0025) dw=dh=0;
  x=(x-rect.left-dw/2)/(rect.width-dw);
  y=(y-rect.top-dh/2)/(rect.height-dh);
  if (!Number.isFinite(x+y) || (!clamp && (x<-EDGE_EPS||x>1+EDGE_EPS||y<-EDGE_EPS||y>1+EDGE_EPS))) return null;
  const limit=v=>Math.min(1,Math.max(0,v));
  return {x:limit(x),y:limit(y)};
}

function controllerPlatform(platform, getPlatform) {
  const value = typeof getPlatform === 'function' ? getPlatform() : platform;
  if (typeof value === 'string' && value) return value;
  if (typeof navigator === 'object' && navigator &&
      typeof navigator.platform === 'string' && navigator.platform &&
      !/^Node\.js\b/i.test(navigator.userAgent || '')) {
    return /Mac/i.test(navigator.platform) ? 'darwin' : /^Win/i.test(navigator.platform) ? 'win32' : '';
  }
  return 'darwin';
}

const swappedModifiers=new Map([
  ['ControlLeft','MetaLeft'], ['ControlRight','MetaRight'],
  ['MetaLeft','ControlLeft'], ['MetaRight','ControlRight']
]);

// Resolve local shortcuts against physical modifiers before any remap.
function localShortcut(platform,{code,metaKey,ctrlKey,altKey,shiftKey}) {
  if (metaKey && code==='Tab') return true;
  if (platform==='darwin') return metaKey &&
    (code==='KeyQ' || code==='KeyW' || (ctrlKey && !altKey && !shiftKey && code==='KeyF'));
  if (platform!=='win32' || ctrlKey) return false;
  if (metaKey) return shiftKey && !altKey && code==='KeyS'; // Windows snipping tool
  return altKey && ['Tab','F4','Space','Escape'].includes(code);
}

export function attachInput(video,send,{moveIntervalMs=MOVE_INTERVAL_MS,isLogin=()=>false,isPaused=()=>false,
  platform,getPlatform,getPeerPlatform,swapCtrlMeta,isFullscreen}={}) {
  const interval=Number.isFinite(moveIntervalMs)&&moveIntervalMs>0?moveIntervalMs:MOVE_INTERVAL_MS;
  // Remember the wire code chosen on the physical down. A release must match
  // it even if the local preference or a peer label changes in the meantime.
  const keys=new Map();
  // DOM button indices are left/middle/right, while buttons uses left/right/middle.
  const masks=[1,4,2];
  const ac=new AbortController();
  const {signal}=ac;
  const page=video.ownerDocument ?? globalThis.document;
  let buttons=0, pointerId=null, timer=null, move=null, lastMoveAt=-Infinity, stopped=false;
  let lastRaw=null, cachedRect=null, rectObserver=null;
  const invalidateRect=()=>{cachedRect=null;};
  if (typeof ResizeObserver==='function') {
    try {
      rectObserver=new ResizeObserver(invalidateRect);
      rectObserver.observe(video);
    } catch {rectObserver=null;}
  }
  function getRect() {
    if (!rectObserver) return video.getBoundingClientRect();
    if (cachedRect) return cachedRect;
    const rect=video.getBoundingClientRect();
    if (rect && rect.width>0 && rect.height>0) cachedRect=rect;
    return rect;
  }

  function cancelMove() {
    if (timer!==null) {
      clearTimeout(timer);
      timer=null;
    }
    move=null;
  }
  function active() {
    // Windows can deliver wheel/hover messages to an inactive window after
    // blur. Recheck the host's desktop state on delayed moves as well, since
    // a UAC pause can leave the viewer focused.
    if (!isPaused() && !video.inert && !page?.hidden && page?.hasFocus?.()!==false) return true;
    if (keys.size || pointerId!==null || move) reset();
    return false;
  }
  function flush() {
    if (timer!==null) {
      clearTimeout(timer);
      timer=null;
    }
    const pending=move;
    if (!pending || !active()) return;
    move=null;
    lastMoveAt=now();
    send(pending);
  }
  function scheduleMove(p) {
    const next={type:'move',...p};
    const t=now();
    const elapsed=t-lastMoveAt;
    if (elapsed<0 || elapsed>=interval) {
      cancelMove();
      lastMoveAt=t;
      send(next);
      return;
    }
    move=next;
    if (timer===null) {
      const delay=Math.max(0,interval-elapsed);
      timer=setTimeout(()=>{
        timer=null;
        flush();
      },delay);
    }
  }
  function releaseCapture() {
    const captured=pointerId;
    pointerId=null;
    if (captured===null) return;
    try {
      if (video.hasPointerCapture(captured)) video.releasePointerCapture(captured);
    } catch {}
  }
  function reset() {
    if (stopped) return;
    buttons=0;
    releaseCapture();
    keys.clear();
    cancelMove();
    lastMoveAt=-Infinity;
    lastRaw=null;
    invalidateRect();
    send({type:'reset'});
  }
  reset.stop=()=>{
    if (stopped) return;
    ac.abort();
    rectObserver?.disconnect();
    rectObserver=null;
    reset();
    stopped=true;
  };
  function point(e) {
    return mapPoint(getRect(),Number(video.dataset?.nativeWidth)||video.videoWidth,
      Number(video.dataset?.nativeHeight)||video.videoHeight,
      e.clientX,e.clientY,{clamp:buttons!==0,fullscreen:isFullscreen?.(),dpr:window.devicePixelRatio});
  }
  function updateButtons(next,p) {
    const allowed=isLogin()?1:7;
    next &= allowed;
    if (next===buttons) return false;
    flush();
    lastRaw=null;
    const changed=(buttons^next)&allowed;
    buttons=next;
    for (const [button,mask] of masks.entries()) {
      if (changed&mask) send({type:'button',button,down:!!(next&mask),...p});
    }
    return true;
  }
  video.addEventListener('contextmenu',e=>e.preventDefault(),{signal});
  video.addEventListener('pointerrawupdate',e=>{
    if (!active()) return;
    if (pointerId!==null && pointerId!==e.pointerId) return;
    if (pointerId===null && e.buttons) return;
    const allowed=isLogin()?1:7;
    // Leave chord button transitions exclusively to pointermove.
    if (pointerId!==null && (e.buttons&allowed)!==buttons) return;
    const p=point(e);
    if (!p) return;
    lastRaw={pointerId:e.pointerId,x:p.x,y:p.y,timeStamp:e.timeStamp};
    scheduleMove(p);
  },{signal});
  video.addEventListener('pointermove',e=>{
    if (!active()) return;
    if (pointerId!==null && pointerId!==e.pointerId) return;
    // The intermediate transitions of a chord arrive as pointermove, not down/up.
    // Never adopt a button that was first pressed outside the image.
    if (pointerId===null && e.buttons) {
      // A new left press while a secondary button is held has no pointerdown.
      if (isLogin() && e.button===0 && (e.buttons&1) && (e.buttons&6)) press(e);
      return;
    }
    const p=point(e);
    if (!p) {
      if (pointerId!==null && !(e.buttons&buttons)) reset();
      return;
    }
    if (pointerId!==null && updateButtons(e.buttons,p)) {
      if (!buttons) releaseCapture();
      return;
    }
    if (lastRaw && lastRaw.pointerId===e.pointerId) {
      if (p.x===lastRaw.x && p.y===lastRaw.y) {
        lastRaw=null;
        return;
      }
      if (Number.isFinite(e.timeStamp) && Number.isFinite(lastRaw.timeStamp) &&
          e.timeStamp<lastRaw.timeStamp) return;
      lastRaw=null;
    }
    scheduleMove(p);
  },{signal});
  function press(e) {
    if (!active()) return;
    if (isLogin() && e.button!==0) return e.preventDefault();
    if (pointerId!==null || !masks[e.button]) return;
    const p=point(e); if (!p) return;
    e.preventDefault();
    video.focus({preventScroll:true});
    try {video.setPointerCapture(e.pointerId);} catch {return;}
    pointerId=e.pointerId;
    updateButtons(masks[e.button],p);
  }
  video.addEventListener('pointerdown',press,{signal});
  video.addEventListener('pointerup',e=>{
    if (pointerId!==e.pointerId || !active()) return;
    if (isLogin() && (e.buttons&1)) return;
    const p=point(e); if (!p) return reset();
    e.preventDefault();
    updateButtons(0,p);
    releaseCapture();
  },{signal});
  function lost(e) {if (pointerId===e.pointerId) reset();}
  video.addEventListener('pointercancel',lost,{signal});
  video.addEventListener('lostpointercapture',lost,{signal});
  video.addEventListener('wheel',e=>{
    e.preventDefault();
    if (!active() || isLogin()) return;
    const p=point(e); if(!p) return;
    const unit=e.deltaMode===1?16:1;
    const x=e.deltaX*(e.deltaMode===2?(video.clientWidth ?? getRect().width):unit);
    const y=e.deltaY*(e.deltaMode===2?(video.clientHeight ?? getRect().height):unit);
    if (!Number.isFinite(x) || !Number.isFinite(y) || (!x && !y)) return;
    // Match the host's per-axis validation limit, including page scrolling.
    const limit=value=>Math.max(-10000,Math.min(10000,value));
    flush();
    send({type:'wheel',dx:limit(x),dy:limit(y),...p});
  },{passive:false,signal});
  function release(code) {
    const wire=keys.get(code);
    if (!keys.delete(code) || (isLogin() && !loginKeys.has(wire))) return;
    flush();
    send({type:'key',code:wire,down:false});
  }
  function releaseChord() {
    // macOS may omit the keyup of normal keys while Command is held.
    for (const code of [...keys.keys()]) if (!/^(Meta|Shift|Alt|Control)(Left|Right)$/.test(code)) release(code);
  }
  function key(e,down) {
    if (!active()) return;
    const code=e.code;
    const source=controllerPlatform(platform,getPlatform);
    const mac=source==='darwin';
    const meta=code==='MetaLeft' || code==='MetaRight';
    const local=localShortcut(source,e);
    if (!local) e.preventDefault();
    if (!code) return;
    // Login sends physical codes. Dropping only the modifier would turn
    // shortcuts into plain text. Still release keys pressed before the chord.
    if (isLogin()) {
      // Command never enters the login key set. Release earlier ordinary
      // presses here because their keyup can be swallowed by macOS. The
      // flag also covers focus changes that hid Command's own keydown.
      if (mac && down && !e.repeat && (e.metaKey || meta)) releaseChord();
      if (!loginKeys.has(code)) return;
      if (!down) return release(code);
      // Both authentication receivers expect distinct physical transitions.
      if (e.metaKey || e.altKey || e.ctrlKey || e.repeat || keys.has(code)) return;
    }
    if (local) {
      if (down && !e.repeat && (code==='KeyF' || source==='win32') && (keys.size || buttons)) reset();
      if (!down) release(code);
      return;
    }
    // A held key can outlive login or focus. Ignore orphan events before
    // Command recovery so they cannot release keys in the new session.
    if ((!down || e.repeat) && !keys.has(code)) return;
    if (meta) {
      if (mac && !down && !e.metaKey) releaseChord();
    } else if (!e.metaKey && (keys.has('MetaLeft') || keys.has('MetaRight'))) {
      // Recover a missing Command/Win release. Windows still delivers the
      // other keys' repeats and releases, even when Win maps to Control.
      if (mac) releaseChord();
      release('MetaLeft'); release('MetaRight');
    }
    if (!down) return release(code);
    if (mac && e.metaKey && !e.repeat && keys.has(code)) release(code);
    flush();
    let wire=keys.get(code);
    if (!wire) {
      const swap=source==='win32' && !isLogin() && swappedModifiers.has(code) &&
        getPeerPlatform?.()==='darwin' && swapCtrlMeta?.()===true;
      wire=swap ? swappedModifiers.get(code) : code;
      keys.set(code,wire);
    }
    send({type:'key',code:wire,down:true});
  }
  video.addEventListener('keydown',e=>key(e,true),{signal});
  video.addEventListener('keyup',e=>key(e,false),{signal});
  video.addEventListener('blur',reset,{signal});
  window.addEventListener('blur',reset,{signal});
  window.addEventListener('pagehide',reset,{signal});
  window.addEventListener('resize',()=>{
    invalidateRect();
    // A fullscreen resize can happen without a blur. Retire the old
    // coordinates, pointer capture and held login keys before the next event.
    if (isLogin() && (keys.size || pointerId!==null || move)) reset();
  },{signal,passive:true});
  window.addEventListener('scroll',invalidateRect,{signal,passive:true});
  if (page) {
    page.addEventListener('visibilitychange',()=>{
      if (page.hidden) reset();
    },{signal});
  }
  return reset;
}
