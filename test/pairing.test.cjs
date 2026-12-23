'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { makePairing } = require('../src/main/pairing.cjs');

const host = '127.0.0.1';

async function setup(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uni-pair-'));
  const servers = [], sessions = [];
  t.after(async () => {
    for (const session of sessions) session.close();
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const node = (folder, name, platform) => makePairing({ dir: path.join(root, folder), name, platform, ...options });
  const alice = () => node('a', '设计机', 'darwin');
  const bob = () => node('b', '工作台', 'win32');
  const a = await alice(), b = await bob();
  async function listen(receiver, onSession, allowAddress = address => address === host) {
    const server = await receiver.listen({
      host, port: 0, allowAddress,
      onSession(session, address) { assert.equal(address, host); sessions.push(session); onSession(session); },
    });
    servers.push(server);
    assert.equal(server.maxConnections, 8);
    return server.address().port;
  }
  async function connect(from = a, to = b, event = 'pair') {
    let serverSide;
    const inbound = new Promise(resolve => {
      serverSide = session => session.once(event, value => resolve([session, value]));
    });
    const port = await listen(to, serverSide);
    const client = from.dial({ host, port });
    sessions.push(client);
    assert.equal(client.ready, false);
    const [[server, remote], [local]] = await Promise.all([inbound, once(client, event)]);
    if (event === 'pair') {
      assert.match(local.code, /^\d{8}$/);
      assert.equal(local.code, remote.code);
      assert.equal(local.peer.id, to.id);
      assert.equal(remote.peer.id, from.id);
    }
    return { client, server, code: local.code };
  }
  return { a, b, root, node, alice, bob, connect, listen };
}

async function approve({ client, server }, first, second) {
  const ready = Promise.all([once(client, 'ready'), once(server, 'ready')]);
  assert.equal(client.approve(first), true);
  assert.equal(client.approve(first), false);
  assert.equal(client.send({ type: 'input' }), false);
  assert.equal(server.approve(second), true);
  await ready;
  assert.equal(server.ready && client.ready, true);
}

test('independent TLS identities, two confirmations, bounded messaging, heartbeat and mutual pins', { timeout: 6000 }, async t => {
  const { a, b, alice, bob, connect, root } = await setup(t, { heartbeatMs: 40 });
  assert.notEqual(a.id, b.id);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(root, 'a', 'identity.json')).mode & 0o077, 0);
  const first = await connect();
  const { client, server } = first;
  assert.equal(server.send({ sdp: 'sensitive' }), false);
  assert.equal(client.approve('yes'), false);
  await approve(first, true, true);
  assert.deepEqual(a.trusted(), [{ id: b.id, name: '工作台', platform: 'win32' }]);
  assert.deepEqual(b.trusted(), [server.peer]);
  const message = once(client, 'message');
  assert.equal(server.send({ text: '中文'.repeat(9000) }), true);
  assert.deepEqual((await message)[0], { text: '中文'.repeat(9000) });
  assert.equal(client.send({ text: 'x'.repeat(300000) }), false);
  assert.equal(client.send('text'), false);
  assert.ok((await once(client, 'latency'))[0] >= 0);
  const ended = once(server, 'close');
  client.close();
  assert.equal(client.ready, false);
  assert.equal(client.send({ type: 'input' }), false);
  await ended;

  const a2 = await alice(), b2 = await bob();
  assert.equal(a2.id, a.id);
  assert.equal(b2.id, b.id);
  const reverse = await connect(b2, a2, 'ready');
  const disconnected = once(reverse.client, 'close');
  assert.equal(a2.forget(b2.id), true);
  assert.equal(reverse.server.ready, false);
  await disconnected;
  assert.equal(reverse.client.ready, false);
  assert.deepEqual((await alice()).trusted(), []);
  assert.equal(b2.trusted().length, 1);
  await connect(a2, b2); // One-sided revocation must force BOTH back through code comparison.
});

test('remembering requires two explicit choices and does not follow names, addresses or replaced certificates', { timeout: 6000 }, async t => {
  const { a, b, node, connect } = await setup(t);
  const single = await connect();
  await approve(single, true, false);
  assert.deepEqual(a.trusted(), []);
  assert.deepEqual(b.trusted(), []);
  single.client.close();
  const mutual = await connect();
  await approve(mutual, true, true);
  mutual.client.close();
  const replacement = await node('different', '工作台', 'win32');
  const fresh = await connect(a, replacement);
  assert.equal(fresh.client.ready, false);
  assert.equal(fresh.client.peer.id, replacement.id);
  assert.equal(a.trusted()[0].id, b.id);
});

test('revocation survives storage failure in memory and disconnects the current peer', {timeout:5000},async t=>{
  const {a,b,connect,root}=await setup(t);
  const pair=await connect();
  await approve(pair,true,true);
  const off=once(pair.server,'close');
  fs.renameSync(path.join(root,'a'),path.join(root,'offline'));
  assert.throws(()=>a.forget(b.id),{code:'ENOENT'});
  await off;
  assert.equal(pair.client.ready,false);
  assert.deepEqual(a.trusted(),[]);
  const again=await connect();
  assert.equal(again.server.ready,false);
});

test('reject and timeout terminate both sessions without new trust or preauthorization messages', { timeout: 5000 }, async t => {
  const { a, b, connect } = await setup(t, { timeoutMs: 450 });
  for (const reject of [true, false]) {
    const { client, server } = await connect();
    const closed = Promise.all([once(server, 'close'), once(client, 'close')]);
    client.approve(true);
    await wait(15);
    assert.equal(server.ready, false);
    assert.equal(server.send({ type: 'input' }), false);
    if (reject) server.close('拒绝');
    await closed;
    assert.equal(client.approve(true), false);
    assert.equal(server.approve(true), false);
    assert.deepEqual(a.trusted(), []);
    assert.deepEqual(b.trusted(), []);
  }
});

test('address filter, self connection and discovery identity mismatch fail closed', { timeout: 5000 }, async t => {
  const { a, b, listen } = await setup(t);
  let admitted = false;
  let port = await listen(b, () => { admitted = true; }, () => false);
  await once(a.dial({ host, port }), 'close');
  assert.equal(admitted, false);
  port = await listen(b, () => {});
  const unexpected = a.dial({ host, port, expectedId: '0'.repeat(64) });
  assert.match((await once(unexpected, 'close'))[0], /身份/);
  await once(b.dial({ host, port }), 'close');
});

test('wire refuses absent certificate, malformed/oversized frames, and application data before consent', { timeout: 5000 }, async t => {
  const { b, listen, root } = await setup(t);
  let paired = 0, delivered = 0;
  const port = await listen(b, session => {
    session.on('ready', () => paired++);
    session.on('message', () => delivered++);
  });
  const credentials = JSON.parse(fs.readFileSync(path.join(root, 'a', 'identity.json')));
  for (const line of [null, 'broken\n', 'x'.repeat(262145), '{"type":"message","payload":{"key":"A"}}\n']) {
    const socket = tls.connect({ host, port, ALPNProtocols: ['uni-remote/1'], minVersion: 'TLSv1.3',
      rejectUnauthorized: false, ...(line === null ? {} : credentials) });
    socket.on('error', () => {});
    socket.resume();
    const done = new Promise(resolve => socket.once('close', resolve));
    socket.once('secureConnect', () => {
      if (line !== null) socket.write('{"type":"hello","name":"A","platform":"win32","known":false}\n' + line);
    });
    await done;
  }
  assert.equal(paired, 0);
  assert.equal(delivered, 0);
});

test('lost application heartbeat closes a live TLS socket and invalidates its authorization', { timeout: 4000 }, async t => {
  const { b, listen, root } = await setup(t, { heartbeatMs: 35 });
  let ready = false;
  let session;
  let finish;
  const closed = new Promise(resolve => { finish = resolve; });
  const port = await listen(b, inbound => {
    session = inbound;
    inbound.on('pair', () => inbound.approve(false));
    inbound.on('ready', () => { ready = true; });
    inbound.on('close', finish);
  });
  const credentials = JSON.parse(fs.readFileSync(path.join(root, 'a', 'identity.json')));
  const socket = tls.connect({ host, port, ALPNProtocols: ['uni-remote/1'], minVersion: 'TLSv1.3',
    rejectUnauthorized: false, ...credentials });
  t.after(() => socket.destroy());
  socket.on('error', () => {});
  socket.resume();
  await once(socket, 'secureConnect');
  assert.equal(socket.getProtocol(), 'TLSv1.3');
  socket.write('{"type":"hello","name":"A","platform":"darwin","known":false}\n' +
    '{"type":"approve","remember":false}\n{"type":"confirmed"}\n');
  assert.match(await closed, /心跳/);
  assert.equal(ready, true);
  assert.equal(session.ready, false);
  assert.equal(session.send({ type: 'input' }), false);
  assert.deepEqual(b.trusted(), []);
});
