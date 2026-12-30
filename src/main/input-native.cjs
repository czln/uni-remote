'use strict';
const { t } = require('../shared/i18n-main.mjs');

// Only called in the main process for validated events from the active peer.
function createMac(ffi,loginOwner,outputReady) {
  const cg = ffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics');
  const cf = ffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation');
  const point = ffi.struct({ x: 'double', y: 'double' });
  const pointer = 'void *';
  const mouse = cg.func('CGEventCreateMouseEvent', pointer, [pointer, 'uint32_t', point, 'uint32_t']);
  const key = cg.func('CGEventCreateKeyboardEvent', pointer, [pointer, 'uint16_t', 'bool']);
  const wheel = cg.func('CGEventCreateScrollWheelEvent2', pointer,
    [pointer, 'uint32_t', 'uint32_t', 'int32_t', 'int32_t', 'int32_t']);
  const setFlags = cg.func('CGEventSetFlags', 'void', [pointer, 'uint64_t']);
  const setField = cg.func('CGEventSetIntegerValueField', 'void', [pointer, 'uint32_t', 'int64_t']);
  // Authentication events are addressed only to the native-verified Apple
  // login process. Never fall back to a global event if it is unavailable.
  const post = loginOwner ? cg.func('CGEventPostToPid', 'void', ['int32_t', pointer])
    : cg.func('CGEventPost', 'void', ['uint32_t', pointer]);
  const release = cf.func('CFRelease', 'void', [pointer]);

  function emit(event, flags, field, value) {
    if (!event) throw new Error(t('main.inputNative.macCreateFailed'));
    try {
      setFlags(event, flags);
      if (field !== undefined) setField(event, field, value);
      if (loginOwner) {
        const pid=loginOwner();
        if (!Number.isSafeInteger(pid) || pid<2 || pid>0x7fffffff) return;
        if (outputReady?.()!==true) throw Error(t('main.inputNative.outputPaused'));
        post(pid,event);
      } else {
        if (outputReady?.()!==true) throw Error(t('main.inputNative.outputPaused'));
        post(0,event); // kCGHIDEventTap
      }
    } finally {
      release(event);
    }
  }

  // Each row gives CoreGraphics' button index, down, up and drag event types.
  const buttons = [[0, 1, 2, 6], [2, 25, 26, 27], [1, 3, 4, 7]];
  let click;
  return {
    position({ x, y }, bounds) {
      // CoreGraphics wants global points, not Retina backing-store pixels.
      return {
        x: bounds.x + Math.min(bounds.width - 1, Math.floor(x * bounds.width)),
        y: bounds.y + Math.min(bounds.height - 1, Math.floor(y * bounds.height))
      };
    },
    move(p, pressed, flags) {
      const b = buttons[pressed];
      emit(mouse(null, b ? b[3] : 5, p, b ? b[0] : 0), flags);
    },
    button(index, down, p, flags) {
      const [button, press, lift] = buttons[index];
      if (down) {
        const now = performance.now();
        const multiple = click && click.index === index && now - click.time < 450 &&
          Math.hypot(click.p.x - p.x, click.p.y - p.y) <= 4;
        click = { index, time: now, p, count: multiple ? Math.min(3, click.count + 1) : 1 };
      }
      emit(mouse(null, down ? press : lift, p, button), flags, 1, click?.index === index ? click.count : 1);
    },
    key(code, down, flags, repeat) {
      emit(key(null, code.mac, down), flags, 8, repeat ? 1 : 0);
    },
    wheel(dx, dy, flags) {
      emit(wheel(null, 0, 2, -dy, -dx, 0), flags);
    },
    reset() { click = undefined; }
  };
}

const ERROR_SUCCESS = 0;
const ERROR_ACCESS_DENIED = 5;
const GA_ROOT = 2;
const WM_NCHITTEST = 0x0084;
const WM_GETTITLEBARINFOEX = 0x033f;
const TITLEBARINFOEX_SIZE = 140;
const STATE_SYSTEM_UNAVAILABLE = 0x00000001;
const STATE_SYSTEM_INVISIBLE = 0x00008000;
const STATE_SYSTEM_OFFSCREEN = 0x00010000;
const HTCAPTION = 2;
const HTMINBUTTON = 8;
const HTMAXBUTTON = 9;
const HTLEFT = 10;
const HTRIGHT = 11;
const HTTOP = 12;
const HTTOPLEFT = 13;
const HTTOPRIGHT = 14;
const HTBOTTOM = 15;
const HTBOTTOMLEFT = 16;
const HTBOTTOMRIGHT = 17;
const HTCLOSE = 20;
const CAPTION_BUTTONS = [
  [2, HTMINBUTTON],
  [3, HTMAXBUTTON],
  [5, HTCLOSE],
];
const SWP_NOSIZE = 0x0001;
const SWP_NOZORDER = 0x0004;
const SWP_NOACTIVATE = 0x0010;
const SM_CXSCREEN = 0;
const SM_CYSCREEN = 1;
const MONITOR_DEFAULTTOPRIMARY = 1;
const MONITORINFO_SIZE = 40;
const WIN_SCAN_ALT_LEFT = 56;
const WIN_SCAN_ALT_RIGHT = 0xe038;
const WIN_SCAN_SPACE = 57;
const WIN_SCAN_F10 = 68;
const DEFAULT_MIN_WIDTH = 840;
const DEFAULT_MIN_HEIGHT = 560;
const CAPTION_DBLCLICK_MS = 450;
const CAPTION_DBLCLICK_PX = 8;
const MAXIMIZED_DRAG_THRESHOLD_PX = 6;

function parseHwnd(h) {
  if (typeof h === 'bigint') return h > 0n ? h : 0n;
  if (typeof h === 'number') return Number.isSafeInteger(h) && h > 0 ? BigInt(h) : 0n;
  if (Buffer.isBuffer(h)) {
    if (h.length >= 8) return h.readBigUInt64LE(0);
    if (h.length >= 4) return BigInt(h.readUInt32LE(0));
  }
  return 0n;
}

function toHwnd(v) {
  if (typeof v === 'bigint') return v > 0n ? v : 0n;
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return BigInt(Math.trunc(v));
  return 0n;
}

function packPointU64(x, y) {
  return BigInt((x | 0) >>> 0) | (BigInt((y | 0) >>> 0) << 32n);
}

function packLParam(x, y) {
  return (((y & 0xffff) << 16) | (x & 0xffff)) | 0;
}

function createWindowsService(nativeVideo) {
  let closed = false;
  const buttons = [[2, 4], [32, 64], [8, 16]];
  function send(kind, p1, p2, p3, flags) {
    if (closed) throw new Error(t('main.inputNative.winRejected'));
    const res = nativeVideo.winInputSend(kind, p1 | 0, p2 | 0, p3 | 0, flags >>> 0);
    if (res === 1) return true;
    if (res === 0) return false;
    throw new Error(t('main.inputNative.winRejected'));
  }
  function mouse(flags, data, p) {
    let dx = 0;
    let dy = 0;
    if (p) {
      dx = p.x | 0;
      dy = p.y | 0;
      flags |= 0x8001; // MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_MOVE
    }
    return send(1, dx, dy, data | 0, flags >>> 0);
  }
  return {
    serviceInput: true,
    desktop() {
      if (nativeVideo.loginInputOnly===true) {
        if (nativeVideo.winLoginAvailable()!==true) throw new Error(t('main.inputNative.winRejected'));
        return 2;
      }
      const state = nativeVideo.winDesktopState?.(null) ?? 0;
      if (state === 1) return null; // Transient denial during a UAC transition.
      if (state !== 0 && state !== 3) throw new Error(t('main.inputNative.winRejected'));
      return state;
    },
    position({ x, y }) {
      return {
        x: Math.round(x * 65535),
        y: Math.round(y * 65535),
      };
    },
    move(p) {
      return mouse(0, 0, p);
    },
    button(index, down, p) {
      return mouse(buttons[index][down ? 0 : 1], 0, p);
    },
    key(code, down) {
      const scan = code.win;
      const extended = scan > 255 ? 1 : 0;
      const flags = (8 | extended | (down ? 0 : 2)) >>> 0; // SCANCODE | EXTENDEDKEY | KEYUP
      return send(2, 0, scan & 255, 0, flags);
    },
    wheel(dx, dy) {
      let ok = true;
      if (dy) ok = mouse(0x0800, -Math.round(dy * 1.2)) && ok;
      if (dx) ok = mouse(0x1000, Math.round(dx * 1.2)) && ok;
      return ok;
    },
    reset() {},
    shutdown() {
      if (closed) return;
      closed = true;
      try { nativeVideo.winInputShutdown?.(); } catch {}
    },
  };
}

function createWindows(ffi, {
  getLastError: customGetLastError,
  setLastError: customSetLastError,
  ownWindow,
  serviceHost = false,
  nativeVideo,
  now = () => performance.now(),
} = {}) {
  // In Windows SYSTEM service mode, Electron's main thread owns hidden Chromium
  // windows so SetThreadDesktop(Winlogon) would fail with ERROR_BUSY (170).
  // Route input to the dedicated windowless InputWin thread in UniVideo.dll.
  if (serviceHost === true &&
      typeof nativeVideo?.winInputInit === 'function' &&
      typeof nativeVideo?.winInputSend === 'function' &&
      nativeVideo.winInputInit() === true) {
    return createWindowsService(nativeVideo);
  }
  if (nativeVideo?.loginInputOnly===true) throw Error(t('main.inputNative.winRejected'));
  const loader = ffi || require('koffi');
  const user = loader.load('user32.dll');
  const send = user.func('SendInput', 'uint32_t', ['uint32_t', 'void *', 'int32_t']);
  let kernel = null;
  let getLastError = typeof customGetLastError === 'function' ? customGetLastError : null;
  let setLastError = typeof customSetLastError === 'function' ? customSetLastError : null;
  if (!getLastError || !setLastError) {
    try {
      kernel = loader.load('kernel32.dll');
    } catch { /* Mocked FFI fixtures may only stub user32/SendInput. */ }
  }
  if (!getLastError && kernel) {
    try { getLastError = kernel.func('GetLastError', 'uint32_t', []); } catch {}
  }
  if (!setLastError && kernel) {
    try { setLastError = kernel.func('SetLastError', 'void', ['uint32_t']); } catch {}
  }

  // Own-window non-client interceptor bindings. On Windows, Electron's main UI
  // thread runs both BrowserWindow's WndProc and Node.js/libuv; letting remote
  // SendInput click our own non-client chrome (Minimize/Maximize/Close/caption/
  // resize border/system menu) enters a synchronous DefWindowProc modal loop
  // that freezes Node.js so pointerup and heartbeat pongs can never be read.
  const ownHwnd = parseHwnd(ownWindow?.hwnd);
  const bindUser = (name, ret, args) => {
    try { return user.func(name, ret, args); } catch { return null; }
  };
  // Win64 x64 (and x86 __stdcall) pass 8-byte POINT { int32 x; int32 y; } by
  // value with identical register/stack layout to uint64_t (x low32, y high32).
  const windowFromPoint = ownHwnd ? bindUser('WindowFromPoint', 'uintptr_t', ['uint64_t']) : null;
  const getAncestor = ownHwnd ? bindUser('GetAncestor', 'uintptr_t', ['uintptr_t', 'uint32_t']) : null;
  const getForegroundWindow = ownHwnd ? bindUser('GetForegroundWindow', 'uintptr_t', []) : null;
  const getCursorPos = ownHwnd ? bindUser('GetCursorPos', 'int', ['void *']) : null;
  const sendMessageW = ownHwnd ? bindUser('SendMessageW', 'intptr_t', ['uintptr_t', 'uint32_t', 'uintptr_t', 'intptr_t']) : null;
  const sendMessageWPtr = ownHwnd ? bindUser('SendMessageW', 'intptr_t', ['uintptr_t', 'uint32_t', 'uintptr_t', 'void *']) : null;
  const getWindowRect = ownHwnd ? bindUser('GetWindowRect', 'int', ['uintptr_t', 'void *']) : null;
  const setWindowPos = ownHwnd ? bindUser('SetWindowPos', 'int', ['uintptr_t', 'uintptr_t', 'int', 'int', 'int', 'int', 'uint32_t']) : null;
  const getSystemMetrics = ownHwnd ? bindUser('GetSystemMetrics', 'int', ['int']) : null;
  const monitorFromPoint = ownHwnd ? bindUser('MonitorFromPoint', 'uintptr_t', ['uint64_t', 'uint32_t']) : null;
  const getMonitorInfoW = ownHwnd ? bindUser('GetMonitorInfoW', 'int', ['uintptr_t', 'void *']) : null;
  const getDpiForWindow = ownHwnd ? bindUser('GetDpiForWindow', 'uint32_t', ['uintptr_t']) : null;

  let lastPhysX = null;
  let lastPhysY = null;
  let lastScale = 1;
  let ncCapture = null;
  let lastCaptionClick = null;
  const ncSwallowed = new Set();
  const swallowedKeys = new Set();
  const heldAlt = new Set();

  function isOwnAlive() {
    return ownHwnd > 0n && ownWindow?.isDestroyed?.() !== true;
  }

  function screenSize(bounds, display) {
    if (monitorFromPoint && getMonitorInfoW) {
      try {
        const mon = toHwnd(monitorFromPoint(packPointU64(0, 0), MONITOR_DEFAULTTOPRIMARY));
        if (mon) {
          const info = Buffer.alloc(MONITORINFO_SIZE);
          info.writeUInt32LE(MONITORINFO_SIZE, 0);
          if (getMonitorInfoW(mon, info)) {
            const width = info.readInt32LE(12) - info.readInt32LE(4);
            const height = info.readInt32LE(16) - info.readInt32LE(8);
            if (width > 0 && height > 0) return { width, height };
          }
        }
      } catch {}
    }
    if (getSystemMetrics) {
      try {
        const width = getSystemMetrics(SM_CXSCREEN);
        const height = getSystemMetrics(SM_CYSCREEN);
        if (width > 0 && height > 0) return { width, height };
      } catch {}
    }
    if (bounds && bounds.width > 0 && bounds.height > 0) {
      const scale = display?.scaleFactor > 0 ? display.scaleFactor : 1;
      return {
        width: Math.max(1, Math.round(bounds.width * scale)),
        height: Math.max(1, Math.round(bounds.height * scale)),
      };
    }
    return null;
  }

  function resolvePhys(p) {
    if (p && Number.isFinite(p.px) && Number.isFinite(p.py)) {
      lastPhysX = p.px;
      lastPhysY = p.py;
      return { x: p.px, y: p.py };
    }
    if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) {
      const size = screenSize();
      if (size) {
        const x = Math.min(size.width - 1, Math.max(0, Math.round((p.x / 65535) * (size.width - 1))));
        const y = Math.min(size.height - 1, Math.max(0, Math.round((p.y / 65535) * (size.height - 1))));
        lastPhysX = x;
        lastPhysY = y;
        return { x, y };
      }
    }
    if (lastPhysX !== null && lastPhysY !== null) {
      return { x: lastPhysX, y: lastPhysY };
    }
    if (getCursorPos) {
      try {
        const pt = Buffer.alloc(8);
        if (getCursorPos(pt)) {
          const x = pt.readInt32LE(0);
          const y = pt.readInt32LE(4);
          lastPhysX = x;
          lastPhysY = y;
          return { x, y };
        }
      } catch {}
    }
    return null;
  }

  // On Windows 10/11 with DWM, SendMessageW(hwnd, WM_NCHITTEST) reports legacy
  // narrow SM_CXSIZE button hitboxes (missing ~70% of visual Minimize and
  // shifting Maximize/Close bounds). WM_GETTITLEBARINFOEX returns the exact
  // physical DWM caption button screen rects in both normal and maximized states.
  function hitOwnCaptionButton(x, y) {
    if (!sendMessageWPtr) return { available: false, hit: 0 };
    const tbi = Buffer.alloc(TITLEBARINFOEX_SIZE);
    tbi.writeUInt32LE(TITLEBARINFOEX_SIZE, 0);
    try {
      sendMessageWPtr(ownHwnd, WM_GETTITLEBARINFOEX, 0n, tbi);
    } catch {
      return { available: false, hit: 0 };
    }
    let available = false;
    for (const [idx, code] of CAPTION_BUTTONS) {
      const state = tbi.readUInt32LE(20 + idx * 4);
      if (state & (STATE_SYSTEM_INVISIBLE | STATE_SYSTEM_OFFSCREEN)) continue;
      const rectOff = 44 + idx * 16;
      const left = tbi.readInt32LE(rectOff);
      const top = tbi.readInt32LE(rectOff + 4);
      const right = tbi.readInt32LE(rectOff + 8);
      const bottom = tbi.readInt32LE(rectOff + 12);
      if (right <= left || bottom <= top) continue;
      available = true;
      if (state & STATE_SYSTEM_UNAVAILABLE) continue;
      if (x >= left && x < right && y >= top && y < bottom) {
        return { available: true, hit: code };
      }
    }
    return { available, hit: 0 };
  }

  function hitOwnNonClient(x, y) {
    if (!isOwnAlive() || !windowFromPoint || !sendMessageW) return 0;
    let ptHwnd = 0n;
    try { ptHwnd = toHwnd(windowFromPoint(packPointU64(x, y))); } catch { return 0; }
    if (!ptHwnd) return 0;
    let root = ptHwnd;
    if (getAncestor) {
      try {
        const anc = toHwnd(getAncestor(ptHwnd, GA_ROOT));
        if (anc) root = anc;
      } catch {}
    }
    if (root !== ownHwnd) return 0;
    let ht = 0;
    try { ht = Number(sendMessageW(ownHwnd, WM_NCHITTEST, 0n, packLParam(x, y))); } catch { return 0; }
    if (ht < 2) return 0;
    const btn = hitOwnCaptionButton(x, y);
    if (btn.available) {
      if (btn.hit) return btn.hit;
      if (ht === HTMINBUTTON || ht === HTMAXBUTTON || ht === HTCLOSE) return HTCAPTION;
    }
    return ht;
  }

  function getOwnRect() {
    if (!isOwnAlive() || !getWindowRect) return null;
    try {
      const buf = Buffer.alloc(16);
      if (!getWindowRect(ownHwnd, buf)) return null;
      return {
        left: buf.readInt32LE(0),
        top: buf.readInt32LE(4),
        right: buf.readInt32LE(8),
        bottom: buf.readInt32LE(12),
      };
    } catch { return null; }
  }

  function ownScale() {
    if (isOwnAlive() && getDpiForWindow) {
      try {
        const dpi = Number(getDpiForWindow(ownHwnd));
        if (Number.isFinite(dpi) && dpi >= 96) return dpi / 96;
      } catch {}
    }
    return lastScale > 0 ? lastScale : 1;
  }

  function isOwnForeground() {
    if (!isOwnAlive() || !getForegroundWindow) return false;
    try { return toHwnd(getForegroundWindow()) === ownHwnd; } catch { return false; }
  }

  function updateNcDrag(x, y) {
    if (!ncCapture || !isOwnAlive() || !setWindowPos) return;
    const dx = x - ncCapture.startX;
    const dy = y - ncCapture.startY;
    if (ncCapture.hit === HTCAPTION) {
      if (ncCapture.wasMaximized && !ncCapture.unmaximized) {
        if (Math.hypot(dx, dy) <= MAXIMIZED_DRAG_THRESHOLD_PX) return;
        const oldRect = ncCapture.rect;
        const oldW = Math.max(1, oldRect ? oldRect.right - oldRect.left : 1);
        const ratio = oldRect
          ? Math.min(0.95, Math.max(0.05, (ncCapture.startX - oldRect.left) / oldW))
          : 0.5;
        try { ownWindow.unmaximize?.(); } catch {}
        const restored = getOwnRect();
        const newW = restored ? restored.right - restored.left : oldW;
        const newH = restored ? restored.bottom - restored.top : (oldRect ? oldRect.bottom - oldRect.top : 0);
        const newLeft = Math.round(x - ratio * newW);
        const newTop = Math.max(0, y - Math.round(16 * ownScale()));
        ncCapture.unmaximized = true;
        ncCapture.startX = x;
        ncCapture.startY = y;
        ncCapture.rect = { left: newLeft, top: newTop, right: newLeft + newW, bottom: newTop + newH };
        lastCaptionClick = null;
        try { setWindowPos(ownHwnd, 0n, newLeft, newTop, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE); } catch {}
        return;
      }
      if (!ncCapture.rect) return;
      if (Math.hypot(dx, dy) >= CAPTION_DBLCLICK_PX) lastCaptionClick = null;
      const newLeft = ncCapture.rect.left + dx;
      const newTop = ncCapture.rect.top + dy;
      try { setWindowPos(ownHwnd, 0n, newLeft, newTop, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE); } catch {}
      return;
    }
    if (ncCapture.hit >= HTLEFT && ncCapture.hit <= HTBOTTOMRIGHT && ncCapture.rect && !ncCapture.wasMaximized) {
      const scale = ownScale();
      const minW = Math.max(1, Math.round((ownWindow?.minWidth || DEFAULT_MIN_WIDTH) * scale));
      const minH = Math.max(1, Math.round((ownWindow?.minHeight || DEFAULT_MIN_HEIGHT) * scale));
      let { left, top, right, bottom } = ncCapture.rect;
      const hit = ncCapture.hit;
      if (hit === HTLEFT || hit === HTTOPLEFT || hit === HTBOTTOMLEFT) {
        left = Math.min(right - minW, left + dx);
      }
      if (hit === HTRIGHT || hit === HTTOPRIGHT || hit === HTBOTTOMRIGHT) {
        right = Math.max(left + minW, right + dx);
      }
      if (hit === HTTOP || hit === HTTOPLEFT || hit === HTTOPRIGHT) {
        top = Math.min(bottom - minH, top + dy);
      }
      if (hit === HTBOTTOM || hit === HTBOTTOMLEFT || hit === HTBOTTOMRIGHT) {
        bottom = Math.max(top + minH, bottom + dy);
      }
      try { setWindowPos(ownHwnd, 0n, left, top, right - left, bottom - top, SWP_NOZORDER | SWP_NOACTIVATE); } catch {}
    }
  }

  function cancelOwnWindow() {
    const canceledButtons = new Set(ncSwallowed);
    if (ncCapture) canceledButtons.add(0);
    const canceledKeys = new Set(swallowedKeys);
    ncCapture = null;
    ncSwallowed.clear();
    swallowedKeys.clear();
    heldAlt.clear();
    lastCaptionClick = null;
    return { buttons: canceledButtons, keys: canceledKeys };
  }

  // INPUT has a DWORD type and an aligned union of MOUSEINPUT/KEYBDINPUT.
  // Zero-filled padding and dwExtraInfo are required on both architectures.
  const wide = loader.sizeof('void *') === 8;
  const offset = wide ? 8 : 4;
  const size = wide ? 40 : 28;
  function emit(input) {
    if (setLastError) {
      try { setLastError(0); } catch {}
    }
    if (send(1, input, size) === 1) return true;
    // UIPI (elevated foreground window) returns 0 without setting LastError
    // (0 after SetLastError(0)); secure desktop / UAC returns
    // ERROR_ACCESS_DENIED (5). Treat both as a non-fatal drop so a single
    // elevated window never tears down the remote desktop session.
    if (getLastError) {
      let err = -1;
      try { err = getLastError(); } catch { err = -1; }
      if (err === ERROR_SUCCESS || err === ERROR_ACCESS_DENIED) return false;
    }
    throw new Error(t('main.inputNative.winRejected'));
  }
  function mouse(flags, data, p) {
    const input = Buffer.alloc(size);
    if (p) {
      input.writeInt32LE(p.x, offset);
      input.writeInt32LE(p.y, offset + 4);
      flags |= 0x8001; // ABSOLUTE | MOVE. Without VIRTUALDESK the OS targets
                       // the primary screen directly, even with mixed DPI.
    }
    input.writeInt32LE(data, offset + 8);
    input.writeUInt32LE(flags, offset + 12);
    return emit(input);
  }
  const buttons = [[2, 4], [32, 64], [8, 16]];
  return {
    position({ x, y }, bounds, display) {
      if (display?.scaleFactor > 0) lastScale = display.scaleFactor;
      const ax = Math.round(x * 65535);
      const ay = Math.round(y * 65535);
      const size = ownHwnd ? screenSize(bounds, display) : null;
      if (!size) return { x: ax, y: ay };
      const px = Math.min(size.width - 1, Math.max(0, Math.round(x * (size.width - 1))));
      const py = Math.min(size.height - 1, Math.max(0, Math.round(y * (size.height - 1))));
      return { x: ax, y: ay, px, py };
    },
    move(p) {
      const phys = ownHwnd ? resolvePhys(p) : null;
      const moved = mouse(0, 0, p);
      if (phys && ncCapture) {
        updateNcDrag(phys.x, phys.y);
        return true;
      }
      return moved;
    },
    button(index, down, p) {
      if (ownHwnd) {
        const phys = resolvePhys(p);
        if (down) {
          const ht = phys ? hitOwnNonClient(phys.x, phys.y) : 0;
          if (ht >= 2) {
            if (index === 0) {
              const t = now();
              if (ht === HTCAPTION && lastCaptionClick &&
                  t - lastCaptionClick.time < CAPTION_DBLCLICK_MS &&
                  Math.hypot(phys.x - lastCaptionClick.x, phys.y - lastCaptionClick.y) < CAPTION_DBLCLICK_PX) {
                lastCaptionClick = null;
                ncCapture = null;
                ncSwallowed.add(0);
                try { ownWindow.toggleMaximize?.(); } catch {}
                return true;
              }
              lastCaptionClick = ht === HTCAPTION ? { time: t, x: phys.x, y: phys.y } : null;
              ncCapture = {
                hit: ht,
                startX: phys.x,
                startY: phys.y,
                rect: getOwnRect(),
                wasMaximized: ownWindow?.isMaximized?.() === true,
                unmaximized: false,
              };
              try { ownWindow.focus?.(); } catch {}
              return true;
            }
            ncSwallowed.add(index);
            return true;
          }
          lastCaptionClick = null;
        } else {
          if (ncSwallowed.delete(index)) return true;
          if (index === 0 && ncCapture) {
            const cap = ncCapture;
            ncCapture = null;
            const endHt = phys ? hitOwnNonClient(phys.x, phys.y) : 0;
            if (cap.hit === HTMINBUTTON && endHt === HTMINBUTTON) {
              try { ownWindow.minimize?.(); } catch {}
            } else if (cap.hit === HTMAXBUTTON && endHt === HTMAXBUTTON) {
              try { ownWindow.toggleMaximize?.(); } catch {}
            } else if (cap.hit === HTCLOSE && endHt === HTCLOSE) {
              try { ownWindow.close?.(); } catch {}
            }
            return true;
          }
        }
      }
      return mouse(buttons[index][down ? 0 : 1], 0, p);
    },
    key(code, down) {
      const scan = code.win;
      if (ownHwnd) {
        if (!down && swallowedKeys.delete(scan)) return true;
        if (down && swallowedKeys.has(scan)) return true;
        if (down && isOwnForeground() &&
            (scan === WIN_SCAN_F10 || (scan === WIN_SCAN_SPACE && heldAlt.size > 0))) {
          swallowedKeys.add(scan);
          return true;
        }
      }
      const input = Buffer.alloc(size);
      input.writeUInt32LE(1, 0); // INPUT_KEYBOARD
      input.writeUInt16LE(scan & 255, offset + 2);
      const extended = scan > 255 ? 1 : 0;
      input.writeUInt32LE(8 | extended | (down ? 0 : 2), offset + 4); // SCANCODE | EXTENDEDKEY | KEYUP
      const accepted = emit(input);
      if (ownHwnd && (scan === WIN_SCAN_ALT_LEFT || scan === WIN_SCAN_ALT_RIGHT)) {
        if (down) { if (accepted) heldAlt.add(scan); }
        else heldAlt.delete(scan);
      }
      return accepted;
    },
    wheel(dx, dy) {
      // Chromium's conventional 100 CSS-pixel detent maps to WHEEL_DELTA.
      let ok = true;
      if (dy) ok = mouse(0x0800, -Math.round(dy * 1.2)) && ok;
      if (dx) ok = mouse(0x1000, Math.round(dx * 1.2)) && ok;
      return ok;
    },
    cancelOwnWindow,
    reset() { cancelOwnWindow(); }
  };
}

module.exports = { createMac, createWindows };
