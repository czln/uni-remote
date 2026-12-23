'use strict';

const METRIC_KEYS = Object.freeze([
  'elapsedMs', 'intervalMs', 'ageSamples',
  'width',
  'height',
  'fps',
  'captureFps',
  'encodeFps',
  'sendFps',
  'receiveFps',
  'presentFps',
  'mbps',
  'sendMbps',
  'rtt',
  'controlRtt',
  'loss',
  'dropped',
  'freezes',
  'jitterMs',
  'bufferMs',
  'decodeMs',
  'encodeMs',
  'processingMs',
  'assemblyMs',
  'packetQueueMs',
  'frameAgeMs',
  'frameAgeP95Ms',
  'presentWaitMs',
  'lastFrameAgoMs',
  'frames',
  'jitterTargetMs',
  'codec',
  'powerEfficientEncoder',
  'powerEfficientDecoder',
  'limitation',
]);

const HOST_STATS_KEYS = Object.freeze([
  'captureFps',
  'encodeFps',
  'sendFps',
  'sendMbps',
  'encodeMs',
  'packetQueueMs',
  'powerEfficientEncoder',
  'limitation',
]);

const CODECS = Object.freeze(['H264', 'H265', 'VP8', 'VP9', 'AV1']);
const LIMITATIONS = Object.freeze(['none', 'cpu', 'bandwidth', 'other']);
const HOST_STATS_INTERVAL_MS = 500;
const CONTROL_RTT_MAX_MS = 60000;
const MAX_INPUT_KEYS = 64;

const HOST_STATS_BOUNDS = Object.freeze({
  captureFps: [0, 1000],
  encodeFps: [0, 1000],
  sendFps: [0, 1000],
  sendMbps: [0, 10000],
  encodeMs: [0, 60000],
  packetQueueMs: [0, 60000],
});

const hasOwn = Object.prototype.hasOwnProperty;

function isPlainObject(value) {
  if(value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype=Object.getPrototypeOf(value);
  return prototype===Object.prototype || prototype===null;
}

function finiteInRange(value, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    return null;
  }
  return value === 0 ? 0 : value;
}

function emptyMetrics() {
  const out = {};
  for (const key of METRIC_KEYS) out[key] = null;
  return out;
}

function sanitizeHostStats(input) {
  if (!isPlainObject(input)) return null;
  if (Object.keys(input).length > MAX_INPUT_KEYS) return null;
  const out = {};
  let seen = 0;
  for (const key of HOST_STATS_KEYS) {
    const value = hasOwn.call(input, key) ? input[key] : null;
    if (value == null) {
      out[key] = null;
      continue;
    }
    // JSON represents NaN/Infinity as null. Empty reports must not take
    // a rate-limit slot away from the next real sample.
    seen++;
    if (key === 'powerEfficientEncoder') {
      if (typeof value !== 'boolean') return null;
      out[key] = value;
      continue;
    }
    if (key === 'limitation') {
      if (typeof value !== 'string' || !LIMITATIONS.includes(value)) return null;
      out[key] = value;
      continue;
    }
    const [min, max] = HOST_STATS_BOUNDS[key];
    const num = finiteInRange(value, min, max);
    if (num === null) return null;
    out[key] = num;
  }
  return seen > 0 ? out : null;
}

function sanitizeControlRtt(raw) {
  const ms = typeof raw === 'number' ? raw : (isPlainObject(raw) ? raw.ms : NaN);
  return finiteInRange(ms, 0, CONTROL_RTT_MAX_MS);
}

function sanitizeMetrics(input) {
  if (!isPlainObject(input)) return null;
  if (Object.keys(input).length > MAX_INPUT_KEYS) return null;
  const out = emptyMetrics();
  for (const key of METRIC_KEYS) {
    const value = hasOwn.call(input, key) ? input[key] : null;
    if (value == null) continue;
    if (key === 'codec') {
      if (typeof value !== 'string' || !CODECS.includes(value)) return null;
      out[key] = value;
    } else if (key === 'powerEfficientEncoder' || key === 'powerEfficientDecoder') {
      if (typeof value !== 'boolean') return null;
      out[key] = value;
    } else if (key === 'limitation') {
      if (typeof value !== 'string' || !LIMITATIONS.includes(value)) return null;
      out[key] = value;
    } else {
      const max = key === 'loss' ? 100 : Number.MAX_SAFE_INTEGER;
      const num = finiteInRange(value, 0, max);
      if (num === null) return null;
      out[key] = num;
    }
  }
  return out;
}

module.exports = {
  METRIC_KEYS,
  HOST_STATS_KEYS,
  CODECS,
  LIMITATIONS,
  HOST_STATS_INTERVAL_MS,
  HOST_STATS_BOUNDS,
  CONTROL_RTT_MAX_MS,
  emptyMetrics,
  sanitizeHostStats,
  sanitizeControlRtt,
  sanitizeMetrics,
};
