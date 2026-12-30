'use strict';

const { createMac, createWindows } = require('./input-native.cjs');
const { t } = require('../shared/i18n-main.mjs');

// DOM KeyboardEvent.code => macOS virtual key, Windows Set 1 scan code (E0 for
// extended keys), optional CGEvent modifier mask. Never accept raw OS codes.
const keys = new Map();
function row(names, mac, win, mask = 0) {
  names.split(' ').forEach((name, i) => keys.set(name, { mac: mac[i], win: win[i], mask }));
}
row('Escape', [53], [1]);
row('F1 F2 F3 F4 F5 F6 F7 F8 F9 F10 F11 F12',
  [122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111],
  [59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 87, 88]);
row('Backquote Digit1 Digit2 Digit3 Digit4 Digit5 Digit6 Digit7 Digit8 Digit9 Digit0 Minus Equal Backspace',
  [50, 18, 19, 20, 21, 23, 22, 26, 28, 25, 29, 27, 24, 51],
  [41, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
row('Tab KeyQ KeyW KeyE KeyR KeyT KeyY KeyU KeyI KeyO KeyP BracketLeft BracketRight Backslash',
  [48, 12, 13, 14, 15, 17, 16, 32, 34, 31, 35, 33, 30, 42],
  [15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 43]);
row('KeyA KeyS KeyD KeyF KeyG KeyH KeyJ KeyK KeyL Semicolon Quote Enter',
  [0, 1, 2, 3, 5, 4, 38, 40, 37, 41, 39, 36],
  [30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 28]);
row('IntlBackslash KeyZ KeyX KeyC KeyV KeyB KeyN KeyM Comma Period Slash Space',
  [10, 6, 7, 8, 9, 11, 45, 46, 43, 47, 44, 49],
  [86, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 57]);
row('ShiftLeft ShiftRight', [56, 60], [42, 54], 1 << 17);
row('ControlLeft ControlRight', [59, 62], [29, 0xe01d], 1 << 18);
row('AltLeft AltRight', [58, 61], [56, 0xe038], 1 << 19);
row('MetaLeft MetaRight', [55, 54], [0xe05b, 0xe05c], 1 << 20);
row('ArrowLeft ArrowRight ArrowDown ArrowUp Home End PageUp PageDown Delete Insert',
  [123, 124, 125, 126, 115, 119, 116, 121, 117, 114],
  [0xe04b, 0xe04d, 0xe050, 0xe048, 0xe047, 0xe04f, 0xe049, 0xe051, 0xe053, 0xe052]);
row('Numpad0 Numpad1 Numpad2 Numpad3 Numpad4 Numpad5 Numpad6 Numpad7 Numpad8 Numpad9',
  [82, 83, 84, 85, 86, 87, 88, 89, 91, 92], [82, 79, 80, 81, 75, 76, 77, 71, 72, 73]);
row('NumpadDecimal NumpadDivide NumpadMultiply NumpadSubtract NumpadAdd NumpadEnter',
  [65, 75, 67, 78, 69, 76], [83, 0xe035, 55, 74, 78, 0xe01c]);
row('CapsLock PrintScreen Pause ContextMenu',
  [57, 105, 113, 110], [58, 0xe037, 69, 0xe05d]);

const shapes = new Map([
  ['key', ['code', 'down']], ['reset', []], ['move', ['x', 'y']],
  ['button', ['x', 'y', 'button', 'down']], ['wheel', ['x', 'y', 'dx', 'dy']]
]);
const unit = n => Number.isFinite(n) && n >= 0 && n <= 1;
const delta = n => Number.isFinite(n) && Math.abs(n) <= 10000;
function valid(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event) || !Object.hasOwn(event, 'type')) return false;
  const fields = shapes.get(event.type);
  if (!fields || Object.keys(event).length !== fields.length + 1 ||
      !fields.every(k => Object.hasOwn(event, k))) return false;
  if (event.type === 'reset') return true;
  if (event.type === 'key') return keys.has(event.code) && typeof event.down === 'boolean';
  if (!unit(event.x) || !unit(event.y)) return false;
  if (event.type === 'button') return [0, 1, 2].includes(event.button) && typeof event.down === 'boolean';
  return event.type !== 'wheel' || (delta(event.dx) && delta(event.dy));
}

function createInput(screen, { displayId, platform = process.platform, ffi, loginOwner, authorize, loginSurface, getDisplay, outputReady, ownWindow, serviceHost = false, nativeVideo, now = () => performance.now() } = {}) {
  if (platform==='darwin' && typeof outputReady!=='function') throw Error(t('main.input.cannotVerifyDisplay'));
  if (loginSurface && (platform!=='darwin' || typeof loginOwner!=='function' ||
      displayId!==0 || loginSurface.id!==0 || typeof authorize!=='function')) throw Error(t('main.input.loginWindowUnavailable'));
  let frozen=false;
  let turn;
  // Latch the first unsafe sample for this session. A later disconnect
  // retry must not replay key releases into a newly active console.
  function canPost() {
    if (frozen) return false;
    if (outputReady) {
      try {frozen=outputReady(turn)!==true;} catch {frozen=true;}
    }
    return !frozen;
  }
  const native = platform === 'darwin'
    ? createMac(ffi || require('koffi'), loginOwner, canPost)
    : platform === 'win32'
      ? createWindows(ffi, { ownWindow, serviceHost, nativeVideo })
      : null;
  if (!native) throw new Error(t('main.input.unsupportedPlatform'));
  // Remember where a press succeeded. SYSTEM may follow a UAC transition
  // without ending the session. An up rejected on one desktop must never
  // be replayed on the other, even if the same button is used there.
  const held = new Map();
  const buttons = new Map();
  const pending = new Map();
  const desktop = () => native.desktop ? native.desktop() : 0;
  // If the desktop switched while the worker accepted a press, the pre-send
  // sample cannot identify its owner. InputWin checks the actual desktop
  // against the successful press before any release is delivered.
  const workerOwned = Symbol('worker-owned press');
  const pressOwner = before => native.serviceInput && desktop() !== before ? workerOwned : before;
  const onDesktop = (owner, active) => active !== null && (owner === active || owner === workerOwned);
  const waitingForUp = (control, active) =>
    pending.get(active)?.has(control) || pending.get(workerOwned)?.has(control);
  let point;
  let dx = 0, dy = 0;

  function modifiers(except) {
    let bits = 0;
    for (const key of held.keys()) if (key !== except) bits |= key.mask;
    return bits;
  }

  function deferUp(control, owner) {
    if (!pending.has(owner)) pending.set(owner, new Map());
    pending.get(owner).set(control, 0);
  }

  // At most one pass per authorized turn. No timer or callback can outlive
  // the session. A delayed mouse-up must not move the cursor back in time.
  function retryUps(force = false) {
    if (!pending.size) return true;
    const active = desktop();
    if (active === null) return false;
    const time = now();
    let failure;
    for (const [owner, controls] of pending) {
      if (!onDesktop(owner, active)) continue;
      for (const [control, retryAt] of controls) {
        if (!force && time < retryAt) continue;
        try {
          const accepted = typeof control === 'number'
            ? native.button(control, false, undefined, 0)
            : native.key(control, false, 0, false);
          if (accepted !== false) controls.delete(control);
          else controls.set(control, time + 100);
        } catch (error) { failure ??= error; }
      }
      if (!controls.size) pending.delete(owner);
    }
    if (failure) throw failure;
    // A refused up only prevents the same control being pressed again.
    return true;
  }

  function setKey(key, down) {
    const repeat = held.has(key);
    if (!repeat && !down) return true;
    const active = desktop();
    if (down && (active === null || waitingForUp(key, active) || (repeat && held.get(key) !== active))) return false;
    if (repeat && down && key.mask) return true;
    const accepted = (down || onDesktop(held.get(key), active)) &&
      native.key(key, down, down ? modifiers() | key.mask : modifiers(key), down && repeat) !== false;
    if (down) {
      if (accepted) held.set(key, pressOwner(active));
    } else {
      if (!accepted) deferUp(key, held.get(key));
      held.delete(key);
    }
    return accepted;
  }

  function setButton(button, down) {
    if (buttons.has(button) === down) return true;
    const active = desktop();
    if (down && (active === null || waitingForUp(button, active))) return false;
    const accepted = (down || onDesktop(buttons.get(button), active)) &&
      native.button(button, down, point, modifiers()) !== false;
    if (down) {
      if (accepted) buttons.set(button, pressOwner(active));
    } else {
      if (!accepted) deferUp(button, buttons.get(button));
      buttons.delete(button);
    }
    return accepted;
  }

  function releaseAll(softReset = false) {
    const canceled = native.cancelOwnWindow?.();
    if (canceled) {
      for (const button of canceled.buttons) buttons.delete(button);
      for (const key of held.keys()) if (canceled.keys.has(key.win)) held.delete(key);
    }
    // Button up and modifier changes can wake a sleeping output, too.
    if (!canPost()) {
      buttons.clear();held.clear();pending.clear();point=undefined;dx=dy=0;
      native.reset();
      return true;
    }
    // Use the last known target even if a monitor was just removed. Try all
    // releases on disconnect regardless of any single native failure.
    let ok = true;
    try { retryUps(true); } catch { ok = false; }
    for (const button of buttons.keys()) {
      try { setButton(button, false); } catch { ok = false; }
    }
    for (const key of [...held.keys()].reverse()) {
      try { setKey(key, false); } catch { ok = false; }
    }
    // Successful releases already removed themselves. Keep only failed ones,
    // including the last mouse position, for the bounded disconnect retry.
    if (!buttons.size) point = undefined;
    dx = dy = 0;
    native.reset();
    // A live reset must tolerate UIPI. At disconnect, report unresolved
    // releases to the controller so it can run its bounded final retry.
    return ok && (softReset || !pending.size);
  }

  function handle(event) {
    if (!valid(event)) return false;
    if (event.type === 'reset') return releaseAll(true);
    if (frozen) throw Error(t('main.inputNative.outputPaused'));
    const currentTurn = {};
    turn = currentTurn;
    try {
      if (authorize && !authorize(currentTurn)) throw Error(t('main.input.systemStateChanged'));
      if (loginOwner || nativeVideo?.loginInputOnly===true) {
        if (event.type==='wheel' || (event.type==='button' && event.button!==0)) return false;
        if (event.type==='key' && /^(Control|Alt|Meta|F\d|Page|Home|End|Insert|CapsLock|PrintScreen|Pause|ContextMenu)/.test(event.code)) return false;
        if (event.type==='key' && event.down && held.has(keys.get(event.code))) return false;
        if (loginOwner && !(loginOwner()>1)) throw Error(t('main.input.loginUiExpired'));
      }
      // A hot-plug may change the primary monitor between environment checks.
      // Only reset/release is still safe before a new capture is negotiated.
      // Only a locally bound display lease or a verified login window
      // can supply non-primary coordinates. Never substitute a primary
      // when the lease has disappeared or changed.
      const display = loginSurface || (getDisplay ? getDisplay() : screen.getPrimaryDisplay());
      if (!display || display.id === -1 || !(display.bounds?.width > 0 && display.bounds.height > 0)) {
        throw new Error(t('main.input.primaryUnavailable'));
      }
      if (displayId !== undefined && display.id !== displayId) {
        throw new Error(t('main.input.primaryChanged'));
      }
      currentTurn.display = display;
      // The Windows worker checks its OS desktop, while this layer knows
      // which display bounds the viewer is actually seeing.
      if ((platform==='win32' || pending.size) && !canPost()) throw Error(t('main.inputNative.outputPaused'));
      if (pending.size) {
        if (!retryUps() && event.down !== false) return false;
      }
      if (event.type === 'key') {
        return setKey(keys.get(event.code), event.down);
      }
      point = native.position(event, display.bounds, display);
      if (event.type === 'button') {
        return setButton(event.button, event.down);
      }
      const moved = native.move(point, buttons.keys().next().value, modifiers()) !== false;
      if (event.type === 'wheel') {
        dx += event.dx;
        dy += event.dy;
        const x = Math.trunc(dx), y = Math.trunc(dy);
        let scrolled = true;
        if (x || y) scrolled = native.wheel(x, y, modifiers()) !== false;
        dx -= x;
        dy -= y;
        return moved && scrolled;
      }
      return moved;
    } finally {
      turn = undefined;
    }
  }
  return {
    handle,
    releaseAll,
    freeze() { frozen = true; releaseAll(); },
    shutdown() { pending.clear(); native.shutdown?.(); },
  };
}

module.exports = { createInput };
