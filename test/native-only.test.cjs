'use strict';

// Regression suite verifying Uni Remote is strictly native-only and
// hard-rejects every WebRTC / compatible-video fallback path.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { setImmediate: drain } = require('node:timers/promises');
const sessionMod = require('../src/main/session.cjs');

const root = path.resolve(__dirname, '..');
const peer = { id: 'a'.repeat(64), name: '测试 Mac', platform: 'darwin', host: '192.0.2.2', port: 49762 };
const desktop = { width: 3840, height: 2160, fps: 120 };
const sdp = ['v=0', 'o=- 100 1 IN IP4 127.0.0.1', 's=-', 't=0 0',
  'm=video 9 UDP/TLS/RTP/SAVPF 96', 'a=fingerprint:sha-256 ' + Array(32).fill('AB').join(':'), ''].join('\r\n');

function makeLink(overrides = {}) {
  return Object.assign(new EventEmitter(), {
    peer,
    peerId: peer.id,
    ready: true,
    loginRequired: false,
    trustedReconnect: true,
    nativeVideo: true,
    lockScreen: true,
    independentDisplay: true,
    sent: [],
    closed: [],
    send(msg) { this.sent.push(msg); return true; },
    openVideo(begin) { begin({}); return true; },
    close(reason) {
      this.closed.push(reason);
      this.ready = false;
      this.emit('close', reason);
    },
    ...overrides,
  });
}

function makeController(t, opts = {}) {
  const { link } = opts;
  const state = { enabled: true, devices: [], session: null, error: '' };
  const events = [];
  const prepared = [];
  const opens = [];
  const nativeFn = Object.hasOwn(opts, 'native')
    ? opts.native
    : options => { opens.push(options); return { stop() {}, layout() {}, sync() {} }; };
  const controller = new sessionMod.Controller({
    state,
    native: nativeFn,
    isLocal: () => true,
    update() {},
    emit(type, body) { events.push({ type, body }); },
    onPair() {},
    onEnd() {},
    pairing: { trusted: () => [peer], dial: () => link },
    prepare(...args) {
      prepared.push(args);
      return {
        display: { id: 7, bounds: { width: 1920, height: 1080 }, scaleFactor: 2, displayFrequency: 120 },
        input: { handle() {}, releaseAll() {} },
      };
    },
  });
  t.after(() => controller.stop());
  return { controller, state, events, prepared, opens };
}

test('removed WebRTC renderer modules do not exist', () => {
  assert.equal(fs.existsSync(path.join(root, 'src/renderer/media.mjs')), false);
  assert.equal(fs.existsSync(path.join(root, 'src/renderer/telemetry.mjs')), false);
});

test('main process removes WebRTC switches, desktopCapturer, display-capture, and --compatible-video', () => {
  const appSource = fs.readFileSync(path.join(root, 'src/main/app.cjs'), 'utf8');
  assert.equal(appSource.includes('WebRTC-ForcePlayoutDelay'), false);
  assert.equal(appSource.includes('desktopCapturer'), false);
  assert.equal(appSource.includes('display-capture'), false);
  assert.match(appSource, /if\s*\(\s*useNative\s*!==\s*true\s*\)\s*throw\s+Error\(/);

  const nativeVideoSource = fs.readFileSync(path.join(root, 'src/main/native-video.cjs'), 'utf8');
  assert.equal(nativeVideoSource.includes('--compatible-video'), false);
});

test('session module omits validSignal and quality rejects non-native mode', () => {
  assert.equal('validSignal' in sessionMod, false);
  assert.equal(sessionMod.validSignal, undefined);
  assert.deepEqual(Object.keys(sessionMod).sort(), ['Controller', 'PORT', 'quality']);

  assert.deepEqual(sessionMod.quality(desktop), desktop);
  for (const nonNative of [false, null, 0, '', 'metal', {}]) {
    assert.throws(() => sessionMod.quality(desktop, nonNative), /仅支持原生视频链路/);
  }
});

test('session rejects viewer connect when native video component is absent', t => {
  const link = makeLink();
  for (const missing of [null, undefined, false]) {
    const { controller, state } = makeController(t, { native: missing, link });
    assert.throws(() => controller.connect(peer.host, peer.port, desktop), /原生视频组件/);
    assert.equal(controller.active, undefined);
    assert.equal(state.session, null);
    assert.deepEqual(link.sent, []);
  }
});

test('session closes viewer and host on ready when nativeVideo is not true', t => {
  for (const flag of [false, undefined, null, 'metal', 1]) {
    const viewerLink = makeLink({ nativeVideo: flag });
    const viewer = makeController(t, { link: viewerLink });
    viewer.controller.connect(peer.host, peer.port, desktop);
    viewerLink.emit('ready');
    assert.equal(viewer.state.session, null);
    assert.deepEqual(viewerLink.sent, []);
    assert.equal(viewer.events.length, 0);
    assert.match(viewer.state.error, /原生视频链路/);

    const hostLink = makeLink({ nativeVideo: flag });
    const host = makeController(t, { link: hostLink });
    host.controller.incoming(hostLink, peer.host);
    hostLink.emit('ready');
    assert.equal(host.state.session, null);
    assert.equal(host.prepared.length, 0);
    assert.match(host.state.error, /原生视频链路/);
  }

  // Host without local native video component also closes immediately on ready.
  const hostLink = makeLink({ nativeVideo: true });
  const host = makeController(t, { native: null, link: hostLink });
  host.controller.incoming(hostLink, peer.host);
  hostLink.emit('ready');
  assert.equal(host.state.session, null);
  assert.equal(host.prepared.length, 0);
  assert.match(host.state.error, /原生视频链路/);
});

test('session hard-rejects host start unless video is strictly metal', async t => {
  for (const msg of [
    { type: 'start', settings: desktop, stats: true },
    { type: 'start', settings: desktop, stats: true, video: 'webrtc' },
    { type: 'start', settings: desktop, stats: true, video: 'compatible' },
    { type: 'start', settings: desktop, stats: true, video: null },
    { type: 'start', settings: desktop, stats: true, video: true },
  ]) {
    const link = makeLink({ nativeVideo: true });
    const host = makeController(t, { link });
    host.controller.incoming(link, peer.host);
    link.emit('ready');
    link.emit('message', msg);
    await drain();
    assert.equal(host.state.session, null);
    assert.equal(host.prepared.length, 0);
    assert.equal(host.opens.length, 0);
    assert.match(host.state.error, /原生视频链路/);
    assert.equal(link.sent[0]?.type, 'failure');
    assert.match(link.sent[0]?.message, /原生视频链路/);
  }
});

test('session rejects incoming WebRTC signal messages on both host and viewer', async t => {
  const signals = [
    { type: 'offer', sdp },
    { type: 'answer', sdp },
    { type: 'ice', candidate: { sdpMLineIndex: 0, candidate: 'candidate:1 1 udp 1 127.0.0.1 54545 typ host' } },
  ];
  for (const signal of signals) {
    const hostLink = makeLink();
    const host = makeController(t, { link: hostLink });
    host.controller.incoming(hostLink, peer.host);
    hostLink.emit('ready');
    hostLink.emit('message', { type: 'signal', signal });
    await drain();
    assert.equal(host.state.session, null);
    assert.equal(host.prepared.length, 0);
    assert.match(host.state.error, /会话消息无效/);

    const viewerLink = makeLink();
    const viewer = makeController(t, { link: viewerLink });
    viewer.controller.connect(peer.host, peer.port, desktop);
    viewerLink.emit('ready');
    viewerLink.emit('message', { type: 'signal', signal });
    await drain();
    assert.equal(viewer.state.session, null);
    assert.equal(viewer.opens.length, 0);
    assert.match(viewer.state.error, /会话消息无效/);
  }
});

test('renderer app.mjs rejects begin payloads with native !== true via failure command', async t => {
  const appSource = fs.readFileSync(path.join(root, 'src/renderer/app.mjs'), 'utf8');
  assert.equal(appSource.includes('media.mjs'), false);
  assert.equal(appSource.includes('telemetry.mjs'), false);
  assert.equal(appSource.includes('startMedia'), false);

  class MockClassList {
    #set = new Set();
    add(n) { this.#set.add(n); }
    remove(n) { this.#set.delete(n); }
    contains(n) { return this.#set.has(n); }
    has(n) { return this.#set.has(n); }
    toggle(n, force) {
      if (force === undefined) {
        if (this.#set.has(n)) { this.#set.delete(n); return false; }
        this.#set.add(n); return true;
      }
      if (force) this.#set.add(n); else this.#set.delete(n);
      return Boolean(force);
    }
  }
  class MockNode extends EventTarget {
    children = [];
    parentElement = {};
    attributes = {};
    dataset = {};
    classList = new MockClassList();
    constructor(text = '', value = '') { super(); this.textContent = text; this.value = value; }
    append(...items) { this.children.push(...items); }
    replaceChildren(...items) { this.children = items; this.value = items[0]?.value ?? ''; }
    contains(node) { return node === this || this.children.some(c => c === node || c.contains?.(node)); }
    focus() { if (global.document) global.document.activeElement = this; }
    setAttribute(k, v) { this.attributes[k] = v; }
    getAttribute(k) { return this.attributes[k]; }
    removeAttribute(k) { delete this.attributes[k]; }
    querySelector() { return new MockNode(); }
    closest() { return null; }
    showModal() { this.open = true; }
    close() { this.open = false; }
    getBoundingClientRect() { return { x: 0, y: 51, left: 0, top: 51, width: 1280, height: 720 }; }
  }

  const { bootApp } = await import('../src/renderer/app.mjs');
  const html = fs.readFileSync(path.join(root, 'src/renderer/index.html'), 'utf8');
  const nodes = Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map(m => [m[1], new MockNode()]));
  const bar = new MockNode();
  nodes.stage.querySelector = s => (s === '.bar' ? bar : new MockNode());

  let app;
  const saved = {
    document: global.document,
    window: global.window,
    Option: global.Option,
    ResizeObserver: global.ResizeObserver,
  };
  const savedNavigator = Object.getOwnPropertyDescriptor(global, 'navigator');
  t.after(() => {
    app?.clearSession();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete global[k]; else global[k] = v;
    }
    if (savedNavigator) Object.defineProperty(global, 'navigator', savedNavigator);
    else delete global.navigator;
  });

  const commands = [];
  let listener;
  global.window = Object.assign(new EventTarget(), {
    localStorage: { getItem: () => null, setItem() {} },
    uni: {
      command: (action, payload, id) => commands.push([action, payload, id]),
      listen: fn => { listener = fn; },
    },
  });
  global.document = Object.assign(new EventTarget(), {
    hidden: false,
    activeElement: null,
    title: 'Uni Remote',
    documentElement: new MockNode(),
    hasFocus: () => true,
    getElementById: id => nodes[id] ?? null,
    createElement: () => new MockNode(),
    createElementNS: () => new MockNode(),
  });
  global.Option = MockNode;
  global.ResizeObserver = class { observe() {} disconnect() {} };
  Object.defineProperty(global, 'navigator', { value: { userActivation: { isActive: true } }, configurable: true });
  nodes.resolution.value = '3840x2160';
  nodes.fps.value = '120';

  app = bootApp();
  const baseState = {
    viewerProfile: false,
    platform: 'darwin',
    nativeVideo: true,
    name: '主控 Mac',
    enabled: false,
    addresses: ['192.0.2.10'],
    port: peer.port,
    trusted: [peer],
    devices: [peer],
    permissions: { screen: true, input: true },
    fullscreen: false,
    session: null,
  };

  for (const [idx, nativeVal] of [false, undefined, null, 'metal', 1].entries()) {
    const id = 'sess-' + idx;
    commands.length = 0;
    listener('state', {
      ...baseState,
      session: { id, role: 'viewer', phase: 'negotiating', host: peer.host, peer },
    });
    const beginPayload = { id, role: 'viewer', settings: desktop };
    if (nativeVal !== undefined) beginPayload.native = nativeVal;
    listener('begin', beginPayload);
    assert.deepEqual(commands, [['failure', '当前会话未启用原生视频链路，已断开。', id]]);
  }
});
