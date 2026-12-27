'use strict';

const MAX_TEX_DIM = 4096;
const MAX_COORD = 32768;
const MAX_DPR = 8;

function validDim(n) {
  return Number.isInteger(n) && n >= 1 && n <= MAX_TEX_DIM;
}

function validCoord(n) {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= MAX_COORD;
}

function toByteBuffer(bitmap) {
  if (Buffer.isBuffer(bitmap)) return bitmap;
  if (ArrayBuffer.isView(bitmap) && bitmap.BYTES_PER_ELEMENT === 1) {
    return Buffer.from(bitmap.buffer, bitmap.byteOffset, bitmap.byteLength);
  }
  return null;
}

/**
 * Validate and normalize a renderer-rasterized BGRA HUD overlay frame.
 * Expects straight-alpha MTLPixelFormatBGRA8Unorm pixels tightly packed
 * (width * height * 4 bytes) and a top-left DIP rect [x, y, width, height].
 */
function normalizeHudFrame(frame) {
  if (!frame || typeof frame !== 'object') return null;
  const { width, height, rect, dpr } = frame;
  if (!validDim(width) || !validDim(height)) return null;
  const bitmap = toByteBuffer(frame.bitmap);
  if (!bitmap || bitmap.byteLength !== width * height * 4) return null;
  if (!Array.isArray(rect) || rect.length !== 4 || !rect.every(validCoord)) return null;
  const [x, y, w, h] = rect;
  if (!(w > 0) || !(h > 0) || w > MAX_TEX_DIM || h > MAX_TEX_DIM) return null;
  if (dpr !== undefined && (typeof dpr !== 'number' || !Number.isFinite(dpr) || dpr <= 0 || dpr > MAX_DPR)) {
    return null;
  }
  return {
    bitmap,
    width,
    height,
    rect: [x, y, w, h],
    dpr: dpr ?? null
  };
}

/**
 * Main-process controller that validates renderer-rasterized CPU 2D <canvas>
 * BGRA HUD bitmaps and uploads them directly to URViewer (ur_hud_overlay) so
 * macOS fullscreen stays in exclusive Direct-to-Display ASync scanout with
 * zero GPU readbacks and zero main-thread stalls.
 */
function createHudOverlayController({
  getViewer,
  isAllowed
} = {}) {
  let active = false;
  let uploaded = false;
  let viewport = null;
  let hudDipRect = null;

  function allowed() {
    try { return isAllowed?.() === true; } catch { return false; }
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
    active = false;
    viewport = null;
    hudDipRect = null;
    clearNative();
  }

  function onLayout(rect, allowFullscreen = false) {
    if (!allowed()) {
      clear();
      return false;
    }
    if (!Array.isArray(rect) || (rect.length !== 8 && rect.length !== 12) || !rect.every(validCoord)) {
      clear();
      return false;
    }
    if (rect.length === 12 && rect[10] > 0 && rect[11] > 0) {
      clear();
      return false;
    }
    const [vx, vy, vw, vh, hx, hy, hw, hh] = rect;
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
    if (!validDim(width) || !validDim(height)) {
      clear();
      return false;
    }

    active = true;
    viewport = { width: maxW, height: maxH };
    hudDipRect = [left, top, width, height];
    return true;
  }

  function onFrame(frame) {
    if (!allowed()) {
      clear();
      return false;
    }
    if (!active || !viewport) return false;
    if (frame === null) {
      clearNative();
      return true;
    }

    const normalized = normalizeHudFrame(frame);
    if (!normalized || normalized.rect[0] >= viewport.width || normalized.rect[1] >= viewport.height) {
      // Clear native overlay so Viewer.mm falls back to _layer.mask and HUD is never blank/stale.
      clearNative();
      return false;
    }

    const viewer = getViewer?.();
    if (!viewer || typeof viewer.hudOverlay !== 'function') {
      uploaded = false;
      return false;
    }

    let ok = false;
    try {
      ok = viewer.hudOverlay(normalized.bitmap, normalized.width, normalized.height, normalized.rect) === true;
    } catch {
      ok = false;
    }

    if (ok) {
      uploaded = true;
      hudDipRect = normalized.rect;
      return true;
    }

    clearNative();
    return false;
  }

  return {
    onLayout,
    onFrame,
    clear,
    isActive: () => active,
    hasFrame: () => uploaded,
    currentRect: () => (hudDipRect ? [...hudDipRect] : null)
  };
}

module.exports = {
  MAX_TEX_DIM,
  MAX_COORD,
  normalizeHudFrame,
  createHudOverlayController
};
