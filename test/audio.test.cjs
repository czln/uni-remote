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
const { Controller, quality } = require('../src/main/session.cjs');
const {
  METRIC_KEYS,
  HOST_STATS_KEYS,
  sanitizeHostStats,
  sanitizeMetrics,
} = require('../src/main/metrics.cjs');
const { serializeCsv } = require('../src/main/report.cjs');

const indexPath = path.resolve(__dirname, '../src/renderer/index.html');
const stylePath = path.resolve(__dirname, '../src/renderer/style.css');
const appMainPath = path.resolve(__dirname, '../src/main/app.cjs');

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
  hasEnableAudio = true,
  hasViewerSetAudio = true,
  enableAudioResult = true,
  viewerSetAudioResult = true,
  boundPort = 51234,
  flashLab = true,
  platform,
} = {}) {
  const calls = [];
  const fakeLib = {
    func(sig) {
      const m = sig.match(/\b(ur_\w+)\(/);
      const name = m[1];
      if (name === 'ur_enable_audio' && !hasEnableAudio) throw Error('missing ur_enable_audio');
      if (name === 'ur_viewer_set_audio' && !hasViewerSetAudio) throw Error('missing ur_viewer_set_audio');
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
      if (name === 'ur_enable_audio') {
        return (...args) => {
          calls.push([name, args]);
          if (typeof enableAudioResult === 'function') return enableAudioResult(...args);
          return enableAudioResult;
        };
      }
      if (name === 'ur_viewer_set_audio') {
        return (...args) => {
          calls.push([name, args]);
          if (typeof viewerSetAudioResult === 'function') return viewerSetAudioResult(...args);
          return viewerSetAudioResult;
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
    }
  };
  const req = id => (id === 'koffi' ? { load: () => fakeLib }
    : id === 'node:net' ? netStub
    : Module.createRequire(file)(id));
  new Function('exports', 'require', 'module', '__filename', '__dirname', code)(
    mod.exports, req, mod, file, path.dirname(file),
  );
  const win = { getNativeWindowHandle: () => Buffer.alloc(8, 1) };
  const opts = platform === undefined ? { flashLab } : { flashLab, platform };
  return { launch: mod.exports.loadVideo('fixture', win, 1, opts), calls };
}

test('native-video binds optional ur_enable_audio / ur_viewer_set_audio, arms before ur_start, and guards setAudio', () => {
  const full = loadNativeVideoFixture({ hasEnableAudio: true, hasViewerSetAudio: true });
  assert.equal(full.launch.audioHost, true);
  assert.equal(full.launch.audioViewer, true);

  const hostOnly = loadNativeVideoFixture({ hasEnableAudio: true, hasViewerSetAudio: false });
  assert.equal(hostOnly.launch.audioHost, true);
  assert.equal(hostOnly.launch.audioViewer, false);

  const legacy = loadNativeVideoFixture({ hasEnableAudio: false, hasViewerSetAudio: false });
  assert.equal(legacy.launch.audioHost, false);
  assert.equal(legacy.launch.audioViewer, false);

  const fmt = { width: 2560, height: 1600, fps: 60, kbps: 60000, codec: 'H265' };

  // Desktop host with audio: true calls ur_enable_audio AFTER ur_open_direct_host and BEFORE ur_start.
  const host = full.launch({
    role: 'host', format: fmt, displayId: 1, sourceHz: 60,
    directTls: makeMaterial(), authentication: false, audio: true,
    onReady() {}, onSample() {}, onError() {},
  });
  const hostNames = full.calls.map(([n]) => n);
  assert.ok(hostNames.indexOf('ur_open_direct_host') >= 0);
  assert.ok(hostNames.indexOf('ur_enable_audio') > hostNames.indexOf('ur_open_direct_host'));
  assert.ok(hostNames.indexOf('ur_enable_audio') < hostNames.indexOf('ur_start'));
  // setAudio on host handle is always a safe no-op returning false.
  assert.equal(host.setAudio(false, 0.5), false);
  assert.equal(full.calls.some(([n]) => n === 'ur_viewer_set_audio'), false);
  host.stop();

  // Desktop viewer with audio: true arms audio and clamps volume cleanly on setAudio().
  full.calls.length = 0;
  const viewer = full.launch({
    role: 'viewer', format: fmt, directTls: makeMaterial(), directPort: 51234,
    authentication: false, audio: true,
    onReady() {}, onSample() {}, onError() {},
  });
  const viewerNames = full.calls.map(([n]) => n);
  assert.ok(viewerNames.indexOf('ur_enable_audio') > viewerNames.indexOf('ur_open_direct_viewer'));
  assert.ok(viewerNames.indexOf('ur_enable_audio') < viewerNames.indexOf('ur_start'));

  assert.equal(viewer.setAudio(false), true);
  assert.equal(viewer.setAudio(true, 0.5), true);
  assert.equal(viewer.setAudio(true, -0.4), true);
  assert.equal(viewer.setAudio(true, 2.5), true);
  assert.equal(viewer.setAudio(false, NaN), true);
  const setCalls = full.calls.filter(([n]) => n === 'ur_viewer_set_audio').map(([, args]) => args.slice(1));
  assert.deepEqual(setCalls, [
    [false, 1],
    [true, 0.5],
    [true, 0],
    [true, 1],
    [false, 1],
  ]);

  // After stop(), setAudio is a safe no-op returning false.
  viewer.stop();
  assert.equal(viewer.setAudio(true, 1), false);
  assert.equal(full.calls.filter(([n]) => n === 'ur_viewer_set_audio').length, 5);

  // Never calls ur_enable_audio on login or trial even if audio: true is passed.
  // Login and flash-lab trial use the POSIX socket path, which native-video.cjs
  // intentionally restricts to darwin (win32 rejects non-directTls sessions).
  const darwin = loadNativeVideoFixture({
    hasEnableAudio: true, hasViewerSetAudio: true, platform: 'darwin',
  });
  const socket = { pipe(p) { return p; }, unpipe() {} };
  const loginViewer = darwin.launch({
    role: 'viewer', format: { width: 1920, height: 1080, fps: 30, kbps: 40000, codec: 'H265' },
    socket, authentication: true, audio: true,
    onReady() {}, onSample() {}, onError() {},
  });
  assert.equal(darwin.calls.some(([n]) => n === 'ur_enable_audio'), false);
  assert.equal(loginViewer.setAudio(false), false);
  loginViewer.stop();

  darwin.calls.length = 0;
  const trialViewer = darwin.launch({
    role: 'viewer', format: fmt, socket, authentication: false, trialMode: 0, audio: true,
    onReady() {}, onSample() {}, onError() {},
  });
  assert.equal(darwin.calls.some(([n]) => n === 'ur_enable_audio'), false);
  assert.equal(trialViewer.setAudio(false), false);
  trialViewer.stop();

  // On win32, directTls host arms ur_enable_audio while non-directTls socket paths are rejected.
  const win32Host = loadNativeVideoFixture({
    hasEnableAudio: true, hasViewerSetAudio: false, platform: 'win32',
  });
  assert.equal(win32Host.launch.audioHost, true);
  assert.equal(win32Host.launch.audioViewer, false);
  const winHost = win32Host.launch({
    role: 'host', format: fmt, displayId: 1, sourceHz: 60,
    directTls: makeMaterial(), authentication: false, audio: true,
    onReady() {}, onSample() {}, onError() {},
  });
  const winHostNames = win32Host.calls.map(([n]) => n);
  assert.ok(winHostNames.indexOf('ur_enable_audio') > winHostNames.indexOf('ur_open_direct_host'));
  assert.ok(winHostNames.indexOf('ur_enable_audio') < winHostNames.indexOf('ur_start'));
  assert.equal(winHost.setAudio(false), false);
  winHost.stop();
  assert.throws(() => win32Host.launch({
    role: 'viewer', format: { width: 1920, height: 1080, fps: 30, kbps: 40000, codec: 'H265' },
    socket, authentication: true, audio: true,
    onReady() {}, onSample() {}, onError() {},
  }), /directTls/);

  // Host-only / legacy handles return false from setAudio safely and fail non-fatally if ur_enable_audio throws.
  const throwing = loadNativeVideoFixture({
    enableAudioResult: () => { throw Error('audio init error'); },
  });
  const okHost = throwing.launch({
    role: 'host', format: fmt, displayId: 1, directTls: makeMaterial(),
    authentication: false, audio: true,
    onReady() {}, onSample() {}, onError() {},
  });
  assert.equal(throwing.calls.some(([n]) => n === 'ur_start'), true);
  okHost.stop();

  const hViewer = hostOnly.launch({
    role: 'viewer', format: fmt, directTls: makeMaterial(), directPort: 51234,
    authentication: false, audio: false,
    onReady() {}, onSample() {}, onError() {},
  });
  assert.equal(hViewer.setAudio(false), false);
  hViewer.stop();
});

test('pairing advertises audio: true ONLY on unlocked host hello and never on viewer or locked host hello', { timeout: 6000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uni-pair-audio-'));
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
    const ev = remember ? 'pair' : 'pair';
    const [srv] = await Promise.all([inbound, once(client, ev)]);
    const ready = Promise.all([once(client, 'ready'), once(srv, 'ready')]);
    client.approve(remember);
    srv.approve(remember);
    await ready;
    return { client, server: srv, srvPort: server.address().port };
  }

  // 1. Unlocked host with nativeAudio: true -> viewer.nativeAudio === true, host.nativeAudio === false.
  const viewerNode = await makeNode('viewer', '主控机', { nativeAudio: true });
  const audioHost = await makeNode('host-audio', '音频被控', { nativeAudio: true, platform: 'win32', lockScreen: false });
  const r1 = await pairOnce(viewerNode, audioHost);
  assert.equal(r1.client.nativeAudio, true);
  assert.equal(r1.server.nativeAudio, false);

  // 2. Old/incapable host without nativeAudio -> viewer.nativeAudio === false.
  const legacyHost = await makeNode('host-legacy', '旧版被控', { nativeAudio: false });
  const r2 = await pairOnce(viewerNode, legacyHost);
  assert.equal(r2.client.nativeAudio, false);
  assert.equal(r2.server.nativeAudio, false);

  // 3. Locked host with nativeAudio: true MUST NOT advertise audio: true (and viewer.nativeAudio === false).
  const macHost = await makeNode('host-mac', '锁屏Mac', { nativeAudio: true });
  const pairRemembered = await pairOnce(viewerNode, macHost, { remember: true });
  pairRemembered.client.close();
  pairRemembered.server.close();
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
  assert.equal(lockedClient.nativeAudio, false);
  assert.equal(lockedServer.nativeAudio, false);

  // 4. Raw wire inspection: viewer hello MUST NOT contain an `audio` key (preserves first-login/Wire.mm exact key count).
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
  assert.equal(Object.hasOwn(rawViewerHello, 'audio'), false, 'viewer hello must never include audio key');
});

function makeMockLink({ nativeAudio = true, loginRequired = false, directMaterial } = {}) {
  const link = new EventEmitter();
  link.sent = [];
  link.ready = true;
  link.nativeVideo = true;
  link.nativeAudio = nativeAudio;
  link.lockScreen = true;
  link.independentDisplay = true;
  link.trustedReconnect = true;
  link.loginRequired = loginRequired;
  link.firstLogin = false;
  link.peerId = 'a'.repeat(64);
  link.peer = { id: link.peerId, name: 'Peer', platform: 'darwin' };
  link.send = msg => { link.sent.push(msg); return true; };
  link.close = reason => { link.ready = false; link.closed = reason; link.emit('close', reason); };
  link.openVideo = cb => { cb({}); return true; };
  if (directMaterial !== undefined) {
    link.directMediaMaterial = () => typeof directMaterial === 'function' ? directMaterial() : directMaterial;
  }
  return link;
}

function makeControllerPair({
  viewerAudio = true,
  hostAudio = true,
  linkNativeAudio = true,
  directTls = true,
  loginRequired = false,
} = {}) {
  const peer = { id: 'a'.repeat(64), name: 'Peer', platform: 'darwin' };
  const hostCalls = [], viewerCalls = [], viewerSetAudioCalls = [];
  let viewerUpdates = 0;

  const hostNative = Object.assign(opts => {
    hostCalls.push(opts);
    return {
      stop() {},
      ...(opts.directTls ? { directTls: true, directPort: 53111 } : {}),
    };
  }, { audioHost: hostAudio, audioViewer: false, directTls, directTlsHost: directTls, localCursor: true });

  const viewerNative = Object.assign(opts => {
    viewerCalls.push(opts);
    return {
      stop() {},
      loginVisible: () => true,
      setAudio(enabled, volume) { viewerSetAudioCalls.push([enabled, volume]); return true; },
      ...(opts.directTls ? { directTls: true } : {}),
    };
  }, { audioHost: true, audioViewer: viewerAudio, directTls, directTlsViewer: directTls, localCursor: true, trialLib: {} });

  const hostState = { enabled: true, devices: [] };
  const viewerState = { enabled: false, devices: [] };
  const hostLink = makeMockLink({ nativeAudio: false, loginRequired, directMaterial: directTls ? () => makeMaterial() : undefined });
  const viewerLink = makeMockLink({ nativeAudio: linkNativeAudio, loginRequired, directMaterial: directTls ? () => makeMaterial() : undefined });
  const nextLink = makeMockLink({ nativeAudio: linkNativeAudio, loginRequired: false, directMaterial: directTls ? () => makeMaterial() : undefined });

  const hostCtrl = new Controller({
    pairing: { trusted: () => [peer] },
    isLocal: () => true,
    native: hostNative,
    state: hostState,
    emit() {},
    update() {},
    async prepare() {
      return {
        input: { handle: () => true, releaseAll: () => true },
        display: { id: 1, bounds: { width: 1920, height: 1080 }, scaleFactor: 2, displayFrequency: 60 },
        virtual: false,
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
    update() { viewerUpdates++; },
    async prepare() { throw Error('unexpected'); },
    onEnd() {},
    onPair() {},
    trialAllowed: () => true,
  });

  return {
    hostCtrl, viewerCtrl, hostLink, viewerLink, nextLink,
    hostState, viewerState, hostCalls, viewerCalls, viewerSetAudioCalls,
    getViewerUpdates: () => viewerUpdates,
  };
}

test('Controller negotiates audio end-to-end, handles opt-out/incapable peers, login/trial, and setAudio', async t => {
  const req = { width: 2560, height: 1600, fps: 60, cursorMode: 'local' };

  // 1. Both sides capable -> audio negotiated top-level (never inside settings), viewer state + setAudio work.
  {
    const fx = makeControllerPair({ viewerAudio: true, hostAudio: true, linkNativeAudio: true });
    try {
      fx.hostCtrl.incoming(fx.hostLink, '192.168.0.110');
      fx.viewerCtrl.connect('192.168.0.104', 49762, req);
      fx.hostLink.emit('ready');
      fx.viewerLink.emit('ready');

      const startMsg = fx.viewerLink.sent.find(m => m.type === 'start');
      assert.equal(startMsg.audio, true);
      assert.equal(Object.hasOwn(startMsg.settings, 'audio'), false, 'audio must NEVER be inside start.settings');

      fx.hostLink.emit('message', startMsg);
      await drain();
      await drain();

      const readyMsg = fx.hostLink.sent.find(m => m.type === 'videoReady');
      assert.equal(readyMsg.audio, true);
      assert.equal(fx.hostCalls[0].audio, true);

      fx.viewerLink.emit('message', readyMsg);
      assert.equal(fx.viewerCalls[0].audio, true);
      assert.equal(fx.viewerState.session.video.audio, true);
      assert.equal(fx.viewerState.session.audioMuted, false);
      assert.equal(fx.viewerState.session.audioVolume, 1);

      // Before streaming phase, setAudio is ignored.
      const sid = fx.viewerState.session.id;
      fx.viewerCtrl.command(sid, 'setAudio', { enabled: false });
      assert.equal(fx.viewerSetAudioCalls.length, 0);

      // Enter streaming -> mute, change volume, mute again preserving volume, reject invalid payloads.
      fx.viewerCalls[0].onReady();
      assert.equal(fx.viewerState.session.phase, 'streaming');

      const updatesBefore = fx.getViewerUpdates();
      fx.viewerCtrl.command(sid, 'setAudio', { enabled: false });
      assert.deepEqual(fx.viewerSetAudioCalls.at(-1), [false, 1]);
      assert.equal(fx.viewerState.session.audioMuted, true);
      assert.equal(fx.viewerState.session.audioVolume, 1);
      assert.ok(fx.getViewerUpdates() > updatesBefore);

      fx.viewerCtrl.command(sid, 'setAudio', { enabled: true, volume: 0.45 });
      assert.deepEqual(fx.viewerSetAudioCalls.at(-1), [true, 0.45]);
      assert.equal(fx.viewerState.session.audioMuted, false);
      assert.equal(fx.viewerState.session.audioVolume, 0.45);

      fx.viewerCtrl.command(sid, 'setAudio', { enabled: false });
      assert.deepEqual(fx.viewerSetAudioCalls.at(-1), [false, 0.45]);
      assert.equal(fx.viewerState.session.audioMuted, true);
      assert.equal(fx.viewerState.session.audioVolume, 0.45);

      // Reject malformed setAudio payloads.
      const countBefore = fx.viewerSetAudioCalls.length;
      for (const bad of [
        null, undefined, [], { enabled: 'no' }, { enabled: true, volume: -0.1 },
        { enabled: true, volume: 1.01 }, { enabled: true, volume: NaN }, { enabled: true, volume: '0.5' },
      ]) {
        fx.viewerCtrl.command(sid, 'setAudio', bad);
      }
      fx.viewerCtrl.command('wrong-id', 'setAudio', { enabled: true });
      assert.equal(fx.viewerSetAudioCalls.length, countBefore);
    } finally {
      fx.hostCtrl.stop();
      fx.viewerCtrl.stop();
    }
  }

  // 2. Host lacks audioHost even when link advertised audio -> host omits videoReady.audio, viewer stays non-audio gracefully.
  {
    const fx = makeControllerPair({ viewerAudio: true, hostAudio: false, linkNativeAudio: true });
    try {
      fx.hostCtrl.incoming(fx.hostLink, '192.168.0.110');
      fx.viewerCtrl.connect('192.168.0.104', 49762, req);
      fx.hostLink.emit('ready');
      fx.viewerLink.emit('ready');
      const startMsg = fx.viewerLink.sent.find(m => m.type === 'start');
      assert.equal(startMsg.audio, true);
      fx.hostLink.emit('message', startMsg);
      await drain();
      await drain();
      const readyMsg = fx.hostLink.sent.find(m => m.type === 'videoReady');
      assert.equal(readyMsg.audio, undefined);
      assert.equal(fx.hostCalls[0].audio, undefined);
      fx.viewerLink.emit('message', readyMsg);
      assert.equal(fx.viewerCalls[0].audio, undefined);
      assert.equal(Boolean(fx.viewerState.session.video.audio), false);
      fx.viewerCalls[0].onReady();
      fx.viewerCtrl.command(fx.viewerState.session.id, 'setAudio', { enabled: false });
      assert.equal(fx.viewerSetAudioCalls.length, 0);
    } finally {
      fx.hostCtrl.stop();
      fx.viewerCtrl.stop();
    }
  }

  // 3. Old host (link.nativeAudio === false) or incapable viewer (audioViewer === false) -> viewer omits start.audio.
  for (const combo of [{ viewerAudio: true, linkNativeAudio: false }, { viewerAudio: false, linkNativeAudio: true }]) {
    const fx = makeControllerPair({ ...combo, hostAudio: true });
    try {
      fx.viewerCtrl.connect('192.168.0.104', 49762, req);
      fx.viewerLink.emit('ready');
      const startMsg = fx.viewerLink.sent.find(m => m.type === 'start');
      assert.equal(Object.hasOwn(startMsg, 'audio'), false);
      assert.equal(Object.hasOwn(startMsg.settings, 'audio'), false);
    } finally {
      fx.viewerCtrl.stop();
    }
  }

  // 4. User opt-out (audio: false) -> omitted from start and start.settings; invalid audio type throws.
  {
    assert.throws(() => quality({ ...req, audio: 'no' }, true), /音频传输/);
    assert.throws(() => quality({ ...req, audio: 1 }, true), /音频传输/);
    assert.deepEqual(quality({ ...req, audio: false }, true), req);

    const fx = makeControllerPair({ viewerAudio: true, hostAudio: true, linkNativeAudio: true });
    try {
      fx.viewerCtrl.connect('192.168.0.104', 49762, { ...req, audio: false });
      fx.viewerLink.emit('ready');
      const startMsg = fx.viewerLink.sent.find(m => m.type === 'start');
      assert.equal(Object.hasOwn(startMsg, 'audio'), false);
      assert.equal(Object.hasOwn(startMsg.settings, 'audio'), false);
    } finally {
      fx.viewerCtrl.stop();
    }
  }

  // 5. Strict validation rejects unsolicited videoReady.audio, settings.audio, and audio on login/trial.
  {
    const fx = makeControllerPair({ viewerAudio: false, linkNativeAudio: false });
    fx.viewerCtrl.connect('192.168.0.104', 49762, req);
    fx.viewerLink.emit('ready');
    fx.viewerLink.emit('message', {
      type: 'videoReady',
      format: { width: 2560, height: 1600, fps: 60, kbps: 60000, codec: 'H265' },
      audio: true,
    });
    assert.match(fx.viewerLink.closed || '', /音频传输/);
  }
  {
    const fx = makeControllerPair({ hostAudio: true, loginRequired: true });
    fx.hostCtrl.incoming(fx.hostLink, '192.168.0.110');
    fx.hostLink.emit('ready');
    fx.hostLink.emit('message', {
      type: 'start', video: 'metal', authentication: true, audio: true,
      settings: { width: 1920, height: 1080, fps: 30 },
    });
    assert.match(fx.hostLink.closed || '', /音频传输/);
  }
  {
    const fx = makeControllerPair({ hostAudio: true });
    fx.hostCtrl.incoming(fx.hostLink, '192.168.0.110');
    fx.hostLink.emit('ready');
    fx.hostLink.emit('message', {
      type: 'start', video: 'metal',
      settings: { width: 1920, height: 1080, fps: 60, audio: true },
    });
    assert.match(fx.hostLink.closed || '', /音频传输/);
  }
  {
    const fx = makeControllerPair({ hostAudio: true });
    fx.hostCtrl.incoming(fx.hostLink, '192.168.0.110');
    fx.hostLink.emit('ready');
    fx.hostLink.emit('message', {
      type: 'start', video: 'metal', trial: 'pilot', audio: true,
      settings: { width: 3840, height: 2160, fps: 120, virtual: true, cursorMode: 'local' },
    });
    assert.match(fx.hostLink.closed || '', /音频传输/);
  }

  // 6. Login session never sends audio: true; after handoff, desktop reconnect honors audio preference (including opt-out).
  {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const fx = makeControllerPair({ viewerAudio: true, linkNativeAudio: true, loginRequired: true, directTls: false });
    try {
      fx.viewerCtrl.connect('192.168.0.104', 49762, { ...req, audio: false });
      fx.viewerLink.emit('ready');
      fx.viewerCtrl.command(fx.viewerState.session.id, 'openLogin');
      assert.equal(Object.hasOwn(fx.viewerLink.sent[0], 'audio'), false);
      fx.viewerLink.emit('message', {
        type: 'videoReady', authentication: true,
        format: { width: 1920, height: 1080, fps: 30, kbps: 40000, codec: 'H265' },
      });
      fx.viewerCalls[0].onReady();
      fx.viewerLink.emit('message', { type: 'consoleReady' });
      t.mock.timers.tick(450);
      fx.nextLink.emit('ready');
      assert.equal(Object.hasOwn(fx.nextLink.sent[0], 'audio'), false, 'audio: false opt-out persists across login handoff');
    } finally {
      fx.viewerCtrl.stop();
    }
  }
  {
    const fx = makeControllerPair({ viewerAudio: true, linkNativeAudio: true, loginRequired: true, directTls: false });
    try {
      fx.viewerCtrl.connect('192.168.0.104', 49762, req);
      fx.viewerLink.emit('ready');
      fx.viewerCtrl.command(fx.viewerState.session.id, 'openLogin');
      assert.equal(Object.hasOwn(fx.viewerLink.sent[0], 'audio'), false);
      fx.viewerLink.emit('message', {
        type: 'videoReady', authentication: true,
        format: { width: 1920, height: 1080, fps: 30, kbps: 40000, codec: 'H265' },
      });
      fx.viewerCalls[0].onReady();
      fx.viewerLink.emit('message', { type: 'consoleReady' });
      t.mock.timers.tick(450);
      fx.nextLink.emit('ready');
      assert.equal(fx.nextLink.sent[0].audio, true, 'default audio ON is negotiated after login handoff');
    } finally {
      fx.viewerCtrl.stop();
    }
  }
});

test('preload.cjs validates setAudio id, enabled boolean, and optional finite volume in [0, 1]', () => {
  const sent = [];
  const context = {
    document: { hasFocus: () => true, hidden: false },
    navigator: { userActivation: { isActive: true } },
    require(name) {
      assert.equal(name, 'electron');
      return {
        contextBridge: { exposeInMainWorld(key, api) { context[key] = api; } },
        ipcRenderer: { send(...args) { sent.push(args); } },
      };
    },
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../src/main/preload.cjs'), 'utf8'), context);
  const { command } = context.uni;

  // Reject malformed payloads & ids.
  for (const [payload, id] of [
    [{ enabled: false }, undefined],
    [{ enabled: false }, ''],
    [{ enabled: false }, 42],
    [null, 'sess-1'],
    [undefined, 'sess-1'],
    [[], 'sess-1'],
    [{ enabled: 'false' }, 'sess-1'],
    [{ enabled: 1 }, 'sess-1'],
    [{ enabled: true, volume: -0.01 }, 'sess-1'],
    [{ enabled: true, volume: 1.01 }, 'sess-1'],
    [{ enabled: true, volume: NaN }, 'sess-1'],
    [{ enabled: true, volume: Infinity }, 'sess-1'],
    [{ enabled: true, volume: '0.5' }, 'sess-1'],
    [{ enabled: true, volume: null }, 'sess-1'],
  ]) {
    command('setAudio', payload, id);
  }
  assert.deepEqual(sent, []);

  // Accept valid payloads.
  command('setAudio', { enabled: false }, 'sess-1');
  command('setAudio', { enabled: true }, 'sess-1');
  command('setAudio', { enabled: true, volume: 0 }, 'sess-1');
  command('setAudio', { enabled: true, volume: 0.5 }, 'sess-1');
  command('setAudio', { enabled: true, volume: 1 }, 'sess-1');
  assert.deepEqual(sent, [
    ['uni:cmd', 'setAudio', { enabled: false }, 'sess-1'],
    ['uni:cmd', 'setAudio', { enabled: true }, 'sess-1'],
    ['uni:cmd', 'setAudio', { enabled: true, volume: 0 }, 'sess-1'],
    ['uni:cmd', 'setAudio', { enabled: true, volume: 0.5 }, 'sess-1'],
    ['uni:cmd', 'setAudio', { enabled: true, volume: 1 }, 'sess-1'],
  ]);
});

test('app.cjs passes nativeAudio capability to pairing and exposes viewer nativeAudio on state', () => {
  const src = fs.readFileSync(appMainPath, 'utf8');
  assert.match(src, /nativeAudio:\s*native\?\.audioHost\s*===\s*true/);
  assert.match(src, /nativeAudio:\s*native\?\.audioViewer\s*===\s*true/);
});

test('metrics.cjs and history.mjs validate, isolate, and serialize host and viewer audio metrics', async () => {
  const hostAudio = { audioHostActive: true, audioSendPps: 99.5, audioSendDropped: 2 };
  const viewerAudio = { audioActive: true, audioRcvPps: 100.2, audioBufMs: 18.4, audioUnderruns: 1, audioOverruns: 0 };

  assert.ok(HOST_STATS_KEYS.includes('audioHostActive'));
  assert.ok(HOST_STATS_KEYS.includes('audioSendPps'));
  assert.ok(HOST_STATS_KEYS.includes('audioSendDropped'));
  for (const key of Object.keys(viewerAudio)) {
    assert.equal(HOST_STATS_KEYS.includes(key), false, `${key} must not be in HOST_STATS_KEYS`);
    assert.ok(METRIC_KEYS.includes(key), `${key} must be in METRIC_KEYS`);
  }

  // Host stats sanitize cleanly and never read viewer audio getters.
  const hostPayload = { ...hostAudio };
  for (const key of Object.keys(viewerAudio)) {
    Object.defineProperty(hostPayload, key, {
      enumerable: true,
      get() { assert.fail(`host report must never read viewer key ${key}`); },
    });
  }
  const cleanHost = sanitizeHostStats(hostPayload);
  assert.equal(cleanHost.audioHostActive, true);
  assert.equal(cleanHost.audioSendPps, 99.5);
  assert.equal(cleanHost.audioSendDropped, 2);
  assert.equal(sanitizeHostStats(viewerAudio), null);

  // Reject malformed host audio values.
  for (const bad of [
    { audioHostActive: 1 }, { audioHostActive: 'true' },
    { audioSendPps: -1 }, { audioSendPps: 2001 }, { audioSendPps: NaN },
    { audioSendDropped: -1 }, { audioSendDropped: 1.5 }, { audioSendDropped: 65536 },
  ]) {
    assert.equal(sanitizeHostStats(bad), null);
  }

  // sanitizeMetrics accepts host + viewer audio on metal and d3d11, rejects on webrtc/missing or out-of-bounds.
  for (const transport of ['metal', 'd3d11']) {
    const clean = sanitizeMetrics({ transport, ...hostAudio, ...viewerAudio });
    assert.equal(clean.audioHostActive, true);
    assert.equal(clean.audioSendPps, 99.5);
    assert.equal(clean.audioSendDropped, 2);
    assert.equal(clean.audioActive, true);
    assert.equal(clean.audioRcvPps, 100.2);
    assert.equal(clean.audioBufMs, 18.4);
    assert.equal(clean.audioUnderruns, 1);
    assert.equal(clean.audioOverruns, 0);
  }
  for (const key of [...Object.keys(hostAudio), ...Object.keys(viewerAudio)]) {
    const val = key in hostAudio ? hostAudio[key] : viewerAudio[key];
    assert.equal(sanitizeMetrics({ transport: 'webrtc', [key]: val }), null, `${key} rejected on webrtc`);
    assert.equal(sanitizeMetrics({ [key]: val }), null, `${key} rejected without transport`);
  }
  for (const bad of [
    { audioActive: 1 }, { audioRcvPps: 2001 }, { audioBufMs: 60001 },
    { audioUnderruns: 0.5 }, { audioOverruns: 65536 }, { audioUnderruns: -1 },
  ]) {
    assert.equal(sanitizeMetrics({ transport: 'metal', ...bad }), null);
  }

  // CSV export includes all 8 audio columns in append-only order at the end.
  const csv = serializeCsv([{ elapsedMs: 1000, transport: 'metal', ...hostAudio, ...viewerAudio }]);
  const [header, row] = csv.trimEnd().split('\r\n');
  const cols = header.split(',');
  const cells = row.split(',');
  assert.deepEqual(cols.slice(-8), [
    'audioHostActive', 'audioSendPps', 'audioSendDropped',
    'audioActive', 'audioRcvPps', 'audioBufMs', 'audioUnderruns', 'audioOverruns',
  ]);
  assert.deepEqual(cells.slice(-8), ['true', '99.5', '2', 'true', '100.2', '18.4', '1', '0']);

  // history.mjs merges host audio fields and NEVER lets host stats overwrite viewer audio fields.
  const { createHistory } = await import('../src/renderer/history.mjs');
  let t = 0;
  const h = createHistory(() => t);
  let spoofReads = 0;
  const hostReport = { hostSampleId: 1, hostIntervalMs: 1000, ...hostAudio };
  for (const key of Object.keys(viewerAudio)) {
    Object.defineProperty(hostReport, key, {
      enumerable: true,
      get() { spoofReads++; return 999; },
    });
  }
  t = 950;
  h.host(hostReport);
  t = 1000;
  const merged = h.push({ transport: 'metal', intervalMs: 1000, ...viewerAudio });
  assert.equal(spoofReads, 0, 'history.host() must skip viewer audio keys without touching getters');
  assert.equal(merged.audioHostActive, true);
  assert.equal(merged.audioSendPps, 99.5);
  assert.equal(merged.audioSendDropped, 2);
  assert.equal(merged.audioActive, true);
  assert.equal(merged.audioRcvPps, 100.2);
  assert.equal(merged.audioBufMs, 18.4);
  assert.equal(merged.audioUnderruns, 1);
  assert.equal(merged.audioOverruns, 0);
});

test('performance.mjs FLOW_FIELDS includes 4 audio readouts and hud-canvas.mjs preserves collapsed height', async t => {
  const { createPerformancePanel } = await import('../src/renderer/performance.mjs');
  const { createHudCanvasRenderer } = await import('../src/renderer/hud-canvas.mjs');

  class Node extends EventTarget {
    children = [];
    attributes = {};
    dataset = {};
    style = {};
    classList = Object.assign(new Set(), {
      remove(n) { this.delete(n); },
      contains(n) { return this.has(n); },
      toggle(n, on) {
        const next = on === undefined ? !this.has(n) : Boolean(on);
        if (next) this.add(n); else this.delete(n);
        return next;
      }
    });
    constructor(tag = 'div') { super(); this.tagName = tag.toUpperCase(); this.textContent = ''; }
    append(...items) { this.children.push(...items); }
    replaceChildren(...items) { this.children = items; }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    getAttribute(k) { return this.attributes[k] ?? null; }
    focus() {}
    closest() { return null; }
    getBoundingClientRect() { return { x: 0, y: 0, left: 0, top: 0, width: 440, height: 720 }; }
  }

  const hud = new Node('section');
  hud.id = 'perf-hud';
  hud.hidden = true;
  const toggleBtn = new Node('button');
  toggleBtn.id = 'perf-toggle';
  const video = new Node('video');
  const saved = { document: global.document, window: global.window };
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete global[k]; else global[k] = v;
  });
  global.document = Object.assign(new EventTarget(), {
    activeElement: null,
    getElementById: id => id === 'perf-hud' ? hud : id === 'perf-toggle' ? toggleBtn : null,
    createElement: tag => new Node(tag),
    createElementNS: (_ns, tag) => new Node(tag),
  });
  global.window = new EventTarget();

  const panel = createPerformancePanel({ video });
  panel.setTarget({ width: 2560, height: 1600, fps: 60 }, true);
  panel.toggle(true);
  panel.push({
    transport: 'metal', elapsedMs: 1000, intervalMs: 1000, width: 2560, height: 1600,
    presentFps: 60, mbps: 25, rtt: 2.1, frames: 60,
    audioActive: true, audioRcvPps: 100, audioBufMs: 18.5, audioUnderruns: 2, audioOverruns: 0,
  });

  const snap = panel.getCanvasSnapshot();
  assert.equal(snap.flow.visible, true);
  assert.equal(snap.flow.open, false);
  const byKey = Object.fromEntries(snap.flow.cells.map(c => [c.key, c]));
  assert.equal(snap.flow.cells.length, 24);
  assert.equal(byKey.audioRcvPps.val, '100.0 pps');
  assert.equal(byKey.audioRcvPps.tone, '');
  assert.equal(byKey.audioBufMs.val, '18.5 ms');
  assert.equal(byKey.audioBufMs.tone, '');
  assert.equal(byKey.audioUnderruns.val, '2');
  assert.equal(byKey.audioUnderruns.tone, 'warn');
  assert.equal(byKey.audioOverruns.val, '0');
  assert.equal(byKey.audioOverruns.tone, '');

  // Verify CPU canvas renderer draws both collapsed and expanded flow cleanly.
  const drawTexts = [];
  const ctx = {
    clearRect() {}, save() {}, restore() {}, beginPath() {}, closePath() {},
    moveTo() {}, lineTo() {}, arc() {}, arcTo() {}, rect() {}, clip() {},
    fill() {}, stroke() {}, fillRect() {}, setLineDash() {}, setTransform() {},
    createLinearGradient: () => ({ addColorStop() {} }),
    measureText: s => ({ width: String(s || '').length * 6 }),
    fillText(text) { drawTexts.push(String(text)); },
    getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
  };
  const renderer = createHudCanvasRenderer({
    createCanvas: () => ({ width: 0, height: 0, getContext: () => ctx }),
  });

  const collapsedFrame = renderer.render(snap, { rect: [1060, 60, 440, 720], dpr: 2 });
  assert.ok(collapsedFrame);
  assert.equal(drawTexts.includes('100.0 pps'), false, 'collapsed flow hides audio cells');

  drawTexts.length = 0;
  const expandedSnap = { ...snap, flow: { ...snap.flow, open: true } };
  const expandedFrame = renderer.render(expandedSnap, { rect: [1060, 60, 440, 720], dpr: 2 });
  assert.ok(expandedFrame);
  assert.equal(drawTexts.includes('100.0 pps'), true);
  assert.equal(drawTexts.includes('18.5 ms'), true);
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
    }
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
  const root = new MockControl();
  const body = new MockControl();
  const saved = { document: global.document, window: global.window, Option: global.Option };
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete global[k]; else global[k] = v;
  });
  global.document = Object.assign(new EventTarget(), {
    documentElement: root,
    body,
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
    setAudio: (...args) => calls.push(['setAudio', ...args]),
    fullscreen: (...args) => calls.push(['fullscreen', ...args]),
    stop: () => calls.push(['stop']),
    refresh: () => calls.push(['refresh']),
    ...actions,
  });
  return { ui, get, calls, storageData };
}

test('index.html and style.css define audio SVG icons, checkbox, toolbar toggle order, and muted tint', () => {
  const html = fs.readFileSync(indexPath, 'utf8');
  const css = fs.readFileSync(stylePath, 'utf8');
  assert.match(html, /<symbol id="i-volume" viewBox="0 0 24 24">/);
  assert.match(html, /<symbol id="i-volume-off" viewBox="0 0 24 24">/);
  assert.match(html, /id="audio-stream-choice"/);
  assert.match(html, /id="audio-stream" checked/);
  assert.match(html, /同步传输声音/);
  const audioIdx = html.indexOf('id="audio-toggle"');
  const perfIdx = html.indexOf('id="perf-toggle"');
  assert.ok(audioIdx > 0 && perfIdx > audioIdx, '#audio-toggle must sit immediately before #perf-toggle');
  assert.match(css, /\.bar \.square\.muted\s*\{[^}]*#fca5a5/);
});

test('ui.mjs omits audio from quality() by default, persists uni-remote.audio, and updates #advanced-summary', async t => {
  const store = new Map();
  const baseState = {
    name: 'Host', platform: 'darwin', version: '0.5.1', port: 49762,
    nativeVideo: true, nativeAudio: true, addresses: ['192.168.0.10'],
    devices: [{ id: 'a'.repeat(64), name: 'Peer', platform: 'win32', host: '192.168.0.20', port: 49762 }],
    trusted: [], permissions: { screen: true, input: true }, canPost: true, session: null, error: '',
  };

  const first = await setupUiFixture(t, { storageData: store });
  first.ui.render(baseState);
  assert.equal(first.get('audio-stream-choice').hidden, false);
  assert.equal(first.get('audio-stream').checked, true);
  assert.equal(first.get('advanced-summary').textContent, '2帧');

  // Default (checked) MUST omit `audio` from quality().
  first.get('host').value = '192.168.0.20';
  first.get('manual').onsubmit({ preventDefault() {} });
  assert.deepEqual(first.calls[0], ['connect', '192.168.0.20', 49762, {
    width: 2560, height: 1600, fps: 60, cursorMode: 'local',
  }]);
  assert.equal('audio' in first.calls[0][3], false);

  // Unchecking emits audio: false, persists '0', and adds '· 静音' to #advanced-summary.
  first.get('audio-stream').checked = false;
  first.get('audio-stream').onchange();
  assert.equal(store.get('uni-remote.audio'), '0');
  assert.equal(first.get('advanced-summary').textContent, '2帧 · 静音');
  first.get('manual').onsubmit({ preventDefault() {} });
  assert.deepEqual(first.calls[1], ['connect', '192.168.0.20', 49762, {
    width: 2560, height: 1600, fps: 60, cursorMode: 'local', audio: false,
  }]);

  // When nativeAudio is false, checkbox row hides and summary stays clean ('2帧').
  first.ui.render({ ...baseState, nativeAudio: false });
  assert.equal(first.get('audio-stream-choice').hidden, true);
  assert.equal(first.get('advanced-summary').textContent, '2帧');

  // Reloading restores saved '0' from localStorage.
  const second = await setupUiFixture(t, { storageData: store });
  second.ui.render(baseState);
  assert.equal(second.get('audio-stream').checked, false);
  assert.equal(second.get('advanced-summary').textContent, '2帧 · 静音');

  // Minimal-DOM unit tests missing audio elements work cleanly without throwing.
  const minimal = await setupUiFixture(t, {
    omitIds: ['audio-stream-choice', 'audio-stream', 'audio-toggle', 'audio-icon'],
  });
  minimal.ui.render(baseState);
  minimal.get('host').value = '192.168.0.20';
  minimal.get('manual').onsubmit({ preventDefault() {} });
  assert.equal('audio' in minimal.calls[0][3], false);
});

test('ui.mjs #audio-toggle visibility, viewerOnly+session allowlists, mute state, and fullscreen focus safety', async t => {
  const { ui, get, calls } = await setupUiFixture(t);
  const peer = { id: 'a'.repeat(64), name: 'WinHost', platform: 'win32' };
  const base = {
    name: 'MacViewer', platform: 'darwin', version: '0.5.1', port: 49762,
    nativeVideo: true, nativeAudio: true, viewerProfile: true, addresses: ['192.168.0.10'],
    devices: [], trusted: [peer], permissions: { screen: true, input: true }, canPost: true, error: '',
  };

  // Hidden on non-audio session, login session, and trial session.
  for (const session of [
    null,
    { id: 's1', role: 'viewer', phase: 'streaming', peer, video: { width: 2560, height: 1600, fps: 60 } },
    { id: 's2', role: 'viewer', phase: 'streaming', authentication: true, peer, video: { width: 1920, height: 1080, fps: 30, audio: true } },
    { id: 's3', role: 'viewer', phase: 'streaming', trial: { trial: 1, total: 4, phase: 1, fps: 120 }, peer, video: { width: 3840, height: 2160, fps: 120, audio: true } },
    { id: 's4', role: 'host', phase: 'streaming', peer, video: { width: 2560, height: 1600, fps: 60, audio: true } },
  ]) {
    ui.render({ ...base, session });
    assert.equal(get('audio-toggle').hidden, true);
    assert.equal(get('audio-toggle').disabled, true);
  }

  // Visible on active desktop audio viewer session (including viewerProfile=true!).
  const audioSession = {
    id: 's5', role: 'viewer', phase: 'streaming', peer,
    video: { width: 2560, height: 1600, fps: 60, audio: true },
    audioMuted: false, audioVolume: 1,
  };
  ui.render({ ...base, session: audioSession });
  const btn = get('audio-toggle');
  const icon = get('audio-icon');
  const video = get('remote-video');
  assert.equal(btn.hidden, false);
  assert.equal(btn.disabled, false);
  assert.equal(btn.getAttribute('aria-pressed'), 'false');
  assert.equal(btn.classList.contains('muted'), false);
  assert.equal(icon.getAttribute('href'), '#i-volume');

  // mousedown prevents default & stops propagation so fullscreen .bar never latches focus.
  let prevented = false, stopped = false;
  const md = new Event('mousedown', { cancelable: true, bubbles: true });
  md.preventDefault = () => { prevented = true; };
  md.stopPropagation = () => { stopped = true; };
  btn.dispatchEvent(md);
  assert.equal(prevented, true);
  assert.equal(stopped, true);

  // Clicking toggles mute (calls setAudio(false)) and restores focus to #remote-video!
  global.document.activeElement = btn;
  btn.onclick();
  assert.deepEqual(calls, [['setAudio', false]]);
  assert.equal(global.document.activeElement, video, 'click must restore focus to #remote-video');

  // Render muted state -> icon switches to #i-volume-off, .muted added, next click unmutes.
  ui.render({ ...base, session: { ...audioSession, audioMuted: true } });
  assert.equal(btn.getAttribute('aria-pressed'), 'true');
  assert.equal(btn.classList.contains('muted'), true);
  assert.equal(icon.getAttribute('href'), '#i-volume-off');
  assert.equal(btn.title, '取消静音');

  btn.onclick();
  assert.deepEqual(calls, [['setAudio', false], ['setAudio', true]]);
  assert.equal(global.document.activeElement, video);
});

test('bootApp wires #audio-toggle -> setAudio IPC and keeps fullscreen Direct-to-Display bar auto-hide intact', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { bootApp } = await import('../src/renderer/app.mjs');
  const html = fs.readFileSync(indexPath, 'utf8');
  const nodes = Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map(m => {
    const n = new MockControl();
    n.id = m[1];
    return [m[1], n];
  }));
  const bar = new MockControl();
  bar.append(nodes['audio-toggle']);
  const stage = nodes.stage;
  stage.style = { setProperty() {}, removeProperty() {} };
  stage.querySelector = sel => sel === '.bar' ? bar : new MockControl();
  nodes['perf-hud'].hidden = true;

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
  const win = Object.assign(new EventTarget(), {
    screen: { height: 982 }, innerHeight: 949, innerWidth: 1512,
    localStorage: { getItem: () => null, setItem() {} },
    uni: {
      command: (action, payload, id) => commands.push([action, payload, id]),
      listen: fn => { listener = fn; },
    },
  });
  global.window = win;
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
  const session = {
    id: 'sess-audio-1', role: 'viewer', phase: 'streaming', peer,
    video: { width: 2560, height: 1600, fps: 60, audio: true },
    audioMuted: false, audioVolume: 1,
  };
  const baseState = {
    name: 'Mac', platform: 'darwin', version: '0.5.1', port: 49762,
    nativeVideo: true, nativeAudio: true, fullscreen: true,
    addresses: ['192.168.0.10'], devices: [], trusted: [peer],
    permissions: { screen: true, input: true }, canPost: true, session, error: '',
  };
  listener('state', baseState);
  assert.equal(app.fullscreenBar.isActive(), true);
  assert.equal(app.fullscreenBar.isRevealed(), false);

  // Reveal fullscreen .bar by moving pointer to top edge, click #audio-toggle, then move pointer away.
  const move = (clientY) => {
    const e = new Event('pointermove');
    e.clientY = clientY;
    e.buttons = 0;
    return e;
  };
  win.dispatchEvent(move(1));
  assert.equal(app.fullscreenBar.isRevealed(), true);

  nodes['audio-toggle'].onclick();
  assert.deepEqual(commands.filter(([a]) => a === 'setAudio'), [
    ['setAudio', { enabled: false }, 'sess-audio-1'],
  ]);
  assert.equal(global.document.activeElement, nodes['remote-video']);

  // State update reflecting audioMuted: true does not break fullscreenBar active state.
  listener('state', { ...baseState, session: { ...session, audioMuted: true } });
  assert.equal(app.fullscreenBar.isActive(), true);
  assert.equal(nodes['audio-toggle'].classList.contains('muted'), true);

  // Moving pointer below bar auto-hides .bar cleanly back to Direct-to-Display!
  win.dispatchEvent(move(300));
  t.mock.timers.tick(500);
  assert.equal(app.fullscreenBar.isRevealed(), false);
});
