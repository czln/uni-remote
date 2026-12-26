'use strict';

const MAX_TEX_DIM = 4096;
const MAX_COORD = 32768;
const DEFAULT_MIN_INTERVAL_MS = 180;

function validDim(n) {
  return Number.isInteger(n) && n >= 1 && n <= MAX_TEX_DIM;
}

function validPositive(n) {
  return typeof n === 'number' && Number.isFinite(n) && n > 0;
}

/**
 * Resolve physical BGRA bitmap pixel dimensions from an Electron NativeImage
 * and its raw toBitmap() buffer on both 1x and Retina (2x/3x/fractional) displays.
 * Returns { width, height } only when width * height * 4 === bitmap.byteLength
 * and dimensions are within 1..4096, otherwise returns null.
 */
function resolveBitmapDimensions(img, bitmap, dipWidth, dipHeight) {
  const bytes = Buffer.isBuffer(bitmap) || bitmap instanceof Uint8Array ? bitmap : null;
  if (!bytes || bytes.byteLength < 4 || bytes.byteLength % 4 !== 0) return null;
  if (img && typeof img.isEmpty === 'function' && img.isEmpty() === true) return null;

  const byteLen = bytes.byteLength;
  const pixels = byteLen / 4;
  const match = (w, h) => validDim(w) && validDim(h) && w * h * 4 === byteLen;

  let baseSize = null;
  if (img && typeof img.getSize === 'function') {
    try {
      const sz = img.getSize();
      if (sz && validPositive(sz.width) && validPositive(sz.height)) {
        baseSize = { width: sz.width, height: sz.height };
      }
    } catch { /* Fall back to requested DIP size. */ }
  }

  // Electron NativeImage.toBitmap() returns the highest-scale representation.
  if (img && typeof img.getScaleFactors === 'function' && typeof img.getSize === 'function') {
    let factors = null;
    try { factors = img.getScaleFactors(); } catch { factors = null; }
    if (Array.isArray(factors)) {
      const sorted = factors.filter(sf => validPositive(sf)).sort((a, b) => b - a);
      for (const sf of sorted) {
        try {
          const scaled = img.getSize(sf);
          if (scaled && match(Math.round(scaled.width), Math.round(scaled.height))) {
            return { width: Math.round(scaled.width), height: Math.round(scaled.height) };
          }
        } catch { /* Older Electron getSize ignores arguments. */ }
        if (baseSize) {
          const w = Math.round(baseSize.width * sf);
          const h = Math.round(baseSize.height * sf);
          if (match(w, h)) return { width: w, height: h };
        }
      }
    }
  }

  const bases = [];
  if (baseSize) bases.push(baseSize);
  if (validPositive(dipWidth) && validPositive(dipHeight)) {
    if (!baseSize || baseSize.width !== dipWidth || baseSize.height !== dipHeight) {
      bases.push({ width: dipWidth, height: dipHeight });
    }
  }

  for (const base of bases) {
    for (const scale of [1, 2, 3]) {
      const w = Math.round(base.width * scale);
      const h = Math.round(base.height * scale);
      if (match(w, h)) return { width: w, height: h };
    }
    const inferred = Math.sqrt(pixels / (base.width * base.height));
    if (Number.isFinite(inferred) && inferred >= 0.5 && inferred <= 4.5) {
      const fw = base.width * inferred;
      const fh = base.height * inferred;
      const wCandidates = [Math.round(fw), Math.floor(fw), Math.ceil(fw)];
      const hCandidates = [Math.round(fh), Math.floor(fh), Math.ceil(fh)];
      for (const w of wCandidates) {
        for (const h of hCandidates) {
          if (match(w, h) && Math.abs(w - fw) <= 1.5 && Math.abs(h - fh) <= 1.5) {
            return { width: w, height: h };
          }
        }
      }
    }
  }

  return null;
}

function sameRect(a, b) {
  return Boolean(a && b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height);
}

/**
 * Main-process controller that captures only the #perf-hud DOM region via
 * Electron's webContents.capturePage() and uploads it to URViewer so macOS
 * fullscreen stays in exclusive Direct-to-Display scanout with the HUD open.
 */
function createHudOverlayController({
  win,
  capturePage,
  getViewer,
  isAllowed,
  minIntervalMs = DEFAULT_MIN_INTERVAL_MS,
  now = () => Date.now()
} = {}) {
  const intervalMs = Number.isFinite(minIntervalMs) && minIntervalMs >= 0
    ? minIntervalMs : DEFAULT_MIN_INTERVAL_MS;

  let epoch = 0;
  let active = false;
  let captureRect = null;
  let hudDipRect = null;
  let inFlight = false;
  let dirty = false;
  let uploaded = false;
  let timer = null;
  let lastCaptureAt = -Infinity;

  function allowed() {
    try { return isAllowed?.() === true; } catch { return false; }
  }

  function clearTimer() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function clearNative() {
    uploaded = false;
    try {
      const viewer = getViewer?.();
      if (viewer && typeof viewer.hudOverlay === 'function') {
        viewer.hudOverlay(null, 0, 0, [0, 0, 0, 0]);
      }
    } catch { /* Never throw on teardown or stale viewer handle. */ }
  }

  function clear() {
    clearTimer();
    epoch++;
    active = false;
    captureRect = null;
    hudDipRect = null;
    dirty = false;
    clearNative();
  }

  async function runCapture() {
    if (inFlight || !active || !captureRect) return;
    if (!allowed()) {
      clear();
      return;
    }
    const viewer = getViewer?.();
    if (!viewer || typeof viewer.hudOverlay !== 'function') return;

    const myEpoch = epoch;
    const rect = { ...captureRect };
    const dipRect = [...hudDipRect];
    inFlight = true;
    dirty = false;
    lastCaptureAt = now();

    let img = null;
    try {
      const doCapture = capturePage ?? ((r) => {
        if (!win || win.isDestroyed?.() || !win.webContents || win.webContents.isDestroyed?.()) {
          return Promise.resolve(null);
        }
        return win.webContents.capturePage(r);
      });
      img = await doCapture(rect);
    } catch {
      img = null;
    } finally {
      inFlight = false;
    }

    // Discard stale capture if clear() or a session transition happened mid-flight.
    if (myEpoch !== epoch) {
      if (dirty && active) {
        dirty = false;
        scheduleCapture(false);
      }
      return;
    }
    if (!active || !allowed()) {
      clear();
      return;
    }

    const currentViewer = getViewer?.();
    if (!currentViewer || typeof currentViewer.hudOverlay !== 'function') {
      uploaded = false;
      return;
    }

    let ok = false;
    if (img && img.isEmpty?.() !== true && typeof img.toBitmap === 'function') {
      let bitmap = null;
      try { bitmap = img.toBitmap(); } catch { bitmap = null; }
      const dims = bitmap ? resolveBitmapDimensions(img, bitmap, rect.width, rect.height) : null;
      if (dims) {
        try {
          ok = currentViewer.hudOverlay(bitmap, dims.width, dims.height, dipRect) === true;
        } catch {
          ok = false;
        }
      }
    }

    if (ok) {
      uploaded = true;
    } else {
      // Clear native overlay so Viewer.mm falls back to _layer.mask and HUD is never blank.
      clearNative();
    }

    if (dirty && active && myEpoch === epoch) {
      dirty = false;
      scheduleCapture(false);
    }
  }

  function scheduleCapture(immediate = false) {
    if (!active || !captureRect) return;
    if (!allowed()) {
      clear();
      return;
    }
    if (inFlight) {
      dirty = true;
      return;
    }
    const elapsed = now() - lastCaptureAt;
    const delay = immediate ? 0 : Math.max(0, intervalMs - elapsed);
    if (delay === 0) {
      clearTimer();
      void runCapture();
      return;
    }
    if (timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      if (!active || !captureRect) return;
      if (!allowed()) {
        clear();
        return;
      }
      void runCapture();
    }, delay);
  }

  function onLayout(rect8, allowFullscreen = false) {
    if (!allowed()) {
      clear();
      return false;
    }
    if (!Array.isArray(rect8) || rect8.length !== 8 ||
        !rect8.every(n => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= MAX_COORD)) {
      clear();
      return false;
    }
    const [vx, vy, vw, vh, hx, hy, hw, hh] = rect8;
    if (allowFullscreen !== true || vx > 0.5 || vy > 0.5 || vw < 1 || vh < 1 || hw <= 0 || hh <= 0) {
      clear();
      return false;
    }
    const maxW = Math.floor(vx + vw);
    const maxH = Math.floor(vy + vh);
    const left = Math.max(0, Math.floor(hx));
    const top = Math.max(0, Math.floor(hy));
    const right = Math.min(maxW, Math.ceil(hx + hw));
    const bottom = Math.min(maxH, Math.ceil(hy + hh));
    const width = right - left;
    const height = bottom - top;
    if (width < 1 || height < 1 || width > MAX_TEX_DIM || height > MAX_TEX_DIM) {
      clear();
      return false;
    }

    const nextRect = { x: left, y: top, width, height };
    const wasActive = active;
    const rectChanged = !sameRect(captureRect, nextRect);
    active = true;
    captureRect = nextRect;
    hudDipRect = [left, top, width, height];

    if (!wasActive) {
      scheduleCapture(true);
    } else if (rectChanged) {
      scheduleCapture(false);
    } else if (!uploaded && !inFlight && timer === null) {
      scheduleCapture(false);
    }
    return true;
  }

  function markDirty() {
    if (!allowed()) {
      if (active || uploaded || timer !== null) clear();
      return false;
    }
    if (!active || !captureRect) return false;
    scheduleCapture(false);
    return true;
  }

  return {
    onLayout,
    markDirty,
    clear,
    isActive: () => active
  };
}

module.exports = {
  resolveBitmapDimensions,
  createHudOverlayController
};
