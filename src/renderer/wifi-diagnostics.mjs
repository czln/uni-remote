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
  return code ? `${code} 区` : '当前区域';
}

function channelGuidance(wifiInfo) {
  const recChannel = num(wifiInfo?.recommendedChannel);
  const recWidth = num(wifiInfo?.recommendedWidthMHz) ?? 80;
  if (recChannel != null) {
    return `信道 ${recChannel}（${recWidth} MHz）`;
  }
  return '信道 149（80 MHz，欧洲区为 44）';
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
      title: '检测到 Wi-Fi 全信道扫描卡顿',
      detail: `基础延迟正常，但出现约 ${Math.round(scanPeakMs)} ms 的瞬时断流，常见于 macOS 定位服务「网络和无线」触发的 Wi-Fi 全信道扫描。可在「系统设置 → 隐私与安全性 → 定位服务 → 系统服务 → 详细信息」中关闭「网络和无线」，或改用有线以太网。`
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
    const widthNote = num(info?.widthMHz) ? `（${info.widthMHz} MHz）` : '';

    if (info?.status === 'off_channel' && num(info.channel) != null) {
      return {
        kind: 'awdl_active',
        severity: 'warn',
        warnBadge: true,
        chipText,
        chipState: chipText ? 'warn' : '',
        title: `检测到 AWDL 离信道卡顿（当前信道 ${info.channel}）`,
        detail: `当前 5 GHz 信道 ${info.channel}${widthNote}，${regionLabel(info)} AWDL 固定信道为 ${recChannel}。仅关闭 AirDrop 不够，隔空播放接收器/接力仍会唤醒 awdl0 并引发周期性 55–85 ms 断流。建议将路由器 5 GHz 固定为信道 ${recChannel}（${recWidth} MHz），或改用有线以太网。`
      };
    }

    if (info?.status === 'band_24' && num(info.channel) != null) {
      return {
        kind: 'awdl_active',
        severity: 'warn',
        warnBadge: true,
        chipText,
        chipState: chipText ? 'warn' : '',
        title: `检测到 2.4 GHz / AWDL 周期性卡顿（信道 ${info.channel}）`,
        detail: `当前位于 2.4 GHz 信道 ${info.channel}${widthNote}，易受干扰且会因 AWDL 跨频段切频卡顿。仅关闭 AirDrop 不够，隔空播放接收器/接力仍会唤醒 awdl0。建议改连 5 GHz 并将路由器固定为信道 ${recChannel}（${recWidth} MHz），或改用有线以太网。`
      };
    }

    if (info?.status === 'optimal' && num(info.channel) != null) {
      return {
        kind: 'awdl_active',
        severity: 'warn',
        warnBadge: true,
        chipText,
        chipState: chipText ? 'warn' : '',
        title: '检测到周期性 Wi-Fi / AWDL 离信道卡顿',
        detail: `本机已处于 5 GHz 信道 ${info.channel}${widthNote}，但仍出现周期性 55–85 ms 断流，可能是对端 Mac 处于非 AWDL 信道。仅关闭 AirDrop 不够，隔空播放接收器/接力仍会唤醒 awdl0。请检查对端路由器 5 GHz 是否固定为信道 ${recChannel}（${recWidth} MHz），或改用有线以太网。`
      };
    }

    return {
      kind: 'awdl_active',
      severity: 'warn',
      warnBadge: true,
      chipText,
      chipState: chipText ? 'warn' : '',
      title: '检测到周期性 Wi-Fi / AWDL 离信道卡顿',
      detail: `基础延迟较低但持续出现周期性 55–85 ms 断流，常见于 Mac 处于非 AWDL 5 GHz 信道时的射频离信道扫描。仅关闭 AirDrop 不够，隔空播放接收器/接力仍会唤醒 awdl0。建议将路由器 5 GHz 固定为${channelGuidance(info)}，或改用有线以太网。`
    };
  }

  // 3. Calm channel / band advisory (inside #perf-hud only; no toolbar badge)
  if (info?.status === 'off_channel' && num(info.channel) != null) {
    const recChannel = num(info.recommendedChannel) ?? 149;
    const recWidth = num(info.recommendedWidthMHz) ?? 80;
    const widthNote = num(info.widthMHz) ? `（${info.widthMHz} MHz）` : '';
    return {
      kind: 'channel_advisory',
      severity: 'info',
      warnBadge: false,
      chipText,
      chipState: chipText ? 'info' : '',
      title: `Wi-Fi 信道提示：当前 5 GHz 信道 ${info.channel}`,
      detail: `当前 5 GHz 信道 ${info.channel}${widthNote}，${regionLabel(info)} AWDL 固定信道为 ${recChannel}。若后续出现周期性掉帧，仅关闭 AirDrop 不够，建议将路由器 5 GHz 固定为信道 ${recChannel}（${recWidth} MHz）或改用有线以太网。`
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
      title: `Wi-Fi 频段提示：当前为 2.4 GHz 信道 ${info.channel}`,
      detail: `2.4 GHz 频段易拥堵且与 AWDL 不在同信道，建议改连 5 GHz 并固定为信道 ${recChannel}（${recWidth} MHz），或改用有线以太网。`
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
