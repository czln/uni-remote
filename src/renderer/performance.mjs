import { perfText } from '../shared/i18n-perf.mjs';
import { t as translate, translateKnownMessage } from '../shared/i18n.mjs';
import {pressureHint} from './pressure.mjs';
import {evaluateWifiDiagnostics} from './wifi-diagnostics.mjs';

const SVG_NS = 'http://www.w3.org/2000/svg';
const MAX_HISTORY = 60;
const PLOT_LEFT = 32;
const PLOT_RIGHT = 384;
const PLOT_TOP = 6;
const PLOT_HEIGHT = 30;
const PLOT_WIDTH = PLOT_RIGHT - PLOT_LEFT;
const IDLE_MS_THRESHOLD = 1000;
const isNativeTransport = value => value === 'metal' || value === 'd3d11';
const transportLabel = value => value === 'd3d11' ? 'D3D11' : 'Metal';

// Per-report observations, not the rolling ten-second distributions above.
const FLOW_FIELDS = [
  ['skipCredit', 'perf.flow.skipCredit', 'perf.flow.skipCreditDesc'],
  ['skipLatest', 'perf.flow.skipLatest', 'perf.flow.skipLatestDesc'],
  ['skipEncoder', 'perf.flow.skipEncoder', 'perf.flow.skipEncoderDesc'],
  ['skipAdmission', 'perf.flow.skipAdmission', 'perf.flow.skipAdmissionDesc'],
  ['skipCodec', 'perf.flow.skipCodec', 'perf.flow.skipCodecDesc'],
  ['skipOther', 'perf.flow.skipOther', 'perf.flow.skipOtherDesc'],
  ['controlRttMaxMs', 'perf.flow.controlRttMaxMs', 'perf.flow.controlRttMaxMsDesc'],
  ['videoRttMaxMs', 'perf.flow.videoRttMaxMs', 'perf.flow.videoRttMaxMsDesc'],
  ['packetQueueP95Ms', 'perf.flow.packetQueueP95Ms', 'perf.flow.packetQueueP95MsDesc'],
  ['ackWaitP95Ms', 'perf.flow.ackWaitP95Ms', 'perf.flow.ackWaitP95MsDesc'],
  ['relayBlockedMs', 'perf.flow.relayBlockedMs', 'perf.flow.relayBlockedMsDesc'],
  ['tcpPeakBufferedBytes', 'perf.flow.tcpPeakBufferedBytes', 'perf.flow.tcpPeakBufferedBytesDesc'],
  ['encodeP95Ms', 'perf.flow.encodeP95Ms', 'perf.flow.encodeP95MsDesc'],
  ['hostLoopLagMaxMs', 'perf.flow.hostLoopLagMaxMs', 'perf.flow.hostLoopLagMaxMsDesc'],
  ['viewerLoopLagMaxMs', 'perf.flow.viewerLoopLagMaxMs', 'perf.flow.viewerLoopLagMaxMsDesc'],
  ['controlRttCount', 'perf.flow.controlRttCount', 'perf.flow.controlRttCountDesc'],
  ['freezeMaxMs', 'perf.flow.freezeMaxMs', 'perf.flow.freezeMaxMsDesc'],
  ['intervalP99Ms', 'perf.flow.intervalP99Ms', 'perf.flow.intervalP99MsDesc'],
  ['hostCpuPct', 'perf.flow.hostCpuPct', 'perf.flow.hostCpuPctDesc'],
  ['viewerCpuPct', 'perf.flow.viewerCpuPct', 'perf.flow.viewerCpuPctDesc'],
  ['audioRcvPps', 'perf.flow.audioRcvPps', 'perf.flow.audioRcvPpsDesc'],
  ['audioBufMs', 'perf.flow.audioBufMs', 'perf.flow.audioBufMsDesc'],
  ['audioUnderruns', 'perf.flow.audioUnderruns', 'perf.flow.audioUnderrunsDesc'],
  ['audioOverruns', 'perf.flow.audioOverruns', 'perf.flow.audioOverrunsDesc'],
];

const LIMITATION_INFO = {
  none: {key: 'perf.limit.none', tone: 'ok'},
  cpu: {key: 'perf.limit.cpu', tone: 'warn'},
  bandwidth: {key: 'perf.limit.bandwidth', tone: 'warn'},
  other: {key: 'perf.limit.other', tone: 'warn'}
};

const NUMERIC_KEYS = [
  'elapsedMs', 'intervalMs', 'ageSamples', 'width', 'height', 'fps', 'captureFps', 'encodeFps', 'sendFps',
  'receiveFps', 'presentFps', 'mbps', 'sendMbps', 'rtt', 'controlRtt', 'loss',
  'dropped', 'freezes', 'jitterMs', 'bufferMs', 'decodeMs', 'encodeMs',
  'processingMs', 'assemblyMs', 'packetQueueMs', 'frameAgeMs', 'frameAgeP95Ms',
  'presentWaitMs', 'lastFrameAgoMs', 'frames', 'jitterTargetMs',
  'captureMs','captureDropped','transitMs','renderMs','clockBoundMs','inputFrameMs','inputFrameP95Ms','inputSamples','captureQueueMs','transitP95Ms',
  'tcpPackets','tcpRetransmits','tcpRetransmitBytes','tcpBufferedBytes',
  'captureCoalesced',
  'presentIntervalMs','presentIntervalP95Ms','presentIntervalMaxMs','presentIntervalSamples',
  'mediaAckMs','mediaAckP95Ms','targetKbps',
  'rttP50Ms','rttP95Ms','rttMaxMs','rttSamples',
  'hostIntervalMs','hostSampleAgeMs','hostSampleId',
  'inputMatched10s','inputSuperseded10s','inputExpired10s','inputPending',
  'drawableWidth','drawableHeight',
  'visibleAgeP50Ms','visibleAgeP95Ms','visibleAgeP99Ms','visibleAgeOver50Pct','visibleAgeOver100Pct','visibleAgeDurationMs',
  'inputFrameP99Ms',
  ...FLOW_FIELDS.map(([key])=>key), 'controlRttAgeMs',
];

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function cleanText(value, maxLen = 24) {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, maxLen);
  return cleaned || null;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function svgEl(tag, attrs) {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const [key, val] of Object.entries(attrs)) {
      node.setAttribute(key, String(val));
    }
  }
  return node;
}

function icon(name) {
  const svg = svgEl('svg', {'class': 'icon', 'aria-hidden': 'true'});
  svg.append(svgEl('use', {href: '#i-' + name}));
  return svg;
}

function fmtFps(v) {
  return v == null ? '—' : v.toFixed(1);
}

function fmtMs(v) {
  if (v == null) return '—';
  return Math.abs(v) >= 100 ? String(Math.round(v)) : v.toFixed(1);
}

function fmtMsUnit(v) {
  return v == null ? '—' : fmtMs(v) + ' ms';
}

function fmtMbps(v) {
  return v == null ? '—' : v.toFixed(1);
}

function fmtLoss(v) {
  if (v == null) return '—';
  const decimals = v > 0 && v < 0.1 ? 2 : 1;
  return v.toFixed(decimals) + '%';
}

function fmtPct(v) {
  return v == null ? '—' : v.toFixed(1) + '%';
}

function visiblePercent(v) {
  if (v > 0 && v < 0.01) return '<0.01%';
  if (v > 99.99 && v < 100) return '>99.99%';
  return v.toFixed(2) + '%';
}

// The percentages and time-weighted percentile share one denominator.
// Do not preserve any of them when a sample is incomplete or stale.
function hasVisibleAge(s) {
  const {visibleAgeP95Ms:p95, visibleAgeOver50Pct:over50,
    visibleAgeOver100Pct:over100, visibleAgeDurationMs:duration} = s;
  return s.native && s.ageSamples >= 1 && s.clockBoundMs != null && s.clockBoundMs >= 0 &&
    s.presentIntervalSamples >= 1 && s.presentFps > 0 && !s._framesUnchanged &&
    (s.lastFrameAgoMs == null || s.lastFrameAgoMs <= 500) &&
    duration > 0 && duration <= 10000 && p95 != null && p95 >= 0 && p95 <= 10500 &&
    over50 != null && over100 != null && over100 >= 0 && over100 <= over50 && over50 <= 100;
}

function fmtAgo(v) {
  if (v == null) return '—';
  return v >= 1000 ? (v / 1000).toFixed(1) + ' s' : Math.round(v) + ' ms';
}

function fmtElapsed(ms) {
  if (ms == null || ms < 0) return '—';
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = n => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function fmtCount(v) {
  return v == null ? '—' : Math.round(v).toLocaleString('en-US');
}

function buildInputTiming(s, label, t) {
  const missed = s.inputSuperseded10s > 0 || s.inputExpired10s > 0;
  const counts = [s.inputMatched10s, s.inputSuperseded10s, s.inputExpired10s, s.inputPending];
  const haveCounts = counts.some(n => n != null);
  const pending = s.inputPending > 0;
  const missing = s.inputFrameMs == null;
  const p95 = 'P95 ' + (missed ? fmtMs(s.inputFrameP95Ms) : fmtMsUnit(s.inputFrameP95Ms));
  // Keep the P95 on partial samples. The label already carries the unit.
  const sub = missed
    ? (missing ? t('perf.kpi.input.missing') : t('perf.kpi.input.partial', {p95}))
    : missing ? (pending ? t('perf.kpi.input.waiting') : t('perf.kpi.input.noRecent')) : p95;
  const title = t('perf.kpi.input.titleBase') +
    (s.inputSamples == null ? '' : t('perf.kpi.input.titleSamples', {count: fmtCount(s.inputSamples)})) +
    (haveCounts ? t('perf.kpi.input.titleCounts', {
      matched: fmtCount(s.inputMatched10s),
      superseded: fmtCount(s.inputSuperseded10s),
      expired: fmtCount(s.inputExpired10s),
      pending: fmtCount(s.inputPending)
    }) : '') +
    t('perf.kpi.input.titleNote');
  return {
    label,
    val: fmtMs(s.inputFrameMs),
    missing,
    unit: '',
    sub,
    subMissing: missing && !missed,
    tone: missed ? 'warn' : '',
    title
  };
}

function fmtRate(perSec) {
  if (perSec == null) return '';
  return (perSec >= 10 ? perSec.toFixed(0) : perSec.toFixed(1)) + '/s';
}

function niceFpsCeiling(maxVal) {
  if (maxVal == null || maxVal <= 30) return 30;
  const presets = [60, 90, 120, 150, 180, 240];
  for (const p of presets) {
    if (maxVal <= p) return p;
  }
  return Math.ceil(maxVal / 30) * 30;
}

function niceMsCeiling(maxVal) {
  if (maxVal == null || maxVal <= 20) return 20;
  const presets = [30, 40, 60, 80, 100, 150, 200, 300, 500, 1000];
  for (const p of presets) {
    if (maxVal <= p) return p;
  }
  const exp = Math.pow(10, Math.floor(Math.log10(maxVal)));
  const scaled = maxVal / exp;
  const step = scaled <= 1.5 ? 1.5 : scaled <= 2 ? 2 : scaled <= 5 ? 5 : 10;
  return Math.ceil(step * exp);
}

function setText(node, text, missing = false) {
  node.textContent = text;
  node.classList.toggle('is-missing', missing);
}

function setTone(node, tone) {
  if (tone) node.dataset.tone = tone;
  else delete node.dataset.tone;
}

function normalizeSample(raw, prev, now=performance.now()) {
  const sample = {};
  for (const key of NUMERIC_KEYS) {
    sample[key] = num(raw[key]);
  }
  sample.transport=isNativeTransport(raw.transport) ? raw.transport : null;
  sample.native=sample.transport!==null;
  const displaySync=sample.native && Object.hasOwn(raw,'displaySync') ? raw.displaySync : null;
  sample.displaySync=typeof displaySync==='boolean' ? displaySync : null;
  sample.codec = cleanText(raw.codec, 24);
  sample.powerEfficientEncoder = typeof raw.powerEfficientEncoder === 'boolean' ? raw.powerEfficientEncoder : null;
  sample.powerEfficientDecoder = typeof raw.powerEfficientDecoder === 'boolean'
    ? raw.powerEfficientDecoder : null;
  sample.limitation = Object.prototype.hasOwnProperty.call(LIMITATION_INFO, raw.limitation)
    ? raw.limitation : null;

  sample._at = now;

  // Deltas are measured at the source. IPC jitter or a late host correction
  // must not change their duration. Fall back for older reports only.
  let dtMs = sample.intervalMs > 0 ? sample.intervalMs : null;
  if (!dtMs && prev) {
    if (sample.elapsedMs != null && prev.elapsedMs != null && sample.elapsedMs > prev.elapsedMs) {
      dtMs = sample.elapsedMs - prev.elapsedMs;
    } else if (prev._at != null && now > prev._at) {
      dtMs = now - prev._at;
    }
  }
  sample._dtMs = dtMs;
  sample._droppedPerSec = sample.dropped != null && dtMs > 0
    ? sample.dropped / (dtMs / 1000) : null;
  sample._freezesPerSec = sample.freezes != null && dtMs > 0
    ? sample.freezes / (dtMs / 1000) : null;
  sample._framesUnchanged = Boolean(prev && sample.frames > 0 && sample.frames === prev.frames && dtMs >= 800);
  return sample;
}

function computeXPositions(history) {
  const len = history.length;
  if (len === 0) return [];
  if (len === 1) return [PLOT_RIGHT];

  let monotonicElapsed = true;
  for (let i = 0; i < len; i++) {
    if (history[i].elapsedMs == null) {
      monotonicElapsed = false;
      break;
    }
    if (i > 0 && history[i].elapsedMs <= history[i - 1].elapsedMs) {
      monotonicElapsed = false;
      break;
    }
  }

  if (monotonicElapsed) {
    const first = history[0].elapsedMs;
    const last = history[len - 1].elapsedMs;
    const span = last - first;
    if (span > 0) {
      const avgStep = span / (len - 1);
      const windowSpan = Math.max(span, avgStep * 4);
      return history.map(s => PLOT_RIGHT - ((last - s.elapsedMs) / windowSpan) * PLOT_WIDTH);
    }
  }

  const denom = MAX_HISTORY - 1;
  return history.map((_, i) => PLOT_RIGHT - ((len - 1 - i) / denom) * PLOT_WIDTH);
}

function buildSeriesGeometry(xs, history, key, yMax) {
  const baseY = PLOT_TOP + PLOT_HEIGHT;
  const yOf = v => {
    const clamped = Math.max(0, Math.min(yMax, v));
    return baseY - (clamped / yMax) * PLOT_HEIGHT;
  };

  let linePath = '';
  let areaPath = '';
  const isolated = [];
  let segment = [];
  let latest = null;

  function flush() {
    if (segment.length === 1) {
      isolated.push(segment[0]);
    } else if (segment.length > 1) {
      linePath += `M${segment[0].x.toFixed(1)},${segment[0].y.toFixed(1)}`;
      for (let i = 1; i < segment.length; i++) {
        linePath += `L${segment[i].x.toFixed(1)},${segment[i].y.toFixed(1)}`;
      }
      areaPath += `M${segment[0].x.toFixed(1)},${baseY.toFixed(1)}`;
      for (let i = 0; i < segment.length; i++) {
        areaPath += `L${segment[i].x.toFixed(1)},${segment[i].y.toFixed(1)}`;
      }
      const tail = segment[segment.length - 1];
      areaPath += `L${tail.x.toFixed(1)},${baseY.toFixed(1)}Z`;
    }
    segment = [];
  }

  for (let i = 0; i < history.length; i++) {
    const v = history[i][key];
    if (v == null) {
      flush();
    } else {
      const pt = {x: xs[i], y: yOf(v)};
      segment.push(pt);
      latest = pt;
    }
  }
  flush();

  return {linePath, areaPath, isolated, latest};
}

function createTrendChart({titleKey, ariaLabelKey, gradId, stopTopClass, stopBotClass, areaClass, series}) {
  const wrap = el('div', 'perf-chart-block');
  const head = el('div', 'perf-chart-head');
  const titleNode = el('span', 'perf-chart-title', translate(titleKey));
  const legend = el('div', 'perf-legend');
  const legendVals = {};
  const legendChips = {};

  for (const item of series) {
    const chip = el('span', 'perf-legend-item');
    if (item.titleKey) chip.title = translate(item.titleKey);
    const sw = el('span', 'perf-swatch ' + item.swatchClass);
    const itemLabel = item.labelKey ? translate(item.labelKey) : item.label;
    const val = el('span', '', itemLabel + ' —');
    chip.append(sw, val);
    legend.append(chip);
    legendVals[item.key] = val;
    legendChips[item.key] = chip;
  }
  head.append(titleNode, legend);

  const svg = svgEl('svg', {
    'class': 'perf-svg',
    viewBox: '0 0 390 42', preserveAspectRatio:'none',
    role: 'img',
    'aria-label': translate(ariaLabelKey)
  });

  const defs = svgEl('defs');
  const grad = svgEl('linearGradient', {id: gradId, x1: '0', y1: '0', x2: '0', y2: '1'});
  grad.append(
    svgEl('stop', {offset: '0%', 'class': stopTopClass}),
    svgEl('stop', {offset: '100%', 'class': stopBotClass})
  );
  defs.append(grad);
  svg.append(defs);

  const yTop = PLOT_TOP;
  const yMid = PLOT_TOP + PLOT_HEIGHT / 2;
  const yBot = PLOT_TOP + PLOT_HEIGHT;
  for (const y of [yTop, yMid, yBot]) {
    svg.append(svgEl('line', {
      'class': 'perf-grid',
      x1: PLOT_LEFT,
      y1: y,
      x2: PLOT_RIGHT,
      y2: y
    }));
  }

  const axisTop = svgEl('text', {'class': 'perf-axis-label', x: 2, y: yTop + 3});
  const axisMid = svgEl('text', {'class': 'perf-axis-label', x: 2, y: yMid + 3});
  const axisBot = svgEl('text', {'class': 'perf-axis-label', x: 2, y: yBot + 3});
  axisBot.textContent = '0';
  svg.append(axisTop, axisMid, axisBot);

  const areaPath = svgEl('path', {'class': areaClass});
  svg.append(areaPath);

  const linePaths = {};
  for (const item of series) {
    const p = svgEl('path', {'class': 'perf-line ' + item.lineClass});
    svg.append(p);
    linePaths[item.key] = p;
  }

  const dotsGroup = svgEl('g');
  svg.append(dotsGroup);

  const emptyText = svgEl('text', {
    'class': 'perf-chart-empty',
    x: PLOT_LEFT + PLOT_WIDTH / 2,
    y: yMid + 4
  });
  svg.append(emptyText);

  wrap.append(head, svg);
  return {
    wrap, svg, titleNode, titleKey, ariaLabelKey, legendChips,
    axisTop, axisMid, axisBot, areaPath, linePaths, dotsGroup, emptyText, legendVals, series
  };
}

function isToggleShortcut(event, windows) {
  return Boolean(
    (windows ? event.ctrlKey && !event.metaKey : event.ctrlKey || event.metaKey) &&
    event.shiftKey &&
    (event.code === 'KeyS' || String(event.key || '').toLowerCase() === 's')
  );
}

export function createPerformancePanel({video, onExport, onResetInput, onSync, onHudDirty, onVisibilityChange} = {}) {
  let viewerTransport = null;
  const t = (key, vars) => perfText(viewerTransport, key, vars);
  const stage = document.getElementById('stage');
  const toggleBtn = document.getElementById('perf-toggle');
  const isWindows = () => platform === 'win32' || viewerTransport === 'd3d11';
  const defaultToggleTitle = () => t(isWindows() ? 'perf.toggleTitleWin' : 'perf.toggleTitle');
  const videoEl = video || document.getElementById('remote-video');
  let hud = document.getElementById('perf-hud');
  if (!hud && stage) {
    hud = el('section', 'perf-hud');
    hud.id = 'perf-hud';
    hud.setAttribute('aria-label', t('perf.hudAriaLabel'));
    hud.hidden = true;
    stage.append(hud);
  }

  const history = [];
  let open = false, exportTimer;
  let nativeTarget = false;
  let syncRequested=false, syncPending=0, syncPaint, appliedSyncPaint;
  let lastActualSync = null;
  let syncVisible = false, syncState = 'unknown', syncValueText = '—', syncTitle = '';
  let exportDisabled = false, exportLabelText = t('perf.exportCsv'), exportFeedbackText = '', rawExportFeedback = '';
  let latestChipState = {visible: false, text: '', title: '', tone: ''};
  let slotsChipState = {visible: false, text: '', title: '', tone: ''};
  let lastLatestReq = false, lastLatestConf = undefined;
  let lastSlotsReq = undefined, lastSlotsConf = undefined;
  let lastTarget = null;
  let targetText = t('perf.pipeline.noData'), targetTitle = '';
  let kpiRttLabel = t('perf.kpi.rtt.label'), kpiLossLabel = t('perf.kpi.loss.label'), healthFreezesLabel = t('perf.health.freezes');
  let hiddenDelayKeys = new Set();
  let flowOpen = false;
  let hoveredControl = null;
  let scrollTop = 0;
  let canvasOverlayMode = false;
  let domStale = false;
  let lastStructuralKey = '';
  let lastSnapshot = null;
  let layoutHints = null;
  let wifiInfo = null;
  let lastWifiDiag = null;
  let platform = null;

  // The local platform gives us the labels while waiting for the first sample.
  // Once it arrives, use the viewer backend even when the host OS differs.
  function updateTransport() {
    const next = history.length ? history.at(-1).transport
      : nativeTarget && platform === 'win32' ? 'd3d11' : null;
    if (viewerTransport === next) return;
    const labelsChanged = viewerTransport === 'd3d11' || next === 'd3d11';
    viewerTransport = next;
    if (labelsChanged) {
      lastWifiDiag = null;
      applyStaticLocale();
    }
  }

  function markHudDirty(meta) {
    if (open && hud && !hud.hidden) onHudDirty?.(meta);
  }

  // Build HUD DOM cleanly via createElement (no innerHTML, CSP-safe)
  const refs = {};

  function buildHud() {
    if (!hud) return;

    // 1. Header
    const head = el('div', 'perf-head');
    const titleGroup = el('div', 'perf-title-group');
    const titleEl = el('span', 'perf-title', t('perf.title'));
    const statusPill = el('span', 'perf-status');
    const statusDot = el('span', 'perf-status-dot');
    const statusText = el('span', '', t('perf.status.waiting'));
    statusPill.append(statusDot, statusText);
    titleGroup.append(titleEl, statusPill);

    const actions = el('div', 'perf-actions');
    const exportBtn = el('button', 'perf-btn');
    exportBtn.type = 'button';
    exportBtn.id = 'perf-export';
    exportBtn.title = t('perf.exportTitle');
    const exportLabel = el('span', '', t('perf.exportCsv'));
    exportBtn.append(icon('download'), exportLabel);

    const closeBtn = el('button', 'perf-close');
    closeBtn.type = 'button';
    closeBtn.id = 'perf-close';
    closeBtn.title = t('perf.closeTitle');
    closeBtn.setAttribute('aria-label', t('perf.closeTitle'));
    closeBtn.append(icon('close'));

    const syncBtn=el('button','perf-btn');
    const syncPrefix=el('span','perf-sync-prefix',t('perf.vsyncPrefix'));
    const syncBase=el('span','',t('perf.vsyncLabel'));
    const syncValue=el('span','perf-sync-value','—');
    syncBtn.append(syncPrefix,syncBase,syncValue);
    syncBtn.type='button';
    syncBtn.id='perf-vsync';
    syncBtn.hidden=true;
    syncBtn.setAttribute('aria-label',t('perf.vsyncAriaLabel'));
    syncBtn.setAttribute('aria-pressed','false');
    actions.append(syncBtn,exportBtn,closeBtn);
    head.append(titleGroup, actions);

    // 2. Meta strip
    const meta = el('div', 'perf-meta');
    // Metal sits above the DOM outside the HUD. Use the existing metadata
    // row so a result remains visible without covering the remote image.
    const feedback = el('span', 'perf-export-feedback');
    feedback.id = 'perf-export-feedback';
    feedback.setAttribute('role','status');
    feedback.setAttribute('aria-atomic','true');
    exportBtn.setAttribute('aria-describedby', feedback.id);
    const resChip = el('span', 'perf-chip perf-chip-strong', '—');
    resChip.title = t('perf.meta.resTitle');
    const codecChip = el('span', 'perf-chip', t('perf.meta.codecPlaceholder'));
    codecChip.title = t('perf.meta.codecTitle');
    const hwChip = el('span', 'perf-chip', t('perf.meta.hwPlaceholder'));
    hwChip.title = t('perf.meta.hwTitle');
    const decEffChip = el('span', 'perf-chip', t('perf.meta.decPlaceholder'));
    decEffChip.title = t('perf.meta.decTitle');
    const limitChip = el('span', 'perf-chip', t('perf.meta.limitPlaceholder'));
    limitChip.title = t('perf.meta.limitTitle');
    const latestChip = el('span', 'perf-chip');
    latestChip.id = 'perf-latest-frame';
    latestChip.hidden = true;
    const slotsChip = el('span', 'perf-chip');
    slotsChip.id = 'perf-encoder-slots';
    slotsChip.hidden = true;
    const wifiChip = el('span', 'perf-chip perf-wifi-chip');
    wifiChip.id = 'perf-wifi-chip';
    wifiChip.hidden = true;
    const sessionMeta = el('span', 'perf-meta-right', t('perf.meta.sessionMetaEmpty'));
    sessionMeta.title = t('perf.meta.sessionTitle');
    meta.append(
      resChip, el('span', 'perf-chip-sep', '·'),
      codecChip, el('span', 'perf-chip-sep', '·'),
      hwChip, el('span', 'perf-chip-sep', '·'),
      decEffChip, el('span', 'perf-chip-sep', '·'),
      limitChip, latestChip, slotsChip, wifiChip,
      sessionMeta, feedback
    );

    const wifiHint = el('div', 'perf-wifi-hint');
    wifiHint.id = 'perf-wifi-hint';
    wifiHint.setAttribute('role', 'status');
    wifiHint.hidden = true;
    const wifiHintTitle = el('strong', 'perf-wifi-hint-title');
    const wifiHintDetail = el('p', 'perf-wifi-hint-detail');
    wifiHint.append(wifiHintTitle, wifiHintDetail);

    // 3. Hero KPIs
    const kpis = el('div', 'perf-kpis');
    function makeKpi(labelText, unitText, titleText) {
      const card = el('div', 'perf-kpi');
      if (titleText) card.title = titleText;
      const lbl = el('span', 'perf-kpi-label', labelText);
      const valWrap = el('div', 'perf-kpi-val');
      const val = el('span', 'is-missing', '—');
      const unit = unitText ? el('span', 'perf-kpi-unit', unitText) : null;
      valWrap.append(val);
      if (unit) valWrap.append(unit);
      const sub = el('span', 'perf-kpi-sub is-missing', '—');
      card.append(lbl, valWrap, sub);
      kpis.append(card);
      return {card, val, sub, lbl};
    }

    const kpiFps = makeKpi(t('perf.kpi.fps.label'), 'FPS', t('perf.kpi.fps.title'));
    const kpiAge = makeKpi(t('perf.kpi.age.label'), 'ms', t('perf.kpi.age.titleDefault'));
    const kpiRtt = makeKpi(t('perf.kpi.rtt.label'), 'ms', t('perf.kpi.rtt.title'));
    const kpiLoss = makeKpi(t('perf.kpi.loss.label'), '', t('perf.kpi.loss.title'));

    // 4. Live Trend Charts
    const chartsWrap = el('div', 'perf-charts');
    const fpsChart = createTrendChart({
      titleKey: 'perf.chart.fps.title',
      ariaLabelKey: 'perf.chart.fps.ariaLabel',
      gradId: 'perf-grad-fps',
      stopTopClass: 'perf-stop-fps-top',
      stopBotClass: 'perf-stop-fps-bot',
      areaClass: 'perf-area-fps',
      series: [
        {key: 'captureFps', labelKey: 'perf.chart.fps.capture', swatchClass: 'perf-swatch-capture', lineClass: 'perf-line-capture', dotClass: 'perf-dot-capture', titleKey: 'perf.chart.fps.captureTitle'},
        {key: 'presentFps', labelKey: 'perf.chart.fps.present', swatchClass: 'perf-swatch-present', lineClass: 'perf-line-present', dotClass: 'perf-dot-present', titleKey: 'perf.chart.fps.presentTitle'},
        {key: 'fps', labelKey: 'perf.chart.fps.decode', swatchClass: 'perf-swatch-fps', lineClass: 'perf-line-fps', dotClass: 'perf-dot-fps', titleKey: 'perf.chart.fps.decodeTitle'}
      ]
    });

    const latencyChart = createTrendChart({
      titleKey: 'perf.chart.latency.title',
      ariaLabelKey: 'perf.chart.latency.ariaLabel',
      gradId: 'perf-grad-age',
      stopTopClass: 'perf-stop-age-top',
      stopBotClass: 'perf-stop-age-bot',
      areaClass: 'perf-area-age',
      series: [
        {key: 'frameAgeP95Ms', label: 'P95', swatchClass: 'perf-swatch-p95', lineClass: 'perf-line-p95', dotClass: 'perf-dot-p95', titleKey: 'perf.chart.latency.p95Title'},
        {key: 'rtt', label: 'RTT', swatchClass: 'perf-swatch-rtt', lineClass: 'perf-line-rtt', dotClass: 'perf-dot-rtt', titleKey: 'perf.chart.latency.rttTitle'},
        {key: 'frameAgeMs', label: 'P50', swatchClass: 'perf-swatch-age', lineClass: 'perf-line-age', dotClass: 'perf-dot-age', titleKey: 'perf.chart.latency.p50Title'}
      ]
    });

    const chartFoot = el('div', 'perf-chart-foot');
    const chartWindow = el('span', '', t('perf.chart.windowEmpty', {max: MAX_HISTORY}));
    const chartNote = el('span', 'perf-chart-foot-note', t('perf.chart.noteInit'));
    chartFoot.append(chartWindow, chartNote);
    chartsWrap.append(fpsChart.wrap, latencyChart.wrap, chartFoot);

    // 5. Distinct Stage FPS Pipeline
    const pipeSection = el('div');
    const pipeHead = el('div', 'perf-section-head');
    const pipeTitle = el('span', 'perf-section-title', t('perf.pipeline.title'));
    const target = el('span', '', t('perf.pipeline.noData'));
    target.title = t('perf.pipeline.targetReqTitle');
    pipeHead.append(pipeTitle, target);
    const pipeGrid = el('div', 'perf-pipeline');
    const stageCells = {};
    const stageDefs = [
      ['captureFps', 'perf.stage.capture', 'perf.stage.captureDesc'],
      ['encodeFps', 'perf.stage.encode', 'perf.stage.encodeDesc'],
      ['sendFps', 'perf.stage.send', 'perf.stage.sendDesc'],
      ['receiveFps', 'perf.stage.receive', 'perf.stage.receiveDesc'],
      ['fps', 'perf.stage.decode', 'perf.stage.decodeDesc'],
      ['presentFps', 'perf.stage.present', 'perf.stage.presentDesc']
    ];
    for (const [key, labelKey, descKey] of stageDefs) {
      const cell = el('div', 'perf-stage-cell');
      cell.title = t(descKey);
      const lbl = el('span', 'perf-cell-label', t(labelKey));
      const val = el('span', 'perf-cell-val is-missing', '—');
      cell.append(lbl, val);
      pipeGrid.append(cell);
      stageCells[key] = {cell, lbl, val, labelKey, descKey};
    }
    pipeSection.append(pipeHead, pipeGrid);

    // 6. Stage Delays Breakdown
    const delaySection = el('div');
    const delayHead = el('div', 'perf-section-head');
    const delayTitle = el('span', 'perf-section-title', t('perf.delays.title'));
    const delaySub = el('span', '', t('perf.delays.subtitle'));
    delayHead.append(delayTitle, delaySub);
    const delayGrid = el('div', 'perf-delays');
    const delayCells = {};
    const delayDefs = [
      ['captureMs', 'perf.delay.captureMs', 'perf.delay.captureMsDesc'],
      ['captureQueueMs', 'perf.delay.captureQueueMs', 'perf.delay.captureQueueMsDesc'],
      ['encodeMs', 'perf.delay.encodeMs', 'perf.delay.encodeMsDesc'],
      ['packetQueueMs', 'perf.delay.packetQueueMs', 'perf.delay.packetQueueMsDesc'],
      ['rttP50Ms', 'perf.delay.rttP50Ms', 'perf.delay.rttP50MsDesc'],
      ['rttP95Ms', 'perf.delay.rttP95Ms', 'perf.delay.rttP95MsDesc'],
      ['rttMaxMs', 'perf.delay.rttMaxMs', 'perf.delay.rttMaxMsDesc'],
      ['rttSamples', 'perf.delay.rttSamples', 'perf.delay.rttSamplesDesc'],
      ['mediaAckMs', 'perf.delay.mediaAckMs', 'perf.delay.mediaAckMsDesc'],
      ['mediaAckP95Ms', 'perf.delay.mediaAckP95Ms', 'perf.delay.mediaAckP95MsDesc'],
      ['targetKbps', 'perf.delay.targetKbps', 'perf.delay.targetKbpsDesc'],
      ['assemblyMs', 'perf.delay.assemblyMs', 'perf.delay.assemblyMsDesc'],
      ['bufferMs', 'perf.delay.bufferMs', 'perf.delay.bufferMsDesc'],
      ['decodeMs', 'perf.delay.decodeMs', 'perf.delay.decodeMsDesc'],
      ['processingMs', 'perf.delay.processingMs', 'perf.delay.processingMsDesc'],
      ['presentWaitMs', 'perf.delay.presentWaitMs', 'perf.delay.presentWaitMsDesc'],
      ['jitterMs', 'perf.delay.jitterMs', 'perf.delay.jitterMsDesc'],
      ['transitP95Ms', 'perf.delay.transitP95Ms', 'perf.delay.transitP95MsDesc'],
      ['transitMs', 'perf.delay.transitMs', 'perf.delay.transitMsDesc'],
      ['renderMs', 'perf.delay.renderMs', 'perf.delay.renderMsDesc'],
      ['presentIntervalMs', 'perf.delay.presentIntervalMs', 'perf.delay.presentIntervalMsDesc'],
      ['presentIntervalP95Ms', 'perf.delay.presentIntervalP95Ms', 'perf.delay.presentIntervalP95MsDesc'],
      ['presentIntervalMaxMs', 'perf.delay.presentIntervalMaxMs', 'perf.delay.presentIntervalMaxMsDesc'],
      ['presentIntervalSamples', 'perf.delay.presentIntervalSamples', 'perf.delay.presentIntervalSamplesDesc'],
      ['clockBoundMs', 'perf.delay.clockBoundMs', 'perf.delay.clockBoundMsDesc']
    ];
    const visibleSection = el('div', 'perf-visible-age');
    visibleSection.hidden = true;
    visibleSection.setAttribute('role', 'group');
    visibleSection.setAttribute('aria-label', t('perf.visible.ariaLabel'));
    const visibleHead = el('div', 'perf-section-head');
    const visibleTitle = el('span', 'perf-section-title', t('perf.visible.title'));
    const visibleSub = el('span', '', t('perf.visible.subtitle'));
    visibleHead.append(visibleTitle, visibleSub);
    const visibleGrid = el('div', 'perf-delays');
    visibleSection.append(visibleHead, visibleGrid);
    const visibleDefs = [
      ['visibleAgeP95Ms', 'perf.visible.p95', 'perf.visible.p95Desc', fmtMsUnit],
      ['visibleAgeOver50Pct', 'perf.visible.over50', 'perf.visible.over50Desc', visiblePercent],
      ['visibleAgeOver100Pct', 'perf.visible.over100', 'perf.visible.over100Desc', visiblePercent],
      ['visibleAgeDurationMs', 'perf.visible.duration', 'perf.visible.durationDesc', v =>
        v >= 1000 ? (v / 1000).toFixed(2) + ' s' : v < 0.1 ? '<0.1 ms' : fmtMsUnit(v)]
    ];
    for (const [key, labelKey, descKey, visibleFormat] of [...delayDefs, ...visibleDefs]) {
      const cell = el('div', 'perf-delay-cell');
      cell.title = t(descKey);
      const lbl = el('span', 'perf-cell-label', t(labelKey));
      const val = el('span', 'perf-cell-val is-missing', '—');
      cell.append(lbl, val);
      let sub = null;
      if (key === 'bufferMs') {
        sub = el('span', 'perf-cell-sub is-missing', t('perf.delay.bufferTarget', {value: '—'}));
        cell.append(sub);
      }
      (visibleFormat ? visibleGrid : delayGrid).append(cell);
      delayCells[key] = {cell, lbl, val, sub, labelKey, descKey, visibleFormat};
    }
    delaySection.append(delayHead, delayGrid);

    // 7. Health, Bitrate & Idle Footer
    const healthGrid = el('div', 'perf-health');
    function makeHealthCell(label, desc) {
      const cell = el('div', 'perf-health-cell');
      cell.title = desc;
      const lbl = el('span', 'perf-cell-label', label);
      const val = el('span', 'perf-cell-val is-missing', '—');
      const sub = el('span', 'perf-cell-sub is-missing', '—');
      cell.append(lbl, val, sub);
      healthGrid.append(cell);
      return {cell, val, sub, lbl};
    }
    const healthDropped = makeHealthCell(t('perf.health.dropped'), t('perf.health.droppedDesc'));
    const healthFreezes = makeHealthCell(t('perf.health.freezes'), t('perf.health.freezesDesc'));
    const healthRate = makeHealthCell(t('perf.health.bitrate'), t('perf.health.bitrateDesc'));
    const healthIdle = makeHealthCell(t('perf.health.idle'), t('perf.health.idleDesc'));

    const flow=el('details','perf-flow');
    flow.id='perf-flow';
    flow.hidden=true;
    const flowSummary=el('summary','',t('perf.flow.summary'));
    const flowGrid=el('div','perf-delays');
    const flowCells=FLOW_FIELDS.map(([key,labelKey,descKey])=>{
      const cell=el('div','perf-delay-cell'), lbl=el('span','perf-cell-label',t(labelKey)), val=el('span','perf-cell-val','—');
      cell.title=t(descKey);
      cell.append(lbl,val);
      flowGrid.append(cell);
      return {key,labelKey,descKey,cell,lbl,val};
    });
    flow.append(flowSummary,flowGrid);
    hud.replaceChildren(head, meta, wifiHint, kpis, chartsWrap, pipeSection, delaySection, visibleSection, healthGrid, flow);

    Object.assign(refs, {
      head, titleEl, meta, kpis, chartsWrap, pipeSection, pipeTitle, delaySection, delayTitle, delaySub,
      visibleTitle, visibleSub, healthGrid,
      target, statusPill, statusText, syncBtn, syncPrefix, syncBase, syncValue,
      exportBtn, exportLabel, closeBtn, feedback,
      resChip, codecChip, hwChip, decEffChip, limitChip, latestChip, slotsChip, wifiChip,
      wifiHint, wifiHintTitle, wifiHintDetail, sessionMeta, flow, flowCells, flowSummary,
      kpiFps, kpiAge, kpiRtt, kpiLoss,
      fpsChart, latencyChart, chartWindow, chartNote,
      stageCells, delayCells, visibleSection,
      healthDropped, healthFreezes, healthRate, healthIdle,
      stageDefs, delayDefs, visibleDefs
    });
  }

  function restoreVideoFocus() {
    if (!videoEl || typeof videoEl.focus !== 'function') return;
    if (videoEl.closest('[hidden]')) return;
    videoEl.focus({preventScroll: true});
  }

  // The button toggles the requested setting. Its suffix reports only a
  // viewer-side readback, never an optimistic acknowledgement of a click.
  function applySyncDom() {
    const {syncBtn, syncValue} = refs;
    if (!syncBtn) return;
    if (syncBtn.hidden !== !syncVisible) syncBtn.hidden = !syncVisible;
    if (appliedSyncPaint === syncPaint) return;
    appliedSyncPaint = syncPaint;
    syncBtn.dataset.displaySync = syncState;
    syncBtn.setAttribute('aria-pressed', String(syncRequested));
    syncBtn.setAttribute('aria-busy', String(!!syncPending));
    syncValue.textContent = syncValueText;
    syncBtn.title = syncTitle;
    syncBtn.setAttribute('aria-description', syncTitle);
  }

  function renderSync(actual=null) {
    lastActualSync = actual;
    const state=syncPending ? 'pending' : actual==null ? 'unknown' : actual ? 'on' : 'off';
    const paint=state+syncRequested;
    if (syncPaint===paint) return;
    syncPaint=paint;
    const status=syncPending ? (syncRequested?t('perf.vsyncPendingOn'):t('perf.vsyncPendingOff'))
      : actual==null ? t('perf.vsyncUnknown')
      : actual ? t('perf.vsyncActualOn') : t('perf.vsyncActualOff');
    syncState = state;
    syncValueText = syncPending ? '…' : actual==null ? '—' : actual ? t('perf.vsyncOn') : t('perf.vsyncOff');
    syncTitle = t('perf.vsyncTitle', {status});
    if (canvasOverlayMode) {
      domStale = true;
    } else {
      applySyncDom();
    }
  }

  function resetSync(visible) {
    syncRequested=false;
    syncPending=0;
    lastActualSync=null;
    syncVisible=Boolean(visible);
    if (!canvasOverlayMode && refs.syncBtn) refs.syncBtn.hidden=!syncVisible;
    renderSync();
  }

  function readSync(sample) {
    if (!nativeTarget || !sample.native) {
      if (syncVisible) resetSync(false);
      return;
    }
    if (!syncVisible) {
      syncVisible = true;
      if (!canvasOverlayMode && refs.syncBtn) refs.syncBtn.hidden = false;
    }
    // One native reading can already be in the 80 ms host-report grace
    // period. Skip it even if it happens to match after rapid toggles.
    if (syncPending>0) {
      syncPending--;
      if (syncPending) return;
    }
    if (sample.displaySync!=null) syncRequested=sample.displaySync;
    renderSync(sample.displaySync);
  }

  function applyExportDom() {
    if (!refs.exportBtn) return;
    refs.feedback.textContent = exportFeedbackText;
    refs.exportBtn.disabled = exportDisabled;
    refs.exportLabel.textContent = exportLabelText;
  }

  function setExporting(pending, notify = true) {
    clearTimeout(exportTimer);
    rawExportFeedback = '';
    exportFeedbackText = '';
    exportDisabled = Boolean(pending);
    exportLabelText = exportDisabled ? t('perf.exporting') : t('perf.exportCsv');
    if (canvasOverlayMode) {
      domStale = true;
      if (open) lastSnapshot = computeModel().snapshot;
    } else {
      applyExportDom();
    }
    if (notify) markHudDirty({structural: false});
  }
  function exportResult(message) {
    if (!exportDisabled) return;
    setExporting(false, false);
    const text=cleanText(message,100);
    if (!text || hud.inert) {
      if (open && canvasOverlayMode) lastSnapshot = computeModel().snapshot;
      markHudDirty({structural: false});
      return;
    }
    rawExportFeedback = text;
    exportFeedbackText = translateKnownMessage(text);
    if (canvasOverlayMode) {
      domStale = true;
      if (open) lastSnapshot = computeModel().snapshot;
    } else if (refs.feedback) {
      refs.feedback.textContent = exportFeedbackText;
    }
    markHudDirty({structural: false});
    exportTimer=setTimeout(()=>{
      rawExportFeedback = '';
      exportFeedbackText = '';
      if (canvasOverlayMode) {
        domStale = true;
        if (open) lastSnapshot = computeModel().snapshot;
      } else if (refs.feedback) {
        refs.feedback.textContent = '';
      }
      markHudDirty({structural: false});
    },6500);
  }
  function handleExport() {
    if (!open || hud.inert || exportDisabled) return;
    onResetInput?.();
    setExporting(true);
    if (!history.length) exportResult(t('perf.exportWaitFirstBatch'));
    else if (onExport?.()!==true) exportResult('');
    restoreVideoFocus();
  }

  function renderChart(chart, xs, yMax, emptyLabel, formatLegend, areaKey) {
    let hasAny = false;
    const latestSample = history.length ? history[history.length - 1] : null;
    chart.dotsGroup.replaceChildren();

    for (const item of chart.series) {
      const latestVal = latestSample ? latestSample[item.key] : null;
      const label = item.labelKey ? t(item.labelKey) : item.label;
      chart.legendVals[item.key].textContent = label + ' ' + formatLegend(latestVal);
      chart.legendVals[item.key].classList.toggle('is-missing', latestVal == null);

      const geom = buildSeriesGeometry(xs, history, item.key, yMax);
      chart.linePaths[item.key].setAttribute('d', geom.linePath);
      if (item.key === areaKey) {
        chart.areaPath.setAttribute('d', geom.areaPath);
      }
      if (geom.linePath || geom.isolated.length > 0) hasAny = true;

      for (const pt of geom.isolated) {
        chart.dotsGroup.append(svgEl('circle', {
          'class': item.dotClass,
          cx: pt.x.toFixed(1),
          cy: pt.y.toFixed(1),
          r: '2.1'
        }));
      }
      if (geom.latest) {
        chart.dotsGroup.append(svgEl('circle', {
          'class': item.dotClass,
          cx: geom.latest.x.toFixed(1),
          cy: geom.latest.y.toFixed(1),
          r: '2.2'
        }));
      }
    }

    if (hasAny) {
      chart.axisTop.textContent = String(yMax);
      chart.axisMid.textContent = String(Math.round(yMax / 2));
      chart.emptyText.textContent = '';
    } else {
      chart.axisTop.textContent = '—';
      chart.axisMid.textContent = '';
      chart.emptyText.textContent = emptyLabel;
    }
  }

  function computeWindowDeltas(key) {
    let total = 0;
    let totalDtMs = 0;
    for (const s of history) {
      // Include measured zeroes but not a counter lacking a time interval,
      // nor a duration with no matching counter.
      if (s[key]==null || !(s._dtMs>0)) continue;
      total += s[key];
      totalDtMs += s._dtMs;
    }
    if (!totalDtMs) return {total: null, perSec: null};
    return {total,perSec:total/(totalDtMs/1000)};
  }

  function computeWifiDiag() {
    const result = !hud || hud.inert
      ? {kind: 'none', severity: 'none', warnBadge: false, chipText: '', chipState: '', title: '', detail: ''}
      : evaluateWifiDiagnostics(history, wifiInfo, {platform: isWindows() ? 'win32' : platform});
    const changed = !lastWifiDiag ||
      lastWifiDiag.kind !== result.kind ||
      lastWifiDiag.severity !== result.severity ||
      lastWifiDiag.warnBadge !== result.warnBadge ||
      lastWifiDiag.chipText !== result.chipText ||
      lastWifiDiag.chipState !== result.chipState ||
      lastWifiDiag.title !== result.title ||
      lastWifiDiag.detail !== result.detail;
    lastWifiDiag = result;
    return {result, changed};
  }

  function applyWifiDiagDom(result) {
    if (!hud || !refs.wifiChip || !refs.wifiHint) return;
    const chipVisible = Boolean(result.chipText);
    refs.wifiChip.hidden = !chipVisible;
    refs.wifiChip.textContent = result.chipText || '';
    refs.wifiChip.title = result.detail || (chipVisible ? t('perf.meta.wifiChipTitle') : '');
    setTone(refs.wifiChip, chipVisible ? result.chipState : '');

    const bannerVisible = result.kind !== 'none' && result.kind !== 'optimal' && Boolean(result.title || result.detail);
    refs.wifiHint.hidden = !bannerVisible;
    if (bannerVisible) {
      refs.wifiHint.dataset.severity = result.severity;
      refs.wifiHint.dataset.kind = result.kind;
      refs.wifiHintTitle.textContent = result.title;
      refs.wifiHintDetail.textContent = result.detail;
    } else {
      delete refs.wifiHint.dataset.severity;
      delete refs.wifiHint.dataset.kind;
      refs.wifiHintTitle.textContent = '';
      refs.wifiHintDetail.textContent = '';
    }

    if (toggleBtn) {
      toggleBtn.dataset.wifiWarn = result.warnBadge ? 'true' : '';
      const baseTitle = defaultToggleTitle();
      toggleBtn.title = result.warnBadge && result.title
        ? `${baseTitle} · ${result.title}`
        : baseTitle;
    }
  }

  function renderWifiDiagnostics() {
    if (!hud || !refs.wifiChip || !refs.wifiHint) return false;
    const {result, changed} = computeWifiDiag();
    if (canvasOverlayMode && open) {
      if (changed) domStale = true;
    } else if (changed) {
      applyWifiDiagDom(result);
    }
    return changed;
  }

  function computeTargetState(sample) {
    if (!negotiated && !sample?.native) {
      if (lastTarget) {
        targetText = t('perf.pipeline.targetReq', lastTarget);
        targetTitle = t('perf.pipeline.targetReqTitle');
      } else {
        targetText = t('perf.pipeline.noData');
        targetTitle = '';
      }
      return;
    }
    const limit = requestedFps > streamFps ? t('perf.pipeline.limitNote', {fps: requestedFps}) : '';
    const format = negotiated ? t('perf.pipeline.format', {width: negotiated.width, height: negotiated.height, fps: streamFps, limit}) : '';
    const note = limit ? t('perf.pipeline.refreshCapNote') : '';
    if (sample?.native) {
      const pixels = (w, h) => w > 0 && h > 0 && Number.isInteger(w) && Number.isInteger(h) ? w + '×' + h : '—';
      const receive = pixels(sample.width, sample.height);
      const shown = pixels(sample.drawableWidth, sample.drawableHeight);
      const backend = transportLabel(sample.transport);
      const neg = negotiated ? t('perf.pipeline.targetNativeNegPrefix', {fps: streamFps}) : '';
      targetText = t('perf.pipeline.targetNative', {neg, receive, shown});
      targetTitle = t('perf.pipeline.targetNativeTitle', {
        format: format ? t('perf.pipeline.formatSentence', {format}) : '',
        note,
        backend
      });
    } else {
      targetText = format;
      targetTitle = t('perf.pipeline.targetCompatTitle', {note});
    }
  }

  function buildChartSnapshot({title, yMax, emptyLabel, areaKey, xs, formatLegend, seriesDefs}) {
    const latestSample = history.length ? history[history.length - 1] : null;
    const normXs = xs.map(x => (x - PLOT_LEFT) / PLOT_WIDTH);
    return {
      title,
      yMax,
      emptyLabel,
      areaKey,
      xs: normXs,
      series: seriesDefs.map(def => {
        const latestVal = latestSample ? latestSample[def.key] : null;
        const label = def.labelKey ? t(def.labelKey) : def.label;
        return {
          key: def.key,
          label,
          legendText: label + ' ' + formatLegend(latestVal),
          missing: latestVal == null,
          color: def.color,
          width: def.width,
          dash: def.dash,
          areaTop: def.areaTop,
          areaBot: def.areaBot,
          values: history.map(item => item[def.key])
        };
      })
    };
  }

  const FPS_SERIES_STYLE = [
    {key: 'captureFps', labelKey: 'perf.chart.fps.capture', color: '#fbbf24', width: 1.25, dash: [3.2, 2.4]},
    {key: 'presentFps', labelKey: 'perf.chart.fps.present', color: '#34d399', width: 1.45, dash: []},
    {key: 'fps', labelKey: 'perf.chart.fps.decode', color: '#4ea8ff', width: 1.8, dash: [], areaTop: 'rgba(78, 168, 255, 0.24)', areaBot: 'rgba(78, 168, 255, 0.01)'}
  ];
  const LATENCY_SERIES_STYLE = [
    {key: 'frameAgeP95Ms', label: 'P95', color: '#fb923c', width: 1.3, dash: [3.2, 2.4]},
    {key: 'rtt', label: 'RTT', color: '#2dd4bf', width: 1.35, dash: [1.6, 2.1]},
    {key: 'frameAgeMs', label: 'P50', color: '#a78bfa', width: 1.8, dash: [], areaTop: 'rgba(167, 139, 250, 0.24)', areaBot: 'rgba(167, 139, 250, 0.01)'}
  ];

  function computeModel() {
    const {result: wifiResult} = computeWifiDiag();
    const wifiChipVisible = Boolean(wifiResult.chipText);
    const wifiBannerVisible = wifiResult.kind !== 'none' && wifiResult.kind !== 'optimal' && Boolean(wifiResult.title || wifiResult.detail);
    const inert = Boolean(hud?.inert);

    if (history.length === 0) {
      const delayCellsAll = refs.delayDefs.map(([key, labelKey]) => ({
        key,
        label: t(labelKey),
        val: '—',
        missing: true,
        sub: key === 'bufferMs' ? t('perf.delay.bufferTarget', {value: '—'}) : null,
        subMissing: true,
        tone: '',
        hidden: hiddenDelayKeys.has(key)
      }));
      const visibleAgeVisible = Boolean(nativeTarget && !inert && refs.visibleSection && !refs.visibleSection.hidden);
      const visibleCells = refs.visibleDefs.map(([key, labelKey]) => ({
        key,
        label: t(labelKey),
        val: '—',
        missing: true
      }));
      const flowCells = FLOW_FIELDS.map(([key, labelKey]) => ({
        key,
        label: t(labelKey),
        val: '—',
        missing: true,
        tone: ''
      }));
      const snapshot = {
        empty: true,
        title: t('perf.title'),
        status: {text: t('perf.status.waiting'), tone: ''},
        controls: {
          sync: {visible: syncVisible, state: syncState, valueText: syncValueText},
          export: {disabled: exportDisabled, label: exportLabelText}
        },
        meta: {
          feedback: exportFeedbackText,
          res: {text: '—', missing: true},
          codec: {text: t('perf.meta.codecPlaceholder'), missing: true},
          hw: {text: t('perf.meta.hwPlaceholder'), missing: true},
          decEff: {text: t('perf.meta.decPlaceholder'), missing: true},
          limit: {text: t('perf.meta.limitPlaceholder'), missing: true, tone: ''},
          latest: {visible: latestChipState.visible, text: latestChipState.text, tone: latestChipState.tone},
          slots: {visible: slotsChipState.visible, text: slotsChipState.text, tone: slotsChipState.tone},
          wifi: {visible: wifiChipVisible, text: wifiResult.chipText || '', tone: wifiChipVisible ? wifiResult.chipState : ''},
          sessionMeta: {text: t('perf.meta.sessionMetaEmpty'), missing: true}
        },
        wifiHint: {
          visible: wifiBannerVisible,
          severity: wifiResult.severity,
          title: wifiResult.title,
          detail: wifiResult.detail
        },
        kpis: [
          {label: t('perf.kpi.fps.label'), val: '—', missing: true, unit: 'FPS', sub: '—', subMissing: true, tone: ''},
          {label: t('perf.kpi.age.label'), val: '—', missing: true, unit: 'ms', sub: '—', subMissing: true, tone: ''},
          {label: kpiRttLabel, val: '—', missing: true, unit: 'ms', sub: '—', subMissing: true, tone: ''},
          {label: kpiLossLabel, val: '—', missing: true, unit: '', sub: '—', subMissing: true, tone: ''}
        ],
        charts: {
          fps: buildChartSnapshot({
            title: t('perf.chart.fps.title'), yMax: 60, emptyLabel: t('perf.chart.fps.emptyWaiting'), areaKey: 'fps',
            xs: [], formatLegend: fmtFps, seriesDefs: FPS_SERIES_STYLE
          }),
          latency: buildChartSnapshot({
            title: t('perf.chart.latency.title'), yMax: 40, emptyLabel: t('perf.chart.latency.emptyWaiting'), areaKey: 'frameAgeMs',
            xs: [], formatLegend: fmtMsUnit, seriesDefs: LATENCY_SERIES_STYLE
          }),
          windowText: t('perf.chart.windowEmpty', {max: MAX_HISTORY}),
          noteText: viewerTransport === 'd3d11' ? t('perf.chart.noteWaiting') : t('perf.chart.noteCompat'),
          noteTone: ''
        },
        pipeline: {
          title: t('perf.pipeline.title'),
          targetText,
          stages: refs.stageDefs.map(([key, labelKey]) => ({key, label: t(labelKey), val: '—', missing: true, tone: ''}))
        },
        delays: {
          title: t('perf.delays.title'),
          subtitle: t('perf.delays.subtitle'),
          cells: delayCellsAll.filter(c => !c.hidden)
        },
        visibleAge: {
          title: t('perf.visible.title'),
          subtitle: t('perf.visible.subtitle'),
          visible: visibleAgeVisible,
          cells: visibleCells
        },
        health: [
          {label: t('perf.health.dropped'), val: '—', missing: true, sub: '—', subMissing: true, tone: ''},
          {label: healthFreezesLabel, val: '—', missing: true, sub: '—', subMissing: true, tone: ''},
          {label: t('perf.health.bitrate'), val: '—', missing: true, sub: '—', subMissing: true, tone: ''},
          {label: t('perf.health.idle'), val: '—', missing: true, sub: '—', subMissing: true, tone: ''}
        ],
        flow: {
          visible: false,
          open: flowOpen,
          summaryText: t('perf.flow.summary'),
          cells: flowCells
        }
      };
      return {snapshot, dom: {empty: true, wifiResult, xs: [], delayCellsAll, visibleCells, flowCells}};
    }

    const s = history[history.length - 1];
    const hasResolution = s.width != null && s.width > 0 && s.height != null && s.height > 0;
    const waitingFirstFrame = (
      (s.frames === 0 || (s.frames == null && !hasResolution)) &&
      (s.fps == null || s.fps === 0) &&
      (s.presentFps == null || s.presentFps === 0)
    );
    const isIdle = !waitingFirstFrame && (
      (s.lastFrameAgoMs != null && s.lastFrameAgoMs >= IDLE_MS_THRESHOLD) ||
      s._framesUnchanged ||
      (s.fps === 0 && (s.presentFps == null || s.presentFps === 0))
    );

    const hint = s.native ? pressureHint(history) : '';
    let statusText = t('perf.status.live'), statusTone = 'ok';
    if (waitingFirstFrame) {
      statusText = t('perf.status.waiting'); statusTone = 'idle';
    } else if (s.loss >= 2) {
      statusText = t('perf.status.highLoss'); statusTone = s.loss >= 5 ? 'bad' : 'warn';
    } else if (hint) {
      statusText = t('perf.status.fluctuating'); statusTone = 'warn';
    } else if (isIdle && (s.sendFps >= 5 || s.receiveFps >= 5)) {
      statusText = t('perf.status.stale'); statusTone = 'warn';
    } else if (isIdle) {
      statusText = t('perf.status.noNewFrames'); statusTone = 'idle';
    } else if (s.fps != null && s.fps > 0 && s.fps < 5) {
      statusText = t('perf.status.lowFps'); statusTone = 'idle';
    } else if (s.freezes > 0) {
      statusText = t('perf.status.freezes', {count: Math.round(s.freezes)}); statusTone = 'warn';
    } else if (s.limitation && s.limitation !== 'none') {
      statusText = t(LIMITATION_INFO[s.limitation].key); statusTone = 'warn';
    }

    computeTargetState(s);

    const resText = hasResolution ? `${Math.round(s.width)} × ${Math.round(s.height)}` : '—';
    const codecText = s.codec ? s.codec : t('perf.meta.codecPlaceholder');
    const hwText = s.native && s.powerEfficientEncoder ? t('perf.meta.hwNative')
      : s.powerEfficientEncoder === true ? t('perf.meta.hwEfficient')
      : s.powerEfficientEncoder === false ? t('perf.meta.hwStandard') : t('perf.meta.hwPlaceholder');
    const decEffText = s.native && s.powerEfficientDecoder ? t('perf.meta.decNative')
      : s.powerEfficientDecoder === true ? t('perf.meta.decEfficient')
      : s.powerEfficientDecoder === false ? t('perf.meta.decStandard') : t('perf.meta.decPlaceholder');

    let limitText = t('perf.meta.limitPlaceholder'), limitMissing = true, limitTone = '', limitTitle = null;
    if (s.native) {
      const backend = transportLabel(s.transport);
      limitText = backend;
      limitMissing = false;
      limitTone = 'ok';
      limitTitle = t('perf.meta.limitTitleNative', {backend});
    } else if (s.limitation) {
      const info = LIMITATION_INFO[s.limitation];
      limitText = t(info.key);
      limitMissing = false;
      limitTone = info.tone;
    }

    const elapsedText = fmtElapsed(s.elapsedMs);
    const framesText = s.frames != null
      ? t('perf.meta.framesCount', {count: fmtCount(s.frames)})
      : t('perf.meta.framesMissing');
    const sessionMetaText = `${elapsedText} · ${framesText}`;
    const sessionMetaMissing = s.elapsedMs == null && s.frames == null;

    // KPIs
    const kpiFps = {
      label: t('perf.kpi.fps.label'),
      val: fmtFps(s.fps),
      missing: s.fps == null,
      unit: 'FPS',
      sub: t('perf.kpi.fps.sub', {value: s.presentFps == null ? '—' : fmtFps(s.presentFps) + ' FPS'}),
      subMissing: s.presentFps == null,
      tone: ''
    };
    const ageSamplesLabel = s.ageSamples == null
      ? t('perf.kpi.age.samplesMissing')
      : t('perf.kpi.age.samplesCount', {count: s.ageSamples});
    const kpiAgeTitle = t(s.native ? 'perf.kpi.age.titleNative' : 'perf.kpi.age.titleCompat', {samples: ageSamplesLabel});
    const kpiAge = {
      label: t('perf.kpi.age.label'),
      val: fmtMs(s.frameAgeMs),
      missing: s.frameAgeMs == null,
      unit: 'ms',
      sub: 'P95 ' + fmtMsUnit(s.frameAgeP95Ms),
      subMissing: s.frameAgeP95Ms == null,
      tone: s.frameAgeP95Ms != null && s.frameAgeP95Ms >= 100 ? 'bad'
        : s.frameAgeMs != null && s.frameAgeMs >= 50 ? 'warn' : ''
    };
    const kpiRttSubTitle = s.controlRttAgeMs == null ? '' :
      t('perf.kpi.rtt.subTitle', {age: fmtMsUnit(s.controlRttAgeMs), max: fmtMsUnit(s.controlRttMaxMs)});
    const kpiRtt = {
      label: kpiRttLabel,
      val: fmtMs(s.rtt),
      missing: s.rtt == null,
      unit: 'ms',
      sub: t('perf.kpi.rtt.sub', {value: fmtMsUnit(s.controlRtt)}),
      subMissing: s.controlRtt == null,
      tone: s.rtt != null && s.rtt >= 80 ? 'bad' : s.rtt != null && s.rtt >= 30 ? 'warn' : ''
    };

    const kpiLoss = s.native
      ? buildInputTiming(s, kpiLossLabel, t)
      : {
        label: kpiLossLabel,
        val: fmtLoss(s.loss),
        missing: s.loss == null,
        unit: '',
        sub: t('perf.kpi.loss.sub', {value: fmtMsUnit(s.jitterMs)}),
        subMissing: s.jitterMs == null,
        tone: s.loss >= 3 ? 'bad' : s.loss >= 1 ? 'warn' : ''
      };

    // Trend Charts
    const xs = computeXPositions(history);
    let maxFps = null;
    let maxMs = null;
    for (const item of history) {
      for (const k of ['captureFps', 'presentFps', 'fps']) {
        if (item[k] != null && (maxFps == null || item[k] > maxFps)) maxFps = item[k];
      }
      for (const k of ['frameAgeMs', 'frameAgeP95Ms', 'rtt']) {
        if (item[k] != null && (maxMs == null || item[k] > maxMs)) maxMs = item[k];
      }
    }
    const fpsYMax = niceFpsCeiling(maxFps);
    const msYMax = niceMsCeiling(maxMs);

    let spanLabel = '';
    if (history.length >= 2) {
      const firstElapsed = history[0].elapsedMs;
      const lastElapsed = s.elapsedMs;
      if (firstElapsed != null && lastElapsed != null && lastElapsed > firstElapsed) {
        spanLabel = ' · ' + ((lastElapsed - firstElapsed) / 1000).toFixed(1) + ' s';
      }
    }
    const chartWindowText = t('perf.chart.windowCount', {count: history.length, span: spanLabel});
    let chartNoteText, chartNoteTone;
    if (hint && !waitingFirstFrame) {
      chartNoteText = hint; chartNoteTone = 'warn';
    } else if (isIdle) {
      chartNoteText = t('perf.chart.noteIdle'); chartNoteTone = 'idle';
    } else if (waitingFirstFrame) {
      chartNoteText = t('perf.chart.noteWaiting'); chartNoteTone = 'idle';
    } else {
      chartNoteText = s.native ? t('perf.chart.noteNative') : t('perf.chart.noteCompat'); chartNoteTone = '';
    }

    // Distinct Stage FPS Pipeline
    let prevStageVal = null;
    const stages = refs.stageDefs.map(([key, labelKey, descKey]) => {
      const val = s[key];
      const desc = t(descKey);
      let title = null;
      if (key === 'captureFps' || key === 'encodeFps' || key === 'sendFps') {
        title = s.hostSampleAgeMs == null
          ? t('perf.stage.hostNoSample', {desc})
          : t('perf.stage.hostSample', {desc, interval: fmtMsUnit(s.hostIntervalMs), age: fmtMsUnit(s.hostSampleAgeMs)});
      }
      const baseline = key === 'encodeFps' && prevStageVal != null && streamFps > 0
        ? Math.min(streamFps, prevStageVal) : prevStageVal;
      const dropWarn = !isIdle && val != null && baseline != null && baseline >= 15 && val < baseline * 0.82;
      if (val != null) prevStageVal = val;
      return {key, label: t(labelKey), val: fmtFps(val), missing: val == null, tone: dropWarn ? 'warn' : '', title};
    });

    // Stage Delays + Visible Age
    const visibleAgeVisible = Boolean(nativeTarget && s.native && !inert);
    const measured = visibleAgeVisible && hasVisibleAge(s);
    const delayCellsAll = refs.delayDefs.map(([key, labelKey]) => {
      const v = s[key];
      const hidden = hiddenDelayKeys.has(key);
      const label = t(labelKey);
      if (key === 'presentIntervalSamples' || key === 'rttSamples' || key === 'targetKbps') {
        const value = key === 'targetKbps' && v != null ? fmtMbps(v / 1000) + ' Mbps' : fmtCount(v);
        return {key, label, val: value, missing: v == null, sub: null, subMissing: false, tone: '', hidden};
      }
      return {
        key,
        label,
        val: fmtMsUnit(v),
        missing: v == null,
        sub: key === 'bufferMs' ? t('perf.delay.bufferTarget', {value: fmtMsUnit(s.jitterTargetMs)}) : null,
        subMissing: s.jitterTargetMs == null,
        tone: v != null && v >= 40 ? 'warn' : '',
        hidden
      };
    });
    const visibleCells = refs.visibleDefs.map(([key, labelKey, , visibleFormat]) => {
      const v = s[key];
      return {
        key,
        label: t(labelKey),
        val: measured ? visibleFormat(v) : '—',
        missing: !measured
      };
    });

    // Flow Details
    const flowVisible = Boolean(nativeTarget && s.native && !inert);
    const flowCause = [];
    const flowCells = FLOW_FIELDS.map(([key, labelKey]) => {
      const value = s[key];
      const label = t(labelKey);
      const skip = key.startsWith('skip');
      if (flowVisible && skip && value > 0) flowCause.push([label, value]);
      const text = value == null ? '—' : key === 'tcpPeakBufferedBytes' ? fmtMs(value / 1024) + ' KiB' :
        key.endsWith('Pct') ? fmtPct(value) :
        key.endsWith('Ms') ? fmtMsUnit(value) :
        key.endsWith('Pps') ? fmtFps(value) + ' pps' : fmtCount(value);
      return {
        key,
        label,
        val: text,
        missing: value == null,
        tone: (skip && value > 0) ||
          ((key === 'audioUnderruns' || key === 'audioOverruns') && value > 0) ||
          (key.endsWith('Ms') && value >= 40) ? 'warn' : ''
      };
    });
    flowCause.sort((a, b) => b[1] - a[1]);
    const flowBaseSummary = t('perf.flow.summary');
    const flowSummaryText = flowVisible
      ? flowBaseSummary + flowCause.slice(0, 2).map(([label, count]) => ' · ' + label + ' ' + fmtCount(count)).join('')
      : flowBaseSummary;

    // Health, Bitrate & Idle
    const dropWin = computeWindowDeltas('dropped');
    let dropSub = '—', dropSubMissing = true;
    if (s.dropped != null && s.dropped > 0 && s._droppedPerSec != null) {
      dropSub = fmtRate(s._droppedPerSec); dropSubMissing = false;
    } else if (dropWin.total != null) {
      const winRate = dropWin.perSec != null && dropWin.total > 0 ? ' · ' + fmtRate(dropWin.perSec) : '';
      dropSub = t('perf.health.window', {total: Math.round(dropWin.total), rate: winRate}); dropSubMissing = false;
    }
    const healthDropped = {
      label: t('perf.health.dropped'),
      val: fmtCount(s.dropped),
      missing: s.dropped == null,
      sub: dropSub,
      subMissing: dropSubMissing,
      tone: s.dropped != null && s.dropped > 0 ? 'warn' : ''
    };

    let healthFreezes;
    let healthFreezesTitle = null;
    if (s.native) {
      const paced = s.captureCoalesced > 0 ? t('perf.health.coalesced', {count: fmtCount(s.captureCoalesced)}) : '';
      const prev = history.at(-2);
      const delta = s.hostSampleId > 0 && s.hostSampleId === prev?.hostSampleId + 1 &&
        prev.tcpRetransmits != null && s.tcpRetransmits != null && s.tcpRetransmits >= prev.tcpRetransmits
        ? s.tcpRetransmits - prev.tcpRetransmits : null;
      healthFreezes = {
        label: healthFreezesLabel,
        val: fmtCount(s.captureDropped),
        missing: s.captureDropped == null,
        sub: paced + (delta == null
          ? t('perf.health.retransTotal', {count: fmtCount(s.tcpRetransmits)})
          : t('perf.health.retransPeriod', {count: fmtCount(delta)})),
        subMissing: !paced && s.tcpRetransmits == null,
        tone: s.captureDropped > 0 ? 'warn' : ''
      };
      healthFreezesTitle = t('perf.health.freezesNativeDetail', {
        coalesced: fmtCount(s.captureCoalesced),
        packets: fmtCount(s.tcpPackets),
        retrans: fmtCount(s.tcpRetransmits),
        retransBytes: fmtCount(s.tcpRetransmitBytes),
        bufferedBytes: fmtCount(s.tcpBufferedBytes)
      });
    } else {
      const freezeWin = computeWindowDeltas('freezes');
      let freezeSub = '—', freezeSubMissing = true;
      if (s.freezes != null && s.freezes > 0 && s._freezesPerSec != null) {
        freezeSub = fmtRate(s._freezesPerSec); freezeSubMissing = false;
      } else if (freezeWin.total != null) {
        const winRate = freezeWin.perSec != null && freezeWin.total > 0 ? ' · ' + fmtRate(freezeWin.perSec) : '';
        freezeSub = t('perf.health.window', {total: Math.round(freezeWin.total), rate: winRate}); freezeSubMissing = false;
      }
      healthFreezes = {
        label: healthFreezesLabel,
        val: fmtCount(s.freezes),
        missing: s.freezes == null,
        sub: freezeSub,
        subMissing: freezeSubMissing,
        tone: s.freezes > 0 && s.fps >= 5 ? 'warn' : ''
      };
    }

    const recvText = s.mbps == null ? '—' : fmtMbps(s.mbps) + ' Mbps';
    const sendText = s.sendMbps == null ? '—' : fmtMbps(s.sendMbps) + ' Mbps';
    const healthRate = {
      label: t('perf.health.bitrate'),
      val: recvText,
      missing: s.mbps == null,
      sub: t('perf.health.sendPrefix', {value: sendText}),
      subMissing: s.sendMbps == null,
      tone: ''
    };

    let idleSub = '—', idleSubMissing = true, idleTone = '';
    if (waitingFirstFrame) {
      idleSub = t('perf.status.waiting'); idleSubMissing = false; idleTone = 'idle';
    } else if (isIdle) {
      idleSub = t('perf.status.noNewFrames'); idleSubMissing = false; idleTone = 'idle';
    } else if (s.lastFrameAgoMs != null) {
      idleSub = t('perf.health.idleActive'); idleSubMissing = false; idleTone = '';
    }
    const healthIdle = {
      label: t('perf.health.idle'),
      val: fmtAgo(s.lastFrameAgoMs),
      missing: s.lastFrameAgoMs == null,
      sub: idleSub,
      subMissing: idleSubMissing,
      tone: idleTone
    };

    const snapshot = {
      empty: false,
      title: t('perf.title'),
      status: {text: statusText, tone: statusTone},
      controls: {
        sync: {visible: syncVisible, state: syncState, valueText: syncValueText},
        export: {disabled: exportDisabled, label: exportLabelText}
      },
      meta: {
        feedback: exportFeedbackText,
        res: {text: resText, missing: !hasResolution},
        codec: {text: codecText, missing: !s.codec},
        hw: {text: hwText, missing: s.powerEfficientEncoder == null},
        decEff: {text: decEffText, missing: s.powerEfficientDecoder == null},
        limit: {text: limitText, missing: limitMissing, tone: limitTone},
        latest: {visible: latestChipState.visible, text: latestChipState.text, tone: latestChipState.tone},
        slots: {visible: slotsChipState.visible, text: slotsChipState.text, tone: slotsChipState.tone},
        wifi: {visible: wifiChipVisible, text: wifiResult.chipText || '', tone: wifiChipVisible ? wifiResult.chipState : ''},
        sessionMeta: {text: sessionMetaText, missing: sessionMetaMissing}
      },
      wifiHint: {
        visible: wifiBannerVisible,
        severity: wifiResult.severity,
        title: wifiResult.title,
        detail: wifiResult.detail
      },
      kpis: [kpiFps, kpiAge, kpiRtt, kpiLoss],
      charts: {
        fps: buildChartSnapshot({
          title: t('perf.chart.fps.title'), yMax: fpsYMax, emptyLabel: t('perf.chart.fps.emptyNone'), areaKey: 'fps',
          xs, formatLegend: fmtFps, seriesDefs: FPS_SERIES_STYLE
        }),
        latency: buildChartSnapshot({
          title: t('perf.chart.latency.title'), yMax: msYMax, emptyLabel: t('perf.chart.latency.emptyNone'), areaKey: 'frameAgeMs',
          xs, formatLegend: fmtMsUnit, seriesDefs: LATENCY_SERIES_STYLE
        }),
        windowText: chartWindowText,
        noteText: chartNoteText,
        noteTone: chartNoteTone
      },
      pipeline: {
        title: t('perf.pipeline.title'),
        targetText,
        stages
      },
      delays: {
        title: t('perf.delays.title'),
        subtitle: t('perf.delays.subtitle'),
        cells: delayCellsAll.filter(c => !c.hidden)
      },
      visibleAge: {
        title: t('perf.visible.title'),
        subtitle: t('perf.visible.subtitle'),
        visible: visibleAgeVisible,
        cells: visibleCells
      },
      health: [healthDropped, healthFreezes, healthRate, healthIdle],
      flow: {
        visible: flowVisible,
        open: flowOpen,
        summaryText: flowSummaryText,
        cells: flowCells
      }
    };

    return {
      snapshot,
      dom: {
        empty: false,
        sample: s,
        wifiResult,
        xs,
        fpsYMax,
        msYMax,
        limitTitle,
        kpiAgeTitle,
        kpiRttSubTitle,
        healthFreezesTitle,
        delayCellsAll,
        visibleCells,
        flowCells
      }
    };
  }

  function structuralKeyOf(snap) {
    return [
      viewerTransport === 'd3d11' ? 1 : 0,
      snap.controls.sync.visible ? 1 : 0,
      snap.meta.feedback ? 'fb' : 'chips',
      snap.meta.res.missing ? 0 : 1,
      snap.meta.latest.visible ? snap.meta.latest.text : '',
      snap.meta.slots.visible ? snap.meta.slots.text : '',
      snap.delays.cells.length,
      snap.visibleAge.visible ? 1 : 0,
      snap.flow.visible ? (snap.flow.open ? 'open' : 'closed') : 'hidden'
    ].join('|');
  }

  function applyModelToDom(model) {
    if (!hud || !refs.statusText) return;
    const {snapshot: snap, dom} = model;

    applySyncDom();
    applyExportDom();
    applyWifiDiagDom(dom.wifiResult);

    refs.statusText.textContent = snap.status.text;
    setTone(refs.statusPill, snap.status.tone);

    setText(refs.resChip, snap.meta.res.text, snap.meta.res.missing);
    setText(refs.codecChip, snap.meta.codec.text, snap.meta.codec.missing);
    setText(refs.hwChip, snap.meta.hw.text, snap.meta.hw.missing);
    setText(refs.decEffChip, snap.meta.decEff.text, snap.meta.decEff.missing);
    setText(refs.limitChip, snap.meta.limit.text, snap.meta.limit.missing);
    setTone(refs.limitChip, snap.meta.limit.tone);
    if (dom.limitTitle != null) refs.limitChip.title = dom.limitTitle;
    setText(refs.sessionMeta, snap.meta.sessionMeta.text, snap.meta.sessionMeta.missing);

    refs.target.textContent = targetText;
    if (targetTitle !== undefined) refs.target.title = targetTitle;

    const kpiRefs = [refs.kpiFps, refs.kpiAge, refs.kpiRtt, refs.kpiLoss];
    for (let i = 0; i < 4; i++) {
      const k = snap.kpis[i];
      const r = kpiRefs[i];
      setText(r.val, k.val, k.missing);
      setText(r.sub, k.sub, k.subMissing);
      setTone(r.card, k.tone);
      if (k.title != null) r.card.title = k.title;
    }
    if (!dom.empty) {
      refs.kpiAge.card.title = dom.kpiAgeTitle;
      refs.kpiRtt.sub.title = dom.kpiRttSubTitle;
    }

    renderChart(
      refs.fpsChart,
      dom.xs,
      snap.charts.fps.yMax,
      snap.charts.fps.emptyLabel,
      fmtFps,
      'fps'
    );
    renderChart(
      refs.latencyChart,
      dom.xs,
      snap.charts.latency.yMax,
      snap.charts.latency.emptyLabel,
      fmtMsUnit,
      'frameAgeMs'
    );
    refs.chartWindow.textContent = snap.charts.windowText;
    refs.chartNote.textContent = snap.charts.noteText;
    setTone(refs.chartNote, snap.charts.noteTone);

    for (const st of snap.pipeline.stages) {
      const {cell, val} = refs.stageCells[st.key];
      if (st.title != null) cell.title = st.title;
      setText(val, st.val, st.missing);
      setTone(cell, st.tone);
    }

    if (!dom.empty) {
      refs.visibleSection.hidden = !snap.visibleAge.visible;
    }
    for (const d of dom.delayCellsAll) {
      const {cell, val, sub} = refs.delayCells[d.key];
      setText(val, d.val, d.missing);
      setTone(cell, d.tone);
      if (sub && d.sub != null) setText(sub, d.sub, d.subMissing);
    }
    for (const v of dom.visibleCells) {
      const {val} = refs.delayCells[v.key];
      setText(val, v.val, v.missing);
    }

    refs.flow.hidden = !snap.flow.visible;
    if (dom.empty || !refs.flow.hidden) {
      refs.flowSummary.textContent = snap.flow.summaryText;
      for (const f of dom.flowCells) {
        const entry = refs.flowCells.find(c => c.key === f.key);
        if (entry) {
          setText(entry.val, f.val, f.missing);
          setTone(entry.cell, f.tone);
        }
      }
    }

    const healthRefs = [refs.healthDropped, refs.healthFreezes, refs.healthRate, refs.healthIdle];
    for (let i = 0; i < 4; i++) {
      const h = snap.health[i];
      const r = healthRefs[i];
      setText(r.val, h.val, h.missing);
      setText(r.sub, h.sub, h.subMissing);
      setTone(r.cell, h.tone);
    }
    if (dom.healthFreezesTitle != null) refs.healthFreezes.cell.title = dom.healthFreezesTitle;
  }

  function renderEmpty() {
    if (!hud || !refs.statusText) return;
    const model = computeModel();
    lastSnapshot = model.snapshot;
    applyModelToDom(model);
    domStale = false;
    lastStructuralKey = structuralKeyOf(model.snapshot);
  }

  function render() {
    if (!hud || !open) return;
    const model = computeModel();
    lastSnapshot = model.snapshot;
    const sKey = structuralKeyOf(model.snapshot);
    if (canvasOverlayMode && sKey === lastStructuralKey) {
      // Zero DOM mutations on steady-state 1 Hz telemetry ticks during fullscreen
      // Direct-to-Display so Chromium never triggers BeginMainFrame / SwapBuffers.
      domStale = true;
      markHudDirty({structural: false});
      return;
    }
    applyModelToDom(model);
    domStale = false;
    lastStructuralKey = sKey;
    markHudDirty({structural: canvasOverlayMode});
  }

  function refreshLayoutHints(hudRect) {
    if (!hud || hud.hidden) {
      layoutHints = null;
      return null;
    }
    const hr = hudRect || hud.getBoundingClientRect?.();
    if (!hr || !(hr.width > 0) || !(hr.height > 0)) {
      layoutHints = null;
      return null;
    }
    const originX = Math.max(0, Math.floor(hr.x ?? hr.left ?? 0));
    const originY = Math.max(0, Math.floor(hr.y ?? hr.top ?? 0));
    scrollTop = Number.isFinite(hud.scrollTop) ? hud.scrollTop : 0;
    const boxOf = node => {
      if (!node || node.hidden) return null;
      const r = node.getBoundingClientRect?.();
      if (!r || !(r.height > 0)) return null;
      return {
        y: (r.top ?? r.y ?? 0) - originY + scrollTop,
        h: r.height
      };
    };
    const ctrlOf = node => {
      if (!node || node.hidden) return null;
      const r = node.getBoundingClientRect?.();
      if (!r || !(r.width > 0) || !(r.height > 0)) return null;
      return {
        x: (r.left ?? r.x ?? 0) - originX,
        y: (r.top ?? r.y ?? 0) - originY + scrollTop,
        w: r.width,
        h: r.height
      };
    };
    const headBox = boxOf(refs.head);
    const headRect = refs.head?.getBoundingClientRect?.();
    const padX = headBox && headRect && Number.isFinite(headRect.left ?? headRect.x)
      ? Math.max(6, Math.round((headRect.left ?? headRect.x) - originX))
      : undefined;
    layoutHints = {
      padX,
      scrollHeight: Number.isFinite(hud.scrollHeight) && hud.scrollHeight > 0 ? hud.scrollHeight : 0,
      clientHeight: Number.isFinite(hud.clientHeight) && hud.clientHeight > 0 ? hud.clientHeight : hr.height,
      sections: {
        head: headBox,
        meta: boxOf(refs.meta),
        wifiHint: boxOf(refs.wifiHint),
        kpis: boxOf(refs.kpis),
        charts: boxOf(refs.chartsWrap),
        pipeline: boxOf(refs.pipeSection),
        delays: boxOf(refs.delaySection),
        visibleAge: boxOf(refs.visibleSection),
        health: boxOf(refs.healthGrid),
        flow: boxOf(refs.flow)
      },
      controls: {
        vsync: ctrlOf(refs.syncBtn),
        export: ctrlOf(refs.exportBtn),
        close: ctrlOf(refs.closeBtn),
        flowSummary: ctrlOf(refs.flowSummary)
      }
    };
    return layoutHints;
  }

  function setCanvasOverlayMode(enabled) {
    const next = Boolean(enabled);
    if (canvasOverlayMode === next) return;
    canvasOverlayMode = next;
    if (next) {
      if (open) {
        const model = computeModel();
        lastSnapshot = model.snapshot;
        if (domStale) {
          applyModelToDom(model);
          domStale = false;
        }
        lastStructuralKey = structuralKeyOf(model.snapshot);
      }
    } else {
      hoveredControl = null;
      if (domStale) {
        const model = computeModel();
        lastSnapshot = model.snapshot;
        applyModelToDom(model);
        domStale = false;
        lastStructuralKey = structuralKeyOf(model.snapshot);
      }
    }
  }

  function syncVisibility() {
    if (hud) hud.hidden = !open;
    if (toggleBtn) {
      toggleBtn.setAttribute('aria-pressed', String(open));
      toggleBtn.classList.toggle('active', open);
    }
  }

  function toggle(force) {
    const next = typeof force === 'boolean' ? force : !open;
    open = next;
    if (!open) hoveredControl = null;
    onResetInput?.();
    syncVisibility();
    if (open) {
      render();
      onVisibilityChange?.(true);
    } else {
      onVisibilityChange?.(false);
    }
    restoreVideoFocus();
    return open;
  }

  function hide() {
    const focusInside = Boolean(
      document.activeElement &&
      (document.activeElement === toggleBtn || hud?.contains(document.activeElement))
    );
    const wasOpen = open;
    open = false;
    hoveredControl = null;
    syncVisibility();
    if (wasOpen) onVisibilityChange?.(false);
    if (focusInside) restoreVideoFocus();
  }

  function reset(keepOpen=false) {
    if (!keepOpen) hide();
    refs.flow.open=false;
    flowOpen = false;
    scrollTop = 0;
    hoveredControl = null;
    history.length = 0;
    nativeTarget = false;
    lastTarget = null;
    updateTransport();
    setLatestFrame(false, undefined, false);
    setEncoderSlots(undefined, undefined, false);
    resetSync(false);
    refs.visibleSection.hidden = true;
    refs.kpiLoss.card.title='';
    requestedFps=streamFps=negotiated=undefined;
    targetText=t('perf.pipeline.noData');
    targetTitle='';
    refs.target.textContent=targetText;
    refs.target.title='';
    setExporting(false, false);
    renderEmpty();
    if (keepOpen) markHudDirty({structural: true});
  }

  function push(sample,previousCorrection) {
    if (!hud || !sample || typeof sample !== 'object') return;
    if (hud?.inert || sample.authentication) {
      resetSync(false);
      renderWifiDiagnostics();
      return;
    }
    let prev = history.at(-1);
    if (prev?.native && prev.transport===sample.transport && previousCorrection?.transport===sample.transport &&
        prev.elapsedMs!=null && prev.elapsedMs===previousCorrection.elapsedMs && prev.hostSampleId==null &&
        Number.isSafeInteger(previousCorrection.hostSampleId) && previousCorrection.hostSampleId>0) {
      // A late host report fills a gap in the previous point. Preserve the
      // original local clock and deltas instead of treating it as a new tick.
      prev=normalizeSample({...previousCorrection,intervalMs:prev.intervalMs}, history.at(-2), prev._at);
      history[history.length-1]=prev;
    }
    const next=normalizeSample(sample, prev);
    readSync(next);
    history.push(next);
    updateTransport();
    if (history.length > MAX_HISTORY) history.shift();
    if (open) render();
    else renderWifiDiagnostics();
  }

  function bindEvents() {
    if (toggleBtn) {
      toggleBtn.addEventListener('mousedown', event => {
        event.preventDefault();
        event.stopPropagation();
      });
      toggleBtn.addEventListener('pointerdown', event => {
        event.stopPropagation();
      });
      toggleBtn.addEventListener('click', event => {
        event.stopPropagation();
        toggle();
      });
    }

    if (!hud) return;

    const blockEvents = [
      'pointermove', 'pointerup', 'mouseup', 'mousemove',
      'click', 'dblclick', 'wheel', 'touchstart', 'touchmove', 'touchend'
    ];
    for (const type of blockEvents) {
      hud.addEventListener(type, event => {
        event.stopPropagation();
        if (type === 'click') markHudDirty({structural: false});
      });
    }

    hud.addEventListener('scroll', () => {
      scrollTop = Number.isFinite(hud.scrollTop) ? hud.scrollTop : 0;
      markHudDirty({structural: false, scroll: true});
    }, {passive: true});

    refs.flow.addEventListener('toggle', () => {
      flowOpen = Boolean(refs.flow.open);
      if (canvasOverlayMode && open) {
        const model = computeModel();
        lastSnapshot = model.snapshot;
        lastStructuralKey = structuralKeyOf(model.snapshot);
      }
      markHudDirty({structural: true});
    });

    const hoverTargets = [
      ['vsync', refs.syncBtn],
      ['export', refs.exportBtn],
      ['close', refs.closeBtn],
      ['flow', refs.flowSummary]
    ];
    for (const [key, node] of hoverTargets) {
      if (!node || typeof node.addEventListener !== 'function') continue;
      node.addEventListener('pointerenter', () => {
        if (hoveredControl === key) return;
        hoveredControl = key;
        if (canvasOverlayMode) markHudDirty({structural: false});
      });
      node.addEventListener('pointerleave', () => {
        if (hoveredControl !== key) return;
        hoveredControl = null;
        if (canvasOverlayMode) markHudDirty({structural: false});
      });
    }
    hud.addEventListener('pointerleave', () => {
      if (!hoveredControl) return;
      hoveredControl = null;
      if (canvasOverlayMode) markHudDirty({structural: false});
    });

    hud.addEventListener('pointerdown', event => {
      event.stopPropagation();
      onResetInput?.();
    });

    hud.addEventListener('mousedown', event => {
      if (event.target.closest('button, summary')) event.preventDefault();
      event.stopPropagation();
    });

    hud.addEventListener('contextmenu', event => {
      event.preventDefault();
      event.stopPropagation();
    });

    for (const type of ['keydown', 'keyup', 'keypress']) {
      hud.addEventListener(type, event => {
        if (isToggleShortcut(event, isWindows())) return;
        if (type === 'keydown' && event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          onResetInput?.();
          hide();
          restoreVideoFocus();
          return;
        }
        event.stopPropagation();
      });
    }

    refs.syncBtn.addEventListener('click',event=>{
      event.stopPropagation();
      if (!open || !nativeTarget || hud.inert || !syncVisible) return;
      syncRequested=!syncRequested;
      syncPending=2;
      renderSync();
      if (canvasOverlayMode) lastSnapshot = computeModel().snapshot;
      markHudDirty({structural: false});
      onResetInput?.();
      onSync?.(syncRequested);
      restoreVideoFocus();
    });
    refs.exportBtn.addEventListener('click', event => {
      event.stopPropagation();
      handleExport();
    });

    refs.closeBtn.addEventListener('click', event => {
      event.stopPropagation();
      onResetInput?.();
      hide();
      restoreVideoFocus();
    });
  }

  buildHud();
  bindEvents();
  syncVisibility();
  renderEmpty();

  let requestedFps,streamFps,negotiated;
  function renderTarget(sample) {
    computeTargetState(sample);
    if (!canvasOverlayMode || !open) {
      refs.target.textContent = targetText;
      refs.target.title = targetTitle;
    } else {
      domStale = true;
    }
  }
  function applyTargetLabels() {
    const native = nativeTarget;
    kpiRttLabel = native ? t('perf.kpi.rtt.labelNative') : t('perf.kpi.rtt.label');
    kpiLossLabel = native ? t('perf.kpi.loss.labelNative') : t('perf.kpi.loss.label');
    healthFreezesLabel = native ? t('perf.health.freezesNative') : t('perf.health.freezes');
    if (!refs.kpiRtt) return;
    refs.kpiRtt.lbl.textContent = kpiRttLabel;
    refs.kpiRtt.card.title = native ? t('perf.kpi.rtt.titleNative') : t('perf.kpi.rtt.title');
    refs.kpiLoss.lbl.textContent = kpiLossLabel;
    refs.kpiLoss.card.title = native ? t('perf.kpi.loss.titleNative') : t('perf.kpi.loss.title');
    refs.hwChip.title = native ? t('perf.meta.hwTitleNative') : t('perf.meta.hwTitle');
    refs.decEffChip.title = native ? t('perf.meta.decTitleNative') : t('perf.meta.decTitle');
    refs.limitChip.title = t('perf.meta.limitTitle');
    refs.sessionMeta.title = native ? t('perf.meta.sessionTitleNative') : t('perf.meta.sessionTitle');
    refs.healthFreezes.lbl.textContent = healthFreezesLabel;
    refs.healthFreezes.cell.title = native ? t('perf.health.freezesDescNative') : t('perf.health.freezesDescCompat');
    refs.kpiFps.card.title = native ? t('perf.kpi.fps.titleNative') : t('perf.kpi.fps.titleCompat');
  }

  function applyStaticLocale() {
    if (!hud || !refs.titleEl) return;
    hud.setAttribute('aria-label', t('perf.hudAriaLabel'));
    refs.titleEl.textContent = t('perf.title');
    refs.exportBtn.title = t('perf.exportTitle');
    refs.closeBtn.title = t('perf.closeTitle');
    refs.closeBtn.setAttribute('aria-label', t('perf.closeTitle'));
    refs.syncPrefix.textContent = t('perf.vsyncPrefix');
    refs.syncBase.textContent = t('perf.vsyncLabel');
    refs.syncBtn.setAttribute('aria-label', t('perf.vsyncAriaLabel'));
    refs.resChip.title = t('perf.meta.resTitle');
    refs.codecChip.title = t('perf.meta.codecTitle');
    refs.kpiFps.lbl.textContent = t('perf.kpi.fps.label');
    refs.kpiAge.lbl.textContent = t('perf.kpi.age.label');
    if (!history.length) refs.kpiAge.card.title = t('perf.kpi.age.titleDefault');
    for (const chart of [refs.fpsChart, refs.latencyChart]) {
      chart.titleNode.textContent = t(chart.titleKey);
      chart.svg.setAttribute('aria-label', t(chart.ariaLabelKey));
      for (const item of chart.series) {
        if (item.titleKey && chart.legendChips[item.key]) {
          chart.legendChips[item.key].title = t(item.titleKey);
        }
      }
    }
    refs.pipeTitle.textContent = t('perf.pipeline.title');
    for (const entry of Object.values(refs.stageCells)) {
      entry.lbl.textContent = t(entry.labelKey);
      entry.cell.title = t(entry.descKey);
    }
    refs.delayTitle.textContent = t('perf.delays.title');
    refs.delaySub.textContent = t('perf.delays.subtitle');
    refs.visibleSection.setAttribute('aria-label', t('perf.visible.ariaLabel'));
    refs.visibleTitle.textContent = t('perf.visible.title');
    refs.visibleSub.textContent = t('perf.visible.subtitle');
    for (const entry of Object.values(refs.delayCells)) {
      entry.lbl.textContent = t(entry.labelKey);
      entry.cell.title = t(entry.descKey);
    }
    refs.healthDropped.lbl.textContent = t('perf.health.dropped');
    refs.healthDropped.cell.title = t('perf.health.droppedDesc');
    refs.healthRate.lbl.textContent = t('perf.health.bitrate');
    refs.healthRate.cell.title = t('perf.health.bitrateDesc');
    refs.healthIdle.lbl.textContent = t('perf.health.idle');
    refs.healthIdle.cell.title = t('perf.health.idleDesc');
    for (const entry of refs.flowCells) {
      entry.lbl.textContent = t(entry.labelKey);
      entry.cell.title = t(entry.descKey);
    }
    if (lastTarget) {
      applyTargetLabels();
    } else {
      kpiRttLabel = t('perf.kpi.rtt.label');
      kpiLossLabel = t('perf.kpi.loss.label');
      healthFreezesLabel = t('perf.health.freezes');
      refs.kpiFps.card.title = t('perf.kpi.fps.title');
      refs.kpiRtt.lbl.textContent = kpiRttLabel;
      refs.kpiRtt.card.title = t('perf.kpi.rtt.title');
      refs.kpiLoss.lbl.textContent = kpiLossLabel;
      refs.kpiLoss.card.title = t('perf.kpi.loss.title');
      refs.hwChip.title = t('perf.meta.hwTitle');
      refs.decEffChip.title = t('perf.meta.decTitle');
      refs.limitChip.title = t('perf.meta.limitTitle');
      refs.sessionMeta.title = t('perf.meta.sessionTitle');
      refs.healthFreezes.lbl.textContent = healthFreezesLabel;
      refs.healthFreezes.cell.title = t('perf.health.freezesDesc');
    }
  }

  function setTarget({width,height,fps},native=false) {
    nativeTarget = native === true;
    lastTarget = {width, height, fps};
    refs.flow.hidden=true;
    refs.visibleSection.hidden = !nativeTarget || !!hud.inert;
    negotiated=undefined;
    requestedFps=streamFps=fps;
    updateTransport();
    applyTargetLabels();
    resetSync(nativeTarget && !hud.inert);
    for (const key of ['captureMs','transitMs','renderMs','clockBoundMs','captureQueueMs','transitP95Ms',
      'mediaAckMs','mediaAckP95Ms','targetKbps',
      'rttP50Ms','rttP95Ms','rttMaxMs','rttSamples',
      'presentIntervalMs','presentIntervalP95Ms','presentIntervalMaxMs','presentIntervalSamples']) {
      refs.delayCells[key].cell.hidden=!native;
      if (!native) hiddenDelayKeys.add(key);
      else hiddenDelayKeys.delete(key);
    }
    for (const key of ['bufferMs','jitterMs']) {
      refs.delayCells[key].cell.hidden=native;
      if (native) hiddenDelayKeys.add(key);
      else hiddenDelayKeys.delete(key);
    }
    targetText = t('perf.pipeline.targetReq', {width, height, fps});
    targetTitle = t('perf.pipeline.targetReqTitle');
    refs.target.textContent = targetText;
    refs.target.title = targetTitle;
    if (open) lastSnapshot = computeModel().snapshot;
    markHudDirty({structural: true});
  }
  function setFormat({width,height,fps}) {
    streamFps=fps;
    negotiated={width,height};
    renderTarget(history.at(-1));
    if (open) lastSnapshot = computeModel().snapshot;
    markHudDirty({structural: false});
  }
  function setLatestFrame(requested, confirmed, notify = true) {
    lastLatestReq = requested;
    lastLatestConf = confirmed;
    const chip=refs.latestChip;
    const hidden = requested !== true;
    const active = confirmed === true && nativeTarget;
    const text = hidden ? '' : active ? t('perf.meta.latestEnabled') : t('perf.meta.latestDisabled');
    const title = hidden ? '' : active ? t('perf.meta.latestEnabledTitle') : t('perf.meta.latestDisabledTitle');
    const tone = hidden ? '' : active ? 'ok' : 'warn';
    latestChipState = {visible: !hidden, text, title, tone};
    chip.hidden = hidden;
    chip.textContent = text;
    chip.title = title;
    setTone(chip, tone);
    if (notify) {
      if (open) lastSnapshot = computeModel().snapshot;
      markHudDirty({structural: true});
    }
  }
  function setEncoderSlots(requested, active, notify = true) {
    lastSlotsReq = requested;
    lastSlotsConf = active;
    const chip=refs.slotsChip;
    const wantedSingle=requested===1;
    if (hud?.inert || (!nativeTarget && !wantedSingle)) {
      slotsChipState = {visible: false, text: '', title: '', tone: ''};
      chip.hidden=true;
      chip.textContent='';
      chip.title='';
      setTone(chip,'');
      if (notify) {
        if (open) lastSnapshot = computeModel().snapshot;
        markHudDirty({structural: true});
      }
      return;
    }
    chip.hidden=false;
    if (wantedSingle) {
      const enabled=active===1 && nativeTarget;
      const text = enabled ? t('perf.meta.slots1Active') : t('perf.meta.slots1Fallback');
      const title = enabled ? t('perf.meta.slots1ActiveTitle') : t('perf.meta.slots1FallbackTitle');
      const tone = enabled ? 'ok' : 'warn';
      slotsChipState = {visible: true, text, title, tone};
      chip.textContent = text;
      chip.title = title;
      setTone(chip, tone);
    } else {
      const text = t('perf.meta.slots2');
      const title = t('perf.meta.slots2Title');
      slotsChipState = {visible: true, text, title, tone: ''};
      chip.textContent = text;
      chip.title = title;
      setTone(chip,'');
    }
    if (notify) {
      if (open) lastSnapshot = computeModel().snapshot;
      markHudDirty({structural: true});
    }
  }
  function setWifiInfo(info) {
    wifiInfo = info && typeof info === 'object' ? info : null;
    const changed = renderWifiDiagnostics();
    if (changed) {
      if (open) lastSnapshot = computeModel().snapshot;
      markHudDirty({structural: false});
    }
  }
  function setPlatform(next) {
    const value = typeof next === 'string' && next ? next : null;
    if (platform === value) return;
    platform = value;
    lastWifiDiag = null;
    updateTransport();
    const changed = renderWifiDiagnostics();
    if (changed) {
      if (open) lastSnapshot = computeModel().snapshot;
      markHudDirty({structural: false});
    }
  }
  function refreshLocale() {
    if (!hud) return;
    applyStaticLocale();
    exportLabelText = exportDisabled ? t('perf.exporting') : t('perf.exportCsv');
    if (rawExportFeedback) {
      exportFeedbackText = translateKnownMessage(rawExportFeedback);
    }
    syncPaint = undefined;
    appliedSyncPaint = undefined;
    renderSync(lastActualSync);
    setLatestFrame(lastLatestReq, lastLatestConf, false);
    setEncoderSlots(lastSlotsReq, lastSlotsConf, false);
    computeTargetState(history.at(-1));
    lastWifiDiag = null;
    const model = computeModel();
    lastSnapshot = model.snapshot;
    applyModelToDom(model);
    domStale = false;
    lastStructuralKey = structuralKeyOf(model.snapshot);
    if (open) markHudDirty({structural: true});
  }
  return {
    push, reset, toggle, hide, setTarget, setFormat, setLatestFrame, setEncoderSlots,
    setWifiInfo, setPlatform, exportResult, refreshLocale,
    isOpen: () => open,
    setCanvasOverlayMode,
    getCanvasSnapshot: () => lastSnapshot || computeModel().snapshot,
    refreshLayoutHints,
    getLayoutHints: () => layoutHints,
    getScrollTop: () => scrollTop,
    getHoveredControl: () => hoveredControl
  };
}
