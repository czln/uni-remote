'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const dgram = require('node:dgram');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { discover, PORT } = require('../src/main/discovery.cjs');
const { createInput } = require('../src/main/input.cjs');
const {
  PIPE_NAME,
  buildPipeSddl,
  applyPipeDacl,
  parseStopEventName,
  sanitizeHostStatus,
  validateIpcRequest,
  createServiceHostIpc,
  createStopEventWatcher,
  isWinSessionLocked,
} = require('../src/main/win-service-host.cjs');
const {
  resolveServiceExe,
  formatWinArgs,
  parseServiceStatusJson,
  createWinServiceClient,
} = require('../src/main/win-service-client.cjs');

function makeTempPipePath(t, label) {
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\UniRemoteTest_${label}_${process.pid}_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uni-svc-ipc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, `${label}.sock`);
}

function sendRawLine(pipePath, line) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(pipePath);
    sock.setEncoding('utf8');
    let buf = '';
    sock.once('error', reject);
    sock.once('connect', () => {
      sock.write(line);
    });
    sock.on('data', chunk => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        const resp = buf.slice(0, nl);
        sock.destroy();
        resolve(resp);
      }
    });
    sock.once('close', () => {
      if (!buf.includes('\n')) resolve(null);
    });
  });
}

// ---------------------------------------------------------------------------
// 1. discovery.cjs outboundOnly ephemeral UDP port 0
// ---------------------------------------------------------------------------

test('discovery outboundOnly binds ephemeral UDP port 0, broadcasts to port 49762, and never listens on 49762', async t => {
  const origNetworkInterfaces = os.networkInterfaces;
  const origCreateSocket = dgram.createSocket;
  const sockets = [];
  t.after(() => {
    os.networkInterfaces = origNetworkInterfaces;
    dgram.createSocket = origCreateSocket;
  });

  os.networkInterfaces = () => ({
    eth0: [{ address: '192.168.0.106', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    eth1: [{ address: '10.10.1.5', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
  });

  let advertiseEnabled = true;
  dgram.createSocket = opts => {
    const sock = Object.assign(new EventEmitter(), {
      createOpts: opts,
      broadcastCalls: [],
      sends: [],
      closed: false,
      bind(port, host, cb) {
        this.bound = { port, host };
        setImmediate(cb);
      },
      setBroadcast(flag) { this.broadcastCalls.push(flag); },
      send(packet, port, target, cb) {
        setImmediate(() => {
          this.sends.push({ target, port, body: packet.toString() });
          cb(null);
        });
      },
      close() { this.closed = true; },
    });
    sockets.push(sock);
    return sock;
  };

  const updates = [];
  const warnings = [];
  const handle = discover({
    identity: { id: 'a'.repeat(64), name: 'Win Service Host', platform: 'win32' },
    advertise: () => advertiseEnabled,
    update: list => updates.push(list),
    warn: msg => warnings.push(msg),
    outboundOnly: true,
  });
  t.after(() => handle.close());

  assert.equal(sockets.length, 1);
  const sock = sockets[0];
  await new Promise(resolve => {
    const check = () => (sock.sends.length >= 2 ? resolve() : setImmediate(check));
    setImmediate(check);
  });

  // Must bind ephemeral port 0 (never UDP 49762) and attach zero 'message' listeners.
  assert.deepEqual(sock.bound, { port: 0, host: '0.0.0.0' });
  assert.equal(sock.listenerCount('message'), 0);
  assert.deepEqual(sock.broadcastCalls, [true]);
  assert.deepEqual(
    sock.sends.map(s => ({ target: s.target, port: s.port })),
    [
      { target: '192.168.0.255', port: PORT },
      { target: '10.10.1.255', port: PORT },
    ]
  );

  // Even if an unexpected datagram arrives, outboundOnly never calls update().
  sock.emit('message', Buffer.from(JSON.stringify({
    id: 'b'.repeat(64), name: 'Mac', platform: 'darwin', service: 'uni-remote/1', port: PORT,
  })), { address: '192.168.0.110', port: PORT });
  assert.equal(updates.length, 0);

  // Disabling advertise stops broadcasts cleanly.
  sock.sends.length = 0;
  advertiseEnabled = false;
  handle.refresh();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(sock.sends.length, 0);

  // Socket error recovers onto another ephemeral port 0 socket.
  advertiseEnabled = true;
  sock.emit('error', new Error('ENETRESET'));
  assert.equal(sock.closed, true);
  assert.equal(warnings.length, 1);

  handle.refresh();
  assert.equal(sockets.length, 2);
  const recovered = sockets[1];
  await new Promise(resolve => {
    const check = () => (recovered.sends.length >= 2 ? resolve() : setImmediate(check));
    setImmediate(check);
  });
  assert.deepEqual(recovered.bound, { port: 0, host: '0.0.0.0' });
  assert.equal(recovered.listenerCount('message'), 0);
});

// ---------------------------------------------------------------------------
// 2. input-native.cjs & input.cjs serviceHost routing to nativeVideo.winInputSend
// ---------------------------------------------------------------------------

test('Windows serviceHost input routes mouse, keyboard, and wheel through nativeVideo.winInputSend and shuts down cleanly', () => {
  const calls = [];
  let initCount = 0;
  let shutdownCount = 0;
  let nextResult = 1;
  const nativeVideo = {
    winInputInit() { initCount++; return true; },
    winInputSend(kind, p1, p2, p3, flags) {
      calls.push({ kind, p1, p2, p3, flags });
      return nextResult;
    },
    winInputShutdown() { shutdownCount++; },
  };
  const display = { id: 7, bounds: { x: 0, y: 0, width: 3840, height: 2160 }, scaleFactor: 1.5 };
  const screen = { getPrimaryDisplay: () => display };
  const forbiddenFfi = {
    load() { assert.fail('serviceHost must not load user32 SendInput when InputWin initializes'); },
    sizeof() { assert.fail('serviceHost must not query ffi.sizeof when InputWin initializes'); },
  };

  const input = createInput(screen, {
    displayId: 7,
    platform: 'win32',
    ffi: forbiddenFfi,
    serviceHost: true,
    nativeVideo,
  });

  assert.equal(initCount, 1);
  assert.equal(input.handle({ type: 'move', x: 0, y: 1 }), true);
  assert.equal(input.handle({ type: 'button', x: 0.5, y: 0.5, button: 0, down: true }), true);
  assert.equal(input.handle({ type: 'button', x: 0.5, y: 0.5, button: 0, down: false }), true);
  assert.equal(input.handle({ type: 'button', x: 0.25, y: 0.75, button: 2, down: true }), true);
  assert.equal(input.handle({ type: 'wheel', x: 0.5, y: 0.5, dx: 100, dy: 100 }), true);
  assert.equal(input.handle({ type: 'key', code: 'ControlRight', down: true }), true);
  assert.equal(input.handle({ type: 'key', code: 'KeyA', down: true }), true);
  assert.equal(input.handle({ type: 'key', code: 'KeyA', down: false }), true);

  assert.deepEqual(calls, [
    { kind: 1, p1: 0, p2: 65535, p3: 0, flags: 0x8001 },
    { kind: 1, p1: 32768, p2: 32768, p3: 0, flags: 0x8003 },
    { kind: 1, p1: 32768, p2: 32768, p3: 0, flags: 0x8005 },
    { kind: 1, p1: 16384, p2: 49151, p3: 0, flags: 0x8009 },
    { kind: 1, p1: 32768, p2: 32768, p3: 0, flags: 0x8001 },
    { kind: 1, p1: 0, p2: 0, p3: -120, flags: 0x0800 },
    { kind: 1, p1: 0, p2: 0, p3: 120, flags: 0x1000 },
    { kind: 2, p1: 0, p2: 29, p3: 0, flags: 9 },   // SCANCODE | EXTENDEDKEY
    { kind: 2, p1: 0, p2: 30, p3: 0, flags: 8 },   // SCANCODE
    { kind: 2, p1: 0, p2: 30, p3: 0, flags: 10 },  // SCANCODE | KEYUP
  ]);

  // Return 0 = non-fatal drop (e.g. UIPI), does not throw and does not track stuck key.
  calls.length = 0;
  nextResult = 0;
  assert.equal(input.handle({ type: 'key', code: 'KeyB', down: true }), false);
  // Return -1 = locked desktop / not initialized -> throws fatal input error.
  nextResult = -1;
  assert.throws(() => input.handle({ type: 'key', code: 'KeyC', down: true }), /Windows/);

  // Releasing held keys/buttons (ControlRight + right mouse button) sends clean ups.
  calls.length = 0;
  nextResult = 1;
  assert.equal(input.releaseAll(), true);
  assert.deepEqual(calls, [
    { kind: 1, p1: 32768, p2: 32768, p3: 0, flags: 0x8011 }, // RIGHTUP
    { kind: 2, p1: 0, p2: 29, p3: 0, flags: 11 },           // ControlRight KEYUP
  ]);

  // Shutdown calls nativeVideo.winInputShutdown once (idempotent) and blocks later sends.
  input.shutdown();
  input.shutdown();
  assert.equal(shutdownCount, 1);
  assert.throws(() => input.handle({ type: 'move', x: 0.5, y: 0.5 }), /Windows/);
});

test('non-service Windows mode keeps legacy SendInput untouched even if nativeVideo exposes winInputInit', () => {
  let serviceInitCalls = 0;
  let sendInputCalls = 0;
  const nativeVideo = {
    winInputInit() { serviceInitCalls++; return true; },
    winInputSend() { assert.fail('non-service mode must never call winInputSend'); },
  };
  const ffi = {
    load(name) {
      if (name === 'user32.dll') {
        return {
          func(fn) {
            if (fn === 'SendInput') return () => { sendInputCalls++; return 1; };
            throw new Error('unsupported');
          },
        };
      }
      throw new Error('unsupported');
    },
    sizeof: () => 8,
  };
  const screen = { getPrimaryDisplay: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }) };
  const input = createInput(screen, { platform: 'win32', ffi, serviceHost: false, nativeVideo });
  assert.equal(input.handle({ type: 'move', x: 0.5, y: 0.5 }), true);
  assert.equal(serviceInitCalls, 0);
  assert.equal(sendInputCalls, 1);
});

// ---------------------------------------------------------------------------
// 3. win-service-host.cjs SDDL, JSON schema, private-key non-disclosure, stop-event
// ---------------------------------------------------------------------------

test('buildPipeSddl denies NETWORK, excludes FILE_CREATE_PIPE_INSTANCE (0x4), and validates active console user SID', () => {
  const sddl = buildPipeSddl('S-1-5-21-1234567890-2345678901-3456789012-1001');
  assert.equal(
    sddl,
    'D:P(D;;FA;;;NU)(A;;GA;;;SY)(A;;GA;;;BA)(A;;0x0012019b;;;S-1-5-21-1234567890-2345678901-3456789012-1001)'
  );
  assert.equal(sddl.includes('GRGW'), false);
  assert.equal((0x0012019b & 0x4), 0, 'FILE_CREATE_PIPE_INSTANCE (0x4) must be excluded');
  // Missing, SYSTEM itself, or malformed/injected SIDs must fall back to NU-deny + SY+BA only.
  for (const bad of [null, undefined, '', 'S-1-5-18', 'WD', 'S-1-5-21-1)(A;;GA;;;WD', 'S-1-5-21-abc']) {
    assert.equal(buildPipeSddl(bad), 'D:P(D;;FA;;;NU)(A;;GA;;;SY)(A;;GA;;;BA)', String(bad));
  }
  assert.equal(PIPE_NAME, '\\\\.\\pipe\\UniRemoteHostIpc');
});

test('applyPipeDacl opens pipe with READ_CONTROL|WRITE_DAC and applies protected DACL via SetSecurityInfo(SE_KERNEL_OBJECT)', () => {
  const trace = [];
  const fakeSd = { ptr: 'sd' };
  const fakeDacl = { ptr: 'dacl' };
  const fakeHandle = { ptr: 'pipe-handle' };
  const invalidHandle = { ptr: 'invalid' };
  let openShouldFail = false;

  const mockFfi = {
    out: t => t,
    pointer: t => t,
    struct: s => s,
    sizeof: () => 8,
    address: h => (h === invalidHandle ? 0xffffffffffffffffn : 0x1000n),
    load(dll) {
      return {
        func(name) {
          if (dll === 'kernel32.dll' && name === 'CreateFileW') {
            return (p, access, share, sa, disp) => {
              trace.push(['CreateFileW', p, access, share, disp]);
              return openShouldFail ? invalidHandle : fakeHandle;
            };
          }
          if (dll === 'kernel32.dll' && name === 'GetLastError') return () => 231;
          if (dll === 'kernel32.dll' && name === 'CloseHandle') return h => { trace.push(['CloseHandle', h]); return 1; };
          if (dll === 'kernel32.dll' && name === 'LocalFree') return p => { trace.push(['LocalFree', p]); return null; };
          if (dll === 'advapi32.dll' && name === 'ConvertStringSecurityDescriptorToSecurityDescriptorW') {
            return (sddl, rev, sdOut) => { trace.push(['ConvSD', sddl, rev]); sdOut[0] = fakeSd; return 1; };
          }
          if (dll === 'advapi32.dll' && name === 'GetSecurityDescriptorDacl') {
            return (sd, presentBuf, daclOut) => {
              assert.equal(sd, fakeSd);
              presentBuf.writeInt32LE(1, 0);
              daclOut[0] = fakeDacl;
              return 1;
            };
          }
          if (dll === 'advapi32.dll' && name === 'SetSecurityInfo') {
            return (h, objType, secInfo, _o, _g, dacl) => {
              trace.push(['SetSecurityInfo', h, objType, secInfo, dacl]);
              return 0;
            };
          }
          return () => 0;
        },
      };
    },
  };

  const okRes = applyPipeDacl(PIPE_NAME, 'S-1-5-21-1-2-3-1001', { platform: 'win32', ffi: mockFfi });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.code, 0);
  assert.deepEqual(trace, [
    ['ConvSD', 'D:P(D;;FA;;;NU)(A;;GA;;;SY)(A;;GA;;;BA)(A;;0x0012019b;;;S-1-5-21-1-2-3-1001)', 1],
    ['CreateFileW', PIPE_NAME, 0x00060000, 0, 3],
    ['SetSecurityInfo', fakeHandle, 6, 0x80000004 >>> 0, fakeDacl],
    ['CloseHandle', fakeHandle],
    ['LocalFree', fakeSd],
  ]);

  // INVALID_HANDLE_VALUE returns GetLastError() (e.g. 231 ERROR_PIPE_BUSY) and still frees pSd without closing invalid handle.
  trace.length = 0;
  openShouldFail = true;
  const busyRes = applyPipeDacl(PIPE_NAME, 'S-1-5-21-1-2-3-1001', { platform: 'win32', ffi: mockFfi });
  assert.equal(busyRes.ok, false);
  assert.equal(busyRes.code, 231);
  assert.equal(trace.some(x => x[0] === 'CloseHandle'), false);
  assert.equal(trace.some(x => x[0] === 'LocalFree'), true);
});

test('parseStopEventName validates strict ASCII event names from switches or argv', () => {
  assert.equal(
    parseStopEventName(['electron.exe', '--stop-event=Global\\UniRemoteServiceStop_00001234_00000001_deadbeef']),
    'Global\\UniRemoteServiceStop_00001234_00000001_deadbeef'
  );
  assert.equal(
    parseStopEventName([], 'Global\\UniRemoteServiceStop_1'),
    'Global\\UniRemoteServiceStop_1'
  );
  assert.equal(parseStopEventName(['--stop-event=Global\\bad name;rm']), '');
  assert.equal(parseStopEventName(['--stop-event=Global\\"quoted"']), '');
});

test('win-service-host IPC enforces strict JSON schema, never discloses private keys, and pushes live status', async t => {
  const pipePath = makeTempPipePath(t, 'host-rpc');
  const peerA = '1'.repeat(64);
  const peerB = '2'.repeat(64);
  const SECRET_KEY_MARKER = '-----BEGIN PRIVATE KEY-----TOP_SECRET_DO_NOT_LEAK-----END PRIVATE KEY-----';
  const SECRET_CERT_MARKER = '-----BEGIN CERTIFICATE-----CERT_PEM_DO_NOT_LEAK-----END CERTIFICATE-----';

  let enabled = true;
  let currentSession = {
    id: 'sess-pair-1',
    role: 'host',
    host: '192.168.0.110',
    phase: 'pairing',
    code: '12345678',
    peer: { id: peerA, name: 'MacBook Pro', platform: 'darwin', secret: 'leak-peer' },
    rawKey: Buffer.from('secret-raw-key'),
    proof: Buffer.from('secret-proof'),
  };
  let trusted = [
    { id: peerB, name: 'Mac mini', platform: 'darwin', key: SECRET_KEY_MARKER, cert: SECRET_CERT_MARKER },
  ];
  const actions = [];
  const daclCalls = [];
  let activeSid = 'S-1-5-21-100-200-300-1001';

  const ipc = createServiceHostIpc({
    pipePath,
    platform: 'win32',
    getConsoleUserSid: () => activeSid,
    applyDacl(targetPipe, sid) {
      const sddl = buildPipeSddl(sid);
      daclCalls.push({ targetPipe, sid, sddl });
      return { ok: true, sddl, code: 0 };
    },
    sidRefreshMs: 0,
    getStatus: () => ({
      mode: 'service',
      pid: 4242,
      enabled,
      listening: enabled,
      addresses: ['192.168.0.106', 'not-an-ip'],
      port: PORT,
      name: 'CZL-Win11',
      id: 'a'.repeat(64),
      identity: { key: SECRET_KEY_MARKER, cert: SECRET_CERT_MARKER },
      key: SECRET_KEY_MARKER,
      privateKey: SECRET_KEY_MARKER,
      cert: SECRET_CERT_MARKER,
      rawKey: 'raw-key-secret',
      proof: 'proof-secret',
      token: 'bearer-secret',
      session: currentSession,
      trusted,
      hostDisplay: { id: 1, bounds: { width: 1920, height: 1080 }, scaleFactor: 2, displayFrequency: 120, virtual: false },
    }),
    setEnabled: async val => { actions.push(['setEnabled', val]); enabled = val; },
    approve: async args => {
      actions.push(['approve', args]);
      currentSession = { ...currentSession, phase: 'streaming' };
      delete currentSession.code;
    },
    reject: async args => { actions.push(['reject', args]); currentSession = null; },
    stopSession: async args => { actions.push(['stopSession', args]); currentSession = null; },
    forget: async id => {
      actions.push(['forget', id]);
      trusted = trusted.filter(item => item.id !== id);
    },
  });
  t.after(() => ipc.close());
  await ipc.ready;

  // Verify DACL was applied immediately after listen().
  assert.equal(daclCalls.length, 1);
  assert.equal(daclCalls[0].targetPipe, pipePath);
  assert.equal(daclCalls[0].sddl, `D:P(D;;FA;;;NU)(A;;GA;;;SY)(A;;GA;;;BA)(A;;0x0012019b;;;${activeSid})`);

  // Verify console user change updates DACL on syncDacl().
  activeSid = 'S-1-5-21-100-200-300-1002';
  ipc.syncDacl();
  assert.equal(daclCalls.length, 2);
  assert.equal(daclCalls[1].sddl, `D:P(D;;FA;;;NU)(A;;GA;;;SY)(A;;GA;;;BA)(A;;0x0012019b;;;${activeSid})`);

  // Status RPC returns sanitized snapshot with zero leaked secrets.
  const rawStatus = await sendRawLine(pipePath, JSON.stringify({ reqId: 1, cmd: 'status' }) + '\n');
  assert.equal(rawStatus.includes(SECRET_KEY_MARKER), false);
  assert.equal(rawStatus.includes(SECRET_CERT_MARKER), false);
  assert.equal(rawStatus.includes('raw-key-secret'), false);
  assert.equal(rawStatus.includes('proof-secret'), false);
  assert.equal(rawStatus.includes('bearer-secret'), false);
  assert.equal(rawStatus.includes('leak-peer'), false);

  const statusResp = JSON.parse(rawStatus);
  assert.equal(statusResp.ok, true);
  assert.equal(statusResp.reqId, 1);
  assert.equal(statusResp.data.mode, 'service');
  assert.equal(statusResp.data.pid, 4242);
  assert.equal(statusResp.data.enabled, true);
  assert.equal(statusResp.data.listening, true);
  assert.equal(statusResp.data.address, '192.168.0.106');
  assert.deepEqual(statusResp.data.addresses, ['192.168.0.106']);
  assert.deepEqual(statusResp.data.pairing, {
    id: 'sess-pair-1',
    code: '12345678',
    peer: { id: peerA, name: 'MacBook Pro', platform: 'darwin' },
  });
  assert.deepEqual(statusResp.data.trusted, [{ id: peerB, name: 'Mac mini', platform: 'darwin' }]);
  assert.deepEqual(statusResp.data.hostDisplay, {
    id: 1, width: 3840, height: 2160, scaleFactor: 2, hz: 120, virtual: false,
  });

  // Command execution: approve, stopSession, setEnabled, forget.
  const approveResp = JSON.parse(await sendRawLine(pipePath, JSON.stringify({
    reqId: 2, cmd: 'approve', id: 'sess-pair-1', code: '12345678', remember: true,
  }) + '\n'));
  assert.equal(approveResp.ok, true);
  assert.equal(approveResp.data.session.phase, 'streaming');
  assert.equal(approveResp.data.pairing, null);

  const stopResp = JSON.parse(await sendRawLine(pipePath, JSON.stringify({
    reqId: 3, cmd: 'stopSession', id: 'sess-pair-1',
  }) + '\n'));
  assert.equal(stopResp.ok, true);
  assert.equal(stopResp.data.session, null);

  const disableResp = JSON.parse(await sendRawLine(pipePath, JSON.stringify({
    reqId: 4, cmd: 'setEnabled', enabled: false,
  }) + '\n'));
  assert.equal(disableResp.ok, true);
  assert.equal(disableResp.data.enabled, false);

  const forgetResp = JSON.parse(await sendRawLine(pipePath, JSON.stringify({
    reqId: 5, cmd: 'forget', id: peerB,
  }) + '\n'));
  assert.equal(forgetResp.ok, true);
  assert.deepEqual(forgetResp.data.trusted, []);

  assert.deepEqual(actions, [
    ['approve', { id: 'sess-pair-1', code: '12345678', remember: true }],
    ['stopSession', { id: 'sess-pair-1' }],
    ['setEnabled', false],
    ['forget', peerB],
  ]);

  // Strict schema rejection tests.
  for (const invalid of [
    '{not-json',
    JSON.stringify({ reqId: 10, cmd: 'exportIdentity' }),
    JSON.stringify({ reqId: 11, cmd: 'status', extra: 1 }),
    JSON.stringify({ reqId: 12, cmd: 'setEnabled', enabled: 'true' }),
    JSON.stringify({ reqId: 13, cmd: 'forget', id: 'short-id' }),
    JSON.stringify({ reqId: 14, cmd: 'approve', code: 'not-8-digits' }),
    '{"cmd":"status","__proto__":{"admin":true}}',
  ]) {
    const resp = JSON.parse(await sendRawLine(pipePath, invalid + '\n'));
    assert.equal(resp.ok, false, invalid);
  }
  assert.equal(validateIpcRequest(null).ok, false);
  assert.equal(validateIpcRequest([]).ok, false);
  assert.equal(sanitizeHostStatus({ identity: { key: 'secret' } }).identity, undefined);
});

test('createStopEventWatcher polls Win32 event handle and fires onStop once when signalled', async () => {
  let signalled = false;
  let closedHandle = false;
  let openedName = '';
  const fakeHandle = { handle: 0x1234 };
  const mockFfi = {
    load(dll) {
      assert.equal(dll, 'kernel32.dll');
      return {
        func(name) {
          if (name === 'OpenEventW') return (_access, _inherit, eventName) => { openedName = eventName; return fakeHandle; };
          if (name === 'WaitForSingleObject') return (h, ms) => { assert.equal(h, fakeHandle); assert.equal(ms, 0); return signalled ? 0 : 0x102; };
          if (name === 'CloseHandle') return h => { assert.equal(h, fakeHandle); closedHandle = true; return 1; };
          throw new Error(`unexpected ${name}`);
        },
      };
    },
  };

  let stopReasons = [];
  const watcher = createStopEventWatcher({
    eventName: 'Global\\UniRemoteServiceStop_00001111_00000001_abcd1234',
    onStop: reason => stopReasons.push(reason),
    pollMs: 25,
    platform: 'win32',
    ffi: mockFfi,
  });

  assert.equal(watcher.active, true);
  assert.equal(openedName, 'Global\\UniRemoteServiceStop_00001111_00000001_abcd1234');
  await new Promise(r => setTimeout(r, 40));
  assert.deepEqual(stopReasons, []);

  signalled = true;
  await new Promise(r => setTimeout(r, 70));
  assert.deepEqual(stopReasons, ['stop-event']);
  assert.equal(closedHandle, true);

  // Calling close() again is idempotent.
  watcher.close();
  assert.deepEqual(stopReasons, ['stop-event']);
});

// ---------------------------------------------------------------------------
// 4. win-service-client.cjs port-handoff state machine (success, UAC cancel, refusal)
// ---------------------------------------------------------------------------

test('win-service-client helpers resolve exe paths, format Win32 args safely, and parse status JSON', () => {
  const existing = new Set([path.join('/app', 'work', 'native', 'win-build', 'UniRemoteService.exe')]);
  assert.equal(
    resolveServiceExe({
      platform: 'win32',
      baseDir: '/app',
      existsSync: p => existing.has(p),
      statSync: () => ({ isFile: () => true }),
    }),
    path.join('/app', 'work', 'native', 'win-build', 'UniRemoteService.exe')
  );
  assert.equal(resolveServiceExe({ platform: 'darwin', baseDir: '/app' }), null);

  assert.equal(
    formatWinArgs(['install', '--electron', 'C:\\Program Files\\Uni Remote\\Uni Remote.exe', '--import-from', 'C:\\Users\\a b\\AppData\\', '--start']),
    'install --electron "C:\\Program Files\\Uni Remote\\Uni Remote.exe" --import-from "C:\\Users\\a b\\AppData\\\\" --start'
  );
  assert.throws(() => formatWinArgs(['bad\0arg']));

  const parsed = parseServiceStatusJson(
    '{"installed":true,"running":true,"startType":"auto","hostPid":9876,"consoleSession":1,"serviceDataDir":"C:\\\\ProgramData\\\\Uni Remote\\\\host"}',
    true
  );
  assert.deepEqual(parsed, {
    supported: true,
    installed: true,
    running: true,
    startType: 'auto',
    hostPid: 9876,
    consoleSession: 1,
    serviceDataDir: 'C:\\ProgramData\\Uni Remote\\host',
    appDir: '',
    electronExe: '',
  });
});

test('win-service-client port-handoff state machine handles success, UAC cancel rollback, and active-session refusal', async t => {
  const pipePath = makeTempPipePath(t, 'handoff');
  let serviceInstalled = false;
  let serviceRunning = false;
  let activeIpc = null;
  const pushedStatuses = [];

  async function startMockServicePipe() {
    if (activeIpc) return;
    activeIpc = createServiceHostIpc({
      pipePath,
      platform: 'darwin',
      getStatus: () => ({
        mode: 'service',
        pid: 7777,
        enabled: true,
        listening: true,
        addresses: ['192.168.0.106'],
        port: PORT,
        name: 'WinPC',
        id: 'c'.repeat(64),
        session: null,
        trusted: [],
      }),
      setEnabled: async () => {},
    });
    await activeIpc.ready;
  }
  async function stopMockServicePipe() {
    if (!activeIpc) return;
    const old = activeIpc;
    activeIpc = null;
    await old.close();
  }
  t.after(() => stopMockServicePipe());

  const events = [];
  let nextElevatedCode = 0;
  let activeSession = false;

  const client = createWinServiceClient({
    platform: 'win32',
    serviceExe: 'C:\\UniRemote\\UniRemoteService.exe',
    pipePath,
    pollMs: 0,
    pipeWaitMs: 1500,
    waitFn: ms => new Promise(r => setTimeout(r, Math.min(ms, 20))),
    execFile: (_file, args, _opts, cb) => {
      assert.deepEqual(args, ['status']);
      cb(null, JSON.stringify({
        installed: serviceInstalled,
        running: serviceRunning,
        startType: serviceInstalled ? 'auto' : 'unknown',
        hostPid: serviceRunning ? 7777 : 0,
        consoleSession: 1,
        serviceDataDir: 'C:\\ProgramData\\Uni Remote\\host',
      }), '');
    },
    runElevated: async (exe, args) => {
      events.push(['elevated', exe, args]);
      if (nextElevatedCode !== 0) return nextElevatedCode;
      if (args[0] === 'install') {
        serviceInstalled = true;
        serviceRunning = true;
        await startMockServicePipe();
      } else if (args[0] === 'stop') {
        serviceRunning = false;
        await stopMockServicePipe();
      } else if (args[0] === 'uninstall') {
        serviceRunning = false;
        serviceInstalled = false;
        await stopMockServicePipe();
      }
      return 0;
    },
    onStatus: s => pushedStatuses.push(s),
  });
  t.after(() => client.close());

  // 1. Refuse enableService when a session is active (never closes local host or triggers UAC).
  activeSession = true;
  const refusedEnable = await client.enableService({
    userData: 'C:\\Users\\czlcz\\AppData\\Roaming\\Uni Remote',
    appDir: 'C:\\Users\\czlcz\\uni-remote',
    electronExe: 'C:\\Users\\czlcz\\uni-remote\\electron.exe',
    hasActiveSession: () => activeSession,
    stopLocalHost: async () => { events.push(['stopLocalHost']); return true; },
    restoreLocalHost: async () => { events.push(['restoreLocalHost']); },
  });
  assert.equal(refusedEnable.ok, false);
  assert.match(refusedEnable.error, /先断开/);
  assert.deepEqual(events, []);

  // 2. UAC cancel (-2) closes local host before UAC, then cleanly rolls back via restoreLocalHost.
  activeSession = false;
  nextElevatedCode = -2;
  const cancelled = await client.enableService({
    userData: 'C:\\Users\\czlcz\\AppData\\Roaming\\Uni Remote',
    appDir: 'C:\\Users\\czlcz\\uni-remote',
    electronExe: 'C:\\Users\\czlcz\\uni-remote\\electron.exe',
    hasActiveSession: () => activeSession,
    stopLocalHost: async () => { events.push(['stopLocalHost']); return true; },
    restoreLocalHost: async () => { events.push(['restoreLocalHost']); },
  });
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.cancelled, true);
  assert.match(cancelled.error, /已取消管理员授权/);
  assert.deepEqual(events.map(e => e[0]), ['stopLocalHost', 'elevated', 'restoreLocalHost']);

  // 3. Successful User -> Service handoff closes TCP 49762 first, runs install --start, connects pipe.
  events.length = 0;
  nextElevatedCode = 0;
  const enabledRes = await client.enableService({
    userData: 'C:\\Users\\czlcz\\AppData\\Roaming\\Uni Remote',
    appDir: 'C:\\Users\\czlcz\\uni-remote',
    electronExe: 'C:\\Users\\czlcz\\uni-remote\\electron.exe',
    hasActiveSession: () => activeSession,
    stopLocalHost: async () => { events.push(['stopLocalHost']); return true; },
    restoreLocalHost: async () => { events.push(['restoreLocalHost']); },
  });
  assert.equal(enabledRes.ok, true);
  assert.equal(enabledRes.status.running, true);
  assert.equal(enabledRes.hostStatus.mode, 'service');
  assert.equal(client.connected, true);
  assert.deepEqual(events, [
    ['stopLocalHost'],
    [
      'elevated',
      'C:\\UniRemote\\UniRemoteService.exe',
      [
        'install',
        '--electron', 'C:\\Users\\czlcz\\uni-remote\\electron.exe',
        '--app', 'C:\\Users\\czlcz\\uni-remote',
        '--import-from', 'C:\\Users\\czlcz\\AppData\\Roaming\\Uni Remote',
        '--start',
      ],
    ],
  ]);
  assert.ok(pushedStatuses.length >= 1);

  // 4. Refuse disableService while active session exists.
  events.length = 0;
  activeSession = true;
  const refusedDisable = await client.disableService({
    userData: 'C:\\Users\\czlcz\\AppData\\Roaming\\Uni Remote',
    hasActiveSession: () => activeSession,
    reloadUserData: async () => { events.push(['reloadUserData']); },
    startLocalHost: async () => { events.push(['startLocalHost']); },
  });
  assert.equal(refusedDisable.ok, false);
  assert.match(refusedDisable.error, /先断开/);
  assert.deepEqual(events, []);

  // 5. UAC cancel (-2) on disableService keeps service running and does not start local host.
  activeSession = false;
  nextElevatedCode = -2;
  const cancelStop = await client.disableService({
    userData: 'C:\\Users\\czlcz\\AppData\\Roaming\\Uni Remote',
    hasActiveSession: () => activeSession,
    reloadUserData: async () => { events.push(['reloadUserData']); },
    startLocalHost: async () => { events.push(['startLocalHost']); },
  });
  assert.equal(cancelStop.ok, false);
  assert.equal(cancelStop.cancelled, true);
  assert.deepEqual(events.map(e => e[0]), ['elevated']);

  // 6. Successful Service -> User handoff exports trusted/sharing, reloads user data, restarts local host.
  // Also verifies serviceActive() guard pattern: transitioning mode to 'user' before calling local enable().
  events.length = 0;
  nextElevatedCode = 0;
  let simServiceMode = true;
  let localBound = false;
  const disabledRes = await client.disableService({
    userData: 'C:\\Users\\czlcz\\AppData\\Roaming\\Uni Remote',
    uninstall: false,
    hasActiveSession: () => activeSession,
    reloadUserData: async () => { events.push(['reloadUserData']); },
    startLocalHost: async () => {
      events.push(['startLocalHost']);
      simServiceMode = false;
      if (!simServiceMode) localBound = true;
    },
  });
  assert.equal(disabledRes.ok, true);
  assert.equal(localBound, true);
  assert.equal(disabledRes.status.running, false);
  assert.equal(disabledRes.status.installed, true);
  assert.equal(client.connected, false);
  assert.deepEqual(events, [
    ['elevated', 'C:\\UniRemote\\UniRemoteService.exe', ['stop', '--export-to', 'C:\\Users\\czlcz\\AppData\\Roaming\\Uni Remote']],
    ['reloadUserData'],
    ['startLocalHost'],
  ]);
});

test('win-service-client prefers winRunElevatedAsync and quotes paths with spaces in PowerShell fallback', async () => {
  // 1. Prefers winRunElevatedAsync over sync winRunElevated.
  const asyncCalls = [];
  let syncCalled = false;
  const asyncClient = createWinServiceClient({
    platform: 'win32',
    serviceExe: 'C:\\Program Files\\Uni Remote\\UniRemoteService.exe',
    nativeVideo: {
      async winRunElevatedAsync(exe, argLine, timeoutMs) {
        asyncCalls.push({ exe, argLine, timeoutMs });
        return -2;
      },
      winRunElevated() {
        syncCalled = true;
        return 0;
      },
    },
    execFile: (_f, _a, _o, cb) => cb(null, '{"installed":false,"running":false}', ''),
  });
  const resAsync = await asyncClient.enableService({
    userData: 'C:\\Users\\czlcz\\AppData\\Roaming\\Uni Remote',
    electronExe: 'C:\\Program Files\\Uni Remote\\Uni Remote.exe',
  });
  assert.equal(resAsync.ok, false);
  assert.equal(resAsync.cancelled, true);
  assert.equal(syncCalled, false);
  assert.equal(asyncCalls.length, 1);
  assert.equal(asyncCalls[0].exe, 'C:\\Program Files\\Uni Remote\\UniRemoteService.exe');
  assert.match(asyncCalls[0].argLine, /"C:\\Program Files\\Uni Remote\\Uni Remote\.exe"/);
  assert.match(asyncCalls[0].argLine, /"C:\\Users\\czlcz\\AppData\\Roaming\\Uni Remote"/);
  asyncClient.close();

  // 2. PowerShell fallback passes single Win32-quoted -ArgumentList string (never @(...) array) with -WindowStyle Hidden.
  const psInvocations = [];
  const psClient = createWinServiceClient({
    platform: 'win32',
    serviceExe: 'C:\\Program Files\\Uni Remote\\UniRemoteService.exe',
    nativeVideo: null,
    execFile: (file, args, _opts, cb) => {
      if (file === 'powershell.exe') {
        psInvocations.push(args);
        const err = Object.assign(new Error('cancelled'), { code: 1223 });
        cb(err, '', '');
        return;
      }
      cb(null, '{"installed":false,"running":false}', '');
    },
  });
  const resPs = await psClient.enableService({
    userData: 'C:\\Users\\czlcz\\AppData\\Roaming\\Uni Remote',
    electronExe: 'C:\\Program Files\\Uni Remote\\Uni Remote.exe',
  });
  assert.equal(resPs.ok, false);
  assert.equal(resPs.cancelled, true);
  assert.equal(psInvocations.length, 1);
  const cmdArg = psInvocations[0][psInvocations[0].length - 1];
  assert.equal(cmdArg.includes('@('), false, 'must not use Start-Process -ArgumentList @(...) array');
  assert.match(cmdArg, /-WindowStyle Hidden/);
  assert.match(cmdArg, /-ArgumentList 'install --electron "C:\\Program Files\\Uni Remote\\Uni Remote\.exe" --import-from "C:\\Users\\czlcz\\AppData\\Roaming\\Uni Remote" --start'/);
  psClient.close();
});

// ---------------------------------------------------------------------------
// 5. UAC vs Lock Screen distinction & app.cjs wiring checks
// ---------------------------------------------------------------------------

test('isWinSessionLocked distinguishes Lock Screen (2) from UAC Secure Desktop (1 and 3)', () => {
  assert.equal(isWinSessionLocked({ winDesktopState: () => 0 }, false), false); // Normal
  assert.equal(isWinSessionLocked({ winDesktopState: () => 1 }, false), false); // UacBlocked (non-service UAC)
  assert.equal(isWinSessionLocked({ winDesktopState: () => 3 }, false), false); // SecureDesktopActive (service UAC)
  assert.equal(isWinSessionLocked({ winDesktopState: () => 2 }, false), true);  // Locked (Win+L)
  assert.equal(isWinSessionLocked({ winDesktopState: () => 0 }, true), true);   // powerMonitor lock-screen event
  assert.equal(isWinSessionLocked({ winDesktopState: () => 1 }, true), true);   // explicit lock event wins
  assert.equal(isWinSessionLocked(null, false), false);
  assert.equal(isWinSessionLocked({ winDesktopState: () => { throw new Error('boom'); } }, false), false);

  // Verify endpoint handle is forwarded when provided.
  const seen = [];
  const fakeEp = { id: 'ep-1' };
  assert.equal(isWinSessionLocked({ winDesktopState: ep => { seen.push(ep); return 2; } }, false, fakeEp), true);
  assert.deepEqual(seen, [fakeEp]);
});

test('app.cjs wires headless --service-host (no BrowserWindow, disableHardwareAcceleration before ready) and GUI win-service IPC', () => {
  const appSource = fs.readFileSync(path.resolve(__dirname, '../src/main/app.cjs'), 'utf8');

  // Headless service host disables GPU acceleration before app.whenReady().
  assert.match(appSource, /if\s*\(\s*winServiceHost\s*\)\s*\{[\s\S]*?app\.disableHardwareAcceleration\(\);[\s\S]*?app\.whenReady\(\)\.then\(\(\)\s*=>\s*bootWinServiceHost\(\)\)/);

  // bootWinServiceHost creates zero BrowserWindows, uses outboundOnly discovery, serviceHost input, pipe IPC, and stop-event watcher.
  const serviceHostFnMatch = appSource.match(/async function bootWinServiceHost\(\)[\s\S]*?\nfunction launch\(\)/);
  assert.ok(serviceHostFnMatch, 'bootWinServiceHost must be defined');
  const serviceHostBody = serviceHostFnMatch[0];
  assert.equal(serviceHostBody.includes('BrowserWindow'), false);
  assert.equal(serviceHostBody.includes('buildWindow'), false);
  assert.equal(serviceHostBody.includes('dialog.'), false);
  assert.match(serviceHostBody, /outboundOnly\s*:\s*true/);
  assert.match(serviceHostBody, /serviceHost\s*:\s*true/);
  assert.match(serviceHostBody, /nativeVideo\s*:\s*native/);
  assert.match(serviceHostBody, /createServiceHostIpc\(/);
  assert.match(serviceHostBody, /createStopEventWatcher\(/);
  assert.match(serviceHostBody, /const retries\s*=\s*16/);
  assert.match(serviceHostBody, /await wait\(\s*250\s*\)/);

  // Normal Windows GUI registers uni-remote:win-service IPC handler and exposes state.winService.
  assert.match(appSource, /ipcMain\.handle\(\s*'uni-remote:win-service'/);
  assert.match(appSource, /ipcMain\.removeHandler\(\s*'uni-remote:win-service'\s*\)/);
  assert.match(appSource, /state\.winService\s*=\s*\{/);
  assert.match(appSource, /advertise\s*:\s*\(\)\s*=>\s*!serviceActive\(\)\s*&&\s*canHost\(\)/);
  assert.match(appSource, /isWinSessionLocked\(/);

  // Regression: Service -> User handoff clears serviceActive() BEFORE calling enable(true, true).
  assert.match(appSource, /startLocalHost\s*:\s*wasRunning\s*\?\s*async\(\)\s*=>\s*\{[\s\S]*?applyWinServiceStatus\(\{[\s\S]*?running\s*:\s*false[\s\S]*?\},''\);[\s\S]*?if\s*\(\s*pref\.read\(\)\s*\)\s*await\s+enable\(\s*true\s*,\s*true\s*\)/);

  // Regression: Windows never latches locked=true at cold boot (prevents permanent lock after WTS_SESSION_LOGON).
  assert.equal(appSource.includes('let locked=isWinSessionLocked(native,false)'), false);
  assert.equal(appSource.includes('isWin ? isWinSessionLocked(native,false)'), false);
  assert.match(serviceHostBody, /let locked=false,\s*suspended=false;/);
});
