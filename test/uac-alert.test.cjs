'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const vm = require('node:vm');
const { setImmediate: drain } = require('node:timers/promises');

const { makePairing } = require('../src/main/pairing.cjs');
const { Controller } = require('../src/main/session.cjs');

const indexPath = path.resolve(__dirname, '../src/renderer/index.html');
const stylePath = path.resolve(__dirname, '../src/renderer/style.css');
const preloadPath = path.resolve(__dirname, '../src/main/preload.cjs');

const UAC_VIEWER_COPY = 'Windows 正在显示 UAC 安全桌面：当前非系统服务模式无法查看或操作，请在被控端处理，或切换为系统服务模式。';
const WIN_USER_NOTICE = '当前为非系统服务模式：遇到 UAC 安全桌面弹窗时无法远程查看或点击，将自动暂停画面并提示控制端。';
const WIN_SERVICE_NOTICE = '系统服务模式运行中 · 支持 UAC 安全桌面';
const HOST_STREAMING_UAC_HINT = '非系统服务模式遇到 UAC 安全桌面时画面将暂停，需在本机确认。';

function makeMaterial(localAddress = '192.168.0.104', remoteAddress = '192.168.0.110') {
  return {
    localAddress,
    remoteAddress,
    certDer: Buffer.alloc(64, 0x30),
    rawKey: Buffer.alloc(97, 0x42),
    peerPin: Buffer.alloc(32, 0xaa),
    proof: Buffer.alloc(32, 0x55),
  };
}

function loadNativeVideoFixture({
  platform = 'win32',
  statusResult = () => 1,
  winDesktopStateResult = 0,
  winIsServiceHostResult = false,
  winInputInitResult = true,
  winInputSendResult = 1,
  winRunElevatedResult = 0,
  winRunElevatedAsync = false,
  missingWinSymbols = [],
  boundPort = 51234,
  flashLab = true,
} = {}) {
  const calls = [];
  const sigs = {};
  const missing = new Set(missingWinSymbols);
  const fakeLib = {
    func(sig) {
      const m = sig.match(/\b(ur_\w+)\(/);
      const name = m[1];
      if (missing.has(name)) throw Error('missing ' + name);
      sigs[name] = sig;
      if (name === 'ur_version') return () => 1;
      if (name === 'ur_open_direct_host') {
        return (...args) => {
          calls.push([name, args]);
          args[args.length - 1].writeUInt16LE(boundPort, 0);
          return { ptr: 'direct-host' };
        };
      }
      if (name === 'ur_open_direct_viewer') {
        return (...args) => {
          calls.push([name, args]);
          return { ptr: 'direct-viewer' };
        };
      }
      if (name === 'ur_open' || name === 'ur_open_login' || name === 'ur_open_login_viewer') {
        return (...args) => {
          calls.push([name, args]);
          args[args.length - 1].writeInt32LE(91);
          return { ptr: name };
        };
      }
      if (name === 'ur_status') {
        return ep => (typeof statusResult === 'function' ? statusResult(ep) : statusResult);
      }
      if (name === 'ur_metrics') return () => 0;
      if (name === 'ur_win_desktop_state') {
        return ep => {
          calls.push([name, [ep]]);
          return typeof winDesktopStateResult === 'function' ? winDesktopStateResult(ep) : winDesktopStateResult;
        };
      }
      if (name === 'ur_win_is_service_host') {
        return () => {
          calls.push([name, []]);
          return typeof winIsServiceHostResult === 'function' ? winIsServiceHostResult() : winIsServiceHostResult;
        };
      }
      if (name === 'ur_win_input_init') {
        return () => {
          calls.push([name, []]);
          return typeof winInputInitResult === 'function' ? winInputInitResult() : winInputInitResult;
        };
      }
      if (name === 'ur_win_input_send') {
        return (...args) => {
          calls.push([name, args]);
          return typeof winInputSendResult === 'function' ? winInputSendResult(...args) : winInputSendResult;
        };
      }
      if (name === 'ur_win_input_shutdown') {
        return () => { calls.push([name, []]); };
      }
      if (name === 'ur_win_run_elevated') {
        const fn = (...args) => {
          calls.push([name, args]);
          return typeof winRunElevatedResult === 'function' ? winRunElevatedResult(...args) : winRunElevatedResult;
        };
        if (winRunElevatedAsync) {
          fn.async = (exe, args, ms, cb) => {
            calls.push([name + '.async', [exe, args, ms]]);
            if (typeof winRunElevatedAsync === 'function') return winRunElevatedAsync(exe, args, ms, cb);
            queueMicrotask(() => {
              const out = typeof winRunElevatedResult === 'function' ? winRunElevatedResult(exe, args, ms) : winRunElevatedResult;
              cb(null, out);
            });
          };
        }
        return fn;
      }
      if (name === 'ur_start' || name === 'ur_close' || name === 'ur_source_hz' ||
          name === 'ur_enable_still_recovery' || name === 'ur_layout' || name === 'ur_sync') {
        return (...args) => { calls.push([name, args]); };
      }
      return () => true;
    },
  };
  const file = path.resolve(__dirname, '../src/main/native-video.cjs');
  const code = fs.readFileSync(file, 'utf8');
  const mod = { exports: {} };
  const netStub = {
    Socket: class {
      on() {}
      once() {}
      pipe(s) { return s; }
      unpipe() {}
      destroy() {}
    },
  };
  const req = id => (id === 'koffi' ? { load: () => fakeLib }
    : id === 'node:net' ? netStub
    : Module.createRequire(file)(id));
  new Function('exports', 'require', 'module', '__filename', '__dirname', code)(
    mod.exports, req, mod, file, path.dirname(file),
  );
  const win = { getNativeWindowHandle: () => Buffer.alloc(8, 1) };
  return { launch: mod.exports.loadVideo('fixture', win, 1, { flashLab, platform }), calls, sigs };
}

test('pairing advertises desktopState: true ONLY on unlocked host hello and keeps viewer hello keys strictly untouched', { timeout: 6000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uni-pair-uac-'));
  const servers = [], sessions = [];
  t.after(async () => {
    for (const s of sessions) s.close();
    await Promise.all(servers.map(srv => new Promise(resolve => srv.close(resolve))));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const host = '127.0.0.1';
  const makeNode = (dir, name, overrides = {}) => makePairing({
    dir: path.join(root, dir), name, platform: 'darwin',
    nativeVideo: true, independentDisplay: true, lockScreen: true, ...overrides,
  });

  async function pairOnce(from, to, { remember = false, isLocked = () => false } = {}) {
    let serverReady;
    const inbound = new Promise(resolve => {
      serverReady = session => {
        sessions.push(session);
        if (session.ready) resolve(session);
        else session.once('pair', () => resolve(session));
      };
    });
    const server = await to.listen({
      host, port: 0, allowAddress: ip => ip === host, isLocked,
      onSession: serverReady,
    });
    servers.push(server);
    const client = from.dial({ host, port: server.address().port });
    sessions.push(client);
    const [srv] = await Promise.all([inbound, once(client, 'pair')]);
    const ready = Promise.all([once(client, 'ready'), once(srv, 'ready')]);
    client.approve(remember);
    srv.approve(remember);
    await ready;
    return { client, server: srv };
  }

  // 1. Unlocked native win32 host -> viewer sees desktopState === true, host sees false, read-only property.
  const viewerNode = await makeNode('viewer', '主控Mac', { nativeHdr: true, nativeAudio: true });
  const winHost = await makeNode('host-win', 'Win主机', { platform: 'win32', lockScreen: false });
  const r1 = await pairOnce(viewerNode, winHost);
  assert.equal(r1.client.desktopState, true);
  assert.equal(r1.server.desktopState, false);
  assert.throws(() => { r1.client.desktopState = false; }, TypeError);

  // 2. macOS unlocked and locked hosts MUST NOT advertise desktopState: true.
  const macHost = await makeNode('host-mac', '锁屏Mac');
  const r2 = await pairOnce(viewerNode, macHost, { remember: true });
  assert.equal(r2.client.desktopState, false);
  assert.equal(r2.server.desktopState, false);
  r2.client.close();
  r2.server.close();
  let lockedSrvSession;
  const lockedInbound = new Promise(resolve => {
    lockedSrvSession = s => { sessions.push(s); s.once('ready', () => resolve(s)); };
  });
  const lockedSrv = await macHost.listen({
    host, port: 0, allowAddress: ip => ip === host, isLocked: () => true,
    onSession: lockedSrvSession,
  });
  servers.push(lockedSrv);
  const lockedClient = viewerNode.dial({ host, port: lockedSrv.address().port });
  sessions.push(lockedClient);
  const [lockedServer] = await Promise.all([lockedInbound, once(lockedClient, 'ready')]);
  assert.equal(lockedClient.loginRequired, true);
  assert.equal(lockedClient.desktopState, false);
  assert.equal(lockedServer.desktopState, false);

  // 3. Raw TLS wire inspection: viewer hello MUST NEVER include desktopState, and legacy host omitting desktopState yields false.
  const hostId = JSON.parse(fs.readFileSync(path.join(root, 'host-mac/identity.json'), 'utf8'));
  let rawViewerHello = null;
  const rawServer = tls.createServer({
    cert: hostId.cert, key: hostId.key, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3',
    ALPNProtocols: ['uni-remote/1'], requestCert: true, rejectUnauthorized: false,
  }, sock => {
    let buf = '';
    sock.on('data', chunk => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl !== -1 && !rawViewerHello) {
        rawViewerHello = JSON.parse(buf.slice(0, nl));
        sock.write(JSON.stringify({
          type: 'hello', name: '旧主机', platform: 'win32', known: false,
          video: 'uni-remote/video-2',
        }) + '\n');
      }
    });
  });
  servers.push(rawServer);
  await new Promise(resolve => rawServer.listen({ host, port: 0 }, resolve));
  const rawClient = viewerNode.dial({ host, port: rawServer.address().port });
  sessions.push(rawClient);
  await once(rawClient, 'pair');
  assert.equal(rawClient.desktopState, false);
  rawClient.close();
  assert.ok(rawViewerHello);
  assert.equal(rawViewerHello.type, 'hello');
  assert.equal(Object.hasOwn(rawViewerHello, 'desktopState'), false);
  assert.deepEqual(Object.keys(rawViewerHello).sort(), [
    'independentDisplay', 'known', 'lockScreen', 'name', 'platform', 'type', 'video',
  ]);
});

function makeMockLink({
  peerPlatform = 'win32',
  desktopState = true,
  loginRequired = false,
  directMaterial,
} = {}) {
  const link = new EventEmitter();
  link.sent = [];
  link.ready = true;
  link.nativeVideo = true;
  link.nativeAudio = false;
  link.nativeHdr = false;
  link.desktopState = desktopState;
  link.lockScreen = true;
  link.independentDisplay = true;
  link.trustedReconnect = true;
  link.loginRequired = loginRequired;
  link.firstLogin = false;
  link.peerId = 'a'.repeat(64);
  link.peer = { id: link.peerId, name: 'WinHost', platform: peerPlatform };
  link.send = msg => { link.sent.push(msg); return true; };
  link.close = reason => { link.ready = false; link.closed = reason; link.emit('close', reason); };
  link.openVideo = cb => { cb({}); return true; };
  if (directMaterial !== undefined) {
    link.directMediaMaterial = () => (typeof directMaterial === 'function' ? directMaterial() : directMaterial);
  }
  return link;
}

function makeControllerPair({
  hostPlatform = 'win32',
  linkDesktopState = true,
  directTls = true,
  loginRequired = false,
} = {}) {
  const peer = { id: 'a'.repeat(64), name: 'WinHost', platform: hostPlatform };
  const hostCalls = [], viewerCalls = [];
  let viewerUpdates = 0;

  const hostNative = Object.assign(opts => {
    hostCalls.push(opts);
    return {
      stop() {},
      ...(opts.directTls ? { directTls: true, directPort: 53222 } : {}),
    };
  }, {
    directTls, directTlsHost: directTls, localCursor: true,
  });

  const viewerNative = Object.assign(opts => {
    viewerCalls.push(opts);
    return {
      stop() {},
      loginVisible: () => true,
      ...(opts.directTls ? { directTls: true } : {}),
    };
  }, {
    directTls, directTlsViewer: directTls, localCursor: true, trialLib: {},
  });

  const hostState = { enabled: true, platform: hostPlatform, devices: [] };
  const viewerState = { enabled: false, platform: 'darwin', devices: [] };
  const hostLink = makeMockLink({
    peerPlatform: 'darwin', desktopState: false, loginRequired,
    directMaterial: directTls ? () => makeMaterial() : undefined,
  });
  const viewerLink = makeMockLink({
    peerPlatform: hostPlatform, desktopState: linkDesktopState, loginRequired,
    directMaterial: directTls ? () => makeMaterial() : undefined,
  });
  const nextLink = makeMockLink({
    peerPlatform: hostPlatform, desktopState: linkDesktopState, loginRequired: false,
    directMaterial: directTls ? () => makeMaterial() : undefined,
  });

  const hostCtrl = new Controller({
    pairing: { trusted: () => [peer] },
    isLocal: () => true,
    native: hostNative,
    state: hostState,
    emit() {},
    update() {},
    async prepare(_useNative, settings) {
      return {
        input: { handle: () => true, releaseAll: () => true },
        display: {
          id: 7,
          bounds: { width: settings.width / 2, height: settings.height / 2 },
          scaleFactor: 2,
          displayFrequency: settings.fps,
        },
        virtual: settings.virtual === true,
      };
    },
    onEnd() {},
    onPair() {},
  });

  const viewerCtrl = new Controller({
    pairing: { trusted: () => [peer], dial: ({ expectedId }) => (expectedId ? nextLink : viewerLink) },
    isLocal: () => true,
    native: viewerNative,
    state: viewerState,
    emit() {},
    update() { viewerUpdates++; },
    async prepare() { throw Error('unexpected'); },
    onEnd() {},
    onPair() {},
    trialAllowed: () => true,
  });

  return {
    hostCtrl, viewerCtrl, hostLink, viewerLink, nextLink,
    hostState, viewerState, hostCalls, viewerCalls,
    getViewerUpdates: () => viewerUpdates,
  };
}

test('session.cjs negotiates desktopState, relays uacBlocked <-> normal transitions strictly, and clears on disconnect', async () => {
  const req = { width: 2560, height: 1600, fps: 60, cursorMode: 'local' };
  const fx = makeControllerPair({ hostPlatform: 'win32', linkDesktopState: true });
  try {
    fx.hostCtrl.incoming(fx.hostLink, '192.168.0.110');
    fx.viewerCtrl.connect('192.168.0.104', 49762, req);
    fx.hostLink.emit('ready');
    fx.viewerLink.emit('ready');

    const startMsg = fx.viewerLink.sent.find(m => m.type === 'start');
    assert.equal(startMsg.desktopState, true);
    assert.equal(Object.hasOwn(startMsg.settings, 'desktopState'), false);

    fx.hostLink.emit('message', startMsg);
    await drain();
    await drain();

    assert.equal(typeof fx.hostCalls[0].onDesktopState, 'function');
    const readyMsg = fx.hostLink.sent.find(m => m.type === 'videoReady');
    fx.viewerLink.emit('message', readyMsg);
    fx.viewerCalls[0].onReady();
    fx.hostCalls[0].onReady();
    const watchingMsg = fx.viewerLink.sent.find(m => m.type === 'watching');
    fx.hostLink.emit('message', watchingMsg);

    assert.equal(fx.hostState.session.phase, 'streaming');
    assert.equal(fx.viewerState.session.phase, 'streaming');
    assert.equal(fx.viewerState.session.hostDesktopState, undefined);

    // Non-UAC codes from normal (2=Locked, 3=SecureDesktopActive) emit nothing.
    fx.hostCalls[0].onDesktopState(2);
    fx.hostCalls[0].onDesktopState(3);
    fx.hostCalls[0].onDesktopState(0);
    assert.deepEqual(fx.hostLink.sent.filter(m => m.type === 'hostDesktopState'), []);

    // Transition 0 -> 1 emits strict 2-key uacBlocked once; duplicate 1 is ignored.
    fx.hostCalls[0].onDesktopState(1);
    fx.hostCalls[0].onDesktopState(1);
    const sent1 = fx.hostLink.sent.filter(m => m.type === 'hostDesktopState');
    assert.equal(sent1.length, 1);
    assert.deepEqual(sent1[0], { type: 'hostDesktopState', state: 'uacBlocked' });
    assert.deepEqual(Object.keys(sent1[0]).sort(), ['state', 'type']);

    const updatesBefore = fx.getViewerUpdates();
    fx.viewerLink.emit('message', sent1[0]);
    assert.equal(fx.viewerState.session.hostDesktopState, 'uacBlocked');
    assert.ok(fx.getViewerUpdates() > updatesBefore);

    // Transition 1 -> 0 emits strict 2-key normal once; duplicate 0 is ignored.
    fx.hostCalls[0].onDesktopState(0);
    fx.hostCalls[0].onDesktopState(0);
    const sent2 = fx.hostLink.sent.filter(m => m.type === 'hostDesktopState');
    assert.equal(sent2.length, 2);
    assert.deepEqual(sent2[1], { type: 'hostDesktopState', state: 'normal' });

    const updatesBeforeClear = fx.getViewerUpdates();
    fx.viewerLink.emit('message', sent2[1]);
    assert.equal(Object.hasOwn(fx.viewerState.session, 'hostDesktopState'), false);
    assert.ok(fx.getViewerUpdates() > updatesBeforeClear);

    // Transition 0 -> 1 -> 3 (SecureDesktopActive) clears back to normal.
    fx.hostCalls[0].onDesktopState(1);
    fx.hostCalls[0].onDesktopState(3);
    const sent3 = fx.hostLink.sent.filter(m => m.type === 'hostDesktopState');
    assert.equal(sent3.length, 4);
    assert.equal(sent3[2].state, 'uacBlocked');
    assert.equal(sent3[3].state, 'normal');

    // Re-enter uacBlocked then disconnect -> hostDesktopState clears on view & session.
    fx.viewerLink.emit('message', { type: 'hostDesktopState', state: 'uacBlocked' });
    const heldView = fx.viewerState.session;
    assert.equal(heldView.hostDesktopState, 'uacBlocked');
    fx.viewerCtrl.stop();
    assert.equal(fx.viewerState.session, null);
    assert.equal(Object.hasOwn(heldView, 'hostDesktopState'), false);
  } finally {
    fx.hostCtrl.stop();
    fx.viewerCtrl.stop();
  }
});

test('session.cjs buffers pre-streaming host UAC state until streaming, omits on legacy/macOS/trial/login, and rejects invalid wire payloads', async t => {
  const req = { width: 2560, height: 1600, fps: 60, cursorMode: 'local' };

  // 1. Pre-streaming UAC on host waits until host enters streaming before sending.
  {
    const fx = makeControllerPair({ hostPlatform: 'win32', linkDesktopState: true });
    try {
      fx.hostCtrl.incoming(fx.hostLink, '192.168.0.110');
      fx.hostLink.emit('ready');
      fx.hostLink.emit('message', { type: 'start', video: 'metal', settings: req, desktopState: true });
      await drain();
      await drain();
      fx.hostCalls[0].onReady();
      fx.hostCalls[0].onDesktopState(1);
      assert.deepEqual(fx.hostLink.sent.filter(m => m.type === 'hostDesktopState'), []);
      fx.hostLink.emit('message', { type: 'watching' });
      assert.deepEqual(
        fx.hostLink.sent.filter(m => m.type === 'hostDesktopState'),
        [{ type: 'hostDesktopState', state: 'uacBlocked' }],
      );
    } finally {
      fx.hostCtrl.stop();
    }
  }

  // 2. Unnegotiated legacy viewer: viewer omits start.desktopState, host never sends hostDesktopState,
  //    and viewer rejects unsolicited hostDesktopState.
  {
    const fx = makeControllerPair({ hostPlatform: 'win32', linkDesktopState: false });
    try {
      fx.hostCtrl.incoming(fx.hostLink, '192.168.0.110');
      fx.viewerCtrl.connect('192.168.0.104', 49762, req);
      fx.hostLink.emit('ready');
      fx.viewerLink.emit('ready');

      const startMsg = fx.viewerLink.sent.find(m => m.type === 'start');
      assert.equal(Object.hasOwn(startMsg, 'desktopState'), false);

      fx.hostLink.emit('message', startMsg);
      await drain();
      await drain();
      fx.viewerLink.emit('message', fx.hostLink.sent.find(m => m.type === 'videoReady'));
      fx.viewerCalls[0].onReady();
      fx.hostCalls[0].onReady();
      fx.hostLink.emit('message', { type: 'watching' });

      fx.hostCalls[0].onDesktopState(1);
      assert.deepEqual(fx.hostLink.sent.filter(m => m.type === 'hostDesktopState'), []);

      // Unsolicited hostDesktopState rejected by viewer.
      fx.viewerLink.emit('message', { type: 'hostDesktopState', state: 'uacBlocked' });
      assert.equal(fx.viewerLink.closed, '会话消息无效');
    } finally {
      fx.hostCtrl.stop();
      fx.viewerCtrl.stop();
    }
  }

  // 3. macOS host never registers onDesktopState.
  {
    const fx = makeControllerPair({ hostPlatform: 'darwin', linkDesktopState: true });
    try {
      fx.hostCtrl.incoming(fx.hostLink, '192.168.0.110');
      fx.hostLink.emit('ready');
      fx.hostLink.emit('message', { type: 'start', video: 'metal', settings: req, desktopState: true });
      await drain();
      await drain();
      assert.equal(fx.hostCalls[0].onDesktopState, undefined);
    } finally {
      fx.hostCtrl.stop();
    }
  }

  // 4. Strict viewer validation rejects extra keys, invalid states, non-streaming phase, login mode, and host role.
  for (const badMsg of [
    { type: 'hostDesktopState', state: 'uacBlocked', extra: true },
    { type: 'hostDesktopState', state: 'locked' },
    { type: 'hostDesktopState', state: 'secureDesktop' },
    { type: 'hostDesktopState', state: '' },
    { type: 'hostDesktopState', state: 1 },
    { type: 'hostDesktopState' },
  ]) {
    const fx = makeControllerPair({ hostPlatform: 'win32', linkDesktopState: true });
    fx.viewerCtrl.connect('192.168.0.104', 49762, req);
    fx.viewerLink.emit('ready');
    fx.viewerLink.emit('message', {
      type: 'videoReady',
      format: { width: 2560, height: 1600, fps: 60, kbps: 60000, codec: 'H265' },
      directPort: 53222,
    });
    fx.viewerCalls[0].onReady();
    fx.viewerLink.emit('message', badMsg);
    assert.equal(fx.viewerLink.closed, '会话消息无效', JSON.stringify(badMsg));
  }

  // Non-streaming phase (negotiating before onReady) rejected on viewer.
  {
    const fx = makeControllerPair({ hostPlatform: 'win32', linkDesktopState: true });
    fx.viewerCtrl.connect('192.168.0.104', 49762, req);
    fx.viewerLink.emit('ready');
    fx.viewerLink.emit('message', { type: 'hostDesktopState', state: 'uacBlocked' });
    assert.equal(fx.viewerLink.closed, '会话消息无效');
  }

  // Host rejects hostDesktopState sent by viewer AND malformed desktopState on start.
  for (const badStart of [
    { type: 'start', video: 'metal', desktopState: false, settings: req },
    { type: 'start', video: 'metal', desktopState: 1, settings: req },
    { type: 'start', video: 'metal', settings: { ...req, desktopState: true } },
    { type: 'start', video: 'metal', authentication: true, desktopState: true, settings: { width: 1920, height: 1080, fps: 30 } },
    { type: 'start', video: 'metal', trial: 'pilot', desktopState: true, settings: { width: 3840, height: 2160, fps: 120, virtual: true, cursorMode: 'local' } },
  ]) {
    // Only a Mac host negotiates lock-screen login. Use a real host/role
    // combination here so the malformed UAC field reaches the wire guard.
    const loginRequired = badStart.authentication === true;
    const fx = makeControllerPair({ hostPlatform: loginRequired ? 'darwin' : 'win32', loginRequired });
    fx.hostCtrl.incoming(fx.hostLink, '192.168.0.110');
    fx.hostLink.emit('ready');
    assert.equal(fx.hostLink.ready, true);
    fx.hostLink.emit('message', badStart);
    assert.match(fx.hostLink.closed || '', /桌面状态/);
  }
  {
    const fx = makeControllerPair({ hostPlatform: 'win32', linkDesktopState: true });
    fx.hostCtrl.incoming(fx.hostLink, '192.168.0.110');
    fx.hostLink.emit('ready');
    fx.hostLink.emit('message', { type: 'start', video: 'metal', settings: req, desktopState: true });
    await drain();
    await drain();
    fx.hostCalls[0].onReady();
    fx.hostLink.emit('message', { type: 'watching' });
    fx.hostLink.emit('message', { type: 'hostDesktopState', state: 'uacBlocked' });
    assert.equal(fx.hostLink.closed, '会话消息无效');
  }

  // 5. Login mode never sends desktopState in start and rejects hostDesktopState; desktop reconnect after handoff negotiates desktopState.
  {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const fx = makeControllerPair({
      hostPlatform: 'darwin', linkDesktopState: true, loginRequired: true, directTls: false,
    });
    try {
      fx.viewerCtrl.connect('192.168.0.104', 49762, req);
      fx.viewerLink.emit('ready');
      fx.viewerCtrl.command(fx.viewerState.session.id, 'openLogin');
      assert.equal(Object.hasOwn(fx.viewerLink.sent[0], 'desktopState'), false);
      fx.viewerLink.emit('message', {
        type: 'videoReady', authentication: true,
        format: { width: 1920, height: 1080, fps: 30, kbps: 40000, codec: 'H265' },
      });
      fx.viewerCalls[0].onReady();
      // Reject hostDesktopState in login streaming phase on a second login fixture.
      const fx2 = makeControllerPair({
        hostPlatform: 'darwin', linkDesktopState: true, loginRequired: true, directTls: false,
      });
      fx2.viewerCtrl.connect('192.168.0.104', 49762, req);
      fx2.viewerLink.emit('ready');
      fx2.viewerCtrl.command(fx2.viewerState.session.id, 'openLogin');
      fx2.viewerLink.emit('message', {
        type: 'videoReady', authentication: true,
        format: { width: 1920, height: 1080, fps: 30, kbps: 40000, codec: 'H265' },
      });
      fx2.viewerCalls[0].onReady();
      fx2.viewerLink.emit('message', { type: 'hostDesktopState', state: 'uacBlocked' });
      assert.equal(fx2.viewerLink.closed, '会话消息无效');

      // Handoff to desktop reconnect sends desktopState: true.
      fx.viewerLink.emit('message', { type: 'consoleReady' });
      t.mock.timers.tick(450);
      fx.nextLink.emit('ready');
      assert.equal(fx.nextLink.sent[0].desktopState, true);
    } finally {
      fx.viewerCtrl.stop();
    }
  }
});

test('native-video.cjs binds _WIN32 UAC/service/input ABI, polls onDesktopState transitions, and degrades safely on non-Windows/legacy DLL', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });

  let desktopCode = 0;
  const win = loadNativeVideoFixture({
    platform: 'win32',
    winDesktopStateResult: () => desktopCode,
    winIsServiceHostResult: true,
    winInputInitResult: true,
    winInputSendResult: 1,
    winRunElevatedResult: (_exe, args) => (args.includes('cancel') ? -2 : 0),
    winRunElevatedAsync: true,
  });

  // Verify exact ABI signatures matching BridgeApi.h.
  assert.equal(win.sigs.ur_win_desktop_state, 'int32_t ur_win_desktop_state(void *)');
  assert.equal(win.sigs.ur_win_is_service_host, 'bool ur_win_is_service_host()');
  assert.equal(win.sigs.ur_win_input_init, 'bool ur_win_input_init()');
  assert.equal(win.sigs.ur_win_input_send, 'int32_t ur_win_input_send(int32_t, int32_t, int32_t, int32_t, uint32_t)');
  assert.equal(win.sigs.ur_win_input_shutdown, 'void ur_win_input_shutdown()');
  assert.equal(win.sigs.ur_win_run_elevated, 'int32_t ur_win_run_elevated(const char *, const char *, uint32_t)');

  // Direct method behavior.
  assert.equal(win.launch.winIsServiceHost(), true);
  assert.equal(win.launch.winInputInit(), true);
  assert.equal(win.launch.winInputSend(1, 10, -20, -120, 0x80000001), 1);
  assert.equal(win.launch.winInputSend('bad', 0, 0, 0, 0), -1);
  win.launch.winInputShutdown();
  assert.equal(win.launch.winRunElevated('C:\\UniRemoteService.exe', 'install --start', 30000), 0);
  assert.equal(win.launch.winRunElevated('C:\\UniRemoteService.exe', 'cancel', 30000), -2);
  assert.equal(win.launch.winRunElevated('', 'install', 30000), -1);
  // Async koffi worker path (never blocks main UI thread).
  assert.equal(await win.launch.winRunElevatedAsync('C:\\UniRemoteService.exe', 'install --start', 30000), 0);
  assert.equal(win.calls.at(-1)[0], 'ur_win_run_elevated.async');
  assert.equal(await win.launch.winRunElevatedAsync('C:\\UniRemoteService.exe', 'cancel', 30000), -2);
  assert.equal(await win.launch.winRunElevatedAsync('', 'install', 30000), -1);
  // Async error / throw handling + fallback when .async is absent in mocks.
  const asyncErr = loadNativeVideoFixture({
    platform: 'win32',
    winRunElevatedAsync: (_exe, args, _ms, cb) => {
      if (args === 'throw') throw Error('boom');
      queueMicrotask(() => cb(Error('ffi failed')));
    },
  });
  assert.equal(await asyncErr.launch.winRunElevatedAsync('C:\\a.exe', 'err', 1000), -1);
  assert.equal(await asyncErr.launch.winRunElevatedAsync('C:\\a.exe', 'throw', 1000), -1);
  const syncFallback = loadNativeVideoFixture({
    platform: 'win32',
    winRunElevatedResult: 5,
    winRunElevatedAsync: false,
  });
  assert.equal(await syncFallback.launch.winRunElevatedAsync('C:\\a.exe', 'status', 1000), 5);
  assert.equal(syncFallback.calls.at(-1)[0], 'ur_win_run_elevated');
  assert.equal(win.launch.winDesktopState(), 0);
  desktopCode = 2;
  assert.equal(win.launch.winDesktopState(null), 2);
  desktopCode = 99; // out-of-range clamps safely to 0
  assert.equal(win.launch.winDesktopState(null), 0);
  desktopCode = 0;

  // Poll transitions on Windows host.
  const fmt = { width: 2560, height: 1600, fps: 60, kbps: 60000, codec: 'H265' };
  const transitions = [];
  let readyFired = false;
  const hostHandle = win.launch({
    role: 'host', format: fmt, displayId: 1, sourceHz: 60,
    directTls: makeMaterial(), authentication: false,
    onReady: () => { readyFired = true; },
    onSample: () => {},
    onError: () => {},
    onDesktopState: code => transitions.push(code),
  });

  // Resolve live native endpoint pointer via handle.
  desktopCode = 3;
  assert.equal(win.launch.winDesktopState(hostHandle), 3);
  assert.deepEqual(win.calls.at(-1), ['ur_win_desktop_state', [{ ptr: 'direct-host' }]]);
  desktopCode = 0;

  // Initial ready check (20ms poll) transitions to 200ms poll.
  t.mock.timers.tick(20);
  assert.equal(readyFired, true);
  assert.deepEqual(transitions, []);

  // Transition 0 -> 1 fires once on 200ms poll, duplicate 1 does not re-fire.
  desktopCode = 1;
  t.mock.timers.tick(200);
  t.mock.timers.tick(200);
  assert.deepEqual(transitions, [1]);

  // Transition 1 -> 0 fires once, then 0 -> 3 -> 0 fires each transition.
  desktopCode = 0;
  t.mock.timers.tick(200);
  desktopCode = 3;
  t.mock.timers.tick(200);
  desktopCode = 0;
  t.mock.timers.tick(200);
  assert.deepEqual(transitions, [1, 0, 3, 0]);

  // After stop(), no further polls fire and winDesktopState(hostHandle) passes null instead of a freed pointer.
  hostHandle.stop();
  desktopCode = 1;
  t.mock.timers.tick(600);
  assert.deepEqual(transitions, [1, 0, 3, 0]);
  win.calls.length = 0;
  assert.equal(win.launch.winDesktopState(hostHandle), 1);
  assert.deepEqual(win.calls.at(-1), ['ur_win_desktop_state', [null]]);

  // Viewer never polls onDesktopState.
  const viewerTransitions = [];
  const viewerHandle = win.launch({
    role: 'viewer', format: fmt, directTls: makeMaterial(), directPort: 51234,
    authentication: false,
    onReady: () => {}, onSample: () => {}, onError: () => {},
    onDesktopState: code => viewerTransitions.push(code),
  });
  desktopCode = 1;
  t.mock.timers.tick(500);
  assert.deepEqual(viewerTransitions, []);
  viewerHandle.stop();

  // Legacy Windows DLL missing the 6 symbols degrades cleanly.
  const legacyWin = loadNativeVideoFixture({
    platform: 'win32',
    missingWinSymbols: [
      'ur_win_desktop_state', 'ur_win_is_service_host',
      'ur_win_input_init', 'ur_win_input_send', 'ur_win_input_shutdown',
      'ur_win_run_elevated',
    ],
  });
  assert.equal(legacyWin.launch.winDesktopState(), 0);
  assert.equal(legacyWin.launch.winIsServiceHost(), false);
  assert.equal(legacyWin.launch.winInputInit(), false);
  assert.equal(legacyWin.launch.winInputSend(1, 0, 0, 0, 0), -1);
  assert.doesNotThrow(() => legacyWin.launch.winInputShutdown());
  assert.equal(legacyWin.launch.winRunElevated('a.exe', '', 1000), -1);
  assert.equal(await legacyWin.launch.winRunElevatedAsync('a.exe', '', 1000), -1);

  // macOS never binds _WIN32 symbols and degrades safely.
  const mac = loadNativeVideoFixture({ platform: 'darwin' });
  assert.equal(mac.sigs.ur_win_desktop_state, undefined);
  assert.equal(mac.sigs.ur_win_is_service_host, undefined);
  assert.equal(mac.sigs.ur_win_run_elevated, undefined);
  assert.equal(mac.launch.winDesktopState(), 0);
  assert.equal(mac.launch.winIsServiceHost(), false);
  assert.equal(mac.launch.winInputInit(), false);
  assert.equal(mac.launch.winInputSend(1, 0, 0, 0, 0), -1);
  assert.doesNotThrow(() => mac.launch.winInputShutdown());
  assert.equal(mac.launch.winRunElevated('a.exe', '', 1000), -1);
  assert.equal(await mac.launch.winRunElevatedAsync('a.exe', '', 1000), -1);
});

test('preload.cjs enforces user activation and strict action allowlist on winServiceAction IPC', async () => {
  const invoked = [];
  const context = {
    document: { hasFocus: () => false, hidden: false },
    navigator: { userActivation: { isActive: false } },
    require(name) {
      assert.equal(name, 'electron');
      return {
        contextBridge: { exposeInMainWorld(key, api) { context[key] = api; } },
        ipcRenderer: {
          on() {},
          send() {},
          invoke(...args) {
            invoked.push(args);
            return Promise.resolve({ ok: true });
          },
        },
      };
    },
  };
  vm.runInNewContext(fs.readFileSync(preloadPath, 'utf8'), context);
  const { winServiceAction } = context.uni;
  assert.equal(typeof winServiceAction, 'function');

  // Blocked without focus, hidden, or inactive userActivation.
  assert.equal(await winServiceAction({ action: 'install' }), null);
  context.document.hasFocus = () => true;
  assert.equal(await winServiceAction({ action: 'install' }), null);
  context.navigator.userActivation.isActive = true;
  context.document.hidden = true;
  assert.equal(await winServiceAction({ action: 'install' }), null);
  context.document.hidden = false;

  // Blocked on invalid payloads or extra keys.
  for (const bad of [
    null, undefined, 'install', [], {},
    { action: 'exec' },
    { action: 'install', extra: true },
    { action: 'install', args: '--evil' },
  ]) {
    assert.equal(await winServiceAction(bad), null);
  }
  assert.deepEqual(invoked, []);

  // Allowed actions invoke exact channel with clean 1-key payload.
  for (const action of ['install', 'start', 'stop', 'uninstall', 'refresh']) {
    const res = await winServiceAction({ action });
    assert.deepEqual(res, { ok: true });
  }
  assert.deepEqual(JSON.parse(JSON.stringify(invoked)), [
    ['uni-remote:win-service', { action: 'install' }],
    ['uni-remote:win-service', { action: 'start' }],
    ['uni-remote:win-service', { action: 'stop' }],
    ['uni-remote:win-service', { action: 'uninstall' }],
    ['uni-remote:win-service', { action: 'refresh' }],
  ]);
});

class MockControl extends EventTarget {
  children = [];
  parentElement = {};
  attributes = {};
  dataset = {};
  classList = Object.assign(new Set(), {
    remove(name) { this.delete(name); },
    contains(name) { return this.has(name); },
    toggle(name, on) {
      const next = on === undefined ? !this.has(name) : Boolean(on);
      if (next) this.add(name); else this.delete(name);
      return next;
    },
  });
  constructor(text = '', value = '') {
    super();
    this.textContent = text;
    this.value = value;
  }
  append(...items) {
    for (const item of items) {
      if (item instanceof MockControl) item.parentElement = this;
      this.children.push(item);
    }
  }
  replaceChildren(...items) {
    this.children = [];
    this.append(...items);
    this.value = items[0]?.value ?? '';
  }
  focus() { global.document.activeElement = this; }
  getAttribute(name) { return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  removeAttribute(name) { delete this.attributes[name]; }
  contains(node) {
    for (let cur = node; cur instanceof MockControl; cur = cur.parentElement) if (cur === this) return true;
    return false;
  }
  querySelector() { return new MockControl(); }
  closest() { return null; }
  showModal() { this.open = true; }
  close() { this.open = false; }
  getBoundingClientRect() { return { x: 0, y: 0, left: 0, top: 0, width: 100, height: 100 }; }
}

async function setupUiFixture(t, { actions = {}, omitIds = [] } = {}) {
  const { createUI } = await import('../src/renderer/ui.mjs');
  const html = fs.readFileSync(indexPath, 'utf8');
  const nodes = {};
  for (const match of html.matchAll(/\bid="([^"]+)"/g)) {
    if (omitIds.includes(match[1])) continue;
    const node = new MockControl();
    node.id = match[1];
    nodes[match[1]] = node;
  }
  const get = id => nodes[id] ?? null;
  const saved = { document: global.document, window: global.window, Option: global.Option };
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete global[k]; else global[k] = v;
  });
  global.document = Object.assign(new EventTarget(), {
    documentElement: new MockControl(),
    body: new MockControl(),
    activeElement: null,
    hidden: false,
    title: 'Uni Remote',
    hasFocus: () => true,
    getElementById: get,
    createElement: tag => Object.assign(new MockControl(), { tagName: String(tag || '').toUpperCase() }),
    createElementNS: () => new MockControl(),
  });
  global.window = new EventTarget();
  global.window.localStorage = { getItem: () => null, setItem() {} };
  global.Option = MockControl;

  get('resolution').value = '2560x1600';
  get('fps').value = '60';
  get('local-cursor').checked = true;
  get('display-original').checked = true;
  get('display-virtual').checked = false;
  get('encoder-slots').value = '2';

  const calls = [];
  const ui = createUI({
    connect: (...args) => calls.push(['connect', ...args]),
    fullscreen: (...args) => calls.push(['fullscreen', ...args]),
    stop: () => calls.push(['stop']),
    refresh: () => calls.push(['refresh']),
    winServiceAction: payload => calls.push(['winServiceAction', payload]),
    onNoticeToggle: () => calls.push(['noticeToggle']),
    ...actions,
  });
  const click = id => get(id).onclick({ isTrusted: true, currentTarget: get(id) });
  return { ui, get, calls, click };
}

test('index.html and style.css position #uac-notice above <video>, #win-mode-notice below #viewer-profile, and #win-service-row in #trust', () => {
  const html = fs.readFileSync(indexPath, 'utf8');
  const css = fs.readFileSync(stylePath, 'utf8');

  // #uac-notice inside #stage between #hdr-notice and <video> (never occluded by CAMetalLayer).
  const stageIdx = html.indexOf('id="stage"');
  const hdrIdx = html.indexOf('id="hdr-notice"', stageIdx);
  const uacIdx = html.indexOf('id="uac-notice"', stageIdx);
  const videoIdx = html.indexOf('id="remote-video"', stageIdx);
  assert.ok(stageIdx > 0 && hdrIdx > stageIdx && uacIdx > hdrIdx && videoIdx > uacIdx);
  assert.match(html, /<div id="uac-notice" class="uac-notice" role="status" aria-live="polite" hidden>/);
  assert.ok(html.includes(UAC_VIEWER_COPY));

  // #win-mode-notice right below #viewer-profile.
  const viewerProfileIdx = html.indexOf('id="viewer-profile"');
  const winModeIdx = html.indexOf('id="win-mode-notice"');
  const permsIdx = html.indexOf('id="permissions"');
  assert.ok(viewerProfileIdx > 0 && winModeIdx > viewerProfileIdx && permsIdx > winModeIdx);

  // #win-service-row inside #trust dialog.
  const trustIdx = html.indexOf('<dialog id="trust"');
  const trustEnd = html.indexOf('</dialog>', trustIdx);
  const serviceRowIdx = html.indexOf('id="win-service-row"');
  assert.ok(trustIdx > 0 && serviceRowIdx > trustIdx && serviceRowIdx < trustEnd);
  assert.match(html, /<section id="win-service-row" class="panel-row"[^>]*hidden>/);

  // CSS rules present.
  assert.match(css, /\.uac-notice\s*\{/);
  assert.match(css, /#stage\.authentication \.uac-notice\s*\{\s*display:\s*none\s*!important;\s*\}/);
  assert.match(css, /\.win-mode-notice\.is-user\s*\{/);
  assert.match(css, /\.win-mode-notice\.is-service\s*\{/);
  assert.match(css, /#win-service-row/);
});

test('ui.mjs toggles #uac-notice without auto-dismiss, fires onNoticeToggle on transitions, and clears immediately on normal/disconnect', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { ui, get, calls } = await setupUiFixture(t);
  const peer = { id: 'a'.repeat(64), name: 'WinHost', platform: 'win32' };
  const base = {
    name: 'MacViewer', platform: 'darwin', version: '0.6.0', port: 49762,
    nativeVideo: true, addresses: ['192.168.0.10'],
    devices: [], trusted: [peer], permissions: { screen: true, input: true }, canPost: true, error: '',
  };

  // Hidden on normal desktop stream, login, trial, or host.
  for (const session of [
    null,
    { id: 's1', role: 'viewer', phase: 'streaming', peer, video: { width: 2560, height: 1600, fps: 60 } },
    { id: 's2', role: 'viewer', phase: 'streaming', authentication: true, peer, hostDesktopState: 'uacBlocked' },
    { id: 's3', role: 'viewer', phase: 'streaming', trial: { trial: 1, total: 4, phase: 1, fps: 120 }, peer, hostDesktopState: 'uacBlocked' },
    { id: 's4', role: 'host', phase: 'streaming', peer, hostDesktopState: 'uacBlocked' },
  ]) {
    ui.render({ ...base, session });
    assert.equal(get('uac-notice').hidden, true);
  }
  assert.deepEqual(calls, []);

  // Shown when viewer receives hostDesktopState === 'uacBlocked', fires onNoticeToggle once.
  const blockedSession = {
    id: 's-uac', role: 'viewer', phase: 'streaming', peer,
    video: { width: 2560, height: 1600, fps: 60 },
    hostDesktopState: 'uacBlocked',
  };
  ui.render({ ...base, session: blockedSession });
  assert.equal(get('uac-notice').hidden, false);
  assert.deepEqual(calls, [['noticeToggle']]);

  // Duplicate render while still uacBlocked does not spam onNoticeToggle; NO auto-dismiss after 60s.
  ui.render({ ...base, session: { ...blockedSession } });
  t.mock.timers.tick(60_000);
  assert.equal(get('uac-notice').hidden, false);
  assert.deepEqual(calls, [['noticeToggle']]);

  // Clears immediately when hostDesktopState clears to normal/omitted and fires onNoticeToggle once.
  ui.render({ ...base, session: { ...blockedSession, hostDesktopState: undefined } });
  assert.equal(get('uac-notice').hidden, true);
  assert.deepEqual(calls, [['noticeToggle'], ['noticeToggle']]);

  // Re-opening then disconnecting clears immediately and fires onNoticeToggle.
  calls.length = 0;
  ui.render({ ...base, session: blockedSession });
  assert.equal(get('uac-notice').hidden, false);
  ui.render({ ...base, session: null });
  assert.equal(get('uac-notice').hidden, true);
  assert.deepEqual(calls, [['noticeToggle'], ['noticeToggle']]);
});

test('ui.mjs renders Windows #win-mode-notice, host streaming UAC hint, #win-service-row actions/busy/error, and keeps macOS unaffected', async t => {
  const { ui, get, calls, click } = await setupUiFixture(t);
  const peer = { id: 'a'.repeat(64), name: 'MacViewer', platform: 'darwin' };

  // 1. macOS: unaffected — #win-mode-notice and #win-service-row stay hidden, label stays 信任与启动.
  ui.render({
    name: 'MacHost', platform: 'darwin', version: '0.6.0', port: 49762,
    nativeVideo: true, addresses: ['192.168.0.10'], devices: [], trusted: [peer],
    permissions: { screen: true, input: true }, canPost: true,
    loginItem: { available: true, enabled: false, message: '' },
    winService: null, session: null, error: '',
  });
  assert.equal(get('win-mode-notice').hidden, true);
  assert.equal(get('win-service-row').hidden, true);
  assert.equal(get('manage-label').textContent, '信任与启动');
  assert.equal(get('trust-title').textContent, '信任与启动');
  // macOS host active overlay has no Windows UAC sentence.
  ui.render({
    name: 'MacHost', platform: 'darwin', version: '0.6.0', port: 49762,
    nativeVideo: true, addresses: ['192.168.0.10'], devices: [], trusted: [peer],
    permissions: { screen: true, input: true }, canPost: true,
    session: { id: 'm1', role: 'host', phase: 'streaming', peer, host: '192.168.0.20' }, error: '',
  });
  assert.equal(get('instruction').textContent.includes(HOST_STREAMING_UAC_HINT), false);

  // 2. Windows non-service mode (not installed).
  const winBase = {
    name: 'WinPC', platform: 'win32', version: '0.6.0', port: 49762,
    nativeVideo: true, addresses: ['192.168.0.106'], devices: [], trusted: [peer],
    permissions: { screen: true, input: true }, canPost: true, session: null, error: '',
  };
  const userNotInstalled = {
    supported: true, installed: false, running: false, mode: 'user', elevated: false, busy: false, error: '',
  };
  ui.render({ ...winBase, winService: userNotInstalled });
  assert.equal(get('manage-label').textContent, '信任与服务');
  assert.equal(get('trust-title').textContent, '信任与服务');
  assert.equal(get('win-mode-notice').hidden, false);
  assert.equal(get('win-mode-text').textContent, WIN_USER_NOTICE);
  assert.equal(get('win-mode-switch').hidden, false);
  assert.equal(get('win-service-row').hidden, false);
  assert.match(get('win-service-mode').textContent, /普通\/管理员模式（非系统服务，不支持 UAC 安全桌面）/);
  assert.equal(get('win-service-enable').hidden, false);
  assert.equal(get('win-service-enable').disabled, false);
  assert.equal(get('win-service-stop').hidden, true);
  assert.equal(get('win-service-uninstall').hidden, true);

  // Clicking #win-mode-switch opens #trust modal.
  assert.equal(Boolean(get('trust').open), false);
  get('win-mode-switch').onclick();
  assert.equal(get('trust').open, true);

  // Clicking enable when not installed sends action: 'install'.
  click('win-service-enable');
  assert.deepEqual(calls.at(-1), ['winServiceAction', { action: 'install' }]);

  // Untrusted click is ignored.
  calls.length = 0;
  get('win-service-enable').onclick({ isTrusted: false, currentTarget: get('win-service-enable') });
  assert.deepEqual(calls, []);

  // 3. Windows non-service mode (installed, stopped) -> enable sends action: 'start'.
  ui.render({ ...winBase, winService: { ...userNotInstalled, installed: true } });
  click('win-service-enable');
  assert.deepEqual(calls.at(-1), ['winServiceAction', { action: 'start' }]);
  assert.equal(get('win-service-uninstall').hidden, false);

  // 4. Windows service mode -> calm notice, stop + uninstall buttons, hides enable.
  const serviceRunning = {
    supported: true, installed: true, running: true, mode: 'service', elevated: true, busy: false, error: '',
  };
  ui.render({ ...winBase, winService: serviceRunning });
  assert.equal(get('win-mode-notice').hidden, false);
  assert.equal(get('win-mode-text').textContent, WIN_SERVICE_NOTICE);
  assert.equal(get('win-mode-switch').hidden, true);
  assert.match(get('win-service-mode').textContent, /系统服务模式（SYSTEM，支持 UAC 安全桌面）/);
  assert.equal(get('win-service-enable').hidden, true);
  assert.equal(get('win-service-stop').hidden, false);
  assert.equal(get('win-service-uninstall').hidden, false);

  calls.length = 0;
  click('win-service-stop');
  click('win-service-uninstall');
  click('win-service-refresh');
  assert.deepEqual(calls, [
    ['winServiceAction', { action: 'stop' }],
    ['winServiceAction', { action: 'uninstall' }],
    ['winServiceAction', { action: 'refresh' }],
  ]);

  // 5. Busy and error states.
  calls.length = 0;
  ui.render({ ...winBase, winService: { ...userNotInstalled, busy: true, error: '' } });
  assert.equal(get('win-service-row').classList.contains('is-busy'), true);
  assert.equal(get('win-service-enable').disabled, true);
  assert.equal(get('win-service-refresh').disabled, true);
  click('win-service-enable');
  assert.deepEqual(calls, []);

  ui.render({ ...winBase, winService: { ...userNotInstalled, busy: false, error: '已取消管理员授权。' } });
  assert.equal(get('win-service-error').hidden, false);
  assert.equal(get('win-service-error').textContent, '已取消管理员授权。');

  // 6. Host active streaming overlay on Windows: includes UAC hint only in non-service mode.
  ui.render({
    ...winBase,
    winService: userNotInstalled,
    session: { id: 'w1', role: 'host', phase: 'streaming', peer, host: '192.168.0.10' },
  });
  assert.ok(get('instruction').textContent.includes(HOST_STREAMING_UAC_HINT));

  ui.render({
    ...winBase,
    winService: serviceRunning,
    session: { id: 'w2', role: 'host', phase: 'streaming', peer, host: '192.168.0.10' },
  });
  assert.equal(get('instruction').textContent.includes(HOST_STREAMING_UAC_HINT), false);

  // 7. viewerProfile on Windows hides #win-mode-notice and #win-service-row.
  ui.render({ ...winBase, viewerProfile: true, winService: userNotInstalled });
  assert.equal(get('win-mode-notice').hidden, true);
  assert.equal(get('win-service-row').hidden, true);
  assert.equal(get('manage-label').textContent, '已记住的设备');

  // 8. Minimal DOM omitting new elements does not throw.
  const minimal = await setupUiFixture(t, {
    omitIds: ['uac-notice', 'win-mode-notice', 'win-mode-icon', 'win-mode-text', 'win-mode-switch',
      'win-service-row', 'win-service-status', 'win-service-mode', 'win-service-enable',
      'win-service-stop', 'win-service-uninstall', 'win-service-refresh', 'win-service-state', 'win-service-error'],
  });
  assert.doesNotThrow(() => minimal.ui.render({ ...winBase, winService: userNotInstalled }));
});

test('bootApp sends stationary 12-element fullscreen overlay for #uac-notice and restores 8-element Direct-to-Display immediately on clear', async t => {
  const { bootApp } = await import('../src/renderer/app.mjs');
  const html = fs.readFileSync(indexPath, 'utf8');
  const nodes = Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map(m => {
    const n = new MockControl();
    n.id = m[1];
    return [m[1], n];
  }));
  const bar = new MockControl();
  const stageTop = new MockControl();
  const stage = nodes.stage;
  stage.style = { setProperty() {}, removeProperty() {} };
  stage.querySelector = sel => (sel === '.bar' ? bar : sel === '.stage-top' ? stageTop : new MockControl());
  nodes['perf-hud'].hidden = true;
  // In fullscreen immersive desktop, <video> stays 100% stationary at (0, 0, 1512, 982) while #uac-notice floats over top.
  nodes['remote-video'].getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, width: 1512, height: 982 });
  nodes['uac-notice'].getBoundingClientRect = () => (
    nodes['uac-notice'].hidden === false
      ? { x: 0, y: 0, left: 0, top: 0, width: 1512, height: 36 }
      : { x: 0, y: 0, left: 0, top: 0, width: 0, height: 0 }
  );
  nodes['perf-hud'].getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, width: 0, height: 0 });

  const saved = {
    document: global.document, window: global.window, Option: global.Option,
    ResizeObserver: global.ResizeObserver,
  };
  let app;
  t.after(() => {
    app?.clearSession();
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete global[k]; else global[k] = v;
  });

  const commands = [];
  const serviceCalls = [];
  let listener;
  global.window = Object.assign(new EventTarget(), {
    screen: { height: 982 }, innerHeight: 949, innerWidth: 1512,
    localStorage: { getItem: () => null, setItem() {} },
    uni: {
      command: (action, payload, id) => commands.push([action, payload, id]),
      winServiceAction: payload => { serviceCalls.push(payload); return Promise.resolve({ ok: true }); },
      listen: fn => { listener = fn; },
    },
  });
  global.document = Object.assign(new EventTarget(), {
    documentElement: new MockControl(),
    body: new MockControl(),
    activeElement: null,
    hidden: false,
    title: 'Uni Remote',
    hasFocus: () => true,
    getElementById: id => nodes[id] ?? null,
    createElement: tag => Object.assign(new MockControl(), { tagName: String(tag || '').toUpperCase() }),
    createElementNS: () => new MockControl(),
  });
  global.Option = MockControl;
  global.ResizeObserver = class { observe() {} disconnect() {} };
  nodes.resolution.value = '2560x1600';
  nodes.fps.value = '60';
  nodes['local-cursor'].checked = true;

  app = bootApp();
  const peer = { id: 'a'.repeat(64), name: 'WinHost', platform: 'win32' };
  const baseSession = {
    id: 'sess-uac-fs', role: 'viewer', phase: 'streaming', peer,
    video: { width: 2560, height: 1600, fps: 60 },
  };
  const baseState = {
    name: 'MacViewer', platform: 'darwin', version: '0.6.0', port: 49762,
    nativeVideo: true, fullscreen: true,
    addresses: ['192.168.0.10'], devices: [], trusted: [peer],
    permissions: { screen: true, input: true }, canPost: true, error: '',
  };

  listener('state', { ...baseState, session: baseSession });
  listener('begin', { id: baseSession.id, role: 'viewer', native: true, settings: { width: 2560, height: 1600, fps: 60 } });
  listener('state', { ...baseState, session: baseSession });
  assert.equal(nodes['uac-notice'].hidden, true);
  assert.deepEqual(commands.filter(([a]) => a === 'layout').at(-1)[1], [0, 0, 1512, 982, 0, 0, 0, 0]);

  // UAC opens -> banner floats above stationary video [0,0,1512,982] with 12-element chrome overlay cutout [0,0,1512,36].
  commands.length = 0;
  listener('state', { ...baseState, session: { ...baseSession, hostDesktopState: 'uacBlocked' } });
  assert.equal(nodes['uac-notice'].hidden, false);
  const overlayLayout = commands.filter(([a]) => a === 'layout').at(-1);
  assert.ok(overlayLayout);
  assert.deepEqual(overlayLayout[1], [0, 0, 1512, 982, 0, 0, 0, 0, 0, 0, 1512, 36]);

  // UAC closes -> banner hides & layout restores 8-element (0, 0, W, H) Direct-to-Display immediately.
  commands.length = 0;
  listener('state', { ...baseState, session: baseSession });
  assert.equal(nodes['uac-notice'].hidden, true);
  const restoredLayout = commands.filter(([a]) => a === 'layout').at(-1);
  assert.ok(restoredLayout);
  assert.deepEqual(restoredLayout[1], [0, 0, 1512, 982, 0, 0, 0, 0]);

  // Disconnect & test bootApp winServiceAction forwarding on Windows home screen.
  listener('state', {
    ...baseState,
    platform: 'win32',
    fullscreen: false,
    session: null,
    winService: { supported: true, installed: false, running: false, mode: 'user', elevated: false, busy: false, error: '' },
  });
  nodes.trust.open = true;
  nodes['win-service-enable'].onclick({ isTrusted: true, currentTarget: nodes['win-service-enable'] });
  assert.deepEqual(serviceCalls, [{ action: 'install' }]);
});
