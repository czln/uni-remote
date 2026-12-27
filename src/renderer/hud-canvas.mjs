// Unattached CPU-rasterized 2D <canvas> renderer for fullscreen Direct-to-Display #perf-hud.
// Uses getContext('2d', { alpha: true, willReadFrequently: true }) on a detached canvas so
// Chromium/Skia rasterizes strictly on CPU with zero GPU readback, zero NSWindow compositor
// touch, and zero Apple DCP ASync -> Sync transitions.

import '../shared/i18n-perf.mjs';
import { t } from '../shared/i18n.mjs';

export const MAX_HUD_TEX_DIM = 4096;

const FONT_UI = '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Segoe UI", sans-serif';
const FONT_MONO = 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Monaco, "Cascadia Mono", monospace';
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x11223344]).buffer)[0] === 0x44;

const COLORS = {
  bg: '#111824',
  border: 'rgba(154, 179, 222, 0.22)',
  topHighlight: 'rgba(255, 255, 255, 0.06)',
  surface: 'rgba(255, 255, 255, 0.045)',
  surfaceBorder: 'rgba(148, 172, 214, 0.13)',
  cell: 'rgba(255, 255, 255, 0.04)',
  cellBorder: 'rgba(148, 172, 214, 0.12)',
  chartBg: 'rgba(8, 12, 20, 0.62)',
  chartBorder: 'rgba(148, 172, 214, 0.15)',
  chartGrid: 'rgba(148, 172, 214, 0.14)',
  chartDivider: 'rgba(148, 172, 214, 0.10)',
  title: '#f5f8ff',
  value: '#f7faff',
  cellVal: '#eef4ff',
  chipStrong: '#f3f7ff',
  chip: '#c2cfe5',
  chipSep: 'rgba(154, 176, 212, 0.35)',
  metaRight: '#9cb0ce',
  feedback: '#dceaff',
  label: '#96aac9',
  cellLabel: '#93a7c7',
  sub: '#a9bbd6',
  cellSub: '#8ea3c3',
  sectionTitle: '#c2d1e8',
  sectionSub: '#9ab0d0',
  axis: '#8093b2',
  chartEmpty: '#7f92b0',
  chartFoot: '#8296b6',
  chartFootWarn: '#fcd08e',
  legendText: '#c9d6ea',
  legendTitle: '#a8bad6',
  flowText: '#cbd9ed',
  flowOpen: '#f3f7ff',
  missing: '#6b7d9b',
  btnBg: 'rgba(255, 255, 255, 0.06)',
  btnBgHover: 'rgba(255, 255, 255, 0.13)',
  btnBorder: 'rgba(154, 179, 222, 0.24)',
  btnBorderHover: 'rgba(173, 196, 236, 0.40)',
  btnText: '#e4ecfa',
  btnTextHover: '#ffffff',
  vsyncOnBg: '#225ede',
  vsyncOnBorder: '#5386f7',
  vsyncPendingBorder: '#87b5ff',
  closeIcon: '#b4c3dc',
  closeHoverBg: 'rgba(255, 255, 255, 0.12)',
  scrollbar: 'rgba(162, 182, 214, 0.36)',
  tones: {
    default: {
      pillBg: 'rgba(148, 168, 202, 0.14)',
      pillBorder: 'rgba(162, 182, 214, 0.22)',
      pillText: '#c5d1e5',
      dot: '#8ea0bc',
      chipText: '#c2cfe5',
      wifiBg: 'rgba(148, 168, 202, 0.12)',
      wifiBorder: 'rgba(148, 172, 214, 0.22)',
      wifiText: '#cbd8ee'
    },
    ok: {
      pillBg: 'rgba(12, 175, 134, 0.16)',
      pillBorder: 'rgba(52, 211, 153, 0.34)',
      pillText: '#6ee7b7',
      dot: '#34d399',
      chipText: '#6ee7b7',
      wifiBg: 'rgba(12, 175, 134, 0.14)',
      wifiBorder: 'rgba(52, 211, 153, 0.34)',
      wifiText: '#6ee7b7'
    },
    info: {
      pillBg: 'rgba(59, 130, 246, 0.14)',
      pillBorder: 'rgba(96, 165, 250, 0.34)',
      pillText: '#93c5fd',
      dot: '#60a5fa',
      chipText: '#93c5fd',
      wifiBg: 'rgba(59, 130, 246, 0.14)',
      wifiBorder: 'rgba(96, 165, 250, 0.34)',
      wifiText: '#93c5fd',
      hintBg: 'rgba(59, 130, 246, 0.10)',
      hintBorder: 'rgba(96, 165, 250, 0.32)',
      hintTitle: '#bfdbfe',
      hintDetail: '#c7d7f0'
    },
    warn: {
      pillBg: 'rgba(245, 158, 11, 0.16)',
      pillBorder: 'rgba(251, 191, 36, 0.36)',
      pillText: '#fcd34d',
      dot: '#fbbf24',
      chipText: '#fcd34d',
      cardBg: 'rgba(245, 158, 11, 0.09)',
      cardBorder: 'rgba(251, 191, 36, 0.36)',
      cardVal: '#fde68a',
      wifiBg: 'rgba(245, 158, 11, 0.16)',
      wifiBorder: 'rgba(251, 191, 36, 0.40)',
      wifiText: '#fcd34d',
      hintBg: 'rgba(245, 158, 11, 0.12)',
      hintBorder: 'rgba(251, 191, 36, 0.42)',
      hintTitle: '#fde68a',
      hintDetail: '#f6e2b3'
    },
    bad: {
      pillBg: 'rgba(239, 68, 68, 0.18)',
      pillBorder: 'rgba(248, 113, 113, 0.42)',
      pillText: '#fca5a5',
      dot: '#f87171',
      chipText: '#fca5a5',
      cardBg: 'rgba(239, 68, 68, 0.11)',
      cardBorder: 'rgba(248, 113, 113, 0.42)',
      cardVal: '#fecaca'
    }
  }
};

/**
 * Convert Canvas 2D straight-alpha RGBA bytes to straight-alpha BGRA bytes in place
 * to match MTLPixelFormatBGRA8Unorm + MTLBlendFactorSourceAlpha in native/mac/Viewer.mm.
 * Returns a Uint8Array view over the same backing buffer (zero copy).
 */
export function rgbaToBgraInPlace(pixels) {
  if (!ArrayBuffer.isView(pixels) || pixels.BYTES_PER_ELEMENT !== 1 || pixels.byteLength % 4 !== 0) {
    throw new TypeError('rgbaToBgraInPlace expects a 4-byte-aligned byte view');
  }
  const bytes = new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  if (IS_LITTLE_ENDIAN && (bytes.byteOffset & 3) === 0) {
    const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 2);
    for (let i = 0; i < words.length; i++) {
      const px = words[i];
      words[i] = ((px & 0xff00ff00) | ((px & 0x00ff0000) >>> 16) | ((px & 0x000000ff) << 16)) >>> 0;
    }
    return bytes;
  }
  for (let i = 0; i < bytes.length; i += 4) {
    const r = bytes[i];
    bytes[i] = bytes[i + 2];
    bytes[i + 2] = r;
  }
  return bytes;
}

/**
 * Compute bounded physical texture pixel dimensions for a given DIP size and DPR,
 * ensuring width and height always fit within 1..MAX_HUD_TEX_DIM (4096).
 */
export function computeHudCanvasSize(dipWidth, dipHeight, dpr = 1) {
  if (!Number.isFinite(dipWidth) || !Number.isFinite(dipHeight) ||
      dipWidth < 1 || dipHeight < 1 || dipWidth > MAX_HUD_TEX_DIM || dipHeight > MAX_HUD_TEX_DIM) {
    return null;
  }
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? Math.min(Math.max(dpr, 1), 3) : 1;
  const effectiveDpr = Math.min(safeDpr, MAX_HUD_TEX_DIM / dipWidth, MAX_HUD_TEX_DIM / dipHeight);
  const width = Math.max(1, Math.min(MAX_HUD_TEX_DIM, Math.round(dipWidth * effectiveDpr)));
  const height = Math.max(1, Math.min(MAX_HUD_TEX_DIM, Math.round(dipHeight * effectiveDpr)));
  return {
    dipWidth,
    dipHeight,
    width,
    height,
    dpr: effectiveDpr,
    scaleX: width / dipWidth,
    scaleY: height / dipHeight
  };
}

function roundedRectPath(ctx, x, y, w, h, r) {
  const rad = Math.max(0, Math.min(r, w * 0.5, h * 0.5));
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function fillStrokeRounded(ctx, x, y, w, h, r, fill, stroke, lineWidth = 1) {
  if (w <= 0 || h <= 0) return;
  const half = stroke ? lineWidth * 0.5 : 0;
  roundedRectPath(ctx, x + half, y + half, Math.max(0, w - lineWidth), Math.max(0, h - lineWidth), r);
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = lineWidth;
    ctx.stroke();
  }
}

function measureWidth(ctx, text) {
  if (!text) return 0;
  const m = ctx.measureText?.(text);
  return m && Number.isFinite(m.width) ? m.width : text.length * 6.5;
}

function fitText(ctx, text, maxWidth) {
  const str = String(text ?? '');
  if (!str || maxWidth <= 0) return '';
  if (measureWidth(ctx, str) <= maxWidth) return str;
  const ell = '…';
  const ellW = measureWidth(ctx, ell);
  if (ellW >= maxWidth) return '';
  let lo = 0;
  let hi = str.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (measureWidth(ctx, str.slice(0, mid)) + ellW <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return str.slice(0, lo) + ell;
}

function wrapLines(ctx, text, maxWidth, maxLines = 4) {
  const str = String(text ?? '').trim();
  if (!str || maxWidth <= 0) return [];
  if (measureWidth(ctx, str) <= maxWidth) return [str];
  const lines = [];
  let line = '';
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '\n') {
      lines.push(line.trimEnd());
      line = '';
      if (lines.length >= maxLines) break;
      continue;
    }
    const candidate = line + ch;
    if (line && measureWidth(ctx, candidate) > maxWidth) {
      let breakAt = -1;
      if (ch !== ' ' && /[A-Za-z0-9]/.test(ch)) {
        const lastSpace = line.lastIndexOf(' ');
        if (lastSpace > 0) breakAt = lastSpace;
      }
      if (breakAt > 0) {
        lines.push(line.slice(0, breakAt).trimEnd());
        line = line.slice(breakAt + 1) + ch;
      } else {
        lines.push(line.trimEnd());
        line = ch === ' ' ? '' : ch;
      }
      if (lines.length >= maxLines - 1) {
        const rest = (line + str.slice(i + 1)).trim();
        if (rest) lines.push(fitText(ctx, rest, maxWidth));
        return lines;
      }
    } else {
      line = candidate;
    }
  }
  if (line.trim() && lines.length < maxLines) lines.push(line.trimEnd());
  return lines;
}

function tonePalette(tone) {
  return COLORS.tones[tone] || COLORS.tones.default;
}

function setFont(ctx, size, weight = 400, mono = false) {
  ctx.font = `${weight} ${size}px ${mono ? FONT_MONO : FONT_UI}`;
}

function drawDownloadIcon(ctx, cx, cy, size, color) {
  const r = size * 0.5;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.6;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(cx, cy - r * 0.72);
  ctx.lineTo(cx, cy + r * 0.28);
  ctx.moveTo(cx - r * 0.45, cy - r * 0.14);
  ctx.lineTo(cx, cy + r * 0.3);
  ctx.lineTo(cx + r * 0.45, cy - r * 0.14);
  ctx.moveTo(cx - r * 0.62, cy + r * 0.65);
  ctx.lineTo(cx + r * 0.62, cy + r * 0.65);
  ctx.stroke();
  ctx.restore();
}

function drawCloseIcon(ctx, cx, cy, size, color) {
  const d = size * 0.34;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.7;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(cx - d, cy - d);
  ctx.lineTo(cx + d, cy + d);
  ctx.moveTo(cx + d, cy - d);
  ctx.lineTo(cx - d, cy + d);
  ctx.stroke();
  ctx.restore();
}

function validBox(b) {
  return Boolean(b && Number.isFinite(b.y) && Number.isFinite(b.h) && b.h > 0);
}

function validCtrl(c) {
  return Boolean(c && Number.isFinite(c.x) && Number.isFinite(c.y) &&
    Number.isFinite(c.w) && Number.isFinite(c.h) && c.w > 0 && c.h > 0);
}

function drawHeader(ctx, snapshot, box, padX, innerW, controlsHints, hovered, compact) {
  const y = box.y;
  const h = box.h;
  const midY = y + h * 0.5;

  // Compute right-aligned button rects (prefer exact cached DOM control rects for 1:1 click hit alignment)
  const closeRect = validCtrl(controlsHints?.close)
    ? controlsHints.close
    : { x: padX + innerW - 26, y: midY - 13, w: 26, h: 26 };

  const exportLabel = snapshot.controls?.export?.label || t('perf.exportCsv');
  const exportDisabled = snapshot.controls?.export?.disabled === true;
  setFont(ctx, 11.5, 500);
  const estExportW = Math.ceil(measureWidth(ctx, exportLabel) + 34);
  const exportRect = validCtrl(controlsHints?.export)
    ? controlsHints.export
    : { x: closeRect.x - 6 - estExportW, y: midY - 13, w: estExportW, h: 26 };

  const sync = snapshot.controls?.sync;
  let syncRect = null;
  const syncVal = sync?.valueText || '—';
  const syncFullLabel = t('perf.vsyncCanvasFull', { value: syncVal });
  const syncShortLabel = t('perf.vsyncCanvasShort', { value: syncVal });
  if (sync?.visible) {
    const syncText = innerW < 390 ? syncShortLabel : syncFullLabel;
    const estSyncW = Math.ceil(measureWidth(ctx, syncText) + 18);
    syncRect = validCtrl(controlsHints?.vsync)
      ? controlsHints.vsync
      : { x: exportRect.x - 6 - estSyncW, y: midY - 13, w: estSyncW, h: 26 };
  }

  const actionsLeft = syncRect ? syncRect.x : exportRect.x;

  // Left: title + status pill
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  setFont(ctx, 13, 600);
  ctx.fillStyle = COLORS.title;
  const titleText = snapshot.title || t('perf.title');
  ctx.fillText(titleText, padX, midY);
  const titleW = measureWidth(ctx, titleText);

  const status = snapshot.status || { text: t('perf.status.waiting'), tone: '' };
  const pillX = padX + titleW + 7;
  const maxPillW = Math.max(0, actionsLeft - pillX - 6);
  if (maxPillW >= 24) {
    setFont(ctx, 11, 500);
    const pillText = fitText(ctx, status.text, maxPillW - 24);
    const pillW = Math.min(maxPillW, Math.ceil(measureWidth(ctx, pillText) + 24));
    const pillH = compact ? 20 : 21;
    const pillY = midY - pillH * 0.5;
    const tp = tonePalette(status.tone);
    fillStrokeRounded(ctx, pillX, pillY, pillW, pillH, 99, tp.pillBg, tp.pillBorder, 1);
    ctx.beginPath();
    ctx.arc(pillX + 10, midY, 3, 0, Math.PI * 2);
    ctx.fillStyle = tp.dot;
    ctx.fill();
    ctx.fillStyle = tp.pillText;
    ctx.fillText(pillText, pillX + 17, midY + 0.3);
  }

  // Right button: VSync
  if (sync?.visible && syncRect) {
    const isHover = hovered === 'vsync';
    const isOn = sync.state === 'on';
    const isPending = sync.state === 'pending';
    const bg = isOn ? COLORS.vsyncOnBg : isHover ? COLORS.btnBgHover : COLORS.btnBg;
    const border = isOn ? COLORS.vsyncOnBorder
      : isPending ? COLORS.vsyncPendingBorder
      : isHover ? COLORS.btnBorderHover : COLORS.btnBorder;
    const fg = isOn || isHover ? COLORS.btnTextHover : COLORS.btnText;
    fillStrokeRounded(ctx, syncRect.x, syncRect.y, syncRect.w, syncRect.h, 7, bg, border, 1);
    setFont(ctx, 11.5, 500);
    ctx.fillStyle = fg;
    ctx.textAlign = 'center';
    const fullLabel = (syncRect.w < 68 && measureWidth(ctx, syncFullLabel) > syncRect.w - 8)
      ? syncShortLabel
      : syncFullLabel;
    ctx.fillText(fitText(ctx, fullLabel, syncRect.w - 8), syncRect.x + syncRect.w * 0.5, syncRect.y + syncRect.h * 0.5 + 0.3);
  }

  // Right button: Export CSV
  ctx.save();
  if (exportDisabled) ctx.globalAlpha = 0.55;
  const exportHover = !exportDisabled && hovered === 'export';
  fillStrokeRounded(
    ctx,
    exportRect.x, exportRect.y, exportRect.w, exportRect.h, 7,
    exportHover ? COLORS.btnBgHover : COLORS.btnBg,
    exportHover ? COLORS.btnBorderHover : COLORS.btnBorder,
    1
  );
  const exportFg = exportHover ? COLORS.btnTextHover : COLORS.btnText;
  setFont(ctx, 11.5, 500);
  const fittedExport = fitText(ctx, exportLabel, exportRect.w - 26);
  const expTextW = measureWidth(ctx, fittedExport);
  const iconSize = 12;
  const contentW = iconSize + 5 + expTextW;
  const startX = exportRect.x + Math.max(5, (exportRect.w - contentW) * 0.5);
  const expMidY = exportRect.y + exportRect.h * 0.5;
  drawDownloadIcon(ctx, startX + iconSize * 0.5, expMidY, iconSize, exportFg);
  ctx.fillStyle = exportFg;
  ctx.textAlign = 'left';
  ctx.fillText(fittedExport, startX + iconSize + 5, expMidY + 0.3);
  ctx.restore();

  // Right button: Close (x)
  const closeHover = hovered === 'close';
  if (closeHover) {
    fillStrokeRounded(ctx, closeRect.x, closeRect.y, closeRect.w, closeRect.h, 7, COLORS.closeHoverBg, null, 0);
  }
  drawCloseIcon(
    ctx,
    closeRect.x + closeRect.w * 0.5,
    closeRect.y + closeRect.h * 0.5,
    13,
    closeHover ? COLORS.btnTextHover : COLORS.closeIcon
  );
  ctx.textAlign = 'left';
}

function drawMetaStrip(ctx, snapshot, box, padX, innerW, compact) {
  const m = snapshot.meta || {};
  const padInnerX = compact ? 7 : 8;
  const padInnerY = compact ? 4 : 5;
  const fontSize = compact ? 10.5 : 11;
  const lineH = fontSize + 5;

  fillStrokeRounded(ctx, padX, box.y, innerW, box.h, 8, COLORS.surface, COLORS.surfaceBorder, 1);

  ctx.save();
  roundedRectPath(ctx, padX + 1, box.y + 1, Math.max(0, innerW - 2), Math.max(0, box.h - 2), 7);
  ctx.clip();

  const innerLeft = padX + padInnerX;
  const innerRight = padX + innerW - padInnerX;
  const availW = Math.max(20, innerRight - innerLeft);
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';

  if (m.feedback) {
    setFont(ctx, fontSize, 550);
    ctx.fillStyle = COLORS.feedback;
    const lines = wrapLines(ctx, m.feedback, availW, 3);
    const totalH = lines.length * lineH;
    let ly = box.y + Math.max(padInnerY, (box.h - totalH) * 0.5) + lineH * 0.5;
    for (const line of lines) {
      ctx.fillText(line, innerLeft, ly);
      ly += lineH;
    }
    ctx.restore();
    return;
  }

  // Build inline chip tokens matching performance.mjs DOM order
  const items = [];
  const pushChip = (text, opts = {}) => {
    if (!text) return;
    items.push({ text, ...opts });
  };
  const pushSep = () => items.push({ text: '·', sep: true });

  pushChip(m.res?.text || '—', { strong: !m.res?.missing, missing: m.res?.missing });
  pushSep();
  pushChip(m.codec?.text || t('perf.meta.codecPlaceholder'), { missing: m.codec?.missing });
  pushSep();
  pushChip(m.hw?.text || t('perf.meta.hwPlaceholder'), { missing: m.hw?.missing });
  pushSep();
  pushChip(m.decEff?.text || t('perf.meta.decPlaceholder'), { missing: m.decEff?.missing });
  pushSep();
  pushChip(m.limit?.text || t('perf.meta.limitPlaceholder'), { missing: m.limit?.missing, tone: m.limit?.tone });
  if (m.latest?.visible && m.latest.text) pushChip(m.latest.text, { tone: m.latest.tone });
  if (m.slots?.visible && m.slots.text) pushChip(m.slots.text, { tone: m.slots.tone });
  if (m.wifi?.visible && m.wifi.text) pushChip(m.wifi.text, { pill: true, tone: m.wifi.tone });

  const rightText = m.sessionMeta?.text || t('perf.meta.sessionMetaEmpty');
  const rightMissing = m.sessionMeta?.missing === true;

  // Measure and lay out into wrapped lines
  const lines = [[]];
  let curW = 0;
  const gap = 4;

  for (const item of items) {
    setFont(ctx, item.pill ? fontSize - 0.5 : fontSize, item.strong ? 600 : item.pill ? 550 : 400);
    const textW = measureWidth(ctx, item.text);
    const w = item.pill ? textW + 12 : textW;
    if (lines[lines.length - 1].length > 0 && curW + gap + w > availW) {
      if (item.sep) continue;
      lines.push([]);
      curW = 0;
    }
    if (lines[lines.length - 1].length === 0 && item.sep) continue;
    lines[lines.length - 1].push({ ...item, w });
    curW += (lines[lines.length - 1].length > 1 ? gap : 0) + w;
  }

  // Place right-aligned sessionMeta on last line if it fits, else on a new line
  setFont(ctx, fontSize, 400);
  const rightW = measureWidth(ctx, rightText);
  let rightLineIdx = lines.length - 1;
  if (curW > 0 && curW + 8 + rightW > availW) {
    lines.push([]);
    rightLineIdx = lines.length - 1;
  }

  const totalH = lines.length * lineH;
  let ly = box.y + Math.max(padInnerY, (box.h - totalH) * 0.5) + lineH * 0.5;

  for (let li = 0; li < lines.length; li++) {
    let cx = innerLeft;
    for (const item of lines[li]) {
      if (item.pill) {
        const tp = tonePalette(item.tone);
        const ph = fontSize + 4;
        fillStrokeRounded(ctx, cx, ly - ph * 0.5, item.w, ph, 99, tp.wifiBg, tp.wifiBorder, 1);
        setFont(ctx, fontSize - 0.5, 550);
        ctx.fillStyle = tp.wifiText;
        ctx.fillText(item.text, cx + 6, ly + 0.3);
      } else {
        setFont(ctx, fontSize, item.strong ? 600 : item.tone === 'warn' ? 500 : 400);
        ctx.fillStyle = item.sep ? COLORS.chipSep
          : item.missing ? COLORS.missing
          : item.strong ? COLORS.chipStrong
          : item.tone ? tonePalette(item.tone).chipText
          : COLORS.chip;
        ctx.fillText(item.text, cx, ly + 0.3);
      }
      cx += item.w + gap;
    }
    if (li === rightLineIdx) {
      setFont(ctx, fontSize, 400);
      ctx.fillStyle = rightMissing ? COLORS.missing : COLORS.metaRight;
      ctx.textAlign = 'right';
      ctx.fillText(fitText(ctx, rightText, availW), innerRight, ly + 0.3);
      ctx.textAlign = 'left';
    }
    ly += lineH;
  }

  ctx.restore();
}

const WIFI_HINT_MAX_LINES = 5;

function measureWifiHintHeight(ctx, hint, innerW, compact) {
  const px = compact ? 7 : 8;
  const py = compact ? 5 : 6;
  const availW = Math.max(20, innerW - px * 2);
  let h = py * 2;
  if (hint?.title) {
    h += compact ? 15 : 16;
  }
  if (hint?.detail) {
    setFont(ctx, compact ? 10.5 : 11, 400);
    const lines = wrapLines(ctx, hint.detail, availW, WIFI_HINT_MAX_LINES);
    h += lines.length * (compact ? 14 : 15);
  }
  return Math.max(compact ? 36 : 40, h);
}

function drawWifiHint(ctx, hint, box, padX, innerW, compact) {
  const tp = hint.severity === 'warn' ? COLORS.tones.warn : COLORS.tones.info;
  fillStrokeRounded(ctx, padX, box.y, innerW, box.h, 8, tp.hintBg, tp.hintBorder, 1);

  ctx.save();
  roundedRectPath(ctx, padX + 1, box.y + 1, Math.max(0, innerW - 2), Math.max(0, box.h - 2), 7);
  ctx.clip();

  const px = compact ? 7 : 8;
  const py = compact ? 5 : 6;
  const availW = Math.max(20, innerW - px * 2);
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';

  let cy = box.y + py;
  if (hint.title) {
    setFont(ctx, compact ? 11 : 11.5, 600);
    ctx.fillStyle = tp.hintTitle;
    ctx.fillText(fitText(ctx, hint.title, availW), padX + px, cy);
    cy += compact ? 15 : 16;
  }
  if (hint.detail) {
    setFont(ctx, compact ? 10.5 : 11, 400);
    ctx.fillStyle = tp.hintDetail;
    const lines = wrapLines(ctx, hint.detail, availW, WIFI_HINT_MAX_LINES);
    const lh = compact ? 14 : 15;
    for (const line of lines) {
      ctx.fillText(line, padX + px, cy);
      cy += lh;
    }
  }
  ctx.restore();
}

function drawKpis(ctx, kpis, box, padX, innerW, compact) {
  const count = kpis.length || 4;
  const gap = 6;
  const cardW = (innerW - gap * (count - 1)) / count;
  const valSize = compact ? 14 : 15;

  for (let i = 0; i < count; i++) {
    const kpi = kpis[i];
    if (!kpi) continue;
    const x = padX + i * (cardW + gap);
    const tp = kpi.tone ? tonePalette(kpi.tone) : null;
    fillStrokeRounded(
      ctx, x, box.y, cardW, box.h, 8,
      tp?.cardBg || COLORS.surface,
      tp?.cardBorder || COLORS.surfaceBorder,
      1
    );

    const px = 6;
    const availW = Math.max(10, cardW - px * 2);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';

    // Label
    setFont(ctx, 10.5, 400);
    ctx.fillStyle = COLORS.label;
    ctx.fillText(fitText(ctx, kpi.label, availW), x + px, box.y + 5);

    // Value + Unit
    const valY = box.y + Math.min(20, box.h * 0.34);
    setFont(ctx, valSize, kpi.missing ? 500 : 650);
    ctx.fillStyle = kpi.missing ? COLORS.missing : (tp?.cardVal || COLORS.value);
    const unitText = kpi.unit || '';
    setFont(ctx, 10.5, 500);
    const unitW = unitText ? measureWidth(ctx, unitText) + 3 : 0;
    setFont(ctx, valSize, kpi.missing ? 500 : 650);
    const fittedVal = fitText(ctx, kpi.val, Math.max(12, availW - unitW));
    ctx.fillText(fittedVal, x + px, valY);
    if (unitText) {
      const valW = measureWidth(ctx, fittedVal);
      setFont(ctx, 10.5, 500);
      ctx.fillStyle = COLORS.cellLabel;
      ctx.fillText(unitText, x + px + valW + 3, valY + (valSize - 10.5) * 0.72);
    }

    // Sub
    setFont(ctx, 10.5, 400);
    ctx.fillStyle = kpi.subMissing ? COLORS.missing : COLORS.sub;
    ctx.fillText(fitText(ctx, kpi.sub, availW), x + px, box.y + box.h - 15);
  }
}

function drawSingleChart(ctx, chart, x, y, w, h) {
  const headH = 14;
  ctx.textBaseline = 'middle';

  // Header: title on left, legend swatches + values on right
  ctx.textAlign = 'left';
  setFont(ctx, 10.5, 550);
  ctx.fillStyle = COLORS.legendTitle;
  ctx.fillText(chart.title, x, y + headH * 0.5);

  const series = chart.series || [];
  let rx = x + w;
  ctx.textAlign = 'right';
  setFont(ctx, 10.5, 400);
  for (let i = series.length - 1; i >= 0; i--) {
    const item = series[i];
    const txt = item.legendText || `${item.label} —`;
    const tw = measureWidth(ctx, txt);
    ctx.fillStyle = item.missing ? COLORS.missing : COLORS.legendText;
    ctx.fillText(txt, rx, y + headH * 0.5);
    rx -= tw + 3;
    // Swatch line
    ctx.fillStyle = item.color;
    ctx.fillRect(rx - 8, y + headH * 0.5 - 1, 8, 2);
    rx -= 8 + 7;
  }
  ctx.textAlign = 'left';

  // Plot geometry
  const plotY = y + headH + 2;
  const plotH = Math.max(18, h - headH - 2);
  const padTop = 4;
  const padBot = 4;
  const plotLeft = x + 28;
  const plotRight = x + w - 4;
  const plotW = Math.max(10, plotRight - plotLeft);
  const innerH = Math.max(10, plotH - padTop - padBot);
  const yTop = plotY + padTop;
  const yMid = yTop + innerH * 0.5;
  const yBot = yTop + innerH;

  // Gridlines
  ctx.save();
  ctx.strokeStyle = COLORS.chartGrid;
  ctx.lineWidth = 1;
  ctx.setLineDash([]);
  for (const gy of [yTop, yMid, yBot]) {
    const snapped = Math.round(gy) + 0.5;
    ctx.beginPath();
    ctx.moveTo(plotLeft, snapped);
    ctx.lineTo(plotRight, snapped);
    ctx.stroke();
  }

  const xs = chart.xs || [];
  const yMax = chart.yMax > 0 ? chart.yMax : 60;
  let hasAny = false;
  const dots = [];

  for (const item of series) {
    const vals = item.values || [];
    const segments = [];
    let seg = [];
    let latest = null;
    for (let i = 0; i < vals.length; i++) {
      const v = vals[i];
      if (v == null || !Number.isFinite(v)) {
        if (seg.length) { segments.push(seg); seg = []; }
        continue;
      }
      const normX = xs.length > i ? xs[i] : 1;
      const clamped = Math.max(0, Math.min(yMax, v));
      const pt = {
        x: plotLeft + normX * plotW,
        y: yBot - (clamped / yMax) * innerH
      };
      seg.push(pt);
      latest = pt;
    }
    if (seg.length) segments.push(seg);

    for (const s of segments) {
      hasAny = true;
      if (s.length === 1) {
        dots.push({ x: s[0].x, y: s[0].y, color: item.color, r: 2.1 });
        continue;
      }
      if (item.key === chart.areaKey && item.areaTop && item.areaBot) {
        const grad = ctx.createLinearGradient(0, yTop, 0, yBot);
        grad.addColorStop(0, item.areaTop);
        grad.addColorStop(1, item.areaBot);
        ctx.beginPath();
        ctx.moveTo(s[0].x, yBot);
        for (const pt of s) ctx.lineTo(pt.x, pt.y);
        ctx.lineTo(s[s.length - 1].x, yBot);
        ctx.closePath();
        ctx.fillStyle = grad;
        ctx.fill();
      }
      ctx.beginPath();
      ctx.moveTo(s[0].x, s[0].y);
      for (let j = 1; j < s.length; j++) ctx.lineTo(s[j].x, s[j].y);
      ctx.strokeStyle = item.color;
      ctx.lineWidth = item.width || 1.5;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.setLineDash(item.dash || []);
      ctx.stroke();
    }
    if (latest) {
      dots.push({ x: latest.x, y: latest.y, color: item.color, r: 2.2 });
    }
  }

  ctx.setLineDash([]);
  for (const d of dots) {
    ctx.beginPath();
    ctx.arc(d.x, d.y, d.r, 0, Math.PI * 2);
    ctx.fillStyle = d.color;
    ctx.fill();
  }

  // Axis labels
  setFont(ctx, 9, 400, true);
  ctx.fillStyle = COLORS.axis;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  if (hasAny) {
    ctx.fillText(String(yMax), x + 1, yTop);
    ctx.fillText(String(Math.round(yMax / 2)), x + 1, yMid);
  } else {
    ctx.fillText('—', x + 1, yTop);
    setFont(ctx, 10, 400);
    ctx.fillStyle = COLORS.chartEmpty;
    ctx.textAlign = 'center';
    ctx.fillText(chart.emptyLabel || '', plotLeft + plotW * 0.5, yMid);
    ctx.textAlign = 'left';
    setFont(ctx, 9, 400, true);
    ctx.fillStyle = COLORS.axis;
  }
  ctx.fillText('0', x + 1, yBot);
  ctx.restore();
}

function drawCharts(ctx, charts, box, padX, innerW, compact) {
  fillStrokeRounded(ctx, padX, box.y, innerW, box.h, 9, COLORS.chartBg, COLORS.chartBorder, 1);
  const px = 7;
  const py = compact ? 5 : 4;
  const footH = 16;
  const gap = compact ? 4 : 6;
  const chartW = Math.max(40, innerW - px * 2);
  const availH = Math.max(40, box.h - py * 2 - footH - gap * 2);
  const eachH = availH * 0.5;

  drawSingleChart(ctx, charts.fps, padX + px, box.y + py, chartW, eachH);
  drawSingleChart(ctx, charts.latency, padX + px, box.y + py + eachH + gap, chartW, eachH);

  // Footer
  const footY = box.y + box.h - footH - 2;
  ctx.beginPath();
  ctx.moveTo(padX + px, Math.round(footY) + 0.5);
  ctx.lineTo(padX + innerW - px, Math.round(footY) + 0.5);
  ctx.strokeStyle = COLORS.chartDivider;
  ctx.lineWidth = 1;
  ctx.stroke();

  const textY = footY + footH * 0.5 + 1;
  ctx.textBaseline = 'middle';
  setFont(ctx, 10, 400);
  ctx.textAlign = 'left';
  ctx.fillStyle = COLORS.chartFoot;
  const winText = charts.windowText || '';
  ctx.fillText(fitText(ctx, winText, chartW * 0.45), padX + px, textY);

  ctx.textAlign = 'right';
  ctx.fillStyle = charts.noteTone === 'warn' ? COLORS.chartFootWarn : COLORS.chartFoot;
  ctx.fillText(fitText(ctx, charts.noteText || '', chartW * 0.62), padX + innerW - px, textY);
  ctx.textAlign = 'left';
}

function drawSectionHead(ctx, title, rightText, x, y, w, h) {
  ctx.textBaseline = 'middle';
  const midY = y + h * 0.5;
  setFont(ctx, 10.5, 600);
  ctx.fillStyle = COLORS.sectionTitle;
  ctx.textAlign = 'left';
  ctx.fillText(title, x, midY);
  const titleW = measureWidth(ctx, title);
  if (rightText) {
    setFont(ctx, 10.5, 400);
    ctx.fillStyle = COLORS.sectionSub;
    ctx.textAlign = 'right';
    ctx.fillText(fitText(ctx, rightText, Math.max(20, w - titleW - 8)), x + w, midY);
    ctx.textAlign = 'left';
  }
}

function drawPipeline(ctx, pipe, box, padX, innerW, compact) {
  const headH = 16;
  drawSectionHead(ctx, pipe.title || t('perf.pipeline.title'), pipe.targetText || '', padX, box.y, innerW, headH);
  const gridY = box.y + headH + 2;
  const cellH = Math.max(26, box.h - headH - 2);
  const items = pipe.stages || [];
  const count = items.length || 6;
  const gap = 4;
  const cellW = (innerW - gap * (count - 1)) / count;

  for (let i = 0; i < count; i++) {
    const item = items[i];
    if (!item) continue;
    const x = padX + i * (cellW + gap);
    const tp = item.tone ? tonePalette(item.tone) : null;
    fillStrokeRounded(
      ctx, x, gridY, cellW, cellH, 7,
      tp?.cardBg || COLORS.cell,
      tp?.cardBorder || COLORS.cellBorder,
      1
    );
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const cx = x + cellW * 0.5;
    setFont(ctx, 10, 400);
    ctx.fillStyle = COLORS.cellLabel;
    ctx.fillText(fitText(ctx, item.label, cellW - 6), cx, gridY + 4);

    setFont(ctx, compact ? 11.5 : 12, item.missing ? 500 : 600);
    ctx.fillStyle = item.missing ? COLORS.missing : (tp?.cardVal || COLORS.cellVal);
    ctx.fillText(fitText(ctx, item.val, cellW - 6), cx, gridY + Math.min(18, cellH * 0.48));
  }
  ctx.textAlign = 'left';
}

function drawGridSection(ctx, { title, subtitle, cells }, box, padX, innerW, compact) {
  const headH = title ? 16 : 0;
  if (title) drawSectionHead(ctx, title, subtitle || '', padX, box.y, innerW, headH);
  const gridY = box.y + (title ? headH + 2 : 0);
  const gridH = Math.max(24, box.h - (title ? headH + 2 : 0));
  drawFourColGrid(ctx, cells, padX, gridY, innerW, gridH, compact);
}

function drawFourColGrid(ctx, cells, x0, y0, w, h, compact) {
  const list = cells || [];
  if (!list.length) return;
  const cols = 4;
  const rows = Math.ceil(list.length / cols);
  const gap = 5;
  const cellW = (w - gap * (cols - 1)) / cols;
  const cellH = Math.max(24, (h - gap * (rows - 1)) / rows);
  const px = compact ? 6 : 7;

  for (let i = 0; i < list.length; i++) {
    const cell = list[i];
    const col = i % cols;
    const row = Math.floor(i / cols);
    const x = x0 + col * (cellW + gap);
    const y = y0 + row * (cellH + gap);
    const tp = cell.tone ? tonePalette(cell.tone) : null;

    fillStrokeRounded(
      ctx, x, y, cellW, cellH, 7,
      tp?.cardBg || COLORS.cell,
      tp?.cardBorder || COLORS.cellBorder,
      1
    );

    const availW = Math.max(10, cellW - px * 2);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';

    setFont(ctx, 10, 400);
    ctx.fillStyle = COLORS.cellLabel;
    ctx.fillText(fitText(ctx, cell.label, availW), x + px, y + 4);

    setFont(ctx, compact ? 11.5 : 12, cell.missing ? 500 : 600);
    ctx.fillStyle = cell.missing ? COLORS.missing : (tp?.cardVal || COLORS.cellVal);
    const valY = cell.sub != null ? y + Math.min(18, cellH * 0.34) : y + Math.min(18, cellH * 0.47);
    ctx.fillText(fitText(ctx, cell.val, availW), x + px, valY);

    if (cell.sub != null) {
      setFont(ctx, 9.5, 400);
      ctx.fillStyle = cell.subMissing ? COLORS.missing : COLORS.cellSub;
      ctx.fillText(fitText(ctx, cell.sub, availW), x + px, y + cellH - 13);
    }
  }
}

function drawFlow(ctx, flow, box, padX, innerW, summaryHint, hovered, compact) {
  const sumRect = validCtrl(summaryHint)
    ? summaryHint
    : { x: padX, y: box.y, w: innerW, h: 22 };

  if (hovered === 'flow') {
    fillStrokeRounded(ctx, sumRect.x - 2, sumRect.y, sumRect.w + 4, sumRect.h, 6, 'rgba(255, 255, 255, 0.06)', null, 0);
  }

  // Disclosure triangle + summary label
  const midY = sumRect.y + sumRect.h * 0.5;
  ctx.save();
  ctx.fillStyle = flow.open ? COLORS.flowOpen : COLORS.flowText;
  ctx.beginPath();
  if (flow.open) {
    ctx.moveTo(sumRect.x + 3, midY - 2.5);
    ctx.lineTo(sumRect.x + 10, midY - 2.5);
    ctx.lineTo(sumRect.x + 6.5, midY + 3);
  } else {
    ctx.moveTo(sumRect.x + 4, midY - 3.5);
    ctx.lineTo(sumRect.x + 9.5, midY);
    ctx.lineTo(sumRect.x + 4, midY + 3.5);
  }
  ctx.closePath();
  ctx.fill();
  ctx.restore();

  setFont(ctx, 11, flow.open ? 550 : 400);
  ctx.fillStyle = flow.open ? COLORS.flowOpen : COLORS.flowText;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(fitText(ctx, flow.summaryText || t('perf.flow.summary'), sumRect.w - 16), sumRect.x + 14, midY + 0.3);

  if (flow.open && flow.cells?.length) {
    const gridY = sumRect.y + sumRect.h + 4;
    const gridH = Math.max(40, box.y + box.h - gridY);
    drawFourColGrid(ctx, flow.cells, padX, gridY, innerW, gridH, compact);
  }
}

function computeDefaultLayout(snapshot, dipW, compact, wifiHintH) {
  const padX = compact ? 9 : 10;
  const padY = compact ? 7 : 8;
  const gap = compact ? 5 : 6;
  let y = padY;
  const sections = {};
  const add = (key, h) => {
    sections[key] = { y, h };
    y += h + gap;
  };

  add('head', compact ? 24 : 28);
  const metaExtra = (snapshot.meta?.wifi?.visible || snapshot.meta?.latest?.visible || snapshot.meta?.slots?.visible) ? 14 : 0;
  add('meta', (compact ? 24 : 28) + metaExtra);
  if (snapshot.wifiHint?.visible) {
    add('wifiHint', Number.isFinite(wifiHintH) && wifiHintH > 0 ? wifiHintH : (compact ? 44 : 48));
  }
  add('kpis', compact ? 52 : 56);
  add('charts', compact ? 128 : 144);
  add('pipeline', compact ? 54 : 58);

  const delayRows = Math.max(1, Math.ceil((snapshot.delays?.cells?.length || 1) / 4));
  const rowH = compact ? 36 : 39;
  add('delays', 18 + delayRows * rowH + (delayRows - 1) * 5);

  if (snapshot.visibleAge?.visible) add('visibleAge', 18 + rowH);
  add('health', compact ? 48 : 52);

  if (snapshot.flow?.visible) {
    const flowRows = snapshot.flow.open ? Math.ceil((snapshot.flow.cells?.length || 0) / 4) : 0;
    const flowH = 22 + (flowRows > 0 ? 4 + flowRows * rowH + (flowRows - 1) * 5 : 0);
    add('flow', flowH);
  }

  return {
    padX,
    sections,
    contentHeight: y - gap + padY,
    controls: null
  };
}

/**
 * Create an unattached CPU 2D <canvas> HUD renderer.
 * Reuses one offscreen canvas (never attached to the DOM) with willReadFrequently: true.
 */
export function createHudCanvasRenderer({ createCanvas } = {}) {
  let canvas = null;
  let ctx = null;
  let supported = null;

  function ensureContext() {
    if (ctx) return ctx;
    if (supported === false) return null;
    try {
      const el = createCanvas
        ? createCanvas()
        : (typeof document !== 'undefined' && typeof document.createElement === 'function'
          ? document.createElement('canvas')
          : null);
      if (!el || typeof el.getContext !== 'function') {
        supported = false;
        return null;
      }
      const nextCtx = el.getContext('2d', { alpha: true, willReadFrequently: true });
      if (!nextCtx || typeof nextCtx.getImageData !== 'function') {
        supported = false;
        return null;
      }
      canvas = el;
      ctx = nextCtx;
      supported = true;
      return ctx;
    } catch {
      supported = false;
      return null;
    }
  }

  function isSupported() {
    return ensureContext() !== null;
  }

  function render(snapshot, { rect, dpr = 1, scrollTop = 0, layoutHints = null, hovered = null } = {}) {
    if (!snapshot || !Array.isArray(rect) || rect.length !== 4) return null;
    const [rx, ry, dipW, dipH] = rect;
    const dims = computeHudCanvasSize(dipW, dipH, dpr);
    if (!dims) return null;
    const c = ensureContext();
    if (!c) return null;

    if (canvas.width !== dims.width) canvas.width = dims.width;
    if (canvas.height !== dims.height) canvas.height = dims.height;

    const compact = dipW <= 420 || dipH <= 600;
    const gap = compact ? 5 : 6;
    const padX = Number.isFinite(layoutHints?.padX) ? layoutHints.padX : (compact ? 9 : 10);
    const innerW = Math.max(20, dipW - padX * 2);

    c.save();
    c.setTransform(dims.scaleX, 0, 0, dims.scaleY, 0, 0);

    const wantWifiHint = Boolean(snapshot.wifiHint?.visible);
    const measuredWifiH = wantWifiHint ? measureWifiHintHeight(c, snapshot.wifiHint, innerW, compact) : 0;
    const fallback = computeDefaultLayout(snapshot, dipW, compact, measuredWifiH);
    const sec = layoutHints?.sections || {};
    const headBox = validBox(sec.head) ? sec.head : fallback.sections.head;
    const metaBox = validBox(sec.meta) ? sec.meta : fallback.sections.meta;

    // Resolve wifiHint box and vertical offset for DOM-measured sections below it so
    // wifiHint can appear, disappear, or grow purely on CPU canvas with zero DOM writes
    // and zero media.layout() / CATransaction calls during fullscreen Direct-to-Display.
    const hintedWifiBox = validBox(sec.wifiHint) ? sec.wifiHint : null;
    let wifiBox = null;
    let belowShiftY = 0;
    if (wantWifiHint) {
      if (hintedWifiBox) {
        const h = Math.max(hintedWifiBox.h, measuredWifiH);
        wifiBox = h > hintedWifiBox.h ? { y: hintedWifiBox.y, h } : hintedWifiBox;
        belowShiftY = wifiBox.h - hintedWifiBox.h;
      } else {
        const y = metaBox ? metaBox.y + metaBox.h + gap : fallback.sections.wifiHint.y;
        wifiBox = { y, h: measuredWifiH };
        if (validBox(sec.kpis)) {
          belowShiftY = (wifiBox.y + wifiBox.h + gap) - sec.kpis.y;
        }
      }
    } else if (hintedWifiBox) {
      if (validBox(sec.kpis) && metaBox) {
        belowShiftY = (metaBox.y + metaBox.h + gap) - sec.kpis.y;
      } else {
        belowShiftY = -(hintedWifiBox.h + gap);
      }
    }

    const boxOfBelow = key => {
      if (validBox(sec[key])) {
        return belowShiftY ? { y: sec[key].y + belowShiftY, h: sec[key].h } : sec[key];
      }
      return fallback.sections[key];
    };
    const flowSummaryHint = validCtrl(layoutHints?.controls?.flowSummary)
      ? (belowShiftY
        ? { ...layoutHints.controls.flowSummary, y: layoutHints.controls.flowSummary.y + belowShiftY }
        : layoutHints.controls.flowSummary)
      : null;

    const contentH = Number.isFinite(layoutHints?.scrollHeight) && layoutHints.scrollHeight > 0
      ? Math.max(0, layoutHints.scrollHeight + belowShiftY)
      : fallback.contentHeight;
    const maxScroll = Math.max(0, contentH - dipH);
    const scroll = Number.isFinite(scrollTop) ? Math.max(0, Math.min(maxScroll, scrollTop)) : 0;

    // Opaque card backdrop so Shader.h's 13pt rounded-box SDF handles corner AA with zero edge fringe.
    c.fillStyle = COLORS.bg;
    c.fillRect(0, 0, dipW, dipH);

    // Subtle inset top highlight
    c.fillStyle = COLORS.topHighlight;
    c.fillRect(1, 1, Math.max(0, dipW - 2), 1);

    // Scrollable inner content
    c.save();
    c.beginPath();
    c.rect(0, 1, dipW, Math.max(0, dipH - 2));
    c.clip();
    if (scroll > 0) c.translate(0, -scroll);

    drawHeader(c, snapshot, headBox, padX, innerW, layoutHints?.controls, hovered, compact);
    drawMetaStrip(c, snapshot, metaBox, padX, innerW, compact);
    if (wantWifiHint && wifiBox) {
      drawWifiHint(c, snapshot.wifiHint, wifiBox, padX, innerW, compact);
    }
    drawKpis(c, snapshot.kpis || [], boxOfBelow('kpis'), padX, innerW, compact);
    drawCharts(c, snapshot.charts || { fps: {}, latency: {} }, boxOfBelow('charts'), padX, innerW, compact);
    drawPipeline(c, snapshot.pipeline || {}, boxOfBelow('pipeline'), padX, innerW, compact);
    drawGridSection(c, {
      title: snapshot.delays?.title || t('perf.delays.title'),
      subtitle: snapshot.delays?.subtitle || t('perf.delays.subtitle'),
      cells: snapshot.delays?.cells || []
    }, boxOfBelow('delays'), padX, innerW, compact);

    if (snapshot.visibleAge?.visible && boxOfBelow('visibleAge')) {
      drawGridSection(c, {
        title: snapshot.visibleAge.title || t('perf.visible.title'),
        subtitle: snapshot.visibleAge.subtitle || t('perf.visible.subtitle'),
        cells: snapshot.visibleAge.cells || []
      }, boxOfBelow('visibleAge'), padX, innerW, compact);
    }

    drawGridSection(c, {
      title: '',
      subtitle: '',
      cells: snapshot.health || []
    }, boxOfBelow('health'), padX, innerW, compact);

    if (snapshot.flow?.visible && boxOfBelow('flow')) {
      drawFlow(c, snapshot.flow, boxOfBelow('flow'), padX, innerW, flowSummaryHint, hovered, compact);
    }
    c.restore();

    // Optional scrollbar thumb when content overflows viewport
    if (maxScroll > 2 && contentH > 0) {
      const trackTop = 10;
      const trackH = Math.max(20, dipH - 20);
      const thumbH = Math.max(24, Math.min(trackH, (dipH / contentH) * trackH));
      const thumbY = trackTop + (scroll / maxScroll) * (trackH - thumbH);
      fillStrokeRounded(c, dipW - 6, thumbY, 4, thumbH, 99, COLORS.scrollbar, null, 0);
    }

    // Crisp outer 1px rounded border matching .perf-hud (13pt radius matches Shader.h SDF)
    fillStrokeRounded(c, 0, 0, dipW, dipH, 13, null, COLORS.border, 1);
    c.restore();

    const imageData = c.getImageData(0, 0, dims.width, dims.height);
    if (!imageData || !imageData.data || imageData.data.byteLength !== dims.width * dims.height * 4) {
      return null;
    }
    const bitmap = rgbaToBgraInPlace(imageData.data);
    return {
      bitmap,
      width: dims.width,
      height: dims.height,
      rect: [rx, ry, dipW, dipH],
      dpr: dims.dpr
    };
  }

  function destroy() {
    if (canvas) {
      try {
        canvas.width = 0;
        canvas.height = 0;
      } catch { /* Ignore cleanup errors on mocked canvases. */ }
    }
    canvas = null;
    ctx = null;
    supported = null;
  }

  return {
    isSupported,
    render,
    destroy
  };
}
