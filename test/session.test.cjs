'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { setImmediate, setTimeout: sleep } = require('node:timers/promises');
const { makePairing } = require('../src/main/pairing.cjs');
const { Controller } = require('../src/main/session.cjs');
test('4K negotiates at most 60 fps, preserving lower frame rates and smaller high-refresh modes',()=>{
  const select=require('../src/main/session.cjs').quality;
  assert.deepEqual(select({width:3840,height:2160,fps:120}),{width:3840,height:2160,fps:60});
  assert.equal(select({width:3840,height:2160,fps:30}).fps,30);
  assert.equal(select({width:2560,height:1600,fps:120}).fps,120);
});

// Real encrypted loopback with two independent identities. Only the OS capture,
// input, and renderer boundaries are faked. No screen, LAN or real keys are used.
const address = '127.0.0.1';
const isLocal = ip => ip === address;
const quality = { width: 3024, height: 1964, fps: 120 };
const key = { type: 'key', code: 'KeyZ', down: true };
const sdp = ['v=0', 'o=- 100 1 IN IP4 127.0.0.1', 's=-', 't=0 0',
  'm=video 9 UDP/TLS/RTP/SAVPF 96', 'a=fingerprint:sha-256 ' + Array(32).fill('AB').join(':'), ''].join('\r\n');
const offer = { type: 'offer', sdp };
const answer = { type: 'answer', sdp };
const ice = { type: 'ice', candidate: { sdpMLineIndex: 0,
  candidate: 'candidate:1 1 udp 2122260223 127.0.0.1 54545 typ host generation 0' } };

async function until(predicate, description) {
  const deadline = Date.now() + 2500;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail('Timeout waiting for ' + description);
    await sleep(3);
  }
}

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uni-session-'));
  const nodes = [];
  t.after(async () => {
    for (const side of nodes) side.controller.stop();
    await Promise.all(nodes.map(side => new Promise(resolve => side.listener.close(resolve))));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function endpoint(name, platform, enabled) {
    const state = { enabled, session: null, error: '', devices: [] };
    const pairing = await makePairing({ dir: path.join(dir, name), name, platform, timeoutMs: 4000 });
    const side = {
      state, pairing, phases: [], events: [], ends: [], preparations: 0, inputs: [], releases: 0,
      get id() { return state.session?.id; },
      get phase() { return state.session?.phase; },
      command(action, payload) { side.controller.command(side.id, action, payload); },
      eventsOf(type) { return side.events.filter(event => event.type === type).map(event => event.body); },
      source(sourceId = 'screen:7:0') {
        return { sourceId, input: {
          handle(event) { side.inputs.push(event); },
          releaseAll() { side.releases++; },
        } };
      },
      prepare: () => side.source(),
    };
    side.controller = new Controller({
      pairing, state, isLocal,
      update() { side.phases.push(side.phase); },
      emit(type, body) { side.events.push({ type, body }); },
      onEnd(role) { side.ends.push(role); },
      onPair() {},
      prepare() { side.preparations++; return side.prepare(); },
    });
    side.listener = await pairing.listen({
      host: address, port: 0, allowAddress: isLocal,
      onSession: (session, ip) => side.controller.incoming(session, ip),
    });
    side.port = side.listener.address().port;
    nodes.push(side);
    return side;
  }
  const viewer = await endpoint('控制电脑', 'darwin', false);
  const host = await endpoint('共享电脑', 'win32', true);
  return { viewer, host };
}

async function pair(viewer, host) {
  viewer.controller.connect(address, host.port, quality);
  await until(() => viewer.phase === 'pairing' && host.phase === 'pairing', 'both pairing prompts');
  assert.equal(viewer.state.session.code, host.state.session.code);
  assert.equal(viewer.state.session.peer.id, host.pairing.id);
  assert.equal(host.state.session.peer.id, viewer.pairing.id);
  assert.notEqual(viewer.id, host.id);
}

function approve(viewer, host, remember = false) {
  viewer.command('approve', remember);
  host.command('approve', remember);
}

async function begin(viewer, host) {
  await until(() => host.eventsOf('begin').some(event => event.id === host.id) &&
    viewer.eventsOf('begin').some(event => event.id === viewer.id), 'both session starts');
  assert.deepEqual(host.eventsOf('begin').at(-1), {
    id: host.id, role: 'host', settings: quality, sourceId: 'screen:7:0',
  });
  assert.deepEqual(viewer.eventsOf('begin').at(-1), { id: viewer.id, role: 'viewer', settings: quality });
}

async function negotiate(viewer, host, watchingFirst = false) {
  await begin(viewer, host);
  const before = host.inputs.length;
  viewer.command('input', key);
  host.command('signal', offer);
  host.command('signal', ice);
  await until(() => viewer.eventsOf('signal').some(event => event.id === viewer.id && event.signal.type === 'ice'),
    'offer and ICE');
  assert.deepEqual(viewer.eventsOf('signal').slice(-2), [
    { id: viewer.id, signal: offer }, { id: viewer.id, signal: ice },
  ]);
  viewer.command('signal', answer);
  await until(() => host.eventsOf('signal').some(event => event.id === host.id && event.signal.type === 'answer'),
    'answer');
  assert.equal(host.phase, 'negotiating');
  assert.equal(host.inputs.length, before);
  if (watchingFirst) {
    viewer.command('watching');
    viewer.command('input', key);
    // Same-channel ICE supplies an ordering barrier for the early input packet.
    viewer.command('signal', ice);
    await until(() => host.eventsOf('signal').some(e => e.id === host.id && e.signal.type === 'ice'),
      'packets following early viewer input');
    assert.equal(host.inputs.length, before);
    host.controller.command('expired-id', 'mediaReady');
    assert.equal(host.phase, 'negotiating');
    host.command('mediaReady');
  } else {
    host.command('mediaReady');
    assert.equal(host.phase, 'negotiating');
    viewer.command('watching');
  }
  await until(() => viewer.phase === 'streaming' && host.phase === 'streaming', 'first frame notification');
}

async function ended(viewer, host) {
  await until(() => !viewer.controller.active && !host.controller.active, 'both sessions closed');
  assert.equal(viewer.state.session, null);
  assert.equal(host.state.session, null);
}

test('both users must approve before preparation, signaling or input; cancellation invalidates queued commands', async t => {
  const { viewer, host } = await setup(t);
  await pair(viewer, host);
  const oldId = viewer.id;
  const oldHost = host.id;
  const transport = viewer.controller.active.link;
  assert.equal(transport.send({ type: 'start', settings: quality }), false);
  host.command('signal', offer);
  viewer.command('watching');
  viewer.command('input', key);
  viewer.command('approve', true);
  assert.equal(viewer.phase, 'waiting');
  host.controller.command('invalid-id', 'approve', true);
  assert.equal(host.phase, 'pairing');
  host.controller.stop();
  await ended(viewer, host);
  viewer.controller.command(oldId, 'approve', true);
  host.controller.command(oldHost, 'approve', true);
  assert.equal(transport.send({ type: 'input', event: key }), false);
  assert.equal(host.preparations, 0);
  assert.deepEqual(host.inputs, []);
  assert.deepEqual(host.events, []);
  assert.deepEqual(viewer.events, []);
  assert.deepEqual(host.pairing.trusted(), []);
  assert.deepEqual(viewer.pairing.trusted(), []);
});

test('authorized negotiation, focus reset, disconnect, trusted re-entry, stale IDs and immediate revocation', async t => {
  const { viewer, host } = await setup(t);
  await pair(viewer, host);
  approve(viewer, host, true);
  await negotiate(viewer, host, true);
  const oldId = viewer.id, oldHostId = host.id;
  const oldLink = viewer.controller.active.link;
  const reset = { type: 'reset' };
  viewer.command('input', key);
  viewer.command('input', reset);
  await until(() => host.inputs.length === 2, 'key and focus reset');
  assert.deepEqual(host.inputs, [key, reset]);
  viewer.controller.stop();
  await ended(viewer, host);
  assert.equal(host.releases, 1);
  assert.deepEqual(host.ends, ['host']);
  assert.deepEqual(viewer.ends, ['viewer']);
  assert.equal(oldLink.send({ type: 'input', event: key }), false);

  viewer.controller.connect(address, host.port, quality);
  await negotiate(viewer, host);
  assert.notEqual(viewer.id, oldId);
  assert.notEqual(host.id, oldHostId);
  assert.equal(host.phases.filter(p => p === 'pairing').length, 1);
  viewer.controller.command(oldId, 'input', key);
  host.controller.command(oldHostId, 'failure', '过期的捕获失败');
  const move = { type: 'move', x: 0.25, y: 0.5 };
  viewer.command('input', move);
  await until(() => host.inputs.length >= 3, 'current session input');
  assert.deepEqual(host.inputs, [key, reset, move]);
  const currentId = viewer.id;
  assert.equal(host.pairing.forget(viewer.pairing.id), true);
  assert.equal(host.controller.active, null);
  assert.equal(host.releases, 2);
  viewer.controller.command(currentId, 'input', key);
  await ended(viewer, host);
  assert.deepEqual(host.inputs, [key, reset, move]);
  await pair(viewer, host);
  assert.equal(host.preparations, 2);
});

test('disabled receiver and busy sessions reject admission; disabled incoming still permits outgoing', async t => {
  const { viewer, host } = await setup(t);
  host.state.enabled = false;
  viewer.controller.connect(address, host.port, quality);
  await ended(viewer, host);
  assert.equal(host.preparations, 0);
  assert.equal(host.phases.length, 0);
  host.state.enabled = true;
  await pair(viewer, host);
  const oldId = host.id;
  assert.throws(() => viewer.controller.connect(address, host.port, quality), /已有连接/);
  const additional = viewer.pairing.dial({ host: address, port: host.port });
  await once(additional, 'close');
  assert.equal(host.id, oldId);
  approve(viewer, host);
  await negotiate(viewer, host);
  // The main process disables admission before tearing down the active host.
  // If a packet is already queued during that boundary it must not reach input.
  host.state.enabled = false;
  viewer.command('input', key);
  await ended(viewer, host);
  assert.deepEqual(host.inputs, []);
  assert.equal(host.releases, 1);
  viewer.state.enabled = true;
  await pair(host, viewer);
  approve(host, viewer);
  await negotiate(host, viewer);
  assert.equal(viewer.state.session.role, 'host');
  assert.equal(host.state.session.role, 'viewer');
});

test('missing screen permission or unavailable source reports both ends and never enables input', async t => {
  const { viewer, host } = await setup(t);
  host.prepare = async () => { throw Error('请允许录屏并检查主屏'); };
  await pair(viewer, host);
  approve(viewer, host);
  await ended(viewer, host);
  assert.match(host.state.error, /请允许录屏/);
  assert.match(viewer.state.error, /请允许录屏/);
  assert.equal(host.preparations, 1);
  assert.deepEqual(host.eventsOf('begin'), []);
  assert.deepEqual(host.inputs, []);
});

test('late resolution and rejection of a cancelled prepare cannot start or end its successor', async t => {
  const { viewer, host } = await setup(t);
  const pending = [Promise.withResolvers(), Promise.withResolvers()];
  for (const task of pending) {
    host.prepare = () => task.promise;
    const before = host.preparations;
    await pair(viewer, host);
    approve(viewer, host);
    await until(() => host.preparations > before, 'suspended prepare');
    host.controller.stop();
    await ended(viewer, host);
  }
  host.prepare = () => host.source();
  await pair(viewer, host);
  approve(viewer, host);
  await negotiate(viewer, host);
  const current = host.id;
  pending[0].resolve(host.source('stale-screen'));
  pending[1].reject(Error('stale error'));
  await setImmediate();
  viewer.command('input', key);
  await until(() => host.inputs.length === 1, 'input still active after stale prepare');
  assert.equal(host.id, current);
  assert.equal(host.phase, 'streaming');
  assert.equal(host.eventsOf('begin').length, 1);
  assert.equal(host.eventsOf('begin')[0].sourceId, 'screen:7:0');
  assert.equal(host.state.error, '');
});

for (const [name, packet] of [
  ['duplicate start', { type: 'start', settings: quality }],
  ['premature input', { type: 'input', event: key }],
  ['premature first-frame notification', { type: 'watching' }],
  ['answer before an offer', { type: 'signal', signal: answer }],
  ['SDP with multiple media tracks', { type: 'signal', signal: { type: 'answer', sdp: sdp + 'm=audio 9 RTP/AVP 0\r\n' } }],
]) {
  test('rejects ' + name + ' without applying input', async t => {
    const { viewer, host } = await setup(t);
    await pair(viewer, host);
    approve(viewer, host);
    await begin(viewer, host);
    assert.equal(viewer.controller.active.link.send(packet), true);
    await ended(viewer, host);
    assert.equal(host.preparations, 1);
    assert.equal(host.releases, 1);
    assert.deepEqual(host.inputs, []);
  });
}

test('duplicate SDP and repeated watching notifications cannot reopen streaming', async t => {
  const { viewer, host } = await setup(t);
  for (const packet of [{ type: 'signal', signal: answer }, { type: 'watching' }]) {
    await pair(viewer, host);
    approve(viewer, host);
    await negotiate(viewer, host);
    viewer.controller.active.link.send(packet);
    viewer.command('input', key);
    await ended(viewer, host);
    assert.deepEqual(host.inputs, []);
  }
  assert.equal(host.releases, 2);
});

test('invalid address, port, or unsupported target settings cannot open a session', async t => {
  const { viewer, host } = await setup(t);
  const connect = (...args) => viewer.controller.connect(...args);
  assert.throws(() => connect('203.0.113.1', host.port, quality), /局域网/);
  assert.throws(() => connect(address, 80, quality), /端口/);
  assert.throws(() => connect(address, host.port, { ...quality, fps: 240 }), /帧率/);
  assert.throws(() => connect(address, host.port, { ...quality, width: 3010 }), /画质/);
  assert.equal(viewer.controller.active, undefined);
  assert.equal(host.preparations, 0);
});

test('failed blur reset immediately ends sharing, retries release and ignores subsequent input', async t => {
  const { viewer, host } = await setup(t);
  const source = host.source();
  source.input.handle = event => {
    host.inputs.push(event);
    return event.type !== 'reset';
  };
  host.prepare = () => source;
  await pair(viewer, host);
  approve(viewer, host);
  await negotiate(viewer, host);
  const reset = { type: 'reset' };
  viewer.command('input', reset);
  viewer.command('input', key);
  await ended(viewer, host);
  assert.deepEqual(host.inputs, [reset]);
  assert.equal(host.releases, 1);
  assert.match(host.state.error, /重置键鼠失败/);
  assert.match(viewer.state.error, /重置键鼠失败/);
});

test('disconnect retries releases once and reports persistent failures without interrupting cleanup', async t => {
  const { viewer, host } = await setup(t);
  for (const persistent of [false, true]) {
    const source = host.source();
    let attempts = 0;
    source.input.releaseAll = () => {
      if (++attempts === 1) return false;
      if (persistent) throw Error('native error');
      return true;
    };
    host.prepare = () => source;
    await pair(viewer, host);
    approve(viewer, host);
    await negotiate(viewer, host);
    host.controller.stop();
    await ended(viewer, host);
    assert.equal(attempts, 2);
    if (persistent) assert.match(host.state.error, /未能释放/);
    else assert.equal(host.state.error, '');
  }
  assert.deepEqual(host.ends, ['host', 'host']);
});
