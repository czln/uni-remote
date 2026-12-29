'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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
  const windows = () => node('gui', 'win32', {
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
  async function connect(from, to, event = 'pair') {
    function started(session) {
      return new Promise(resolve => {
        for (const name of ['pair', 'ready', 'close']) {
          session.once(name, value => resolve({ session, name, value }));
        }
      });
    }
    let resolve;
    const accepted = new Promise(done => { resolve = done; });
    const port = await listen(to, session => resolve(started(session)));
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
  return { dir, regular, file, gui, windows, node, state, activate, listen, connect };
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

    // Even a mutually remembered Windows viewer cannot enter Mac login mode
    // or obtain a locked host's display hints through the new capability.
    const port = await listen(remote, () => assert.fail('locked host admitted viewer'), () => true);
    const locked = windows.dial({ host, port, expectedId: remote.id });
    await once(locked, 'close');
    assert.equal(locked.ready, false);
    assert.equal(locked.displayHints, false);
    assert.equal(locked.loginRequired, false);
  });
}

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
