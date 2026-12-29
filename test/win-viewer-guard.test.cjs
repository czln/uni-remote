'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: tick } = require('node:timers/promises');
const { createWinViewerLease } = require('../src/main/win-viewer-lease.cjs');
const { createWinServiceClient, parseServiceStatusJson } = require('../src/main/win-service-client.cjs');

function fixture(overrides = {}) {
  const state = { service: true, available: true, calls: [], connected: [], stopped: [], errors: [] };
  const client = {
    connected: true,
    lastHostStatus: {
      mode: 'service', viewerLeaseSupported: true, viewerReserved: false, viewerOwner: false, session: null,
    },
    async sendCommand(cmd, args, options) {
      assert.deepEqual(args, {});
      assert.deepEqual(options, { autoConnect: false });
      state.calls.push(cmd);
      if (overrides.send) await overrides.send(cmd, state, client);
      const active = cmd === 'acquireViewer';
      Object.assign(client.lastHostStatus, { viewerReserved: active, viewerOwner: active });
      lease.changed(); // The real service sends a status before the acknowledgement.
      return client.lastHostStatus;
    },
  };
  const lease = createWinViewerLease({
    client, serviceActive: () => state.service,
    refresh: async () => { if (overrides.refresh) await overrides.refresh(state, client); },
    available: () => state.available,
    connect(payload) {
      if (overrides.fail) throw Error('invalid dial');
      state.connected.push(payload);
    },
    update() {},
    warn(message) { state.errors.push(message); },
    stop(message) { state.stopped.push(message); lease.end(); },
  });
  return { state, client, lease };
}

test('viewer rechecks the service at dial time and blocks double dial until release finishes', async () => {
  const { lease, state } = fixture({ refresh: s => { s.service = true; } });
  state.service = false;
  const request = { host: '192.168.1.20' };
  const opened = lease.dial(request);
  assert.equal(lease.pending, true);
  await assert.rejects(lease.dial(request));
  await opened;
  assert.equal(lease.pending, false);
  assert.equal(lease.busy(), true);
  assert.deepEqual(state.connected, [request]);
  assert.deepEqual(state.calls, ['acquireViewer']);
  lease.end();
  lease.end();
  assert.equal(lease.pending, true);
  await assert.rejects(lease.dial(request));
  await tick();
  assert.equal(lease.busy(), false);
  assert.deepEqual(state.calls, ['acquireViewer', 'releaseViewer']);
});

test('viewer does not dial on a contested, old, disconnected or unverified host service', async () => {
  for (const refresh of [
    () => { throw Error('SCM unavailable'); },
    (_, c) => { c.lastHostStatus.viewerLeaseSupported = false; },
    (_, c) => { c.lastHostStatus.session = { role: 'host', phase: 'pairing' }; },
    (_, c) => { c.lastHostStatus.pairing = { id: 'pending' }; },
    (_, c) => { c.lastHostStatus.viewerReserved = true; },
    (_, c) => { c.connected = false; },
    (_, c) => { c.lastHostStatus = null; },
  ]) {
    const { state, lease } = fixture({ refresh });
    await assert.rejects(lease.dial({}));
    assert.equal(lease.pending, false);
    assert.deepEqual(state.connected, []);
    assert.deepEqual(state.calls, []);
  }
});

test('viewer releases the exact reservation after a failed dial or a lock during acquisition', async () => {
  for (const options of [
    { fail: true },
    { send: (_, s) => { s.available = false; } },
  ]) {
    const { lease, state } = fixture(options);
    await assert.rejects(lease.dial({}));
    await tick();
    assert.deepEqual(state.calls, ['acquireViewer', 'releaseViewer']);
    assert.deepEqual(state.connected, []);
    assert.equal(lease.busy(), false);
  }
});

test('a cancelled viewer cannot start after SCM query or delayed reservation completes', async () => {
  for (const phase of ['refresh', 'send']) {
    const deferred = Promise.withResolvers();
    const { state, lease } = fixture({ [phase]: () => deferred.promise });
    const opening = lease.dial({});
    await tick();
    assert.equal(lease.pending, true);
    lease.cancelPending();
    deferred.resolve();
    await opening;
    await tick();
    assert.deepEqual(state.calls, phase === 'refresh' ? [] : ['acquireViewer', 'releaseViewer']);
    assert.deepEqual(state.connected, []);
    assert.equal(lease.busy(), false);
  }
});

test('losing the owning pipe or service ends a viewer and never releases via a replacement connection', async () => {
  for (const change of [
    (_, c) => { c.connected = false; },
    (_, c) => { c.lastHostStatus.viewerOwner = false; },
    (_, c) => { c.lastHostStatus.viewerReserved = false; },
    (_, c) => { c.lastHostStatus.viewerLeaseSupported = false; },
    (_, c) => { c.lastHostStatus.session = { role: 'host' }; },
    s => { s.service = false; },
  ]) {
    const { state, client, lease } = fixture();
    await lease.dial({});
    change(state, client);
    lease.changed();
    lease.changed();
    assert.equal(state.stopped.length, 1);
    assert.deepEqual(state.calls, ['acquireViewer']);
  }
});

test('a local viewer needs no SYSTEM access and stops when service mode becomes active', async () => {
  const { state, lease } = fixture();
  state.service = false;
  await lease.dial({});
  assert.equal(state.connected.length, 1);
  lease.changed();
  assert.deepEqual(state.stopped, []);
  state.service = true;
  lease.changed();
  assert.equal(state.stopped.length, 1);
  assert.deepEqual(state.calls, []);
});

test('SCM errors, incomplete and transitioning status never authorize unreserved connections', async () => {
  for (const val of ['', 'warning', 'null', '{}', '{"running":"false","installed":true}',
    '{"running":true,"installed":false}', '{"running":false,"installed":true,"statusKnown":false}']) {
    assert.ok(parseServiceStatusJson(val, true).error);
  }
  assert.equal(parseServiceStatusJson('', false).error, undefined);
  assert.equal(parseServiceStatusJson('{"running":false,"installed":false,"statusKnown":true}', true).error, undefined);
  const client = createWinServiceClient({ platform: 'win32', serviceExe: 'mock',
    execFile: (_file, _args, _opts, cb) => cb(Error('failure'), '{"running":false,"installed":false}', '') });
  try { assert.ok((await client.queryStatus()).error); }
  finally { client.close(); }
});
