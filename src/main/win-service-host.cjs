'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { LOCALES } = require('../shared/i18n.mjs');
const { t, setLocale: setActiveLocale, resolveLocale } = require('../shared/i18n-main.mjs');

const PIPE_NAME = '\\\\.\\pipe\\UniRemoteHostIpc';
const MAX_IPC_LINE_BYTES = 65536;
const MAX_IPC_CLIENTS = 8;

const SID_RE = /^S-1-[0-9-]{3,120}$/;
const STOP_EVENT_RE = /^[A-Za-z0-9_\\]{1,128}$/;
const PEER_ID_RE = /^[0-9a-f]{64}$/;
const PAIR_CODE_RE = /^\d{8}$/;
const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const SDDL_REVISION_1 = 1;
const SE_KERNEL_OBJECT = 6;
const DACL_SECURITY_INFORMATION = 0x00000004;
const PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000;
const READ_CONTROL = 0x00020000;
const WRITE_DAC = 0x00040000;
const OPEN_EXISTING = 3;
const ERROR_SUCCESS = 0;
const ERROR_PIPE_BUSY = 231;
const TOKEN_USER_INFO_CLASS = 1;
const SYNCHRONIZE = 0x00100000;
const WAIT_OBJECT_0 = 0;
// Client read+write pipe mask WITHOUT FILE_CREATE_PIPE_INSTANCE (0x4):
// FILE_READ_DATA|FILE_WRITE_DATA|FILE_READ_EA|FILE_WRITE_EA|
// FILE_READ_ATTRIBUTES|FILE_WRITE_ATTRIBUTES|READ_CONTROL|SYNCHRONIZE
const PIPE_CLIENT_ACCESS_MASK = '0x0012019b';

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function buildPipeSddl(userSid) {
  // Explicitly deny NETWORK (S-1-5-2 / NU) to block remote SMB access,
  // grant SYSTEM + Administrators full control, and grant only the active
  // interactive console user client read/write WITHOUT FILE_CREATE_PIPE_INSTANCE.
  const base = 'D:P(D;;FA;;;NU)(A;;GA;;;SY)(A;;GA;;;BA)';
  if (typeof userSid === 'string' && SID_RE.test(userSid) && userSid !== 'S-1-5-18') {
    return `${base}(A;;${PIPE_CLIENT_ACCESS_MASK};;;${userSid})`;
  }
  return base;
}

function parseStopEventName(argv = process.argv, switchValue = '') {
  if (typeof switchValue === 'string' && STOP_EVENT_RE.test(switchValue)) {
    return switchValue;
  }
  if (!Array.isArray(argv)) return '';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (typeof arg !== 'string') continue;
    let candidate = '';
    if (arg.startsWith('--stop-event=')) {
      candidate = arg.slice('--stop-event='.length);
    } else if (arg === '--stop-event' && typeof argv[i + 1] === 'string') {
      candidate = argv[i + 1];
    }
    if (candidate && STOP_EVENT_RE.test(candidate)) return candidate;
  }
  return '';
}

function loadWinSecurityApi(ffi) {
  const k = ffi || require('koffi');
  const outPtr = k.out(k.pointer('void *'));
  const TokenUserStruct = k.struct({ Sid: 'void *', Attributes: 'uint32_t' });
  const kernel32 = k.load('kernel32.dll');
  const wtsapi32 = k.load('wtsapi32.dll');
  const advapi32 = k.load('advapi32.dll');
  return {
    k,
    TokenUserStruct,
    WTSGetActiveConsoleSessionId: kernel32.func('WTSGetActiveConsoleSessionId', 'uint32_t', []),
    ProcessIdToSessionId: kernel32.func('ProcessIdToSessionId', 'int', ['uint32_t', 'void *']),
    CreateFileW: kernel32.func('CreateFileW', 'void *', ['str16', 'uint32_t', 'uint32_t', 'void *', 'uint32_t', 'uint32_t', 'void *']),
    GetLastError: kernel32.func('GetLastError', 'uint32_t', []),
    CloseHandle: kernel32.func('CloseHandle', 'int', ['void *']),
    LocalFree: kernel32.func('LocalFree', 'void *', ['void *']),
    WTSQueryUserToken: wtsapi32.func('WTSQueryUserToken', 'int', ['uint32_t', outPtr]),
    GetTokenInformation: advapi32.func('GetTokenInformation', 'int', ['void *', 'uint32_t', 'void *', 'uint32_t', 'void *']),
    ConvertSidToStringSidW: advapi32.func('ConvertSidToStringSidW', 'int', ['void *', outPtr]),
    ConvertStringSecurityDescriptorToSecurityDescriptorW: advapi32.func(
      'ConvertStringSecurityDescriptorToSecurityDescriptorW',
      'int',
      ['str16', 'uint32_t', outPtr, 'void *']
    ),
    GetSecurityDescriptorDacl: advapi32.func(
      'GetSecurityDescriptorDacl',
      'int',
      ['void *', 'void *', outPtr, 'void *']
    ),
    SetSecurityInfo: advapi32.func(
      'SetSecurityInfo',
      'uint32_t',
      ['void *', 'uint32_t', 'uint32_t', 'void *', 'void *', 'void *', 'void *']
    ),
  };
}

let cachedSecApi = null;
function getSecApi(ffi) {
  if (ffi) return loadWinSecurityApi(ffi);
  if (!cachedSecApi) cachedSecApi = loadWinSecurityApi(null);
  return cachedSecApi;
}

function getActiveConsoleUserSid({ platform = process.platform, ffi } = {}) {
  if (platform !== 'win32') return null;
  let api;
  try {
    api = getSecApi(ffi);
  } catch {
    return null;
  }
  let sessionId = 0xffffffff;
  try {
    const sidBuf = Buffer.alloc(4);
    if (api.ProcessIdToSessionId(process.pid >>> 0, sidBuf)) {
      const own = sidBuf.readUInt32LE(0);
      if (own > 0 && own !== 0xffffffff) sessionId = own;
    }
  } catch {}
  if (sessionId === 0xffffffff) {
    try {
      sessionId = api.WTSGetActiveConsoleSessionId() >>> 0;
    } catch {
      return null;
    }
  }
  if (sessionId === 0 || sessionId === 0xffffffff) return null;

  const tokenOut = [null];
  if (!api.WTSQueryUserToken(sessionId, tokenOut) || !tokenOut[0]) return null;
  const hToken = tokenOut[0];
  try {
    const lenBuf = Buffer.alloc(4);
    api.GetTokenInformation(hToken, TOKEN_USER_INFO_CLASS, null, 0, lenBuf);
    const needed = lenBuf.readUInt32LE(0);
    if (needed < 8 || needed > 4096) return null;
    const infoBuf = Buffer.alloc(needed);
    if (!api.GetTokenInformation(hToken, TOKEN_USER_INFO_CLASS, infoBuf, needed, lenBuf)) {
      return null;
    }
    const decoded = api.k.decode(infoBuf, api.TokenUserStruct);
    if (!decoded?.Sid) return null;
    const strOut = [null];
    if (!api.ConvertSidToStringSidW(decoded.Sid, strOut) || !strOut[0]) return null;
    try {
      const sid = api.k.decode.string16(strOut[0]);
      return typeof sid === 'string' && SID_RE.test(sid) ? sid : null;
    } finally {
      try { api.LocalFree(strOut[0]); } catch {}
    }
  } catch {
    return null;
  } finally {
    try { api.CloseHandle(hToken); } catch {}
  }
}

function applyPipeDacl(pipePath, userSid, { platform = process.platform, ffi } = {}) {
  const sddl = buildPipeSddl(userSid);
  if (platform !== 'win32') return { ok: true, sddl, code: 0 };
  let api;
  try {
    api = getSecApi(ffi);
  } catch (error) {
    return { ok: false, sddl, code: -1, error: error?.message || 'load win32 security api failed' };
  }
  const sdOut = [null];
  if (!api.ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, SDDL_REVISION_1, sdOut, null) || !sdOut[0]) {
    return { ok: false, sddl, code: -1, error: 'ConvertStringSecurityDescriptorToSecurityDescriptorW failed' };
  }
  const pSd = sdOut[0];
  let hPipe = null;
  try {
    const presentBuf = Buffer.alloc(4);
    const defaultedBuf = Buffer.alloc(4);
    const daclOut = [null];
    if (!api.GetSecurityDescriptorDacl(pSd, presentBuf, daclOut, defaultedBuf) || !presentBuf.readInt32LE(0)) {
      return { ok: false, sddl, code: -1, error: 'GetSecurityDescriptorDacl failed' };
    }
    const invalidHandle = api.k.sizeof('void *') === 8 ? 0xffffffffffffffffn : 0xffffffffn;
    hPipe = api.CreateFileW(pipePath, (READ_CONTROL | WRITE_DAC) >>> 0, 0, null, OPEN_EXISTING, 0, null);
    if (!hPipe || api.k.address(hPipe) === invalidHandle) {
      hPipe = null;
      const err = api.GetLastError() >>> 0;
      return { ok: false, sddl, code: err, error: `CreateFileW(${pipePath}) failed (${err})` };
    }
    const flags = (DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION) >>> 0;
    const code = api.SetSecurityInfo(hPipe, SE_KERNEL_OBJECT, flags, null, null, daclOut[0], null) >>> 0;
    return { ok: code === ERROR_SUCCESS, sddl, code };
  } catch (error) {
    return { ok: false, sddl, code: -1, error: error?.message || 'SetSecurityInfo failed' };
  } finally {
    if (hPipe) {
      try { api.CloseHandle(hPipe); } catch {}
    }
    try { api.LocalFree(pSd); } catch {}
  }
}

function sanitizePeer(peer) {
  if (!peer || typeof peer !== 'object') return null;
  const out = {};
  if (typeof peer.id === 'string' && PEER_ID_RE.test(peer.id)) out.id = peer.id;
  if (typeof peer.name === 'string' && peer.name.length > 0) out.name = peer.name.slice(0, 128);
  if (peer.platform === 'darwin' || peer.platform === 'win32' || peer.platform === '') {
    out.platform = peer.platform;
  }
  return Object.keys(out).length ? out : null;
}

function sanitizeSession(session) {
  if (!session || typeof session !== 'object') return null;
  if (typeof session.id !== 'string' || !session.id || session.id.length > 128) return null;
  const out = {
    id: session.id,
    role: session.role === 'host' ? 'host' : 'host',
    host: typeof session.host === 'string' ? session.host.slice(0, 64) : '',
    phase: typeof session.phase === 'string' ? session.phase.slice(0, 32) : 'connecting',
    peer: sanitizePeer(session.peer),
  };
  if (typeof session.code === 'string' && PAIR_CODE_RE.test(session.code)) {
    out.code = session.code;
  }
  if (session.video && typeof session.video === 'object') {
    const v = {};
    if (Number.isInteger(session.video.width) && session.video.width > 0) v.width = session.video.width;
    if (Number.isInteger(session.video.height) && session.video.height > 0) v.height = session.video.height;
    if (Number.isInteger(session.video.fps) && session.video.fps > 0) v.fps = session.video.fps;
    if (session.video.virtual === true) v.virtual = true;
    if (session.video.hdr === true) v.hdr = true;
    if (Object.keys(v).length) out.video = v;
  }
  if (session.hostDesktopState === 'uacBlocked' || session.hostDesktopState === 'normal') {
    out.hostDesktopState = session.hostDesktopState;
  }
  return out;
}

function sanitizeHostDisplay(display) {
  if (!display || typeof display !== 'object') return null;
  const width = Number.isFinite(display.width) ? Math.round(display.width)
    : Number.isFinite(display.bounds?.width) ? Math.round(display.bounds.width * (display.scaleFactor || 1)) : 0;
  const height = Number.isFinite(display.height) ? Math.round(display.height)
    : Number.isFinite(display.bounds?.height) ? Math.round(display.bounds.height * (display.scaleFactor || 1)) : 0;
  if (!(width > 0 && height > 0)) return null;
  return {
    id: Number.isFinite(display.id) ? Math.trunc(display.id) : 0,
    width,
    height,
    scaleFactor: Number.isFinite(display.scaleFactor) && display.scaleFactor > 0 ? display.scaleFactor : 1,
    hz: Number.isFinite(display.hz) ? display.hz
      : Number.isFinite(display.displayFrequency) ? display.displayFrequency : 0,
    virtual: display.virtual === true,
  };
}

// Strict deep allowlist: NEVER disclose identity.json private keys, cert PEMs,
// rawKey, proof, tokens, or arbitrary internal host state over the pipe.
function sanitizeHostStatus(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawAddrs = Array.isArray(src.addresses) ? src.addresses
    : typeof src.address === 'string' ? [src.address] : [];
  const addresses = [];
  for (const ip of rawAddrs) {
    if (typeof ip === 'string' && IPV4_RE.test(ip) && !addresses.includes(ip) && addresses.length < 16) {
      addresses.push(ip);
    }
  }
  const trusted = [];
  if (Array.isArray(src.trusted)) {
    for (const item of src.trusted) {
      if (trusted.length >= 256) break;
      if (item && typeof item === 'object' &&
          typeof item.id === 'string' && PEER_ID_RE.test(item.id) &&
          typeof item.name === 'string' && item.name.trim().length > 0 &&
          (item.platform === 'darwin' || item.platform === 'win32')) {
        trusted.push({
          id: item.id,
          name: item.name.slice(0, 128),
          platform: item.platform,
        });
      }
    }
  }
  const session = sanitizeSession(src.session);
  const pairing = session && session.phase === 'pairing' && session.code
    ? { id: session.id, code: session.code, peer: session.peer }
    : (src.pairing && typeof src.pairing === 'object' &&
        typeof src.pairing.code === 'string' && PAIR_CODE_RE.test(src.pairing.code))
      ? {
          id: typeof src.pairing.id === 'string' ? src.pairing.id.slice(0, 128) : '',
          code: src.pairing.code,
          peer: sanitizePeer(src.pairing.peer),
        }
      : null;

  const viewerLeaseSupported = src.viewerLeaseSupported === true;
  const viewerReserved = viewerLeaseSupported && src.viewerReserved === true;
  return {
    mode: 'service',
    viewerLeaseSupported,
    viewerReserved,
    viewerOwner: viewerReserved && src.viewerOwner === true,
    pid: Number.isInteger(src.pid) && src.pid > 0 ? src.pid : process.pid,
    enabled: src.enabled === true,
    listening: src.listening === true,
    address: addresses[0] || '',
    addresses,
    port: Number.isInteger(src.port) && src.port >= 1024 && src.port <= 65535 ? src.port : 49762,
    name: typeof src.name === 'string' ? src.name.slice(0, 64) : '',
    id: typeof src.id === 'string' && PEER_ID_RE.test(src.id) ? src.id : '',
    error: typeof src.error === 'string' ? src.error.slice(0, 240) : '',
    session,
    pairing,
    trusted,
    hostDisplay: sanitizeHostDisplay(src.hostDisplay),
  };
}

const CMD_SCHEMAS = {
  status: [],
  acquireViewer: [],
  releaseViewer: [],
  setEnabled: ['enabled'],
  setLocale: ['locale'],
  approve: ['id', 'code', 'remember'],
  reject: ['id'],
  stopSession: ['id'],
  forget: ['id'],
};

function readServiceLocale(dir, systemTag) {
  if (typeof dir !== 'string' || !dir) return null;
  const file = path.join(dir, 'locale.json');
  const valid = stat => stat?.isFile() && stat.nlink === 1 && stat.size <= 64 &&
    (process.platform === 'win32' || (stat.uid === process.getuid() && !(stat.mode & 0o077)));
  try {
    const original = fs.lstatSync(file);
    if (!valid(original)) return null;
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      const opened = fs.fstatSync(fd);
      if (!valid(opened) || opened.dev !== original.dev || opened.ino !== original.ino) return null;
      const data = Buffer.alloc(65);
      const n = fs.readSync(fd, data, 0, data.length, 0);
      if (n !== opened.size) return null;
      const parsed = JSON.parse(data.toString('utf8', 0, n));
      if (typeof parsed?.locale !== 'string' || !LOCALES.includes(parsed.locale)) return null;
      return resolveLocale(parsed.locale, systemTag);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function applyServiceLocale(dir, systemTag) {
  const resolved = readServiceLocale(dir, systemTag);
  if (resolved) setActiveLocale(resolved);
  return resolved;
}

function validateIpcRequest(msg) {
  if (!isPlainObject(msg)) return { ok: false, error: t('main.winServiceHost.invalidFormat') };
  const keys = Object.keys(msg);
  for (const k of keys) {
    if (FORBIDDEN_KEYS.has(k)) return { ok: false, error: t('main.winServiceHost.forbiddenField') };
  }
  const cmd = msg.cmd;
  if (typeof cmd !== 'string' || !Object.hasOwn(CMD_SCHEMAS, cmd)) {
    return { ok: false, error: t('main.winServiceHost.unsupportedCmd') };
  }
  let reqId;
  if (msg.reqId !== undefined) {
    if ((typeof msg.reqId === 'number' && Number.isSafeInteger(msg.reqId)) ||
        (typeof msg.reqId === 'string' && msg.reqId.length > 0 && msg.reqId.length <= 64)) {
      reqId = msg.reqId;
    } else {
      return { ok: false, error: t('main.winServiceHost.invalidReqId') };
    }
  }
  const allowedFields = new Set(['cmd', 'reqId', ...CMD_SCHEMAS[cmd]]);
  for (const k of keys) {
    if (!allowedFields.has(k)) return { ok: false, error: t('main.winServiceHost.unauthorizedField') };
  }
  switch (cmd) {
    case 'acquireViewer':
    case 'releaseViewer':
      // Never accept a fire-and-forget request for exclusive access.
      if (reqId === undefined) return { ok: false, error: t('main.winServiceHost.invalidReqId') };
      return { ok: true, reqId, cmd, args: {} };
    case 'status':
      return { ok: true, reqId, cmd, args: {} };
    case 'setEnabled':
      if (typeof msg.enabled !== 'boolean') return { ok: false, error: t('main.winServiceHost.enabledMustBeBool') };
      return { ok: true, reqId, cmd, args: { enabled: msg.enabled } };
    case 'setLocale':
      if (typeof msg.locale !== 'string' || !LOCALES.includes(msg.locale)) {
        return { ok: false, error: t('main.winServiceHost.invalidLocale') };
      }
      return { ok: true, reqId, cmd, args: { locale: msg.locale } };
    case 'approve': {
      const args = { remember: msg.remember === true };
      if (msg.remember !== undefined && typeof msg.remember !== 'boolean') {
        return { ok: false, error: t('main.winServiceHost.rememberMustBeBool') };
      }
      if (msg.id !== undefined) {
        if (typeof msg.id !== 'string' || !msg.id || msg.id.length > 128) {
          return { ok: false, error: t('main.winServiceHost.invalidSessionId') };
        }
        args.id = msg.id;
      }
      if (msg.code !== undefined) {
        if (typeof msg.code !== 'string' || !PAIR_CODE_RE.test(msg.code)) {
          return { ok: false, error: t('main.winServiceHost.invalidPairCode') };
        }
        args.code = msg.code;
      }
      return { ok: true, reqId, cmd, args };
    }
    case 'reject':
    case 'stopSession': {
      const args = {};
      if (msg.id !== undefined) {
        if (typeof msg.id !== 'string' || !msg.id || msg.id.length > 128) {
          return { ok: false, error: t('main.winServiceHost.invalidSessionId') };
        }
        args.id = msg.id;
      }
      return { ok: true, reqId, cmd, args };
    }
    case 'forget':
      if (typeof msg.id !== 'string' || !PEER_ID_RE.test(msg.id)) {
        return { ok: false, error: t('main.winServiceHost.invalidPeerId') };
      }
      return { ok: true, reqId, cmd, args: { id: msg.id } };
    default:
      return { ok: false, error: t('main.winServiceHost.unsupportedCmd') };
  }
}

function createServiceHostIpc({
  pipePath = PIPE_NAME,
  platform = process.platform,
  ffi,
  dataDir,
  systemLocale,
  getStatus,
  setEnabled,
  setLocale,
  approve,
  reject,
  stopSession,
  forget,
  applyDacl = applyPipeDacl,
  getConsoleUserSid = getActiveConsoleUserSid,
  sidRefreshMs = 3000,
  onError,
} = {}) {
  if (typeof dataDir === 'string' && dataDir) {
    applyServiceLocale(dataDir, systemLocale);
  }
  const clients = new Set();
  // The local GUI socket owns the reservation, never a caller-supplied ID.
  // Sharing preferences, identity and trust are unaffected by role changes.
  let viewer = null;
  let closed = false;
  let sidTimer = null;
  let retryTimer = null;
  let lastAppliedSid;
  let lastAppliedSddl = '';

  function writeLine(socket, payload) {
    if (closed || !socket || socket.destroyed || !socket.writable) return;
    try {
      socket.write(JSON.stringify(payload) + '\n');
    } catch {}
  }

  function rawStatus() {
    return typeof getStatus === 'function' ? getStatus() : null;
  }

  function readSnapshot(socket, status = sanitizeHostStatus(rawStatus())) {
    return {
      ...status,
      viewerLeaseSupported: typeof getStatus === 'function',
      viewerReserved: viewer !== null,
      viewerOwner: viewer !== null && viewer === socket,
    };
  }

  function dropClient(socket) {
    if (!clients.delete(socket) || viewer !== socket) return;
    viewer = null;
    notifyStatus();
  }

  function disconnectClients() {
    viewer = null;
    for (const socket of clients) {
      try { socket.destroy(); } catch {}
    }
    clients.clear();
  }

  async function dispatch(req, socket) {
    if (closed || !clients.has(socket) || socket.destroyed || !socket.writable) {
      throw Error(t('main.winServiceHost.execFailed'));
    }
    switch (req.cmd) {
      case 'acquireViewer':
      case 'releaseViewer': {
        const acquire = req.cmd === 'acquireViewer';
        if (!acquire && viewer !== socket) throw Error(t('main.winServiceHost.notViewerOwner'));
        // No await between testing the live controller and blocking incoming
        // connections. Include in-progress handshakes and pairing dialogs.
        const raw = rawStatus();
        if (!isPlainObject(raw) || raw.session || raw.pairing || (acquire && viewer)) {
          throw Error(t('main.winServiceHost.viewerBusy'));
        }
        const status = sanitizeHostStatus(raw);
        viewer = acquire ? socket : null;
        pushStatus(status);
        return readSnapshot(socket, status);
      }
      case 'status':
        return readSnapshot(socket);
      case 'setEnabled':
        if (typeof setEnabled !== 'function') throw Error(t('main.winServiceHost.unsupportedSetEnabled'));
        await setEnabled(req.args.enabled);
        return readSnapshot(socket);
      case 'setLocale':
        if (typeof setLocale === 'function') {
          await setLocale(req.args.locale);
        } else {
          setActiveLocale(resolveLocale(req.args.locale, systemLocale));
        }
        return readSnapshot(socket);
      case 'approve':
        if (typeof approve !== 'function') throw Error(t('main.winServiceHost.unsupportedApprove'));
        await approve(req.args);
        return readSnapshot(socket);
      case 'reject':
        if (typeof reject !== 'function') throw Error(t('main.winServiceHost.unsupportedReject'));
        await reject(req.args);
        return readSnapshot(socket);
      case 'stopSession':
        if (typeof stopSession !== 'function') throw Error(t('main.winServiceHost.unsupportedStopSession'));
        await stopSession(req.args);
        return readSnapshot(socket);
      case 'forget':
        if (typeof forget !== 'function') throw Error(t('main.winServiceHost.unsupportedForget'));
        await forget(req.args.id);
        return readSnapshot(socket);
      default:
        throw Error(t('main.winServiceHost.unsupportedCmd'));
    }
  }

  function syncDacl(attempt = 0) {
    if (closed) return;
    const sid = getConsoleUserSid({ platform, ffi });
    const nextSddl = buildPipeSddl(sid);
    if (attempt === 0 && lastAppliedSddl === nextSddl && lastAppliedSid === sid) return;
    const result = applyDacl(pipePath, sid, { platform, ffi });
    if (result?.ok) {
      // A new ACL only applies to future pipe opens. Require existing clients
      // to reauthenticate when the active Windows account changes.
      if (lastAppliedSddl && sid !== lastAppliedSid) disconnectClients();
      lastAppliedSid = sid;
      lastAppliedSddl = result.sddl || nextSddl;
      return;
    }
    if (result?.code === ERROR_PIPE_BUSY && attempt < 3) {
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => syncDacl(attempt + 1), 50);
      retryTimer.unref?.();
    } else if (typeof onError === 'function') {
      onError(Error(result?.error || `SetSecurityInfo failed (${result?.code})`));
    }
  }

  const server = net.createServer(socket => {
    if (closed || clients.size >= MAX_IPC_CLIENTS) {
      socket.destroy();
      return;
    }
    clients.add(socket);
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('error', () => dropClient(socket));
    socket.once('close', () => dropClient(socket));
    socket.on('data', chunk => {
      if (closed || socket.destroyed) return;
      buffer += chunk;
      if (Buffer.byteLength(buffer, 'utf8') > MAX_IPC_LINE_BYTES * 2) {
        socket.destroy();
        return;
      }
      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        if (Buffer.byteLength(line, 'utf8') > MAX_IPC_LINE_BYTES) {
          socket.destroy();
          return;
        }
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          writeLine(socket, { ok: false, error: t('main.winServiceHost.invalidJson') });
          continue;
        }
        const validated = validateIpcRequest(parsed);
        if (!validated.ok) {
          const resp = { ok: false, error: validated.error };
          if (parsed && typeof parsed === 'object' &&
              (typeof parsed.reqId === 'number' || typeof parsed.reqId === 'string')) {
            resp.reqId = parsed.reqId;
          }
          writeLine(socket, resp);
          continue;
        }
        Promise.resolve()
          .then(() => dispatch(validated, socket))
          .then(data => {
            const resp = { ok: true, data };
            if (validated.reqId !== undefined) resp.reqId = validated.reqId;
            writeLine(socket, resp);
          })
          .catch(error => {
            const resp = {
              ok: false,
              error: typeof error?.message === 'string' && error.message ? error.message.slice(0, 200) : t('main.winServiceHost.execFailed'),
            };
            if (validated.reqId !== undefined) resp.reqId = validated.reqId;
            writeLine(socket, resp);
          });
      }
    });
  });

  const ready = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(pipePath, () => {
      server.removeListener('error', reject);
      server.on('error', err => onError?.(err));
      if (platform === 'win32' || applyDacl !== applyPipeDacl) {
        syncDacl(0);
        if (sidRefreshMs > 0) {
          sidTimer = setInterval(() => syncDacl(0), sidRefreshMs);
          sidTimer.unref?.();
        }
      }
      resolve();
    });
  });

  function pushStatus(status) {
    for (const socket of clients) {
      writeLine(socket, { event: 'status', data: readSnapshot(socket, status) });
    }
  }

  function notifyStatus() {
    if (closed || !clients.size) return;
    try { pushStatus(sanitizeHostStatus(rawStatus())); }
    catch (err) { onError?.(err); }
  }

  function close() {
    if (closed) return Promise.resolve();
    closed = true;
    clearInterval(sidTimer);
    clearTimeout(retryTimer);
    disconnectClients();
    return new Promise(resolve => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  return {
    pipePath,
    ready,
    notifyStatus,
    get viewerReserved() { return viewer !== null; },
    syncDacl: () => syncDacl(0),
    get lastSddl() { return lastAppliedSddl; },
    close,
  };
}

function createStopEventWatcher({
  eventName,
  onStop,
  pollMs = 150,
  platform = process.platform,
  ffi,
} = {}) {
  let closed = false;
  let timer = null;
  let handle = null;
  let closeHandleFn = null;

  function cleanup() {
    if (closed) return;
    closed = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (handle && closeHandleFn) {
      const h = handle;
      handle = null;
      try { closeHandleFn(h); } catch {}
    }
  }

  if (platform !== 'win32' || typeof eventName !== 'string' || !STOP_EVENT_RE.test(eventName)) {
    return { active: false, close: cleanup };
  }

  try {
    const k = ffi || require('koffi');
    const kernel32 = k.load('kernel32.dll');
    const openEventW = kernel32.func('OpenEventW', 'void *', ['uint32_t', 'int', 'str16']);
    const waitForSingleObject = kernel32.func('WaitForSingleObject', 'uint32_t', ['void *', 'uint32_t']);
    closeHandleFn = kernel32.func('CloseHandle', 'int', ['void *']);

    handle = openEventW(SYNCHRONIZE, 0, eventName);
    if (!handle) {
      return { active: false, close: cleanup };
    }

    const check = () => {
      if (closed || !handle) return;
      try {
        const res = waitForSingleObject(handle, 0) >>> 0;
        if (res === WAIT_OBJECT_0) {
          cleanup();
          onStop?.('stop-event');
        }
      } catch {}
    };

    timer = setInterval(check, Math.max(25, pollMs));
    timer.unref?.();
    // Check once immediately in case the stop event was already signalled during boot.
    setImmediate(check);
    return { active: true, close: cleanup };
  } catch {
    cleanup();
    return { active: false, close: cleanup };
  }
}

// Distinguish real Windows session lock (WTS_SESSIONSTATE_LOCK / powerMonitor lock-screen)
// from UAC Secure Desktop (1=UacBlocked, 3=SecureDesktopActive). Never treat UAC as locked.
function isWinSessionLocked(nativeApi, lockEvent, endpoint = null) {
  if (lockEvent === true) return true;
  try {
    if (typeof nativeApi?.winDesktopState === 'function') {
      return nativeApi.winDesktopState(endpoint) === 2;
    }
  } catch {}
  return false;
}

module.exports = {
  PIPE_NAME,
  MAX_IPC_LINE_BYTES,
  buildPipeSddl,
  parseStopEventName,
  getActiveConsoleUserSid,
  applyPipeDacl,
  sanitizeHostStatus,
  readServiceLocale,
  applyServiceLocale,
  validateIpcRequest,
  createServiceHostIpc,
  createStopEventWatcher,
  isWinSessionLocked,
};
