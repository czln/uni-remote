'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {pressureHint}=require('../src/renderer/pressure.mjs');

function makeSample(overrides = {}, index = 0) {
  return {
    intervalMs: 1000,
    elapsedMs: (index + 1) * 1000,
    captureFps: 60,
    encodeFps: 60,
    sendFps: 60,
    receiveFps: 60,
    fps: 60,
    presentFps: 60,
    mediaAckP95Ms: 22,
    tcpRetransmits: 0,
    transitP95Ms: 12,
    controlRtt: 15,
    dropped: 0,
    captureDropped: 0,
    presentIntervalP95Ms: 18,
    ...overrides,
  };
}

function makeSeries(list) {
  return list.map((overrides, idx) => makeSample(overrides, idx));
}

function assertValidHintFormat(hint) {
  assert.equal(typeof hint, 'string');
  assert.ok(!hint.includes('\n') && !hint.includes('\r'));
  assert.ok(hint.length <= 32, `hint too long (${hint.length}): ${hint}`);
  assert.ok(!hint.includes('%'), `hint must not fabricate loss rate: ${hint}`);
}

test('only repeated fresh source substitutions can identify a dominant wait',()=>{
  for(const [key,match] of [['skipCredit',/整帧确认/],['skipEncoder',/编码空位/],
                          ['skipLatest',/策略限流/],['skipAdmission',/延后提交/]]) {
    const item={captureDropped:9,[key]:5,hostSampleAgeMs:80};
    assert.match(pressureHint(makeSeries([item,item,item])),match);
    for(const extra of [{hostSampleAgeMs:900},{[key]:4},{[key]:10},{[key]:null}])
      assert.doesNotMatch(pressureHint(makeSeries([item,item,{...item,...extra}])),match);
  }
});

test('invalid, empty, and too-short inputs return empty string', () => {
  assert.equal(pressureHint(undefined), '');
  assert.equal(pressureHint(null), '');
  assert.equal(pressureHint({}), '');
  assert.equal(pressureHint('bad'), '');
  assert.equal(pressureHint([]), '');
  assert.equal(pressureHint(makeSeries([{ captureDropped: 10 }])), '');
  assert.equal(pressureHint(makeSeries([{ captureDropped: 10 }, { captureDropped: 10 }])), '');
});

test('handles missing fields, NaN, negative sentinels, and non-object entries safely', () => {
  const missingEverything = [{}, {}, {}];
  assert.equal(pressureHint(missingEverything), '');

  const badNumbers = [
    {
      intervalMs: Number.NaN,
      elapsedMs: Number.NaN,
      captureFps: -1,
      encodeFps: Number.POSITIVE_INFINITY,
      presentFps: '60',
      mediaAckP95Ms: Number.NaN,
      tcpRetransmits: -5,
      controlRtt: null,
      captureDropped: -2,
      dropped: undefined,
      presentIntervalP95Ms: Number.NaN,
    },
    { intervalMs: null, elapsedMs: undefined },
    { fps: Number.NaN, presentFps: -1 },
  ];
  assert.equal(pressureHint(badNumbers), '');

  // Corrupted old entry outside the contiguous tail should not crash or poison valid tail
  const withCorruptTailBreak = [
    makeSample({ captureDropped: 8 }, 0),
    makeSample({ captureDropped: 8 }, 1),
    null,
    makeSample({ captureDropped: 8 }, 3),
    makeSample({ captureDropped: 8 }, 4),
  ];
  assert.equal(pressureHint(withCorruptTailBreak), '');

  // Missing intervalMs/elapsedMs/fps should still allow verifiable retransmit+ack detection
  const minimalRetrans = [
    { tcpRetransmits: 10, mediaAckP95Ms: 110 },
    { tcpRetransmits: 13, mediaAckP95Ms: 135 },
    { tcpRetransmits: 16, mediaAckP95Ms: 150 },
  ];
  const hint = pressureHint(minimalRetrans);
  assert.equal(hint, '近期多次重传且帧确认耗时偏高');
  assertValidHintFormat(hint);
});

test('detects decoded frames not presented', () => {
  const history = makeSeries([
    { fps: 45, presentFps: 0, presentIntervalP95Ms: 1000 },
    { fps: 48, presentFps: 0, presentIntervalP95Ms: 1000 },
    { fps: 50, presentFps: 0, presentIntervalP95Ms: 1000 },
  ]);
  const hint = pressureHint(history);
  assert.equal(hint, '已解码但持续未呈现');
  assertValidHintFormat(hint);
});

test('detects sustained capture-to-encode drops', () => {
  const history = makeSeries([
    { captureFps: 60, encodeFps: 50, captureDropped: 6 },
    { captureFps: 60, encodeFps: 48, captureDropped: 8 },
    { captureFps: 60, encodeFps: 51, captureDropped: 5 },
  ]);
  const hint = pressureHint(history);
  assert.equal(hint, '采集到编码持续丢帧');
  assertValidHintFormat(hint);
});

test('detects repeated TCP retransmits correlated with elevated mediaAckP95Ms', () => {
  const lanCongested = makeSeries([
    { tcpRetransmits: 10, mediaAckP95Ms: 25, controlRtt: 12 },
    { tcpRetransmits: 12, mediaAckP95Ms: 55, controlRtt: 12 },
    { tcpRetransmits: 15, mediaAckP95Ms: 85, controlRtt: 12 },
    { tcpRetransmits: 19, mediaAckP95Ms: 110, controlRtt: 12 },
  ]);
  const hint1 = pressureHint(lanCongested);
  assert.equal(hint1, '近期多次重传且帧确认耗时偏高');
  assertValidHintFormat(hint1);

  // WAN where RTT is high and mediaAckP95Ms surges well above baseline alongside retransmits
  const wanSurge = makeSeries([
    { tcpRetransmits: 4, mediaAckP95Ms: 110, controlRtt: 100 },
    { tcpRetransmits: 7, mediaAckP95Ms: 155, controlRtt: 105 },
    { tcpRetransmits: 11, mediaAckP95Ms: 195, controlRtt: 110 },
  ]);
  assert.equal(pressureHint(wanSurge), '近期多次重传且帧确认耗时偏高');
});

test('detects sustained pipeline stage shortfalls, general drops, latency divergence, and present stutter', () => {
  const presentShortfall = makeSeries([
    { fps: 60, presentFps: 24 },
    { fps: 60, presentFps: 22 },
    { fps: 60, presentFps: 20 },
  ]);
  assert.equal(pressureHint(presentShortfall), '呈现帧率持续低于解码帧率');

  const receiveShortfall = makeSeries([
    { sendFps: 60, receiveFps: 30, fps: 30, presentFps: 30, presentIntervalP95Ms: 36 },
    { sendFps: 60, receiveFps: 28, fps: 28, presentFps: 28, presentIntervalP95Ms: 38 },
    { sendFps: 60, receiveFps: 32, fps: 32, presentFps: 32, presentIntervalP95Ms: 34 },
  ]);
  assert.equal(pressureHint(receiveShortfall), '接收帧率持续低于发送帧率');

  const decodeShortfall = makeSeries([
    { receiveFps: 60, fps: 25, presentFps: 25, presentIntervalP95Ms: 42 },
    { receiveFps: 60, fps: 24, presentFps: 24, presentIntervalP95Ms: 43 },
    { receiveFps: 60, fps: 26, presentFps: 26, presentIntervalP95Ms: 41 },
  ]);
  assert.equal(pressureHint(decodeShortfall), '解码帧率持续低于接收帧率');

  const sendShortfall = makeSeries([
    { encodeFps: 60, sendFps: 25, receiveFps: 25, fps: 25, presentFps: 25, presentIntervalP95Ms: 42 },
    { encodeFps: 60, sendFps: 24, receiveFps: 24, fps: 24, presentFps: 24, presentIntervalP95Ms: 43 },
    { encodeFps: 60, sendFps: 26, receiveFps: 26, fps: 26, presentFps: 26, presentIntervalP95Ms: 41 },
  ]);
  assert.equal(pressureHint(sendShortfall), '发送帧率持续低于编码帧率');

  const generalDropped = makeSeries([
    { dropped: 4 },
    { dropped: 3 },
    { dropped: 5 },
  ]);
  assert.equal(pressureHint(generalDropped), '接收端持续丢帧');

  const ackVsRtt = makeSeries([
    { controlRtt: 15, mediaAckP95Ms: 120 },
    { controlRtt: 15, mediaAckP95Ms: 135 },
    { controlRtt: 15, mediaAckP95Ms: 130 },
  ]);
  assert.equal(pressureHint(ackVsRtt), '帧确认耗时持续高于控制 RTT');

  const transitVsRtt = makeSeries([
    { controlRtt: 15, transitP95Ms: 95 },
    { controlRtt: 15, transitP95Ms: 105 },
    { controlRtt: 15, transitP95Ms: 100 },
  ]);
  assert.equal(pressureHint(transitVsRtt), '传输耗时持续高于控制 RTT');

  const stutter = makeSeries([
    { presentFps: 60, presentIntervalP95Ms: 68 },
    { presentFps: 60, presentIntervalP95Ms: 74 },
    { presentFps: 60, presentIntervalP95Ms: 70 },
  ]);
  const stutterHint = pressureHint(stutter);
  assert.equal(stutterHint, '呈现间隔 P95 持续偏高');
  assertValidHintFormat(stutterHint);
});

test('limits inspection to latest 5 seconds', () => {
  const recoveredBeyond5s = makeSeries([
    { captureDropped: 12 },
    { captureDropped: 12 },
    { captureDropped: 12 },
    { captureDropped: 12 },
    { captureDropped: 0 },
    { captureDropped: 0 },
    { captureDropped: 0 },
    { captureDropped: 0 },
    { captureDropped: 0 },
  ]);
  assert.equal(pressureHint(recoveredBeyond5s), '');

  // Retransmits only occurred before the latest 5s window
  const oldRetransmits = makeSeries([
    { tcpRetransmits: 0, mediaAckP95Ms: 120, controlRtt: 100 },
    { tcpRetransmits: 5, mediaAckP95Ms: 120, controlRtt: 100 },
    { tcpRetransmits: 10, mediaAckP95Ms: 120, controlRtt: 100 },
    { tcpRetransmits: 15, mediaAckP95Ms: 120, controlRtt: 100 },
    { tcpRetransmits: 15, mediaAckP95Ms: 120, controlRtt: 100 },
    { tcpRetransmits: 15, mediaAckP95Ms: 120, controlRtt: 100 },
    { tcpRetransmits: 15, mediaAckP95Ms: 120, controlRtt: 100 },
    { tcpRetransmits: 15, mediaAckP95Ms: 120, controlRtt: 100 },
  ]);
  assert.equal(pressureHint(oldRetransmits), '');
});

test('handles elapsedMs resets, timestamp gaps, abnormal intervalMs, and tcpRetransmits counter resets', () => {
  // elapsedMs session reset leaving only 2 post-reset samples -> must not merge across reset
  const sessionResetShort = [
    makeSample({ captureDropped: 10, elapsedMs: 10000 }),
    makeSample({ captureDropped: 10, elapsedMs: 11000 }),
    makeSample({ captureDropped: 10, elapsedMs: 12000 }),
    makeSample({ captureDropped: 10, elapsedMs: 1000 }),
    makeSample({ captureDropped: 10, elapsedMs: 2000 }),
  ];
  assert.equal(pressureHint(sessionResetShort), '');

  // elapsedMs session reset followed by 3 post-reset bad samples -> detects post-reset anomaly
  const sessionResetSustained = [
    makeSample({ captureDropped: 0, elapsedMs: 50000 }),
    makeSample({ captureDropped: 10, elapsedMs: 1000 }),
    makeSample({ captureDropped: 10, elapsedMs: 2000 }),
    makeSample({ captureDropped: 10, elapsedMs: 3000 }),
  ];
  assert.equal(pressureHint(sessionResetSustained), '采集到编码持续丢帧');

  // Interruption gap in elapsedMs (>2500ms)
  const interrupted = [
    makeSample({ captureDropped: 10, elapsedMs: 1000 }),
    makeSample({ captureDropped: 10, elapsedMs: 2000 }),
    makeSample({ captureDropped: 10, elapsedMs: 9000 }),
    makeSample({ captureDropped: 10, elapsedMs: 10000 }),
  ];
  assert.equal(pressureHint(interrupted), '');

  // Abnormal intervalMs (freeze/stall or zero interval)
  const longInterval = makeSeries([
    { captureDropped: 10, intervalMs: 1000 },
    { captureDropped: 10, intervalMs: 1000 },
    { captureDropped: 10, intervalMs: 5000 },
  ]);
  assert.equal(pressureHint(longInterval), '');

  const zeroInterval = makeSeries([
    { captureDropped: 10, intervalMs: 1000 },
    { captureDropped: 10, intervalMs: 1000 },
    { captureDropped: 10, intervalMs: 0 },
  ]);
  assert.equal(pressureHint(zeroInterval), '');

  // tcpRetransmits counter reset mid-window must not combine pre- and post-reset deltas
  const counterResetNoAlert = makeSeries([
    { tcpRetransmits: 100, mediaAckP95Ms: 85, controlRtt: 15 },
    { tcpRetransmits: 103, mediaAckP95Ms: 85, controlRtt: 15 },
    { tcpRetransmits: 1, mediaAckP95Ms: 85, controlRtt: 15 },
    { tcpRetransmits: 2, mediaAckP95Ms: 85, controlRtt: 15 },
    { tcpRetransmits: 2, mediaAckP95Ms: 85, controlRtt: 15 },
  ]);
  assert.equal(pressureHint(counterResetNoAlert), '');

  // tcpRetransmits counter reset across a missing value
  const counterResetWithNull = makeSeries([
    { tcpRetransmits: 100, mediaAckP95Ms: 85, controlRtt: 15 },
    { tcpRetransmits: null, mediaAckP95Ms: 85, controlRtt: 15 },
    { tcpRetransmits: 1, mediaAckP95Ms: 85, controlRtt: 15 },
    { tcpRetransmits: 2, mediaAckP95Ms: 85, controlRtt: 15 },
  ]);
  assert.equal(pressureHint(counterResetWithNull), '');

  // tcpRetransmits counter reset followed by genuine >=2 post-reset retransmit intervals
  const counterResetThenSustained = makeSeries([
    { tcpRetransmits: 100, mediaAckP95Ms: 90, controlRtt: 15 },
    { tcpRetransmits: 102, mediaAckP95Ms: 90, controlRtt: 15 },
    { tcpRetransmits: 0, mediaAckP95Ms: 90, controlRtt: 15 },
    { tcpRetransmits: 2, mediaAckP95Ms: 95, controlRtt: 15 },
    { tcpRetransmits: 5, mediaAckP95Ms: 105, controlRtt: 15 },
  ]);
  assert.equal(pressureHint(counterResetThenSustained), '近期多次重传且帧确认耗时偏高');
});

test('avoids false positives on static, idle, 60/120 active rate limits, coalescing, transient spikes, and clean high-RTT WAN', () => {
  // Static no-frame desktop (even with stale ack, retransmits, or huge presentIntervalP95Ms)
  const staticDesktop = makeSeries([
    {
      captureFps: 0,
      encodeFps: 0,
      sendFps: 0,
      receiveFps: 0,
      fps: 0,
      presentFps: 0,
      presentIntervalP95Ms: 1000,
      mediaAckP95Ms: 150,
      tcpRetransmits: 10,
    },
    {
      captureFps: 0,
      encodeFps: 0,
      sendFps: 0,
      receiveFps: 0,
      fps: 0,
      presentFps: 0,
      presentIntervalP95Ms: 1000,
      mediaAckP95Ms: 160,
      tcpRetransmits: 13,
    },
    {
      captureFps: 0,
      encodeFps: 0,
      sendFps: 0,
      receiveFps: 0,
      fps: 0,
      presentFps: 0,
      presentIntervalP95Ms: 1000,
      mediaAckP95Ms: 170,
      tcpRetransmits: 16,
    },
  ]);
  assert.equal(pressureHint(staticDesktop), '');

  // Idle desktop (blinking cursor 1-3fps with large present intervals)
  const idleDesktop = makeSeries([
    { captureFps: 2, encodeFps: 2, sendFps: 2, receiveFps: 2, fps: 2, presentFps: 2, presentIntervalP95Ms: 600 },
    { captureFps: 1, encodeFps: 1, sendFps: 1, receiveFps: 1, fps: 1, presentFps: 1, presentIntervalP95Ms: 950 },
    { captureFps: 3, encodeFps: 3, sendFps: 3, receiveFps: 3, fps: 3, presentFps: 3, presentIntervalP95Ms: 420 },
  ]);
  assert.equal(pressureHint(idleDesktop), '');

  // Active 60fps rate limit / frame coalescing (capture 120 -> encode 60, captureDropped = 0)
  const activeLimit60 = makeSeries([
    { captureFps: 120, encodeFps: 60, sendFps: 60, receiveFps: 60, fps: 60, presentFps: 60, captureDropped: 0, presentIntervalP95Ms: 18 },
    { captureFps: 120, encodeFps: 59, sendFps: 59, receiveFps: 59, fps: 59, presentFps: 59, captureDropped: 0, presentIntervalP95Ms: 19 },
    { captureFps: 120, encodeFps: 60, sendFps: 60, receiveFps: 60, fps: 60, presentFps: 60, captureDropped: 0, presentIntervalP95Ms: 18 },
  ]);
  assert.equal(pressureHint(activeLimit60), '');

  // Active 120fps rate limit / coalescing (capture 240 -> encode 120, captureDropped = 0)
  const activeLimit120 = makeSeries([
    { captureFps: 240, encodeFps: 120, sendFps: 120, receiveFps: 120, fps: 120, presentFps: 120, captureDropped: 0, presentIntervalP95Ms: 10 },
    { captureFps: 240, encodeFps: 119, sendFps: 119, receiveFps: 119, fps: 119, presentFps: 119, captureDropped: 0, presentIntervalP95Ms: 11 },
    { captureFps: 240, encodeFps: 120, sendFps: 120, receiveFps: 120, fps: 120, presentFps: 120, captureDropped: 0, presentIntervalP95Ms: 10 },
  ]);
  assert.equal(pressureHint(activeLimit120), '');

  // 120fps stream presented on 60Hz VSync cap
  const vsyncLimit60 = makeSeries([
    { captureFps: 120, encodeFps: 120, sendFps: 120, receiveFps: 120, fps: 120, presentFps: 60, presentIntervalP95Ms: 18 },
    { captureFps: 120, encodeFps: 120, sendFps: 120, receiveFps: 120, fps: 120, presentFps: 60, presentIntervalP95Ms: 18 },
    { captureFps: 120, encodeFps: 120, sendFps: 120, receiveFps: 120, fps: 120, presentFps: 60, presentIntervalP95Ms: 18 },
  ]);
  assert.equal(pressureHint(vsyncLimit60), '');

  // Missing captureDropped during 120->60 coalescing must not guess capture drop
  const coalescingMissingDrop = makeSeries([
    { captureFps: 120, encodeFps: 60, captureDropped: undefined },
    { captureFps: 120, encodeFps: 60, captureDropped: undefined },
    { captureFps: 120, encodeFps: 60, captureDropped: undefined },
  ]);
  assert.equal(pressureHint(coalescingMissingDrop), '');

  // Minor 1-frame capture jitter at 60fps
  const minorJitter = makeSeries([
    { captureFps: 60, encodeFps: 59, captureDropped: 1 },
    { captureFps: 60, encodeFps: 59, captureDropped: 1 },
    { captureFps: 60, encodeFps: 59, captureDropped: 1 },
  ]);
  assert.equal(pressureHint(minorJitter), '');

  // Transient 2-second spike or recovered 3-second spike
  const transientSpike = makeSeries([
    { captureDropped: 0 },
    { captureDropped: 0 },
    { captureDropped: 8 },
    { captureDropped: 8 },
  ]);
  assert.equal(pressureHint(transientSpike), '');

  const recoveredSpike = makeSeries([
    { captureDropped: 8 },
    { captureDropped: 8 },
    { captureDropped: 8 },
    { captureDropped: 0 },
  ]);
  assert.equal(pressureHint(recoveredSpike), '');

  // Retransmits without elevated mediaAckP95Ms
  const retransWithoutAckSpike = makeSeries([
    { tcpRetransmits: 0, mediaAckP95Ms: 18, controlRtt: 12 },
    { tcpRetransmits: 3, mediaAckP95Ms: 20, controlRtt: 12 },
    { tcpRetransmits: 6, mediaAckP95Ms: 19, controlRtt: 12 },
    { tcpRetransmits: 9, mediaAckP95Ms: 21, controlRtt: 12 },
  ]);
  assert.equal(pressureHint(retransWithoutAckSpike), '');

  // Single retransmit segment with elevated ack is not "multiple retransmits"
  const singleRetrans = makeSeries([
    { tcpRetransmits: 10, mediaAckP95Ms: 85, controlRtt: 15 },
    { tcpRetransmits: 10, mediaAckP95Ms: 85, controlRtt: 15 },
    { tcpRetransmits: 11, mediaAckP95Ms: 85, controlRtt: 15 },
    { tcpRetransmits: 11, mediaAckP95Ms: 85, controlRtt: 15 },
  ]);
  assert.equal(pressureHint(singleRetrans), '');

  // Clean high-RTT WAN link (120ms RTT, proportional transit and ack latency)
  const cleanHighRttWan = makeSeries([
    { controlRtt: 120, transitP95Ms: 65, mediaAckP95Ms: 132, tcpRetransmits: 0 },
    { controlRtt: 122, transitP95Ms: 66, mediaAckP95Ms: 136, tcpRetransmits: 1 },
    { controlRtt: 118, transitP95Ms: 64, mediaAckP95Ms: 130, tcpRetransmits: 2 },
    { controlRtt: 121, transitP95Ms: 65, mediaAckP95Ms: 134, tcpRetransmits: 2 },
  ]);
  assert.equal(pressureHint(cleanHighRttWan), '');
});

test('does not mutate input history or sample objects', () => {
  const history = Object.freeze(
    makeSeries([
      { captureDropped: 6 },
      { captureDropped: 7 },
      { captureDropped: 8 },
    ]).map((sample) => Object.freeze(sample)),
  );
  assert.equal(pressureHint(history), '采集到编码持续丢帧');
});

test('show recurring aligned transit and ACK tails before capture skips, without inferring a cause',()=>{
  const stamp=(n,extra={})=>({hostSampleId:n,hostSampleAgeMs:400,clockBoundMs:1.2,
    mediaAckP95Ms:62,transitP95Ms:40,captureDropped:8,...extra});
  const samples=makeSeries([stamp(1),{},stamp(3),{},stamp(5)]);
  assert.equal(pressureHint(samples),'传输与帧确认 P95 多次达到 40 ms');
  assertValidHintFormat(pressureHint(samples));
  for (const missing of [{hostSampleAgeMs:501},{hostSampleAgeMs:null},{hostSampleId:3},
    {clockBoundMs:10.1},{clockBoundMs:null},{mediaAckP95Ms:39.99},{transitP95Ms:39.99},
    {presentFps:14.99},{receiveFps:0},{receiveFps:'55'},{_framesUnchanged:true}]) {
    const less=[...samples.slice(0,4),{...samples[4],...missing}];
    assert.equal(pressureHint(less),'采集到编码持续丢帧');
  }
  assert.equal(pressureHint(makeSeries([stamp(1),stamp(2),stamp(3),{}])),'');
  const retried=makeSeries([stamp(1),stamp(2),stamp(3)].map((r,i)=>({...r,tcpRetransmits:i})));
  assert.equal(pressureHint(retried),'近期多次重传且帧确认耗时偏高');
});
