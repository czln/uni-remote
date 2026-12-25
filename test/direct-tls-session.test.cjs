'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');

const { Controller } = require('../src/main/session.cjs');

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

function makeLink({ directMaterial, loginRequired = false } = {}) {
  const link = new EventEmitter();
  link.sent = [];
  link.openVideoCalls = 0;
  link.ready = true;
  link.nativeVideo = true;
  link.lockScreen = true;
  link.independentDisplay = true;
  link.trustedReconnect = true;
  link.loginRequired = loginRequired;
  link.firstLogin = false;
  link.peerId = 'a'.repeat(64);
  link.peer = { id: link.peerId, name: 'Peer', platform: 'darwin' };
  link.send = msg => { link.sent.push(msg); return true; };
  link.close = reason => { link.ready = false; link.closed = reason; link.emit('close', reason); };
  link.openVideo = cb => { link.openVideoCalls++; link.videoCb = cb; return true; };
  if (directMaterial !== undefined) {
    link.directMediaMaterial = () => typeof directMaterial === 'function' ? directMaterial() : directMaterial;
  }
  return link;
}

function loadNativeVideoFixture({ directSupported = true, boundPort = 51234 } = {}) {
  const calls = [];
  const fakeLib = {
    func(sig) {
      const m = sig.match(/\b(ur_\w+)\(/);
      const name = m[1];
      if (!directSupported && (name === 'ur_open_direct_host' || name === 'ur_open_direct_viewer')) {
        throw Error('missing symbol');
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
  const req = id => (id === 'koffi' ? { load: () => fakeLib } : Module.createRequire(file)(id));
  new Function('exports', 'require', 'module', '__filename', '__dirname', code)(
    mod.exports, req, mod, file, path.dirname(file),
  );
  const win = { getNativeWindowHandle: () => Buffer.alloc(8, 1) };
  return { launch: mod.exports.loadVideo('fixture', win, 1), calls };
}

test('native-video directTls binds host/viewer without socketpair and zeroes rawKey & proof', () => {
  const { launch, calls } = loadNativeVideoFixture({ directSupported: true, boundPort: 54321 });
  assert.equal(launch.directTls, true);

  const hostMat = makeMaterial('192.168.0.104', '192.168.0.110');
  const host = launch({
    role: 'host',
    format: { width: 3840, height: 2160, fps: 120, kbps: 100000, codec: 'H265' },
    displayId: 1,
    sourceHz: 120,
    directTls: hostMat,
    authentication: false,
    onReady() {},
    onSample() {},
    onError() {},
  });
  assert.equal(host.directTls, true);
  assert.equal(host.directPort, 54321);
  assert.equal(hostMat.rawKey.every(b => b === 0), true, 'host rawKey must be zeroed');
  assert.equal(hostMat.proof.every(b => b === 0), true, 'host proof must be zeroed');
  host.stop();

  const viewerMat = makeMaterial('192.168.0.110', '192.168.0.104');
  const viewer = launch({
    role: 'viewer',
    format: { width: 3840, height: 2160, fps: 120, kbps: 100000, codec: 'H265' },
    directTls: viewerMat,
    directPort: 54321,
    authentication: false,
    onReady() {},
    onSample() {},
    onError() {},
  });
  assert.equal(viewer.directTls, true);
  assert.equal(viewerMat.rawKey.every(b => b === 0), true, 'viewer rawKey must be zeroed');
  assert.equal(viewerMat.proof.every(b => b === 0), true, 'viewer proof must be zeroed');
  viewer.stop();

  assert.equal(calls.some(([n]) => n === 'ur_open_direct_host'), true);
  assert.equal(calls.some(([n]) => n === 'ur_open_direct_viewer'), true);
});

test('native-video rejects directTls on login, trial, missing symbols, or bad port and still zeroes secrets', () => {
  const { launch } = loadNativeVideoFixture({ directSupported: true });
  const fmt = { width: 1920, height: 1080, fps: 30, kbps: 40000, codec: 'H265' };
  const mat1 = makeMaterial();
  assert.throws(() => launch({ role: 'host', format: fmt, displayId: 1, directTls: mat1, authentication: true, onReady() {}, onSample() {}, onError() {} }), /原生直连/);
  assert.equal(mat1.rawKey.every(b => b === 0), true);
  assert.equal(mat1.proof.every(b => b === 0), true);

  const mat2 = makeMaterial();
  assert.throws(() => launch({ role: 'viewer', format: fmt, directTls: mat2, directPort: 80, authentication: false, onReady() {}, onSample() {}, onError() {} }), /原生直连/);
  assert.equal(mat2.rawKey.every(b => b === 0), true);

  const legacy = loadNativeVideoFixture({ directSupported: false }).launch;
  assert.equal(legacy.directTls, false);
  const mat3 = makeMaterial();
  assert.throws(() => legacy({ role: 'host', format: fmt, displayId: 1, directTls: mat3, authentication: false, onReady() {}, onSample() {}, onError() {} }), /原生直连/);
  assert.equal(mat3.rawKey.every(b => b === 0), true);
});

test('Controller negotiates Direct TLS end-to-end without calling openVideo, and falls back when unsupported', async () => {
  const hostCalls = [];
  const viewerCalls = [];
  const makeNative = (calls, port) => {
    const fn = opts => {
      calls.push(opts);
      return { stop() {}, directTls: !!opts.directTls, ...(opts.role === 'host' && opts.directTls ? { directPort: port } : {}) };
    };
    fn.directTls = true;
    fn.localCursor = true;
    fn.latestFrame = true;
    fn.singleSlotEncoder = true;
    return fn;
  };

  const hostState = { enabled: true };
  const viewerState = { enabled: false };
  const peer = { id: 'a'.repeat(64), name: 'Peer', platform: 'darwin' };
  const hostCtrl = new Controller({
    pairing: { trusted: () => [peer] },
    isLocal: () => true,
    native: makeNative(hostCalls, 52123),
    state: hostState,
    emit() {},
    update() {},
    async prepare() {
      return {
        input: { handle: () => true, releaseAll: () => true },
        display: { id: 1, bounds: { width: 1920, height: 1080 }, scaleFactor: 2, displayFrequency: 120 },
        virtual: true,
      };
    },
    onEnd() {},
    onPair() {},
  });
  const viewerCtrl = new Controller({
    pairing: { trusted: () => [peer] },
    isLocal: () => true,
    native: makeNative(viewerCalls, 0),
    state: viewerState,
    emit() {},
    update() {},
    async prepare() { throw Error('unexpected'); },
    onEnd() {},
    onPair() {},
  });

  const hostLink = makeLink({ directMaterial: () => makeMaterial('192.168.0.104', '192.168.0.110') });
  const viewerLink = makeLink({ directMaterial: () => makeMaterial('192.168.0.110', '192.168.0.104') });

  hostCtrl.incoming(hostLink, '192.168.0.110');
  viewerCtrl.attach(viewerLink, 'viewer', '192.168.0.104', { width: 3840, height: 2160, fps: 120, virtual: true, cursorMode: 'local' }, 49762);
  hostLink.emit('ready');
  viewerLink.emit('ready');

  const startMsg = viewerLink.sent.find(m => m.type === 'start');
  assert.equal(startMsg.directTls, true);

  hostLink.emit('message', startMsg);
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));

  const readyMsg = hostLink.sent.find(m => m.type === 'videoReady');
  assert.equal(readyMsg.directPort, 52123);
  assert.equal(hostLink.openVideoCalls, 0, 'host must not open Node media TLS when Direct TLS succeeds');
  assert.equal(hostCalls.length, 1);
  assert.ok(hostCalls[0].directTls);

  viewerLink.emit('message', readyMsg);
  assert.equal(viewerLink.openVideoCalls, 0, 'viewer must not open Node media TLS when Direct TLS succeeds');
  assert.equal(viewerCalls.length, 1);
  assert.equal(viewerCalls[0].directPort, 52123);
  assert.equal(viewerState.session.video.directTls, true);

  hostCtrl.stop();
  viewerCtrl.stop();

  // Fallback when directMediaMaterial returns null (e.g., non-P256 or non-LAN)
  const fallbackLink = makeLink({ directMaterial: null });
  const fallbackHostCalls = [];
  const fallbackCtrl = new Controller({
    pairing: { trusted: () => [peer] },
    isLocal: () => true,
    native: makeNative(fallbackHostCalls, 52123),
    state: { enabled: true },
    emit() {},
    update() {},
    async prepare() {
      return {
        input: { handle: () => true, releaseAll: () => true },
        display: { id: 1, bounds: { width: 1920, height: 1080 }, scaleFactor: 2, displayFrequency: 120 },
        virtual: false,
      };
    },
    onEnd() {},
    onPair() {},
  });
  fallbackCtrl.incoming(fallbackLink, '192.168.0.110');
  fallbackLink.emit('ready');
  fallbackLink.emit('message', { type: 'start', video: 'metal', directTls: true, settings: { width: 1920, height: 1080, fps: 60 }, stats: true });
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  const fbReady = fallbackLink.sent.find(m => m.type === 'videoReady');
  assert.equal(fbReady.directPort, undefined);
  assert.equal(fallbackLink.openVideoCalls, 1, 'host falls back cleanly to Node media TLS');
  fallbackCtrl.stop();
});

test('Controller rejects unsolicited directPort and rejects directTls on login sessions', () => {
  const peer = { id: 'a'.repeat(64), name: 'Peer', platform: 'darwin' };
  const viewerLink = makeLink({ directMaterial: undefined });
  const viewerCtrl = new Controller({
    pairing: { trusted: () => [peer] },
    isLocal: () => true,
    native: Object.assign(() => ({ stop() {} }), { directTls: false }),
    state: { enabled: false },
    emit() {},
    update() {},
    async prepare() {},
    onEnd() {},
    onPair() {},
  });
  viewerCtrl.attach(viewerLink, 'viewer', '192.168.0.104', { width: 1920, height: 1080, fps: 60 }, 49762);
  viewerLink.emit('ready');
  viewerLink.emit('message', {
    type: 'videoReady',
    format: { width: 1920, height: 1080, fps: 60, kbps: 40000, codec: 'H265' },
    directPort: 50000,
  });
  assert.match(viewerLink.closed || '', /原生直连/);

  const loginHostLink = makeLink({ directMaterial: () => makeMaterial(), loginRequired: true });
  const loginCtrl = new Controller({
    pairing: { trusted: () => [peer] },
    isLocal: () => true,
    native: Object.assign(() => ({ stop() {} }), { directTls: true }),
    state: { enabled: true },
    emit() {},
    update() {},
    async prepare() {},
    onEnd() {},
    onPair() {},
  });
  loginCtrl.incoming(loginHostLink, '192.168.0.110');
  loginHostLink.emit('ready');
  loginHostLink.emit('message', {
    type: 'start',
    video: 'metal',
    authentication: true,
    directTls: true,
    settings: { width: 1920, height: 1080, fps: 30 },
  });
  assert.match(loginHostLink.closed || '', /原生直连/);
});
