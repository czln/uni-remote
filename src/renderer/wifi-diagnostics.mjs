import '../shared/i18n-perf.mjs';
import { t } from '../shared/i18n.mjs';

const WARMUP_MAX_ELAPSED_MS = 2500;
const WINDOW_SIZE = 8;
const FULL_SCAN_WINDOW = 4;
const AWDL_WINDOW = 6;
const AWDL_MIN_SPIKES = 3;

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function maxNum(a, b) {
  const na = num(a);
  const nb = num(b);
  if (na == null) return nb;
  if (nb == null) return na;
  return na >= nb ? na : nb;
}

function isIdleSample(sample) {
  if (sample._framesUnchanged === true) return true;
  const fps = num(sample.fps);
  const presentFps = num(sample.presentFps);
  return fps === 0 && (presentFps == null || presentFps === 0);
}

function formatWifiChip(wifiInfo) {
  if (!wifiInfo || typeof wifiInfo !== 'object' || wifiInfo.connected !== true) return '';
  const band = typeof wifiInfo.band === 'string' && wifiInfo.band ? wifiInfo.band : '';
  const channel = num(wifiInfo.channel);
  if (!band || channel == null) return '';
  const widthMHz = num(wifiInfo.widthMHz);
  return widthMHz ? `${band} Ch${channel} · ${widthMHz}MHz` : `${band} Ch${channel}`;
}

function regionLabel(wifiInfo) {
  const code = wifiInfo?.countryCode ||
    (wifiInfo?.region && wifiInfo.region !== 'DEFAULT' ? wifiInfo.region : null);
  return code ? t('perf.wifi.regionCode', { code }) : t('perf.wifi.regionCurrent');
}

function channelGuidance(wifiInfo) {
  const recChannel = num(wifiInfo?.recommendedChannel);
  const recWidth = num(wifiInfo?.recommendedWidthMHz) ?? 80;
  if (recChannel != null) {
    return t('perf.wifi.channelGuidanceExact', { channel: recChannel, width: recWidth });
  }
  return t('perf.wifi.channelGuidanceDefault');
}

function selectSteadyWindow(samples) {
  if (!Array.isArray(samples) || samples.length === 0) return [];
  const valid = samples.filter(s => s && typeof s === 'object');
  if (valid.length === 0) return [];
  const firstElapsed = num(valid[0].elapsedMs);
  const skipWarmup = valid.length > 2 && firstElapsed != null && firstElapsed <= WARMUP_MAX_ELAPSED_MS;
  return (skipWarmup ? valid.slice(1) : valid).slice(-WINDOW_SIZE);
}

export function evaluateWifiDiagnostics(samples, wifiInfo, { platform } = {}) {
  if (platform && platform !== 'darwin') {
    return {
      kind: 'none',
      severity: 'none',
      warnBadge: false,
      chipText: '',
      chipState: '',
      title: '',
      detail: ''
    };
  }
  const info = wifiInfo && typeof wifiInfo === 'object' ? wifiInfo : null;
  const chipText = formatWifiChip(info);
  const steady = selectSteadyWindow(samples);

  // 1. Full-channel Wi-Fi scan detection (macOS Location Services "Networking & Wireless")
  const scanWindow = steady.slice(-FULL_SCAN_WINDOW);
  let scanPeakMs = null;
  for (const s of scanWindow) {
    if (isIdleSample(s)) continue;
    const baseRtt = num(s.rttP50Ms) ?? num(s.rtt);
    if (baseRtt == null || baseRtt >= 20) continue;
    const peak = maxNum(s.videoRttMaxMs, s.mediaAckP95Ms);
    if (peak != null && peak >= 200 && (scanPeakMs == null || peak > scanPeakMs)) {
      scanPeakMs = peak;
    }
  }
  if (scanPeakMs != null) {
    return {
      kind: 'full_scan',
      severity: 'warn',
      warnBadge: true,
      chipText,
      chipState: chipText ? 'warn' : '',
      title: t('perf.wifi.fullScan.title'),
      detail: t('perf.wifi.fullScan.detail', { peakMs: Math.round(scanPeakMs) })
    };
  }

  // 2. Periodic AWDL off-channel radio switching detection
  const awdlStart = Math.max(0, steady.length - AWDL_WINDOW);
  let awdlSpikes = 0;
  for (let i = awdlStart; i < steady.length; i++) {
    const s = steady[i];
    if (isIdleSample(s)) continue;
    const baseRtt = num(s.rttP50Ms) ?? num(s.rtt);
    if (baseRtt == null || baseRtt >= 18) continue;
    const ack = num(s.mediaAckP95Ms);
    const transit = num(s.transitP95Ms);
    const freeze = num(s.freezeMaxMs);
    const strongNetworkTail = (ack != null && ack >= 45) || (transit != null && transit >= 40);
    const currentRtt = num(s.rtt);
    const videoRttMax = num(s.videoRttMaxMs);
    const prev = i > 0 ? steady[i - 1] : null;
    const retransmits = num(s.tcpRetransmits);
    const prevRetransmits = prev ? num(prev.tcpRetransmits) : null;
    const newRetransmit = retransmits != null && retransmits > 0 &&
      (prevRetransmits == null || retransmits > prevRetransmits);
    const motionFps = maxNum(s.fps, s.presentFps);
    const activeMotion = motionFps == null || motionFps >= 10;
    const hasNetworkEvidence =
      (ack != null && ack >= 25) ||
      (transit != null && transit >= 20) ||
      (currentRtt != null && currentRtt >= 20) ||
      (videoRttMax != null && videoRttMax >= 30) ||
      newRetransmit;
    if (strongNetworkTail || (freeze != null && freeze >= 65 && activeMotion && hasNetworkEvidence)) {
      awdlSpikes++;
    }
  }

  if (awdlSpikes >= AWDL_MIN_SPIKES) {
    const recChannel = num(info?.recommendedChannel) ?? 149;
    const recWidth = num(info?.recommendedWidthMHz) ?? 80;
    const widthNote = num(info?.widthMHz) ? t('perf.wifi.widthNote', { width: info.widthMHz }) : '';

    if (info?.status === 'off_channel' && num(info.channel) != null) {
      return {
        kind: 'awdl_active',
        severity: 'warn',
        warnBadge: true,
        chipText,
        chipState: chipText ? 'warn' : '',
        title: t('perf.wifi.awdlOffChannel.title', { channel: info.channel }),
        detail: t('perf.wifi.awdlOffChannel.detail', {
          channel: info.channel,
          widthNote,
          region: regionLabel(info),
          recChannel,
          recWidth
        })
      };
    }

    if (info?.status === 'band_24' && num(info.channel) != null) {
      return {
        kind: 'awdl_active',
        severity: 'warn',
        warnBadge: true,
        chipText,
        chipState: chipText ? 'warn' : '',
        title: t('perf.wifi.awdlBand24.title', { channel: info.channel }),
        detail: t('perf.wifi.awdlBand24.detail', {
          channel: info.channel,
          widthNote,
          recChannel,
          recWidth
        })
      };
    }

    if (info?.status === 'optimal' && num(info.channel) != null) {
      return {
        kind: 'awdl_active',
        severity: 'warn',
        warnBadge: true,
        chipText,
        chipState: chipText ? 'warn' : '',
        title: t('perf.wifi.awdlOptimalRemote.title'),
        detail: t('perf.wifi.awdlOptimalRemote.detail', {
          channel: info.channel,
          widthNote,
          recChannel,
          recWidth
        })
      };
    }

    return {
      kind: 'awdl_active',
      severity: 'warn',
      warnBadge: true,
      chipText,
      chipState: chipText ? 'warn' : '',
      title: t('perf.wifi.awdlOptimalRemote.title'),
      detail: t('perf.wifi.awdlGeneric.detail', { guidance: channelGuidance(info) })
    };
  }

  // 3. Calm channel / band advisory (inside #perf-hud only; no toolbar badge)
  if (info?.status === 'off_channel' && num(info.channel) != null) {
    const recChannel = num(info.recommendedChannel) ?? 149;
    const recWidth = num(info.recommendedWidthMHz) ?? 80;
    const widthNote = num(info.widthMHz) ? t('perf.wifi.widthNote', { width: info.widthMHz }) : '';
    return {
      kind: 'channel_advisory',
      severity: 'info',
      warnBadge: false,
      chipText,
      chipState: chipText ? 'info' : '',
      title: t('perf.wifi.advisoryOffChannel.title', { channel: info.channel }),
      detail: t('perf.wifi.advisoryOffChannel.detail', {
        channel: info.channel,
        widthNote,
        region: regionLabel(info),
        recChannel,
        recWidth
      })
    };
  }

  if (info?.status === 'band_24' && num(info.channel) != null) {
    const recChannel = num(info.recommendedChannel) ?? 149;
    const recWidth = num(info.recommendedWidthMHz) ?? 80;
    return {
      kind: 'channel_advisory',
      severity: 'info',
      warnBadge: false,
      chipText,
      chipState: chipText ? 'info' : '',
      title: t('perf.wifi.advisoryBand24.title', { channel: info.channel }),
      detail: t('perf.wifi.advisoryBand24.detail', { recChannel, recWidth })
    };
  }

  // 4. Optimal AWDL channel and steady stream
  if (info?.status === 'optimal') {
    return {
      kind: 'optimal',
      severity: 'ok',
      warnBadge: false,
      chipText,
      chipState: chipText ? 'ok' : '',
      title: '',
      detail: ''
    };
  }

  // 5. No advisory (wired, unknown, or 6 GHz steady)
  return {
    kind: 'none',
    severity: 'none',
    warnBadge: false,
    chipText,
    chipState: chipText ? 'ok' : '',
    title: '',
    detail: ''
  };
}
