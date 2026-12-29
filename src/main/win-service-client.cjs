'use strict';

const childProcess = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { PIPE_NAME, MAX_IPC_LINE_BYTES, sanitizeHostStatus } = require('./win-service-host.cjs');
const { t, translateKnownMessage } = require('../shared/i18n-main.mjs');

const DEFAULT_STATUS_TIMEOUT_MS = 3000;
const DEFAULT_ELEVATED_TIMEOUT_MS = 30000;
const DEFAULT_PIPE_WAIT_MS = 8000;
const DEFAULT_RPC_TIMEOUT_MS = 5000;
const TOKEN_QUERY = 0x0008;
const TOKEN_ELEVATION_CLASS = 20;

function resolveServiceExe({
  packaged = false,
  resourcesPath = typeof process === 'object' ? process?.resourcesPath : undefined,
  baseDir = path.resolve(__dirname, '../..'),
  platform = process.platform,
  existsSync = fs.existsSync,
  statSync = fs.statSync,
} = {}) {
  if (platform !== 'win32') return null;
  const candidates = [];
  if (packaged && typeof resourcesPath === 'string' && resourcesPath) {
    candidates.push(path.join(resourcesPath, 'UniRemoteService.exe'));
  }
  candidates.push(
    path.join(baseDir, 'work', 'native', 'UniRemoteService.exe'),
    path.join(baseDir, 'work', 'native', 'win-build', 'UniRemoteService.exe')
  );
  if (!packaged && typeof resourcesPath === 'string' && resourcesPath) {
    candidates.push(path.join(resourcesPath, 'UniRemoteService.exe'));
  }
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return null;
}

function quoteWinArg(arg) {
  const s = String(arg);
  if (/[\x00-\x1f]/.test(s)) throw Error(t('main.winServiceClient.controlCharArg'));
  if (s.length > 0 && !/[\s"]/.test(s)) return s;
  let out = '"';
  let backslashes = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\') {
      backslashes++;
    } else if (ch === '"') {
      out += '\\'.repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      if (backslashes) {
        out += '\\'.repeat(backslashes);
        backslashes = 0;
      }
      out += ch;
    }
  }
  if (backslashes) out += '\\'.repeat(backslashes * 2);
  out += '"';
  return out;
}

function formatWinArgs(args) {
  if (!Array.isArray(args)) return '';
  return args.map(quoteWinArg).join(' ');
}

function psSingleQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function isProcessElevated({ platform = process.platform, ffi } = {}) {
  if (platform !== 'win32') return false;
  try {
    const k = ffi || require('koffi');
    const outPtr = k.out(k.pointer('void *'));
    const kernel32 = k.load('kernel32.dll');
    const advapi32 = k.load('advapi32.dll');
    const getCurrentProcess = kernel32.func('GetCurrentProcess', 'void *', []);
    const closeHandle = kernel32.func('CloseHandle', 'int', ['void *']);
    const openProcessToken = advapi32.func('OpenProcessToken', 'int', ['void *', 'uint32_t', outPtr]);
    const getTokenInformation = advapi32.func('GetTokenInformation', 'int', ['void *', 'uint32_t', 'void *', 'uint32_t', 'void *']);

    const tokenOut = [null];
    if (!openProcessToken(getCurrentProcess(), TOKEN_QUERY, tokenOut) || !tokenOut[0]) {
      return false;
    }
    const hToken = tokenOut[0];
    try {
      const elevBuf = Buffer.alloc(4);
      const lenBuf = Buffer.alloc(4);
      if (!getTokenInformation(hToken, TOKEN_ELEVATION_CLASS, elevBuf, 4, lenBuf)) {
        return false;
      }
      return elevBuf.readUInt32LE(0) !== 0;
    } finally {
      try { closeHandle(hToken); } catch {}
    }
  } catch {
    return false;
  }
}

function parseServiceStatusJson(stdout, supported) {
  const empty = {
    supported,
    installed: false,
    running: false,
    startType: 'unknown',
    hostPid: 0,
    consoleSession: -1,
    serviceDataDir: '',
    appDir: '',
    electronExe: '',
  };
  const unknown = () => supported ? { ...empty, error: t('main.winServiceClient.queryFailed') } : empty;
  if (typeof stdout !== 'string' || !stdout.trim()) return unknown();
  let parsed;
  try {
    const lines = stdout.trim().split(/\r?\n/);
    parsed = JSON.parse(lines[lines.length - 1]);
  } catch {
    return unknown();
  }
  if (!parsed || typeof parsed.installed !== 'boolean' || typeof parsed.running !== 'boolean' ||
      (parsed.running && !parsed.installed) ||
      (Object.hasOwn(parsed, 'statusKnown') && parsed.statusKnown !== true)) return unknown();
  const startType = ['auto', 'manual', 'disabled', 'unknown'].includes(parsed.startType)
    ? parsed.startType : 'unknown';
  return {
    supported,
    installed: parsed.installed === true,
    running: parsed.running === true,
    startType,
    hostPid: Number.isInteger(parsed.hostPid) && parsed.hostPid > 0 ? parsed.hostPid : 0,
    consoleSession: Number.isInteger(parsed.consoleSession) ? parsed.consoleSession : -1,
    serviceDataDir: typeof parsed.serviceDataDir === 'string' ? parsed.serviceDataDir : '',
    appDir: typeof parsed.appDir === 'string' ? parsed.appDir : '',
    electronExe: typeof parsed.electronExe === 'string' ? parsed.electronExe : '',
  };
}

function createWinServiceClient({
  platform = process.platform,
  packaged = false,
  resourcesPath,
  baseDir,
  serviceExe,
  pipePath = PIPE_NAME,
  nativeVideo,
  execFile = childProcess.execFile,
  runElevated: customRunElevated,
  netModule = net,
  onStatus,
  onDisconnect,
  pollMs = 2500,
  pipeWaitMs = DEFAULT_PIPE_WAIT_MS,
  waitFn = delay,
} = {}) {
  const resolvedExe = typeof serviceExe === 'string' && serviceExe
    ? serviceExe
    : resolveServiceExe({ packaged, resourcesPath, baseDir, platform });
  const supported = platform === 'win32' && !!resolvedExe;

  let socket = null;
  let connecting = null;
  let connectPromise = null;
  let nextReqId = 1;
  const pending = new Map();
  let pollTimer = null;
  let reconnectTimer = null;
  let autoReconnect = false;
  let disposed = false;
  let busy = false;
  let lastHostStatus = null;

  function rejectAllPending(reason) {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(Error(reason));
    }
  }

  function execFilePromise(file, args, options) {
    return new Promise((resolve, reject) => {
      execFile(file, args, options, (err, stdout, stderr) => {
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          return reject(err);
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      });
    });
  }

  async function queryStatus() {
    if (!supported) {
      return parseServiceStatusJson('', false);
    }
    try {
      const { stdout } = await execFilePromise(resolvedExe, ['status'], {
        windowsHide: true,
        timeout: DEFAULT_STATUS_TIMEOUT_MS,
        maxBuffer: 65536,
      });
      return parseServiceStatusJson(stdout, true);
    } catch {
      return parseServiceStatusJson('', true);
    }
  }

  async function runElevatedHelper(args, timeoutMs = DEFAULT_ELEVATED_TIMEOUT_MS) {
    if (!supported) return -1;
    const argLine = formatWinArgs(args);
    if (typeof customRunElevated === 'function') {
      return await Promise.resolve(customRunElevated(resolvedExe, args, argLine, timeoutMs));
    }
    if (typeof nativeVideo?.winRunElevatedAsync === 'function') {
      try {
        return Number(await nativeVideo.winRunElevatedAsync(resolvedExe, argLine, timeoutMs));
      } catch {
        return -1;
      }
    }
    if (typeof nativeVideo?.winRunElevated === 'function') {
      try {
        return Number(await Promise.resolve(nativeVideo.winRunElevated(resolvedExe, argLine, timeoutMs)));
      } catch {
        return -1;
      }
    }
    // Fallback when UniVideo.dll lacks ur_win_run_elevated.
    // Pass the Win32-quoted argLine as a single string so PowerShell 5.1 does
    // not split paths containing spaces (e.g. "%APPDATA%\Uni Remote").
    const argClause = argLine ? ` -ArgumentList ${psSingleQuote(argLine)}` : '';
    const script = [
      'try {',
      `  $p = Start-Process -FilePath ${psSingleQuote(resolvedExe)}${argClause} -Verb RunAs -WindowStyle Hidden -PassThru -Wait`,
      '  if ($null -eq $p) { exit 1 }',
      '  exit $p.ExitCode',
      '} catch [System.ComponentModel.Win32Exception] {',
      '  if ($_.Exception.NativeErrorCode -eq 1223) { exit 1223 }',
      '  exit 1',
      '} catch {',
      '  exit 1',
      '}',
    ].join('; ');
    try {
      await execFilePromise('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script,
      ], {
        windowsHide: true,
        timeout: timeoutMs + 5000,
        maxBuffer: 65536,
      });
      return 0;
    } catch (err) {
      const code = err?.code;
      if (code === 1223) return -2;
      if (typeof code === 'number' && Number.isInteger(code)) return code;
      return -1;
    }
  }

  function handlePipeMessage(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    if (msg.event === 'status' && msg.data && typeof msg.data === 'object') {
      lastHostStatus = sanitizeHostStatus(msg.data);
      onStatus?.(lastHostStatus);
      return;
    }
    if (msg.reqId !== undefined && pending.has(msg.reqId)) {
      const entry = pending.get(msg.reqId);
      clearTimeout(entry.timer);
      pending.delete(msg.reqId);
      if (msg.ok === true) {
        if (entry.viewerCommand && (msg.data?.mode !== 'service' ||
            msg.data.viewerLeaseSupported !== true ||
            msg.data.viewerReserved !== (entry.viewerCommand === 'acquireViewer') ||
            msg.data.viewerOwner !== (entry.viewerCommand === 'acquireViewer'))) {
          // A legacy or malformed acknowledgement is not proof of ownership.
          // Drop the socket in case a reservation did take effect.
          entry.conn.destroy();
          entry.reject(Error(t('main.winServiceClient.requestFailed')));
          return;
        }
        if (msg.data && typeof msg.data === 'object' && msg.data.mode === 'service') {
          lastHostStatus = sanitizeHostStatus(msg.data);
          entry.resolve(lastHostStatus);
          return;
        }
        entry.resolve(msg.data);
      } else {
        if (entry.viewerCommand === 'releaseViewer' && lastHostStatus?.viewerOwner) {
          entry.conn.destroy();
        }
        entry.reject(Error(typeof msg.error === 'string' && msg.error
          ? translateKnownMessage(msg.error)
          : t('main.winServiceClient.requestFailed')));
      }
    }
  }

  function scheduleReconnect() {
    if (disposed || !autoReconnect || reconnectTimer || socket) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (disposed || !autoReconnect || socket) return;
      void connectPipe({ keepReconnecting: true }).catch(() => {
        if (autoReconnect && !disposed) scheduleReconnect();
      });
    }, 1000);
    reconnectTimer.unref?.();
  }

  function startPollTimer() {
    if (pollTimer || !(pollMs > 0)) return;
    pollTimer = setInterval(() => {
      if (disposed || !socket || socket.destroyed) return;
      void sendCommand('status', {}, { autoConnect: false, timeoutMs: 2000 })
        .then(data => {
          // A later push in this same IPC chunk may supersede the poll,
          // including the socket's reservation ownership.
          if (!disposed && data && data === lastHostStatus) {
            onStatus?.(data);
          }
        })
        .catch(() => {});
    }, pollMs);
    pollTimer.unref?.();
  }

  function connectPipe({ keepReconnecting = true } = {}) {
    if (disposed) return Promise.reject(Error(t('main.winServiceClient.closed')));
    if (keepReconnecting) autoReconnect = true;
    if (socket && !socket.destroyed && socket.writable) return Promise.resolve();
    // Let the old connection reject outstanding calls and notify its owner
    // before another connection can replace it.
    if (socket) return Promise.reject(Error(t('main.winServiceClient.pipeLost')));
    if (connectPromise) return connectPromise;

    clearTimeout(reconnectTimer);
    reconnectTimer = null;

    connectPromise = new Promise((resolve, reject) => {
      let settled = false;
      const conn = netModule.createConnection(pipePath);
      connecting = conn;
      conn.setEncoding('utf8');
      let buffer = '';

      conn.once('connect', () => {
        if (disposed || connecting !== conn) {
          conn.destroy();
          if (!settled) { settled = true; reject(Error(t('main.winServiceClient.closed'))); }
          return;
        }
        connecting = null;
        connectPromise = null;
        socket = conn;
        startPollTimer();
        if (!settled) { settled = true; resolve(); }
      });

      conn.on('data', chunk => {
        if (conn !== socket) return;
        buffer += chunk;
        if (Buffer.byteLength(buffer, 'utf8') > MAX_IPC_LINE_BYTES * 2) {
          conn.destroy();
          return;
        }
        let nl;
        while (conn === socket && !conn.destroyed && (nl = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          try {
            handlePipeMessage(JSON.parse(line));
          } catch {}
        }
      });

      conn.on('error', err => {
        if (!settled) {
          settled = true;
          if (connecting === conn) {
            connecting = null;
            connectPromise = null;
          }
          reject(err);
        }
      });

      conn.once('close', () => {
        const wasActive = socket === conn;
        if (wasActive) {
          socket = null;
          lastHostStatus = null;
          clearInterval(pollTimer);
          pollTimer = null;
          rejectAllPending(t('main.winServiceClient.pipeLost'));
          onDisconnect?.();
        }
        if (!settled) {
          settled = true;
          if (connecting === conn) {
            connecting = null;
            connectPromise = null;
          }
          reject(Error(t('main.winServiceClient.pipeConnectFailed')));
        }
        if (autoReconnect && !disposed) scheduleReconnect();
      });
    });

    return connectPromise;
  }

  function disconnectPipe() {
    autoReconnect = false;
    clearInterval(pollTimer);
    pollTimer = null;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    const old = socket;
    const opening = connecting;
    socket = null;
    connecting = null;
    connectPromise = null;
    lastHostStatus = null;
    rejectAllPending(t('main.winServiceClient.pipeDisconnected'));
    opening?.destroy();
    if (old) {
      try { old.destroy(); } catch {}
    }
  }

  async function sendCommand(cmd, args = {}, { timeoutMs = DEFAULT_RPC_TIMEOUT_MS, autoConnect = true } = {}) {
    if (disposed) throw Error(t('main.winServiceClient.closed'));
    const viewerCommand = cmd === 'acquireViewer' || cmd === 'releaseViewer';
    // Never transport a role change to a newly reconnected service socket.
    if ((!socket || socket.destroyed) && autoConnect && !viewerCommand) {
      await connectPipe({ keepReconnecting: autoReconnect });
    }
    if (!socket || socket.destroyed || !socket.writable) {
      throw Error(t('main.winServiceClient.notConnected'));
    }
    if (viewerCommand && lastHostStatus && !lastHostStatus.viewerLeaseSupported) {
      throw Error(t('main.winServiceHost.unsupportedCmd'));
    }
    const conn = socket;
    const reqId = nextReqId++;
    const payload = { ...(args && typeof args === 'object' ? args : {}), reqId, cmd };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(reqId);
        // The service could have committed the change before the reply was
        // lost. Disconnect the original socket so the lease cannot leak.
        if (viewerCommand) conn.destroy();
        reject(Error(t('main.winServiceClient.timeout')));
      }, timeoutMs);
      timer.unref?.();
      pending.set(reqId, { resolve, reject, timer, conn, viewerCommand: viewerCommand ? cmd : null });
      try {
        conn.write(JSON.stringify(payload) + '\n');
      } catch (err) {
        clearTimeout(timer);
        pending.delete(reqId);
        if (viewerCommand) conn.destroy();
        reject(err);
      }
    });
  }

  async function waitForPipeReady(timeoutMs = pipeWaitMs) {
    const deadline = Date.now() + timeoutMs;
    while (!disposed && Date.now() <= deadline) {
      try {
        await connectPipe({ keepReconnecting: false });
        const conn = socket;
        const data = await sendCommand('status', {}, { timeoutMs: 1500, autoConnect: false });
        if (conn !== socket || conn.destroyed || !conn.writable) return null;
        if (data?.mode === 'service' && lastHostStatus) {
          autoReconnect = true;
          return lastHostStatus;
        }
      } catch {
        disconnectPipe();
      }
      if (Date.now() >= deadline) break;
      await waitFn(200);
    }
    return null;
  }

  async function enableService({
    userData,
    appDir = '',
    electronExe,
    stopLocalHost,
    restoreLocalHost,
    hasActiveSession,
  } = {}) {
    if (busy) return { ok: false, error: t('main.winServiceClient.busy') };
    if (!supported) {
      return { ok: false, error: t('main.winServiceClient.exeNotFoundEnable') };
    }
    if (hasActiveSession?.()) {
      return { ok: false, error: t('main.winServiceClient.activeSessionEnable') };
    }
    if (!electronExe || typeof electronExe !== 'string') {
      return { ok: false, error: t('main.winServiceClient.missingExePath') };
    }

    busy = true;
    let wasLocalEnabled = false;
    try {
      wasLocalEnabled = Boolean(await stopLocalHost?.());
      const args = ['install', '--electron', electronExe];
      if (typeof appDir === 'string' && appDir) args.push('--app', appDir);
      if (typeof userData === 'string' && userData) args.push('--import-from', userData);
      args.push('--start');

      const exitCode = await runElevatedHelper(args, DEFAULT_ELEVATED_TIMEOUT_MS);
      if (exitCode !== 0) {
        if (wasLocalEnabled) {
          try { await restoreLocalHost?.(); } catch {}
        }
        const status = await queryStatus();
        const cancelled = exitCode === -2;
        return {
          ok: false,
          cancelled,
          exitCode,
          status,
          error: cancelled
            ? t('main.winServiceClient.enableUacCancelled')
            : exitCode === 5
              ? t('main.winServiceClient.enableNeedAdmin')
              : t('main.winServiceClient.enableFailedCode', { code: exitCode }),
        };
      }

      const hostStatus = await waitForPipeReady(pipeWaitMs);
      const status = await queryStatus();
      if (!status.running && !hostStatus) {
        if (wasLocalEnabled) {
          try { await restoreLocalHost?.(); } catch {}
        }
        return {
          ok: false,
          status,
          error: t('main.winServiceClient.enableStartFailed'),
        };
      }
      if (hostStatus) {
        onStatus?.(hostStatus);
      } else {
        autoReconnect = true;
        scheduleReconnect();
      }
      return { ok: true, status, hostStatus };
    } catch (error) {
      if (wasLocalEnabled) {
        try { await restoreLocalHost?.(); } catch {}
      }
      const status = await queryStatus().catch(() => parseServiceStatusJson('', supported));
      return {
        ok: false,
        status,
        error: error?.message ? translateKnownMessage(error.message) : t('main.winServiceClient.enableFailedFallback'),
      };
    } finally {
      busy = false;
    }
  }

  async function disableService({
    userData,
    uninstall = false,
    wasRunning,
    startLocalHost,
    reloadUserData,
    hasActiveSession,
  } = {}) {
    if (busy) return { ok: false, error: t('main.winServiceClient.busy') };
    if (!supported) {
      return { ok: false, error: t('main.winServiceClient.exeNotFoundManage') };
    }
    if (hasActiveSession?.()) {
      return { ok: false, error: t('main.winServiceClient.activeSessionDisable') };
    }

    busy = true;
    try {
      // Only a live service owns the latest trust and sharing preferences.
      // An uninstall after returning to user mode must leave that profile alone.
      const handoff = wasRunning === undefined ? (await queryStatus()).running : wasRunning === true;
      if (hasActiveSession?.()) {
        return { ok: false, error: t('main.winServiceClient.activeSessionDisable') };
      }
      disconnectPipe();
      const args = [uninstall ? 'uninstall' : 'stop'];
      if (handoff && typeof userData === 'string' && userData) args.push('--export-to', userData);

      const exitCode = await runElevatedHelper(args, DEFAULT_ELEVATED_TIMEOUT_MS);
      if (exitCode !== 0) {
        const status = await queryStatus();
        if (status.running) {
          void connectPipe({ keepReconnecting: true }).catch(() => {});
        }
        const cancelled = exitCode === -2;
        return {
          ok: false,
          cancelled,
          exitCode,
          status,
          error: cancelled
            ? t('main.winServiceClient.disableUacCancelled')
            : exitCode === 5
              ? t('main.winServiceClient.disableNeedAdmin')
              : t(uninstall ? 'main.winServiceClient.uninstallFailedCode' : 'main.winServiceClient.stopFailedCode', { code: exitCode }),
        };
      }

      lastHostStatus = null;
      if (handoff) {
        await reloadUserData?.();
        await startLocalHost?.();
      }
      const status = await queryStatus();
      return { ok: true, status };
    } catch (error) {
      const status = await queryStatus().catch(() => parseServiceStatusJson('', supported));
      if (status.running) {
        void connectPipe({ keepReconnecting: true }).catch(() => {});
      }
      return {
        ok: false,
        status,
        error: error?.message
          ? translateKnownMessage(error.message)
          : t(uninstall ? 'main.winServiceClient.uninstallFailedFallback' : 'main.winServiceClient.stopFailedFallback'),
      };
    } finally {
      busy = false;
    }
  }

  function close() {
    disposed = true;
    disconnectPipe();
  }

  return {
    supported,
    serviceExe: resolvedExe,
    pipePath,
    get busy() { return busy; },
    get connected() { return Boolean(socket && !socket.destroyed && socket.writable); },
    get lastHostStatus() { return lastHostStatus; },
    queryStatus,
    connectPipe,
    disconnectPipe,
    sendCommand,
    waitForPipeReady,
    enableService,
    disableService,
    close,
  };
}

module.exports = {
  PIPE_NAME,
  resolveServiceExe,
  quoteWinArg,
  formatWinArgs,
  isProcessElevated,
  parseServiceStatusJson,
  createWinServiceClient,
};
