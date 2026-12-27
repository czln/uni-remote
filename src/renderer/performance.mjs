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
  ['skipCredit','等待帧确认','已编码、尚未收到整帧确认的帧数达到硬上限。'],
  ['skipLatest','最新帧限流','仍有在途额度，但最新帧策略暂缓提交，新画面已替换旧画面。'],
  ['skipEncoder','编码器忙','等待硬件编码空位时被新画面替换。'],
  ['skipAdmission','延后提交','4K 高刷模式延后提交第二帧时，被新画面替换。'],
  ['skipCodec','硬编丢弃','已提交编码器，最终被丢弃的帧。'],
  ['skipOther','其他跳过','没有记录到明确拦截原因的源帧。'],
  ['controlRttMaxMs','控制峰值','本期收到的控制心跳往返时间最大值。控制与视频使用不同连接，采样时刻可能不同。'],
  ['videoRttMaxMs','视频峰值','本期新收到的视频心跳往返时间最大值，包含视频通道等待。'],
  ['packetQueueP95Ms','本地发包 P95','编码完成至写完本地中继管道，不含后续 TLS 与 TCP 发送。'],
  ['ackWaitP95Ms','确认前 P95','收齐整帧到写完本地确认，含校验与等待解码槽。'],
  ['relayBlockedMs','转发暂停','本期因 TLS 写入背压而暂停读取本地管道的累计时长。'],
  ['tcpPeakBufferedBytes','发送缓冲峰值','每 25 ms 抽样的 TCP 发送缓冲，含已发未确认字节。'],
  ['encodeP95Ms','硬编 P95','本期从提交硬编码到产出压缩帧的第 95 百分位。'],
  ['hostLoopLagMaxMs','被控调度延误','本期被控端主进程 25 ms 定时器最大超时。'],
  ['viewerLoopLagMaxMs','主控调度延误','本期主控端主进程 25 ms 定时器最大超时。'],
  ['controlRttCount','控制样本','本期收到的控制心跳回复数，没有回复时不沿用上一次的峰值。'],
  ['freezeMaxMs','最长冻结','本期最长单次画面停顿（冻结）时长。'],
  ['intervalP99Ms','帧间隔 P99','近 10 秒内相邻两帧实际呈现间隔的第 99 百分位。'],
  ['hostCpuPct','被控 CPU','本期被控端进程 CPU 占用率（多核可超过 100%）。'],
  ['viewerCpuPct','主控 CPU','本期主控端进程 CPU 占用率（多核可超过 100%）。'],
  ['audioRcvPps','音频包率','本期主控端每秒收到的原生 PCM 音频包数（静音门控期间为 0）。'],
  ['audioBufMs','音频缓冲','主控端原生音频抖动缓冲当前深度（毫秒）。'],
  ['audioUnderruns','音频欠载','本期播放回调因音频缓冲耗尽触发的欠载次数。'],
  ['audioOverruns','音频溢出','本期音频缓冲积压过深触发的平滑跳帧次数。'],
];

const LIMITATION_INFO = {
  none: {text: '未受限', tone: 'ok'},
  cpu: {text: 'CPU 受限', tone: 'warn'},
  bandwidth: {text: '带宽受限', tone: 'warn'},
  other: {text: '其他受限', tone: 'warn'}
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
  return s.metal && s.ageSamples >= 1 && s.clockBoundMs != null && s.clockBoundMs >= 0 &&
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

function showInputTiming(kpi,s) {
  const missed=s.inputSuperseded10s>0 || s.inputExpired10s>0;
  const counts=[s.inputMatched10s,s.inputSuperseded10s,s.inputExpired10s,s.inputPending];
  const haveCounts=counts.some(n=>n!=null);
  const pending=s.inputPending>0;
  const missing=s.inputFrameMs==null;
  const p95='P95 '+(missed?fmtMs(s.inputFrameP95Ms):fmtMsUnit(s.inputFrameP95Ms));
  // Keep the P95 on partial samples. The label already carries the unit.
  const sub=missed ? (missing?'计时样本缺失':'缺样 '+p95)
    : missing ? (pending?'等待新帧':'暂无近期样本') : p95;
  setText(kpi.val,fmtMs(s.inputFrameMs),missing);
  setText(kpi.sub,sub,missing && !missed);
  setTone(kpi.card,missed?'warn':'');
  kpi.card.title='从发送输入计时，直到呈现对端投递后收到采集回调的新帧。画面可能已在排队。'+
    (s.inputSamples==null?'':'本次 P50 和 P95 统计有 '+fmtCount(s.inputSamples)+' 个有效样本。')+
    (haveCounts ? '\n每 100 ms 最多记录一个计时标记。按处理结束时刻统计近 10 秒，匹配 '+
      fmtCount(s.inputMatched10s)+' 个，被新标记取代 '+fmtCount(s.inputSuperseded10s)+' 个，'+
      '等待满 2 秒过期 '+fmtCount(s.inputExpired10s)+' 个。当前等待 '+fmtCount(s.inputPending)+' 个。' : '')+
    '\n计时样本无法判断操作是否生效。';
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
  sample.metal=sample.transport!==null;
  const displaySync=sample.metal && Object.hasOwn(raw,'displaySync') ? raw.displaySync : null;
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

function createTrendChart({title, ariaLabel, gradId, stopTopClass, stopBotClass, areaClass, series}) {
  const wrap = el('div', 'perf-chart-block');
  const head = el('div', 'perf-chart-head');
  const titleNode = el('span', 'perf-chart-title', title);
  const legend = el('div', 'perf-legend');
  const legendVals = {};

  for (const item of series) {
    const chip = el('span', 'perf-legend-item');
    if (item.title) chip.title = item.title;
    const sw = el('span', 'perf-swatch ' + item.swatchClass);
    const val = el('span', '', item.label + ' —');
    chip.append(sw, val);
    legend.append(chip);
    legendVals[item.key] = val;
  }
  head.append(titleNode, legend);

  const svg = svgEl('svg', {
    'class': 'perf-svg',
    viewBox: '0 0 390 42', preserveAspectRatio:'none',
    role: 'img',
    'aria-label': ariaLabel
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
  return {wrap, svg, axisTop, axisMid, axisBot, areaPath, linePaths, dotsGroup, emptyText, legendVals, series};
}

function isToggleShortcut(event) {
  return Boolean(
    (event.ctrlKey || event.metaKey) &&
    event.shiftKey &&
    (event.code === 'KeyS' || String(event.key || '').toLowerCase() === 's')
  );
}

export function createPerformancePanel({video, onExport, onResetInput, onSync, onHudDirty, onVisibilityChange} = {}) {
  const stage = document.getElementById('stage');
  const toggleBtn = document.getElementById('perf-toggle');
  const defaultToggleTitle = toggleBtn?.title || '显示或隐藏性能面板 (Ctrl/Cmd+Shift+S)';
  const videoEl = video || document.getElementById('remote-video');
  let hud = document.getElementById('perf-hud');
  if (!hud && stage) {
    hud = el('section', 'perf-hud');
    hud.id = 'perf-hud';
    hud.setAttribute('aria-label', '性能调试面板');
    hud.hidden = true;
    stage.append(hud);
  }

  const history = [];
  let open = false, exportTimer;
  let nativeTarget = false;
  let syncRequested=false, syncPending=0, syncPaint, appliedSyncPaint;
  let syncVisible = false, syncState = 'unknown', syncValueText = '—', syncTitle = '';
  let exportDisabled = false, exportLabelText = '导出 CSV', exportFeedbackText = '';
  let latestChipState = {visible: false, text: '', title: '', tone: ''};
  let slotsChipState = {visible: false, text: '', title: '', tone: ''};
  let targetText = '— 表示未提供数据', targetTitle = '';
  let kpiRttLabel = '视频 RTT', kpiLossLabel = '丢包率', healthFreezesLabel = '长间隔 (增量)';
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
    const title = el('span', 'perf-title', '性能调试');
    const statusPill = el('span', 'perf-status');
    const statusDot = el('span', 'perf-status-dot');
    const statusText = el('span', '', '等待统计');
    statusPill.append(statusDot, statusText);
    titleGroup.append(title, statusPill);

    const actions = el('div', 'perf-actions');
    const exportBtn = el('button', 'perf-btn');
    exportBtn.type = 'button';
    exportBtn.id = 'perf-export';
    exportBtn.title = '导出本次最近 1,800 条采样 (CSV)';
    const exportLabel = el('span', '', '导出 CSV');
    exportBtn.append(icon('download'), exportLabel);

    const closeBtn = el('button', 'perf-close');
    closeBtn.type = 'button';
    closeBtn.id = 'perf-close';
    closeBtn.title = '隐藏性能面板';
    closeBtn.setAttribute('aria-label', '隐藏性能面板');
    closeBtn.append(icon('close'));

    const syncBtn=el('button','perf-btn');
    const syncValue=el('span','perf-sync-value','—');
    syncBtn.append(el('span','perf-sync-prefix','垂直'),el('span','','同步'),syncValue);
    syncBtn.type='button';
    syncBtn.id='perf-vsync';
    syncBtn.hidden=true;
    syncBtn.setAttribute('aria-label','垂直同步');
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
    resChip.title = '接收到的视频画面尺寸，单位为像素。';
    const codecChip = el('span', 'perf-chip', '编码 —');
    codecChip.title = '视频编码格式';
    const hwChip = el('span', 'perf-chip', '编码能效 —');
    hwChip.title = '发送端报告的编码器能效，不保证硬件加速';
    const decEffChip = el('span', 'perf-chip', '解码 —');
    decEffChip.title = '接收端解码器能效状态';
    const limitChip = el('span', 'perf-chip', '限流 —');
    limitChip.title = '质量受限原因';
    const latestChip = el('span', 'perf-chip');
    latestChip.id = 'perf-latest-frame';
    latestChip.hidden = true;
    const slotsChip = el('span', 'perf-chip');
    slotsChip.id = 'perf-encoder-slots';
    slotsChip.hidden = true;
    const wifiChip = el('span', 'perf-chip perf-wifi-chip');
    wifiChip.id = 'perf-wifi-chip';
    wifiChip.hidden = true;
    const sessionMeta = el('span', 'perf-meta-right', '— · — 帧');
    sessionMeta.title = '已运行时长 · 累计解码帧数';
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

    const kpiFps = makeKpi('解码帧率', 'FPS', '解码帧率 (fps) 与提交合成帧率 (presentFps)');
    const kpiAge = makeKpi('延迟估算 P50', 'ms', '近 10 秒从采集到预计显示的有效时间估算，中位数与 P95。未计入输入投递');
    const kpiRtt = makeKpi('视频 RTT', 'ms', '上方为视频通道往返时间，下方为控制通道往返时间');
    const kpiLoss = makeKpi('丢包率', '', '网络丢包率与抖动');

    // 4. Live Trend Charts
    const chartsWrap = el('div', 'perf-charts');
    const fpsChart = createTrendChart({
      title: '帧率 · FPS',
      ariaLabel: '最近 60 样本帧率变化趋势',
      gradId: 'perf-grad-fps',
      stopTopClass: 'perf-stop-fps-top',
      stopBotClass: 'perf-stop-fps-bot',
      areaClass: 'perf-area-fps',
      series: [
        {key: 'captureFps', label: '采集', swatchClass: 'perf-swatch-capture', lineClass: 'perf-line-capture', dotClass: 'perf-dot-capture', title: '采集帧率'},
        {key: 'presentFps', label: '呈现', swatchClass: 'perf-swatch-present', lineClass: 'perf-line-present', dotClass: 'perf-dot-present', title: '呈现帧率'},
        {key: 'fps', label: '解码', swatchClass: 'perf-swatch-fps', lineClass: 'perf-line-fps', dotClass: 'perf-dot-fps', title: '解码帧率'}
      ]
    });

    const latencyChart = createTrendChart({
      title: '延迟 · ms',
      ariaLabel: '最近 60 个采样点的预估画面延迟与 RTT 变化趋势',
      gradId: 'perf-grad-age',
      stopTopClass: 'perf-stop-age-top',
      stopBotClass: 'perf-stop-age-bot',
      areaClass: 'perf-area-age',
      series: [
        {key: 'frameAgeP95Ms', label: 'P95', swatchClass: 'perf-swatch-p95', lineClass: 'perf-line-p95', dotClass: 'perf-dot-p95', title: '估算帧龄 P95'},
        {key: 'rtt', label: 'RTT', swatchClass: 'perf-swatch-rtt', lineClass: 'perf-line-rtt', dotClass: 'perf-dot-rtt', title: '视频通道当前 RTT'},
        {key: 'frameAgeMs', label: 'P50', swatchClass: 'perf-swatch-age', lineClass: 'perf-line-age', dotClass: 'perf-dot-age', title: '估算帧龄中位数 (P50)'}
      ]
    });

    const chartFoot = el('div', 'perf-chart-foot');
    const chartWindow = el('span', '', '近 0/60 样本');
    const chartNote = el('span', 'perf-chart-foot-note', '估算采集到显示 · 近 10 秒');
    chartFoot.append(chartWindow, chartNote);
    chartsWrap.append(fpsChart.wrap, latencyChart.wrap, chartFoot);

    // 5. Distinct Stage FPS Pipeline
    const pipeSection = el('div');
    const pipeHead = el('div', 'perf-section-head');
    const target = el('span', '', '— 表示未提供数据');
    target.title='这是本次请求的上限。各阶段的读数来自实测。';
    pipeHead.append(el('span', 'perf-section-title', '各阶段帧率 · FPS'), target);
    const pipeGrid = el('div', 'perf-pipeline');
    const stageCells = {};
    const stageDefs = [
      ['captureFps', '采集', '屏幕采集帧率'],
      ['encodeFps', '编码', '编码输出帧率'],
      ['sendFps', '发送', '网络发送帧率'],
      ['receiveFps', '接收', '网络接收帧率'],
      ['fps', '解码', '解码输出帧率'],
      ['presentFps', '呈现', '原生通道为实际呈现帧率，兼容通道为提交合成的帧率']
    ];
    for (const [key, label, desc] of stageDefs) {
      const cell = el('div', 'perf-stage-cell');
      cell.title = desc;
      const lbl = el('span', 'perf-cell-label', label);
      const val = el('span', 'perf-cell-val is-missing', '—');
      cell.append(lbl, val);
      pipeGrid.append(cell);
      stageCells[key] = {cell, val, desc};
    }
    pipeSection.append(pipeHead, pipeGrid);

    // 6. Stage Delays Breakdown
    const delaySection = el('div');
    const delayHead = el('div', 'perf-section-head');
    delayHead.append(el('span', 'perf-section-title', '阶段耗时与缓冲'), el('span', '', '接收至解码含缓冲与解码'));
    const delayGrid = el('div', 'perf-delays');
    const delayCells = {};
    const delayDefs = [
      ['captureMs','采集耗时','系统屏幕帧时间至收到采集回调'],
      ['captureQueueMs','编码前排队','采集回调到提交硬件编码的等待时间'],
      ['encodeMs', '编码耗时', '发送端单帧编码耗时'],
      ['packetQueueMs', '发包排队', '发送端封包排队耗时'],
      ['rttP50Ms','RTT P50','近 10 秒视频通道心跳往返耗时的中位数，扣除对端回复前的等待'],
      ['rttP95Ms','RTT P95','近 10 秒视频心跳往返耗时的第 95 百分位，静态桌面仍可采样'],
      ['rttMaxMs','RTT 最大值','近 10 秒视频心跳中最慢一次往返耗时，包含媒体连接中的排队'],
      ['rttSamples','RTT 样本','近 10 秒有效视频心跳数。连续 2.5 秒没有有效回复后清空'],
      ['mediaAckMs','帧确认均值','发送端从编码完成至收到对端收齐整帧后返回的确认。本期均值，含 TLS 排队和接收端等待'],
      ['mediaAckP95Ms','帧确认 P95','本期帧确认耗时的第 95 百分位。发送端单机计时，含排队、整帧传输和对端等待'],
      ['targetKbps','编码目标','当前硬件编码器的目标码率上限。收发实测码率显示在下方，短时间内可能高于目标'],
      ['assemblyMs', '组帧耗时', '接收端网络分片组帧耗时'],
      ['bufferMs', '抖动缓冲', '抖动缓冲延迟与目标缓冲'],
      ['decodeMs', '解码耗时', '接收端单帧解码耗时'],
      ['processingMs', '接收至解码', '首包到达至解码完成，包含抖动缓冲与解码耗时'],
      ['presentWaitMs', '呈现等待', '原生通道为解码完成到实际呈现，兼容通道为提交合成到预计显示'],
      ['jitterMs', '网络抖动', '接收端网络抖动'],
      ['transitP95Ms','传输 P95','本次采样中从编码完成到对端收齐的时间估算第 95 百分位'],
      ['transitMs','传输估算','编码完成到对端收齐这一帧，包含发送排队和接收组帧'],
      ['renderMs','提交至呈现','提交 GPU 呈现命令后到系统回报呈现的时间，包含在呈现等待内'],
      ['presentIntervalMs','帧间隔 P50','近 10 秒内，相邻两帧实际呈现间隔的中位数'],
      ['presentIntervalP95Ms','帧间隔 P95','近 10 秒内，相邻两帧实际呈现间隔的第 95 百分位'],
      ['presentIntervalMaxMs','最长帧间隔','只统计连续画面。间隔超过 500 ms 会重新开始统计'],
      ['presentIntervalSamples','间隔样本','本机原生渲染记录的最近连续区间，最多 10 秒。静止画面无新间隔'],
      ['clockBoundMs','时钟误差估计','最近 6 秒最低往返时间的一半，未考虑系统时钟漂移']
    ];
    const visibleSection = el('div', 'perf-visible-age');
    visibleSection.hidden = true;
    visibleSection.setAttribute('role', 'group');
    visibleSection.setAttribute('aria-label', '按画面停留时间加权的可见帧龄');
    const visibleHead = el('div', 'perf-section-head');
    visibleHead.append(el('span', 'perf-section-title', '可见帧龄 · 按时间加权'), el('span', '', '近 10 秒 · 估算'));
    const visibleGrid = el('div', 'perf-delays');
    visibleSection.append(visibleHead, visibleGrid);
    const visibleDefs = [
      ['visibleAgeP95Ms', '可见帧龄 P95', '从采集回调起计时，画面停留时帧龄持续增长。95% 的有效时间内，帧龄不超过此值。上方延迟按新帧统计，两项都未计入输入投递。', fmtMsUnit],
      ['visibleAgeOver50Pct', '超过 50 ms', '可见帧龄超过 50 ms 的时间占有效时长的比例，包含超过 100 ms 的时间。', visiblePercent],
      ['visibleAgeOver100Pct', '超过 100 ms', '可见帧龄超过 100 ms 的时间占有效时长的比例。', visiblePercent],
      ['visibleAgeDurationMs', '有效时长', '只累计近 10 秒内已校时、已由下一帧替换的画面停留时间。两帧相隔超过 500 ms 时重新统计。静止无新帧时显示 —。', v =>
        v >= 1000 ? (v / 1000).toFixed(2) + ' s' : v < 0.1 ? '<0.1 ms' : fmtMsUnit(v)]
    ];
    for (const [key, label, desc, visibleFormat] of [...delayDefs, ...visibleDefs]) {
      const cell = el('div', 'perf-delay-cell');
      cell.title = desc;
      const lbl = el('span', 'perf-cell-label', label);
      const val = el('span', 'perf-cell-val is-missing', '—');
      cell.append(lbl, val);
      let sub = null;
      if (key === 'bufferMs') {
        sub = el('span', 'perf-cell-sub is-missing', '目标 —');
        cell.append(sub);
      }
      (visibleFormat ? visibleGrid : delayGrid).append(cell);
      delayCells[key] = {cell, val, sub, visibleFormat};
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
    const healthDropped = makeHealthCell('丢帧 (增量)', '本采样周期丢帧增量及按实际时间折算速率');
    const healthFreezes = makeHealthCell('长间隔 (增量)', 'WebRTC 的 freezeCount 增量。静止桌面因不持续出帧也可能计入');
    const healthRate = makeHealthCell('收 / 发码率', '当前接收码率与发送码率 (Mbps)');
    const healthIdle = makeHealthCell('距上一帧', '距离最近一帧到达的时间，用于识别静止/无新帧');

    const flow=el('details','perf-flow');
    flow.id='perf-flow';
    flow.hidden=true;
    const flowSummary=el('summary','','本期跳帧与传输明细');
    const flowGrid=el('div','perf-delays');
    const flowCells=FLOW_FIELDS.map(([key,label,title])=>{
      const cell=el('div','perf-delay-cell'), val=el('span','perf-cell-val','—');
      cell.title=title;
      cell.append(el('span','perf-cell-label',label),val);
      flowGrid.append(cell);
      return {key,label,cell,val};
    });
    flow.append(flowSummary,flowGrid);
    hud.replaceChildren(head, meta, wifiHint, kpis, chartsWrap, pipeSection, delaySection, visibleSection, healthGrid, flow);

    Object.assign(refs, {
      head, meta, kpis, chartsWrap, pipeSection, delaySection, healthGrid,
      target, statusPill, statusText, syncBtn, syncValue, exportBtn, exportLabel, closeBtn, feedback,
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
    const state=syncPending ? 'pending' : actual==null ? 'unknown' : actual ? 'on' : 'off';
    const paint=state+syncRequested;
    if (syncPaint===paint) return;
    syncPaint=paint;
    const status=syncPending ? (syncRequested?'已请求开启':'已请求关闭')+'，等待本机采样确认。'
      : actual==null ? '本机未提供垂直同步状态。'
      : '采样时本机垂直同步已'+(actual?'开启':'关闭')+'。';
    syncState = state;
    syncValueText = syncPending ? '…' : actual==null ? '—' : actual ? '开' : '关';
    syncTitle = status+'仅本次会话生效。开启可减少画面撕裂，可能增加显示延迟。近 10 秒的统计可能包含切换前的画面。';
    if (canvasOverlayMode) {
      domStale = true;
    } else {
      applySyncDom();
    }
  }

  function resetSync(visible) {
    syncRequested=false;
    syncPending=0;
    syncVisible=Boolean(visible);
    if (!canvasOverlayMode && refs.syncBtn) refs.syncBtn.hidden=!syncVisible;
    renderSync();
  }

  function readSync(sample) {
    if (!nativeTarget || !sample.metal) {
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
    exportFeedbackText = '';
    exportDisabled = Boolean(pending);
    exportLabelText = exportDisabled ? '导出中…' : '导出 CSV';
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
    exportFeedbackText = text;
    if (canvasOverlayMode) {
      domStale = true;
      if (open) lastSnapshot = computeModel().snapshot;
    } else if (refs.feedback) {
      refs.feedback.textContent = text;
    }
    markHudDirty({structural: false});
    exportTimer=setTimeout(()=>{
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
    if (!history.length) exportResult('等待第一批采样后即可导出。');
    else if (onExport?.()!==true) exportResult('');
    restoreVideoFocus();
  }

  function renderChart(chart, xs, yMax, emptyLabel, formatLegend, areaKey) {
    let hasAny = false;
    const latestSample = history.length ? history[history.length - 1] : null;
    chart.dotsGroup.replaceChildren();

    for (const item of chart.series) {
      const latestVal = latestSample ? latestSample[item.key] : null;
      chart.legendVals[item.key].textContent = item.label + ' ' + formatLegend(latestVal);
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
      : evaluateWifiDiagnostics(history, wifiInfo, {platform});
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
    refs.wifiChip.title = result.detail || (chipVisible ? '本机 Wi-Fi 信道状态' : '');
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
      toggleBtn.title = result.warnBadge && result.title
        ? `${defaultToggleTitle} · ${result.title}`
        : defaultToggleTitle;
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
    if (!negotiated && !sample?.metal) return;
    const limit = requestedFps > streamFps ? '（请求 ' + requestedFps + '）' : '';
    const format = negotiated ? '协商 ' + negotiated.width + ' × ' + negotiated.height + ' · ' + streamFps + ' FPS' + limit : '';
    const note = limit ? '主屏刷新率限制了协商帧率。' : '';
    if (sample?.metal) {
      const pixels = (w, h) => w > 0 && h > 0 && Number.isInteger(w) && Number.isInteger(h) ? w + '×' + h : '—';
      const receive = pixels(sample.width, sample.height);
      const shown = pixels(sample.drawableWidth, sample.drawableHeight);
      const backend = transportLabel(sample.transport);
      targetText = (negotiated ? '协商 ' + streamFps + ' FPS · ' : '') + '接收 ' + receive + ' · 呈现 ' + shown;
      targetTitle = (format ? format + '。' : '') + note + `接收为视频画面尺寸，呈现为 ${backend} 上次实际显示的纹理尺寸，均以像素计。` +
        '窗口缩放可能改变呈现尺寸，无法由此推断物理屏幕分辨率。';
    } else {
      targetText = format;
      targetTitle = note + '协商值为视频流上限，实际速率由桌面变化、硬件和网络决定。';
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
        return {
          key: def.key,
          label: def.label,
          legendText: def.label + ' ' + formatLegend(latestVal),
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
    {key: 'captureFps', label: '采集', color: '#fbbf24', width: 1.25, dash: [3.2, 2.4]},
    {key: 'presentFps', label: '呈现', color: '#34d399', width: 1.45, dash: []},
    {key: 'fps', label: '解码', color: '#4ea8ff', width: 1.8, dash: [], areaTop: 'rgba(78, 168, 255, 0.24)', areaBot: 'rgba(78, 168, 255, 0.01)'}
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
      const delayCellsAll = refs.delayDefs.map(([key, label]) => ({
        key,
        label,
        val: '—',
        missing: true,
        sub: key === 'bufferMs' ? '目标 —' : null,
        subMissing: true,
        tone: '',
        hidden: hiddenDelayKeys.has(key)
      }));
      const visibleAgeVisible = Boolean(nativeTarget && !inert && refs.visibleSection && !refs.visibleSection.hidden);
      const visibleCells = refs.visibleDefs.map(([key, label]) => ({
        key,
        label,
        val: '—',
        missing: true
      }));
      const flowCells = FLOW_FIELDS.map(([key, label]) => ({
        key,
        label,
        val: '—',
        missing: true,
        tone: ''
      }));
      const snapshot = {
        empty: true,
        status: {text: '等待统计', tone: ''},
        controls: {
          sync: {visible: syncVisible, state: syncState, valueText: syncValueText},
          export: {disabled: exportDisabled, label: exportLabelText}
        },
        meta: {
          feedback: exportFeedbackText,
          res: {text: '—', missing: true},
          codec: {text: '编码 —', missing: true},
          hw: {text: '编码能效 —', missing: true},
          decEff: {text: '解码 —', missing: true},
          limit: {text: '限流 —', missing: true, tone: ''},
          latest: {visible: latestChipState.visible, text: latestChipState.text, tone: latestChipState.tone},
          slots: {visible: slotsChipState.visible, text: slotsChipState.text, tone: slotsChipState.tone},
          wifi: {visible: wifiChipVisible, text: wifiResult.chipText || '', tone: wifiChipVisible ? wifiResult.chipState : ''},
          sessionMeta: {text: '— · — 帧', missing: true}
        },
        wifiHint: {
          visible: wifiBannerVisible,
          severity: wifiResult.severity,
          title: wifiResult.title,
          detail: wifiResult.detail
        },
        kpis: [
          {label: '解码帧率', val: '—', missing: true, unit: 'FPS', sub: '—', subMissing: true, tone: ''},
          {label: '延迟估算 P50', val: '—', missing: true, unit: 'ms', sub: '—', subMissing: true, tone: ''},
          {label: kpiRttLabel, val: '—', missing: true, unit: 'ms', sub: '—', subMissing: true, tone: ''},
          {label: kpiLossLabel, val: '—', missing: true, unit: '', sub: '—', subMissing: true, tone: ''}
        ],
        charts: {
          fps: buildChartSnapshot({
            title: '帧率 · FPS', yMax: 60, emptyLabel: '等待帧率采样', areaKey: 'fps',
            xs: [], formatLegend: fmtFps, seriesDefs: FPS_SERIES_STYLE
          }),
          latency: buildChartSnapshot({
            title: '延迟 · ms', yMax: 40, emptyLabel: '等待延迟采样', areaKey: 'frameAgeMs',
            xs: [], formatLegend: fmtMsUnit, seriesDefs: LATENCY_SERIES_STYLE
          }),
          windowText: '近 0/' + MAX_HISTORY + ' 样本',
          noteText: '延迟为采集到预计显示',
          noteTone: ''
        },
        pipeline: {
          targetText,
          stages: refs.stageDefs.map(([key, label]) => ({key, label, val: '—', missing: true, tone: ''}))
        },
        delays: {
          cells: delayCellsAll.filter(c => !c.hidden)
        },
        visibleAge: {
          visible: visibleAgeVisible,
          cells: visibleCells
        },
        health: [
          {label: '丢帧 (增量)', val: '—', missing: true, sub: '—', subMissing: true, tone: ''},
          {label: healthFreezesLabel, val: '—', missing: true, sub: '—', subMissing: true, tone: ''},
          {label: '收 / 发码率', val: '—', missing: true, sub: '—', subMissing: true, tone: ''},
          {label: '距上一帧', val: '—', missing: true, sub: '—', subMissing: true, tone: ''}
        ],
        flow: {
          visible: false,
          open: flowOpen,
          summaryText: '本期跳帧与传输明细',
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

    const hint = s.metal ? pressureHint(history) : '';
    let statusText = '实时监控', statusTone = 'ok';
    if (waitingFirstFrame) {
      statusText = '等待统计'; statusTone = 'idle';
    } else if (s.loss >= 2) {
      statusText = '丢包偏高'; statusTone = s.loss >= 5 ? 'bad' : 'warn';
    } else if (hint) {
      statusText = '性能波动'; statusTone = 'warn';
    } else if (isIdle && (s.sendFps >= 5 || s.receiveFps >= 5)) {
      statusText = '画面未更新'; statusTone = 'warn';
    } else if (isIdle) {
      statusText = '无新帧'; statusTone = 'idle';
    } else if (s.fps != null && s.fps > 0 && s.fps < 5) {
      statusText = '低频更新'; statusTone = 'idle';
    } else if (s.freezes > 0) {
      statusText = '长间隔 +' + Math.round(s.freezes); statusTone = 'warn';
    } else if (s.limitation && s.limitation !== 'none') {
      statusText = LIMITATION_INFO[s.limitation].text; statusTone = 'warn';
    }

    computeTargetState(s);

    const resText = hasResolution ? `${Math.round(s.width)} × ${Math.round(s.height)}` : '—';
    const codecText = s.codec ? s.codec : '编码 —';
    const hwText = s.metal && s.powerEfficientEncoder ? '硬件编码'
      : s.powerEfficientEncoder === true ? '高效编码'
      : s.powerEfficientEncoder === false ? '普通编码' : '编码能效 —';
    const decEffText = s.metal && s.powerEfficientDecoder ? '硬件解码'
      : s.powerEfficientDecoder === true ? '节能解码'
      : s.powerEfficientDecoder === false ? '标准解码' : '解码 —';

    let limitText = '限流 —', limitMissing = true, limitTone = '', limitTitle = null;
    if (s.metal) {
      const backend = transportLabel(s.transport);
      limitText = backend;
      limitMissing = false;
      limitTone = 'ok';
      limitTitle = `硬件编码与解码，${backend} 实际呈现。TLS 不提供底层丢包率。`;
    } else if (s.limitation) {
      const info = LIMITATION_INFO[s.limitation];
      limitText = info.text;
      limitMissing = false;
      limitTone = info.tone;
    }

    const elapsedText = fmtElapsed(s.elapsedMs);
    const framesText = s.frames != null ? fmtCount(s.frames) + ' 帧' : '— 帧';
    const sessionMetaText = `${elapsedText} · ${framesText}`;
    const sessionMetaMissing = s.elapsedMs == null && s.frames == null;

    // KPIs
    const kpiFps = {
      label: '解码帧率',
      val: fmtFps(s.fps),
      missing: s.fps == null,
      unit: 'FPS',
      sub: '呈现 ' + (s.presentFps == null ? '—' : fmtFps(s.presentFps) + ' FPS'),
      subMissing: s.presentFps == null,
      tone: ''
    };
    const kpiAgeTitle = (s.metal ? '近 10 秒采集回调至实际呈现，跨机时钟校准后估算。' : '近 10 秒采集至预计显示。') +
      '未计入输入投递。有效数据 ' +
      (s.ageSamples == null ? '暂缺' : s.ageSamples + ' 帧');
    const kpiAge = {
      label: '延迟估算 P50',
      val: fmtMs(s.frameAgeMs),
      missing: s.frameAgeMs == null,
      unit: 'ms',
      sub: 'P95 ' + fmtMsUnit(s.frameAgeP95Ms),
      subMissing: s.frameAgeP95Ms == null,
      tone: s.frameAgeP95Ms != null && s.frameAgeP95Ms >= 100 ? 'bad'
        : s.frameAgeMs != null && s.frameAgeMs >= 50 ? 'warn' : ''
    };
    const kpiRttSubTitle = s.controlRttAgeMs == null ? '' :
      '距最近控制回复 ' + fmtMsUnit(s.controlRttAgeMs) + '，本期最大值 ' + fmtMsUnit(s.controlRttMaxMs);
    const kpiRtt = {
      label: kpiRttLabel,
      val: fmtMs(s.rtt),
      missing: s.rtt == null,
      unit: 'ms',
      sub: '控制 ' + fmtMsUnit(s.controlRtt),
      subMissing: s.controlRtt == null,
      tone: s.rtt != null && s.rtt >= 80 ? 'bad' : s.rtt != null && s.rtt >= 30 ? 'warn' : ''
    };

    let kpiLoss;
    if (s.metal) {
      const missed = s.inputSuperseded10s > 0 || s.inputExpired10s > 0;
      const counts = [s.inputMatched10s, s.inputSuperseded10s, s.inputExpired10s, s.inputPending];
      const haveCounts = counts.some(n => n != null);
      const pending = s.inputPending > 0;
      const missing = s.inputFrameMs == null;
      const p95 = 'P95 ' + (missed ? fmtMs(s.inputFrameP95Ms) : fmtMsUnit(s.inputFrameP95Ms));
      const sub = missed ? (missing ? '计时样本缺失' : '缺样 ' + p95)
        : missing ? (pending ? '等待新帧' : '暂无近期样本') : p95;
      kpiLoss = {
        label: kpiLossLabel,
        val: fmtMs(s.inputFrameMs),
        missing,
        unit: '',
        sub,
        subMissing: missing && !missed,
        tone: missed ? 'warn' : '',
        title: '从发送输入计时，直到呈现对端投递后收到采集回调的新帧。画面可能已在排队。' +
          (s.inputSamples == null ? '' : '本次 P50 和 P95 统计有 ' + fmtCount(s.inputSamples) + ' 个有效样本。') +
          (haveCounts ? '\n每 100 ms 最多记录一个计时标记。按处理结束时刻统计近 10 秒，匹配 ' +
            fmtCount(s.inputMatched10s) + ' 个，被新标记取代 ' + fmtCount(s.inputSuperseded10s) + ' 个，' +
            '等待满 2 秒过期 ' + fmtCount(s.inputExpired10s) + ' 个。当前等待 ' + fmtCount(s.inputPending) + ' 个。' : '') +
          '\n计时样本无法判断操作是否生效。'
      };
    } else {
      kpiLoss = {
        label: kpiLossLabel,
        val: fmtLoss(s.loss),
        missing: s.loss == null,
        unit: '',
        sub: '抖动 ' + fmtMsUnit(s.jitterMs),
        subMissing: s.jitterMs == null,
        tone: s.loss >= 3 ? 'bad' : s.loss >= 1 ? 'warn' : ''
      };
    }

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
    const chartWindowText = `最近 ${history.length} 次${spanLabel}`;
    let chartNoteText, chartNoteTone;
    if (hint && !waitingFirstFrame) {
      chartNoteText = hint; chartNoteTone = 'warn';
    } else if (isIdle) {
      chartNoteText = '当前没有新画面'; chartNoteTone = 'idle';
    } else if (waitingFirstFrame) {
      chartNoteText = '等待画面统计'; chartNoteTone = 'idle';
    } else {
      chartNoteText = s.metal ? '采集回调至实际呈现 · 估算' : '延迟为采集到预计显示'; chartNoteTone = '';
    }

    // Distinct Stage FPS Pipeline
    let prevStageVal = null;
    const stages = refs.stageDefs.map(([key, label, desc]) => {
      const val = s[key];
      let title = null;
      if (key === 'captureFps' || key === 'encodeFps' || key === 'sendFps') {
        title = s.hostSampleAgeMs == null ? desc + '。本次没有新的主机统计。' :
          desc + '。主机采样间隔 ' + fmtMsUnit(s.hostIntervalMs) + '，主控收到后 ' + fmtMsUnit(s.hostSampleAgeMs) + ' 记入本行。';
      }
      const baseline = key === 'encodeFps' && prevStageVal != null && streamFps > 0
        ? Math.min(streamFps, prevStageVal) : prevStageVal;
      const dropWarn = !isIdle && val != null && baseline != null && baseline >= 15 && val < baseline * 0.82;
      if (val != null) prevStageVal = val;
      return {key, label, val: fmtFps(val), missing: val == null, tone: dropWarn ? 'warn' : '', title};
    });

    // Stage Delays + Visible Age
    const visibleAgeVisible = Boolean(nativeTarget && s.metal && !inert);
    const measured = visibleAgeVisible && hasVisibleAge(s);
    const delayCellsAll = refs.delayDefs.map(([key, label]) => {
      const v = s[key];
      const hidden = hiddenDelayKeys.has(key);
      if (key === 'presentIntervalSamples' || key === 'rttSamples' || key === 'targetKbps') {
        const value = key === 'targetKbps' && v != null ? fmtMbps(v / 1000) + ' Mbps' : fmtCount(v);
        return {key, label, val: value, missing: v == null, sub: null, subMissing: false, tone: '', hidden};
      }
      return {
        key,
        label,
        val: fmtMsUnit(v),
        missing: v == null,
        sub: key === 'bufferMs' ? '目标 ' + fmtMsUnit(s.jitterTargetMs) : null,
        subMissing: s.jitterTargetMs == null,
        tone: v != null && v >= 40 ? 'warn' : '',
        hidden
      };
    });
    const visibleCells = refs.visibleDefs.map(([key, label, , visibleFormat]) => {
      const v = s[key];
      return {
        key,
        label,
        val: measured ? visibleFormat(v) : '—',
        missing: !measured
      };
    });

    // Flow Details
    const flowVisible = Boolean(nativeTarget && s.metal && !inert);
    const flowCause = [];
    const flowCells = FLOW_FIELDS.map(([key, label]) => {
      const value = s[key];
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
    const flowSummaryText = flowVisible
      ? '本期跳帧与传输明细' + flowCause.slice(0, 2).map(([label, count]) => ' · ' + label + ' ' + fmtCount(count)).join('')
      : '本期跳帧与传输明细';

    // Health, Bitrate & Idle
    const dropWin = computeWindowDeltas('dropped');
    let dropSub = '—', dropSubMissing = true;
    if (s.dropped != null && s.dropped > 0 && s._droppedPerSec != null) {
      dropSub = fmtRate(s._droppedPerSec); dropSubMissing = false;
    } else if (dropWin.total != null) {
      const winRate = dropWin.perSec != null && dropWin.total > 0 ? ' · ' + fmtRate(dropWin.perSec) : '';
      dropSub = '窗口 ' + Math.round(dropWin.total) + winRate; dropSubMissing = false;
    }
    const healthDropped = {
      label: '丢帧 (增量)',
      val: fmtCount(s.dropped),
      missing: s.dropped == null,
      sub: dropSub,
      subMissing: dropSubMissing,
      tone: s.dropped != null && s.dropped > 0 ? 'warn' : ''
    };

    let healthFreezes;
    let healthFreezesTitle = null;
    if (s.metal) {
      const paced = s.captureCoalesced > 0 ? '合并 ' + fmtCount(s.captureCoalesced) + ' · ' : '';
      const prev = history.at(-2);
      const delta = s.hostSampleId > 0 && s.hostSampleId === prev?.hostSampleId + 1 &&
        prev.tcpRetransmits != null && s.tcpRetransmits != null && s.tcpRetransmits >= prev.tcpRetransmits
        ? s.tcpRetransmits - prev.tcpRetransmits : null;
      healthFreezes = {
        label: healthFreezesLabel,
        val: fmtCount(s.captureDropped),
        missing: s.captureDropped == null,
        sub: paced + (delta == null ? '累计重传 ' + fmtCount(s.tcpRetransmits) : '本期重传 ' + fmtCount(delta)),
        subMissing: !paced && s.tcpRetransmits == null,
        tone: s.captureDropped > 0 ? 'warn' : ''
      };
      healthFreezesTitle = '上行为采集端本期跳过的源帧数。另有 ' + fmtCount(s.captureCoalesced) + ' 帧因目标帧率被主动合并。视频连接累计发送 ' +
        fmtCount(s.tcpPackets) + ' 包，重传 ' + fmtCount(s.tcpRetransmits) + ' 包（' + fmtCount(s.tcpRetransmitBytes) +
        ' 字节）。发送缓冲含在途 ' + fmtCount(s.tcpBufferedBytes) + ' 字节。重传次数不能直接换算为丢包率。';
    } else {
      const freezeWin = computeWindowDeltas('freezes');
      let freezeSub = '—', freezeSubMissing = true;
      if (s.freezes != null && s.freezes > 0 && s._freezesPerSec != null) {
        freezeSub = fmtRate(s._freezesPerSec); freezeSubMissing = false;
      } else if (freezeWin.total != null) {
        const winRate = freezeWin.perSec != null && freezeWin.total > 0 ? ' · ' + fmtRate(freezeWin.perSec) : '';
        freezeSub = '窗口 ' + Math.round(freezeWin.total) + winRate; freezeSubMissing = false;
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
      label: '收 / 发码率',
      val: recvText,
      missing: s.mbps == null,
      sub: '发 ' + sendText,
      subMissing: s.sendMbps == null,
      tone: ''
    };

    let idleSub = '—', idleSubMissing = true, idleTone = '';
    if (waitingFirstFrame) {
      idleSub = '等待统计'; idleSubMissing = false; idleTone = 'idle';
    } else if (isIdle) {
      idleSub = '无新帧'; idleSubMissing = false; idleTone = 'idle';
    } else if (s.lastFrameAgoMs != null) {
      idleSub = '有新画面'; idleSubMissing = false; idleTone = '';
    }
    const healthIdle = {
      label: '距上一帧',
      val: fmtAgo(s.lastFrameAgoMs),
      missing: s.lastFrameAgoMs == null,
      sub: idleSub,
      subMissing: idleSubMissing,
      tone: idleTone
    };

    const snapshot = {
      empty: false,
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
          title: '帧率 · FPS', yMax: fpsYMax, emptyLabel: '暂无有效帧率采样', areaKey: 'fps',
          xs, formatLegend: fmtFps, seriesDefs: FPS_SERIES_STYLE
        }),
        latency: buildChartSnapshot({
          title: '延迟 · ms', yMax: msYMax, emptyLabel: '暂无有效延迟采样', areaKey: 'frameAgeMs',
          xs, formatLegend: fmtMsUnit, seriesDefs: LATENCY_SERIES_STYLE
        }),
        windowText: chartWindowText,
        noteText: chartNoteText,
        noteTone: chartNoteTone
      },
      pipeline: {
        targetText,
        stages
      },
      delays: {
        cells: delayCellsAll.filter(c => !c.hidden)
      },
      visibleAge: {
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
    setLatestFrame(false, undefined, false);
    setEncoderSlots(undefined, undefined, false);
    resetSync(false);
    refs.visibleSection.hidden = true;
    refs.kpiLoss.card.title='';
    requestedFps=streamFps=negotiated=undefined;
    targetText='— 表示未提供数据';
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
    if (prev?.metal && isNativeTransport(sample.transport) && previousCorrection?.transport===sample.transport &&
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
        if (isToggleShortcut(event)) return;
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
  function setTarget({width,height,fps},metal=false) {
    nativeTarget = metal === true;
    refs.flow.hidden=true;
    refs.visibleSection.hidden = !nativeTarget || !!hud.inert;
    negotiated=undefined;
    requestedFps=streamFps=fps;
    kpiRttLabel = metal ? '当前视频 RTT' : '视频 RTT';
    kpiLossLabel = metal ? '输入后首帧 · ms' : '丢包率';
    healthFreezesLabel = metal ? '源帧跳过' : '长间隔 (增量)';
    refs.kpiRtt.lbl.textContent=kpiRttLabel;
    refs.kpiRtt.card.title=metal?'最近一次视频心跳往返耗时。下方为控制通道 RTT，阶段明细另列整帧确认耗时。'
      :'上方为视频通道往返时间，下方为控制通道往返时间';
    refs.kpiLoss.lbl.textContent=kpiLossLabel;
    refs.kpiLoss.card.title=metal?'等待输入和对应时间之后的新帧':'网络丢包率与抖动';
    refs.hwChip.title=metal?'硬件编码器':'发送端报告的编码器能效，不保证硬件加速';
    refs.decEffChip.title=metal?'硬件解码器':'接收端解码器能效状态';
    resetSync(nativeTarget && !hud.inert);
    refs.limitChip.title='质量受限原因';
    refs.sessionMeta.title=metal?'已运行时长 · 累计实际呈现帧数':'已运行时长 · 累计解码帧数';
    for (const key of ['captureMs','transitMs','renderMs','clockBoundMs','captureQueueMs','transitP95Ms',
      'mediaAckMs','mediaAckP95Ms','targetKbps',
      'rttP50Ms','rttP95Ms','rttMaxMs','rttSamples',
      'presentIntervalMs','presentIntervalP95Ms','presentIntervalMaxMs','presentIntervalSamples']) {
      refs.delayCells[key].cell.hidden=!metal;
      if (!metal) hiddenDelayKeys.add(key);
      else hiddenDelayKeys.delete(key);
    }
    for (const key of ['bufferMs','jitterMs']) {
      refs.delayCells[key].cell.hidden=metal;
      if (metal) hiddenDelayKeys.add(key);
      else hiddenDelayKeys.delete(key);
    }
    refs.healthFreezes.lbl.textContent=healthFreezesLabel;
    refs.healthFreezes.cell.title=metal?'被新画面替换或由编码器跳过的源帧数':'WebRTC 的 freezeCount 增量';
    refs.kpiFps.card.title=metal?'解码帧率与原生实际呈现帧率':'解码帧率与提交合成帧率';
    targetText = '请求上限  ' + width + ' × ' + height + '  ·  ' + fps + ' FPS';
    targetTitle = '这是本次请求的上限。各阶段的读数来自实测。';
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
    const chip=refs.latestChip;
    const hidden = requested !== true;
    const active = confirmed === true && nativeTarget;
    const text = hidden ? '' : active ? '最新帧已启用' : '最新帧未启用';
    const title = hidden ? '' : active ? '画面积压时，被控端优先编码最新帧。'
      : '当前连接使用默认策略。请确认双方均使用支持最新帧策略的原生视频版本。';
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
      const text = enabled ? '1 帧零排队' : '2 帧流水（1 帧未启用）';
      const title = enabled ? '被控端已启用 1 帧零排队编码，减少编码器内排队延迟。'
        : '当前连接使用默认 2 帧流水。请确认双方均使用支持 1 帧零排队编码的原生 60/120 FPS 版本。';
      const tone = enabled ? 'ok' : 'warn';
      slotsChipState = {visible: true, text, title, tone};
      chip.textContent = text;
      chip.title = title;
      setTone(chip, tone);
    } else {
      slotsChipState = {visible: true, text: '2 帧流水', title: '被控端使用默认 2 帧流水硬件编码，优先满帧吞吐。', tone: ''};
      chip.textContent='2 帧流水';
      chip.title='被控端使用默认 2 帧流水硬件编码，优先满帧吞吐。';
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
    const changed = renderWifiDiagnostics();
    if (changed) {
      if (open) lastSnapshot = computeModel().snapshot;
      markHudDirty({structural: false});
    }
  }
  return {
    push, reset, toggle, hide, setTarget, setFormat, setLatestFrame, setEncoderSlots,
    setWifiInfo, setPlatform, exportResult,
    isOpen: () => open,
    setCanvasOverlayMode,
    getCanvasSnapshot: () => lastSnapshot || computeModel().snapshot,
    refreshLayoutHints,
    getLayoutHints: () => layoutHints,
    getScrollTop: () => scrollTop,
    getHoveredControl: () => hoveredControl
  };
}
