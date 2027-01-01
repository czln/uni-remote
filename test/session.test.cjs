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
const emptyHostStats = Object.fromEntries(require('../src/main/metrics.cjs').HOST_STATS_KEYS.map(key=>[key,null]));
test('quality allows native 4K 120 fps, preserves lower frame rates, and rejects non-native mode',()=>{
  const select=require('../src/main/session.cjs').quality;
  assert.deepEqual(select({width:3840,height:2160,fps:120}),{width:3840,height:2160,fps:120});
  assert.equal(select({width:3840,height:2160,fps:30}).fps,30);
  assert.equal(select({width:2560,height:1600,fps:120}).fps,120);
  assert.throws(()=>select({width:3840,height:2160,fps:60},false),/仅支持原生视频链路/);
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

async function setup(t,native) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uni-session-'));
  const nodes = [];
  const hasNative = native !== false && native !== null;
  t.after(async () => {
    for (const side of nodes) side.controller.stop();
    await Promise.all(nodes.map(side => new Promise(resolve => side.listener.close(resolve))));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function endpoint(name, platform, enabled) {
    const state = { enabled, session: null, error: '', devices: [] };
    const pairing = await makePairing({ dir: path.join(dir, name), name, platform, timeoutMs: 4000, nativeVideo: hasNative });
    const side = {
      state, pairing, phases: [], events: [], ends: [], preparations: 0, opens: 0, inputs: [], releases: 0,
      get id() { return state.session?.id; },
      get phase() { return state.session?.phase; },
      get video() { return side.controller.active?.video; },
      command(action, payload) { side.controller.command(side.id, action, payload); },
      eventsOf(type) { return side.events.filter(event => event.type === type).map(event => event.body); },
      source(displayId = 7) {
        return {
          display: { id: displayId, bounds: { width: 1512, height: 982 }, scaleFactor: 2, displayFrequency: 120 },
          input: {
            handle(event) { side.inputs.push(event); },
            releaseAll() { side.releases++; },
          },
        };
      },
      prepare: () => side.source(),
    };
    const nativeFactory = !hasNative ? null
      : typeof native === 'function' ? native
      : options => {
          side.opens++;
          return {
            ...options, stops: 0, layouts: 0, syncs: [],
            stop() { this.stops++; },
            layout() { this.layouts++; },
            sync(v) { this.syncs.push(v); },
          };
        };
    side.controller = new Controller({
      pairing, state, isLocal, native: nativeFactory,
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
  const host = await endpoint('共享电脑', 'darwin', true);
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
  await until(() =>
    viewer.eventsOf('begin').some(event => event.id === viewer.id) &&
    host.video && viewer.video,
    'both native session starts');
  assert.equal(host.eventsOf('begin').some(event => event.id === host.id), false);
  assert.deepEqual(viewer.eventsOf('begin').at(-1), {
    id: viewer.id, role: 'viewer', settings: quality, native: true,
  });
}

async function negotiate(viewer, host, watchingFirst = false) {
  await begin(viewer, host);
  const before = host.inputs.length;
  viewer.command('input', key);
  assert.equal(host.phase, 'negotiating');
  assert.equal(viewer.phase, 'negotiating');
  assert.equal(host.inputs.length, before);
  if (watchingFirst) {
    viewer.video.onReady();
    await until(() => host.controller.active?.watching === true, 'viewer watching notification');
    assert.equal(host.phase, 'negotiating');
    const earlyInput = once(host.controller.active.link, 'message');
    viewer.command('input', key);
    await earlyInput;
    assert.equal(host.inputs.length, before);
    host.video.onReady();
  } else {
    host.video.onReady();
    assert.equal(host.phase, 'negotiating');
    viewer.video.onReady();
  }
  await until(() => viewer.phase === 'streaming' && host.phase === 'streaming', 'first frame notification');
}

async function ended(viewer, host) {
  await until(() => !viewer.controller.active && !host.controller.active, 'both sessions closed');
  assert.equal(viewer.state.session, null);
  assert.equal(host.state.session, null);
}

test('disabling incoming access tears down live TLS control and video before waiting for listener drain', {timeout:5000},async t=>{
  const {stopIncoming}=require('../src/main/host-lifecycle.cjs');
  const {viewer,host}=await setup(t);
  await pair(viewer,host);
  approve(viewer,host);
  await negotiate(viewer,host);
  const native=host.video;
  const drained=once(host.listener,'close');
  stopIncoming(host.state,host.listener,host.controller);
  assert.equal(host.listener.listening,false);
  assert.equal(host.state.enabled,false);
  assert.equal(host.state.session,null);
  assert.equal(native.stops,1);
  assert.equal(host.releases,1);
  await drained;
  await ended(viewer,host);
});

test('both users must approve before preparation, signaling or input; cancellation invalidates queued commands', async t => {
  const { viewer, host } = await setup(t);
  await pair(viewer, host);
  const oldId = viewer.id;
  const oldHost = host.id;
  const transport = viewer.controller.active.link;
  assert.equal(transport.send({ type: 'start', settings: quality, video: 'metal' }), false);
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
  pending[0].resolve(host.source(99));
  pending[1].reject(Error('stale error'));
  await setImmediate();
  viewer.command('input', key);
  await until(() => host.inputs.length === 1, 'input still active after stale prepare');
  assert.equal(host.id, current);
  assert.equal(host.phase, 'streaming');
  assert.equal(host.eventsOf('begin').length, 0);
  assert.equal(host.opens, 1);
  assert.equal(host.video.displayId, 7);
  assert.equal(host.state.error, '');
});

for (const [name, packet] of [
  ['duplicate start', { type: 'start', settings: quality, video: 'metal' }],
  ['premature input', { type: 'input', event: key }],
  ['WebRTC offer signal', { type: 'signal', signal: offer }],
  ['WebRTC answer signal', { type: 'signal', signal: answer }],
  ['WebRTC ICE signal', { type: 'signal', signal: ice }],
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

test('rejects premature first-frame notification before host prepares without applying input', async t => {
  const { viewer, host } = await setup(t);
  const pending = Promise.withResolvers();
  host.prepare = () => pending.promise;
  await pair(viewer, host);
  approve(viewer, host);
  await until(() => host.preparations === 1, 'host prepare started');
  assert.equal(viewer.controller.active.link.send({ type: 'watching' }), true);
  await ended(viewer, host);
  pending.resolve(host.source());
  assert.equal(host.preparations, 1);
  assert.deepEqual(host.inputs, []);
});

test('incoming WebRTC signal and repeated watching notifications cannot reopen streaming', async t => {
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
  assert.throws(() => connect(address, host.port, { ...quality, width: 3023 }), /画质/);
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

test('hostStats forwards allowlisted samples while streaming, strips extras, and rate-limits both ends', async t => {
  const { viewer, host } = await setup(t);
  let clock = 10000;
  host.controller.now = () => clock;
  viewer.controller.now = () => clock;

  await pair(viewer, host);
  approve(viewer, host);
  await negotiate(viewer, host);

  const sample = {
    ...emptyHostStats,
    captureFps: 60,
    encodeFps: 59.5,
    sendFps: 59.5,
    sendMbps: 18.25,
    encodeMs: 3.1,
    packetQueueMs: 0.4,
    mediaAckMs: 5.125, mediaAckP95Ms: 8.75, targetKbps: 27500,
    hostIntervalMs: 1001.25, hostSampleId: 1,
    captureMs: null, captureDropped: null, captureQueueMs: null, captureCoalesced:null,
    tcpPackets:null,tcpRetransmits:null,tcpRetransmitBytes:null,tcpBufferedBytes:null,
    powerEfficientEncoder: true,
    limitation: 'none',
  };
  host.command('hostStats', { ...sample, hostSampleId: 55, hostSampleAgeMs: 1, secret: 'ignore', rtt: 99, encodedUS:42, ackUS:100, seq:1 });
  await until(() => viewer.eventsOf('hostStats').length === 1, 'first hostStats');
  assert.deepEqual(viewer.eventsOf('hostStats')[0], { id: viewer.id, sample });

  // Rate-limited on host command and also on viewer receive if pushed directly over link.
  clock += 100;
  const droppedOnViewer = once(viewer.controller.active.link, 'message');
  host.command('hostStats', { ...sample, captureFps: 30 });
  host.controller.active.link.send({ type: 'hostStats', sample: { ...sample, captureFps: 30 } });
  await droppedOnViewer;
  assert.equal(viewer.eventsOf('hostStats').length, 1);

  // Accepted once interval elapses.
  clock += 1000;
  host.command('hostStats', { captureFps: 120, limitation: 'cpu' });
  await until(() => viewer.eventsOf('hostStats').length === 2, 'second hostStats');
  assert.deepEqual(viewer.eventsOf('hostStats')[1], {
    id: viewer.id,
    sample: {
      ...emptyHostStats,
      captureFps: 120,
      encodeFps: null,
      sendFps: null,
      sendMbps: null,
      encodeMs: null,
      packetQueueMs: null,
      mediaAckMs: null, mediaAckP95Ms: null, targetKbps: null,
      hostSampleId: 2, hostIntervalMs: null,
      captureMs: null, captureDropped: null, captureQueueMs: null, captureCoalesced:null,
    tcpPackets:null,tcpRetransmits:null,tcpRetransmitBytes:null,tcpBufferedBytes:null,
      powerEfficientEncoder: null,
      limitation: 'cpu',
    },
  });
});

test('hostStats stays silent for old viewers that do not request stats, and old hosts ignore stats:true', async t => {
  const { viewer, host } = await setup(t);

  // Old viewer connects directly without stats:true in its start message.
  const oldViewer = viewer.pairing.dial({ host: address, port: host.port });
  t.after(() => oldViewer.close());
  const received = [];
  oldViewer.on('pair', () => oldViewer.approve(false));
  oldViewer.on('message', msg => received.push(msg));
  const readyPromise = once(oldViewer, 'ready');
  await until(() => host.phase === 'pairing', 'host pairing with old viewer');
  host.command('approve', false);
  await readyPromise;

  assert.equal(oldViewer.send({ type: 'start', settings: quality, video: 'metal' }), true);
  await until(() => received.some(m => m.type === 'videoReady'), 'host videoReady for old viewer');
  assert.equal(oldViewer.openVideo(sock => { t.after(() => sock.destroy()); }), true);
  await until(() => host.video, 'host native endpoint for old viewer');
  host.video.onReady();
  assert.equal(oldViewer.send({ type: 'watching' }), true);
  await until(() => host.phase === 'streaming', 'host streaming to old viewer');

  host.command('hostStats', { captureFps: 60, powerEfficientEncoder: true, limitation: 'none' });
  assert.equal(oldViewer.send({ type: 'input', event: key }), true);
  await until(() => host.inputs.length === 1, 'barrier input from old viewer');
  assert.equal(received.some(m => m.type === 'hostStats'), false);
  assert.equal(host.phase, 'streaming');

  oldViewer.close();
  await until(() => !host.controller.active, 'old viewer closed');

  // Updated viewer sends stats:true in start; a native host that ignores extra start keys still works.
  let startMsg = null;
  const oldHostListener = await host.pairing.listen({
    host: address,
    port: 0,
    allowAddress: isLocal,
    onSession(session) {
      session.on('pair', () => session.approve(false));
      session.on('message', msg => {
        if (msg.type === 'start') {
          startMsg = msg;
          session.openVideo(sock => { t.after(() => sock.destroy()); });
          session.send({ type: 'videoReady', format: { ...quality, codec: 'H265', kbps: 100000 } });
        }
      });
      t.after(() => session.close());
    },
  });
  t.after(() => new Promise(resolve => oldHostListener.close(resolve)));

  viewer.controller.connect(address, oldHostListener.address().port, quality);
  await until(() => viewer.phase === 'pairing', 'viewer pairing with old host');
  viewer.command('approve', false);
  await until(() => startMsg !== null && viewer.video, 'viewer native endpoint with old host');
  assert.deepEqual(startMsg, { type: 'start', settings: quality, stats: true, video: 'metal' });
  viewer.video.onReady();
  assert.equal(viewer.phase, 'streaming');
  assert.deepEqual(viewer.eventsOf('hostStats'), []);
});

test('hostStats enforces role, state, session id, and malformed payload validation', async t => {
  const { viewer, host } = await setup(t);
  let clock = 20000;
  host.controller.now = () => clock;
  viewer.controller.now = () => clock;

  await pair(viewer, host);
  // Pre-ready command is ignored.
  host.command('hostStats', { captureFps: 60 });
  approve(viewer, host);
  await begin(viewer, host);

  // Negotiating phase: host command and raw link message are both ignored without closing session.
  const ignoredOnViewer = once(viewer.controller.active.link, 'message');
  host.command('hostStats', { captureFps: 60 });
  host.controller.active.link.send({ type: 'hostStats', sample: { captureFps: 60 } });
  await ignoredOnViewer;
  assert.deepEqual(viewer.eventsOf('hostStats'), []);

  host.video.onReady();
  viewer.video.onReady();
  await until(() => viewer.phase === 'streaming' && host.phase === 'streaming', 'streaming');

  // Stale ID and viewer-side hostStats command are ignored.
  host.controller.command('wrong-id', 'hostStats', { captureFps: 60 });
  viewer.command('hostStats', { captureFps: 60 });

  // Malformed payloads via both command and raw TLS link are dropped without killing the session.
  const malformed = [
    null,
    'bad',
    [],
    {},
    { unknown: 1 },
    { captureFps: -1 },
    { captureFps: NaN },
    { captureFps: Infinity },
    { captureFps: 2000 },
    { sendMbps: 99999 },
    { mediaAckMs: 30001 },
    { mediaAckP95Ms: -1 },
    { targetKbps: 500.5 },
    { encodeMs: -0.5 },
    { powerEfficientEncoder: 'true' },
    { limitation: 'thermal' },
  ];
  for (const bad of malformed) {
    clock += 1000;
    host.command('hostStats', bad);
    host.controller.active.link.send({ type: 'hostStats', sample: bad });
  }
  // Valid sample after malformed ones still succeeds.
  clock += 1000;
  host.command('hostStats', { captureFps: 60, powerEfficientEncoder: false, limitation: 'bandwidth' });
  await until(() => viewer.eventsOf('hostStats').length === 1, 'valid sample after malformed');
  assert.equal(viewer.eventsOf('hostStats')[0].sample.captureFps, 60);
  assert.equal(viewer.eventsOf('hostStats')[0].sample.powerEfficientEncoder, false);
  assert.equal(viewer.eventsOf('hostStats')[0].sample.limitation, 'bandwidth');

  // Viewer sending hostStats to host is rejected as an invalid session message.
  viewer.controller.active.link.send({ type: 'hostStats', sample: { captureFps: 60 } });
  await ended(viewer, host);
  assert.deepEqual(host.eventsOf('hostStats'), []);
});

test('viewer emits controlRtt on link latency events while ready, gating role and malformed values', async t => {
  const { viewer, host } = await setup(t);
  await pair(viewer, host);

  // Before link.ready, latency events must not emit.
  viewer.controller.active.link.emit('latency', 3.5);
  assert.deepEqual(viewer.eventsOf('controlRtt'), []);

  approve(viewer, host);
  await negotiate(viewer, host);

  viewer.controller.active.link.emit('latency', 4.25);
  viewer.controller.active.link.emit('latency', { ms: 7.5 });
  for (const bad of [-1, NaN, Infinity, 70000, '4', null, undefined, {}]) {
    viewer.controller.active.link.emit('latency', bad);
  }
  // Host must never emit controlRtt.
  host.controller.active.link.emit('latency', 2.5);

  assert.deepEqual(viewer.eventsOf('controlRtt'), [
    { id: viewer.id, ms: 4.25 },
    { id: viewer.id, ms: 7.5 },
  ]);
  assert.deepEqual(host.eventsOf('controlRtt'), []);
});

test('Mac native presentation gates input, ignores WebRTC controls and releases on revoke',async t=>{
  const endpoints={};
  const {viewer,host}=await setup(t,options=>{
    const endpoint=endpoints[options.role]={...options,stops:0,layouts:0,
      stop(){this.stops++;}, layout(){this.layouts++;}, syncs:[],sync(v){this.syncs.push(v);}};
    return endpoint;
  });
  host.prepare=()=>({...host.source(),display:{id:7,bounds:{width:1920,height:1080},scaleFactor:2,displayFrequency:60}});
  await pair(viewer,host);
  assert.deepEqual(endpoints,{});
  approve(viewer,host,true);
  await until(()=>endpoints.host && endpoints.viewer,'two pinned native endpoints');
  const h=endpoints.host,v=endpoints.viewer;
  viewer.command('displaySync',true);
  assert.deepEqual(v.syncs,[]);
  assert.equal(h.format.width,3024);
  assert.equal(h.format.height,1700);
  assert.equal(h.format.fps,60);
  assert.equal(h.format.codec,'H265');
  assert.equal(h.displayId,7);
  assert.deepEqual(h.format,v.format);
  assert.equal(host.eventsOf('begin').length,0);
  assert.equal(viewer.eventsOf('begin')[0].native,true);
  viewer.command('watching');
  viewer.command('input',key);
  host.command('mediaReady');
  host.command('signal',offer);
  assert.equal(host.phase,'negotiating');
  assert.equal(viewer.phase,'negotiating');
  v.onReady();
  await until(()=>host.controller.active.watching,'confirmed presentation');
  assert.equal(host.phase,'negotiating');
  h.onReady();
  await until(()=>host.phase==='streaming','host has also sent media');
  host.command('displaySync',true);
  for (const value of [undefined, null, 1, 'false', {}, true, false]) viewer.command('displaySync',value);
  assert.deepEqual(v.syncs,[true,false]);
  assert.deepEqual(h.syncs,[]);
  viewer.command('layout',[0,51,900,600,0,0,0,0]);
  assert.equal(v.layouts,1);
  viewer.command('input',key);
  await until(()=>host.inputs.length===1,'authorized native input');
  h.onSample({captureMs:3,encodeMs:4,captureFps:60});
  v.onSample({presentFps:60,transport:'metal',displaySync:false});
  await until(()=>viewer.eventsOf('hostStats').length,'host stats over control');
  assert.equal(viewer.eventsOf('hostStats')[0].sample.captureMs,3);
  assert.equal(viewer.eventsOf('nativeStats')[0].sample.presentFps,60);
  assert.equal(viewer.eventsOf('nativeStats')[0].sample.displaySync,false);
  assert(!Object.hasOwn(viewer.eventsOf('hostStats')[0].sample,'displaySync'));
  const stale=viewer.id;
  host.pairing.forget(viewer.pairing.id);
  await until(()=>!viewer.phase && !host.phase,'revoked both native sessions');
  viewer.controller.command(stale,'layout',[]);
  viewer.controller.command(stale,'displaySync',true);
  assert.deepEqual(v.syncs,[true,false]);
  v.onReady();
  v.onSample({presentFps:119});
  assert.equal(viewer.eventsOf('nativeStats').length,1);
  assert.equal(v.layouts,1);
  assert.equal(v.stops,1);
  assert.equal(h.stops,1);
  assert.equal(host.releases,1);
});

test('invalid native requests cannot bypass the negotiated format or exceed layout bounds',()=>{
  const {resolveFormat,validateFormat,validLayout}=require('../src/main/native-video.cjs');
  const target={width:3840,height:2160,fps:120};
  const display={bounds:{width:1920,height:1080},scaleFactor:2,displayFrequency:120};
  assert.equal(require('../src/main/session.cjs').quality(target,true).fps,120);
  const format=resolveFormat(target,display);
  assert.deepEqual(format,{...target,codec:'H265',kbps:100000});
  for (const mod of [{width:0},{width:4000},{height:1079},{fps:240},{codec:'VP9'},{kbps:1e6}]) {
    assert.throws(()=>validateFormat(target,{...format,...mod}));
  }
  assert.equal(validLayout([0,51,800,500,0,0,0,0]),true);
  for (const bad of [[],null,[0,0,0,0,0,0,0,0],[0,51,800,500,-1,0,1,0],[0,51,800,500,NaN,0,0,0]]) {
    assert.equal(validLayout(bad),false);
  }
});

test('quality validates virtualExclusive, preserves it only with virtual:true, and rejects non-boolean values', () => {
  const select = require('../src/main/session.cjs').quality;
  assert.deepEqual(
    select({ width: 2560, height: 1600, fps: 60, virtual: true, virtualExclusive: true }),
    { width: 2560, height: 1600, fps: 60, virtual: true, virtualExclusive: true },
  );
  const off = select({ width: 2560, height: 1600, fps: 60, virtual: true, virtualExclusive: false });
  assert.deepEqual(off, { width: 2560, height: 1600, fps: 60, virtual: true });
  assert.equal(Object.hasOwn(off, 'virtualExclusive'), false);

  // Without virtual:true, virtualExclusive is stripped cleanly; explicit virtual:false stays rejected.
  const nonVirtual = select({ width: 2560, height: 1600, fps: 60, virtualExclusive: true });
  assert.deepEqual(nonVirtual, { width: 2560, height: 1600, fps: 60 });
  assert.equal(Object.hasOwn(nonVirtual, 'virtualExclusive'), false);
  assert.throws(
    () => select({ width: 2560, height: 1600, fps: 60, virtual: false, virtualExclusive: true }),
    /独立主屏需要双方/,
  );

  for (const bad of [null, 0, 1, 'true', '1', {}, []]) {
    assert.throws(
      () => select({ width: 2560, height: 1600, fps: 60, virtual: true, virtualExclusive: bad }),
      /独立主屏物理屏设置无效/,
    );
  }
});

test('Controller sends virtualExclusive only to win32 peers, strips it for darwin peers, and host accepts it defensively', async () => {
  const { EventEmitter } = require('node:events');
  const req = { width: 2560, height: 1600, fps: 60, virtual: true, virtualExclusive: true };
  const makeLink = platform => Object.assign(new EventEmitter(), {
    peer: { id: 'a'.repeat(64), name: platform === 'win32' ? 'WinPC' : 'MacBook', platform },
    peerId: 'a'.repeat(64),
    ready: true,
    nativeVideo: true,
    independentDisplay: true,
    lockScreen: false,
    trustedReconnect: true,
    loginRequired: false,
    firstLogin: false,
    sent: [],
    send(msg) { this.sent.push(msg); return true; },
    close(reason) { this.ready = false; this.closed = reason; this.emit('close', reason); },
    openVideo() { return true; },
  });

  // Viewer -> win32 peer preserves virtualExclusive: true on the wire.
  const winLink = makeLink('win32');
  const winEvents = [];
  const winViewer = new Controller({
    pairing: { trusted: () => [winLink.peer] },
    isLocal: () => true,
    native: () => ({ stop() {} }),
    state: { enabled: false, session: null, error: '', devices: [] },
    emit(type, body) { winEvents.push({ type, body }); },
    update() {},
    async prepare() { throw Error('unexpected'); },
    onEnd() {},
    onPair() {},
  });
  winViewer.attach(winLink, 'viewer', address, req, 45678);
  winLink.emit('ready');
  const winStart = winLink.sent.find(m => m.type === 'start');
  assert.equal(winStart?.settings?.virtual, true);
  assert.equal(winStart?.settings?.virtualExclusive, true);
  assert.equal(winEvents.find(e => e.type === 'begin')?.body?.settings?.virtualExclusive, true);
  winViewer.stop();

  // Viewer -> darwin peer (including older v0.4.31 Mac hosts) NEVER sends virtualExclusive on the wire.
  for (const platform of ['darwin', '', undefined]) {
    const macLink = makeLink(platform);
    const macEvents = [];
    const macViewer = new Controller({
      pairing: { trusted: () => [macLink.peer] },
      isLocal: () => true,
      native: () => ({ stop() {} }),
      state: { enabled: false, session: null, error: '', devices: [] },
      emit(type, body) { macEvents.push({ type, body }); },
      update() {},
      async prepare() { throw Error('unexpected'); },
      onEnd() {},
      onPair() {},
    });
    macViewer.attach(macLink, 'viewer', address, req, 45678);
    macLink.emit('ready');
    const macStart = macLink.sent.find(m => m.type === 'start');
    assert.equal(macStart?.settings?.virtual, true);
    assert.equal(Object.hasOwn(macStart.settings, 'virtualExclusive'), false, `platform=${platform}`);
    assert.equal(Object.hasOwn(macEvents.find(e => e.type === 'begin').body.settings, 'virtualExclusive'), false);
    macViewer.stop();
  }

  // Host start handler validates & forwards virtualExclusive: true to prepare() without failing.
  const preparedSettings = [];
  const hostLink = makeLink('darwin');
  const hostCtrl = new Controller({
    pairing: { trusted: () => [hostLink.peer] },
    isLocal: () => true,
    native: () => ({ stop() {} }),
    state: { enabled: true, session: null, error: '', devices: [] },
    emit() {},
    update() {},
    async prepare(_useNative, settings) {
      preparedSettings.push(settings);
      return {
        virtual: true,
        display: { id: 101, bounds: { width: 1280, height: 800 }, scaleFactor: 2, displayFrequency: 60 },
        input: { handle: () => true, releaseAll: () => true },
      };
    },
    onEnd() {},
    onPair() {},
  });
  hostCtrl.incoming(hostLink, address);
  hostLink.emit('ready');
  hostLink.emit('message', { type: 'start', video: 'metal', stats: true, settings: req });
  await setImmediate();
  await setImmediate();
  assert.equal(preparedSettings.length, 1);
  assert.equal(preparedSettings[0].virtual, true);
  assert.equal(preparedSettings[0].virtualExclusive, true);
  assert.ok(hostLink.sent.some(m => m.type === 'videoReady' && m.virtual === true));
  assert.equal(hostLink.closed, undefined);
  hostCtrl.stop();
});

test('quality accepts even non-preset desktop sizes and keeps HEVC bounds strict',()=>{
  const select=require('../src/main/session.cjs').quality;
  for (const [width,height] of [[1512,948],[3024,1898],[1706,960],[3520,1978],[640,480]]) {
    const target={width,height,fps:120,virtual:true};
    assert.deepEqual(select(target),target);
    assert.throws(()=>select({...target,height:height+1}));
  }
  for (const [width,height] of [[638,480],[3842,2160],[640,478],[640,2162]])
    assert.throws(()=>select({width,height,fps:60}));
});
