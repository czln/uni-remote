// Pure WebRTC stats -> flat per-second metrics, plus a bounded presentation-latency sampler.
// No pixels, no payloads: only counters and timings are read.
const WINDOW_MS = 10000; // percentile window
const FRESH_MS = 1500; // percentiles are reported only if a frame arrived this recently
const CAP = 4096; // ring size (>= 10 s at 120 fps with headroom)
const MAX_AGE_MS = 10000; // reject implausible capture->display estimates
const MAX_WAIT_MS = 1000; // reject implausible present waits
const CODECS = ['H264', 'H265', 'VP8', 'VP9', 'AV1'];
const KEYS = ['intervalMs', 'ageSamples', 'width', 'height', 'fps', 'captureFps', 'encodeFps', 'sendFps', 'receiveFps',
  'presentFps', 'mbps', 'sendMbps', 'rtt', 'controlRtt', 'loss', 'dropped', 'freezes', 'jitterMs', 'bufferMs',
  'decodeMs', 'encodeMs', 'processingMs', 'assemblyMs', 'packetQueueMs', 'frameAgeMs', 'frameAgeP95Ms',
  'presentWaitMs', 'lastFrameAgoMs', 'frames', 'jitterTargetMs', 'codec', 'powerEfficientEncoder', 'powerEfficientDecoder',
  'limitation'];

const fin = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const bool = (v) => (typeof v === 'boolean' ? v : null);
const ms = v => Number.isFinite(v) && v >= 0 ? v * 1000 : null;
const blank = () => Object.fromEntries(KEYS.map((k) => [k, null]));
const isVideo = (s) => s.kind === 'video' || s.mediaType === 'video';
const byId = (r, id) => (r && id != null && typeof r.get === 'function' ? r.get(id) || null : null);

function list(r, type) {
  const out = [];
  if (r && typeof r.values === 'function') for (const s of r.values()) if (s && s.type === type) out.push(s);
  return out;
}
// Main video RTP stream: the one that moved the most bytes.
function pick(r, type, bytesKey) {
  let best = null;
  for (const s of list(r, type)) if (isVideo(s) && (!best || (fin(s[bytesKey]) || 0) > (fin(best[bytesKey]) || 0))) best = s;
  return best;
}
// Previous sample of the same stat; null if absent, SSRC changed (new stream) or time did not advance.
function prevOf(previous, cur) {
  const p = byId(previous, cur.id);
  const a = fin(cur.timestamp), b = p && fin(p.timestamp);
  return p && p.ssrc === cur.ssrc && a !== null && b !== null && a > b ? p : null;
}
// Counter delta; null on missing data or counter reset (decrease).
const delta = (c, p, k) => {
  const a = c && fin(c[k]), b = p && fin(p[k]);
  return a === null || b === null || a === undefined || b === undefined || a < b ? null : a - b;
};
const perSec = (d, dt) => (d === null || !dt ? null : (d * 1000) / dt);
const mbps = (bytes, dt) => (bytes === null || !dt ? null : (bytes * 8) / dt / 1000);
const per = (n, d, scale = 1000) => (n === null || d === null || d <= 0 ? null : (n / d) * scale);

function codecOf(r, s) {
  const m = String(byId(r, s.codecId)?.mimeType || '').split('/')[1]?.toUpperCase().replace('HEVC', 'H265');
  return CODECS.includes(m) ? m : null;
}
function pairRtt(r, s) {
  const t = byId(r, s.transportId);
  let p = byId(r, t && t.selectedCandidatePairId);
  if (!p) p = list(r, 'candidate-pair').find((c) => c.nominated && c.state === 'succeeded') || null;
  return p ? ms(p.currentRoundTripTime) : null;
}

export function senderStats(report, previous = null) {
  const o = blank();
  const s = pick(report, 'outbound-rtp', 'bytesSent');
  if (!s) return o;
  const src = byId(report, s.mediaSourceId) || list(report, 'media-source').find(isVideo) || {};
  const p = prevOf(previous, s);
  const dt = p ? s.timestamp - p.timestamp : null;
  const psrc = p ? byId(previous, src.id) : null;
  const dEnc = delta(s, p, 'framesEncoded');
  o.width = fin(src.width) ?? fin(s.frameWidth);
  o.height = fin(src.height) ?? fin(s.frameHeight);
  o.codec = codecOf(report, s);
  o.limitation = ['none', 'cpu', 'bandwidth', 'other'].includes(s.qualityLimitationReason) ? s.qualityLimitationReason : null;
  // An implementation name is not reliable evidence of hardware acceleration.
  o.powerEfficientEncoder = bool(s.powerEfficientEncoder);
  o.frames = fin(s.framesEncoded);
  if (!dt) return o;
  o.intervalMs = dt;
  const sourceDt = src.timestamp - psrc?.timestamp;
  o.captureFps = perSec(delta(src, psrc, 'frames'), Number.isFinite(sourceDt) && sourceDt > 0 ? sourceDt : null);
  o.encodeFps = perSec(dEnc, dt);
  o.sendFps = perSec(delta(s, p, 'framesSent'), dt);
  o.mbps = o.sendMbps = mbps(delta(s, p, 'bytesSent'), dt);
  o.encodeMs = per(delta(s, p, 'totalEncodeTime'), dEnc);
  o.packetQueueMs = per(delta(s, p, 'totalPacketSendDelay'), delta(s, p, 'packetsSent'));
  return o;
}

export function receiverStats(report, previous = null) {
  const o = blank();
  const s = pick(report, 'inbound-rtp', 'bytesReceived');
  if (!s) return o;
  const p = prevOf(previous, s);
  const dt = p ? s.timestamp - p.timestamp : null;
  const dDec = delta(s, p, 'framesDecoded');
  const dEmit = delta(s, p, 'jitterBufferEmittedCount');
  o.width = fin(s.frameWidth);
  o.height = fin(s.frameHeight);
  o.codec = codecOf(report, s);
  o.powerEfficientDecoder = bool(s.powerEfficientDecoder);
  o.jitterMs = ms(s.jitter);
  o.rtt = pairRtt(report, s);
  o.frames = fin(s.framesDecoded);
  if (!dt) return o;
  o.intervalMs = dt;
  o.fps = perSec(dDec, dt);
  o.receiveFps = perSec(delta(s, p, 'framesReceived'), dt);
  o.mbps = mbps(delta(s, p, 'bytesReceived'), dt);
  o.dropped = delta(s, p, 'framesDropped');
  o.freezes = delta(s, p, 'freezeCount');
  const rx = delta(s, p, 'packetsReceived'), lost = delta(s, p, 'packetsLost');
  // packetsLost can legitimately shrink (late packets); clamp that interval to zero loss.
  const l = lost === null && fin(s.packetsLost) !== null && p && fin(p.packetsLost) !== null ? 0 : lost;
  o.loss = rx === null || l === null || rx + l <= 0 ? null : (l / (rx + l)) * 100;
  o.bufferMs = per(delta(s, p, 'jitterBufferDelay'), dEmit);
  o.jitterTargetMs = per(delta(s, p, 'jitterBufferTargetDelay'), dEmit);
  o.decodeMs = per(delta(s, p, 'totalDecodeTime'), dDec);
  o.processingMs = per(delta(s, p, 'totalProcessingDelay'), dDec);
  o.assemblyMs = per(delta(s, p, 'totalAssemblyTime'), delta(s, p, 'framesAssembledFromMultiplePackets'));
  return o;
}

const pct = (a, q) => {
  const i = (a.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
  return a[lo] + (a[hi] - a[lo]) * (i - lo);
};

export function createPresentationSampler(video, opts = {}) {
  const now = opts.now || (() => performance.now());
  const t = new Float64Array(CAP), age = new Float64Array(CAP), wait = new Float64Array(CAP);
  const can = !!video && typeof video.requestVideoFrameCallback === 'function';
  let n = 0, sampled = 0, run = false, gen = 0, handle = null, lastT = null, lastP = null, base = null;

  let freshAge = false, freshWait = false;
  // Hot path: store three numbers, no sorting or allocation.
  function on(at, m) {
    if (!Number.isFinite(at) || (lastT !== null && at < lastT)) return;
    m = m || {};
    const i = n++ % CAP;
    // Use only metadata on the local Performance timeline. Invalid or absent
    // timing must not turn into a plausible number by JavaScript coercion.
    const expected = fin(m.expectedDisplayTime);
    const valid = expected !== null && expected <= at + MAX_WAIT_MS;
    const a = valid && fin(m.captureTime) !== null && m.captureTime <= at ? expected - m.captureTime : NaN;
    const w = valid && fin(m.presentationTime) !== null ? expected - m.presentationTime : NaN;
    t[i] = at;
    age[i] = a >= 0 && a <= MAX_AGE_MS ? a : NaN;
    wait[i] = w >= 0 && w <= MAX_WAIT_MS ? w : NaN;
    if (Number.isFinite(age[i])) freshAge=true;
    if (Number.isFinite(wait[i])) freshWait=true;
    lastT = at;
    lastP = fin(m.presentedFrames);
    if (base === null) base = { t: at, p: lastP };
  }
  function arm(g) {
    handle = video.requestVideoFrameCallback((at, m) => {
      if (!run || g !== gen) return;
      arm(g);
      on(at, m);
    });
  }
  function collect(arr, ref) {
    const v = [];
    for (let i = 0, c = Math.min(n, CAP); i < c; i++) if (ref - t[i] <= WINDOW_MS && Number.isFinite(arr[i])) v.push(arr[i]);
    return v.sort((x, y) => x - y);
  }
  return {
    start() {
      if (!can || run) return;
      freshAge=freshWait=false;
      n = sampled = 0; lastT = lastP = base = null; run = true; arm(++gen);
    },
    sample() {
      const out = { ageSamples: null, presentFps: null, frameAgeMs: null, frameAgeP95Ms: null, presentWaitMs: null, lastFrameAgoMs: null };
      if (!run || lastT === null) return out;
      const ref = now();
      if (!Number.isFinite(ref) || ref < lastT || (base && ref < base.t)) return out;
      out.lastFrameAgoMs = ref - lastT;
      if (base && base.p !== null && lastP !== null && ref-base.t >= 250 && lastP >= base.p) {
        // Include idle time, even if the last callback arrived early in the interval.
        out.presentFps = (lastP - base.p) * 1000 / (ref - base.t);
      }
      base = { t: ref, p: lastP };
      const fresh = n !== sampled && ref - lastT <= FRESH_MS;
      sampled = n;
      const useAge=freshAge, useWait=freshWait;
      freshAge=freshWait=false;
      if (!fresh) return out;
      const a = useAge ? collect(age, ref) : [], w = useWait ? collect(wait, ref) : [];
      out.ageSamples = a.length;
      if (a.length) { out.frameAgeMs = pct(a, 0.5); out.frameAgeP95Ms = pct(a, 0.95); }
      if (w.length) out.presentWaitMs = pct(w, 0.5);
      return out;
    },
    stop() {
      run = false; gen++;
      if (handle !== null && video && typeof video.cancelVideoFrameCallback === 'function') video.cancelVideoFrameCallback(handle);
      handle = null;
    },
  };
}
