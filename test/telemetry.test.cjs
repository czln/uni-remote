const test = require('node:test');
const assert = require('node:assert/strict');

const load = () => import('../src/renderer/telemetry.mjs');
const rep = (...stats) => new Map(stats.map((s) => [s.id, s]));
const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} !~ ${b}`);

function senderReport(ts, o = {}) {
  return rep(
    { id: 'src', type: 'media-source', kind: 'video', timestamp: ts, width: 1920, height: 1080, frames: o.frames ?? 100 },
    {
      id: 'out', type: 'outbound-rtp', kind: 'video', ssrc: o.ssrc ?? 1, timestamp: ts, mediaSourceId: 'src',
      transportId: 'tr', codecId: 'cod', qualityLimitationReason: 'cpu', powerEfficientEncoder: true,
      framesEncoded: o.enc ?? 100, framesSent: o.sent ?? 100, bytesSent: o.bytes ?? 0,
      totalEncodeTime: o.encTime ?? 1, packetsSent: o.pk ?? 1000, totalPacketSendDelay: o.delay ?? 2,
    },
    { id: 'cod', type: 'codec', mimeType: 'video/H264' },
    { id: 'tr', type: 'transport', selectedCandidatePairId: 'cp' },
    { id: 'cp', type: 'candidate-pair', currentRoundTripTime: 0.02 },
    { id: 'rem', type: 'remote-inbound-rtp', kind: 'video', fractionLost: 0.01, timestamp: ts },
  );
}

function receiverReport(ts, o = {}) {
  return rep(
    {
      id: 'in', type: 'inbound-rtp', kind: 'video', ssrc: 7, timestamp: ts, transportId: 'tr', codecId: 'cod',
      frameWidth: 1280, frameHeight: 720, jitter: 0.005, powerEfficientDecoder: false,
      framesDecoded: o.dec ?? 100, framesReceived: o.recv ?? 100, framesDropped: o.drop ?? 1, freezeCount: o.freeze ?? 0,
      bytesReceived: o.bytes ?? 1000000, packetsReceived: o.rx ?? 1000, packetsLost: o.lost ?? 10,
      jitterBufferDelay: o.jbd ?? 10, jitterBufferEmittedCount: o.emit ?? 100, jitterBufferTargetDelay: o.target ?? 12,
      totalDecodeTime: o.decTime ?? 0.5, totalProcessingDelay: o.proc ?? 5,
      totalAssemblyTime: o.asm ?? 0.1, framesAssembledFromMultiplePackets: o.asmN ?? 50,
    },
    { id: 'cod', type: 'codec', mimeType: 'video/VP9' },
    { id: 'tr', type: 'transport', selectedCandidatePairId: 'cp' },
    { id: 'cp', type: 'candidate-pair', currentRoundTripTime: 0.03 },
  );
}

test('senderStats first sample has snapshot fields only', async () => {
  const { senderStats } = await load();
  const m = senderStats(senderReport(1000), null);
  assert.equal(m.width, 1920);
  assert.equal(m.codec, 'H264');
  assert.equal(m.limitation, 'cpu');
  assert.equal(m.powerEfficientEncoder, true);
  assert.equal(m.rtt, null);
  assert.equal(m.captureFps, null);
  assert.equal(m.encodeFps, null);
  assert.equal(m.intervalMs, null);
});

test('senderStats computes per-second rates from actual elapsed time', async () => {
  const { senderStats } = await load();
  const prev = senderReport(1000);
  const cur = senderReport(3000, { frames: 160, enc: 158, sent: 156, bytes: 750000, encTime: 1.29, pk: 1300, delay: 2.6 });
  const m = senderStats(cur, prev);
  assert.equal(m.intervalMs, 2000);
  close(m.captureFps, 30);
  close(m.encodeFps, 29);
  close(m.sendFps, 28);
  close(m.mbps, 3);
  close(m.sendMbps, 3);
  close(m.encodeMs, 5);
  close(m.packetQueueMs, 2);
  assert.equal(m.loss, null);
  assert.equal(m.fps, null);
});

test('senderStats handles counter reset, SSRC change and non-advancing time', async () => {
  const { senderStats } = await load();
  const prev = senderReport(1000, { enc: 500, bytes: 100 });
  const reset = senderStats(senderReport(2000, { enc: 10, bytes: 5000000 }), prev);
  assert.equal(reset.encodeFps, null);
  assert.equal(reset.encodeMs, null);
  close(reset.mbps, (5000000 - 100) * 8 / 1e6);
  const swapped = senderStats(senderReport(2000, { ssrc: 2 }), prev);
  assert.equal(swapped.intervalMs, null);
  assert.equal(swapped.mbps, null);
  const same = senderStats(senderReport(1000), prev);
  assert.equal(same.intervalMs, null);
  assert.deepEqual(senderStats(new Map(), null).width, null);
  assert.equal(senderStats(null, null).codec, null);
});

test('receiverStats computes deltas, averages and transport RTT', async () => {
  const { receiverStats } = await load();
  const prev = receiverReport(1000);
  const cur = receiverReport(3000, {
    dec: 160, recv: 162, drop: 4, freeze: 1, bytes: 1500000, rx: 1100, lost: 15,
    jbd: 11.8, emit: 160, target: 14.4, decTime: 0.74, proc: 8, asm: 0.16, asmN: 80,
  });
  const m = receiverStats(cur, prev);
  assert.equal(m.intervalMs, 2000);
  close(m.fps, 30);
  close(m.receiveFps, (162 - 100) / 2);
  close(m.mbps, 2);
  assert.equal(m.dropped, 3);
  assert.equal(m.freezes, 1);
  close(m.loss, (5 / 105) * 100);
  close(m.bufferMs, 30);
  close(m.jitterTargetMs, 40);
  close(m.decodeMs, 4);
  close(m.processingMs, 50);
  close(m.assemblyMs, 2);
  close(m.jitterMs, 5);
  close(m.rtt, 30);
  assert.equal(m.frames, 160);
  assert.equal(m.codec, 'VP9');
  assert.equal(m.powerEfficientDecoder, false);
  assert.equal(m.width, 1280);
});

test('receiverStats first sample, resets and zero-frame intervals give null not NaN', async () => {
  const { receiverStats } = await load();
  const first = receiverStats(receiverReport(1000), null);
  assert.equal(first.fps, null);
  assert.equal(first.frames, 100);
  const prev = receiverReport(1000);
  const idle = receiverStats(receiverReport(2000), prev); // nothing changed
  assert.equal(idle.fps, 0);
  assert.equal(idle.decodeMs, null);
  assert.equal(idle.bufferMs, null);
  assert.equal(idle.loss, null);
  const reset = receiverStats(receiverReport(2000, { dec: 3, drop: 0, freeze: 0, rx: 5, lost: 0 }), receiverReport(1000, {freeze:2}));
  assert.equal(reset.fps, null);
  assert.equal(reset.dropped, null);
  assert.equal(reset.freezes, null);
  assert.equal(reset.loss, null);
  for (const v of Object.values(reset)) assert.ok(v === null || typeof v !== 'number' || Number.isFinite(v));
});

function fakeVideo() {
  const v = {
    cbs: new Map(), id: 0, cancelled: [],
    requestVideoFrameCallback(cb) { v.cbs.set(++v.id, cb); return v.id; },
    cancelVideoFrameCallback(id) { v.cancelled.push(id); v.cbs.delete(id); },
    fire(at, meta) {
      const [id, cb] = [...v.cbs][0];
      v.cbs.delete(id);
      cb(at, meta);
    },
  };
  return v;
}
const frame = (at, p, ageMs, waitMs = 15) => ({
  presentedFrames: p, expectedDisplayTime: at + 20, presentationTime: at + 20 - waitMs, captureTime: at + 20 - ageMs,
});

test('sampler reports P50/P95 age, present wait and presented fps', async () => {
  const { createPresentationSampler } = await load();
  const v = fakeVideo(), clock = { t: 0 };
  const s = createPresentationSampler(v, { now: () => clock.t });
  s.start();
  for (let i = 0; i < 10; i++) v.fire(1000 + i * 100, frame(1000 + i * 100, 10 + i, 50 + i * 10));
  clock.t = 1900;
  const m = s.sample();
  assert.equal(m.ageSamples, 10);
  close(m.frameAgeMs, 95);
  close(m.frameAgeP95Ms, 135.5);
  close(m.presentWaitMs, 15);
  close(m.presentFps, 10);
  assert.equal(m.lastFrameAgoMs, 0);
});

test('sampler rejects bad samples', async () => {
  const { createPresentationSampler } = await load();
  const v = fakeVideo(), clock = { t: 0 };
  const s = createPresentationSampler(v, { now: () => clock.t });
  s.start();
  v.fire(100, frame(100, 1, 40));
  v.fire(110, frame(110, 2, -5)); // capture after display
  v.fire(120, frame(120, 3, 1e6)); // absurd age
  v.fire(130, { presentedFrames: 4, expectedDisplayTime: 150 }); // missing clocks
  v.fire(NaN, frame(1, 1, 1)); // bad callback time
  clock.t = 200;
  const m = s.sample();
  assert.equal(m.frameAgeMs, 40);
  assert.equal(m.frameAgeP95Ms, 40);
  assert.equal(m.presentWaitMs, 15);
});

test('sampler: 10 second window, stale idle handling and presented counter reset', async () => {
  const { createPresentationSampler } = await load();
  const v = fakeVideo(), clock = { t: 0 };
  const s = createPresentationSampler(v, { now: () => clock.t });
  s.start();
  v.fire(0, frame(0, 1, 500));
  v.fire(11000, frame(11000, 2, 40));
  clock.t = 11000;
  assert.equal(s.sample().frameAgeMs, 40);
  clock.t = 14000; // no frames for 3 s
  const idle = s.sample();
  assert.equal(idle.frameAgeMs, null);
  assert.equal(idle.frameAgeP95Ms, null);
  assert.equal(idle.presentWaitMs, null);
  assert.equal(idle.presentFps, 0);
  assert.equal(idle.lastFrameAgoMs, 3000);
  v.fire(14100, frame(14100, 1, 30)); // presentedFrames went backwards
  clock.t = 14200;
  assert.equal(s.sample().presentFps, null);
});

test('sampler is bounded and stop cancels and ignores late callbacks', async () => {
  const { createPresentationSampler } = await load();
  const v = fakeVideo(), clock = { t: 0 };
  const s = createPresentationSampler(v, { now: () => clock.t });
  s.start();
  s.start(); // idempotent
  assert.equal(v.cbs.size, 1);
  for (let i = 0; i < 5000; i++) v.fire(i, frame(i, i, 30));
  clock.t = 4999;
  assert.equal(s.sample().frameAgeMs, 30);
  const pending = [...v.cbs.values()][0];
  s.stop();
  assert.equal(v.cancelled.length, 1);
  assert.equal(v.cbs.size, 0);
  pending(5000, frame(5000, 5000, 99)); // late callback after stop
  assert.equal(v.cbs.size, 0);
  assert.equal(s.sample().frameAgeMs, null);
  s.start();
  assert.equal(v.cbs.size, 1);
  assert.equal(s.sample().lastFrameAgoMs, null); // restarted: no stale data
  s.stop();
});

test('sampler without requestVideoFrameCallback is inert', async () => {
  const { createPresentationSampler } = await load();
  for (const video of [{}, null]) {
    const s = createPresentationSampler(video);
    s.start();
    const m = s.sample();
    s.stop();
    assert.deepEqual(m, {presentFps:null, ageSamples:null, frameAgeMs:null, frameAgeP95Ms:null, presentWaitMs:null, lastFrameAgoMs:null});
  }
});

test('presentation counters respect sample time, can go idle, and omit stale timestamps', async () => {
  const {createPresentationSampler} = await load();
  const video=fakeVideo(); let now=120;
  const meter=createPresentationSampler(video,{now:()=>now});
  meter.start();
  video.fire(100,frame(100,1,40));video.fire(110,frame(110,4,45));
  assert.equal(meter.sample().presentFps,null,'skip the short startup burst');
  video.fire(200,frame(200,8,30));
  now=1120;
  const idleTail=meter.sample();
  assert.equal(idleTail.presentFps,4,'include the interval without updates after the last frame');
  now=2120;
  const idle=meter.sample();
  assert.equal(idle.presentFps,0);
  assert.equal(idle.frameAgeP95Ms,null);
  video.fire(2600,{presentedFrames:10,expectedDisplayTime:2610,captureTime:null,presentationTime:null});
  now=3120;
  const missing=meter.sample();
  assert.equal(missing.presentFps,2);
  assert.equal(missing.ageSamples,0);
  assert.equal(missing.frameAgeMs,null);
  assert.equal(missing.presentWaitMs,null);
  meter.stop();
});
