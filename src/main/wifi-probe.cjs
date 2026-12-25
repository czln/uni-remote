'use strict';

const {execFile: defaultExecFile} = require('node:child_process');
const os = require('node:os');

const PROFILER_BIN = '/usr/sbin/system_profiler';
const PROFILER_ARGS = ['-json', 'SPAirPortDataType'];
const PROFILER_TIMEOUT_MS = 8000;
const PROFILER_MAX_BUFFER = 2 * 1024 * 1024;
const DEFAULT_MIN_REFRESH_MS = 15000;

const ETSI_COUNTRIES = new Set([
  'AT', 'BE', 'BG', 'CH', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI',
  'FR', 'GB', 'GR', 'HR', 'HU', 'IE', 'IS', 'IT', 'LI', 'LT', 'LU',
  'LV', 'MT', 'NL', 'NO', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK', 'UK'
]);

const CHANNEL_RE = /^\s*(\d{1,3})\s*(?:\(\s*(2(?:\.4)?|5|6)\s*GHz(?:\s*,\s*(\d{2,3})\s*MHz)?\s*\))?/i;

function sanitizeCountryCode(value) {
  if (typeof value !== 'string') return null;
  const code = value.trim().toUpperCase();
  return /^[A-Z]{2}$/.test(code) ? code : null;
}

function recommendedAwdlChannel(countryCode) {
  const code = sanitizeCountryCode(countryCode);
  if (code && ETSI_COUNTRIES.has(code)) {
    return {channel: 44, widthMHz: 80, region: code};
  }
  return {channel: 149, widthMHz: 80, region: code || 'DEFAULT'};
}

function parseChannelSpec(raw) {
  if (typeof raw !== 'string') return null;
  const match = CHANNEL_RE.exec(raw);
  if (!match) return null;
  const channel = Number(match[1]);
  if (!Number.isInteger(channel) || channel < 1 || channel > 233) return null;

  let band = null;
  if (match[2]) {
    const token = match[2];
    band = token === '5' ? '5GHz' : token === '6' ? '6GHz' : '2.4GHz';
  } else {
    band = channel <= 14 ? '2.4GHz' : '5GHz';
  }

  let widthMHz = null;
  if (match[3]) {
    const parsedWidth = Number(match[3]);
    if (Number.isInteger(parsedWidth) && parsedWidth > 0) widthMHz = parsedWidth;
  }

  return {channel, band, widthMHz};
}

function hasAwdlInterface(networkInterfaces) {
  if (!networkInterfaces || typeof networkInterfaces !== 'object') return false;
  const entry = networkInterfaces.awdl0;
  return Array.isArray(entry) ? entry.length > 0 : Boolean(entry);
}

function isDisconnectedStatus(status) {
  if (typeof status !== 'string') return false;
  return status !== 'spairport_status_connected';
}

function selectActiveWifiInterface(data) {
  const sections = data?.SPAirPortDataType;
  if (!Array.isArray(sections)) return {valid: false, iface: null, spec: null};

  let fallback = null;
  for (const section of sections) {
    const ifaces = section?.spairport_airport_interfaces;
    if (!Array.isArray(ifaces)) continue;
    for (const iface of ifaces) {
      if (!iface || typeof iface !== 'object') continue;
      if (isDisconnectedStatus(iface.spairport_status_information)) continue;
      const net = iface.spairport_current_network_information;
      if (!net || typeof net !== 'object') continue;
      const spec = parseChannelSpec(net.spairport_network_channel);
      if (!spec) continue;
      if (iface.spairport_status_information === 'spairport_status_connected') {
        return {valid: true, iface, spec};
      }
      if (!fallback) fallback = {iface, spec};
    }
  }
  return {valid: true, iface: fallback?.iface || null, spec: fallback?.spec || null};
}

function parseAirPortProfile(jsonText, networkInterfaces) {
  if (typeof jsonText !== 'string' || !jsonText.trim()) return null;
  let data;
  try {
    data = JSON.parse(jsonText);
  } catch {
    return null;
  }

  const awdlActive = hasAwdlInterface(networkInterfaces);
  const selected = selectActiveWifiInterface(data);
  if (!selected.valid) return null;

  if (!selected.iface || !selected.spec) {
    return {connected: false, status: 'wired_or_none', awdlActive};
  }

  const {iface, spec} = selected;
  const net = iface.spairport_current_network_information;
  const countryCode = sanitizeCountryCode(net.spairport_network_country_code) ||
    sanitizeCountryCode(iface.spairport_wireless_country_code);
  const rec = recommendedAwdlChannel(countryCode);

  let status;
  if (spec.band === '5GHz') {
    status = spec.channel === rec.channel ? 'optimal' : 'off_channel';
  } else if (spec.band === '2.4GHz') {
    status = 'band_24';
  } else {
    status = 'band_6';
  }

  // Privacy invariant: only emit channel/band/width/country/status/awdlActive.
  // Never store or return SSID, BSSID, MAC address, or IP.
  return {
    connected: true,
    status,
    channel: spec.channel,
    band: spec.band,
    widthMHz: spec.widthMHz,
    countryCode,
    recommendedChannel: rec.channel,
    recommendedWidthMHz: rec.widthMHz,
    region: rec.region,
    awdlActive
  };
}

function snapshotsEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function createWifiProbe({
  platform = process.platform,
  execFile = defaultExecFile,
  networkInterfaces = os.networkInterfaces,
  minRefreshMs = DEFAULT_MIN_REFRESH_MS,
  now = () => Date.now()
} = {}) {
  const isMac = platform === 'darwin';
  const cooldownMs = Number.isFinite(minRefreshMs) && minRefreshMs >= 0
    ? minRefreshMs : DEFAULT_MIN_REFRESH_MS;

  let cached = null;
  let lastAttemptAt = null;
  let inFlight = null;
  let listeners = [];

  function current() {
    return cached;
  }

  function safeInterfaces() {
    try {
      return typeof networkInterfaces === 'function' ? networkInterfaces() : networkInterfaces;
    } catch {
      return null;
    }
  }

  function notify(callbacks, value) {
    for (const fn of callbacks) {
      try {
        fn(value);
      } catch {}
    }
  }

  function refresh(onUpdate) {
    if (!isMac) return Promise.resolve(null);

    if (inFlight) {
      if (typeof onUpdate === 'function') listeners.push(onUpdate);
      return inFlight;
    }

    const ts = now();
    if (lastAttemptAt !== null && ts - lastAttemptAt < cooldownMs) {
      return Promise.resolve(cached);
    }

    if (typeof onUpdate === 'function') listeners.push(onUpdate);

    inFlight = new Promise(resolve => {
      const finish = (parsed, ok) => {
        const pending = listeners;
        listeners = [];
        inFlight = null;
        lastAttemptAt = now();
        if (ok && parsed) {
          const changed = !snapshotsEqual(cached, parsed);
          cached = parsed;
          if (changed) notify(pending, cached);
        }
        resolve(cached);
      };

      try {
        execFile(
          PROFILER_BIN,
          PROFILER_ARGS,
          {timeout: PROFILER_TIMEOUT_MS, maxBuffer: PROFILER_MAX_BUFFER},
          (error, stdout) => {
            if (error || typeof stdout !== 'string') {
              finish(null, false);
              return;
            }
            const parsed = parseAirPortProfile(stdout, safeInterfaces());
            finish(parsed, parsed !== null);
          }
        );
      } catch {
        finish(null, false);
      }
    });

    return inFlight;
  }

  return {current, refresh};
}

module.exports = {
  recommendedAwdlChannel,
  parseAirPortProfile,
  createWifiProbe
};
