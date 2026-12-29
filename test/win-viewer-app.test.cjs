'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { dirname } = require('node:path');
const { setImmediate: tick } = require('node:timers/promises');
const vm = require('node:vm');
const { Controller } = require('../src/main/session.cjs');
const lifecycle = require('../src/main/host-lifecycle.cjs');
const lease = require('../src/main/win-viewer-lease.cjs');
const filename = require.resolve('../src/main/app.cjs');
const source = new vm.Script(readFileSync(filename, 'utf8'), { filename });
const noop = () => {};
const target = { host: '192.168.1.24', port: 49762, quality: { width: 1920, height: 1080, fps: 60 } };
const local = { id: 'a'.repeat(64), name: 'Local host trust', platform: 'win32' };
const shared = { id: 'b'.repeat(64), name: 'Service trust', platform: 'darwin' };
const outgoing = { id: 'c'.repeat(64), name: 'Viewer trust', platform: 'win32', viewerOnly: true };

// Run the application's launch and renderer IPC paths with the real session
// controller and role arbitration. All device and transport boundaries are inert.
async function boot(t, { running = false, query, snapshot = {}, viewer = true } = {}) {
  const calls = [], errors = [];
  const f = { running, query, calls, outbound: [outgoing], status: {
    mode: 'service', trusted: [shared], enabled: true, session: null, viewerLeaseSupported: true,
    viewerReserved: false, viewerOwner: false, ...snapshot,
  } };
  const app = Object.assign(new EventEmitter(), {
    setName: noop, getPath: () => 'in-memory', getVersion: () => 'test',
    requestSingleInstanceLock: () => true, whenReady: async () => {}, quit: noop,
  });
  const ipcMain = Object.assign(new EventEmitter(), {
    handle(_name, callback) { f.serviceAction = action => callback(event, { action }); },
    removeHandler: noop,
  });
  const webContents = Object.assign(new EventEmitter(), {
    mainFrame: {}, isDestroyed: () => false, setWindowOpenHandler: noop, setIgnoreMenuShortcuts: noop,
    session: { setPermissionCheckHandler: noop, setPermissionRequestHandler: noop },
    send(channel, type, data) {
      if (channel === 'uni:event' && type === 'state') f.state = structuredClone(data);
    },
  });
  const event = { sender: webContents, senderFrame: webContents.mainFrame };
  f.command = (...args) => ipcMain.emit('uni:cmd', event, ...args);
  f.connect = () => f.command('connect', target);
  const win = Object.assign(new EventEmitter(), {
    webContents, isDestroyed: () => false, isFullScreen: () => false, isVisible: () => true,
    setTitle: noop, loadFile: async () => { f.command('initial'); },
  });
  f.move = () => win.emit('move');
  f.hdrQueries = 0;
  f.timers = new Set();
  const client = {
    supported: true, connected: false, lastHostStatus: null,
    async queryStatus() {
      calls.push('query');
      return f.query ? f.query() : { supported: true, installed: true, running: f.running };
    },
    async connectPipe() {
      if (f.offline) throw Error('pipe offline');
      this.connected = true;
    },
    disconnectPipe() { this.connected = false; this.lastHostStatus = null; },
    close() { this.disconnectPipe(); },
    async sendCommand(cmd, args) {
      calls.push(cmd);
      if (cmd === 'acquireViewer' || cmd === 'releaseViewer') {
        if (cmd === 'acquireViewer' && f.acquire) await f.acquire;
        f.status.viewerReserved = f.status.viewerOwner = cmd === 'acquireViewer';
      }
      if (cmd === 'forget') f.status.trusted = f.status.trusted.filter(p => p.id !== args.id);
      this.lastHostStatus = structuredClone(f.status);
      if (cmd !== 'status' && cmd !== 'setLocale') f.pipe.onStatus(this.lastHostStatus);
      return this.lastHostStatus;
    },
  };
  f.dropPipe = () => {
    f.offline = true;
    client.disconnectPipe();
    f.pipe.onDisconnect();
  };
  async function makePairing(options) {
    f.options = options;
    return {
      id: 'd'.repeat(64), trusted: () => [local],
      viewerTrusted() {
        const service = options.serviceTrust();
        return [...(service === null ? [local] : service.trusted || []), ...f.outbound];
      },
      forget(id) {
        calls.push('local-forget');
        f.outbound = f.outbound.filter(peer => peer.id !== id);
        if (f.storageError) throw Error('failed local write');
      },
      dial({ host, port }) {
        calls.push('dial');
        f.dial = { host, port, owner: options.serviceTrust()?.viewerOwner };
        const link = new EventEmitter();
        link.close = reason => { calls.push('close'); link.emit('close', reason); };
        return link;
      },
    };
  }
  const modules = {
    electron: {
      app, ipcMain, BrowserWindow: class { constructor() { return win; } },
      screen: new EventEmitter(), powerMonitor: new EventEmitter(), globalShortcut: { unregister: noop },
      Menu: { setApplicationMenu: noop }, dialog: { showErrorBox: (_title, message) => errors.push(message) },
    },
    'node:path': require('node:path'), 'node:url': require('node:url'), 'node:os': { hostname: () => 'Viewer' },
    '../shared/i18n.mjs': { t: key => key, normalizeLanguage: () => 'en', resolveLocale: () => 'en',
      setLocale: noop, getLocale: () => 'en', translateKnownMessage: message => message },
    './sharing-preference.cjs': { sharingPreference: () => ({ read: () => false }) },
    './theme-preference.cjs': { themePreference: () => ({ read: () => 'system' }), windowBackground: noop },
    './locale-preference.cjs': { localePreference: () => ({ read: () => 'system' }) },
    './pairing.cjs': { makePairing },
    './discovery.cjs': { PORT: target.port, interfaces: () => [], discover: () => ({ refresh: noop, close: noop }) },
    './native-video.cjs': { nativeVideo: () => ({ directTlsViewer: viewer, audioViewer: true,
      get hdrViewer() { f.hdrQueries++; return !!f.hdr; } }) },
    './mac-console.cjs': { macConsole: () => null },
    './mac-permissions.cjs': { makePermissions: () => ({ check: () => ({}), canPost: () => true }) },
    './win-display.cjs': { createWinDisplay: () => null },
    './output-policy.cjs': { outputPolicy: () => ({ ready: () => true }) },
    './host-window.cjs': { installHostWindow: noop },
    './host-lifecycle.cjs': lifecycle,
    './ui-recovery.cjs': { installUIRecovery: () => ({ ready: () => true }) },
    './window-fullscreen.cjs': { installFullscreen: noop, createMacFullscreenTopMonitor: () => null },
    './login-item.cjs': { createLoginItem: () => ({ read: () => null }) },
    './session.cjs': { Controller: class extends Controller {
      constructor(opts) { super({ ...opts, isLocal: host => host === target.host }); }
    } },
    './export.cjs': { createExporter: () => ({ cancel: noop }) },
    './hud-overlay.cjs': { createHudOverlayController: () => null },
    './wifi-probe.cjs': { createWifiProbe: () => ({ current: () => null, refresh: noop }) },
    './win-service-host.cjs': { isWinSessionLocked: (_, locked) => locked },
    './win-service-client.cjs': { isProcessElevated: () => false,
      createWinServiceClient(options) { f.pipe = options; return client; } },
    './win-viewer-lease.cjs': lease,
  };
  const mod = { exports: {} };
  source.runInNewContext({
    module: mod, __dirname: dirname(filename), require: name => modules[name] || {},
    process: { platform: 'win32', argv: [] }, setInterval: noop, clearInterval: noop,
    setTimeout(callback) { f.timers.add(callback); return callback; },
    clearTimeout(callback) { f.timers.delete(callback); },
  });
  t.after(() => { win.emit('closed'); assert.equal(f.timers.size, 0); assert.deepEqual(errors, []); });
  mod.exports.launch();
  await tick();
  assert.deepEqual(errors, []);
  assert.ok(f.state);
  return f;
}

test('Windows movement coalesces DXGI output probes and cancels the last one on close', async t => {
  const f = await boot(t);
  const before = f.hdrQueries;
  f.hdr = true;
  for (let i = 0; i < 50; i++) f.move();
  assert.equal(f.hdrQueries, before);
  assert.equal(f.timers.size, 1);
  for (const fire of f.timers) { f.timers.delete(fire); fire(); }
  assert.equal(f.state.nativeHdr, true);
  assert.equal(f.hdrQueries, before + 1);
  f.move();
  assert.equal(f.timers.size, 1);
});

test('Windows launch keeps local host trust and outbound dial blocked until SCM confirms the mode', async t => {
  const first = Promise.withResolvers();
  const f = await boot(t, { query: () => first.promise });
  assert.equal(f.state.viewerPending, true);
  assert.equal(f.state.nativeViewer, true);
  assert.equal(f.options.independentDisplay, false);
  assert.equal(f.options.viewerIndependentDisplay, true);
  assert.deepEqual(f.state.trusted, [outgoing]);
  f.connect();
  assert.deepEqual(f.calls, ['query']);
  first.resolve({ supported: true, installed: false, running: false });
  await tick();
  assert.equal(f.state.viewerPending, false);
  assert.deepEqual(f.state.trusted, [local, outgoing]);
  f.connect();
  await tick();
  assert.deepEqual(f.calls, ['query', 'query', 'dial']);
  assert.equal(f.state.session.role, 'viewer');
});

test('Windows dial observes a newly started service and waits for its exclusive grant', async t => {
  const f = await boot(t);
  const reserved = Promise.withResolvers();
  f.running = true;
  f.acquire = reserved.promise;
  f.connect();
  await tick();
  assert.deepEqual(f.calls, ['query', 'query', 'setLocale', 'status', 'acquireViewer']);
  assert.equal(f.state.viewerPending, true);
  assert.equal(f.dial, undefined);
  f.connect();
  assert.equal((await f.serviceAction('stop')).ok, false);
  reserved.resolve();
  await tick();
  assert.deepEqual(f.dial, { host: target.host, port: target.port, owner: true });
  assert.equal(f.state.winService.mode, 'service');
  assert.equal(f.state.session.phase, 'connecting');
  f.command('stop', null, f.state.session.id);
  await tick();
  assert.deepEqual(f.calls.slice(5), ['dial', 'close', 'releaseViewer']);
  assert.equal(f.state.session, null);
  assert.equal(f.state.enabled, true);
  assert.equal(f.state.viewerBusy, false);
});

test('a lost service pipe stops the active viewer before trying to reconnect', async t => {
  const f = await boot(t, { running: true });
  f.connect();
  await tick();
  assert.equal(f.state.session.role, 'viewer');
  f.dropPipe();
  assert.deepEqual(f.calls.slice(-2), ['close', 'query']);
  await tick();
  assert.equal(f.state.session, null);
  assert.ok(f.state.viewerUnavailable);
  f.connect();
  await tick();
  assert.equal(f.calls.filter(cmd => cmd === 'dial').length, 1);
  assert.ok(!f.calls.includes('releaseViewer'));
  assert.deepEqual(f.state.trusted, [outgoing]);
});

test('cancel before a local session ID exists releases a delayed grant without stopping a hosted session', async t => {
  const f = await boot(t, { running: true });
  const grant = Promise.withResolvers();
  f.acquire = grant.promise;
  f.connect();
  await tick();
  assert.equal(f.calls.at(-1), 'acquireViewer');
  assert.equal(f.state.session, null);
  f.command('stop');
  grant.resolve();
  await tick();
  assert.deepEqual(f.calls.slice(-2), ['acquireViewer', 'releaseViewer']);
  assert.equal(f.state.viewerPending, false);
  assert.equal(f.dial, undefined);
  assert.equal(f.state.error, '');
});

test('an approval without an ID never targets a service pairing or reports an internal error', async t => {
  for (const session of [null, { role: 'host', id: 'inbound', phase: 'pairing', code: '12345678' }]) {
    const f = await boot(t, { running: true, snapshot: { session } });
    f.command('approve', true);
    await tick();
    assert.equal(f.state.error, '');
    assert.deepEqual(f.state.session, session);
    assert.ok(!f.calls.includes('approve'));
  }
});

test('repeated stop for an expired viewer ID cannot cancel the next pending or active dial', async t => {
  const f = await boot(t, { running: true });
  f.connect();
  await tick();
  const old = f.state.session.id;
  f.command('stop', null, old);
  f.command('stop', null, old);
  await tick();
  assert.equal(f.calls.filter(name => name === 'releaseViewer').length, 1);
  const grant = Promise.withResolvers();
  f.acquire = grant.promise;
  f.connect();
  await tick();
  assert.equal(f.state.viewerPending, true);
  f.command('stop', null, old);
  grant.resolve();
  await tick();
  const next = f.state.session.id;
  assert.notEqual(old, next);
  f.command('stop', null, old);
  await tick();
  assert.equal(f.state.session.id, next);
  assert.equal(f.calls.filter(name => name === 'dial').length, 2);
  assert.equal(f.calls.filter(name => name === 'close').length, 1);
  assert.equal(f.state.error, '');
});

test('legacy DLLs, unknown service state, old services and competing sessions block outgoing IPC', async t => {
  for (const options of [
    { viewer: false },
    { query: () => ({ supported: true, running: false, error: 'status unavailable' }) },
    { running: true, snapshot: { viewerLeaseSupported: false } },
    { running: true, snapshot: { viewerReserved: true } },
    { running: true, snapshot: { session: { id: 'inbound', role: 'host', phase: 'streaming' } } },
  ]) {
    const f = await boot(t, options);
    assert.ok(f.state.viewerUnavailable || f.state.viewerBusy);
    f.connect();
    await tick();
    assert.ok(!f.calls.includes('acquireViewer'));
    assert.equal(f.dial, undefined);
  }
});

test('the service GUI shows viewer-only approvals and revokes shared trust even after local storage failure', async t => {
  const f = await boot(t, { running: true });
  assert.deepEqual(f.state.trusted, [shared, outgoing]);
  f.command('forget', outgoing.id);
  await tick();
  assert.deepEqual(f.state.trusted, [shared]);
  assert.ok(!f.calls.includes('forget'));
  f.storageError = true;
  f.command('forget', shared.id);
  await tick();
  assert.deepEqual(f.calls.slice(-3), ['local-forget', 'local-forget', 'forget']);
  assert.deepEqual(f.state.trusted, []);
  assert.ok(f.state.error);
});
