'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServiceHostIpc, sanitizeHostStatus, validateIpcRequest } = require('../src/main/win-service-host.cjs');
const { createWinServiceClient } = require('../src/main/win-service-client.cjs');

function checkLease(status, reserved, owner, supported = true) {
  assert.equal(status.viewerLeaseSupported, supported);
  assert.equal(status.viewerReserved, reserved);
  assert.equal(status.viewerOwner, owner);
}

async function fixture(t, options = {}) {
  const dir = process.platform === 'win32' ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'ur-view-'));
  const pipePath = dir ? path.join(dir, 'v.sock') : '\\\\.\\pipe\\UniRemoteTestViewer_' + randomUUID();
  const clients = [];
  const changes = [];
  const source = {
    enabled: true, listening: true, session: null, pairing: null,
    // The server must derive the flags itself, even for inconsistent input.
    viewerReserved: true, viewerOwner: true, viewerLeaseSupported: false,
    trusted: [{ id: 'a'.repeat(64), name: 'Mac', platform: 'darwin', key: 'private-key' }],
    proof: 'private-proof',
  };
  const ipc = createServiceHostIpc({
    pipePath, platform: 'darwin', sidRefreshMs: 0, getStatus: () => source,
    setEnabled: value => changes.push(value), forget: id => changes.push(id),
    ...options,
  });
  t.after(async () => {
    for (const client of clients) client.close();
    await ipc.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    assert.deepEqual(changes, []);
  });
  await ipc.ready;

  async function connect() {
    const events = new EventEmitter();
    const client = createWinServiceClient({
      pipePath, platform: 'win32', serviceExe: 'mock', pollMs: 0,
      onStatus: status => events.emit('status', status),
      onDisconnect: () => events.emit('disconnect'),
    });
    clients.push(client);
    await client.connectPipe({ keepReconnecting: false });
    await client.sendCommand('status');
    return {
      client,
      next: async (name = 'status') => (await once(events, name, { signal: AbortSignal.timeout(3000) }))[0],
    };
  }
  return { ipc, source, connect };
}

test('viewer IPC requires a correlated request, takes no caller-supplied owner and defaults old status to unsupported', () => {
  for (const cmd of ['acquireViewer', 'releaseViewer']) {
    assert.equal(validateIpcRequest({ cmd, reqId: 1 }).ok, true);
    assert.equal(validateIpcRequest({ cmd }).ok, false);
    assert.equal(validateIpcRequest({ cmd, reqId: {} }).ok, false);
    for (const field of ['id', 'viewerOwner', 'viewerReserved', 'enabled', 'remember']) {
      assert.equal(validateIpcRequest({ cmd, reqId: 1, [field]: true }).ok, false);
    }
  }
  checkLease(sanitizeHostStatus({ mode: 'service' }), false, false, false);
  checkLease(sanitizeHostStatus({ viewerLeaseSupported: 1, viewerReserved: 'yes', viewerOwner: true }), false, false, false);
  checkLease(sanitizeHostStatus({ viewerReserved: true, viewerOwner: true }), false, false, false);
  checkLease(sanitizeHostStatus({ viewerLeaseSupported: true, viewerOwner: true }), false, false);
});

test('simultaneous viewers have one winner, distinct status pushes and owner-only release', async t => {
  const { ipc, connect } = await fixture(t);
  const peers = await Promise.all([connect(), connect()]);
  for (const peer of peers) checkLease(peer.client.lastHostStatus, false, false);
  assert.equal(ipc.viewerReserved, false);
  const pushes = peers.map(peer => peer.next());
  const results = await Promise.allSettled(peers.map(peer => peer.client.sendCommand('acquireViewer')));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const winner = results.findIndex(result => result.status === 'fulfilled');
  const owner = peers[winner].client;
  const observer = peers[1 - winner].client;
  checkLease(results[winner].value, true, true);
  assert.equal(ipc.viewerReserved, true);
  for (const [index, status] of (await Promise.all(pushes)).entries()) {
    checkLease(status, true, index === winner);
    assert.equal(status.enabled, true);
    assert.equal(status.listening, true);
    assert.equal(status.trusted.length, 1);
    assert.doesNotMatch(JSON.stringify(status), /private-|socket|ownerId/);
  }
  await assert.rejects(observer.sendCommand('releaseViewer'));
  await assert.rejects(owner.sendCommand('acquireViewer'));
  checkLease(await observer.sendCommand('status'), true, false);
  checkLease(await owner.sendCommand('status'), true, true);
  const refresh = peers.map(peer => peer.next());
  ipc.notifyStatus();
  for (const [index, status] of (await Promise.all(refresh)).entries()) checkLease(status, true, index === winner);
  const released = peers.map(peer => peer.next());
  checkLease(await owner.sendCommand('releaseViewer'), false, false);
  assert.equal(ipc.viewerReserved, false);
  for (const status of await Promise.all(released)) checkLease(status, false, false);
  await assert.rejects(owner.sendCommand('releaseViewer'));
  checkLease(await observer.sendCommand('acquireViewer'), true, true);
});

test('all incoming phases, pending pairing and unavailable service state block acquisition', async t => {
  const { ipc, source, connect } = await fixture(t);
  const { client } = await connect();
  for (const phase of ['connecting', 'negotiating', 'pairing', 'streaming', 'closing']) {
    source.session = { phase };
    await assert.rejects(client.sendCommand('acquireViewer'));
    assert.equal(ipc.viewerReserved, false);
  }
  source.session = null;
  source.pairing = { id: 'waiting' };
  await assert.rejects(client.sendCommand('acquireViewer'));
  source.pairing = null;
  source.enabled = false;
  checkLease(await client.sendCommand('acquireViewer'), true, true);
  assert.equal((await client.sendCommand('releaseViewer')).enabled, false);
  const missing = await fixture(t, { getStatus: () => null });
  const other = await missing.connect();
  await assert.rejects(other.client.sendCommand('acquireViewer'));
  assert.equal(missing.ipc.viewerReserved, false);
});

test('closing the owner pipe revokes its lease and a reconnected client has no ownership', async t => {
  const { ipc, connect } = await fixture(t);
  const { client } = await connect();
  await client.sendCommand('acquireViewer');
  const observer = await connect();
  checkLease(observer.client.lastHostStatus, true, false);
  const bystander = await connect();
  bystander.client.close();
  checkLease(await client.sendCommand('status'), true, true);
  const released = observer.next();
  client.disconnectPipe();
  assert.equal(client.lastHostStatus, null);
  await assert.rejects(client.sendCommand('acquireViewer'));
  await assert.rejects(client.sendCommand('releaseViewer'));
  assert.equal(client.connected, false);
  checkLease(await released, false, false);
  assert.equal(ipc.viewerReserved, false);
  await observer.client.sendCommand('acquireViewer');
  await client.connectPipe({ keepReconnecting: false });
  checkLease(await client.sendCommand('status'), true, false);
  await assert.rejects(client.sendCommand('releaseViewer'));
  await ipc.close();
  assert.equal(ipc.viewerReserved, false);
});

test('a conflicting incoming session prevents a successful release and the GUI drops its own pipe', async t => {
  const { ipc, source, connect } = await fixture(t);
  const owner = await connect();
  await owner.client.sendCommand('acquireViewer');
  const observer = await connect();
  const released = observer.next();
  source.session = { phase: 'connecting' };
  await assert.rejects(owner.client.sendCommand('releaseViewer'));
  checkLease(await released, false, false);
  assert.equal(owner.client.connected, false);
  assert.equal(ipc.viewerReserved, false);
  await assert.rejects(observer.client.sendCommand('acquireViewer'));
});

test('changing the console user invalidates old pipe handles and drops the reservation', async t => {
  let sid = 'S-1-5-21-1-2-3-1001';
  const { ipc, connect } = await fixture(t, {
    getConsoleUserSid: () => sid,
    applyDacl: () => ({ ok: true }),
  });
  const owner = await connect();
  await owner.client.sendCommand('acquireViewer');
  const observer = await connect();
  ipc.syncDacl();
  assert.equal(ipc.viewerReserved, true);
  const disconnected = [owner.next('disconnect'), observer.next('disconnect')];
  sid = 'S-1-5-21-1-2-3-1002';
  ipc.syncDacl();
  await Promise.all(disconnected);
  assert.equal(ipc.viewerReserved, false);
  assert.equal(owner.client.lastHostStatus, null);
  const current = await connect();
  checkLease(await current.client.sendCommand('acquireViewer'), true, true);
});

function fakePipe(t, options = {}) {
  const socket = Object.assign(new EventEmitter(), {
    writable: true, destroyed: false, requests: [],
    setEncoding() {},
    write(line) { this.requests.push(JSON.parse(line)); },
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.emit('close');
    },
    reply(data) { this.emit('data', JSON.stringify({ ok: true, reqId: this.requests.at(-1).reqId, data }) + '\n'); },
  });
  const client = createWinServiceClient({
    platform: 'win32', serviceExe: 'mock', pollMs: 0,
    netModule: { createConnection: () => socket },
    ...options,
  });
  t.after(() => client.close());
  const opening = client.connectPipe({ keepReconnecting: false });
  return { client, socket, opening };
}

test('a newer status in the same pipe read wins and a closed socket cannot restore its own cached lease', async t => {
  const { client, socket, opening } = fakePipe(t);
  socket.emit('connect');
  await opening;
  const ready = client.waitForPipeReady();
  await Promise.resolve();
  const status = { mode: 'service', viewerLeaseSupported: true };
  const reply = { ok: true, reqId: socket.requests[0].reqId, data: status };
  const push = { event: 'status', data: { ...status, viewerReserved: true } };
  socket.emit('data', JSON.stringify(reply) + '\n' + JSON.stringify(push) + '\n');
  checkLease(await ready, true, false);
  checkLease(client.lastHostStatus, true, false);

  const other = fakePipe(t, { onStatus: () => other.client.disconnectPipe() });
  other.socket.emit('connect');
  await other.opening;
  const owner = { event: 'status', data: { ...push.data, viewerOwner: true } };
  other.socket.emit('data', JSON.stringify(push) + '\n' + JSON.stringify(owner) + '\n');
  assert.equal(other.client.connected, false);
  assert.equal(other.client.lastHostStatus, null);
});

test('a legacy host cannot grant a lease, including by acknowledging a viewer command without ownership', async t => {
  const legacy = fakePipe(t);
  legacy.socket.emit('connect');
  await legacy.opening;
  const status = legacy.client.sendCommand('status');
  legacy.socket.reply({ mode: 'service' });
  checkLease(await status, false, false, false);
  await assert.rejects(legacy.client.sendCommand('acquireViewer'));
  assert.equal(legacy.socket.requests.length, 1);

  const invalid = fakePipe(t);
  invalid.socket.emit('connect');
  await invalid.opening;
  const acquiring = invalid.client.sendCommand('acquireViewer');
  invalid.socket.reply({ mode: 'service', viewerReserved: true, viewerLeaseSupported: true });
  await assert.rejects(acquiring);
  assert.equal(invalid.socket.destroyed, true);
});

test('timeouts fail closed for both role changes and an abandoned connection cannot come back', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const cmd of ['acquireViewer', 'releaseViewer']) {
    const { client, socket, opening } = fakePipe(t);
    socket.emit('connect');
    await opening;
    const result = client.sendCommand(cmd, {}, { timeoutMs: 50 });
    t.mock.timers.tick(50);
    await assert.rejects(result);
    assert.equal(socket.destroyed, true);
    assert.equal(client.connected, false);
    assert.equal(client.lastHostStatus, null);
    assert.equal(socket.requests.length, 1);
  }
  const { client, socket, opening } = fakePipe(t);
  client.disconnectPipe();
  socket.emit('connect');
  await assert.rejects(opening);
  assert.equal(client.connected, false);
});
