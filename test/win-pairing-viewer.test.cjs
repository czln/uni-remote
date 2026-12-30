'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { makePairing } = require('../src/main/pairing.cjs');
const { t: translate } = require('../src/shared/i18n-main.mjs');

const host = '127.0.0.1';
const limits = { timeout: 8000 };
const peer = (node, platform = 'darwin') => ({ id: node.id, name: 'Studio', platform });
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ur-viewer-pins-'));
  const dir = path.join(root, 'gui');
  const file = path.join(dir, 'viewer-trusted.json');
  const regular = path.join(dir, 'trusted.json');
  const sessions = [], servers = [];
  t.after(async () => {
    for (const session of sessions) session.close();
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
    fs.rmSync(root, { recursive: true, force: true });
  });

  const state = { snapshot: null };
  const node = (folder, platform = 'darwin', options = {}) => makePairing({
    dir: path.join(root, folder), name: 'Studio', platform, timeoutMs: 3000, ...options,
  });
  const windows = (options = {}) => node('gui', 'win32', {
    ...options,
    heartbeatMs: 50,
    serviceTrust: () => {
      if (state.snapshot instanceof Error) throw state.snapshot;
      return state.snapshot;
    },
  });
  const gui = await windows();
  function activate(trusted = [], overrides = {}) {
    state.snapshot = {
      id: gui.id, trusted, viewerLeaseSupported: true, viewerOwner: true, viewerReserved: true, ...overrides,
    };
  }
  async function listen(receiver, onSession = () => {}, isLocked) {
    const listener = await receiver.listen({
      host, port: 0, isLocked, allowAddress: address => address === host,
      onSession(session) { sessions.push(session); onSession(session); },
    });
    servers.push(listener);
    return listener.address().port;
  }
  async function connect(from, to, event = 'pair', isLocked) {
    function started(session) {
      return new Promise(resolve => {
        for (const name of ['pair', 'ready', 'close']) {
          session.once(name, value => resolve({ session, name, value }));
        }
      });
    }
    let resolve;
    const accepted = new Promise(done => { resolve = done; });
    const port = await listen(to, session => resolve(started(session)), isLocked);
    const client = from.dial({ host, port, expectedId: to.id });
    sessions.push(client);
    const [outbound, inbound] = await Promise.all([started(client), accepted]);
    assert.equal(outbound.name, event);
    assert.equal(inbound.name, event);
    if (event === 'pair') {
      assert.match(outbound.value.code, /^\d{8}$/);
      assert.equal(inbound.value.code, outbound.value.code);
    } else {
      assert.equal(client.trustedReconnect, true);
      assert.equal(inbound.session.trustedReconnect, true);
    }
    return { client, server: inbound.session };
  }
  return { root, dir, regular, file, gui, windows, node, state, activate, listen, connect };
}

async function approve({ client, server }, remember = true) {
  const ready = Promise.all([once(client, 'ready'), once(server, 'ready')]);
  assert.equal(client.approve(true), true);
  assert.equal(server.approve(remember), true);
  await ready;
}

const displayFeatures = { nativeVideo: true, independentDisplay: true, displayHints: true, lockScreen: true };

function checkWindowsDisplay(pair, display, video = true) {
  assert.equal(pair.client.near4k, video);
  assert.equal(pair.server.near4k, false);
  for (const link of [pair.client, pair.server]) {
    assert.equal(link.nativeVideo, video);
    assert.equal(link.independentDisplay, display);
    assert.equal(link.lockScreen, false);
    assert.equal(link.loginRequired, false);
    assert.equal(link.firstLogin, false);
    assert.equal(link.displayHints, false);
  }
}

for (const platform of ['darwin', 'win32']) {
  test('Windows without a display driver can request a virtual display on ' + platform + ' but cannot host one', limits, async t => {
    const { node, connect, listen } = await fixture(t);
    const windows = await node('viewer', 'win32', {
      ...displayFeatures, independentDisplay: false, viewerIndependentDisplay: true,
    });
    const remote = await node('host', platform, displayFeatures);
    const pair = await connect(windows, remote);
    checkWindowsDisplay(pair, true);
    await approve(pair);
    pair.client.close();
    const reconnect = await connect(windows, remote, 'ready');
    checkWindowsDisplay(reconnect, true);
    reconnect.client.close();
    const reverse = await connect(remote, windows, 'ready');
    checkWindowsDisplay(reverse, false);
    reverse.client.close();

    // The display capability alone cannot authorize a Windows lock-screen
    // viewer. This also covers older clients without the login receiver.
    const port = await listen(remote, () => assert.fail('locked host admitted viewer'), () => true);
    const locked = windows.dial({ host, port, expectedId: remote.id });
    await once(locked, 'close');
    assert.equal(locked.ready, false);
    assert.equal(locked.displayHints, false);
    assert.equal(locked.loginRequired, false);
  });
}

const loginFeatures = { ...displayFeatures, winLoginViewer: true, nativeAudio: true, nativeHdr: true };
const locked = () => true;

async function denied(from, to, listen) {
  const port = await listen(to, () => assert.fail('incompatible locked client admitted'), locked);
  const link = from.dial({ host, port, expectedId: to.id });
  link.on('pair', () => assert.fail('a locked host must never allow pairing'));
  link.on('ready', () => assert.fail('incompatible locked connection ready'));
  await once(link, 'close');
  assert.equal(link.loginRequired, false);
  assert.equal(link.displayHints, false);
  assert.equal(link.directMediaMaterial(), null);
}

test('a mutually trusted Windows viewer can use the isolated Mac lock-screen video channel', limits, async t => {
  const { node, listen, connect } = await fixture(t);
  const win = await node('win', 'win32', { ...loginFeatures, independentDisplay: false, viewerIndependentDisplay: true });
  const mac = await node('mac', 'darwin', { ...displayFeatures, nativeAudio: true, nativeHdr: true });
  assert.equal(mac.trustedLoginPeer(win.id, 'host'), false);
  assert.equal(win.trustedLoginPeer(mac.id, 'viewer'), false);
  await denied(win, mac, listen);
  const first = await connect(win, mac);
  assert.equal(first.client.lockScreen, false);
  assert.equal(first.server.lockScreen, false);
  await approve(first);
  first.client.close();
  assert.equal(mac.trustedLoginPeer(win.id, 'host'), true);
  assert.equal(win.trustedLoginPeer(mac.id, 'viewer'), true);
  assert.equal(win.trustedLoginPeer(mac.id, 'host'), false);
  assert.equal(mac.trustedLoginPeer(win.id, 'viewer'), false);
  assert.equal(win.trustedLoginPeer(mac.id, 'anything'), false);
  assert.equal(win.trustedLoginPeer([mac.id], 'viewer'), false);
  await denied(mac, win, listen);

  const active = await connect(win, mac, 'ready', locked);
  for (const link of [active.client, active.server]) {
    assert.equal(link.nativeVideo, true);
    assert.equal(link.lockScreen, true);
    assert.equal(link.loginRequired, true);
    assert.equal(link.firstLogin, false);
    assert.equal(link.nativeAudio, false);
    assert.equal(link.nativeHdr, false);
    assert.equal(link.desktopState, false);
    assert.equal(link.displayHints, true);
    assert.equal(link.directMediaMaterial(), null);
    assert.equal(link.approve(true), false);
  }
  const [upload, download] = await Promise.all([active.server, active.client].map(link =>
    new Promise(resolve => assert.equal(link.openVideo(resolve), true))));
  assert.ok(upload.encrypted && download.encrypted);
  const data = once(download, 'data');
  upload.write('synthetic');
  assert.equal((await data)[0].toString(), 'synthetic');
  const closed = Promise.all([once(download, 'close'), once(upload, 'close'), once(active.client, 'close')]);
  mac.forget(win.id);
  await closed;
  assert.equal(mac.trustedLoginPeer(win.id, 'host'), false);
  await denied(win, mac, listen);
});

test('Windows lock-screen viewing requires explicit native support, matching platforms and both pins', limits, async t => {
  const { node, connect, listen } = await fixture(t);
  const win = await node('win', 'win32', loginFeatures);
  const mac = await node('mac', 'darwin', displayFeatures);
  const first = await connect(win, mac);
  await approve(first);
  first.client.close();
  for (const override of [{ winLoginViewer: undefined }, { winLoginViewer: 'true' },
    { nativeVideo: false }, { lockScreen: false }, { lockScreen: 1 }]) {
    const old = await node('win', 'win32', { ...loginFeatures, ...override });
    assert.equal(old.trustedLoginPeer(mac.id, 'viewer'), false);
    await denied(old, mac, listen);
  }
  const incompatible = await node('mac', 'darwin', { ...displayFeatures, hostLockScreen: false });
  assert.equal(incompatible.trustedLoginPeer(win.id, 'host'), false);
  await denied(win, incompatible, listen);
  // Same certificate, but the reported controller platform changed.
  const disguised = await node('win', 'darwin', displayFeatures);
  await denied(disguised, mac, listen);
  win.forget(mac.id);
  assert.equal(win.trustedLoginPeer(mac.id, 'viewer'), false);
  await denied(win, mac, listen);
});

test('a remembered Mac can offer first login to Windows and platform changes are rejected', limits, async t => {
  const { root, node, connect } = await fixture(t);
  const win = await node('win', 'win32', loginFeatures);
  const mac = await node('mac', 'darwin', displayFeatures);
  const first = await connect(win, mac);
  await approve(first);
  first.client.close();
  let response;
  const server = tls.createServer({
    ...read(path.join(root, 'mac', 'identity.json')), ALPNProtocols: ['uni-remote/1'],
    minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', requestCert: true, rejectUnauthorized: false,
  }, socket => {
    socket.on('error', () => socket.destroy());
    socket.once('data', () => socket.write(JSON.stringify(response) + '\n'));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  server.listen({ host, port: 0 });
  await once(server, 'listening');
  response = { type:'hello', name:'Studio', platform:'darwin', known:true, lockScreen:true,
    loginRequired:true, firstLogin:true, video:'uni-remote/video-2' };
  const boot = win.dial({host,port:server.address().port,expectedId:mac.id});
  await once(boot,'ready');
  assert.equal(boot.firstLogin,true);
  assert.equal(boot.trustedReconnect,true);
  boot.close();
  for (const fields of [{ firstLogin: true, platform:'win32' }, { platform: 'win32' }, { known: false }, { lockScreen: false }]) {
    response = { type: 'hello', name: 'Studio', platform: 'darwin', known: true,
      lockScreen: true, loginRequired: true, video: 'uni-remote/video-2', ...fields };
    const link = win.dial({ host, port: server.address().port, expectedId: mac.id });
    link.on('ready', () => assert.fail('invalid login mode accepted'));
    link.on('pair', () => assert.fail('login attempted fresh pairing'));
    await once(link, 'close');
    assert.equal(link.firstLogin, false);
    assert.equal(link.loginRequired, false);
  }
});

for (const platform of ['darwin','win32']) test(platform+' can reconnect to a Windows SYSTEM lock only after mutual pairing',limits,async t=>{
  const {node,connect,listen}=await fixture(t);
  const viewer=await node('viewer',platform,platform==='win32'?loginFeatures:displayFeatures);
  const win=await node('service','win32',{...displayFeatures,winLoginHost:true,hostLockScreen:true});
  await denied(viewer,win,listen);
  const pair=await connect(viewer,win);
  await approve(pair);
  pair.client.close();
  const login=await connect(viewer,win,'ready',locked);
  for (const side of [login.client,login.server]) {
    assert.ok(side.windowsLock && side.trustedReconnect && side.loginRequired && side.lockScreen);
    assert.equal(side.firstLogin,false);
    assert.equal(side.nativeAudio,false);
    assert.equal(side.nativeHdr,false);
    assert.equal(side.directMediaMaterial(),null);
  }
  login.client.close();
  const ordinary=await node('service','win32',{...displayFeatures,winLoginHost:false,hostLockScreen:true});
  await denied(viewer,ordinary,listen);
  win.forget(viewer.id);
  await denied(viewer,win,listen);
});

test('Windows service-mode login requires a live lease and a same-identity service pin, with no stale local fallback', limits, async t => {
  const { windows, node, connect, listen, state, activate } = await fixture(t);
  const mac = await node('mac', 'darwin', displayFeatures);
  const gui = await windows(loginFeatures);
  const first = await connect(gui, mac);
  await approve(first);
  first.client.close();
  assert.equal(gui.trustedLoginPeer(mac.id, 'viewer'), true);
  for (const [trusted, fields] of [
    [[], {}], [[peer(mac)], { id: 'b'.repeat(64) }], [[peer(mac, 'win32')], {}],
  ]) {
    activate(trusted, fields);
    assert.equal(gui.trustedLoginPeer(mac.id, 'viewer'), false);
    await denied(gui, mac, listen);
  }
  for (const changes of [{ viewerOwner: false }, { viewerReserved: false }, { viewerLeaseSupported: false },
    { session: { role: 'host' } }, { pairing: { id: 'pending' } }]) {
    activate([peer(mac)], changes);
    assert.equal(gui.trustedLoginPeer(mac.id, 'viewer'), false);
  }
  activate([peer(mac)]);
  assert.equal(gui.trustedLoginPeer(mac.id, 'viewer'), true);
  const active = await connect(gui, mac, 'ready', locked);
  state.snapshot.trusted = [peer(mac, 'win32')];
  assert.equal(gui.trustedLoginPeer(mac.id, 'viewer'), false);
  assert.equal(active.client.send({ type: 'queryDisplays' }), false);
  assert.equal(active.client.ready, false);

  activate([peer(mac)]);
  const restored = await connect(gui, mac, 'ready', locked);
  gui.forget(mac.id);
  assert.equal(restored.client.ready, false);
  // A pending 'forget' RPC can leave a stale entry visible to the UI.
  assert.equal(gui.viewerTrusted()[0].id, mac.id);
  assert.equal(gui.trustedLoginPeer(mac.id, 'viewer'), false);
  await denied(gui, mac, listen);
});

test('a GUI-only approval survives desktop handoff and stays bound to the same service lease during login', limits, async t => {
  const { node, windows, connect, activate, state } = await fixture(t);
  const mac = await node('mac', 'darwin', displayFeatures);
  activate([], { id: 'b'.repeat(64) });
  const gui = await windows(loginFeatures);
  const first = await connect(gui, mac);
  await approve(first);
  first.client.close();
  assert.deepEqual(gui.trusted(), []);
  assert.equal(gui.viewerTrusted()[0].viewerOnly, true);
  assert.equal(gui.trustedLoginPeer(mac.id, 'viewer'), true);

  const login = await connect(gui, mac, 'ready', locked);
  assert.equal(login.client.loginRequired, true);
  login.client.close();
  assert.equal(gui.trustedLoginPeer(mac.id, 'viewer'), true);
  const desktop = await connect(gui, mac, 'ready');
  assert.equal(desktop.client.loginRequired, false);
  desktop.client.close();

  const next = await connect(gui, mac, 'ready', locked);
  state.snapshot.id = 'c'.repeat(64);
  assert.equal(next.client.send({ type: 'queryDisplays' }), false);
  assert.equal(next.client.ready, false);
  state.snapshot.id = 'b'.repeat(64);

  const inflight = await connect(gui, mac, 'ready', locked);
  const closed = once(inflight.client, 'close');
  assert.equal(inflight.server.openVideo(() => {}), true);
  assert.equal(inflight.client.openVideo(() => assert.fail('lost lease admitted login video')), true);
  state.snapshot.viewerOwner = false;
  assert.equal(gui.trustedLoginPeer(mac.id, 'viewer'), false);
  await closed;
  assert.equal(inflight.client.ready, false);
});

test('viewer display opt-in defaults to the host setting and still requires native video on both sides', limits, async t => {
  const { node, connect } = await fixture(t);
  const remote = await node('remote', 'darwin', displayFeatures);
  for (const [folder, options, outgoing, incoming, video] of [
    ['default-enabled', {}, true, true, true],
    ['default-disabled', { independentDisplay: false }, false, false, true],
    ['host-only', { viewerIndependentDisplay: false }, false, true, true],
    ['non-boolean', { viewerIndependentDisplay: 'true' }, false, true, true],
    ['no-video', { nativeVideo: false, viewerIndependentDisplay: true }, false, false, false],
  ]) {
    const windows = await node(folder, 'win32', { ...displayFeatures, ...options });
    const forward = await connect(windows, remote);
    checkWindowsDisplay(forward, outgoing, video);
    forward.client.close();
    const reverse = await connect(remote, windows);
    checkWindowsDisplay(reverse, incoming, video);
    reverse.client.close();
  }
});

for (const platform of ['darwin', 'win32']) {
  test('Windows GUI remembers a ' + platform + ' host for outgoing sessions only across restarts and service handoffs', limits, async t => {
    const { file, regular, gui, windows, node, state, activate, connect } = await fixture(t);
    const remote = await node('remote', platform);
    activate();
    const first = await connect(gui, remote);
    await approve(first, false);
    first.client.close();
    assert.equal(fs.existsSync(file), false);
    const second = await connect(gui, remote);
    await approve(second);
    second.client.close();

    assert.deepEqual(read(file), { owner: gui.id, peers: [peer(remote, platform)] });
    assert.equal(fs.existsSync(regular), false);
    assert.deepEqual(gui.trusted(), []);
    assert.deepEqual(state.snapshot.trusted, []);
    assert.deepEqual(gui.viewerTrusted(), [{ ...peer(remote, platform), viewerOnly: true }]);
    state.snapshot.trusted = [{ ...peer(remote, platform), name: 'Renamed', extra: 'hidden' }];
    assert.deepEqual(gui.viewerTrusted(), [{ ...peer(remote, platform), name: 'Renamed' }]);
    state.snapshot.trusted = [];
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o077, 0);
    const reloaded = await windows();
    (await connect(reloaded, remote, 'ready')).client.close();
    // Even if presented with the same directory, a service process ignores
    // the GUI's outbound approvals and still demands the pairing code.
    const service = await node('gui', 'win32');
    assert.deepEqual(service.trusted(), []);
    (await connect(remote, service)).client.close();
    state.snapshot = null;
    (await connect(reloaded, remote, 'ready')).client.close();
    const inbound = await connect(remote, reloaded);
    await approve(inbound);
    inbound.client.close();
    assert.deepEqual(reloaded.viewerTrusted(), [peer(remote, platform)]);
    assert.deepEqual(reloaded.trusted(), [peer(remote, platform)]);
    assert.equal(reloaded.forget(remote.id), true);
    assert.deepEqual(read(file).peers, []);
    assert.deepEqual(read(regular).peers, []);
    assert.deepEqual((await windows()).viewerTrusted(), []);
  });
}

test('service approval must match both identities and does not fall back to stale local trust or a matching name', limits, async t => {
  const { gui, regular, node, state, activate, connect, listen } = await fixture(t);
  const remote = await node('remote');
  const namesake = await node('namesake');
  const local = await connect(gui, remote);
  await approve(local);
  local.client.close();
  assert.deepEqual(read(regular).peers, [peer(remote)]);

  activate();
  assert.deepEqual(gui.viewerTrusted(), []);
  (await connect(gui, remote)).client.close();
  activate([peer(remote)], { id: 'b'.repeat(64) });
  assert.deepEqual(gui.viewerTrusted(), [peer(remote)]);
  (await connect(gui, remote)).client.close();
  activate([peer(namesake)]);
  (await connect(gui, remote)).client.close();
  activate([peer(remote), peer(remote, 'win32')]);
  (await connect(gui, remote)).client.close();

  activate([peer(remote), peer(namesake)]);
  assert.equal(gui.viewerTrusted().length, 2);
  const mismatch = gui.dial({ host, port: await listen(namesake), expectedId: remote.id });
  assert.equal((await once(mismatch, 'close'))[0], translate('main.pairing.identityChanged'));
  assert.equal(mismatch.ready, false);
  const trusted = await connect(gui, remote, 'ready');
  assert.equal(gui.forget(remote.id), true);
  assert.equal(trusted.client.ready, false);
  assert.deepEqual(read(regular).peers, []);
  // A delayed service RPC must not silently reinstate outgoing access.
  (await connect(gui, remote)).client.close();
  state.snapshot.trusted = [peer(namesake)];
  assert.deepEqual(gui.viewerTrusted(), [peer(namesake)]);
  state.snapshot.trusted.push(peer(remote));
  const reapproved = await connect(gui, remote, 'ready');
  const closed = once(reapproved.client, 'close');
  state.snapshot.trusted = [];
  await closed;
  assert.equal(reapproved.client.ready, false);
});

test('invalid service state never loads the old local trust file or starts an unreserved viewer', limits, async t => {
  const { regular, file, windows, node, state, activate, connect } = await fixture(t);
  fs.writeFileSync(regular, 'unreadable-local-data');
  activate();
  const gui = await windows();
  assert.deepEqual(gui.viewerTrusted(), []);
  const remote = await node('remote');
  const pair = await connect(gui, remote);
  await approve(pair);
  pair.client.close();
  assert.equal(read(file).owner, gui.id);
  assert.equal(fs.readFileSync(regular, 'utf8'), 'unreadable-local-data');
  for (const value of [
    undefined, {}, new Error('service unavailable'), { id: gui.id, trusted: [] },
    { ...state.snapshot, session: { phase: 'pairing' } }, { ...state.snapshot, viewerOwner: false },
    { ...state.snapshot, viewerLeaseSupported: false }, { ...state.snapshot, viewerReserved: false },
  ]) {
    state.snapshot = value;
    assert.throws(() => gui.dial({ host, port: 0 }), { message: translate('main.pairing.systemStateChanged') });
    assert.deepEqual(gui.viewerTrusted(), [{ ...peer(remote), viewerOnly: true }]);
  }
});

test('identity replacement, lease loss and a mode switch invalidate pairing or an established session', limits, async t => {
  const { gui, file, regular, node, state, activate, connect } = await fixture(t);
  const remote = await node('remote');
  for (const change of [() => { state.snapshot = null; }, () => { state.snapshot.id = 'b'.repeat(64); },
    () => { state.snapshot.viewerOwner = false; }]) {
    activate();
    const pair = await connect(gui, remote);
    change();
    assert.equal(pair.client.approve(true), false);
    assert.equal(pair.client.ready, false);
    assert.equal(fs.existsSync(file), false);
    assert.equal(fs.existsSync(regular), false);
  }
  activate();
  const approved = await connect(gui, remote);
  await approve(approved);
  const closed = once(approved.client, 'close');
  state.snapshot.viewerOwner = false;
  await closed;
  assert.equal(approved.client.ready, false);
  assert.equal(fs.existsSync(regular), false);
});

test('changing the GUI certificate invalidates outgoing approvals and malformed pins cannot introduce another identity', limits, async t => {
  const { dir, file, gui, windows, node, activate } = await fixture(t);
  const remote = await node('remote');
  activate();
  fs.writeFileSync(file, JSON.stringify({ owner: gui.id, peers: [
    peer(gui, 'win32'), { ...peer(remote), id: [remote.id] }, { ...peer(remote), name: 'bad\nname' },
    peer(remote), peer(remote, 'win32'), peer(remote),
  ] }));
  assert.deepEqual((await windows()).viewerTrusted(), []);
  fs.writeFileSync(file, JSON.stringify({ owner: gui.id, peers: [peer(remote)] }));
  assert.deepEqual((await windows()).viewerTrusted(), [{ ...peer(remote), viewerOnly: true }]);
  fs.renameSync(path.join(dir, 'identity.json'), path.join(dir, 'old-identity.json'));
  const updated = await windows();
  assert.notEqual(updated.id, gui.id);
  assert.deepEqual(updated.viewerTrusted(), []);
});

test('forgetting an outgoing approval disconnects immediately and stays revoked in memory on storage failure', limits, async t => {
  const { dir, gui, node, activate, connect } = await fixture(t);
  const remote = await node('remote');
  activate();
  const pair = await connect(gui, remote);
  await approve(pair);
  fs.renameSync(dir, dir + '-offline');
  assert.throws(() => gui.forget(remote.id), { code: 'ENOENT' });
  assert.equal(pair.client.ready, false);
  assert.deepEqual(gui.viewerTrusted(), []);
  (await connect(gui, remote)).client.close();
});

test('a failed outgoing approval write cannot authorize a reconnect or spill into ordinary trust', limits, async t => {
  const { file, regular, gui, windows, node, activate, connect } = await fixture(t);
  const remote = await node('remote');
  activate();
  const pair = await connect(gui, remote);
  fs.mkdirSync(file); // Block the atomic rename into the dedicated outgoing file.
  const closed = once(pair.client, 'close');
  assert.equal(pair.client.approve(true), true);
  assert.equal(pair.server.approve(true), true);
  assert.equal((await closed)[0], translate('main.pairing.saveTrustFailed'));
  assert.deepEqual(gui.viewerTrusted(), []);
  assert.equal(fs.existsSync(regular), false);
  (await connect(gui, remote)).client.close();
  await assert.rejects(windows(), { message: translate('main.pairing.unreadableStorage') });
});
