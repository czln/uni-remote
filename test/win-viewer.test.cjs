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

function viewerController(native, pairing, manualLoginConfirmation = false) {
  const state = { platform: 'win32', enabled: false, devices: [] };
  return new Controller({ state, pairing, native, isLocal, manualLoginConfirmation, update() {}, emit() {}, onPair() {}, onEnd() {},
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

const loginFormat = { width: 1920, height: 1080, fps: 30, kbps: 40000, codec: 'H265' };
const loginVideo = { type: 'videoReady', authentication: true, format: loginFormat };

function loginViewer(t, { peer = {}, flags = {}, native = {}, manual = true, trusted = true } = {}) {
  const id = '1'.repeat(64);
  const f = { sent: [], opened: 0, dials: 0, trusted, visible: true, foreground: true, stopped: 0 };
  const link = Object.assign(new EventEmitter(), {
    ready: true, peer: { id, name: 'Mac', platform: 'darwin', ...peer }, peerId: id,
    nativeVideo: true, trustedReconnect: true, lockScreen: true, loginRequired: true, firstLogin: false,
    send(msg) { f.sent.push(msg); return true; },
    close(message) { if (this.ready) { this.ready = false; this.emit('close', message); } },
    directMediaMaterial() { assert.fail('login cannot request Direct TLS keys'); },
    openVideo(use) { f.opened++; use({ encrypted: true, destroy() {} }); return true; },
  }, flags);
  const bridge = Object.assign(opts => {
    f.media = opts;
    return { loginVisible: () => f.visible, loginCanControl: () => f.foreground,
      stop() { f.stopped++; }, input() { assert.fail('login timing marker'); } };
  }, { directTlsViewer: true, loginViewer: true, audioViewer: true, hdrViewer: true }, native);
  const controller = viewerController(bridge, {
    dial() { f.dials++; return link; },
    trustedLoginPeer: (pin, role) => f.trusted && pin === id && role === 'viewer',
    trusted: () => [], // In service mode only the outbound pin may be present.
  }, manual);
  t.after(() => controller.stop());
  controller.connect(local, 54321, { ...mode, latestFrame: true, encoderSlots: 1, hdr: true });
  link.emit('ready');
  f.controller = controller;
  f.link = link;
  f.command = (action, value = null) => controller.command(controller.state.session?.id, action, value);
  f.preview = () => {
    f.command('openLogin');
    link.emit('message', loginVideo);
    f.media.onReady();
  };
  return f;
}

test('Windows lock preview requires explicit native capability, a paired Mac and manual confirmation', t => {
  for (const options of [
    { native: { loginViewer: false } }, { native: { loginViewer: undefined } }, { manual: false },
    { trusted: false }, { flags: { trustedReconnect: false } }, { flags: { lockScreen: false } },
    { flags: { firstLogin: true, windowsLock: true }, peer:{platform:'win32'} }, { peer: { platform: 'win32' } }, { peer: { id: '2'.repeat(64) } },
  ]) {
    const f = loginViewer(t, options);
    assert.equal(f.controller.state.session, null);
    assert.equal(f.opened, 0);
    assert.deepEqual(f.sent, []);
  }
  const f = loginViewer(t);
  assert.equal(f.controller.state.session.phase, 'login');
  f.trusted = false;
  f.command('openLogin');
  assert.equal(f.controller.state.session, null);
  assert.deepEqual(f.sent, []);
});

test('a Windows host never accepts a forged lock-screen request', t => {
  const host = new Controller({
    state: { enabled: true, platform: 'win32' }, native: { loginViewer: true },
    pairing: { trustedLoginPeer: () => true }, manualLoginConfirmation: true,
    update() {}, onEnd() {}, isLocal, prepare() { assert.fail('unexpected login capture'); },
  });
  t.after(() => host.stop());
  const link = Object.assign(new EventEmitter(), {
    ready: true, nativeVideo: true, trustedReconnect: true, loginRequired: true, lockScreen: true,
    peer: { id: '1'.repeat(64), platform: 'darwin' }, peerId: '1'.repeat(64),
    close(reason) { this.ready = false; this.emit('close', reason); },
  });
  host.incoming(link, local);
  link.emit('ready');
  assert.equal(host.state.session, null);
  assert.equal(link.ready, false);
});

test('Windows refuses desktop capabilities and untrusted media during lock negotiation', t => {
  for (const change of [
    { directPort: 54321 }, { directTls: true }, { hdr: true }, { audio: true },
    { latestFrame: true }, { encoderSlots: 1 }, { desktopState: true }, { cursorMode: 'local' },
    { authentication: false }, { format: { ...loginFormat, fps: 60 } }, { format: { ...loginFormat, kbps: 60000 } },
  ]) {
    const f = loginViewer(t);
    f.command('openLogin');
    f.link.emit('message', { ...loginVideo, ...change });
    assert.equal(f.controller.state.session, null);
    assert.equal(f.opened, 0);
  }
  const f = loginViewer(t);
  f.command('openLogin');
  f.trusted = false;
  f.link.emit('message', loginVideo);
  assert.equal(f.controller.state.session, null);
  assert.equal(f.opened, 0);
  assert.equal(f.media, undefined);
});

test('Windows can view the signed-in lock and explicitly approved Mac first sign-in',t=>{
  for (const options of [{flags:{firstLogin:true}},{flags:{windowsLock:true},peer:{platform:'win32'}}]) {
    const f=loginViewer(t,options);
    assert.equal(f.controller.state.session.phase,'login');
    f.preview();
    assert.equal(f.controller.state.session.loginControl,false);
    f.command('confirmLoginSurface');
    assert.equal(f.controller.state.session.loginControl,true);
  }
});

test('Windows requires a visible, foreground login viewport at confirmation and before each input', t => {
  for (const blocked of [() => false, undefined, () => { throw Error('window destroyed'); }]) {
    const f = loginViewer(t);
    f.foreground = false;
    f.preview();
    assert.equal(f.controller.state.session.phase, 'streaming');
    assert.equal(f.controller.state.session.loginControl, false);
    f.controller.active.video.loginCanControl = blocked;
    f.command('confirmLoginSurface');
    assert.equal(f.controller.state.session, null);
    assert.deepEqual(f.sent.map(m => m.type), ['start']);
  }
  for (const field of ['foreground', 'visible']) {
    const f = loginViewer(t);
    f.preview();
    f.command('input', key);
    f.command('confirmLoginSurface');
    assert.deepEqual(f.sent.map(m => m.type), ['start', 'watching']);
    f[field] = false;
    f.command('input', key);
    assert.deepEqual(f.sent.slice(2), [{ type: 'input', event: reset }]);
    assert.equal(f.controller.state.session.phase, 'handoff');
    assert.equal(f.controller.state.session.loginControl, undefined);
    assert.equal(f.stopped, 1);
    assert.equal(f.dials, 1);
  }
});

test('a Windows login resize drops input until the new viewport is presented', t => {
  const f = loginViewer(t);
  f.preview();
  let redraw = true;
  f.controller.active.video.loginLayoutPending = () => redraw;
  f.command('confirmLoginSurface');
  assert.equal(f.controller.state.session.loginControl, false);
  redraw = false;
  f.command('confirmLoginSurface');
  assert.equal(f.controller.state.session.loginControl, true);
  redraw = true;
  f.command('input', key);
  f.command('input', key);
  assert.deepEqual(f.sent.slice(2), [{ type: 'input', event: reset }]);
  assert.equal(f.controller.state.session.phase, 'streaming');
  redraw = false;
  f.command('input', key);
  assert.deepEqual(f.sent.slice(3), [{ type: 'input', event: key }]);
});

test('a delayed login media proof or confirmation cannot outlive the current Windows viewer grant', t => {
  let open;
  const f = loginViewer(t, { flags: { openVideo(use) { open = use; return true; } } });
  f.command('openLogin');
  f.link.emit('message', loginVideo);
  assert.equal(typeof open, 'function');
  f.trusted = false;
  let closed = false;
  open({ destroy() { closed = true; } });
  assert.equal(closed, true);
  assert.equal(f.media, undefined);
  assert.equal(f.controller.state.session, null);

  const g = loginViewer(t);
  g.preview();
  const old = g.controller.state.session.id;
  g.link.send = msg => { g.sent.push(msg); g.foreground = false; return true; };
  g.command('confirmLoginSurface');
  assert.equal(g.controller.state.session, null);
  g.controller.command(old, 'input', key);
  assert.deepEqual(g.sent.map(m => m.type), ['start', 'watching']);
  assert.equal(g.stopped, 1);
});

test('Windows cannot advance from a preview or resume after losing its outgoing approval', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const phase of ['preview', 'confirmed', 'redial']) {
    const f = loginViewer(t);
    f.preview();
    if (phase !== 'preview') f.command('confirmLoginSurface');
    if (phase === 'confirmed') f.trusted = false;
    f.link.emit('message', { type: 'consoleReady' });
    if (phase === 'redial') {
      assert.equal(f.controller.active.waiting, true);
      f.trusted = false;
    }
    t.mock.timers.tick(1000);
    assert.equal(f.controller.state.session, null, phase);
    assert.equal(f.dials, 1, phase);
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

// Only the control and isolated login media sockets are real. The simulated
// Mac sends a fixed byte instead of a screenshot. Inputs stay in this process.
test('Windows uses authenticated login media, confirms a visible Mac, then redials a fresh Direct TLS desktop',
  { timeout: 12000 }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uni-win-login-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const common = { nativeVideo: true, nativeAudio: true, nativeHdr: true, lockScreen: true, timeoutMs: 4000 };
    const service = { id: 'b'.repeat(64), trusted: [], viewerLeaseSupported: true, viewerReserved: true, viewerOwner: true };
    const pc = await makePairing({ ...common, dir: path.join(root, 'viewer'), name: 'PC', platform: 'win32',
      winLoginViewer: true, viewerIndependentDisplay: true, serviceTrust: () => service });
    const mac = await makePairing({ ...common, dir: path.join(root, 'host'), name: 'Mac', platform: 'darwin',
      hostLockScreen: true, independentDisplay: true });
    const starts = [], messages = [], inputs = [], media = [], ends = [], events = [], dials = [];
    let locked = false, confirmed = 0, released = 0, laidOut = false;
    const dial = pc.dial;
    pc.dial = options => { dials.push(options); return dial(options); };
    const bridge = Object.assign(opts => {
      const viewer = opts.role === 'viewer';
      if (!opts.authentication) {
        assert.ok(opts.directTls && !opts.socket);
        opts.directTls.rawKey.fill(0);
        opts.directTls.proof.fill(0);
        queueMicrotask(opts.onReady);
        return { directTls: true, directPort: viewer ? undefined : 54321, stop() {} };
      }
      assert.ok(!opts.directTls && opts.socket?.encrypted);
      assert.equal(opts.socket.alpnProtocol, 'uni-remote/video-2');
      assert.equal(opts.socket.getProtocol(), 'TLSv1.3');
      if (viewer) assert.equal(require('../src/main/win-login-media.cjs').isLoginSocket(opts.socket), true);
      assert.deepEqual(opts.format, loginFormat);
      for (const key of ['audio', 'hdr', 'trialMode', 'latestFrame', 'localCursor', 'encoderSlots'])
        assert.equal(opts[key], undefined);
      media.push(opts);
      if (viewer) {
        opts.socket.once('data', data => {
          assert.deepEqual(data, Buffer.from([42]));
          opts.onReady();
        });
      } else {
        queueMicrotask(() => { opts.onReady(); opts.socket.write(Buffer.from([42])); });
      }
      return {
        loginVisible: () => true, loginCanControl: () => laidOut,
        layout() { laidOut = true; }, confirmLoginSurface() { confirmed++; return true; },
        input() { assert.fail('login must not generate input timing'); },
        stop() { opts.socket.destroy(); },
      };
    }, { directTlsHost: true, directTlsViewer: true, loginViewer: true, audioHost: true, audioViewer: true,
      latestFrame: true, singleSlotEncoder: true, localCursor: true });
    const {macDisplayRoute}=require('../src/main/mac-display-route.cjs');
    const routes=[];
    const opts = { native: bridge, isLocal, manualLoginConfirmation: true, update() {}, onPair() {} };
    const viewer = new Controller({ ...opts, pairing: pc, state: { platform: 'win32', devices: [] },
      emit(type) { events.push(type); }, onEnd(...args) { ends.push(args); },
      prepare() { assert.fail('viewer cannot host'); } });
    const host = new Controller({ ...opts, pairing: mac, state: { platform: 'darwin', enabled: true },
      emit() {}, onEnd() {},
      async prepare(native, settings, login, fallback, loginMode) {
        assert.equal(login, locked);
        const route=await macDisplayRoute({machine:{physicalState:()=>routes.length ? 1 : 2},
          independent:login ? fallback : !!settings.virtual,alive:()=>locked===login});
        routes.push(route);
        if (login) {
          assert.equal(fallback, true);
          assert.deepEqual(loginMode, mode);
        }
        return { display: { id: login ? 0 : 7, bounds: mode, scaleFactor: 1, displayFrequency: 120 },
          virtual: !!settings.virtual, input: {
            handle(event) { inputs.push(event); return true; }, releaseAll() { released++; return true; },
          } };
      } });
    const server = await mac.listen({ host: local, port: 0, allowAddress: isLocal, isLocked: () => locked,
      onSession(link, ip) {
        link.on('message', message => {
          if (message.type === 'start') starts.push(message);
          else if (link.loginRequired) messages.push(message);
        });
        host.incoming(link, ip);
      } });
    t.after(async () => {
      viewer.stop();
      host.stop();
      await new Promise(resolve => server.close(resolve));
    });
    const port = server.address().port;
    const both = phase => host.state.session?.phase === phase && viewer.state.session?.phase === phase;
    const send = (action, payload = null) => viewer.command(viewer.state.session.id, action, payload);
    viewer.connect(local, port, mode);
    await until(() => both('pairing'), 'initial pairing');
    assert.equal(viewer.state.session.code, host.state.session.code);
    send('approve', true);
    host.command(host.state.session.id, 'approve', true);
    await until(() => both('streaming'), 'initial desktop');
    viewer.stop();
    await until(() => !host.active && !viewer.active, 'paired disconnect');
    assert.equal(pc.trusted().length, 0);
    assert.equal(pc.viewerTrusted()[0].viewerOnly, true);
    ends.length = events.length = 0;

    locked = true;
    viewer.connect(local, port, { ...mode, latestFrame: true, virtual: true, encoderSlots: 1, cursorMode: 'local' });
    await until(() => both('login'), 'locked Mac prompt');
    const loginId = viewer.state.session.id;
    assert.equal(media.length, 0);
    assert.equal(viewer.active.link.directMediaMaterial(), null);
    send('openLogin');
    await until(() => viewer.state.session?.phase === 'streaming', 'visible preview');
    assert.equal(host.state.session.phase, 'negotiating');
    assert.equal(media.length, 2);
    assert.deepEqual(starts[1], { type: 'start', settings: { width: 1920, height: 1080, fps: 30 },
      video: 'metal', authentication: true, stats: false, loginDisplay: true, loginMode: 8 });
    send('input', key);
    send('layout', [0, 50, 1280, 720, 0, 0, 0, 0]);
    assert.ok(laidOut);
    assert.equal(viewer.state.session.loginControl, false);
    assert.equal(confirmed, 0);
    for (const ep of media) ep.onSample({ transport: 'd3d11' });
    assert.deepEqual(events, ['begin']);
    send('confirmLoginSurface');
    send('confirmLoginSurface');
    await until(() => both('streaming'), 'manual confirmation');
    assert.equal(confirmed, 1);
    assert.deepEqual(inputs, []);
    send('input', key);
    send('input', { ...reset, extra: 'discard' });
    await until(() => inputs.length === 2, 'authorized memory-only input');
    assert.deepEqual(messages, [{ type: 'watching', loginControl: true },
      { type: 'input', event: key }, { type: 'input', event: reset }]);

    locked = false;
    host.consoleReady();
    await until(() => both('streaming') && !viewer.state.session.authentication, 'fresh desktop handoff');
    assert.notEqual(viewer.state.session.id, loginId);
    assert.deepEqual(ends, [['viewer', { resuming: true }]]);
    assert.equal(released, 2);
    assert.equal(dials.length, 3);
    assert.deepEqual(dials.at(-1), { host: local, port, expectedId: mac.id });
    assert.equal(starts[2].directTls, true);
    assert.equal(starts[2].audio, true);
    assert.equal(starts[2].authentication, undefined);
    assert.deepEqual(starts[2].settings, { ...mode, latestFrame: true, virtual: true, encoderSlots: 1, cursorMode: 'local' });
    assert.equal(viewer.state.session.loginControl, undefined);
    assert.ok(media.every(opts => opts.socket.destroyed));
    viewer.command(loginId, 'input', key);
    await drain();
    assert.deepEqual(inputs, [key, reset]);
    assert.deepEqual(routes,['physical','headless','headless']);
    viewer.stop();
    await until(() => !host.active && !viewer.active, 'disconnect after handoff');
    locked = true;
    viewer.connect(local, port, mode);
    await until(() => both('login'), 'locked Mac prompt without a physical display');
    send('openLogin');
    await until(() => !host.active && !viewer.active, 'no physical display');
    assert.match(viewer.state.error, /未检测到物理显示器.*独立主屏/);
    assert.equal(media.length, 2);
    assert.equal(confirmed, 1);
  });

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
