'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { setImmediate: drain } = require('node:timers/promises');

const { makePairing } = require('../src/main/pairing.cjs');
const { Controller, quality } = require('../src/main/session.cjs');

const packetPath = path.resolve(__dirname, '../native/common/Packet.hpp');
const bridgeApiPath = path.resolve(__dirname, '../native/common/BridgeApi.h');
const indexPath = path.resolve(__dirname, '../src/renderer/index.html');
const stylePath = path.resolve(__dirname, '../src/renderer/style.css');
const appMainPath = path.resolve(__dirname, '../src/main/app.cjs');

const MAC_VIRTUAL_NOTICE = 'macOS 独立主屏不支持 HDR，已自动回退为 SDR';
const HOST_SDR_NOTICE = '对端当前显示模式不支持 HDR，已自动回退为 SDR';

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
  hasEnableHdr = true,
  hasDisplayHdr = true,
  hasViewerHdr = true,
  screenMetrics,
  hasWinHdrSupported = false,
  hasWinVddSetHdr = false,
  enableHdrResult = true,
  displayHdrResult = true,
  viewerHdrResult = true,
  winHdrSupportedResult = true,
  winVddSetHdrResult = true,
  boundPort = 51234,
  flashLab = true,
  platform = 'darwin',
  win = { getNativeWindowHandle: () => Buffer.alloc(8, 1) },
} = {}) {
  const calls = [];
  const fakeLib = {
    func(sig) {
      const m = sig.match(/\b(ur_\w+)\(/);
      const name = m[1];
      if (name === 'ur_enable_hdr' && !hasEnableHdr) throw Error('missing ur_enable_hdr');
      if (name === 'ur_display_hdr' && !hasDisplayHdr) throw Error('missing ur_display_hdr');
      if (name === 'ur_viewer_hdr' && !hasViewerHdr) throw Error('missing ur_viewer_hdr');
      if (name === 'ur_win_hdr_supported' && !hasWinHdrSupported) throw Error('missing ur_win_hdr_supported');
      if (name === 'ur_win_vdd_set_hdr' && !hasWinVddSetHdr) throw Error('missing ur_win_vdd_set_hdr');
      if (name === 'ur_window_screen_metrics') {
        if (!screenMetrics) throw Error('missing ' + name);
        return screenMetrics;
      }
      if (name === 'ur_version') return () => 1;
      if (name === 'ur_open_direct_host') {
        return (...args) => {
          calls.push([name, args]);
          const outPort = args[args.length - 1];
          outPort.writeUInt16LE(boundPort, 0);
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
      if (name === 'ur_enable_hdr') {
        return (...args) => {
          calls.push([name, args]);
          return typeof enableHdrResult === 'function' ? enableHdrResult(...args) : enableHdrResult;
        };
      }
      if (name === 'ur_display_hdr') {
        return (...args) => {
          calls.push([name, args]);
          return typeof displayHdrResult === 'function' ? displayHdrResult(...args) : displayHdrResult;
        };
      }
      if (name === 'ur_viewer_hdr') {
        return (...args) => {
          calls.push([name, args]);
          return typeof viewerHdrResult === 'function' ? viewerHdrResult(...args) : viewerHdrResult;
        };
      }
      if (name === 'ur_win_hdr_supported') {
        return (...args) => {
          calls.push([name, args]);
          return typeof winHdrSupportedResult === 'function' ? winHdrSupportedResult(...args) : winHdrSupportedResult;
        };
      }
      if (name === 'ur_win_vdd_set_hdr') {
        return (...args) => {
          calls.push([name, args]);
          return typeof winVddSetHdrResult === 'function' ? winVddSetHdrResult(...args) : winVddSetHdrResult;
        };
      }
      if (name === 'ur_status') return () => 0;
      if (name === 'ur_metrics') return () => 0;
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
  return { launch: mod.exports.loadVideo('fixture', win, 1, { flashLab, platform }), calls };
}

test('Mac screen metrics include the display ID and reject non-finite output', () => {
  const handle = Buffer.alloc(8, 1);
  const values = [1512, 982, 2, 32, 33, 0, 42];
  const probe = (view, out) => {
    assert.equal(view, handle.readBigUInt64LE());
    assert.equal(out.length, 7);
    out.set(values);
    return 1;
  };
  const { launch } = loadNativeVideoFixture({ screenMetrics: probe });
  assert.deepEqual(launch.windowScreenMetrics(handle), {
    frameWidth: 1512, frameHeight: 982, scaleFactor: 2, safeTop: 32, visibleTop: 33,
    menuBarVisibleInFullscreen: false, screenNumber: 42,
  });
  values[6] = Infinity;
  assert.equal(launch.windowScreenMetrics(handle), null);
  values[6] = 42;
  values[4] = NaN;
  assert.equal(launch.windowScreenMetrics(handle), null);
});

test('HDR negotiation follows the current viewer screen and never falls back to any connected display', () => {
  const handle = Buffer.alloc(8);
  handle.writeBigUInt64LE(0x123456789abcn);
  let screenHasHdr = false;
  const win = { getNativeWindowHandle: () => handle };
  const { launch, calls } = loadNativeVideoFixture({
    win,
    viewerHdrResult: view => view === 0n || (view === 0x123456789abcn && screenHasHdr),
  });
  assert.equal(launch.hdrViewer, false);
  screenHasHdr = true;
  assert.equal(launch.hdrViewer, true);
  screenHasHdr = false;
  assert.equal(launch.hdrViewer, false);
  for (const invalid of [null, Buffer.alloc(8), Buffer.alloc(4, 1)]) {
    win.getNativeWindowHandle = () => invalid;
    assert.equal(launch.hdrViewer, false);
  }
  win.getNativeWindowHandle = () => { throw Error('window unavailable'); };
  assert.equal(launch.hdrViewer, false);
  win.getNativeWindowHandle = () => handle;
  win.isDestroyed = () => true;
  assert.equal(launch.hdrViewer, false);
  assert.equal(loadNativeVideoFixture({ win: null }).launch.hdrViewer, false);
  assert.deepEqual(calls.filter(([name]) => name === 'ur_viewer_hdr').map(([, args]) => args[0]),
    [0x123456789abcn, 0x123456789abcn, 0x123456789abcn]);
});

test('shared native headers keep 72B URV1 wire packet untouched and expose exact HDR C ABI', () => {
  const pkt = fs.readFileSync(packetPath, 'utf8');
  assert.match(pkt, /struct StreamFormat\s*\{\s*int width = 0, height = 0, fps = 0, kbps = 0;\s*bool hevc = false;\s*bool hdr = false;\s*\};/);
  assert.match(pkt, /static_assert\(sizeof\(Packet\) == 72/);

  const abi = fs.readFileSync(bridgeApiPath, 'utf8');
  assert.match(abi, /UR_BRIDGE_API bool ur_enable_hdr\(UrEndpoint \*endpoint\);/);
  assert.match(abi, /#ifdef __APPLE__[\s\S]*UR_BRIDGE_API bool ur_display_hdr\(uint32_t display\);[\s\S]*#endif \/\/ __APPLE__/);
  assert.match(abi.split('#ifdef __APPLE__')[0], /UR_BRIDGE_API bool ur_viewer_hdr\(uint64_t view\);/);
  assert.match(abi, /#ifdef _WIN32[\s\S]*UR_BRIDGE_API bool ur_win_hdr_supported\(bool virtualDisplay, uint32_t displayId\);[\s\S]*UR_BRIDGE_API bool ur_win_vdd_set_hdr\(bool enable\);[\s\S]*#endif \/\/ _WIN32/);
});

test('native-video binds optional HDR symbols, exposes capabilities/helpers, and arms ur_enable_hdr strictly pre-start', () => {
  let viewerHdrDynamic = true;
  const mac = loadNativeVideoFixture({
    platform: 'darwin',
    hasEnableHdr: true, hasDisplayHdr: true, hasViewerHdr: true,
    viewerHdrResult: () => viewerHdrDynamic,
  });
  assert.equal(mac.launch.hdrHost, true);
  assert.equal(mac.launch.hdrViewer, true);
  viewerHdrDynamic = false;
  assert.equal(mac.launch.hdrViewer, false);
  viewerHdrDynamic = true;
  assert.equal(mac.launch.hdrViewer, true);

  assert.equal(mac.launch.displayHdr(7), true);
  assert.equal(mac.launch.displayHdr(-1), true); // signed 32-bit CGDirectDisplayID coerced via >>> 0
  assert.equal(mac.launch.displayHdr('bad'), false);
  assert.equal(mac.launch.viewerHdr(0), true);
  const handleBuf = Buffer.alloc(8);
  handleBuf.writeBigUInt64LE(0x123456789abcn, 0);
  assert.equal(mac.launch.viewerHdr(handleBuf), true);
  assert.equal(mac.calls.find(([n, a]) => n === 'ur_viewer_hdr' && a[0] === 0x123456789abcn) !== undefined, true);
  assert.equal(mac.launch.viewerHdr(-1), false);
  assert.equal(mac.launch.enableHdr({ ptr: 'ep' }), true);
  assert.equal(mac.launch.enableHdr(null), false);
  assert.equal(mac.launch.winHdrSupported(true, 0), false);
  assert.equal(mac.launch.winVddSetHdr(true), false);

  const win = loadNativeVideoFixture({
    platform: 'win32',
    hasEnableHdr: true, hasDisplayHdr: false, hasViewerHdr: false,
    hasWinHdrSupported: true, hasWinVddSetHdr: true,
  });
  assert.equal(win.launch.hdrHost, true);
  assert.equal(win.launch.hdrViewer, false);
  assert.equal(win.launch.winHdrSupported(true, 0), true);
  assert.equal(win.launch.winHdrSupported(false, 42), true);
  assert.equal(win.launch.winVddSetHdr(true), true);
  assert.equal(win.launch.winVddSetHdr(false), true);
  assert.equal(win.launch.displayHdr(1), false);
  assert.equal(win.launch.viewerHdr(0), false);

  const legacy = loadNativeVideoFixture({
    hasEnableHdr: false, hasDisplayHdr: false, hasViewerHdr: false,
    hasWinHdrSupported: false, hasWinVddSetHdr: false,
  });
  assert.equal(legacy.launch.hdrHost, false);
  assert.equal(legacy.launch.hdrViewer, false);
  assert.equal(legacy.launch.displayHdr(1), false);
  assert.equal(legacy.launch.viewerHdr(0), false);
  assert.equal(legacy.launch.winHdrSupported(true, 0), false);
  assert.equal(legacy.launch.winVddSetHdr(true), false);
  assert.equal(legacy.launch.enableHdr({ ptr: 'ep' }), false);

  const fmt = { width: 2560, height: 1600, fps: 60, kbps: 60000, codec: 'H265' };

  // Default SDR: ur_enable_hdr is NEVER called.
  mac.calls.length = 0;
  const sdrHost = mac.launch({
    role: 'host', format: fmt, displayId: 1, sourceHz: 60,
    directTls: makeMaterial(), authentication: false,
    onReady() {}, onSample() {}, onError() {},
  });
  assert.equal(mac.calls.some(([n]) => n === 'ur_enable_hdr'), false);
  assert.equal(mac.calls.some(([n]) => n === 'ur_start'), true);
  sdrHost.stop();

  // Desktop host with hdr: true calls ur_enable_hdr strictly AFTER open and BEFORE ur_start.
  mac.calls.length = 0;
  const hdrHost = mac.launch({
    role: 'host', format: fmt, displayId: 1, sourceHz: 60,
    directTls: makeMaterial(), authentication: false, hdr: true,
    onReady() {}, onSample() {}, onError() {},
  });
  const hostOrder = mac.calls.map(([n]) => n);
  assert.ok(hostOrder.indexOf('ur_open_direct_host') >= 0);
  assert.ok(hostOrder.indexOf('ur_enable_hdr') > hostOrder.indexOf('ur_open_direct_host'));
  assert.ok(hostOrder.indexOf('ur_enable_hdr') < hostOrder.indexOf('ur_start'));
  hdrHost.stop();

  // Desktop viewer with hdr: true calls ur_enable_hdr strictly AFTER open and BEFORE ur_start.
  mac.calls.length = 0;
  const hdrViewer = mac.launch({
    role: 'viewer', format: fmt, directTls: makeMaterial(), directPort: 51234,
    authentication: false, hdr: true,
    onReady() {}, onSample() {}, onError() {},
  });
  const viewerOrder = mac.calls.map(([n]) => n);
  assert.ok(viewerOrder.indexOf('ur_enable_hdr') > viewerOrder.indexOf('ur_open_direct_viewer'));
  assert.ok(viewerOrder.indexOf('ur_enable_hdr') < viewerOrder.indexOf('ur_start'));
  hdrViewer.stop();

  // Login and flash-lab trial NEVER call ur_enable_hdr even if hdr: true is passed.
  const socket = { pipe(p) { return p; }, unpipe() {} };
  mac.calls.length = 0;
  const loginViewer = mac.launch({
    role: 'viewer', format: { width: 1920, height: 1080, fps: 30, kbps: 40000, codec: 'H265' },
    socket, authentication: true, hdr: true,
    onReady() {}, onSample() {}, onError() {},
  });
  assert.equal(mac.calls.some(([n]) => n === 'ur_enable_hdr'), false);
  loginViewer.stop();

  mac.calls.length = 0;
  const trialViewer = mac.launch({
    role: 'viewer', format: fmt, socket, authentication: false, trialMode: 0, hdr: true,
    onReady() {}, onSample() {}, onError() {},
  });
  assert.equal(mac.calls.some(([n]) => n === 'ur_enable_hdr'), false);
  trialViewer.stop();

  // Rejecting / missing ur_enable_hdr when hdr: true aborts before ur_start and closes handle cleanly.
  const failing = loadNativeVideoFixture({ hasEnableHdr: true, enableHdrResult: false });
  assert.throws(() => failing.launch({
    role: 'host', format: fmt, displayId: 1, directTls: makeMaterial(),
    authentication: false, hdr: true,
    onReady() {}, onSample() {}, onError() {},
  }), /HDR10/);
  assert.equal(failing.calls.some(([n]) => n === 'ur_start'), false);
  assert.equal(failing.calls.some(([n]) => n === 'ur_close'), true);
});

test('pairing advertises hdr: true ONLY on unlocked host hello and keeps viewer hello exact key-count untouched', { timeout: 6000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uni-pair-hdr-'));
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

  // 1. Unlocked host with nativeHdr: true -> viewer.nativeHdr === true, host.nativeHdr === false.
  const viewerNode = await makeNode('viewer', '主控Mac', { nativeHdr: true, nativeAudio: true });
  const winHost = await makeNode('host-win', 'Win主机', { nativeHdr: true, platform: 'win32', lockScreen: false });
  const r1 = await pairOnce(viewerNode, winHost);
  assert.equal(r1.client.nativeHdr, true);
  assert.equal(r1.server.nativeHdr, false);

  // 2. Legacy host without nativeHdr -> viewer.nativeHdr === false.
  const legacyHost = await makeNode('host-legacy', '旧主机', { nativeHdr: false });
  const r2 = await pairOnce(viewerNode, legacyHost);
  assert.equal(r2.client.nativeHdr, false);
  assert.equal(r2.server.nativeHdr, false);

  // 3. Locked host with nativeHdr: true MUST NOT advertise hdr: true.
  const macHost = await makeNode('host-mac', '锁屏Mac', { nativeHdr: true });
  const r3 = await pairOnce(viewerNode, macHost, { remember: true });
  r3.client.close();
  r3.server.close();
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
  assert.equal(lockedClient.nativeHdr, false);
  assert.equal(lockedServer.nativeHdr, false);

  // 4. Raw TLS wire inspection: viewer hello MUST NEVER include `hdr` or `audio` (first-login/Wire.mm compat).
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
        sock.destroy();
      }
    });
  });
  servers.push(rawServer);
  await new Promise(resolve => rawServer.listen({ host, port: 0 }, resolve));
  const rawClient = viewerNode.dial({ host, port: rawServer.address().port });
  sessions.push(rawClient);
  await once(rawClient, 'close');
  assert.ok(rawViewerHello);
  assert.equal(rawViewerHello.type, 'hello');
  assert.equal(Object.hasOwn(rawViewerHello, 'hdr'), false);
  assert.equal(Object.hasOwn(rawViewerHello, 'audio'), false);
  // Exact viewer hello keys matching native/mac/first-login/Wire.mm (type, name, platform, known, video, independentDisplay, lockScreen).
  assert.deepEqual(Object.keys(rawViewerHello).sort(), [
    'independentDisplay', 'known', 'lockScreen', 'name', 'platform', 'type', 'video',
  ]);
});

function makeMockLink({
  peerPlatform = 'darwin',
  nativeHdr = true,
  loginRequired = false,
  directMaterial,
} = {}) {
  const link = new EventEmitter();
  link.sent = [];
  link.ready = true;
  link.nativeVideo = true;
  link.nativeAudio = true;
  link.nativeHdr = nativeHdr;
  link.lockScreen = true;
  link.independentDisplay = true;
  link.trustedReconnect = true;
  link.loginRequired = loginRequired;
  link.firstLogin = false;
  link.peerId = 'a'.repeat(64);
  link.peer = { id: link.peerId, name: 'Peer', platform: peerPlatform };
  link.send = msg => { link.sent.push(msg); return true; };
  link.close = reason => { link.ready = false; link.closed = reason; link.emit('close', reason); };
  link.openVideo = cb => { cb({}); return true; };
  if (directMaterial !== undefined) {
    link.directMediaMaterial = () => typeof directMaterial === 'function' ? directMaterial() : directMaterial;
  }
  return link;
}

function makeControllerPair({
  hostPlatform = 'darwin',
  viewerHdr = true,
  hostHdr = true,
  linkNativeHdr = true,
  displayHdrFn = () => true,
  winHdrSupportedFn = () => true,
  winVddSetHdrFn = () => true,
  prepareFn,
  directTls = true,
  loginRequired = false,
} = {}) {
  const peer = { id: 'a'.repeat(64), name: 'Peer', platform: hostPlatform };
  const hostCalls = [], viewerCalls = [], events = [];

  const hostNative = Object.assign(opts => {
    hostCalls.push(opts);
    return {
      stop() {},
      ...(opts.directTls ? { directTls: true, directPort: 53222 } : {}),
    };
  }, {
    hdrHost: hostHdr,
    hdrViewer: false,
    displayHdr: id => { events.push(['displayHdr', id]); return displayHdrFn(id); },
    winHdrSupported: (virt, id) => { events.push(['winHdrSupported', virt, id]); return winHdrSupportedFn(virt, id); },
    winVddSetHdr: en => { events.push(['winVddSetHdr', en]); return winVddSetHdrFn(en); },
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
    hdrHost: true,
    hdrViewer: viewerHdr,
    directTls, directTlsViewer: directTls, localCursor: true, trialLib: {},
  });

  const hostState = { enabled: true, platform: hostPlatform, devices: [] };
  const viewerState = { enabled: false, platform: 'darwin', devices: [] };
  const hostLink = makeMockLink({
    peerPlatform: 'darwin', nativeHdr: false, loginRequired,
    directMaterial: directTls ? () => makeMaterial() : undefined,
  });
  const viewerLink = makeMockLink({
    peerPlatform: hostPlatform, nativeHdr: linkNativeHdr, loginRequired,
    directMaterial: directTls ? () => makeMaterial() : undefined,
  });
  const nextLink = makeMockLink({
    peerPlatform: hostPlatform, nativeHdr: linkNativeHdr, loginRequired: false,
    directMaterial: directTls ? () => makeMaterial() : undefined,
  });

  const hostCtrl = new Controller({
    pairing: { trusted: () => [peer] },
    isLocal: () => true,
    native: hostNative,
    state: hostState,
    emit() {},
    update() {},
    async prepare(useNative, settings, auth) {
      events.push(['prepare', settings.virtual === true]);
      if (prepareFn) return prepareFn(useNative, settings, auth);
      return {
        input: { handle: () => true, releaseAll: () => true },
        display: {
          id: settings.virtual ? 99 : 7,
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
    pairing: { trusted: () => [peer], dial: ({ expectedId }) => expectedId ? nextLink : viewerLink },
    isLocal: () => true,
    native: viewerNative,
    state: viewerState,
    emit() {},
    update() {},
    async prepare() { throw Error('unexpected'); },
    onEnd() {},
    onPair() {},
    trialAllowed: () => true,
  });

  return {
    hostCtrl, viewerCtrl, hostLink, viewerLink, nextLink,
    hostState, viewerState, hostCalls, viewerCalls, events,
  };
}

test('Controller default SDR leaves wire, native options, and hdrNotice clean; quality validates hdr boolean', async () => {
  const baseReq = { width: 2560, height: 1600, fps: 60, cursorMode: 'local' };
  assert.throws(() => quality({ ...baseReq, hdr: 'yes' }, true), /HDR/);
  assert.throws(() => quality({ ...baseReq, hdr: 1 }, true), /HDR/);
  assert.deepEqual(quality({ ...baseReq, hdr: true }, true), baseReq);
  assert.deepEqual(quality({ ...baseReq, hdr: false }, true), baseReq);

  const fx = makeControllerPair({ hostPlatform: 'win32', viewerHdr: true, hostHdr: true, linkNativeHdr: true });
  try {
    fx.hostCtrl.incoming(fx.hostLink, '192.168.0.110');
    fx.viewerCtrl.connect('192.168.0.104', 49762, baseReq);
    fx.hostLink.emit('ready');
    fx.viewerLink.emit('ready');

    const startMsg = fx.viewerLink.sent.find(m => m.type === 'start');
    assert.equal(Object.hasOwn(startMsg, 'hdr'), false);
    assert.equal(Object.hasOwn(startMsg.settings, 'hdr'), false);

    fx.hostLink.emit('message', startMsg);
    await drain();
    await drain();

    const readyMsg = fx.hostLink.sent.find(m => m.type === 'videoReady');
    assert.equal(Object.hasOwn(readyMsg, 'hdr'), false);
    assert.equal(Object.hasOwn(readyMsg, 'hdrFallback'), false);
    assert.equal(fx.hostCalls[0].hdr, undefined);
    assert.equal(fx.events.some(([e]) => e === 'winVddSetHdr' || e === 'winHdrSupported'), false);

    fx.viewerLink.emit('message', readyMsg);
    assert.equal(fx.viewerCalls[0].hdr, undefined);
    assert.equal(Boolean(fx.viewerState.session.video.hdr), false);
    assert.equal(fx.viewerState.session.hdrNotice, undefined);
  } finally {
    fx.hostCtrl.stop();
    fx.viewerCtrl.stop();
  }
});

test('Controller negotiates HDR10 end-to-end on Win physical, Win virtual (UniVdd), and Mac physical displays', async () => {
  // 1. Windows physical display with HDR active.
  {
    const fx = makeControllerPair({
      hostPlatform: 'win32', viewerHdr: true, hostHdr: true, linkNativeHdr: true,
      winHdrSupportedFn: (virt, id) => virt === false && id === 7,
    });
    try {
      fx.hostCtrl.incoming(fx.hostLink, '192.168.0.110');
      fx.viewerCtrl.connect('192.168.0.104', 49762, { width: 2560, height: 1600, fps: 60, cursorMode: 'local', hdr: true });
      fx.hostLink.emit('ready');
      fx.viewerLink.emit('ready');

      const startMsg = fx.viewerLink.sent.find(m => m.type === 'start');
      assert.equal(startMsg.hdr, true);
      assert.equal(Object.hasOwn(startMsg.settings, 'hdr'), false);

      fx.hostLink.emit('message', startMsg);
      await drain();
      await drain();

      const readyMsg = fx.hostLink.sent.find(m => m.type === 'videoReady');
      assert.equal(readyMsg.hdr, true);
      assert.equal(readyMsg.hdrFallback, undefined);
      assert.equal(fx.hostCalls[0].hdr, true);
      assert.equal(fx.hostState.session.video.hdr, true);
      assert.deepEqual(fx.events, [['prepare', false], ['winHdrSupported', false, 7]]);

      fx.viewerLink.emit('message', readyMsg);
      assert.equal(fx.viewerCalls[0].hdr, true);
      assert.equal(fx.viewerState.session.video.hdr, true);
      assert.equal(fx.viewerState.session.hdrNotice, undefined);
    } finally {
      fx.hostCtrl.stop();
      fx.viewerCtrl.stop();
    }
  }

  // 2. Windows virtual display (UniVdd): arms winVddSetHdr(true) BEFORE prepare, verifies AFTER, resets to false on stop.
  {
    const fx = makeControllerPair({
      hostPlatform: 'win32', viewerHdr: true, hostHdr: true, linkNativeHdr: true,
      winHdrSupportedFn: () => true,
      winVddSetHdrFn: () => true,
    });
    try {
      fx.hostCtrl.incoming(fx.hostLink, '192.168.0.110');
      fx.viewerCtrl.connect('192.168.0.104', 49762, {
        width: 2560, height: 1600, fps: 60, virtual: true, cursorMode: 'local', hdr: true,
      });
      fx.hostLink.emit('ready');
      fx.viewerLink.emit('ready');

      const startMsg = fx.viewerLink.sent.find(m => m.type === 'start');
      assert.equal(startMsg.hdr, true);
      fx.hostLink.emit('message', startMsg);
      await drain();
      await drain();

      const readyMsg = fx.hostLink.sent.find(m => m.type === 'videoReady');
      assert.equal(readyMsg.hdr, true);
      assert.equal(readyMsg.virtual, true);
      assert.equal(fx.hostCalls[0].hdr, true);
      assert.deepEqual(fx.events, [
        ['winHdrSupported', true, 0],
        ['winVddSetHdr', true],
        ['prepare', true],
        ['winHdrSupported', false, 99],
      ]);

      fx.viewerLink.emit('message', readyMsg);
      assert.equal(fx.viewerCalls[0].hdr, true);
      assert.equal(fx.viewerState.session.video.hdr, true);
      assert.equal(fx.viewerState.session.hdrNotice, undefined);
    } finally {
      fx.hostCtrl.stop();
      fx.viewerCtrl.stop();
    }
    assert.deepEqual(fx.events.at(-1), ['winVddSetHdr', false], 'winVddSetHdr(false) must run on session stop');
  }

  // 3. Windows virtual display fallback when post-promote HDR verification fails -> resets winVddSetHdr(false) cleanly.
  {
    const fx = makeControllerPair({
      hostPlatform: 'win32', viewerHdr: true, hostHdr: true, linkNativeHdr: true,
      winHdrSupportedFn: (virt) => virt === true, // supports pre-check, but Windows refused HDR activation
      winVddSetHdrFn: () => true,
    });
    try {
      fx.hostCtrl.incoming(fx.hostLink, '192.168.0.110');
      fx.viewerCtrl.connect('192.168.0.104', 49762, {
        width: 2560, height: 1600, fps: 60, virtual: true, cursorMode: 'local', hdr: true,
      });
      fx.hostLink.emit('ready');
      fx.viewerLink.emit('ready');

      fx.hostLink.emit('message', fx.viewerLink.sent.find(m => m.type === 'start'));
      await drain();
      await drain();

      const readyMsg = fx.hostLink.sent.find(m => m.type === 'videoReady');
      assert.equal(readyMsg.hdr, undefined);
      assert.equal(readyMsg.hdrFallback, 'host-sdr');
      assert.equal(fx.hostCalls[0].hdr, undefined);
      assert.deepEqual(fx.events, [
        ['winHdrSupported', true, 0],
        ['winVddSetHdr', true],
        ['prepare', true],
        ['winHdrSupported', false, 99],
        ['winVddSetHdr', false],
      ]);

      fx.viewerLink.emit('message', readyMsg);
      assert.equal(fx.viewerCalls[0].hdr, undefined);
      assert.equal(Boolean(fx.viewerState.session.video.hdr), false);
      assert.equal(fx.viewerState.session.hdrNotice, HOST_SDR_NOTICE);
    } finally {
      fx.hostCtrl.stop();
      fx.viewerCtrl.stop();
    }
  }

  // 4. Windows virtual display resets winVddSetHdr(false) if prepare() throws.
  {
    const fx = makeControllerPair({
      hostPlatform: 'win32', viewerHdr: true, hostHdr: true, linkNativeHdr: true,
      winHdrSupportedFn: () => true,
      winVddSetHdrFn: () => true,
      prepareFn: async () => { throw Error('UniVdd promote failed'); },
    });
    try {
      fx.hostCtrl.incoming(fx.hostLink, '192.168.0.110');
      fx.viewerCtrl.connect('192.168.0.104', 49762, {
        width: 2560, height: 1600, fps: 60, virtual: true, cursorMode: 'local', hdr: true,
      });
      fx.hostLink.emit('ready');
      fx.viewerLink.emit('ready');
      fx.hostLink.emit('message', fx.viewerLink.sent.find(m => m.type === 'start'));
      await drain();
      await drain();
      assert.deepEqual(fx.events.at(-1), ['winVddSetHdr', false]);
    } finally {
      fx.hostCtrl.stop();
      fx.viewerCtrl.stop();
    }
  }

  // 5. macOS physical HDR display -> succeeds with hdr: true.
  {
    const fx = makeControllerPair({
      hostPlatform: 'darwin', viewerHdr: true, hostHdr: true, linkNativeHdr: true,
      displayHdrFn: id => id === 7,
    });
    try {
      fx.hostCtrl.incoming(fx.hostLink, '192.168.0.110');
      fx.viewerCtrl.connect('192.168.0.104', 49762, { width: 2560, height: 1600, fps: 60, cursorMode: 'local', hdr: true });
      fx.hostLink.emit('ready');
      fx.viewerLink.emit('ready');

      fx.hostLink.emit('message', fx.viewerLink.sent.find(m => m.type === 'start'));
      await drain();
      await drain();

      const readyMsg = fx.hostLink.sent.find(m => m.type === 'videoReady');
      assert.equal(readyMsg.hdr, true);
      assert.equal(fx.hostCalls[0].hdr, true);
      assert.deepEqual(fx.events, [['prepare', false], ['displayHdr', 7]]);

      fx.viewerLink.emit('message', readyMsg);
      assert.equal(fx.viewerCalls[0].hdr, true);
      assert.equal(fx.viewerState.session.video.hdr, true);
      assert.equal(fx.viewerState.session.hdrNotice, undefined);
    } finally {
      fx.hostCtrl.stop();
      fx.viewerCtrl.stop();
    }
  }

  // 6. macOS physical SDR-only display -> falls back cleanly with HOST_SDR_NOTICE.
  {
    const fx = makeControllerPair({
      hostPlatform: 'darwin', viewerHdr: true, hostHdr: true, linkNativeHdr: true,
      displayHdrFn: () => false,
    });
    try {
      fx.hostCtrl.incoming(fx.hostLink, '192.168.0.110');
      fx.viewerCtrl.connect('192.168.0.104', 49762, { width: 2560, height: 1600, fps: 60, cursorMode: 'local', hdr: true });
      fx.hostLink.emit('ready');
      fx.viewerLink.emit('ready');

      fx.hostLink.emit('message', fx.viewerLink.sent.find(m => m.type === 'start'));
      await drain();
      await drain();

      const readyMsg = fx.hostLink.sent.find(m => m.type === 'videoReady');
      assert.equal(readyMsg.hdr, undefined);
      assert.equal(readyMsg.hdrFallback, 'host-sdr');
      assert.equal(fx.hostCalls[0].hdr, undefined);

      fx.viewerLink.emit('message', readyMsg);
      assert.equal(fx.viewerCalls[0].hdr, undefined);
      assert.equal(Boolean(fx.viewerState.session.video.hdr), false);
      assert.equal(fx.viewerState.session.hdrNotice, HOST_SDR_NOTICE);
    } finally {
      fx.hostCtrl.stop();
      fx.viewerCtrl.stop();
    }
  }
});

test('Mac 独立主屏 with HDR auto-falls back to SDR and surfaces exact macOS 独立主屏不支持 HDR notice (both new and legacy hosts)', async () => {
  // 1. New macOS host (link.nativeHdr === true): sends hdrFallback: 'mac-virtual', never arms HDR.
  {
    const fx = makeControllerPair({
      hostPlatform: 'darwin', viewerHdr: true, hostHdr: true, linkNativeHdr: true,
      displayHdrFn: () => { throw Error('displayHdr should not be called on macOS virtual display'); },
    });
    try {
      fx.hostCtrl.incoming(fx.hostLink, '192.168.0.110');
      fx.viewerCtrl.connect('192.168.0.104', 49762, {
        width: 2560, height: 1600, fps: 60, virtual: true, cursorMode: 'local', hdr: true,
      });
      fx.hostLink.emit('ready');
      fx.viewerLink.emit('ready');

      const startMsg = fx.viewerLink.sent.find(m => m.type === 'start');
      assert.equal(startMsg.hdr, true);
      fx.hostLink.emit('message', startMsg);
      await drain();
      await drain();

      const readyMsg = fx.hostLink.sent.find(m => m.type === 'videoReady');
      assert.equal(readyMsg.virtual, true);
      assert.equal(readyMsg.hdr, undefined);
      assert.equal(readyMsg.hdrFallback, 'mac-virtual');
      assert.equal(fx.hostCalls[0].hdr, undefined);

      fx.viewerLink.emit('message', readyMsg);
      assert.equal(fx.viewerCalls[0].hdr, undefined);
      assert.equal(Boolean(fx.viewerState.session.video.hdr), false);
      assert.equal(fx.viewerState.session.hdrNotice, MAC_VIRTUAL_NOTICE);
    } finally {
      fx.hostCtrl.stop();
      fx.viewerCtrl.stop();
    }
  }

  // 2. Older macOS host (link.nativeHdr === false): viewer omits start.hdr, still detects Mac virtual fallback client-side.
  {
    const fx = makeControllerPair({
      hostPlatform: 'darwin', viewerHdr: true, hostHdr: false, linkNativeHdr: false,
    });
    try {
      fx.hostCtrl.incoming(fx.hostLink, '192.168.0.110');
      fx.viewerCtrl.connect('192.168.0.104', 49762, {
        width: 2560, height: 1600, fps: 60, virtual: true, cursorMode: 'local', hdr: true,
      });
      fx.hostLink.emit('ready');
      fx.viewerLink.emit('ready');

      const startMsg = fx.viewerLink.sent.find(m => m.type === 'start');
      assert.equal(Object.hasOwn(startMsg, 'hdr'), false);
      fx.hostLink.emit('message', startMsg);
      await drain();
      await drain();

      const readyMsg = fx.hostLink.sent.find(m => m.type === 'videoReady');
      assert.equal(readyMsg.hdr, undefined);
      assert.equal(readyMsg.hdrFallback, undefined);
      fx.viewerLink.emit('message', readyMsg);
      assert.equal(fx.viewerCalls[0].hdr, undefined);
      assert.equal(fx.viewerState.session.hdrNotice, MAC_VIRTUAL_NOTICE);
    } finally {
      fx.hostCtrl.stop();
      fx.viewerCtrl.stop();
    }
  }

  // 3. Older non-Mac-virtual host (link.nativeHdr === false) -> viewer omits start.hdr and surfaces HOST_SDR_NOTICE.
  {
    const fx = makeControllerPair({
      hostPlatform: 'win32', viewerHdr: true, hostHdr: false, linkNativeHdr: false,
    });
    try {
      fx.hostCtrl.incoming(fx.hostLink, '192.168.0.110');
      fx.viewerCtrl.connect('192.168.0.104', 49762, {
        width: 2560, height: 1600, fps: 60, cursorMode: 'local', hdr: true,
      });
      fx.hostLink.emit('ready');
      fx.viewerLink.emit('ready');

      const startMsg = fx.viewerLink.sent.find(m => m.type === 'start');
      assert.equal(Object.hasOwn(startMsg, 'hdr'), false);
      fx.hostLink.emit('message', startMsg);
      await drain();
      await drain();

      fx.viewerLink.emit('message', fx.hostLink.sent.find(m => m.type === 'videoReady'));
      assert.equal(fx.viewerState.session.hdrNotice, HOST_SDR_NOTICE);
    } finally {
      fx.hostCtrl.stop();
      fx.viewerCtrl.stop();
    }
  }
});

test('Controller rejects HDR on login/trial, rejects malformed/unsolicited hdr messages, and preserves hdr across login handoff', async t => {
  const req = { width: 2560, height: 1600, fps: 60, cursorMode: 'local' };

  // Unsolicited videoReady.hdr
  {
    const fx = makeControllerPair({ viewerHdr: true, linkNativeHdr: true });
    fx.viewerCtrl.connect('192.168.0.104', 49762, req);
    fx.viewerLink.emit('ready');
    fx.viewerLink.emit('message', {
      type: 'videoReady',
      format: { width: 2560, height: 1600, fps: 60, kbps: 60000, codec: 'H265' },
      hdr: true,
    });
    assert.match(fx.viewerLink.closed || '', /HDR/);
  }

  // Invalid / arbitrary hdrFallback string from peer is rejected (never rendered raw).
  {
    const fx = makeControllerPair({ viewerHdr: true, linkNativeHdr: true });
    fx.viewerCtrl.connect('192.168.0.104', 49762, { ...req, hdr: true });
    fx.viewerLink.emit('ready');
    fx.viewerLink.emit('message', {
      type: 'videoReady',
      format: { width: 2560, height: 1600, fps: 60, kbps: 60000, codec: 'H265' },
      hdrFallback: 'arbitrary-spoofed-text',
    });
    assert.match(fx.viewerLink.closed || '', /HDR/);
  }

  // Simultaneous hdr: true and hdrFallback rejected.
  {
    const fx = makeControllerPair({ viewerHdr: true, linkNativeHdr: true });
    fx.viewerCtrl.connect('192.168.0.104', 49762, { ...req, hdr: true });
    fx.viewerLink.emit('ready');
    fx.viewerLink.emit('message', {
      type: 'videoReady',
      format: { width: 2560, height: 1600, fps: 60, kbps: 60000, codec: 'H265' },
      hdr: true,
      hdrFallback: 'host-sdr',
    });
    assert.match(fx.viewerLink.closed || '', /HDR/);
  }

  // Host rejects hdr on login, trial, and inside settings.
  for (const badMsg of [
    { type: 'start', video: 'metal', authentication: true, hdr: true, settings: { width: 1920, height: 1080, fps: 30 } },
    { type: 'start', video: 'metal', trial: 'pilot', hdr: true, settings: { width: 3840, height: 2160, fps: 120, virtual: true, cursorMode: 'local' } },
    { type: 'start', video: 'metal', settings: { width: 1920, height: 1080, fps: 60, hdr: true } },
    { type: 'start', video: 'metal', hdrFallback: 'host-sdr', settings: { width: 1920, height: 1080, fps: 60 } },
  ]) {
    const fx = makeControllerPair({ hostHdr: true, loginRequired: badMsg.authentication === true });
    fx.hostCtrl.incoming(fx.hostLink, '192.168.0.110');
    fx.hostLink.emit('ready');
    fx.hostLink.emit('message', badMsg);
    assert.match(fx.hostLink.closed || '', /HDR/);
  }

  // Login never sends start.hdr; after unlock handoff, desktop reconnect sends start.hdr.
  {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const fx = makeControllerPair({
      hostPlatform: 'darwin', viewerHdr: true, linkNativeHdr: true, loginRequired: true, directTls: false,
    });
    try {
      fx.viewerCtrl.connect('192.168.0.104', 49762, { ...req, hdr: true });
      fx.viewerLink.emit('ready');
      fx.viewerCtrl.command(fx.viewerState.session.id, 'openLogin');
      assert.equal(Object.hasOwn(fx.viewerLink.sent[0], 'hdr'), false);
      fx.viewerLink.emit('message', {
        type: 'videoReady', authentication: true,
        format: { width: 1920, height: 1080, fps: 30, kbps: 40000, codec: 'H265' },
      });
      assert.equal(fx.viewerState.session.hdrNotice, undefined);
      fx.viewerCalls[0].onReady();
      fx.viewerLink.emit('message', { type: 'consoleReady' });
      t.mock.timers.tick(450);
      fx.nextLink.emit('ready');
      assert.equal(fx.nextLink.sent[0].hdr, true, 'hdr: true preference survives login handoff to desktop');
    } finally {
      fx.viewerCtrl.stop();
    }
  }
});

test('app.cjs wires nativeHdr host/viewer capabilities and resets winVddSetHdr on teardown', () => {
  const src = fs.readFileSync(appMainPath, 'utf8');
  assert.match(src, /nativeHdr:\s*native\?\.hdrHost\s*===\s*true/);
  assert.match(src, /nativeHdr:\s*native\?\.hdrViewer\s*===\s*true/);
  assert.match(src, /native\?\.winVddSetHdr\?\.\(false\)/);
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

async function setupUiFixture(t, { actions = {}, storageData = new Map(), omitIds = [] } = {}) {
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
  global.window.localStorage = storageData instanceof Map ? {
    getItem: k => storageData.has(k) ? storageData.get(k) : null,
    setItem: (k, v) => storageData.set(k, String(v)),
  } : storageData;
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
    onHdrNoticeToggle: () => calls.push(['hdrNoticeToggle']),
    ...actions,
  });
  return { ui, get, calls, storageData };
}

test('index.html and style.css define #hdr-stream (default OFF), #viewer-hdr pill, and #hdr-notice stage banner', () => {
  const html = fs.readFileSync(indexPath, 'utf8');
  const css = fs.readFileSync(stylePath, 'utf8');
  assert.match(html, /id="hdr-stream-choice"/);
  assert.match(html, /<input type="checkbox" id="hdr-stream"[^>]*>/);
  assert.doesNotMatch(html, /<input[^>]*id="hdr-stream"[^>]*\bchecked\b/);
  assert.match(html, /HDR10 高动态范围/);
  assert.match(html, /默认 SDR；支持 Win 物理\/独立屏与 Mac 物理 HDR 屏，Mac 独立主屏不支持 HDR/);
  assert.match(html, /id="viewer-hdr"[^>]*>HDR10</);

  // #hdr-notice sits inside #stage between </header> and <video> so macOS CAMetalLayer never occludes it.
  const barEnd = html.indexOf('</header>', html.indexOf('id="stage"'));
  const noticeIdx = html.indexOf('id="hdr-notice"');
  const videoIdx = html.indexOf('id="remote-video"');
  assert.ok(barEnd > 0 && noticeIdx > barEnd && videoIdx > noticeIdx);
  assert.match(css, /\.bar \.hdr-badge\s*\{/);
  assert.match(css, /\.hdr-notice\s*\{/);
});

test('ui.mjs defaults HDR OFF (SDR), persists uni-remote.hdr, updates #advanced-summary, and handles nativeHdr=false', async t => {
  const store = new Map();
  const baseState = {
    name: 'MacViewer', platform: 'darwin', version: '0.6.0', port: 49762,
    nativeVideo: true, nativeAudio: true, nativeHdr: true, addresses: ['192.168.0.10'],
    devices: [{ id: 'a'.repeat(64), name: 'Peer', platform: 'win32', host: '192.168.0.20', port: 49762 }],
    trusted: [], permissions: { screen: true, input: true }, canPost: true, session: null, error: '',
  };

  const first = await setupUiFixture(t, { storageData: store });
  first.ui.render(baseState);
  assert.equal(first.get('hdr-stream-choice').hidden, false);
  assert.equal(first.get('hdr-stream').checked, false);
  assert.equal(first.get('hdr-stream').disabled, false);
  assert.equal(first.get('advanced-summary').textContent, '2帧');

  // Default OFF omits `hdr` from quality().
  first.get('host').value = '192.168.0.20';
  first.get('manual').onsubmit({ preventDefault() {} });
  assert.deepEqual(first.calls[0], ['connect', '192.168.0.20', 49762, {
    width: 2560, height: 1600, fps: 60, cursorMode: 'local',
  }]);
  assert.equal('hdr' in first.calls[0][3], false);

  // Enabling HDR persists '1', adds 'HDR' to #advanced-summary, and emits hdr: true.
  first.get('hdr-stream').checked = true;
  first.get('hdr-stream').onchange();
  assert.equal(store.get('uni-remote.hdr'), '1');
  assert.equal(first.get('advanced-summary').textContent, '2帧 · HDR');
  first.get('manual').onsubmit({ preventDefault() {} });
  assert.deepEqual(first.calls[1], ['connect', '192.168.0.20', 49762, {
    width: 2560, height: 1600, fps: 60, cursorMode: 'local', hdr: true,
  }]);

  // When nativeHdr is false, control hides/disables and omits hdr without erasing saved preference.
  first.ui.render({ ...baseState, nativeHdr: false });
  assert.equal(first.get('hdr-stream-choice').hidden, true);
  assert.equal(first.get('hdr-stream').disabled, true);
  assert.equal(first.get('advanced-summary').textContent, '2帧');
  first.get('manual').onsubmit({ preventDefault() {} });
  assert.equal('hdr' in first.calls[2][3], false);

  // Reloading restores saved '1' when nativeHdr is true, then turning OFF persists '0'.
  const second = await setupUiFixture(t, { storageData: store });
  second.ui.render(baseState);
  assert.equal(second.get('hdr-stream').checked, true);
  assert.equal(second.get('advanced-summary').textContent, '2帧 · HDR');
  second.get('hdr-stream').checked = false;
  second.get('hdr-stream').onchange();
  assert.equal(store.get('uni-remote.hdr'), '0');
  assert.equal(second.get('advanced-summary').textContent, '2帧');

  // Minimal-DOM fixture omitting HDR nodes does not throw.
  const minimal = await setupUiFixture(t, {
    omitIds: ['hdr-stream-choice', 'hdr-stream', 'viewer-hdr', 'hdr-notice', 'hdr-notice-text', 'hdr-notice-close'],
  });
  minimal.ui.render(baseState);
  minimal.get('host').value = '192.168.0.20';
  minimal.get('manual').onsubmit({ preventDefault() {} });
  assert.equal('hdr' in minimal.calls[0][3], false);
});

test('ui.mjs shows #viewer-hdr pill only on active HDR desktop stream and auto-dismisses/closes #hdr-notice safely', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { ui, get, calls } = await setupUiFixture(t);
  const peer = { id: 'a'.repeat(64), name: 'MacHost', platform: 'darwin' };
  const base = {
    name: 'MacViewer', platform: 'darwin', version: '0.6.0', port: 49762,
    nativeVideo: true, nativeHdr: true, addresses: ['192.168.0.10'],
    devices: [], trusted: [peer], permissions: { screen: true, input: true }, canPost: true, error: '',
  };

  // Hidden when SDR, login, trial, or host.
  for (const session of [
    null,
    { id: 's1', role: 'viewer', phase: 'streaming', peer, video: { width: 2560, height: 1600, fps: 60 } },
    { id: 's2', role: 'viewer', phase: 'streaming', authentication: true, peer, video: { width: 1920, height: 1080, fps: 30, hdr: true } },
    { id: 's3', role: 'viewer', phase: 'streaming', trial: { trial: 1, total: 4, phase: 1, fps: 120 }, peer, video: { width: 3840, height: 2160, fps: 120, hdr: true } },
    { id: 's4', role: 'host', phase: 'streaming', peer, video: { width: 2560, height: 1600, fps: 60, hdr: true } },
  ]) {
    ui.render({ ...base, session });
    assert.equal(get('viewer-hdr').hidden, true);
    assert.equal(get('hdr-notice').hidden, true);
  }

  // Visible HDR10 pill on active HDR desktop viewer stream.
  ui.render({
    ...base,
    session: { id: 's-hdr', role: 'viewer', phase: 'streaming', peer, video: { width: 2560, height: 1600, fps: 60, hdr: true } },
  });
  assert.equal(get('viewer-hdr').hidden, false);
  assert.equal(get('hdr-notice').hidden, true);

  // Fallback notice displays on Mac virtual fallback, auto-dismisses after 7000ms, stays dismissed on re-render.
  calls.length = 0;
  const fallbackSession = {
    id: 's-mac-virt', role: 'viewer', phase: 'streaming', peer,
    video: { width: 2560, height: 1600, fps: 60, virtual: true },
    hdrNotice: MAC_VIRTUAL_NOTICE,
  };
  ui.render({ ...base, session: fallbackSession });
  assert.equal(get('viewer-hdr').hidden, true);
  assert.equal(get('hdr-notice').hidden, false);
  assert.equal(get('hdr-notice-text').textContent, MAC_VIRTUAL_NOTICE);
  assert.deepEqual(calls, [['hdrNoticeToggle']]);

  t.mock.timers.tick(6999);
  assert.equal(get('hdr-notice').hidden, false);
  t.mock.timers.tick(1);
  assert.equal(get('hdr-notice').hidden, true);
  assert.deepEqual(calls, [['hdrNoticeToggle'], ['hdrNoticeToggle']]);

  // Subsequent state updates for the same session do NOT re-open the dismissed notice.
  ui.render({ ...base, session: { ...fallbackSession } });
  assert.equal(get('hdr-notice').hidden, true);

  // New session with fallback notice opens cleanly; close button does not steal focus and restores focus to video.
  ui.render({ ...base, session: null });
  ui.render({ ...base, session: { ...fallbackSession, id: 's-mac-virt-2' } });
  assert.equal(get('hdr-notice').hidden, false);

  const closeBtn = get('hdr-notice-close');
  let prevented = false, stopped = false;
  const md = new Event('mousedown', { cancelable: true, bubbles: true });
  md.preventDefault = () => { prevented = true; };
  md.stopPropagation = () => { stopped = true; };
  closeBtn.dispatchEvent(md);
  assert.equal(prevented, true);
  assert.equal(stopped, true);

  global.document.activeElement = closeBtn;
  closeBtn.onclick();
  assert.equal(get('hdr-notice').hidden, true);
  assert.equal(global.document.activeElement, get('remote-video'));
});

test('bootApp sends stationary 12-element fullscreen overlay for #hdr-notice and returns to 8-element Direct-to-Display on auto-dismiss', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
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
  stage.querySelector = sel => sel === '.bar' ? bar : sel === '.stage-top' ? stageTop : new MockControl();
  nodes['perf-hud'].hidden = true;
  // In fullscreen immersive desktop, <video> stays 100% stationary at (0, 0, 1512, 982) while #hdr-notice floats over top.
  nodes['remote-video'].getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, width: 1512, height: 982 });
  nodes['hdr-notice'].getBoundingClientRect = () => (
    nodes['hdr-notice'].hidden === false
      ? { x: 0, y: 0, left: 0, top: 0, width: 1512, height: 34 }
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
  let listener;
  global.window = Object.assign(new EventTarget(), {
    screen: { height: 982 }, innerHeight: 949, innerWidth: 1512,
    localStorage: { getItem: () => null, setItem() {} },
    uni: {
      command: (action, payload, id) => commands.push([action, payload, id]),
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
  const peer = { id: 'a'.repeat(64), name: 'MacHost', platform: 'darwin' };
  const session = {
    id: 'sess-hdr-fs', role: 'viewer', phase: 'streaming', peer,
    video: { width: 2560, height: 1600, fps: 60, virtual: true },
    hdrNotice: MAC_VIRTUAL_NOTICE,
  };
  const state = {
    name: 'MacViewer', platform: 'darwin', version: '0.6.0', port: 49762,
    nativeVideo: true, nativeHdr: true, fullscreen: true,
    addresses: ['192.168.0.10'], devices: [], trusted: [peer],
    permissions: { screen: true, input: true }, canPost: true, session, error: '',
  };

  listener('state', state);
  listener('begin', { id: session.id, role: 'viewer', native: true, settings: { width: 2560, height: 1600, fps: 60 } });
  listener('state', state);
  assert.equal(app.fullscreenBar.isActive(), true);
  assert.equal(app.fullscreenBar.isRevealed(), false);
  assert.equal(nodes['hdr-notice'].hidden, false);
  const shownLayout = commands.filter(([action]) => action === 'layout').at(-1);
  assert.ok(shownLayout, 'showing #hdr-notice in fullscreen must send 12-element overlay layout');
  assert.deepEqual(
    shownLayout[1],
    [0, 0, 1512, 982, 0, 0, 0, 0, 0, 0, 1512, 34],
    'video stays stationary at (0,0,1512,982) with #hdr-notice chrome cutout'
  );

  commands.length = 0;
  t.mock.timers.tick(7000);
  assert.equal(nodes['hdr-notice'].hidden, true);
  assert.equal(app.fullscreenBar.isActive(), true);
  assert.equal(app.fullscreenBar.isRevealed(), false);
  const layoutCmd = commands.find(([action]) => action === 'layout');
  assert.ok(layoutCmd, 'auto-dismissing #hdr-notice must trigger layout recalculation');
  assert.deepEqual(layoutCmd[1], [0, 0, 1512, 982, 0, 0, 0, 0], 'fullscreen returns to 8-element (0,0,W,H) Direct-to-Display');
});
