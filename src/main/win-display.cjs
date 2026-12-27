'use strict';

const { nativeVideoPath } = require('./native-video.cjs');

function isZeroHandle(value) {
  return value === 0 || value === 0n || value === null || value === undefined;
}

function winDisplayPath({
  packaged = false,
  libPath,
  platform = process.platform,
  arch = process.arch,
  resourcesPath = typeof process === 'object' ? process?.resourcesPath : undefined,
} = {}) {
  if (typeof libPath === 'string' && libPath.length > 0) return libPath;
  if (platform !== 'win32') return null;
  return nativeVideoPath({ packaged, platform: 'win32', arch, resourcesPath });
}

function createWinDisplay(packaged = false, { libPath, ffi, platform, arch, resourcesPath } = {}) {
  const file = winDisplayPath({ packaged, libPath, platform, arch, resourcesPath });
  if (!file) return null;

  let lib;
  let rawSupported, rawOpen, rawOpenEx = null, rawId, rawHz, rawPromote, rawValid, rawVerify, rawRetire, rawRestoreState, rawWaiting;
  try {
    const loader = ffi || require('koffi');
    lib = loader.load(file);
    rawSupported = lib.func('bool ur_display_supported()');
    rawOpen = lib.func('uint64_t ur_display_open(int, int, int)');
    try {
      const fn = lib.func('uint64_t ur_display_open_ex(int, int, int, bool)');
      if (typeof fn === 'function') rawOpenEx = fn;
    } catch {
      rawOpenEx = null;
    }
    rawId = lib.func('uint32_t ur_display_id(uint64_t)');
    rawHz = lib.func('double ur_display_hz(uint64_t)');
    rawPromote = lib.func('int ur_display_promote(uint64_t)');
    rawValid = lib.func('bool ur_display_valid(uint64_t)');
    rawVerify = lib.func('bool ur_display_verify(uint64_t, int, int, int)');
    rawRetire = lib.func('uint64_t ur_display_retire(uint64_t)');
    rawRestoreState = lib.func('int ur_display_restore_state(uint64_t)');
    rawWaiting = lib.func('bool ur_display_waiting(uint64_t)');
    if (rawSupported() !== true) return null;
  } catch {
    return null;
  }

  let activeHandle = null;

  return {
    platform: 'win32',
    supported() {
      return rawSupported() === true;
    },
    open(width, height, hz, exclusive = false) {
      const handle = rawOpenEx
        ? rawOpenEx(width, height, hz, exclusive === true)
        : rawOpen(width, height, hz);
      if (isZeroHandle(handle)) return null;
      activeHandle = handle;
      return handle;
    },
    id(handle) {
      const value = rawId(handle);
      if (typeof value === 'bigint') return Number(value & 0xffffffffn) >>> 0;
      return Number.isInteger(value) ? value >>> 0 : 0;
    },
    hz(handle) {
      const measured = rawHz(handle);
      if (!Number.isFinite(measured) || measured <= 0) return measured;
      if (Math.abs(measured - 60) < 1.5) return 60;
      if (Math.abs(measured - 120) < 1.5) return 120;
      return measured;
    },
    measuredHz(handle) {
      return rawHz(handle);
    },
    promote(handle) {
      return rawPromote(handle);
    },
    valid(handle) {
      return rawValid(handle) === true;
    },
    verify(idOrHandle, primary, settings, sourceHz, handle) {
      // Support both createVirtualDisplay's 5-arg call (id, primary, settings, sourceHz, handle)
      // and direct 4-arg C-ABI-style calls (handle, width, height, fps).
      if (typeof primary === 'number' && typeof settings === 'number' && typeof sourceHz === 'number' && handle === undefined) {
        if (isZeroHandle(idOrHandle)) return false;
        return rawVerify(idOrHandle, primary, settings, sourceHz) === true;
      }
      const targetHandle = handle !== undefined ? handle : activeHandle;
      if (isZeroHandle(targetHandle) || !settings) return false;
      const expectedHz = sourceHz ?? Math.max(settings.fps, 60);
      if (rawVerify(targetHandle, settings.width, settings.height, expectedHz) !== true) return false;
      const exact = rawHz(targetHandle);
      return Number.isFinite(exact) && exact > 0 ? { hz: exact } : false;
    },
    close(handle) {
      if (activeHandle === handle) activeHandle = null;
      return rawRetire(handle);
    },
    restored(token) {
      return rawRestoreState(token);
    },
    waiting(token = 0) {
      return rawWaiting(token) === true;
    },
  };
}

module.exports = { createWinDisplay, winDisplayPath };
