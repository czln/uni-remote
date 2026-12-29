'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { setImmediate: drain, setTimeout: delay } = require('node:timers/promises');
const { makePairing } = require('../src/main/pairing.cjs');
const { Controller } = require('../src/main/session.cjs');
const { t: tr } = require('../src/shared/i18n-main.mjs');

const local = '127.0.0.1';
const isLocal = ip => ip === local;
const mode = { width: 3840, height: 2160, fps: 120 };
const format = { ...mode, kbps: 100000, codec: 'H265' };
const key = { type: 'key', code: 'KeyZ', down: true };
const reset = { type: 'reset' };
const hwnd = 0x123456789abcdef0n;
const handle = Buffer.alloc(8);
handle.writeBigUInt64LE(hwnd);
const material = () => ({
  localAddress: local, remoteAddress: local, certDer: Buffer.alloc(64, 3),
  rawKey: Buffer.alloc(97, 4), peerPin: Buffer.alloc(32, 5), proof: Buffer.alloc(32, 6),
});

// Exercise the shipping Koffi wrapper without loading a DLL or touching a real
// window. Only retain non-secret fields from the media credentials.
function windowsDLL(win = { getNativeWindowHandle: () => handle }, hostOnly = false) {
  const fx = { status: 0, hdr: true, audio: true, calls: [], layouts: [], marks: [], samples: [] };
  const symbols = {
    ur_version: () => 1,
    ur_open_direct_host: () => assert.fail('unexpected capture'),
    ur_open_direct_viewer(...args) {
      fx.open = args.slice(0, 9);
      fx.calls.push('open');
      return {};
    },
    ur_start: () => fx.calls.push('start'),
    ur_close: () => fx.calls.push('close'),
    ur_status: () => fx.status,
    ur_metrics: (_, bytes) => bytes.write(JSON.stringify({ ...mode, transport: 'd3d11' })),
    ur_viewer_hdr(view) { fx.view = view; return fx.hdr; },
    ur_enable_still_recovery: () => fx.calls.push('recovery'),
    ur_enable_hdr() { fx.calls.push('hdr'); return fx.hdr; },
    ur_enable_audio() { fx.calls.push('audio'); return fx.audio; },
    ur_viewer_set_audio(_, enabled, volume) { fx.volume = [enabled, volume]; return fx.audio; },
    ur_input(_, mark) { fx.marks.push(mark); return fx.marks.length; },
    ur_sync(_, enabled) { fx.sync = enabled; },
    ur_layout: () => assert.fail('expected overlay-aware layout'),
    ur_layout_overlays: (_, ...rect) => fx.layouts.push(rect),
  };
  if (hostOnly) delete symbols.ur_open_direct_viewer;
  const lib = { func(signature) {
    const name = signature.match(/\b(ur_\w+)\(/)[1];
    if (!symbols[name]) throw Error('missing ' + name);
    return symbols[name];
  } };
  const file = require.resolve('../src/main/native-video.cjs');
  const mod = { exports: {} };
  const req = id => id === 'koffi' ? { load: () => lib } : createRequire(file)(id);
  new Function('module', 'require', '__dirname', fs.readFileSync(file, 'utf8'))(mod, req, path.dirname(file));
  fx.native = mod.exports.loadVideo('UniVideo.dll', win, 1, { platform: 'win32' });
  return fx;
}

test('Windows native viewer binds live HWND, reports D3D11 samples and stops once on terminal status', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const fx = windowsDLL();
  assert.equal(fx.native.hdrViewer, true);
  assert.equal(fx.view, hwnd);
  fx.hdr = false;
  assert.equal(fx.native.hdrViewer, false);
  fx.hdr = true;
  const errors = [], directTls = material();
  let ready = 0;
  const ep = fx.native({
    role: 'viewer', format, directTls, directPort: 54321, authentication: false, audio: true, hdr: true,
    onReady() { ready++; }, onError: err => errors.push(err), onSample: sample => fx.samples.push(sample),
  });
  t.after(() => ep.stop());
  assert.deepEqual(fx.open, [hwnd, 3840, 2160, 120, 100000, true, local, local, 54321]);
  assert.deepEqual(fx.calls, ['open', 'recovery', 'audio', 'hdr', 'start']);
  assert.ok(directTls.rawKey.every(b => !b) && directTls.proof.every(b => !b));
  t.mock.timers.tick(20);
  assert.equal(ready, 0);
  fx.status = 1;
  t.mock.timers.tick(980);
  t.mock.timers.tick(80);
  assert.equal(ready, 1);
  assert.equal(fx.samples[0].transport, 'd3d11');
  fx.status = 2;
  t.mock.timers.tick(200);
  ep.stop();
  assert.equal(ep.input(), 0);
  assert.equal(ep.setAudio(true), false);
  t.mock.timers.tick(1200);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].nativeStatus, -1);
  assert.equal(fx.samples.length, 1);
  assert.equal(fx.calls.filter(name => name === 'close').length, 1);
});

test('Windows rejects invalid windows and pre-start HDR failures without leaking a live endpoint', () => {
  for (const win of [
    null, { isDestroyed: () => true, getNativeWindowHandle: () => handle },
    { getNativeWindowHandle: () => Buffer.alloc(8) }, { getNativeWindowHandle: () => Buffer.alloc(4, 5) },
    { getNativeWindowHandle() { throw Error('window was closed'); } },
  ]) {
    const fx = windowsDLL(win);
    const directTls = material();
    assert.equal(fx.native.hdrViewer, false);
    assert.equal(fx.view, undefined);
    assert.throws(() => fx.native({ role: 'viewer', format, authentication: false, directPort: 54321, directTls }));
    assert.ok(directTls.rawKey.every(b => !b) && directTls.proof.every(b => !b));
    assert.deepEqual(fx.calls, []);
  }
  const fx = windowsDLL();
  fx.hdr = false;
  assert.throws(() => fx.native({ role: 'viewer', format, authentication: false, hdr: true,
    directPort: 54321, directTls: material() }), /HDR/);
  assert.deepEqual(fx.calls, ['open', 'recovery', 'hdr', 'close']);
});

function viewerController(native, pairing) {
  const state = { platform: 'win32', enabled: false, devices: [] };
  return new Controller({ state, pairing, native, isLocal, update() {}, emit() {}, onPair() {}, onEnd() {},
    prepare() { assert.fail('a viewer must not capture or inject local input'); } });
}

test('Windows refuses host-only DLLs and service-only endpoints before dialing, and excludes lab profiles', () => {
  let dials = 0;
  const pairing = { dial() { dials++; } };
  for (const { native } of [windowsDLL(undefined, true), windowsDLL(null)]) {
    assert.equal(native.directTlsHost, true);
    assert.equal(native.directTlsViewer, false);
    assert.equal(native.audioViewer, false);
    assert.equal(native.hdrViewer, false);
    const viewer = viewerController(native, pairing);
    assert.throws(() => viewer.connect(local, 54321, mode), { message: tr('main.session.winViewerUnavailable') });
  }
  const viewer = viewerController(windowsDLL().native, pairing);
  assert.throws(() => viewer.connect(local, 54321, mode, 'trial'), { message: tr('main.session.trialDisabled') });
  assert.equal(dials, 0);
});

test('Windows requires a desktop Direct TLS response and a working control link before streaming', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  for (const reason of ['login', 'no exporter', 'no port', 'no material', 'start', 'watching', 'decoder', 'display', 'input']) {
    const fx = windowsDLL();
    const sent = [];
    let relay = false;
    const link = Object.assign(new EventEmitter(), {
      ready: true, peer: { platform: reason === 'input' ? 'win32' : 'darwin' },
      nativeVideo: true, trustedReconnect: true, desktopState: reason === 'input',
      lockScreen: true, loginRequired: reason === 'login',
      directMediaMaterial: reason === 'no exporter' ? undefined : () => reason === 'no material' ? null : material(),
      openVideo() { relay = true; },
      send(msg) { sent.push(msg.type); return msg.type !== reason; },
      close(message) { this.ready = false; this.emit('close', message); },
    });
    const viewer = viewerController(fx.native, { dial: () => link });
    viewer.connect(local, 54321, mode);
    link.emit('ready');
    if (link.ready) link.emit('message', { type: 'videoReady', format, directPort: reason === 'no port' ? undefined : 54321 });
    fx.status = reason === 'decoder' ? -4 : reason === 'display' ? -5 : 1;
    t.mock.timers.tick(20);
    if (reason === 'input') link.emit('message', { type: 'hostDesktopState', state: 'uacBlocked' });
    assert.equal(viewer.state.session, null, reason);
    assert.ok(viewer.state.error, reason);
    assert.equal(relay, false, reason);
    if (reason === 'login' || reason === 'no exporter') assert.deepEqual(sent, []);
    if (reason === 'decoder') assert.equal(viewer.state.error, tr('main.nativeVideo.err.decodeFailedWin'));
    if (reason === 'display') assert.equal(viewer.state.error, tr('main.nativeVideo.err.d3d11Failed'));
    if (reason === 'input') assert.equal(viewer.state.error, tr('main.session.resetInputFailed'));
    if (['watching', 'decoder', 'display', 'input'].includes(reason)) assert.equal(fx.calls.at(-1), 'close');
    else assert.deepEqual(fx.calls, []);
  }
});

test('Failed videoReady immediately releases the Windows host and its virtual HDR display', async t => {
  const events = [];
  const link = Object.assign(new EventEmitter(), {
    ready: true, nativeVideo: true, independentDisplay: true, peer: { platform: 'win32' },
    directMediaMaterial: material,
    send(msg) { events.push(msg.type); return false; },
    close(message) { this.ready = false; this.emit('close', message); },
  });
  const host = new Controller({
    state: { enabled: true, platform: 'win32' }, isLocal, update() {}, emit() {}, onPair() {}, onEnd() {},
    native: Object.assign(() => ({ directPort: 54321, stop: () => events.push('stop') }), {
      directTlsHost: true, hdrHost: true, winHdrSupported: () => true,
      winVddSetHdr(enabled) { events.push(enabled); return true; },
    }),
    prepare: () => ({ virtual: true, display: { id: 7, bounds: mode, displayFrequency: 120 },
      input: { releaseAll() { events.push('release'); } } }),
  });
  t.after(() => host.stop());
  host.incoming(link, local);
  link.emit('ready');
  link.emit('message', { type: 'start', video: 'metal', directTls: true, hdr: true, settings: { ...mode, virtual: true } });
  await drain();
  assert.equal(host.state.session, null);
  assert.deepEqual(events, [true, 'videoReady', 'release', 'stop', false]);
});

async function until(predicate, description) {
  const end = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > end) assert.fail('Timed out waiting for ' + description);
    await delay(5);
  }
}

// Real TLS control sockets and independent temporary identities. Both media
// endpoints, display provisioning, sound and all input are in-memory doubles.
for (const platform of ['win32', 'darwin']) {
  test('Windows viewer controls ' + platform + ' desktop over authenticated loopback', { timeout: 10000 }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uni-win-viewer-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const identity = (name, platform) => makePairing({
      name, platform, dir: path.join(root, name), nativeVideo: true, nativeAudio: true,
      nativeHdr: true, independentDisplay: true, lockScreen: true, timeoutMs: 4000,
    });
    const fx = windowsDLL();
    const viewer = viewerController(fx.native, await identity('viewer', 'win32'));
    const inputs = [], marks = [], virtualHdr = [], starts = [];
    let source, media, releases = 0, stops = 0;
    const hostNative = Object.assign(options => {
      media = options;
      assert.ok(options.directTls && !options.socket);
      options.directTls.rawKey.fill(0);
      options.directTls.proof.fill(0);
      return { directTls: true, directPort: 54321, input: mark => marks.push(mark), stop() { stops++; } };
    }, {
      directTlsHost: true, audioHost: true, hdrHost: true, latestFrame: true, singleSlotEncoder: true,
      localCursor: true, displayHdr: () => true, winHdrSupported: () => true,
      winVddSetHdr(enabled) { virtualHdr.push(enabled); return true; },
    });
    const host = new Controller({
      pairing: await identity('host', platform), native: hostNative, state: { platform, enabled: true },
      isLocal, update() {}, emit() {}, onPair() {}, onEnd() {},
      prepare(_native, settings) {
        source = settings;
        return {
          virtual: !!settings.virtual,
          display: { id: 7, bounds: { width: 2560, height: 1440 }, scaleFactor: 1.5, displayFrequency: 120 },
          input: { handle(event) { inputs.push(event); return true; }, releaseAll() { releases++; } },
        };
      },
    });
    const server = await host.pairing.listen({
      host: local, port: 0, allowAddress: isLocal,
      onSession(link, ip) {
        link.on('message', msg => { if (msg.type === 'start') starts.push(msg); });
        host.incoming(link, ip);
      },
    });
    t.after(async () => {
      viewer.stop();
      host.stop();
      await new Promise(resolve => server.close(resolve));
    });
    const port = server.address().port;
    const both = phase => viewer.state.session?.phase === phase && host.state.session?.phase === phase;
    const send = (action, value) => viewer.command(viewer.state.session.id, action, value);
    const ended = () => until(() => !viewer.active && !host.active, 'two closed sessions');
    const windowsHost = platform === 'win32';
    viewer.connect(local, port, { ...mode, virtual: true, virtualExclusive: true,
      hdr: true, latestFrame: true, encoderSlots: 1, cursorMode: 'local' });
    await until(() => both('pairing'), 'pairing prompts');
    assert.equal(viewer.state.session.code, host.state.session.code);
    assert.equal(viewer.active.link.lockScreen, false);
    const oldId = viewer.state.session.id;
    send('approve', true);
    send('input', key);
    assert.equal(source, undefined);
    assert.deepEqual(fx.calls, []);
    host.command(host.state.session.id, 'approve', true);
    await until(() => viewer.active?.video && host.active?.video, 'native endpoints');
    assert.ok(both('negotiating'));
    assert.equal(starts[0].video, 'metal');
    assert.equal(starts[0].directTls, true);
    assert.equal(starts[0].desktopState, windowsHost ? true : undefined);
    assert.equal(source.virtual, true);
    assert.equal(source.virtualExclusive, windowsHost ? true : undefined);
    assert.equal(media.localCursor, true);
    assert.equal(media.latestFrame, true);
    assert.equal(media.encoderSlots, 1);
    assert.equal(media.audio, true);
    assert.equal(media.hdr, windowsHost ? true : undefined);
    assert.equal(viewer.state.session.hdrNoticeCode, windowsHost ? undefined : 'mac-virtual');
    assert.deepEqual(fx.open, [hwnd, 3840, 2160, 120, 100000, true, local, local, 54321]);
    assert.equal(fx.calls.includes('hdr'), windowsHost);
    assert.ok(fx.calls.includes('audio'));
    media.onReady();
    send('input', key);
    assert.ok(both('negotiating'));
    assert.deepEqual(fx.marks, []);
    fx.status = 1;
    await until(() => both('streaming'), 'first present and watching acknowledgement');

    const layout = [0, 0, 1920, 1080, 0, 0, 0, 0, 0, 0, 1920, 40];
    send('layout', layout);
    assert.deepEqual(fx.layouts, []);
    viewer.state.fullscreen = true;
    send('layout', layout);
    send('displaySync', true);
    assert.deepEqual(fx.layouts, [layout]);
    assert.equal(fx.sync, true);
    send('setAudio', { enabled: false, volume: 0.5 });
    assert.deepEqual(fx.volume, [false, 0.5]);
    assert.equal(viewer.state.session.audioMuted, true);
    fx.audio = false;
    send('setAudio', { enabled: true });
    assert.equal(viewer.state.session.audioMuted, true);
    fx.audio = true;
    send('setAudio', { enabled: true });
    assert.deepEqual(fx.volume, [true, 0.5]);
    assert.equal(viewer.state.session.audioMuted, false);
    send('input', key);
    send('input', reset);
    await until(() => inputs.length >= 2, 'input and focus reset');
    assert.deepEqual(inputs, [key, reset]);
    assert.deepEqual(marks, [1]);
    if (windowsHost) {
      media.onDesktopState(1);
      await until(() => viewer.state.session.hostDesktopState === 'uacBlocked' && inputs.length >= 3, 'UAC reset');
      send('input', key);
      assert.deepEqual(inputs, [key, reset, reset]);
      assert.deepEqual(fx.marks, [0]);
      media.onDesktopState(0);
      await until(() => !viewer.state.session.hostDesktopState, 'normal desktop');
      send('input', key);
      await until(() => marks.length >= 2, 'resumed input');
      assert.deepEqual(marks, [1, 2]);
    }
    viewer.stop();
    await ended();
    assert.equal(stops, 1);
    assert.equal(releases, 1);
    assert.deepEqual(virtualHdr, windowsHost ? [true, false] : []);
    assert.equal(fx.calls.at(-1), 'close');

    // The remembered peer starts a fresh physical desktop. No virtual-display
    // settings, audio opt-in or pending commands survive the previous session.
    fx.status = 0;
    viewer.connect(local, port, { ...mode, audio: false, hdr: true });
    await until(() => viewer.active?.video && host.active?.video, 'trusted reconnect');
    assert.equal(viewer.active.link.trustedReconnect, true);
    assert.notEqual(viewer.state.session.id, oldId);
    assert.equal(source.virtual, undefined);
    assert.equal(media.audio, undefined);
    assert.equal(viewer.state.session.video.hdr, true);
    assert.equal(viewer.state.session.video.audio, undefined);
    fx.status = 1;
    await until(() => host.active?.watching, 'viewer-first ready');
    assert.equal(host.state.session.phase, 'negotiating');
    media.onReady();
    assert.ok(both('streaming'));
    const previous = fx.marks.length;
    viewer.command(oldId, 'input', key);
    assert.equal(fx.marks.length, previous);
    host.stop();
    await ended();
    assert.equal(releases, 2);
    assert.equal(stops, 2);
    assert.equal(fx.calls.filter(name => name === 'close').length, 2);
  });
}
