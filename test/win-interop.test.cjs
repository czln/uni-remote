'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');

const { makePairing } = require('../src/main/pairing.cjs');
const { nativeVideoPath, resolveFormat } = require('../src/main/native-video.cjs');
const { NATIVE_TRANSPORTS, sanitizeMetrics, sanitizeHostStats } = require('../src/main/metrics.cjs');
const { serializeCsv } = require('../src/main/report.cjs');
const { Controller } = require('../src/main/session.cjs');
const { createInput } = require('../src/main/input.cjs');
const { interfaces, allowed, broadcastAddress, sendBroadcastAcross, PORT } = require('../src/main/discovery.cjs');
const { installHostWindow } = require('../src/main/host-window.cjs');

const LOOPBACK = '127.0.0.1';

async function setupPairing(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uni-win-interop-'));
  const servers = [];
  const sessions = [];
  t.after(async () => {
    for (const s of sessions) s.close();
    await Promise.all(servers.map(srv => new Promise(resolve => srv.close(resolve))));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const node = (folder, name, platform, overrides = {}) =>
    makePairing({ dir: path.join(root, folder), name, platform, nativeVideo: true, ...overrides });

  async function connect(from, to, isLocked) {
    let serverSide;
    const inbound = new Promise(resolve => {
      serverSide = session => session.once('pair', value => resolve([session, value]));
    });
    const server = await to.listen({
      host: LOOPBACK,
      port: 0,
      allowAddress: ip => ip === LOOPBACK,
      isLocked,
      onSession(session) { sessions.push(session); serverSide(session); },
    });
    servers.push(server);
    const client = from.dial({ host: LOOPBACK, port: server.address().port });
    sessions.push(client);
    const [[serverSession]] = await Promise.all([inbound, once(client, 'pair')]);
    const ready = Promise.all([once(client, 'ready'), once(serverSession, 'ready')]);
    assert.equal(client.approve(false), true);
    assert.equal(serverSession.approve(false), true);
    await ready;
    return { client, server: serverSession };
  }

  return { node, connect };
}

function loadNativeVideoMock({ symbols, boundPort = 54321, platform = 'win32', hwnd = 0x0000000000123456n, status = () => 0 } = {}) {
  const calls = [];
  const fakeLib = {
    func(sig) {
      const name = sig.match(/\b(ur_\w+)\(/)[1];
      if (!symbols.has(name)) throw Error('missing symbol: ' + name);
      if (name === 'ur_version') return () => 1;
      if (name === 'ur_open_direct_host') {
        return (...args) => {
          calls.push([name, args]);
          args[args.length - 1].writeUInt16LE(boundPort, 0);
          return { ptr: 'win-host' };
        };
      }
      if (name === 'ur_open_direct_viewer') {
        return (...args) => {
          calls.push([name, args]);
          return { ptr: 'win-viewer' };
        };
      }
      if (name === 'ur_status') return () => status();
      if (name === 'ur_metrics') return () => 0;
      if (name === 'ur_use_local_cursor' || name === 'ur_use_latest_frame' || name === 'ur_use_single_slot_encoder') {
        return (...args) => { calls.push([name, args]); return true; };
      }
      return (...args) => { calls.push([name, args]); return 0; };
    },
  };
  const file = path.resolve(__dirname, '../src/main/native-video.cjs');
  const code = fs.readFileSync(file, 'utf8');
  const mod = { exports: {} };
  const req = id => (id === 'koffi' ? { load: () => fakeLib } : Module.createRequire(file)(id));
  new Function('exports', 'require', 'module', '__filename', '__dirname', code)(
    mod.exports, req, mod, file, path.dirname(file),
  );
  const handle = Buffer.alloc(8);
  handle.writeBigUInt64LE(hwnd, 0);
  const win = { getNativeWindowHandle: () => handle };
  return { launch: mod.exports.loadVideo('UniVideo.dll', win, 1, { platform }), calls };
}

function makeDirectMaterial(localAddress = '192.168.0.106', remoteAddress = '192.168.0.110') {
  return {
    localAddress,
    remoteAddress,
    certDer: Buffer.alloc(64, 0x30),
    rawKey: Buffer.alloc(97, 0x42),
    peerPin: Buffer.alloc(32, 0xaa),
    proof: Buffer.alloc(32, 0x55),
  };
}

// ---------------------------------------------------------------------------
// 1. Pairing: Mac <-> Windows & Windows <-> Windows native video + Direct TLS
// ---------------------------------------------------------------------------

test('pairing negotiates nativeVideo, independentDisplay and directMediaMaterial across darwin <-> win32 and win32 <-> win32', { timeout: 8000 }, async t => {
  const { node, connect } = await setupPairing(t);
  const mac = await node('mac', 'MacBook', 'darwin', { independentDisplay: true, lockScreen: true, displayHints: true });
  const winA = await node('win-a', 'Win主机', 'win32', { independentDisplay: true, lockScreen: true, displayHints: true });
  const winB = await node('win-b', 'Win主控', 'win32');
  const winVdd = await node('win-vdd', 'Win独立屏', 'win32', { independentDisplay: true, lockScreen: true, displayHints: true });

  for (const [from, to, label, expectDisplay] of [
    [mac, winA, 'mac->win', true],
    [winA, mac, 'win->mac', true],
    [winA, winB, 'win->win (no opt-in)', false],
    [winA, winVdd, 'win->win (both opt-in)', true],
  ]) {
    const { client, server } = await connect(from, to);
    assert.equal(client.nativeVideo, true, `${label} client.nativeVideo`);
    assert.equal(server.nativeVideo, true, `${label} server.nativeVideo`);
    assert.equal(client.near4k, true, `${label} client.near4k`);
    assert.equal(server.near4k, false, `${label} server.near4k`);
    // independentDisplay negotiates whenever both supported peers opt in; lockScreen/displayHints remain macOS-only.
    for (const link of [client, server]) {
      assert.equal(link.independentDisplay, expectDisplay, `${label} independentDisplay`);
      assert.equal(link.lockScreen, false, `${label} lockScreen`);
      assert.equal(link.displayHints, false, `${label} displayHints`);
    }
    const clientMat = client.directMediaMaterial();
    const serverMat = server.directMediaMaterial();
    assert.ok(clientMat, `${label} client directMediaMaterial`);
    assert.ok(serverMat, `${label} server directMediaMaterial`);
    assert.equal(clientMat.rawKey.length, 97);
    assert.equal(serverMat.rawKey.length, 97);
    assert.deepEqual(clientMat.proof, serverMat.proof, `${label} matching exporter proof`);
    assert.deepEqual(clientMat.peerPin, createHash('sha256').update(serverMat.certDer).digest());
    assert.deepEqual(serverMat.peerPin, createHash('sha256').update(clientMat.certDer).digest());
    clientMat.rawKey.fill(0);
    serverMat.rawKey.fill(0);
    client.close();
  }

  // Without nativeVideo on Windows side, negotiation degrades cleanly to false.
  const winNoNative = await node('win-legacy', '旧Win', 'win32', { nativeVideo: false });
  const { client, server } = await connect(mac, winNoNative);
  assert.equal(client.nativeVideo, false);
  assert.equal(server.nativeVideo, false);
  client.close();
});

// ---------------------------------------------------------------------------
// 2. native-video.cjs: win32-x64 path, directTls-only load, HWND, fractional DPI
// ---------------------------------------------------------------------------

test('nativeVideoPath resolves win32-x64 UniVideo.dll (dev & packaged) and preserves darwin-arm64 rules', () => {
  assert.equal(
    nativeVideoPath({ platform: 'win32', arch: 'x64', packaged: false }),
    path.resolve(__dirname, '../work/native/UniVideo.dll'),
  );
  assert.equal(
    nativeVideoPath({ platform: 'win32', arch: 'x64', packaged: true, resourcesPath: '/app/resources' }),
    path.join('/app/resources', 'UniVideo.dll'),
  );
  assert.equal(nativeVideoPath({ platform: 'win32', arch: 'arm64', packaged: false }), null);
  assert.equal(nativeVideoPath({ platform: 'win32', arch: 'ia32', packaged: true, resourcesPath: '/r' }), null);
  assert.equal(nativeVideoPath({ platform: 'linux', arch: 'x64', packaged: false }), null);

  assert.equal(
    nativeVideoPath({ platform: 'darwin', arch: 'arm64', release: '23.0.0', packaged: false }),
    path.resolve(__dirname, '../work/native/UniVideo.dylib'),
  );
  assert.equal(
    nativeVideoPath({ platform: 'darwin', arch: 'arm64', release: '24.2.0', packaged: true, resourcesPath: '/App/Contents/Resources' }),
    path.join('/App/Contents/Resources', '../Frameworks/UniVideo.dylib'),
  );
  assert.equal(nativeVideoPath({ platform: 'darwin', arch: 'arm64', release: '22.6.0', packaged: false }), null);
  assert.equal(nativeVideoPath({ platform: 'darwin', arch: 'x64', release: '24.0.0', packaged: false }), null);
});

test('loadVideo supports directTls-only Windows DLL without POSIX ur_open/ur_tcp/socketpair and passes 64-bit HWND', () => {
  const baseSymbols = ['ur_version', 'ur_start', 'ur_status', 'ur_metrics', 'ur_layout', 'ur_input', 'ur_sync', 'ur_close', 'ur_source_hz', 'ur_use_local_cursor'];

  // Milestone 1 host-only UniVideo.dll (no ur_open, no ur_tcp, no ur_open_direct_viewer)
  const hostOnly = loadNativeVideoMock({
    symbols: new Set([...baseSymbols, 'ur_open_direct_host']),
    boundPort: 55123,
    platform: 'win32',
  });
  assert.equal(hostOnly.launch.directTls, true);
  assert.equal(hostOnly.launch.directTlsHost, true);
  assert.equal(hostOnly.launch.directTlsViewer, false);

  const fmt4k120 = { width: 3840, height: 2160, fps: 120, kbps: 100000, codec: 'H265' };
  const hostMat = makeDirectMaterial();
  const hostEp = hostOnly.launch({
    role: 'host',
    format: fmt4k120,
    displayId: 2528732444,
    sourceHz: 120,
    directTls: hostMat,
    localCursor: true,
    authentication: false,
    onReady() {},
    onSample() {},
    onError() {},
  });
  assert.equal(hostEp.directTls, true);
  assert.equal(hostEp.directPort, 55123);
  assert.equal(hostMat.rawKey.every(b => b === 0), true);
  assert.equal(hostMat.proof.every(b => b === 0), true);
  assert.equal(hostOnly.calls.some(([n]) => n === 'ur_open_direct_host'), true);
  assert.equal(hostOnly.calls.some(([n]) => n === 'ur_use_local_cursor'), true);
  assert.equal(hostOnly.calls.some(([n]) => n === 'ur_source_hz'), true);
  hostEp.stop();

  // Host-only DLL rejects viewer directTls launch and still wipes secrets.
  const rejectedMat = makeDirectMaterial();
  assert.throws(() => hostOnly.launch({
    role: 'viewer',
    format: fmt4k120,
    directTls: rejectedMat,
    directPort: 55123,
    authentication: false,
    onReady() {},
    onSample() {},
    onError() {},
  }), /原生直连/);
  assert.equal(rejectedMat.rawKey.every(b => b === 0), true);
  assert.equal(rejectedMat.proof.every(b => b === 0), true);

  // Non-direct socket path on Windows fails cleanly instead of calling new net.Socket({fd}).
  assert.throws(() => hostOnly.launch({
    role: 'host',
    format: fmt4k120,
    displayId: 1,
    socket: {},
    authentication: false,
    onReady() {},
    onSample() {},
    onError() {},
  }), /directTls|进程内直连/);

  // Full Windows host + viewer DLL passes 64-bit HWND from getNativeWindowHandle().
  const expectedHwnd = 0x00007ff000abcdef0n;
  const fullWin = loadNativeVideoMock({
    symbols: new Set([...baseSymbols, 'ur_open_direct_host', 'ur_open_direct_viewer']),
    platform: 'win32',
    hwnd: expectedHwnd,
  });
  assert.equal(fullWin.launch.directTlsViewer, true);
  const viewerMat = makeDirectMaterial();
  const viewerEp = fullWin.launch({
    role: 'viewer',
    format: fmt4k120,
    directTls: viewerMat,
    directPort: 55123,
    authentication: false,
    onReady() {},
    onSample() {},
    onError() {},
  });
  const openViewerCall = fullWin.calls.find(([n]) => n === 'ur_open_direct_viewer');
  assert.ok(openViewerCall);
  assert.equal(openViewerCall[1][0], expectedHwnd);
  assert.equal(viewerMat.rawKey.every(b => b === 0), true);
  viewerEp.stop();
});

test('resolveFormat handles Windows fractional DPI scaling and 3840x2160 @ 120Hz cleanly', () => {
  const cases = [
    // 4K 120Hz at 200% DPI (LG OLED TV on RTX 3080 Ti)
    [{ width: 3840, height: 2160, fps: 120 }, { bounds: { width: 1920, height: 1080 }, scaleFactor: 2, displayFrequency: 120 }, { width: 3840, height: 2160, fps: 120, kbps: 100000, codec: 'H265' }],
    // 4K 120Hz at 150% DPI
    [{ width: 3840, height: 2160, fps: 120 }, { bounds: { width: 2560, height: 1440 }, scaleFactor: 1.5, displayFrequency: 120 }, { width: 3840, height: 2160, fps: 120, kbps: 100000, codec: 'H265' }],
    // 4K 120Hz at 175% DPI
    [{ width: 3840, height: 2160, fps: 120 }, { bounds: { width: 2194, height: 1234 }, scaleFactor: 1.75, displayFrequency: 120 }, { width: 3840, height: 2160, fps: 120, kbps: 100000, codec: 'H265' }],
    // 1440p 144Hz at 125% DPI capped to 2560x1600 @ 120 FPS
    [{ width: 2560, height: 1600, fps: 120 }, { bounds: { width: 2048, height: 1152 }, scaleFactor: 1.25, displayFrequency: 144 }, { width: 2560, height: 1440, fps: 120, kbps: 60000, codec: 'H265' }],
    // 1080p 60Hz at 125% DPI caps requested 120 FPS down to 60 FPS
    [{ width: 3840, height: 2160, fps: 120 }, { bounds: { width: 1536, height: 864 }, scaleFactor: 1.25, displayFrequency: 60 }, { width: 1920, height: 1080, fps: 60, kbps: 40000, codec: 'H265' }],
  ];
  for (const [settings, display, expected] of cases) {
    assert.deepEqual(resolveFormat(settings, display), expected);
  }
});

test('Controller keeps hosting with a host-only Windows DLL but refuses outgoing sessions', async () => {
  const hostNative = Object.assign(
    opts => ({ stop() {}, directTls: !!opts.directTls, directPort: 56789 }),
    { directTls: true, directTlsHost: true, directTlsViewer: false, localCursor: true },
  );
  const peer = { id: 'b'.repeat(64), name: 'MacBook', platform: 'darwin' };
  const hostLink = Object.assign(new EventEmitter(), {
    peer, peerId: peer.id, ready: true, nativeVideo: true, lockScreen: false,
    independentDisplay: false, trustedReconnect: true, loginRequired: false, firstLogin: false,
    sent: [], openVideoCalls: 0,
    send(msg) { this.sent.push(msg); return true; },
    close(reason) { this.ready = false; this.closed = reason; this.emit('close', reason); },
    openVideo() { this.openVideoCalls++; return true; },
    directMediaMaterial: () => makeDirectMaterial('192.168.0.106', '192.168.0.110'),
  });
  const hostCtrl = new Controller({
    pairing: { trusted: () => [peer] },
    isLocal: () => true,
    native: hostNative,
    state: { enabled: true, platform: 'win32' },
    emit() {},
    update() {},
    async prepare() {
      return {
        input: { handle: () => true, releaseAll: () => true },
        display: { id: 2528732444, bounds: { width: 1920, height: 1080 }, scaleFactor: 2, displayFrequency: 120 },
        virtual: false,
      };
    },
    onEnd() {},
    onPair() {},
  });
  hostCtrl.incoming(hostLink, '192.168.0.110');
  hostLink.emit('ready');
  hostLink.emit('message', {
    type: 'start', video: 'metal', directTls: true, stats: true,
    settings: { width: 3840, height: 2160, fps: 120, cursorMode: 'local' },
  });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  const ready = hostLink.sent.find(m => m.type === 'videoReady');
  assert.equal(ready?.directPort, 56789);
  assert.equal(ready?.cursorMode, 'local');
  assert.equal(hostLink.openVideoCalls, 0);
  hostCtrl.stop();

  // Attaching a link directly must not bypass the outbound capability check.
  const viewerLink = Object.assign(new EventEmitter(), {
    peer, peerId: peer.id, ready: true, nativeVideo: true, lockScreen: false,
    independentDisplay: false, trustedReconnect: true, loginRequired: false, firstLogin: false,
    sent: [],
    send(msg) { this.sent.push(msg); return true; },
    close(reason) { this.ready = false; this.closed = reason; this.emit('close', reason); },
    openVideo() { return true; },
    directMediaMaterial: () => makeDirectMaterial(),
  });
  const viewerCtrl = new Controller({
    pairing: { trusted: () => [peer] },
    isLocal: () => true,
    native: hostNative,
    state: { enabled: false, platform: 'win32' },
    emit() {},
    update() {},
    async prepare() { throw Error('unexpected'); },
    onEnd() {},
    onPair() {},
  });
  viewerCtrl.attach(viewerLink, 'viewer', '192.168.0.110', { width: 1920, height: 1080, fps: 60 }, PORT);
  viewerLink.emit('ready');
  assert.equal(viewerCtrl.active, null);
  assert.ok(viewerLink.closed);
  assert.deepEqual(viewerLink.sent, []);
  viewerCtrl.stop();
});

// ---------------------------------------------------------------------------
// 3. metrics.cjs, history.mjs, performance.mjs, ui.mjs: d3d11 native transport
// ---------------------------------------------------------------------------

test('metrics.cjs accepts transport d3d11 with all native telemetry fields and CSV serialization', () => {
  assert.equal(NATIVE_TRANSPORTS.has('metal'), true);
  assert.equal(NATIVE_TRANSPORTS.has('d3d11'), true);
  assert.equal(NATIVE_TRANSPORTS.has('webrtc'), false);

  const sample = {
    elapsedMs: 2000,
    intervalMs: 1000,
    transport: 'd3d11',
    codec: 'H265',
    width: 3840,
    height: 2160,
    drawableWidth: 3840,
    drawableHeight: 2160,
    presentFps: 119.8,
    ageSamples: 1100,
    presentIntervalSamples: 1099,
    clockBoundMs: 1.2,
    hostSampleId: 2,
    hostIntervalMs: 1000,
    hostSampleAgeMs: 12,
    hostLateMs: 35,
    hostCpuPct: 48.5,
    viewerCpuPct: 22.75,
    visibleAgeP50Ms: 14.2,
    visibleAgeP95Ms: 28.4,
    visibleAgeP99Ms: 39.1,
    visibleAgeOver50Pct: 0.5,
    visibleAgeOver100Pct: 0.0,
    visibleAgeDurationMs: 9910,
    displaySync: true,
    freezeMaxMs: 18.5,
    intervalP99Ms: 12.25,
    inputFrameP99Ms: 25.0,
  };
  const clean = sanitizeMetrics(sample);
  assert.ok(clean);
  for (const [k, v] of Object.entries(sample)) assert.equal(clean[k], v, k);

  const csv = serializeCsv([clean]);
  assert.match(csv, /,d3d11,/);
  assert.equal(sanitizeHostStats({ hostCpuPct: 48.5 }).hostCpuPct, 48.5);

  // Unknown transports are still rejected, and webrtc cannot carry native-only fields.
  assert.equal(sanitizeMetrics({ transport: 'vulkan', elapsedMs: 0 }), null);
  assert.equal(sanitizeMetrics({ transport: 'webrtc', displaySync: true }), null);
  assert.equal(sanitizeMetrics({ transport: 'webrtc', hostCpuPct: 10 }), null);
  assert.equal(sanitizeMetrics({ transport: 'webrtc', freezeMaxMs: 10 }), null);
});

test('history.mjs, performance.mjs, and ui.mjs support d3d11 alongside metal and render D3D11 labels', async t => {
  const { createHistory } = await import('../src/renderer/history.mjs');
  let clock = 0;
  const history = createHistory(() => clock);
  const local = { transport: 'd3d11', intervalMs: 1000 };
  clock = 950;
  history.host({ hostSampleId: 1, hostIntervalMs: 1000, captureFps: 120, hostCpuPct: 35 });
  clock = 980;
  history.ping(3.4);
  clock = 1000;
  const r1 = history.push({ ...local, displaySync: false, presentFps: 119.5 });
  assert.equal(r1.transport, 'd3d11');
  assert.equal(r1.displaySync, false);
  assert.equal(r1.controlRttCount, 1);
  assert.equal(r1.controlRttMaxMs, 3.4);
  clock = 2000;
  history.push({ ...local, displaySync: true, presentFps: 119.8 });
  clock = 2060;
  history.host({ hostSampleId: 2, hostIntervalMs: 1000, captureFps: 119 });
  clock = 2960;
  history.host({ hostSampleId: 3, hostIntervalMs: 1000, captureFps: 120 });
  clock = 3000;
  history.push({ ...local, displaySync: true, presentFps: 120 });
  const late = history.correction();
  assert.equal(late?.hostSampleId, 2);
  assert.equal(late?.hostLateMs, 60);
  assert.equal(late?.displaySync, true);

  // Performance HUD renders 'D3D11' badge & enables native sections/sync for d3d11.
  class FakeEl {
    children = [];
    dataset = {};
    classList = { toggle() {} };
    setAttribute(k, v) { this[k] = v; }
    append(...items) { this.children.push(...items); }
    replaceChildren(...items) { this.children = items; }
    addEventListener() {}
    get textContent() { return this.text ?? this.children.map(c => c.textContent).join(''); }
    set textContent(v) { this.text = v; }
    find(id) {
      if (this.id === id) return this;
      for (const n of this.children) {
        const m = n.find(id);
        if (m) return m;
      }
    }
  }
  const hud = new FakeEl();
  const savedDoc = global.document;
  t.after(() => {
    if (savedDoc === undefined) delete global.document;
    else global.document = savedDoc;
  });
  global.document = {
    getElementById: id => id === 'perf-hud' ? hud : null,
    createElement: () => new FakeEl(),
    createElementNS: () => new FakeEl(),
  };
  const { createPerformancePanel } = await import('../src/renderer/performance.mjs');
  const panel = createPerformancePanel();
  panel.setTarget({ width: 3840, height: 2160, fps: 120 }, true);
  panel.toggle(true);
  panel.push({
    elapsedMs: 1000, intervalMs: 1000, transport: 'd3d11', codec: 'H265',
    width: 3840, height: 2160, drawableWidth: 3840, drawableHeight: 2160,
    fps: 119.5, presentFps: 119.5, displaySync: true, powerEfficientEncoder: true,
    powerEfficientDecoder: true, ageSamples: 100, presentIntervalSamples: 99,
    clockBoundMs: 1.0, visibleAgeP95Ms: 22.5, visibleAgeOver50Pct: 0,
    visibleAgeOver100Pct: 0, visibleAgeDurationMs: 9000, hostCpuPct: 40, viewerCpuPct: 20,
  });
  assert.match(hud.textContent, /D3D11/);
  assert.equal(hud.find('perf-vsync').hidden, false);
  assert.equal(hud.find('perf-vsync').dataset.displaySync, 'on');
  assert.equal(hud.find('perf-flow').hidden, false);
  assert.equal(hud.children.find(c => c.className === 'perf-visible-age').hidden, false);

  // ui.mjs stats() renders D3D11 for d3d11 and Metal for metal.
  const html = fs.readFileSync(path.resolve(__dirname, '../src/renderer/index.html'), 'utf8');
  class UiNode extends EventTarget {
    children = [];
    parentElement = {};
    attributes = {};
    classList = Object.assign(new Set(), { remove(n) { this.delete(n); }, toggle(n, on) { if (on) this.add(n); else this.delete(n); } });
    append(...items) { this.children.push(...items); }
    replaceChildren(...items) { this.children = items; }
    setAttribute(k, v) { this.attributes[k] = v; }
    querySelector() { return new UiNode(); }
    showModal() { this.open = true; }
    close() { this.open = false; }
  }
  const nodes = Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map(m => [m[1], new UiNode()]));
  const savedWin = global.window;
  const savedOpt = global.Option;
  t.after(() => {
    if (savedWin === undefined) delete global.window; else global.window = savedWin;
    if (savedOpt === undefined) delete global.Option; else global.Option = savedOpt;
  });
  global.document = Object.assign(new EventTarget(), {
    body: new UiNode(), documentElement: new UiNode(),
    getElementById: id => nodes[id], hasFocus: () => true,
    createElement: () => new UiNode(), createElementNS: () => new UiNode(),
  });
  global.window = Object.assign(new EventTarget(), { localStorage: { getItem: () => null, setItem() {} } });
  global.Option = UiNode;
  const { createUI } = await import('../src/renderer/ui.mjs');
  const ui = createUI({});
  ui.stats({ width: 3840, height: 2160, presentFps: 120, mbps: 42.3, rtt: 3.2, frameAgeMs: 14, transport: 'd3d11' });
  assert.equal(nodes['loss-stat'].textContent, 'D3D11');
  assert.match(nodes['fps-stat'].title, /D3D11/);
  ui.stats({ width: 3840, height: 2160, presentFps: 120, mbps: 42.3, rtt: 3.2, frameAgeMs: 14, transport: 'metal' });
  assert.equal(nodes['loss-stat'].textContent, 'Metal');
  assert.match(nodes['fps-stat'].title, /Metal/);
});

// ---------------------------------------------------------------------------
// 4. input-native.cjs & input.cjs: Win32 UIPI (LastError 0 & 5) + scan codes
// ---------------------------------------------------------------------------

test('Windows SendInput treats UIPI (0) and secure desktop (5) as non-fatal drops, clears stale LastError, preserves reset, and still throws 87', async () => {
  let sendResult = 1;
  let lastError = 0;
  let sendError; // undefined => SendInput leaves LastError untouched (UIPI behavior)
  const sent = [];
  const setLastErrors = [];
  const screen = { getPrimaryDisplay: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 2 }) };
  const ffi = {
    load(dll) {
      if (dll === 'user32.dll') {
        return {
          func(name) {
            assert.equal(name, 'SendInput');
            return (_count, buf) => {
              sent.push(buf.readUInt32LE(0) === 1
                ? { type: 'key', scan: buf.readUInt16LE(10), flags: buf.readUInt32LE(12) }
                : { type: 'mouse', x: buf.readInt32LE(8), y: buf.readInt32LE(12), flags: buf.readUInt32LE(20) });
              if (sendResult === 0 && sendError !== undefined) lastError = sendError;
              return sendResult;
            };
          },
        };
      }
      if (dll === 'kernel32.dll') {
        return {
          func(name) {
            if (name === 'GetLastError') return () => lastError;
            if (name === 'SetLastError') return code => { setLastErrors.push(code); lastError = code; };
            throw Error('unexpected kernel32 func: ' + name);
          },
        };
      }
      throw Error('unexpected dll: ' + dll);
    },
    sizeof: () => 8,
  };

  const input = createInput(screen, { platform: 'win32', ffi });

  // Test both UIPI (GetLastError() === 0 after SetLastError(0) clears stale 87)
  // and secure desktop / UAC (GetLastError() === 5).
  for (const mode of [
    { label: 'UIPI LastError=0 with stale 87', stale: 87, errAfterSend: undefined },
    { label: 'secure desktop LastError=5', stale: 0, errAfterSend: 5 },
  ]) {
    sendResult = 1;
    sendError = undefined;
    lastError = 0;
    assert.equal(input.handle({ type: 'key', code: 'KeyA', down: true }), true, mode.label);
    assert.equal(input.handle({ type: 'button', x: 0.4, y: 0.4, button: 1, down: true }), true, mode.label);

    sendResult = 0;
    lastError = mode.stale;
    sendError = mode.errAfterSend;
    setLastErrors.length = 0;
    assert.equal(input.handle({ type: 'move', x: 0.5, y: 0.5 }), false, mode.label);
    assert.equal(input.handle({ type: 'button', x: 0.5, y: 0.5, button: 0, down: true }), false, mode.label);
    assert.equal(input.handle({ type: 'wheel', x: 0.5, y: 0.5, dx: 0, dy: 100 }), false, mode.label);
    assert.equal(input.handle({ type: 'key', code: 'KeyB', down: true }), false, mode.label);
    assert.ok(setLastErrors.length >= 5 && setLastErrors.every(c => c === 0), mode.label);

    // Restore SendInput and reset: ONLY previously-held button 1 & KeyA should be released,
    // proving dropped button 0 and KeyB were never recorded in buttons/held.
    sendResult = 1;
    sendError = undefined;
    sent.length = 0;
    assert.equal(input.handle({ type: 'reset' }), true, mode.label);
    assert.deepEqual(sent, [
      { type: 'mouse', x: 32768, y: 32768, flags: 0x8041 }, // button 1 up
      { type: 'key', scan: 30, flags: 10 },                 // KeyA up
    ], mode.label);

    // A live reset stays non-fatal, but must preserve failed releases until
    // SendInput is available again. Do not replay stale mouse coordinates.
    assert.equal(input.handle({ type: 'key', code: 'KeyA', down: true }), true, mode.label);
    assert.equal(input.handle({ type: 'button', x: 0.5, y: 0.5, button: 0, down: true }), true, mode.label);
    sendResult = 0;
    lastError = mode.stale;
    sendError = mode.errAfterSend;
    assert.equal(input.handle({ type: 'reset' }), true, mode.label);
    sendResult = 1;
    sendError = undefined;
    sent.length = 0;
    assert.equal(input.releaseAll(), true, mode.label);
    assert.deepEqual(sent, [
      { type: 'mouse', x: 0, y: 0, flags: 4 },
      { type: 'key', scan: 30, flags: 10 },
    ], mode.label);
    sent.length = 0;
    assert.equal(input.releaseAll(), true, mode.label);
    assert.deepEqual(sent, [], mode.label);
  }

  // Real non-UIPI SendInput failure (e.g. ERROR_INVALID_PARAMETER = 87) still throws and fails reset!
  sendResult = 1;
  sendError = undefined;
  assert.equal(input.handle({ type: 'key', code: 'KeyA', down: true }), true);
  sendResult = 0;
  sendError = 87;
  assert.throws(() => input.handle({ type: 'move', x: 0.2, y: 0.2 }), /Windows 未接受输入/);
  assert.equal(input.handle({ type: 'reset' }), false);
  sendResult = 1;
  sendError = undefined;
  assert.equal(input.releaseAll(), true);

  // Verify Controller session stays alive on Windows UIPI drops + reset, skips ur_input mark,
  // and still fails the session on real ERROR_INVALID_PARAMETER (87).
  const marks = [];
  let hostReady;
  const hostNative = Object.assign(
    opts => {
      hostReady = opts.onReady;
      return { stop() {}, directTls: true, directPort: 56790, input(m) { marks.push(m); return m; } };
    },
    { directTls: true, directTlsHost: true, directTlsViewer: false, localCursor: true },
  );
  const peer = { id: 'c'.repeat(64), name: 'MacBook', platform: 'darwin' };
  const hostLink = Object.assign(new EventEmitter(), {
    peer, peerId: peer.id, ready: true, nativeVideo: true, lockScreen: false,
    independentDisplay: false, trustedReconnect: true, loginRequired: false, firstLogin: false,
    sent: [],
    send(msg) { this.sent.push(msg); return true; },
    close(reason) { this.ready = false; this.closed = reason; this.emit('close', reason); },
    openVideo() { return true; },
    directMediaMaterial: () => makeDirectMaterial('192.168.0.106', '192.168.0.110'),
  });
  const hostState = { enabled: true };
  const hostCtrl = new Controller({
    pairing: { trusted: () => [peer] },
    isLocal: () => true,
    native: hostNative,
    state: hostState,
    emit() {},
    update() {},
    async prepare() {
      return {
        input,
        display: { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 2, displayFrequency: 120 },
        virtual: false,
      };
    },
    onEnd() {},
    onPair() {},
  });
  hostCtrl.incoming(hostLink, '192.168.0.110');
  hostLink.emit('ready');
  hostLink.emit('message', {
    type: 'start', video: 'metal', directTls: true, stats: true,
    settings: { width: 1920, height: 1080, fps: 60 },
  });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  hostReady();
  hostLink.emit('message', { type: 'watching' });
  assert.equal(hostState.session?.phase, 'streaming');

  // Accepted input marks ur_input; UIPI-dropped input + reset keep session alive and skip ur_input.
  sendResult = 1;
  hostLink.emit('message', { type: 'input', event: { type: 'key', code: 'KeyA', down: true }, mark: 1 });
  assert.deepEqual(marks, [1]);
  sendResult = 0;
  sendError = undefined;
  lastError = 87;
  hostLink.emit('message', { type: 'input', event: { type: 'key', code: 'KeyB', down: true }, mark: 2 });
  hostLink.emit('message', { type: 'input', event: { type: 'button', x: 0.5, y: 0.5, button: 0, down: true }, mark: 3 });
  hostLink.emit('message', { type: 'input', event: { type: 'reset' } });
  assert.deepEqual(marks, [1]);
  assert.equal(hostState.session?.phase, 'streaming');
  assert.equal(hostLink.closed, undefined);

  // Real Win32 error (87) still terminates the session cleanly.
  sendError = 87;
  hostLink.emit('message', { type: 'input', event: { type: 'move', x: 0.2, y: 0.2 }, mark: 4 });
  assert.match(hostLink.closed || '', /Windows 未接受输入/);
  hostCtrl.stop();

  // New common keys produce exact Windows Set 1 scan codes (extended flag where required).
  sendResult = 1;
  sendError = undefined;
  lastError = 0;
  sent.length = 0;
  const nextInput = createInput(screen, { platform: 'win32', ffi });
  for (const code of ['CapsLock', 'PrintScreen', 'Pause', 'ContextMenu']) {
    assert.equal(nextInput.handle({ type: 'key', code, down: true }), true, code);
    assert.equal(nextInput.handle({ type: 'key', code, down: false }), true, code);
  }
  assert.deepEqual(sent, [
    { type: 'key', scan: 58, flags: 8 }, { type: 'key', scan: 58, flags: 10 },       // CapsLock (0x3A)
    { type: 'key', scan: 0x37, flags: 9 }, { type: 'key', scan: 0x37, flags: 11 },   // PrintScreen (0xE037)
    { type: 'key', scan: 69, flags: 8 }, { type: 'key', scan: 69, flags: 10 },       // Pause (0x45)
    { type: 'key', scan: 0x5d, flags: 9 }, { type: 'key', scan: 0x5d, flags: 11 },   // ContextMenu (0xE05D)
  ]);
});

// ---------------------------------------------------------------------------
// 5. discovery.cjs: Windows virtual NIC resilience & LAN interface priority
// ---------------------------------------------------------------------------

test('discovery filters out Meta/Clash 198.18.0.0/15 TUN and prioritizes real LAN NICs ahead of WSL/Hyper-V bridges', async () => {
  const mockIfaces = {
    'Meta': [{ address: '198.18.0.1', netmask: '255.255.255.252', family: 'IPv4', internal: false }],
    'vEthernet (WSL (Hyper-V firewall))': [{ address: '172.31.112.1', netmask: '255.255.240.0', family: 'IPv4', internal: false }],
    'vEthernet (Default Switch)': [{ address: '172.20.112.1', netmask: '255.255.240.0', family: 'IPv4', internal: false }],
    'Loopback Pseudo-Interface 1': [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
    'APIPA': [{ address: '169.254.12.34', netmask: '255.255.0.0', family: 'IPv4', internal: false }],
    '以太网': [{ address: '192.168.0.106', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
  };
  const list = interfaces(mockIfaces);
  assert.deepEqual(list.map(i => i.address), [
    '192.168.0.106',
    '172.31.112.1',
    '172.20.112.1',
    '169.254.12.34',
  ]);
  assert.equal(allowed('198.18.0.2', list), false);
  assert.equal(allowed('192.168.0.110', list), true);

  // sendBroadcastAcross survives Windows virtual NIC broadcast errors without dropping real LAN.
  const targets = list.map(i => broadcastAddress(i.address, i.netmask)).filter(Boolean);
  assert.deepEqual(targets, [
    '192.168.0.255',
    '172.31.127.255',
    '172.20.127.255',
    '169.254.255.255',
  ]);
  const sent = [];
  const fakeSocket = {
    send(_pkt, port, target, cb) {
      assert.equal(port, PORT);
      if (target.startsWith('172.')) throw Error('WSAEACCES');
      setImmediate(() => { sent.push(target); cb(null); });
    },
  };
  await new Promise(resolve => {
    sendBroadcastAcross(fakeSocket, Buffer.from('x'), targets, PORT, () => true, resolve);
  });
  assert.deepEqual(sent, ['192.168.0.255', '169.254.255.255']);
});

// ---------------------------------------------------------------------------
// 6. host-window.cjs: packaged win32 close-while-hosting protection
// ---------------------------------------------------------------------------

test('host-window protects packaged win32 hosts with Windows taskbar wording and stops live sharing on close', () => {
  const calls = [];
  const dialogs = [];
  const state = { enabled: true, session: null };
  const app = Object.assign(new EventEmitter(), { isPackaged: true });
  const powerMonitor = new EventEmitter();
  const wc = Object.assign(new EventEmitter(), { isCrashed: () => false, isDestroyed: () => false });
  const win = Object.assign(new EventEmitter(), {
    webContents: wc,
    isDestroyed: () => false,
    isMinimized: () => false,
    isVisible: () => true,
    isFocused: () => true,
    minimize() { calls.push('minimize'); },
    restore() { calls.push('restore'); },
    show() { calls.push('show'); },
    focus() { calls.push('focus'); },
  });
  let nextChoice = 0;
  const dialog = {
    showMessageBoxSync(_owner, options) {
      dialogs.push(options);
      return nextChoice;
    },
  };
  const stopped = [];
  const dispose = installHostWindow({
    app, win, dialog, powerMonitor, platform: 'win32', state,
    available: () => true,
    stopHosting(s) { stopped.push(s); state.session = null; },
  });

  const emitClose = () => {
    const ev = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    win.emit('close', ev);
    return ev.defaultPrevented;
  };

  // Idle packaged win32 prompts with 任务栏 (not 程序坞/锁屏).
  nextChoice = 1;
  assert.equal(emitClose(), true);
  assert.equal(dialogs.length, 1);
  assert.match(dialogs[0].detail, /任务栏/);
  assert.doesNotMatch(dialogs[0].detail, /程序坞|锁屏/);
  assert.deepEqual(calls, ['minimize']);

  nextChoice = 2;
  assert.equal(emitClose(), false);

  // Active streaming host stops session on close without quitting the app.
  const active = { id: 'win-s1', role: 'host', phase: 'streaming' };
  state.session = active;
  assert.equal(emitClose(), true);
  assert.deepEqual(stopped, [active]);
  assert.equal(state.session, null);
  dispose();
});

// ---------------------------------------------------------------------------
// 7. wifi-diagnostics.mjs, pointer.mjs, style.css: Windows UI polish
// ---------------------------------------------------------------------------

test('wifi-diagnostics suppresses macOS AWDL and Location Services remediation tips on win32', async t => {
  const { evaluateWifiDiagnostics } = await import('../src/renderer/wifi-diagnostics.mjs');
  const fullScanSamples = [
    { elapsedMs: 4000, rttP50Ms: 4, videoRttMaxMs: 280, mediaAckP95Ms: 260 },
  ];
  const awdlSpikeSamples = [
    { elapsedMs: 3000, rttP50Ms: 4, mediaAckP95Ms: 65, transitP95Ms: 55, freezeMaxMs: 85 },
    { elapsedMs: 4000, rttP50Ms: 4, mediaAckP95Ms: 68, transitP95Ms: 52, freezeMaxMs: 80 },
    { elapsedMs: 5000, rttP50Ms: 4, mediaAckP95Ms: 62, transitP95Ms: 50, freezeMaxMs: 82 },
  ];

  // Sanity check: darwin still diagnoses both.
  assert.equal(evaluateWifiDiagnostics(fullScanSamples, null, { platform: 'darwin' }).kind, 'full_scan');
  assert.equal(evaluateWifiDiagnostics(awdlSpikeSamples, null, { platform: 'darwin' }).kind, 'awdl_active');

  // On win32, macOS-specific tips are completely suppressed.
  for (const samples of [fullScanSamples, awdlSpikeSamples]) {
    const res = evaluateWifiDiagnostics(samples, null, { platform: 'win32' });
    assert.equal(res.kind, 'none');
    assert.equal(res.warnBadge, false);
    assert.equal(res.title, '');
    assert.equal(res.detail, '');
  }

  // Also verify performance panel suppresses warning badge when setPlatform('win32') is set.
  class FakeEl {
    children = [];
    dataset = {};
    classList = { toggle() {} };
    setAttribute(k, v) { this[k] = v; }
    append(...items) { this.children.push(...items); }
    replaceChildren(...items) { this.children = items; }
    addEventListener() {}
    find(id) {
      if (this.id === id) return this;
      for (const n of this.children) { const m = n.find(id); if (m) return m; }
    }
  }
  const hud = new FakeEl();
  const toggleBtn = new FakeEl();
  toggleBtn.id = 'perf-toggle';
  const savedDoc = global.document;
  t.after(() => { if (savedDoc === undefined) delete global.document; else global.document = savedDoc; });
  global.document = {
    getElementById: id => id === 'perf-hud' ? hud : id === 'perf-toggle' ? toggleBtn : null,
    createElement: () => new FakeEl(),
    createElementNS: () => new FakeEl(),
  };
  const { createPerformancePanel } = await import('../src/renderer/performance.mjs');
  const panel = createPerformancePanel();
  panel.setPlatform('win32');
  panel.setTarget({ width: 3840, height: 2160, fps: 120 }, true);
  for (const row of awdlSpikeSamples) panel.push({ ...row, transport: 'd3d11' });
  assert.equal(toggleBtn.dataset.wifiWarn, '');
  assert.equal(hud.find('perf-wifi-hint').hidden, true);
});

test('pointer.mjs forwards Win+Q and Win+W on win32 while preserving Cmd+Q/W local block on darwin', async t => {
  const { attachInput } = await import('../src/renderer/pointer.mjs');
  const savedWin = global.window;
  global.window = new EventTarget();
  t.after(() => { if (savedWin === undefined) delete global.window; else global.window = savedWin; });

  function run(platform) {
    const events = [];
    const video = Object.assign(new EventTarget(), {
      videoWidth: 1920, videoHeight: 1080, clientHeight: 800,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 450 }),
      focus() {}, setPointerCapture() {}, hasPointerCapture: () => false, releasePointerCapture() {},
    });
    const reset = attachInput(video, ev => events.push(ev), { getPlatform: () => platform });
    const fire = (type, code, metaKey = true) => {
      const ev = Object.assign(new Event(type, { cancelable: true }), { code, metaKey, repeat: false });
      video.dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    const prevented = {
      q: fire('keydown', 'KeyQ', true),
      w: fire('keydown', 'KeyW', true),
      tab: fire('keydown', 'Tab', true),
    };
    reset.stop();
    return { prevented, events };
  }

  const winRes = run('win32');
  assert.equal(winRes.prevented.q, true);
  assert.equal(winRes.prevented.w, true);
  assert.equal(winRes.prevented.tab, false);
  assert.deepEqual(winRes.events.filter(e => e.type === 'key'), [
    { type: 'key', code: 'KeyQ', down: true },
    { type: 'key', code: 'KeyW', down: true },
  ]);

  const macRes = run('darwin');
  assert.equal(macRes.prevented.q, false);
  assert.equal(macRes.prevented.w, false);
  assert.equal(macRes.prevented.tab, false);
  assert.deepEqual(macRes.events.filter(e => e.type === 'key'), []);
});

test('style.css adds Windows font fallback on #host::placeholder and scopes drag regions strictly to darwin', () => {
  const css = fs.readFileSync(path.resolve(__dirname, '../src/renderer/style.css'), 'utf8');
  assert.match(css, /#host::placeholder\s*\{[^}]*"Segoe UI"[^}]*"Microsoft YaHei"/);
  assert.match(css, /body\.platform-darwin\s+\.topbar\s*\{[^}]*-webkit-app-region:\s*drag/);
  assert.match(css, /body\.platform-darwin\s+\.bar\s*\{[^}]*-webkit-app-region:\s*drag/);
  // Unscoped .topbar and .bar blocks must NOT contain -webkit-app-region: drag.
  const topbarBlock = css.match(/(?:^|\n)\.topbar\s*\{([^}]*)\}/);
  const barBlock = css.match(/(?:^|\n)\.bar\s*\{([^}]*)\}/);
  assert.ok(topbarBlock && barBlock);
  assert.doesNotMatch(topbarBlock[1], /-webkit-app-region:\s*drag/);
  assert.doesNotMatch(barBlock[1], /-webkit-app-region:\s*drag/);
});

// ---------------------------------------------------------------------------
// 8. Reliability regressions: pairing ping latch, fast status poll, powerSaveBlocker
// ---------------------------------------------------------------------------

test('pairing ping() does not latch pendingPing when write() returns false', { timeout: 5000 }, async t => {
  const tls = require('node:tls');
  const { setTimeout: wait } = require('node:timers/promises');
  const { node } = await setupPairing(t);
  const viewer = await node('ping-viewer', 'MacBook', 'darwin', { heartbeatMs: 30 });
  const peerCert = {
    subject: 'peer', issuer: 'peer', verify: () => true, raw: Buffer.from('peer-cert-ping-latch'),
    validFrom: '2000-01-01', validTo: '2100-01-01',
  };
  let socket;
  const written = [];
  let autoPong = false;
  t.mock.method(tls, 'connect', () => {
    socket = Object.assign(new EventEmitter(), {
      alpnProtocol: 'uni-remote/1',
      isSessionReused: () => false,
      getPeerX509Certificate: () => peerCert,
      exportKeyingMaterial: len => Buffer.alloc(len, 1),
      writable: true,
      writableLength: 0,
      destroyed: false,
      setNoDelay() {},
      end() {},
      destroy() { this.destroyed = true; },
      write(chunk) {
        written.push(chunk);
        if (autoPong && chunk.includes('"ping"')) {
          setImmediate(() => {
            if (!socket.destroyed) socket.emit('data', Buffer.from('{"type":"pong"}\n'));
          });
        }
        return true;
      },
    });
    return socket;
  });

  const link = viewer.dial({ host: LOOPBACK, port: PORT });
  t.after(() => link.close());
  let closeReason = null;
  link.on('close', reason => { closeReason = reason; });
  socket.emit('connect');
  socket.emit('secureConnect');
  socket.emit('data', Buffer.from('{"type":"hello","name":"WinHost","platform":"win32","known":false,"video":"uni-remote/video-2"}\n'));
  assert.equal(link.approve(false), true);
  const ready = once(link, 'ready');
  socket.emit('data', Buffer.from('{"type":"approve","remember":false}\n{"type":"confirmed"}\n'));
  await ready;

  // Simulate !socket.writable across >4 heartbeat intervals (>3x timeout):
  // write({ type: 'ping' }) returns false, so pendingPing must NOT latch or time out.
  socket.writable = false;
  written.length = 0;
  await wait(140);
  assert.equal(written.length, 0);
  assert.equal(closeReason, null);
  assert.equal(link.ready, true);

  // Once writable again, pings resume and pongs emit latency normally.
  autoPong = true;
  socket.writable = true;
  const [rtt] = await once(link, 'latency');
  assert.ok(rtt >= 0);
  assert.equal(closeReason, null);
  assert.equal(link.ready, true);

  // If pongs stop arriving after a successful ping write, heartbeat timeout still fires.
  autoPong = false;
  const [reason] = await once(link, 'close');
  assert.match(reason, /心跳/);
});

test('native-video detects post-ready native error within <500ms without leaking timers on stop', { timeout: 5000 }, async () => {
  const baseSymbols = [
    'ur_version', 'ur_start', 'ur_status', 'ur_metrics', 'ur_layout',
    'ur_input', 'ur_sync', 'ur_close', 'ur_open_direct_host',
  ];
  let nativeStatus = 1;
  const fx = loadNativeVideoMock({
    symbols: new Set(baseSymbols),
    boundPort: 55234,
    platform: 'win32',
    status: () => nativeStatus,
  });

  let readyResolve;
  const ready = new Promise(resolve => { readyResolve = resolve; });
  let errorResolve;
  const errored = new Promise(resolve => { errorResolve = resolve; });

  const ep = fx.launch({
    role: 'host',
    format: { width: 1920, height: 1080, fps: 60, kbps: 40000, codec: 'H265' },
    displayId: 1,
    directTls: makeDirectMaterial(),
    authentication: false,
    onReady() { readyResolve(); },
    onSample() {},
    onError(err) { errorResolve({ err, at: performance.now() }); },
  });

  await ready;
  const failAt = performance.now();
  nativeStatus = -7; // DirectTls stalled
  const { err, at } = await errored;
  const elapsed = at - failAt;
  assert.match(err.message, /视频传输超时/);
  assert.ok(elapsed < 500, `expected post-ready error detection < 500ms, got ${elapsed.toFixed(1)}ms`);
  assert.equal(fx.calls.filter(([n]) => n === 'ur_close').length, 1);
  ep.stop(); // Idempotent after error teardown.
  assert.equal(fx.calls.filter(([n]) => n === 'ur_close').length, 1);

  // Stopping synchronously inside onReady() must never leak the post-ready 200ms poll timer.
  const vm = require('node:vm');
  const timers = new Map();
  const source = fs.readFileSync(path.resolve(__dirname, '../src/main/native-video.cjs'), 'utf8');
  const lib = {
    func(sig) {
      const name = sig.match(/\b(ur_\w+)\(/)[1];
      if (!baseSymbols.includes(name)) throw Error('missing: ' + name);
      if (name === 'ur_version') return () => 1;
      if (name === 'ur_open_direct_host') {
        return (...args) => { args.at(-1).writeUInt16LE(55235, 0); return { ptr: 1 }; };
      }
      if (name === 'ur_status') return () => 1;
      return () => 0;
    },
  };
  const mod = { exports: {} };
  vm.runInNewContext(source, {
    module: mod,
    Buffer,
    require(id) {
      if (id === 'koffi') return { load: () => lib };
      if (id === 'node:net' || id === 'node:fs' || id === 'node:os' || id === 'node:path') return {};
      if (id === './relay-pressure.cjs') return { observeRelay: () => ({ sample() {}, stop() {} }) };
      throw Error('unexpected: ' + id);
    },
    setInterval(fn, ms) { timers.set(fn, ms); return fn; },
    clearInterval(fn) { timers.delete(fn); },
    setTimeout(fn) { return fn; },
    clearTimeout() {},
  });
  const launchVm = mod.exports.loadVideo('UniVideo.dll', { getNativeWindowHandle: () => Buffer.alloc(8, 1) }, 1, { platform: 'win32' });
  let handle;
  handle = launchVm({
    role: 'host',
    format: { width: 1920, height: 1080, fps: 60, kbps: 40000, codec: 'H265' },
    displayId: 1,
    directTls: makeDirectMaterial(),
    authentication: false,
    onReady() { handle.stop(); },
    onSample() {},
    onError() {},
  });
  for (const [fn, ms] of [...timers]) if (ms === 20) fn();
  assert.equal(timers.size, 0, 'stopping inside onReady must leave zero active timers');
});

test('app.cjs keeps primary hosts awake but only prevents app suspension for Mac extensions and viewers', () => {
  const appSource = fs.readFileSync(path.resolve(__dirname, '../src/main/app.cjs'), 'utf8');
  assert.match(appSource, /startBlocker\(extension\?'prevent-app-suspension':'prevent-display-sleep'\)/);
  assert.match(appSource, /const extension=!authentication && route==='extension'/);
  assert.match(appSource, /activeDisplay=display;\s*startBlocker\('prevent-display-sleep'\)/);
  assert.match(appSource, /type\s*===\s*'begin'\s*&&\s*body\?\.role\s*===\s*'viewer'\s*&&\s*!body\.authentication[\s\S]*?startBlocker\(\s*'prevent-app-suspension'\s*\)/);
  assert.match(appSource, /app\.once\(\s*'before-quit'\s*,\s*onBeforeQuit\s*\)/);
  // Windows buildWindow strips the native menu bar and wires ownWindow into desktop createInput.
  assert.match(appSource, /if\s*\(\s*!isMac\s*\)\s*\{[\s\S]*?win\.setMenu\?\.\(\s*null\s*\);[\s\S]*?win\.removeMenu\?\.\(\s*\);[\s\S]*?\}/);
  assert.match(appSource, /const\s+ownWindow\s*=\s*!isMac\s*&&\s*!win\.isDestroyed\(\)[\s\S]*?hwnd:\s*win\.getNativeWindowHandle\(\)[\s\S]*?createInput\(\s*screen\s*,\s*\{\s*displayId:\s*display\.id\s*,\s*ownWindow/);
});

// ---------------------------------------------------------------------------
// 9. Win32 non-client modal-loop self-deadlock interceptor (ownWindow)
// ---------------------------------------------------------------------------

test('Windows ownWindow intercepts non-client chrome without SendInput modal loops while leaving HTCLIENT and other HWNDs untouched', () => {
  const OWN_HWND = 0x00000000006b0ee2n;
  const CHILD_HWND = 0x00000000006b0ef9n;
  const OTHER_HWND = 0x0000000000991100n;
  const SCREEN_W = 3840;
  const SCREEN_H = 2160;
  const toNorm = (px, py) => ({ x: px / (SCREEN_W - 1), y: py / (SCREEN_H - 1) });

  let winRect = { left: 960, top: 440, right: 2880, bottom: 1720 }; // 1920x1280 @ 200% DPI (960x640 DIPs)
  let fgHwnd = OWN_HWND;
  let maximized = false;
  let otherOverlay = null; // optional rect belonging to OTHER_HWND
  const sent = [];
  const swpCalls = [];
  const winActions = [];

  function pointToHit(x, y) {
    if (otherOverlay && x >= otherOverlay.left && x < otherOverlay.right && y >= otherOverlay.top && y < otherOverlay.bottom) {
      return { hwnd: OTHER_HWND, root: OTHER_HWND, ht: 8 };
    }
    if (x < winRect.left || x >= winRect.right || y < winRect.top || y >= winRect.bottom) {
      return { hwnd: OTHER_HWND, root: OTHER_HWND, ht: 1 };
    }
    // Non-client zones on own window (200% DPI geometry)
    const inTitleY = y >= winRect.top && y < winRect.top + 64;
    if (inTitleY) {
      if (x >= winRect.right - 92) return { hwnd: OWN_HWND, root: OWN_HWND, ht: 20 }; // HTCLOSE
      if (x >= winRect.right - 184) return { hwnd: OWN_HWND, root: OWN_HWND, ht: 9 }; // HTMAXBUTTON
      if (x >= winRect.right - 276) return { hwnd: OWN_HWND, root: OWN_HWND, ht: 8 }; // HTMINBUTTON
      return { hwnd: OWN_HWND, root: OWN_HWND, ht: 2 }; // HTCAPTION
    }
    if (x >= winRect.right - 12 && y >= winRect.bottom - 12) {
      return { hwnd: OWN_HWND, root: OWN_HWND, ht: 17 }; // HTBOTTOMRIGHT
    }
    if (x < winRect.left + 12) {
      return { hwnd: OWN_HWND, root: OWN_HWND, ht: 10 }; // HTLEFT
    }
    return { hwnd: CHILD_HWND, root: OWN_HWND, ht: 1 }; // HTCLIENT via child Chrome HWND
  }

  const ffi = {
    sizeof: () => 8,
    load(dll) {
      if (dll === 'kernel32.dll') {
        return {
          func(name) {
            if (name === 'GetLastError') return () => 0;
            if (name === 'SetLastError') return () => {};
            throw Error('unexpected kernel32: ' + name);
          },
        };
      }
      assert.equal(dll, 'user32.dll');
      return {
        func(name) {
          switch (name) {
            case 'SendInput':
              return (_n, buf) => {
                sent.push(buf.readUInt32LE(0) === 1
                  ? { type: 'key', scan: buf.readUInt16LE(10), flags: buf.readUInt32LE(12) }
                  : { type: 'mouse', x: buf.readInt32LE(8), y: buf.readInt32LE(12), flags: buf.readUInt32LE(20) });
                return 1;
              };
            case 'WindowFromPoint':
              return packed => {
                const x = Number(BigInt.asIntN(32, packed & 0xffffffffn));
                const y = Number(BigInt.asIntN(32, packed >> 32n));
                return Number(pointToHit(x, y).hwnd);
              };
            case 'GetAncestor':
              return (hwnd, flags) => {
                assert.equal(flags, 2);
                const h = BigInt(hwnd);
                return Number(h === CHILD_HWND ? OWN_HWND : h);
              };
            case 'GetForegroundWindow':
              return () => Number(fgHwnd);
            case 'GetCursorPos':
              return buf => { buf.writeInt32LE(0, 0); buf.writeInt32LE(0, 4); return 1; };
            case 'SendMessageW':
              return (hwnd, msg, _wParam, lParam) => {
                assert.equal(BigInt(hwnd), OWN_HWND);
                assert.equal(msg, 0x0084);
                const x = (lParam << 16) >> 16;
                const y = lParam >> 16;
                return pointToHit(x, y).ht;
              };
            case 'GetWindowRect':
              return (hwnd, buf) => {
                assert.equal(BigInt(hwnd), OWN_HWND);
                buf.writeInt32LE(winRect.left, 0);
                buf.writeInt32LE(winRect.top, 4);
                buf.writeInt32LE(winRect.right, 8);
                buf.writeInt32LE(winRect.bottom, 12);
                return 1;
              };
            case 'SetWindowPos':
              return (hwnd, _after, x, y, cx, cy, flags) => {
                assert.equal(BigInt(hwnd), OWN_HWND);
                swpCalls.push({ x, y, cx, cy, flags });
                const w = (flags & 0x0001) ? (winRect.right - winRect.left) : cx;
                const h = (flags & 0x0001) ? (winRect.bottom - winRect.top) : cy;
                winRect = { left: x, top: y, right: x + w, bottom: y + h };
                return 1;
              };
            case 'GetSystemMetrics':
              return idx => (idx === 0 ? SCREEN_W : idx === 1 ? SCREEN_H : 0);
            case 'GetDpiForWindow':
              return () => 192; // 200% DPI
            default:
              throw Error('unexpected user32: ' + name);
          }
        },
      };
    },
  };

  const hwndBuf = Buffer.alloc(8);
  hwndBuf.writeBigUInt64LE(OWN_HWND, 0);
  const ownWindow = {
    hwnd: hwndBuf,
    minimize: () => winActions.push('minimize'),
    toggleMaximize: () => { maximized = !maximized; winActions.push('toggleMaximize'); },
    close: () => winActions.push('close'),
    isMaximized: () => maximized,
    unmaximize: () => {
      maximized = false;
      winActions.push('unmaximize');
      winRect = { left: 960, top: 440, right: 2880, bottom: 1720 };
    },
    focus: () => winActions.push('focus'),
  };

  const screen = {
    getPrimaryDisplay: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 2 }),
  };
  const input = createInput(screen, { platform: 'win32', ffi, ownWindow });

  // 1. Clicking HTMINBUTTON: down + up triggers minimize() with ZERO SendInput button calls.
  const minPt = toNorm(winRect.right - 230, winRect.top + 30);
  assert.equal(input.handle({ type: 'button', ...minPt, button: 0, down: true }), true);
  assert.equal(input.handle({ type: 'button', ...minPt, button: 0, down: false }), true);
  assert.deepEqual(winActions, ['focus', 'minimize']);
  assert.deepEqual(sent, []);

  // 2. Dragging away from HTMINBUTTON cancels minimize() cleanly (zero SendInput button calls).
  winActions.length = 0;
  const captionPt = toNorm(winRect.left + 300, winRect.top + 30);
  assert.equal(input.handle({ type: 'button', ...minPt, button: 0, down: true }), true);
  assert.equal(input.handle({ type: 'move', ...captionPt }), true);
  assert.equal(input.handle({ type: 'button', ...captionPt, button: 0, down: false }), true);
  assert.deepEqual(winActions, ['focus']);
  assert.equal(sent.every(e => e.type === 'mouse' && e.flags === 0x8001), true);

  // 3. Clicking HTMAXBUTTON calls toggleMaximize(); clicking HTCLOSE calls close().
  winActions.length = 0;
  sent.length = 0;
  const maxPt = toNorm(winRect.right - 130, winRect.top + 30);
  assert.equal(input.handle({ type: 'button', ...maxPt, button: 0, down: true }), true);
  assert.equal(input.handle({ type: 'button', ...maxPt, button: 0, down: false }), true);
  assert.deepEqual(winActions, ['focus', 'toggleMaximize']);
  assert.equal(maximized, true);
  assert.deepEqual(sent, []);

  // Dragging a maximized window >6px calls unmaximize() and re-anchors via SetWindowPos.
  winActions.length = 0;
  swpCalls.length = 0;
  winRect = { left: 0, top: 0, right: SCREEN_W, bottom: SCREEN_H - 96 };
  const maxDragStart = toNorm(1920, 24);
  const maxDragSmall = toNorm(1922, 26); // <= 6px jitter: must NOT unmaximize
  const maxDragFar = toNorm(1960, 40);   // > 6px: unmaximizes & re-anchors
  assert.equal(input.handle({ type: 'button', ...maxDragStart, button: 0, down: true }), true);
  assert.equal(input.handle({ type: 'move', ...maxDragSmall }), true);
  assert.equal(maximized, true);
  assert.equal(swpCalls.length, 0);
  assert.equal(input.handle({ type: 'move', ...maxDragFar }), true);
  assert.equal(maximized, false);
  assert.deepEqual(winActions, ['focus', 'unmaximize']);
  assert.equal(swpCalls.length, 1);
  assert.equal(swpCalls[0].flags, 0x0001 | 0x0004 | 0x0010);
  assert.equal(input.handle({ type: 'button', ...maxDragFar, button: 0, down: false }), true);

  // 4. HTCLOSE calls close() with zero SendInput button calls.
  winActions.length = 0;
  sent.length = 0;
  const closePt = toNorm(winRect.right - 40, winRect.top + 30);
  assert.equal(input.handle({ type: 'button', ...closePt, button: 0, down: true }), true);
  assert.equal(input.handle({ type: 'button', ...closePt, button: 0, down: false }), true);
  assert.deepEqual(winActions, ['focus', 'close']);
  assert.deepEqual(sent, []);

  // 5. HTCAPTION drag calls SetWindowPos cleanly; double-click on HTCAPTION calls toggleMaximize().
  winRect = { left: 960, top: 440, right: 2880, bottom: 1720 };
  swpCalls.length = 0;
  winActions.length = 0;
  sent.length = 0;
  const capStart = toNorm(1200, 470);
  const capMoved = toNorm(1350, 520);
  assert.equal(input.handle({ type: 'button', ...capStart, button: 0, down: true }), true);
  assert.equal(input.handle({ type: 'move', ...capMoved }), true);
  assert.equal(input.handle({ type: 'button', ...capMoved, button: 0, down: false }), true);
  assert.equal(swpCalls.length, 1);
  assert.deepEqual(swpCalls[0], { x: 1110, y: 490, cx: 0, cy: 0, flags: 0x0001 | 0x0004 | 0x0010 });
  assert.equal(sent.every(e => e.type === 'mouse' && e.flags === 0x8001), true);

  // Resize border HTBOTTOMRIGHT respects 840x560 * 2 (1680x1120) minimum size.
  swpCalls.length = 0;
  const brStart = toNorm(winRect.right - 4, winRect.bottom - 4);
  const brShrinkTooSmall = toNorm(winRect.left + 400, winRect.top + 300);
  assert.equal(input.handle({ type: 'button', ...brStart, button: 0, down: true }), true);
  assert.equal(input.handle({ type: 'move', ...brShrinkTooSmall }), true);
  assert.equal(input.handle({ type: 'button', ...brShrinkTooSmall, button: 0, down: false }), true);
  assert.equal(swpCalls.length, 1);
  assert.equal(swpCalls[0].cx, 1680);
  assert.equal(swpCalls[0].cy, 1120);
  assert.equal(swpCalls[0].flags, 0x0004 | 0x0010);

  // Double-click on HTCAPTION triggers toggleMaximize() with zero SendInput button calls.
  winActions.length = 0;
  sent.length = 0;
  const dblPt = toNorm(winRect.left + 300, winRect.top + 30);
  assert.equal(input.handle({ type: 'button', ...dblPt, button: 0, down: true }), true);
  assert.equal(input.handle({ type: 'button', ...dblPt, button: 0, down: false }), true);
  assert.equal(input.handle({ type: 'button', ...dblPt, button: 0, down: true }), true);
  assert.equal(input.handle({ type: 'button', ...dblPt, button: 0, down: false }), true);
  assert.deepEqual(winActions, ['focus', 'toggleMaximize']);
  assert.deepEqual(sent, []);
  maximized = false;

  // 6. Right-click on titlebar is swallowed (both down and up) with zero SendInput calls.
  sent.length = 0;
  assert.equal(input.handle({ type: 'button', ...dblPt, button: 2, down: true }), true);
  assert.equal(input.handle({ type: 'button', ...dblPt, button: 2, down: false }), true);
  assert.deepEqual(sent, []);

  // 7. HTCLIENT on own window (including via child HWND) passes straight through to SendInput.
  sent.length = 0;
  const clientPt = toNorm(winRect.left + 300, winRect.top + 300);
  assert.equal(input.handle({ type: 'button', ...clientPt, button: 0, down: true }), true);
  assert.equal(input.handle({ type: 'button', ...clientPt, button: 0, down: false }), true);
  assert.deepEqual(sent.map(e => e.flags), [0x8003, 0x8005]); // LEFTDOWN + LEFTUP

  // 8. Another HWND (even overlapping own window's titlebar) passes straight to SendInput.
  sent.length = 0;
  otherOverlay = { left: winRect.left, top: winRect.top, right: winRect.right, bottom: winRect.top + 100 };
  const coveredMinPt = toNorm(winRect.right - 230, winRect.top + 30);
  assert.equal(input.handle({ type: 'button', ...coveredMinPt, button: 0, down: true }), true);
  assert.equal(input.handle({ type: 'button', ...coveredMinPt, button: 0, down: false }), true);
  assert.deepEqual(sent.map(e => e.flags), [0x8003, 0x8005]);
  otherOverlay = null;

  // 9. Alt+Space & F10 are swallowed ONLY when GetForegroundWindow() === ownHwnd.
  sent.length = 0;
  fgHwnd = OWN_HWND;
  assert.equal(input.handle({ type: 'key', code: 'AltLeft', down: true }), true);
  assert.equal(input.handle({ type: 'key', code: 'Space', down: true }), true);
  assert.equal(input.handle({ type: 'key', code: 'Space', down: false }), true);
  assert.equal(input.handle({ type: 'key', code: 'AltLeft', down: false }), true);
  assert.equal(input.handle({ type: 'key', code: 'F10', down: true }), true);
  assert.equal(input.handle({ type: 'key', code: 'F10', down: false }), true);
  // Plain Space (without Alt) still reaches own window client area!
  assert.equal(input.handle({ type: 'key', code: 'Space', down: true }), true);
  assert.equal(input.handle({ type: 'key', code: 'Space', down: false }), true);
  assert.deepEqual(sent, [
    { type: 'key', scan: 56, flags: 8 },  // AltLeft down
    { type: 'key', scan: 56, flags: 10 }, // AltLeft up
    { type: 'key', scan: 57, flags: 8 },  // plain Space down
    { type: 'key', scan: 57, flags: 10 }, // plain Space up
  ]);

  // When another HWND is foreground, Alt+Space and F10 pass through normally.
  sent.length = 0;
  fgHwnd = OTHER_HWND;
  assert.equal(input.handle({ type: 'key', code: 'AltLeft', down: true }), true);
  assert.equal(input.handle({ type: 'key', code: 'Space', down: true }), true);
  assert.equal(input.handle({ type: 'key', code: 'Space', down: false }), true);
  assert.equal(input.handle({ type: 'key', code: 'AltLeft', down: false }), true);
  assert.equal(input.handle({ type: 'key', code: 'F10', down: true }), true);
  assert.equal(input.handle({ type: 'key', code: 'F10', down: false }), true);
  assert.deepEqual(sent.map(e => [e.scan, e.flags]), [
    [56, 8], [57, 8], [57, 10], [56, 10], [68, 8], [68, 10],
  ]);

  // 10. reset mid-click (HTMINBUTTON / HTCLOSE) and mid-(Alt+Space) cancels cleanly:
  //     NO minimize()/close(), NO unmatched SendInput button-up or Space-up, YES AltLeft-up!
  winActions.length = 0;
  sent.length = 0;
  fgHwnd = OWN_HWND;
  const resetMinPt = toNorm(winRect.right - 230, winRect.top + 30);
  assert.equal(input.handle({ type: 'button', ...resetMinPt, button: 0, down: true }), true);
  assert.equal(input.handle({ type: 'key', code: 'AltLeft', down: true }), true);
  assert.equal(input.handle({ type: 'key', code: 'Space', down: true }), true);
  assert.equal(input.handle({ type: 'reset' }), true);
  assert.deepEqual(winActions, ['focus']); // minimize NOT called!
  assert.deepEqual(sent, [
    { type: 'key', scan: 56, flags: 8 },  // AltLeft down
    { type: 'key', scan: 56, flags: 10 }, // AltLeft up on reset; NO Space-up and NO LEFTUP!
  ]);
  // Subsequent left-up after reset is ignored cleanly and does not trigger minimize.
  sent.length = 0;
  assert.equal(input.handle({ type: 'button', ...resetMinPt, button: 0, down: false }), true);
  assert.deepEqual(winActions, ['focus']);
  assert.deepEqual(sent, []);
});

test('Windows ownWindow resolves Windows 11 DWM caption buttons via WM_GETTITLEBARINFOEX when WM_NCHITTEST returns legacy narrow hitboxes', () => {
  const OWN_HWND = 0x00000000012008f0n;
  const OTHER_HWND = 0x0000000000991100n;
  const SCREEN_W = 3840;
  const SCREEN_H = 2160;
  const toNorm = (px, py) => ({ x: px / (SCREEN_W - 1), y: py / (SCREEN_H - 1) });

  let maximized = false;
  let coverRect = null;
  let disabledMax = false;
  const sent = [];
  const winActions = [];

  // Exact live Windows 11 200% DPI (192 DPI) geometry captured from PID 5316.
  function currentState() {
    if (!maximized) {
      return {
        winRect: { left: 960, top: 440, right: 2880, bottom: 1720 },
        rgrect: {
          2: { left: 2588, top: 441, right: 2682, bottom: 498 }, // Minimize '—'
          3: { left: 2682, top: 441, right: 2774, bottom: 498 }, // Maximize '□'
          5: { left: 2774, top: 441, right: 2868, bottom: 498 }, // Close '×'
        },
        legacyHt(x, y) {
          if (y >= 498) return 1;        // HTCLIENT
          if (x >= 2868) return y <= 448 ? 14 : 11; // HTTOPRIGHT / HTRIGHT
          if (y <= 448) return 12;       // HTTOP
          if (y <= 452 || y === 497) return 2; // HTCAPTION
          if (x >= 2796) return 20;      // legacy narrow HTCLOSE
          if (x >= 2728) return 9;       // legacy narrow HTMAXBUTTON
          if (x === 2726 || x === 2727) return 2; // legacy 2px gap
          if (x >= 2656) return 8;       // legacy narrow HTMINBUTTON (shifted into □!)
          return 2;                      // HTCAPTION (covers left 72% + center of —!)
        },
      };
    }
    return {
      winRect: { left: -13, top: -13, right: 3853, bottom: 2173 },
      rgrect: {
        2: { left: 3559, top: 0, right: 3653, bottom: 44 }, // Minimize '—'
        3: { left: 3653, top: 0, right: 3745, bottom: 44 }, // Restore '❐'
        5: { left: 3745, top: 0, right: 3840, bottom: 44 }, // Close '×'
      },
      legacyHt(x, y) {
        if (y >= 45) return 1;        // HTCLIENT
        if (y === 44) return 2;       // HTCAPTION
        if (x >= 3769) return 20;     // legacy HTCLOSE
        if (x >= 3701) return 9;      // legacy HTMAXBUTTON
        if (x === 3699 || x === 3700) return 2; // dead center of Restore!
        if (x >= 3629) return 8;      // legacy HTMINBUTTON
        return 2;                     // HTCAPTION across center of Minimize!
      },
    };
  }

  function writeRect(buf, off, r) {
    buf.writeInt32LE(r.left, off);
    buf.writeInt32LE(r.top, off + 4);
    buf.writeInt32LE(r.right, off + 8);
    buf.writeInt32LE(r.bottom, off + 12);
  }

  const ffi = {
    sizeof: () => 8,
    load(dll) {
      if (dll === 'kernel32.dll') {
        return { func: name => (name === 'GetLastError' ? () => 0 : () => {}) };
      }
      assert.equal(dll, 'user32.dll');
      return {
        func(name) {
          switch (name) {
            case 'SendInput':
              return (_n, buf) => {
                sent.push({ flags: buf.readUInt32LE(20) });
                return 1;
              };
            case 'WindowFromPoint':
              return packed => {
                const x = Number(BigInt.asIntN(32, packed & 0xffffffffn));
                const y = Number(BigInt.asIntN(32, packed >> 32n));
                if (coverRect && x >= coverRect.left && x < coverRect.right && y >= coverRect.top && y < coverRect.bottom) {
                  return Number(OTHER_HWND);
                }
                const { winRect } = currentState();
                return (x >= winRect.left && x < winRect.right && y >= winRect.top && y < winRect.bottom)
                  ? Number(OWN_HWND) : Number(OTHER_HWND);
              };
            case 'GetAncestor':
              return hwnd => hwnd;
            case 'GetForegroundWindow':
              return () => Number(OTHER_HWND);
            case 'GetCursorPos':
              return () => 1;
            case 'SendMessageW':
              return (hwnd, msg, _wParam, lParam) => {
                assert.equal(BigInt(hwnd), OWN_HWND);
                if (msg === 0x0084) {
                  const x = (lParam << 16) >> 16;
                  const y = lParam >> 16;
                  return currentState().legacyHt(x, y);
                }
                if (msg === 0x033f) {
                  assert.equal(Buffer.isBuffer(lParam), true);
                  assert.equal(lParam.readUInt32LE(0), 140);
                  const { rgrect } = currentState();
                  lParam.writeUInt32LE(0x00100000, 20);
                  lParam.writeUInt32LE(0x00008000, 24);
                  lParam.writeUInt32LE(0, 28); // Min visible+enabled
                  lParam.writeUInt32LE(disabledMax ? 0x00000001 : 0, 32); // Max
                  lParam.writeUInt32LE(0x00008000, 36); // Help invisible
                  lParam.writeUInt32LE(0, 40); // Close visible+enabled
                  writeRect(lParam, 44 + 2 * 16, rgrect[2]);
                  writeRect(lParam, 44 + 3 * 16, rgrect[3]);
                  writeRect(lParam, 44 + 5 * 16, rgrect[5]);
                  return 1;
                }
                throw Error('unexpected msg: ' + msg);
              };
            case 'GetWindowRect':
              return (_hwnd, buf) => { writeRect(buf, 0, currentState().winRect); return 1; };
            case 'SetWindowPos':
              return () => 1;
            case 'GetSystemMetrics':
              return idx => (idx === 0 ? SCREEN_W : idx === 1 ? SCREEN_H : 0);
            case 'GetDpiForWindow':
              return () => 192;
            default:
              throw Error('unexpected user32: ' + name);
          }
        },
      };
    },
  };

  const hwndBuf = Buffer.alloc(8);
  hwndBuf.writeBigUInt64LE(OWN_HWND, 0);
  const ownWindow = {
    hwnd: hwndBuf,
    minimize: () => winActions.push('minimize'),
    toggleMaximize: () => { maximized = !maximized; winActions.push('toggleMaximize'); },
    close: () => winActions.push('close'),
    isMaximized: () => maximized,
    unmaximize: () => { maximized = false; winActions.push('unmaximize'); },
    focus: () => winActions.push('focus'),
  };
  const screen = {
    getPrimaryDisplay: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 2 }),
  };
  const input = createInput(screen, { platform: 'win32', ffi, ownWindow });
  const click = (x1, y1, x2 = x1, y2 = y1) => {
    winActions.length = 0;
    sent.length = 0;
    assert.equal(input.handle({ type: 'button', ...toNorm(x1, y1), button: 0, down: true }), true);
    assert.equal(input.handle({ type: 'button', ...toNorm(x2, y2), button: 0, down: false }), true);
  };

  // Normal window: center, all 4 edges, and jitter across old 2655/2656 split on visual '—' MUST minimize!
  for (const [x1, y1, x2, y2, label] of [
    [2635, 469, 2635, 469, 'min center (legacy HTCAPTION)'],
    [2589, 469, 2589, 469, 'min left edge (legacy HTCAPTION)'],
    [2681, 469, 2681, 469, 'min right edge'],
    [2635, 442, 2635, 442, 'min top edge (legacy HTTOP)'],
    [2635, 497, 2635, 497, 'min bottom edge (legacy HTCAPTION)'],
    [2650, 469, 2660, 469, 'min slight jitter across legacy boundary'],
  ]) {
    click(x1, y1, x2, y2);
    assert.deepEqual(winActions, ['focus', 'minimize'], label);
    assert.deepEqual(sent, [], label);
  }

  // Normal window: left half of '□' (legacy HTMINBUTTON!) and dead 2px center gap MUST toggleMaximize!
  click(2685, 469);
  assert.deepEqual(winActions, ['focus', 'toggleMaximize'], 'max left edge (legacy HTMINBUTTON)');
  assert.equal(maximized, true);
  assert.deepEqual(sent, []);

  // Maximized window: visual center of '—', dead center of '❐' Restore, and top-right (3839,0) '×'!
  click(3606, 22);
  assert.deepEqual(winActions, ['focus', 'minimize'], 'maximized min center');
  click(3699, 22);
  assert.deepEqual(winActions, ['focus', 'toggleMaximize'], 'maximized restore dead center');
  assert.equal(maximized, false);
  click(2726, 469);
  assert.deepEqual(winActions, ['focus', 'toggleMaximize'], 'normal max dead 2px gap');
  assert.equal(maximized, true);
  click(3839, 0);
  assert.deepEqual(winActions, ['focus', 'close'], 'maximized close top-right corner');
  maximized = false;

  // Normal window: left edge of '×' (legacy HTMAXBUTTON!) MUST close, not maximize!
  click(2775, 469);
  assert.deepEqual(winActions, ['focus', 'close'], 'close left edge (legacy HTMAXBUTTON)');

  // Disabled Maximize button (STATE_SYSTEM_UNAVAILABLE) must NOT fall through to legacy HTMAXBUTTON!
  disabledMax = true;
  click(2750, 469);
  assert.deepEqual(winActions, ['focus'], 'disabled max button clamped to HTCAPTION');
  disabledMax = false;

  // Just outside '—' (x=2587 caption, y=440 top border) must NOT minimize; y=498 client passes to SendInput!
  click(2587, 469);
  assert.deepEqual(winActions, ['focus'], 'caption just left of min');
  click(2635, 440);
  assert.deepEqual(winActions, ['focus'], '1px top border above min');
  click(2635, 498);
  assert.deepEqual(winActions, [], 'client area just below min');
  assert.deepEqual(sent.map(e => e.flags), [0x8003, 0x8005]);

  // Covered by another window at '—' passes straight through to SendInput.
  coverRect = { left: 2500, top: 400, right: 2900, bottom: 520 };
  click(2635, 469);
  assert.deepEqual(winActions, []);
  assert.deepEqual(sent.map(e => e.flags), [0x8003, 0x8005]);
});

// ---------------------------------------------------------------------------
// 10. Windows Independent Virtual Display (win-display.cjs, virtual-display,
//     end-to-end darwin viewer <-> win32 host, live MonitorFromPoint screenSize,
//     app.cjs lifecycle & index.html wording)
// ---------------------------------------------------------------------------

test('win-display.cjs resolves DLL path, degrades cleanly when unsupported/missing, and wraps all 10 C ABI symbols', () => {
  const { createWinDisplay, winDisplayPath } = require('../src/main/win-display.cjs');

  assert.equal(
    winDisplayPath({ platform: 'win32', arch: 'x64', packaged: false }),
    path.resolve(__dirname, '../work/native/UniVideo.dll'),
  );
  assert.equal(
    winDisplayPath({ platform: 'win32', arch: 'x64', packaged: true, resourcesPath: '/app/resources' }),
    path.join('/app/resources', 'UniVideo.dll'),
  );
  assert.equal(winDisplayPath({ platform: 'darwin', arch: 'arm64', packaged: false }), null);
  assert.equal(winDisplayPath({ platform: 'win32', arch: 'arm64', packaged: false }), null);
  assert.equal(winDisplayPath({ libPath: 'C:/custom/UniVideo.dll', platform: 'darwin' }), 'C:/custom/UniVideo.dll');

  const allSymbols = [
    'ur_display_supported',
    'ur_display_open',
    'ur_display_id',
    'ur_display_hz',
    'ur_display_promote',
    'ur_display_valid',
    'ur_display_verify',
    'ur_display_retire',
    'ur_display_restore_state',
    'ur_display_waiting',
  ];

  // Missing DLL returns null cleanly.
  assert.equal(
    createWinDisplay(false, { libPath: 'UniVideo.dll', ffi: { load() { throw Error('ENOENT'); } } }),
    null,
  );

  // Missing any single symbol returns null cleanly.
  for (const omit of allSymbols) {
    const ffi = {
      load() {
        return {
          func(sig) {
            const name = sig.match(/\b(ur_display_\w+)\(/)[1];
            if (name === omit) throw Error('missing ' + name);
            return () => true;
          },
        };
      },
    };
    assert.equal(createWinDisplay(false, { libPath: 'UniVideo.dll', ffi }), null, `omit ${omit}`);
  }

  // ur_display_supported() === false returns null cleanly.
  assert.equal(
    createWinDisplay(false, {
      libPath: 'UniVideo.dll',
      ffi: {
        load() {
          return {
            func(sig) {
              const name = sig.match(/\b(ur_display_\w+)\(/)[1];
              return name === 'ur_display_supported' ? () => false : () => 0;
            },
          };
        },
      },
    }),
    null,
  );

  // Full 10-symbol happy path & edge cases.
  const calls = [];
  let openReturn = 11n;
  let hzReturn = 120.0;
  let promoteReturn = 1;
  let validReturn = true;
  let verifyReturn = true;
  let retireReturn = 99n;
  let restoreStateReturn = 1;
  let waitingReturn = false;

  const ffi = {
    load(file) {
      assert.equal(file, 'UniVideo.dll');
      return {
        func(sig) {
          const name = sig.match(/\b(ur_display_\w+)\(/)[1];
          assert.ok(allSymbols.includes(name), `unexpected symbol ${name}`);
          switch (name) {
            case 'ur_display_supported': return () => true;
            case 'ur_display_open': return (w, h, fps) => { calls.push([name, w, h, fps]); return openReturn; };
            case 'ur_display_id': return h => { calls.push([name, h]); return 0; };
            case 'ur_display_hz': return h => { calls.push([name, h]); return hzReturn; };
            case 'ur_display_promote': return h => { calls.push([name, h]); return promoteReturn; };
            case 'ur_display_valid': return h => { calls.push([name, h]); return validReturn; };
            case 'ur_display_verify': return (h, w, h2, fps) => { calls.push([name, h, w, h2, fps]); return verifyReturn; };
            case 'ur_display_retire': return h => { calls.push([name, h]); return retireReturn; };
            case 'ur_display_restore_state': return tok => { calls.push([name, tok]); return restoreStateReturn; };
            case 'ur_display_waiting': return tok => { calls.push([name, tok]); return waitingReturn; };
            default: throw Error('unexpected');
          }
        },
      };
    },
  };

  const api = createWinDisplay(false, { libPath: 'UniVideo.dll', ffi });
  assert.ok(api);
  assert.equal(api.platform, 'win32');
  assert.equal(api.supported(), true);

  // Zero handle from ur_display_open normalizes to null.
  openReturn = 0n;
  assert.equal(api.open(1920, 1080, 60), null);
  openReturn = 11n;
  const handle = api.open(3840, 2160, 120);
  assert.equal(handle, 11n);
  assert.equal(api.id(handle), 0);

  // Nominal hz normalization & exact rational measuredHz.
  hzReturn = 119.88;
  assert.equal(api.hz(handle), 120);
  assert.equal(api.measuredHz(handle), 119.88);
  hzReturn = 59.94;
  assert.equal(api.hz(handle), 60);
  hzReturn = 0;
  assert.equal(api.hz(handle), 0);
  hzReturn = 90;
  assert.equal(api.hz(handle), 90);

  hzReturn = 119.88;
  assert.equal(api.promote(handle), 1);
  assert.equal(api.valid(handle), true);

  // Both 5-arg virtual-display verify and 4-arg direct verify work cleanly.
  assert.deepEqual(
    api.verify(2779098405, { id: 2779098405 }, { width: 3840, height: 2160, fps: 120 }, 120, handle),
    { hz: 119.88 },
  );
  assert.equal(api.verify(handle, 3840, 2160, 120), true);
  verifyReturn = false;
  assert.equal(
    api.verify(2779098405, { id: 2779098405 }, { width: 3840, height: 2160, fps: 120 }, 120, handle),
    false,
  );
  verifyReturn = true;

  // Retire, restore_state, and waiting (default token 0 vs explicit token).
  const tok = api.close(handle);
  assert.equal(tok, 99n);
  assert.equal(api.restored(tok), 1);
  waitingReturn = true;
  assert.equal(api.waiting(), true);
  assert.equal(api.waiting(tok), true);
  assert.deepEqual(calls.slice(-2), [['ur_display_waiting', 0], ['ur_display_waiting', 99n]]);
});

test('darwin viewer <-> win32 host negotiates virtual:true + directTls across all 5 SIZES @ 60/120Hz and restores cleanly', { timeout: 12000 }, async t => {
  const { createWinDisplay } = require('../src/main/win-display.cjs');
  const { createVirtualDisplay } = require('../src/main/virtual-display.cjs');
  const { selectHostDisplay, DISPLAY_SIZES } = require('../src/main/host-display.cjs');
  const { sameScreen } = require('../src/main/console-state.cjs');

  const { node, connect } = await setupPairing(t);
  const macViewer = await node('vdd-mac', 'MacBook', 'darwin', { independentDisplay: true, lockScreen: true });
  const winHost = await node('vdd-win', 'WinPC', 'win32', { independentDisplay: true });

  const physicalPrimary = { id: 2528732444, scaleFactor: 2, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, displayFrequency: 120 };

  for (const [width, height] of DISPLAY_SIZES) {
    for (const fps of [60, 120]) {
      const targetScale = width >= 2560 ? 2 : 1;
      const exactHz = fps === 120 ? 119.88 : 59.94;
      let nextHandle = 1n;
      let activeSlot = null;
      let restorePolls = 0;
      let screenPrimary = physicalPrimary;
      let screenAll = [physicalPrimary];

      const vddFfi = {
        load() {
          return {
            func(sig) {
              const name = sig.match(/\b(ur_display_\w+)\(/)[1];
              switch (name) {
                case 'ur_display_supported': return () => true;
                case 'ur_display_open':
                  return (w, h, targetHz) => {
                    activeSlot = { handle: nextHandle++, w, h, targetHz, promoted: false };
                    return activeSlot.handle;
                  };
                case 'ur_display_id': return () => 0;
                case 'ur_display_hz':
                  return h => (activeSlot?.handle === h ? (activeSlot.promoted ? exactHz : activeSlot.targetHz) : 0);
                case 'ur_display_promote':
                  return h => {
                    if (activeSlot?.handle !== h) return -1;
                    activeSlot.promoted = true;
                    const vddDisplay = {
                      id: 2779098405,
                      scaleFactor: targetScale,
                      bounds: { x: 0, y: 0, width: width / targetScale, height: height / targetScale },
                      displayFrequency: fps,
                    };
                    screenPrimary = vddDisplay;
                    screenAll = [vddDisplay, { ...physicalPrimary, bounds: { x: width / targetScale, y: 0, width: 1920, height: 1080 } }];
                    return 1;
                  };
                case 'ur_display_valid':
                  return h => !!(activeSlot?.handle === h && activeSlot.promoted);
                case 'ur_display_verify':
                  return (h, w, h2, targetHz) => !!(
                    activeSlot?.handle === h && activeSlot.promoted &&
                    activeSlot.w === w && activeSlot.h === h2 && Math.abs(exactHz - targetHz) < 1.5
                  );
                case 'ur_display_retire':
                  return h => {
                    if (activeSlot?.handle !== h) return 0n;
                    activeSlot = null;
                    screenPrimary = physicalPrimary;
                    screenAll = [physicalPrimary];
                    restorePolls = 0;
                    return 500n;
                  };
                case 'ur_display_restore_state':
                  return tok => (tok === 500n ? (++restorePolls >= 2 ? 1 : 0) : -1);
                case 'ur_display_waiting':
                  return () => false;
                default: throw Error('unexpected ' + name);
              }
            },
          };
        },
      };

      const screen = { getPrimaryDisplay: () => screenPrimary, getAllDisplays: () => screenAll };
      const winApi = createWinDisplay(false, { libPath: 'UniVideo.dll', ffi: vddFfi });
      assert.ok(winApi);
      const restoreWarnings = [];
      const primary = createVirtualDisplay({
        api: winApi,
        screen,
        wait: async () => {},
        onRestoreError: msg => restoreWarnings.push(msg),
      });

      const { client, server } = await connect(macViewer, winHost);
      assert.equal(client.independentDisplay, true);
      assert.equal(server.independentDisplay, true);
      assert.equal(client.lockScreen, false);

      let hostReadyCb, viewerReadyCb;
      const hostNative = Object.assign(
        opts => {
          hostReadyCb = opts.onReady;
          assert.equal(opts.format.width, width);
          assert.equal(opts.format.height, height);
          assert.equal(opts.format.fps, fps);
          assert.equal(opts.displayId, 2779098405);
          assert.equal(opts.sourceHz, exactHz);
          assert.ok(opts.directTls);
          return { stop() {}, directTls: true, directPort: 56123 };
        },
        { directTls: true, directTlsHost: true, directTlsViewer: false, localCursor: true },
      );
      const viewerNative = Object.assign(
        opts => {
          viewerReadyCb = opts.onReady;
          assert.equal(opts.format.width, width);
          assert.equal(opts.format.height, height);
          assert.equal(opts.format.fps, fps);
          assert.equal(opts.directPort, 56123);
          assert.ok(opts.directTls);
          return { stop() {}, directTls: true };
        },
        { directTls: true, directTlsHost: true, directTlsViewer: true, localCursor: true },
      );

      let activeDisplay;
      let releasePromise;
      const hostState = { enabled: true, session: null };
      const viewerState = { enabled: false, session: null };
      const hostCtrl = new Controller({
        pairing: winHost,
        isLocal: () => true,
        native: hostNative,
        state: hostState,
        emit() {},
        update() {},
        onPair() {},
        async prepare(_useNative, settings) {
          let display = await selectHostDisplay({ screen, primary, settings, alive: () => true });
          if (primary.valid() && Number.isFinite(primary.verifiedHz)) {
            display = { ...display, displayFrequency: primary.verifiedHz };
          }
          activeDisplay = display;
          return { input: { handle: () => true, releaseAll: () => true }, display, virtual: true };
        },
        onEnd() { releasePromise = primary.release(); },
      });
      const viewerCtrl = new Controller({
        pairing: macViewer,
        isLocal: () => true,
        native: viewerNative,
        state: viewerState,
        emit() {},
        update() {},
        onPair() {},
        async prepare() { throw Error('viewer does not prepare'); },
        onEnd() {},
      });

      hostCtrl.incoming(server, LOOPBACK);
      viewerCtrl.attach(client, 'viewer', LOOPBACK, { width, height, fps, virtual: true }, PORT);
      server.emit('ready');
      client.emit('ready');

      // Wait until both native endpoints launch over loopback pairing.
      for (let i = 0; i < 40 && (!hostReadyCb || !viewerReadyCb); i++) {
        await new Promise(r => setTimeout(r, 10));
      }
      assert.ok(hostReadyCb, `host launched for ${width}x${height}@${fps}`);
      assert.ok(viewerReadyCb, `viewer launched for ${width}x${height}@${fps}`);
      hostReadyCb();
      viewerReadyCb();
      for (let i = 0; i < 20 && hostState.session?.phase !== 'streaming'; i++) {
        await new Promise(r => setTimeout(r, 10));
      }
      assert.equal(hostState.session?.phase, 'streaming');
      assert.equal(viewerState.session?.phase, 'streaming');
      assert.deepEqual(viewerState.session?.video, { width, height, fps, virtual: true, directTls: true });
      assert.equal(primary.active, true);
      assert.equal(primary.valid(), true);
      assert.equal(sameScreen(activeDisplay, screen.getPrimaryDisplay()), true);

      const closed = once(server, 'close');
      viewerCtrl.stop();
      await closed;
      assert.equal(await releasePromise, true);
      assert.equal(primary.active, false);
      assert.equal(screenPrimary, physicalPrimary);
      assert.deepEqual(restoreWarnings, []);
    }
  }
});

test('Windows input-native screenSize prefers live GetMonitorInfoW(MonitorFromPoint) over stale GetSystemMetrics', () => {
  const OWN_HWND = 0x0000000000881122n;
  const MON_HANDLE = 0x0000000000010001n;
  let monHandle = MON_HANDLE;
  let liveRect = { left: 0, top: 0, right: 3840, bottom: 2160 };
  const staleMetrics = { width: 1920, height: 1080 };
  const hitPoints = [];

  const ffi = {
    sizeof: () => 8,
    load(dll) {
      if (dll === 'kernel32.dll') {
        return { func: name => (name === 'GetLastError' ? () => 0 : () => {}) };
      }
      return {
        func(name) {
          switch (name) {
            case 'SendInput': return () => 1;
            case 'WindowFromPoint':
              return packed => {
                const x = Number(BigInt.asIntN(32, packed & 0xffffffffn));
                const y = Number(BigInt.asIntN(32, packed >> 32n));
                hitPoints.push({ x, y });
                return Number(OWN_HWND);
              };
            case 'GetAncestor': return hwnd => hwnd;
            case 'GetForegroundWindow': return () => Number(OWN_HWND);
            case 'GetCursorPos': return () => 1;
            case 'SendMessageW': return () => 1; // HTCLIENT
            case 'GetWindowRect': return () => 1;
            case 'SetWindowPos': return () => 1;
            case 'GetSystemMetrics': return idx => (idx === 0 ? staleMetrics.width : staleMetrics.height);
            case 'MonitorFromPoint':
              return (pt, flags) => {
                assert.equal(pt, 0n);
                assert.equal(flags, 1); // MONITOR_DEFAULTTOPRIMARY
                return Number(monHandle);
              };
            case 'GetMonitorInfoW':
              return (hmon, buf) => {
                assert.equal(BigInt(hmon), MON_HANDLE);
                assert.equal(buf.readUInt32LE(0), 40);
                buf.writeInt32LE(liveRect.left, 4);
                buf.writeInt32LE(liveRect.top, 8);
                buf.writeInt32LE(liveRect.right, 12);
                buf.writeInt32LE(liveRect.bottom, 16);
                return 1;
              };
            case 'GetDpiForWindow': return () => 192;
            default: throw Error('unexpected user32: ' + name);
          }
        },
      };
    },
  };

  const hwndBuf = Buffer.alloc(8);
  hwndBuf.writeBigUInt64LE(OWN_HWND, 0);
  const screen = { getPrimaryDisplay: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 2 }) };
  const input = createInput(screen, { platform: 'win32', ffi, ownWindow: { hwnd: hwndBuf } });

  // Mid-process switch to 3840x2160 virtual primary: GetMonitorInfoW overrides stale 1920x1080 GetSystemMetrics!
  assert.equal(input.handle({ type: 'button', x: 1, y: 1, button: 0, down: true }), true);
  assert.deepEqual(hitPoints.at(-1), { x: 3839, y: 2159 });

  // Switch live monitor rect to 2560x1600 without touching GetSystemMetrics -> immediately tracks 2560x1600!
  liveRect = { left: 0, top: 0, right: 2560, bottom: 1600 };
  assert.equal(input.handle({ type: 'button', x: 1, y: 1, button: 0, down: false }), true);
  assert.equal(input.handle({ type: 'button', x: 1, y: 1, button: 0, down: true }), true);
  assert.deepEqual(hitPoints.at(-1), { x: 2559, y: 1599 });

  // If MonitorFromPoint returns 0, cleanly falls back to GetSystemMetrics (1920x1080).
  monHandle = 0n;
  assert.equal(input.handle({ type: 'button', x: 1, y: 1, button: 0, down: false }), true);
  assert.equal(input.handle({ type: 'button', x: 1, y: 1, button: 0, down: true }), true);
  assert.deepEqual(hitPoints.at(-1), { x: 1919, y: 1079 });
});

test('app.cjs wires Windows virtual display lifecycle and index.html uses platform-neutral virtual display copy', () => {
  const appSource = fs.readFileSync(path.resolve(__dirname, '../src/main/app.cjs'), 'utf8');
  assert.match(appSource, /require\(\s*'\.\/win-display\.cjs'\s*\)/);
  assert.match(appSource, /platform\s*===\s*'win32'[\s\S]*?createWinDisplay\(\s*app\.isPackaged\s*\)/);
  assert.match(appSource, /process\.platform\s*===\s*'win32'[\s\S]*?info\.primarySupport\s*=/);
  assert.match(appSource, /settings\.virtual\s*&&\s*!extension\s*&&\s*output\.ready\(\)\s*&&\s*!win\.isDestroyed\(\)\s*&&\s*!win\.isMinimized\(\)/);
  assert.match(appSource, /preVirtualBounds\s*=\s*win\.getBounds\(\)/);
  assert.match(appSource, /const\s+onBeforeQuit\s*=\s*\(\)\s*=>\s*\{[\s\S]*?primary\?\.\s*release\(\)/);

  const html = fs.readFileSync(path.resolve(__dirname, '../src/renderer/index.html'), 'utf8');
  assert.match(html, /id="display-mode-hint"[^>]*>[^<]*Mac[^<]*Windows/);
  assert.match(html, /id="viewer-virtual"[^>]*title="当前连接使用被控端的虚拟显示器"/);
});

test('win-display.cjs binds optional ur_display_open_ex(int, int, int, bool) and falls back cleanly to ur_display_open', () => {
  const { createWinDisplay } = require('../src/main/win-display.cjs');

  // 1. With ur_display_open_ex present: routes exclusive true/false cleanly through ur_display_open_ex.
  const exCalls = [];
  let openExReturn = 21n;
  const exFfi = {
    load() {
      return {
        func(sig) {
          const name = sig.match(/\b(ur_display_\w+)\(/)[1];
          if (name === 'ur_display_open_ex') {
            assert.equal(sig, 'uint64_t ur_display_open_ex(int, int, int, bool)');
            return (w, h, fps, exclusive) => {
              exCalls.push([name, w, h, fps, exclusive]);
              return openExReturn;
            };
          }
          if (name === 'ur_display_open') {
            return (...args) => { exCalls.push([name, ...args]); return 99n; };
          }
          if (name === 'ur_display_supported') return () => true;
          return () => 0;
        },
      };
    },
  };
  const exApi = createWinDisplay(false, { libPath: 'UniVideo.dll', ffi: exFfi });
  assert.ok(exApi);
  assert.equal(exApi.open(2560, 1600, 60, true), 21n);
  assert.equal(exApi.open(2560, 1600, 60, false), 21n);
  assert.equal(exApi.open(3840, 2160, 120), 21n);
  assert.equal(exApi.open(1920, 1080, 60, 'yes'), 21n); // non-boolean coerced strictly via exclusive === true
  openExReturn = 0n;
  assert.equal(exApi.open(2560, 1600, 60, true), null);
  assert.deepEqual(exCalls, [
    ['ur_display_open_ex', 2560, 1600, 60, true],
    ['ur_display_open_ex', 2560, 1600, 60, false],
    ['ur_display_open_ex', 3840, 2160, 120, false],
    ['ur_display_open_ex', 1920, 1080, 60, false],
    ['ur_display_open_ex', 2560, 1600, 60, true],
  ]);

  // 2. Without ur_display_open_ex (older DLL / partial mock): falls back cleanly to ur_display_open.
  const fallbackCalls = [];
  const legacyFfi = {
    load() {
      return {
        func(sig) {
          const name = sig.match(/\b(ur_display_\w+)\(/)[1];
          if (name === 'ur_display_open_ex') throw Error('missing ur_display_open_ex');
          if (name === 'ur_display_open') {
            return (w, h, fps) => { fallbackCalls.push([name, w, h, fps]); return 33n; };
          }
          if (name === 'ur_display_supported') return () => true;
          return () => 0;
        },
      };
    },
  };
  const legacyApi = createWinDisplay(false, { libPath: 'UniVideo.dll', ffi: legacyFfi });
  assert.ok(legacyApi);
  assert.equal(legacyApi.open(2560, 1600, 60, true), 33n);
  assert.equal(legacyApi.open(2560, 1600, 60, false), 33n);
  assert.deepEqual(fallbackCalls, [
    ['ur_display_open', 2560, 1600, 60],
    ['ur_display_open', 2560, 1600, 60],
  ]);
});

test('darwin viewer <-> win32 host end-to-end virtualExclusive:true invokes ur_display_open_ex(..., true) and restores cleanly', { timeout: 8000 }, async t => {
  const { createWinDisplay } = require('../src/main/win-display.cjs');
  const { createVirtualDisplay } = require('../src/main/virtual-display.cjs');
  const { selectHostDisplay } = require('../src/main/host-display.cjs');

  const { node, connect } = await setupPairing(t);
  const macViewer = await node('excl-mac', 'MacBook', 'darwin', { independentDisplay: true, lockScreen: true });
  const winHost = await node('excl-win', 'WinPC', 'win32', { independentDisplay: true });

  const physicalPrimary = { id: 2528732444, scaleFactor: 2, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, displayFrequency: 120 };
  let activeSlot = null;
  let screenPrimary = physicalPrimary;
  let screenAll = [physicalPrimary];
  const openExCalls = [];

  const vddFfi = {
    load() {
      return {
        func(sig) {
          const name = sig.match(/\b(ur_display_\w+)\(/)[1];
          switch (name) {
            case 'ur_display_supported': return () => true;
            case 'ur_display_open': return () => { throw Error('should call ur_display_open_ex'); };
            case 'ur_display_open_ex':
              return (w, h, targetHz, exclusive) => {
                openExCalls.push([w, h, targetHz, exclusive]);
                activeSlot = { handle: 77n, w, h, targetHz, exclusive, promoted: false };
                return activeSlot.handle;
              };
            case 'ur_display_id': return () => 0;
            case 'ur_display_hz': return h => (activeSlot?.handle === h ? 60.0 : 0);
            case 'ur_display_promote':
              return h => {
                if (activeSlot?.handle !== h) return -1;
                activeSlot.promoted = true;
                const vddDisplay = {
                  id: 2779098405, scaleFactor: 2,
                  bounds: { x: 0, y: 0, width: 1280, height: 800 }, displayFrequency: 60,
                };
                screenPrimary = vddDisplay;
                // In exclusive mode, only the virtual display is active!
                screenAll = activeSlot.exclusive ? [vddDisplay] : [vddDisplay, physicalPrimary];
                return 1;
              };
            case 'ur_display_valid': return h => !!(activeSlot?.handle === h && activeSlot.promoted);
            case 'ur_display_verify':
              return (h, w, h2, targetHz) => !!(activeSlot?.handle === h && activeSlot.w === w && activeSlot.h === h2 && targetHz === 60);
            case 'ur_display_retire':
              return h => {
                if (activeSlot?.handle !== h) return 0n;
                activeSlot = null;
                screenPrimary = physicalPrimary;
                screenAll = [physicalPrimary];
                return 888n;
              };
            case 'ur_display_restore_state': return tok => (tok === 888n ? 1 : -1);
            case 'ur_display_waiting': return () => false;
            default: throw Error('unexpected ' + name);
          }
        },
      };
    },
  };

  const screen = { getPrimaryDisplay: () => screenPrimary, getAllDisplays: () => screenAll };
  const winApi = createWinDisplay(false, { libPath: 'UniVideo.dll', ffi: vddFfi });
  const primary = createVirtualDisplay({ api: winApi, screen, wait: async () => {} });
  const { client, server } = await connect(macViewer, winHost);

  let hostReadyCb, viewerReadyCb, releasePromise;
  const hostState = { enabled: true, session: null };
  const viewerState = { enabled: false, session: null };
  const hostNative = Object.assign(
    opts => { hostReadyCb = opts.onReady; return { stop() {}, directTls: true, directPort: 56234 }; },
    { directTls: true, directTlsHost: true, directTlsViewer: false, localCursor: true },
  );
  const viewerNative = Object.assign(
    opts => { viewerReadyCb = opts.onReady; return { stop() {}, directTls: true }; },
    { directTls: true, directTlsHost: true, directTlsViewer: true, localCursor: true },
  );

  const hostCtrl = new Controller({
    pairing: winHost,
    isLocal: () => true,
    native: hostNative,
    state: hostState,
    emit() {},
    update() {},
    onPair() {},
    async prepare(_useNative, settings) {
      const display = await selectHostDisplay({ screen, primary, settings, alive: () => true });
      return { input: { handle: () => true, releaseAll: () => true }, display, virtual: true };
    },
    onEnd() { releasePromise = primary.release(); },
  });
  const viewerCtrl = new Controller({
    pairing: macViewer,
    isLocal: () => true,
    native: viewerNative,
    state: viewerState,
    emit() {},
    update() {},
    onPair() {},
    async prepare() { throw Error('unexpected'); },
    onEnd() {},
  });

  hostCtrl.incoming(server, LOOPBACK);
  viewerCtrl.attach(client, 'viewer', LOOPBACK, { width: 2560, height: 1600, fps: 60, virtual: true, virtualExclusive: true }, PORT);
  server.emit('ready');
  client.emit('ready');

  for (let i = 0; i < 40 && (!hostReadyCb || !viewerReadyCb); i++) {
    await new Promise(r => setTimeout(r, 10));
  }
  assert.ok(hostReadyCb && viewerReadyCb);
  hostReadyCb();
  viewerReadyCb();
  for (let i = 0; i < 20 && hostState.session?.phase !== 'streaming'; i++) {
    await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(hostState.session?.phase, 'streaming');
  assert.equal(viewerState.session?.phase, 'streaming');
  assert.deepEqual(openExCalls, [[2560, 1600, 60, true]]);
  assert.equal(screenAll.length, 1);
  assert.equal(screenPrimary.id, 2779098405);

  const closed = once(server, 'close');
  viewerCtrl.stop();
  await closed;
  assert.equal(await releasePromise, true);
  assert.equal(screenPrimary, physicalPrimary);
  assert.deepEqual(screenAll, [physicalPrimary]);
});
