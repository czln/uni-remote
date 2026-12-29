'use strict';

// Append-only CSV extension. Host fields also cross the control channel,
// but its peer must never set the viewer's measurements or sample counts.
const HOST_FLOW_BOUNDS = Object.freeze({
  skipOther:[0,65535], skipCredit:[0,65535], skipLatest:[0,65535],
  skipEncoder:[0,65535], skipAdmission:[0,65535], skipCodec:[0,65535],
  packetQueueP95Ms:[0,30000], encodeP95Ms:[0,30000], hostLoopLagMaxMs:[0,30000],
  relayBlockedMs:[0,30000], tcpPeakBufferedBytes:[0,0xffffffff]
});
const VIEWER_FLOW_LIMITS = Object.freeze({
  ackWaitP95Ms:60000, videoRttMaxMs:60000, viewerLoopLagMaxMs:60000,
  controlRttMaxMs:60000, controlRttAgeMs:60000, controlRttCount:1000
});
// Native desktop latency tails and process CPU sampling (Metal / D3D11 native sessions).
const NATIVE_TRANSPORTS = new Set(['metal', 'd3d11']);
const HOST_NATIVE_BOUNDS = Object.freeze({
  hostCpuPct:[0,6400],
  audioSendPps:[0,2000],
  audioSendDropped:[0,65535]
});
const VIEWER_NATIVE_LIMITS = Object.freeze({
  viewerCpuPct:6400, intervalP99Ms:60000, visibleAgeP50Ms:60000,
  visibleAgeP99Ms:60000, inputFrameP99Ms:60000, freezeMaxMs:60000,
  audioRcvPps:2000, audioBufMs:60000, audioUnderruns:65535, audioOverruns:65535
});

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
  'transport','captureMs','captureDropped','transitMs','renderMs','clockBoundMs',
  'inputFrameMs','inputFrameP95Ms','inputSamples','captureQueueMs','transitP95Ms',
  'tcpPackets','tcpRetransmits','tcpRetransmitBytes','tcpBufferedBytes',
  'captureCoalesced',
  'presentIntervalMs','presentIntervalP95Ms','presentIntervalMaxMs','presentIntervalSamples',
  'mediaAckMs','mediaAckP95Ms','targetKbps',
  'rttP50Ms','rttP95Ms','rttMaxMs','rttSamples',
  'hostIntervalMs','hostSampleAgeMs','hostSampleId',
  'inputMatched10s','inputSuperseded10s','inputExpired10s','inputPending',
  'drawableWidth','drawableHeight',
  'hostLateMs',
  'visibleAgeP95Ms','visibleAgeOver50Pct','visibleAgeOver100Pct','visibleAgeDurationMs',
  'displaySync',
  ...Object.keys(HOST_FLOW_BOUNDS),
  ...Object.keys(VIEWER_FLOW_LIMITS),
  'hostCpuPct',
  'viewerCpuPct','intervalP99Ms','visibleAgeP50Ms','visibleAgeP99Ms','inputFrameP99Ms','freezeMaxMs',
  'audioHostActive','audioSendPps','audioSendDropped',
  'audioActive','audioRcvPps','audioBufMs','audioUnderruns','audioOverruns',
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
  'captureMs','captureDropped','captureQueueMs','captureCoalesced',
  'tcpPackets','tcpRetransmits','tcpRetransmitBytes','tcpBufferedBytes',
  'mediaAckMs','mediaAckP95Ms','targetKbps',
  // Age and late arrival are measured by the viewer and never accepted from a peer.
  'hostIntervalMs','hostSampleId',
  ...Object.keys(HOST_FLOW_BOUNDS),
  'hostCpuPct',
  'audioHostActive',
  'audioSendPps',
  'audioSendDropped',
]);

const CODECS = Object.freeze(['H264', 'H265', 'VP8', 'VP9', 'AV1']);
const LIMITATIONS = Object.freeze(['none', 'cpu', 'bandwidth', 'other']);
const HOST_STATS_INTERVAL_MS = 500;
const CONTROL_RTT_MAX_MS = 60000;
const MAX_INPUT_KEYS = 64;

// These counters belong to the viewer. A peer cannot supply or override them.
const INPUT_COUNT_LIMITS = Object.freeze({
  inputMatched10s:128, inputSuperseded10s:128, inputExpired10s:128, inputPending:32
});

const HOST_STATS_BOUNDS = Object.freeze({
  captureFps: [0, 1000],
  encodeFps: [0, 1000],
  sendFps: [0, 1000],
  sendMbps: [0, 10000],
  encodeMs: [0, 60000],
  packetQueueMs: [0, 60000],
  captureMs:[0,60000],
  captureQueueMs:[0,60000],
  captureDropped:[0,65535],
  captureCoalesced:[0,65535],
  tcpPackets:[0,Number.MAX_SAFE_INTEGER],
  tcpRetransmits:[0,Number.MAX_SAFE_INTEGER],
  tcpRetransmitBytes:[0,Number.MAX_SAFE_INTEGER],
  tcpBufferedBytes:[0,0xffffffff],
  mediaAckMs:[0,30000],
  mediaAckP95Ms:[0,30000],
  targetKbps:[500,160000],
  hostIntervalMs:[1,60000],
  hostSampleId:[1,Number.MAX_SAFE_INTEGER],
  ...HOST_FLOW_BOUNDS,
  ...HOST_NATIVE_BOUNDS,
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

function hostNumber(key,value) {
  const [min,max] = HOST_STATS_BOUNDS[key];
  const n = finiteInRange(value,min,max);
  const integral = key.startsWith('tcp') || key.startsWith('skip') ||
    key==='captureCoalesced' || key==='targetKbps' || key==='hostSampleId' ||
    key==='audioSendDropped';
  return integral && !Number.isSafeInteger(n) ? null : n;
}

function sanitizeHostStats(input) {
  if (!isPlainObject(input)) return null;
  if (Object.keys(input).length > MAX_INPUT_KEYS) return null;
  const out = {};
  let measured = false;
  for (const key of HOST_STATS_KEYS) {
    const value = hasOwn.call(input, key) ? input[key] : null;
    if (value == null) {
      out[key] = null;
      continue;
    }
    // Empty or metadata-only reports must not consume the next rate-limit slot.
    if (key!=='hostIntervalMs' && key!=='hostSampleId') measured=true;
    if (key === 'powerEfficientEncoder' || key === 'audioHostActive') {
      if (typeof value !== 'boolean') return null;
      out[key] = value;
      continue;
    }
    if (key === 'limitation') {
      if (typeof value !== 'string' || !LIMITATIONS.includes(value)) return null;
      out[key] = value;
      continue;
    }
    const num = hostNumber(key,value);
    if (num === null) return null;
    out[key] = num;
  }
  return measured ? out : null;
}

function sanitizeControlRtt(raw) {
  const ms = typeof raw === 'number' ? raw : (isPlainObject(raw) ? raw.ms : NaN);
  return finiteInRange(ms, 0, CONTROL_RTT_MAX_MS);
}

function validDrawableAxis(size,source,transport) {
  // A D3D11 swap chain follows the window size even when the video is upscaled.
  // Metal still caps the texture at the received dimensions.
  return Number.isInteger(size) && size>=1 && Number.isSafeInteger(source) && source>=1 &&
    (transport==='d3d11' ? size<=16384 : size<=8192 && size<=source);
}

function sanitizeMetrics(input) {
  if (!isPlainObject(input)) return null;
  // Keep a small allowance for discarded renderer-only keys as the fixed
  // export schema grows. The inbound host message budget stays unchanged.
  if (Object.keys(input).length > Math.max(MAX_INPUT_KEYS,METRIC_KEYS.length+8)) return null;
  const out = emptyMetrics();
  for (const key of METRIC_KEYS) {
    const value = hasOwn.call(input, key) ? input[key] : null;
    if (value == null) continue;
    if (key === 'transport') {
      if (!NATIVE_TRANSPORTS.has(value) && value!=='webrtc') return null;
      out[key]=value;
    } else if (key === 'codec') {
      if (typeof value !== 'string' || !CODECS.includes(value)) return null;
      out[key] = value;
    } else if (key === 'powerEfficientEncoder' || key === 'powerEfficientDecoder' || key === 'displaySync') {
      if (typeof value !== 'boolean') return null;
      out[key] = value;
    } else if (key === 'audioActive' || key === 'audioHostActive') {
      if (!NATIVE_TRANSPORTS.has(out.transport) || typeof value !== 'boolean') return null;
      out[key] = value;
    } else if (key === 'limitation') {
      if (typeof value !== 'string' || !LIMITATIONS.includes(value)) return null;
      out[key] = value;
    } else if (hasOwn.call(INPUT_COUNT_LIMITS,key)) {
      const n=finiteInRange(value,0,INPUT_COUNT_LIMITS[key]);
      if (!Number.isInteger(n)) return null;
      out[key]=n;
    } else if (hasOwn.call(VIEWER_FLOW_LIMITS,key)) {
      const n=finiteInRange(value,0,VIEWER_FLOW_LIMITS[key]);
      if (n===null || (key==='controlRttCount' && !Number.isInteger(n))) return null;
      out[key]=n;
    } else if (hasOwn.call(VIEWER_NATIVE_LIMITS,key)) {
      const n=finiteInRange(value,0,VIEWER_NATIVE_LIMITS[key]);
      const integral=key==='audioUnderruns' || key==='audioOverruns';
      if (!NATIVE_TRANSPORTS.has(out.transport) || n===null || (integral && !Number.isInteger(n))) return null;
      out[key]=n;
    } else if (hasOwn.call(HOST_NATIVE_BOUNDS,key) || hasOwn.call(HOST_FLOW_BOUNDS,key) ||
               key==='captureCoalesced' || key==='mediaAckMs' || key==='mediaAckP95Ms' ||
               key==='targetKbps' || key==='hostIntervalMs' || key==='hostSampleId') {
      if (hasOwn.call(HOST_NATIVE_BOUNDS,key) && !NATIVE_TRANSPORTS.has(out.transport)) return null;
      const num=hostNumber(key,value);
      if (num===null) return null;
      out[key]=num;
    } else {
      const max = key === 'loss' ? 100 : key==='rttSamples' ? 64 : key==='hostSampleAgeMs' ? 2500 :
        key.startsWith('rtt') && key.endsWith('Ms') ? 8000 : Number.MAX_SAFE_INTEGER;
      const num = finiteInRange(value, 0, max);
      if (num === null || (key==='rttSamples' && !Number.isInteger(num))) return null;
      out[key] = num;
    }
  }
  // Only the viewer's own native presentation layer can report its current sync state.
  if (out.displaySync!=null && !NATIVE_TRANSPORTS.has(out.transport)) return null;
  if (out.drawableWidth!=null || out.drawableHeight!=null) {
    // Compare the already sanitized snapshot, never read a getter twice.
    if (!validDrawableAxis(out.drawableWidth,out.width,out.transport) ||
        !validDrawableAxis(out.drawableHeight,out.height,out.transport)) return null;
  }
  // Only a complete native host report can fill a previously settled viewer row.
  if (out.hostLateMs!=null && (
    !Number.isInteger(out.hostLateMs) || out.hostLateMs<1 || out.hostLateMs>500 ||
    !NATIVE_TRANSPORTS.has(out.transport) || out.hostSampleId==null || out.hostSampleAgeMs==null || out.hostIntervalMs==null
  )) return null;
  // Weight only calibrated, continuous presentation intervals. D3D11 uses
  // successful Present returns. Missing coverage is not a zero-delay sample.
  const {visibleAgeP95Ms:p95, visibleAgeOver50Pct:over50,
    visibleAgeOver100Pct:over100, visibleAgeDurationMs:span}=out;
  if (p95!=null || over50!=null || over100!=null || span!=null) {
    if (!NATIVE_TRANSPORTS.has(out.transport) || out.clockBoundMs==null || !(out.presentFps>0) ||
        !Number.isInteger(out.ageSamples) || out.ageSamples<1 || out.ageSamples>2048 ||
        !Number.isInteger(out.presentIntervalSamples) || out.presentIntervalSamples<1 || out.presentIntervalSamples>2048 ||
        p95==null || p95>10500 || over50==null || over50>100 || over100==null || over100>over50 ||
        !(span>0 && span<=10000)) return null;
  }
  return out;
}

module.exports = {
  METRIC_KEYS,
  HOST_STATS_KEYS,
  CODECS,
  LIMITATIONS,
  NATIVE_TRANSPORTS,
  HOST_STATS_INTERVAL_MS,
  HOST_STATS_BOUNDS,
  CONTROL_RTT_MAX_MS,
  emptyMetrics,
  sanitizeHostStats,
  sanitizeControlRtt,
  sanitizeMetrics,
};
