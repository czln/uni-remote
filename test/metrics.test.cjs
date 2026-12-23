'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  METRIC_KEYS,
  HOST_STATS_KEYS,
  CODECS,
  LIMITATIONS,
  emptyMetrics,
  sanitizeHostStats,
  sanitizeControlRtt,
  sanitizeMetrics,
} = require('../src/main/metrics.cjs');

test('shared metric schema defines the exact flat keys and null defaults', () => {
  const expected = [
    'elapsedMs', 'intervalMs', 'ageSamples', 'width', 'height', 'fps',
    'captureFps', 'encodeFps', 'sendFps', 'receiveFps', 'presentFps',
    'mbps', 'sendMbps', 'rtt', 'controlRtt', 'loss', 'dropped', 'freezes',
    'jitterMs', 'bufferMs', 'decodeMs', 'encodeMs', 'processingMs',
    'assemblyMs', 'packetQueueMs', 'frameAgeMs', 'frameAgeP95Ms',
    'presentWaitMs', 'lastFrameAgoMs', 'frames', 'jitterTargetMs',
    'codec', 'powerEfficientEncoder', 'powerEfficientDecoder', 'limitation',
  ];
  assert.deepEqual([...METRIC_KEYS], expected);
  assert.deepEqual([...HOST_STATS_KEYS], [
    'captureFps', 'encodeFps', 'sendFps', 'sendMbps',
    'encodeMs', 'packetQueueMs', 'powerEfficientEncoder', 'limitation',
  ]);
  assert.deepEqual([...CODECS], ['H264', 'H265', 'VP8', 'VP9', 'AV1']);
  assert.deepEqual([...LIMITATIONS], ['none', 'cpu', 'bandwidth', 'other']);

  const empty = emptyMetrics();
  assert.deepEqual(Object.keys(empty), expected);
  for (const key of expected) assert.equal(empty[key], null);
});

test('sanitizeHostStats validates allowlist, bounds, types, and strips extra keys', () => {
  const valid = {
    captureFps: 120,
    encodeFps: 119.5,
    sendFps: 119.5,
    sendMbps: 42.75,
    encodeMs: 2.4,
    packetQueueMs: -0,
    powerEfficientEncoder: true,
    limitation: 'none',
    extra: 'ignored',
  };
  assert.deepEqual(sanitizeHostStats(valid), {
    captureFps: 120,
    encodeFps: 119.5,
    sendFps: 119.5,
    sendMbps: 42.75,
    encodeMs: 2.4,
    packetQueueMs: 0,
    powerEfficientEncoder: true,
    limitation: 'none',
  });

  // Partial sample defaults omitted allowlisted keys to null.
  assert.deepEqual(sanitizeHostStats({ captureFps: 60, powerEfficientEncoder: null }), {
    captureFps: 60,
    encodeFps: null,
    sendFps: null,
    sendMbps: null,
    encodeMs: null,
    packetQueueMs: null,
    powerEfficientEncoder: null,
    limitation: null,
  });

  // Boundary values.
  assert.deepEqual(sanitizeHostStats({
    captureFps: 0,
    encodeFps: 1000,
    sendFps: 1000,
    sendMbps: 10000,
    encodeMs: 60000,
    packetQueueMs: 60000,
    powerEfficientEncoder: false,
    limitation: 'other',
  }), {
    captureFps: 0,
    encodeFps: 1000,
    sendFps: 1000,
    sendMbps: 10000,
    encodeMs: 60000,
    packetQueueMs: 60000,
    powerEfficientEncoder: false,
    limitation: 'other',
  });

  // Prototype pollution attempt does not leak.
  const parsed = JSON.parse('{"captureFps":60,"__proto__":{"polluted":true}}');
  const clean = sanitizeHostStats(parsed);
  assert.equal(clean.captureFps, 60);
  assert.equal(({}).polluted, undefined);

  // Malformed inputs return null.
  for (const bad of [
    null,
    undefined,
    'str',
    123,
    [],
    {},
    { unrelated: 1 },
    { captureFps: null },
    { captureFps: -0.1 },
    { captureFps: 1000.1 },
    { captureFps: NaN },
    { captureFps: Infinity },
    { captureFps: '60' },
    { sendMbps: 10001 },
    { encodeMs: 60001 },
    { packetQueueMs: -1 },
    { powerEfficientEncoder: 1 },
    { powerEfficientEncoder: 'true' },
    { limitation: 'thermal' },
    { limitation: 0 },
  ]) {
    assert.equal(sanitizeHostStats(bad), null);
  }
});

test('sanitizeControlRtt validates finite non-negative milliseconds', () => {
  assert.equal(sanitizeControlRtt(0), 0);
  assert.equal(sanitizeControlRtt(-0), 0);
  assert.equal(sanitizeControlRtt(12.5), 12.5);
  assert.equal(sanitizeControlRtt({ ms: 8.2 }), 8.2);
  assert.equal(sanitizeControlRtt(60000), 60000);

  for (const bad of [-1, NaN, Infinity, -Infinity, 60001, '10', null, undefined, {}, []]) {
    assert.equal(sanitizeControlRtt(bad), null);
  }
});

test('sanitizeMetrics validates full flat schema and rejects malformed fields', () => {
  const full = sanitizeMetrics({
    elapsedMs: 5000,
    width: 2560,
    height: 1600,
    fps: 120,
    rtt: 3.2,
    controlRtt: 1.8,
    loss: 0.5,
    codec: 'H265',
    powerEfficientEncoder: true,
    powerEfficientDecoder: false,
    limitation: 'bandwidth',
    ignoredKey: 'nope',
  });
  assert.equal(full.elapsedMs, 5000);
  assert.equal(full.codec, 'H265');
  assert.equal(full.powerEfficientEncoder, true);
  assert.equal(full.powerEfficientDecoder, false);
  assert.equal(full.limitation, 'bandwidth');
  assert.equal(full.frameAgeMs, null);
  assert.equal('ignoredKey' in full, false);

  assert.equal(sanitizeMetrics(null), null);
  assert.equal(sanitizeMetrics([]), null);
  assert.equal(sanitizeMetrics({ codec: 'MPEG2' }), null);
  assert.equal(sanitizeMetrics({ limitation: 'bad' }), null);
  assert.equal(sanitizeMetrics({ powerEfficientEncoder: 'yes' }), null);
  assert.equal(sanitizeMetrics({ powerEfficientDecoder: 1 }), null);
  assert.equal(sanitizeMetrics({ loss: 101 }), null);
  assert.equal(sanitizeMetrics({ fps: -1 }), null);
  assert.equal(sanitizeMetrics({ rtt: NaN }), null);
});
