'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  recommendedAwdlChannel,
  parseAirPortProfile,
  createWifiProbe
} = require('../src/main/wifi-probe.cjs');

const DOCS_DIR = path.join(__dirname, '..', 'docs');

function loadCsv(filename) {
  const raw = fs.readFileSync(path.join(DOCS_DIR, filename), 'utf8').trim();
  const lines = raw.split(/\r?\n/);
  const headers = lines[0].split(',');
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(',');
    const row = {};
    for (let j = 0; j < headers.length; j++) {
      const key = headers[j];
      const val = cols[j];
      if (val === undefined || val === '') {
        row[key] = null;
      } else if (val === 'true') {
        row[key] = true;
      } else if (val === 'false') {
        row[key] = false;
      } else {
        const n = Number(val);
        row[key] = Number.isFinite(n) ? n : val;
      }
    }
    rows.push(row);
  }
  return rows;
}

function makeAirPortJson({
  channel,
  countryCode,
  wirelessCountryCode,
  status = 'spairport_status_connected',
  ssid = 'PrivateHomeSSID-5G',
  bssid = 'aa:bb:cc:dd:ee:ff',
  mac = '11:22:33:44:55:66',
  extraAwdlEntry = true
} = {}) {
  const iface = {
    _name: 'en0',
    spairport_status_information: status,
    spairport_wireless_mac_address: mac,
    spairport_airport_other_local_wireless_networks: [
      {_name: 'NeighborSSID', spairport_network_bssid: '99:88:77:66:55:44'}
    ]
  };
  if (wirelessCountryCode) iface.spairport_wireless_country_code = wirelessCountryCode;
  if (channel !== undefined) {
    iface.spairport_current_network_information = {
      _name: ssid,
      spairport_network_bssid: bssid,
      spairport_network_channel: channel,
      ...(countryCode ? {spairport_network_country_code: countryCode} : {})
    };
  }
  const interfacesList = [iface];
  if (extraAwdlEntry) {
    interfacesList.push({
      _name: 'awdl0',
      spairport_current_network_information: {spairport_network_type: 'spairport_network_type_station'},
      spairport_wireless_mac_address: 'de:ad:be:ef:00:01'
    });
  }
  return JSON.stringify({
    SPAirPortDataType: [
      {spairport_airport_interfaces: interfacesList}
    ]
  });
}

const AWDL_IFACES = {
  en0: [{address: '192.168.1.99', mac: '11:22:33:44:55:66', family: 'IPv4'}],
  awdl0: [{address: 'fe80::1234', mac: 'de:ad:be:ef:00:01', family: 'IPv6'}]
};
const NO_AWDL_IFACES = {
  en0: [{address: '192.168.1.99', mac: '11:22:33:44:55:66', family: 'IPv4'}]
};

// ---------------------------------------------------------------------------
// 1. recommendedAwdlChannel
// ---------------------------------------------------------------------------

test('recommendedAwdlChannel maps ETSI countries to Ch44 and CN/US/default to Ch149', () => {
  const etsiSample = ['AT', 'BE', 'BG', 'CH', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI',
    'FR', 'GB', 'GR', 'HR', 'HU', 'IE', 'IS', 'IT', 'LI', 'LT', 'LU', 'LV', 'MT', 'NL',
    'NO', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK', 'UK'];
  for (const code of etsiSample) {
    assert.deepEqual(recommendedAwdlChannel(code), {channel: 44, widthMHz: 80, region: code});
  }
  assert.deepEqual(recommendedAwdlChannel(' de '), {channel: 44, widthMHz: 80, region: 'DE'});

  for (const code of ['CN', 'US', 'CA', 'JP', 'AU', 'NZ', 'SG', 'HK', 'TW', 'KR']) {
    assert.deepEqual(recommendedAwdlChannel(code), {channel: 149, widthMHz: 80, region: code});
  }
  for (const unknown of [null, undefined, '', '  ', 'USA', '12', 42]) {
    assert.deepEqual(recommendedAwdlChannel(unknown), {channel: 149, widthMHz: 80, region: 'DEFAULT'});
  }
});

// ---------------------------------------------------------------------------
// 2. parseAirPortProfile & privacy invariants
// ---------------------------------------------------------------------------

test('parseAirPortProfile classifies CN Ch36/Ch149, EU DE Ch36/Ch44, 2.4GHz, 6GHz, wired, and malformed input', () => {
  const cn36 = parseAirPortProfile(
    makeAirPortJson({channel: '36 (5GHz, 160MHz)', countryCode: 'CN'}),
    AWDL_IFACES
  );
  assert.deepEqual(cn36, {
    connected: true,
    status: 'off_channel',
    channel: 36,
    band: '5GHz',
    widthMHz: 160,
    countryCode: 'CN',
    recommendedChannel: 149,
    recommendedWidthMHz: 80,
    region: 'CN',
    awdlActive: true
  });

  const cn149 = parseAirPortProfile(
    makeAirPortJson({channel: '149 (5GHz, 80MHz)', countryCode: 'CN'}),
    AWDL_IFACES
  );
  assert.equal(cn149.status, 'optimal');
  assert.equal(cn149.channel, 149);
  assert.equal(cn149.widthMHz, 80);
  assert.equal(cn149.recommendedChannel, 149);
  assert.equal(cn149.awdlActive, true);

  const de36 = parseAirPortProfile(
    makeAirPortJson({channel: '36 (5GHz, 80MHz)', countryCode: 'DE'}),
    NO_AWDL_IFACES
  );
  assert.equal(de36.status, 'off_channel');
  assert.equal(de36.recommendedChannel, 44);
  assert.equal(de36.region, 'DE');
  assert.equal(de36.awdlActive, false);

  const de44 = parseAirPortProfile(
    makeAirPortJson({channel: '44 (5GHz, 80MHz)', wirelessCountryCode: 'DE'}),
    AWDL_IFACES
  );
  assert.equal(de44.status, 'optimal');
  assert.equal(de44.countryCode, 'DE');
  assert.equal(de44.recommendedChannel, 44);

  const band24 = parseAirPortProfile(
    makeAirPortJson({channel: '11 (2GHz, 20MHz)', countryCode: 'US'}),
    AWDL_IFACES
  );
  assert.equal(band24.status, 'band_24');
  assert.equal(band24.band, '2.4GHz');
  assert.equal(band24.channel, 11);
  assert.equal(band24.widthMHz, 20);

  const band6 = parseAirPortProfile(
    makeAirPortJson({channel: '37 (6GHz, 160MHz)', countryCode: 'US'}),
    NO_AWDL_IFACES
  );
  assert.equal(band6.status, 'band_6');
  assert.equal(band6.band, '6GHz');
  assert.equal(band6.channel, 37);
  assert.equal(band6.widthMHz, 160);

  const wiredOff = parseAirPortProfile(
    makeAirPortJson({status: 'spairport_status_off'}),
    NO_AWDL_IFACES
  );
  assert.deepEqual(wiredOff, {connected: false, status: 'wired_or_none', awdlActive: false});

  const wiredDisconnected = parseAirPortProfile(
    makeAirPortJson({channel: '36 (5GHz, 80MHz)', status: 'spairport_status_not_connected'}),
    AWDL_IFACES
  );
  assert.deepEqual(wiredDisconnected, {connected: false, status: 'wired_or_none', awdlActive: true});

  for (const bad of ['', '   ', '{invalid', 'null', '{}', '{"SPAirPortDataType":"nope"}', null, undefined, 123]) {
    assert.equal(parseAirPortProfile(bad, AWDL_IFACES), null);
  }
});

test('parseAirPortProfile enforces strict privacy invariant: never leaks SSID, BSSID, MAC, or IP', () => {
  const secretSsid = 'UltraSecretHomeWiFi';
  const secretBssid = 'aa:bb:cc:dd:ee:ff';
  const secretMac = '11:22:33:44:55:66';
  const secretIp = '192.168.1.99';
  const result = parseAirPortProfile(
    makeAirPortJson({
      channel: '36 (5GHz, 160MHz)',
      countryCode: 'CN',
      ssid: secretSsid,
      bssid: secretBssid,
      mac: secretMac
    }),
    AWDL_IFACES
  );
  const serialized = JSON.stringify(result);
  for (const forbidden of [secretSsid, secretBssid, secretMac, secretIp, 'NeighborSSID', 'en0', 'fe80::', 'ssid', 'bssid', 'mac', 'address']) {
    assert.equal(serialized.toLowerCase().includes(forbidden.toLowerCase()), false,
      `output must not leak ${forbidden}`);
  }
  assert.deepEqual(Object.keys(result).sort(), [
    'awdlActive', 'band', 'channel', 'connected', 'countryCode',
    'recommendedChannel', 'recommendedWidthMHz', 'region', 'status', 'widthMHz'
  ]);
});

// ---------------------------------------------------------------------------
// 3. createWifiProbe
// ---------------------------------------------------------------------------

test('createWifiProbe is a no-op returning null on non-macOS platforms', async () => {
  let called = 0;
  for (const platform of ['win32', 'linux']) {
    const probe = createWifiProbe({
      platform,
      execFile: () => { called++; }
    });
    assert.equal(probe.current(), null);
    let updated = false;
    const res = await probe.refresh(() => { updated = true; });
    assert.equal(res, null);
    assert.equal(probe.current(), null);
    assert.equal(updated, false);
  }
  assert.equal(called, 0);
});

test('createWifiProbe caches snapshots, enforces cooldown, deduplicates concurrent calls, and handles failures safely', async () => {
  let clock = 1000;
  let calls = 0;
  const pending = [];
  const execFile = (bin, args, opts, cb) => {
    assert.equal(bin, '/usr/sbin/system_profiler');
    assert.deepEqual(args, ['-json', 'SPAirPortDataType']);
    assert.equal(opts.timeout, 8000);
    assert.equal(opts.maxBuffer, 2 * 1024 * 1024);
    calls++;
    pending.push(cb);
  };

  const probe = createWifiProbe({
    platform: 'darwin',
    execFile,
    networkInterfaces: () => AWDL_IFACES,
    minRefreshMs: 15000,
    now: () => clock
  });
  assert.equal(probe.current(), null);

  // Two concurrent refreshes deduplicate into a single system_profiler invocation
  const updates = [];
  const p1 = probe.refresh(info => updates.push(['u1', info.channel]));
  const p2 = probe.refresh(info => updates.push(['u2', info.channel]));
  assert.equal(calls, 1);
  assert.equal(pending.length, 1);

  pending.shift()(null, makeAirPortJson({channel: '36 (5GHz, 160MHz)', countryCode: 'CN'}));
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.channel, 36);
  assert.equal(r2.channel, 36);
  assert.equal(probe.current().channel, 36);
  assert.deepEqual(updates, [['u1', 36], ['u2', 36]]);

  // Within minRefreshMs cooldown: returns cached without spawning system_profiler
  clock += 10000;
  const r3 = await probe.refresh(() => updates.push(['cooldown']));
  assert.equal(calls, 1);
  assert.equal(r3.channel, 36);
  assert.equal(updates.length, 2);

  // After cooldown, unchanged snapshot updates cache timestamp but skips redundant onUpdate
  clock += 6000;
  const p4 = probe.refresh(() => updates.push(['unchanged']));
  assert.equal(calls, 2);
  pending.shift()(null, makeAirPortJson({channel: '36 (5GHz, 160MHz)', countryCode: 'CN'}));
  const r4 = await p4;
  assert.equal(r4.channel, 36);
  assert.equal(updates.length, 2);

  // Error/timeout preserves previous valid snapshot, never rejects, and respects cooldown
  clock += 20000;
  const p5 = probe.refresh(() => updates.push(['err']));
  assert.equal(calls, 3);
  pending.shift()(new Error('ETIMEDOUT'), '');
  const r5 = await p5;
  assert.equal(r5.channel, 36);
  assert.equal(probe.current().channel, 36);
  assert.equal(updates.length, 2);

  // Cooldown applies after error too
  clock += 5000;
  await probe.refresh();
  assert.equal(calls, 3);

  // Subsequent change to Ch149 notifies listener
  clock += 15000;
  const p6 = probe.refresh(info => updates.push(['changed', info.channel, info.status]));
  assert.equal(calls, 4);
  pending.shift()(null, makeAirPortJson({channel: '149 (5GHz, 80MHz)', countryCode: 'CN'}));
  const r6 = await p6;
  assert.equal(r6.status, 'optimal');
  assert.equal(probe.current().channel, 149);
  assert.deepEqual(updates.at(-1), ['changed', 149, 'optimal']);

  // Synchronous throw from execFile is caught safely
  const broken = createWifiProbe({
    platform: 'darwin',
    execFile: () => { throw new Error('spawn ENOENT'); },
    networkInterfaces: () => { throw new Error('denied'); }
  });
  assert.equal(await broken.refresh(), null);
  assert.equal(broken.current(), null);
});

// ---------------------------------------------------------------------------
// 4. evaluateWifiDiagnostics against REAL dual-Mac CSV fixtures
// ---------------------------------------------------------------------------

test('evaluateWifiDiagnostics detects awdl_active on real docs/mac-awdl-airdrop-on.csv', async () => {
  const {evaluateWifiDiagnostics} = await import('../src/renderer/wifi-diagnostics.mjs');
  const rows = loadCsv('mac-awdl-airdrop-on.csv');
  const wifiCh36 = parseAirPortProfile(
    makeAirPortJson({channel: '36 (5GHz, 160MHz)', countryCode: 'CN'}),
    AWDL_IFACES
  );

  // Full session end and every steady window from s=6.6 onward must flag awdl_active
  const full = evaluateWifiDiagnostics(rows, wifiCh36);
  assert.equal(full.kind, 'awdl_active');
  assert.equal(full.severity, 'warn');
  assert.equal(full.warnBadge, true);
  assert.equal(full.chipText, '5GHz Ch36 · 160MHz');
  assert.equal(full.chipState, 'warn');
  assert.match(full.detail, /信道 36/);
  assert.match(full.detail, /CN 区.*149/);
  assert.match(full.detail, /仅关闭 AirDrop 不够/);
  assert.match(full.detail, /隔空播放接收器\/接力/);
  assert.match(full.detail, /149（80 MHz）/);

  for (let end = 6; end <= rows.length; end++) {
    const res = evaluateWifiDiagnostics(rows.slice(0, end), wifiCh36);
    assert.equal(res.kind, 'awdl_active', `expected awdl_active at row ${end}`);
    assert.equal(res.warnBadge, true);
  }

  // Works even without wifiInfo (e.g. host on non-149 Wi-Fi or probe unavailable)
  const noWifi = evaluateWifiDiagnostics(rows, null);
  assert.equal(noWifi.kind, 'awdl_active');
  assert.equal(noWifi.warnBadge, true);
  assert.equal(noWifi.chipText, '');
  assert.match(noWifi.detail, /仅关闭 AirDrop 不够/);
  assert.match(noWifi.detail, /149/);
});

test('evaluateWifiDiagnostics detects full_scan at s=52.6 and awdl_active at s=55–63 on real docs/mac-awdl-ch36-airdrop-off-reoccur.csv', async () => {
  const {evaluateWifiDiagnostics} = await import('../src/renderer/wifi-diagnostics.mjs');
  const rows = loadCsv('mac-awdl-ch36-airdrop-off-reoccur.csv');
  const wifiCh36 = parseAirPortProfile(
    makeAirPortJson({channel: '36 (5GHz, 160MHz)', countryCode: 'CN'}),
    AWDL_IFACES
  );

  // Locate s≈52.6 (row index 51, elapsedMs 52615)
  const scanIdx = rows.findIndex(r => r.elapsedMs >= 52000 && r.elapsedMs <= 53000);
  assert.ok(scanIdx >= 0, 'expected s=52.6 row in fixture');

  const scanAtRow = evaluateWifiDiagnostics(rows.slice(0, scanIdx + 1), wifiCh36);
  assert.equal(scanAtRow.kind, 'full_scan');
  assert.equal(scanAtRow.severity, 'warn');
  assert.equal(scanAtRow.warnBadge, true);
  assert.match(scanAtRow.title, /全信道扫描/);
  assert.match(scanAtRow.detail, /定位服务/);
  assert.match(scanAtRow.detail, /网络和无线/);

  // Mid-session slice starting directly at s=52.6 must NOT drop sample 0 as warmup
  const scanSlice = evaluateWifiDiagnostics(rows.slice(scanIdx, scanIdx + 4), wifiCh36);
  assert.equal(scanSlice.kind, 'full_scan');
  assert.equal(scanSlice.warnBadge, true);

  // Quiet middle period (s=22.6..51.6, including fullscreen toggle freeze at s=48.6) stays calm advisory
  for (let end = 22; end <= scanIdx; end++) {
    const calm = evaluateWifiDiagnostics(rows.slice(0, end), wifiCh36);
    assert.equal(calm.kind, 'channel_advisory', `expected calm advisory at row ${end}, got ${calm.kind}`);
    assert.equal(calm.severity, 'info');
    assert.equal(calm.warnBadge, false);
  }

  // s=55–63 slice and cumulative steady reoccurrence (s=56.6..65.6) trigger awdl_active
  const reoccurSlice = rows.filter(r => r.elapsedMs >= 55000 && r.elapsedMs <= 64000);
  assert.ok(reoccurSlice.length >= 6);
  const reoccur = evaluateWifiDiagnostics(reoccurSlice, wifiCh36);
  assert.equal(reoccur.kind, 'awdl_active');
  assert.equal(reoccur.severity, 'warn');
  assert.equal(reoccur.warnBadge, true);
  assert.match(reoccur.detail, /仅关闭 AirDrop 不够/);
  assert.match(reoccur.detail, /149/);

  for (let end = scanIdx + 5; end <= rows.length; end++) {
    const res = evaluateWifiDiagnostics(rows.slice(0, end), wifiCh36);
    assert.equal(res.kind, 'awdl_active', `expected awdl_active after full_scan aged out at row ${end}`);
    assert.equal(res.warnBadge, true);
  }
});

test('evaluateWifiDiagnostics produces ZERO false positives across ALL 78 windows of real docs/mac-awdl-ch149-80mhz.csv', async () => {
  const {evaluateWifiDiagnostics} = await import('../src/renderer/wifi-diagnostics.mjs');
  const rows = loadCsv('mac-awdl-ch149-80mhz.csv');
  const wifiCh149 = parseAirPortProfile(
    makeAirPortJson({channel: '149 (5GHz, 80MHz)', countryCode: 'CN'}),
    AWDL_IFACES
  );

  assert.ok(rows.length >= 75);
  for (let end = 1; end <= rows.length; end++) {
    const res = evaluateWifiDiagnostics(rows.slice(0, end), wifiCh149);
    assert.equal(res.kind, 'optimal', `unexpected ${res.kind} at row ${end} (s=${(rows[end - 1].elapsedMs / 1000).toFixed(1)})`);
    assert.equal(res.severity, 'ok');
    assert.equal(res.warnBadge, false);
    assert.equal(res.chipText, '5GHz Ch149 · 80MHz');
    assert.equal(res.chipState, 'ok');
    assert.equal(res.title, '');
    assert.equal(res.detail, '');
  }

  // Also verify mac-awdl-airdrop-off.csv produces zero false warnings
  const offRows = loadCsv('mac-awdl-airdrop-off.csv');
  for (let end = 1; end <= offRows.length; end++) {
    const res = evaluateWifiDiagnostics(offRows.slice(0, end), wifiCh149);
    assert.equal(res.kind, 'optimal', `unexpected ${res.kind} on airdrop-off row ${end}`);
    assert.equal(res.warnBadge, false);
  }
});

test('evaluateWifiDiagnostics handles EU Ch44, 2.4GHz, wired, high baseline RTT, warmup skip, and idle frames', async () => {
  const {evaluateWifiDiagnostics} = await import('../src/renderer/wifi-diagnostics.mjs');
  const euCh36 = parseAirPortProfile(makeAirPortJson({channel: '36 (5GHz, 80MHz)', countryCode: 'DE'}), AWDL_IFACES);
  const euCh44 = parseAirPortProfile(makeAirPortJson({channel: '44 (5GHz, 80MHz)', countryCode: 'DE'}), AWDL_IFACES);
  const band24 = parseAirPortProfile(makeAirPortJson({channel: '6 (2GHz, 20MHz)', countryCode: 'CN'}), AWDL_IFACES);
  const wired = parseAirPortProfile(makeAirPortJson({status: 'spairport_status_off'}), NO_AWDL_IFACES);

  // EU Ch36 with AWDL stutter recommends Ch44
  const spikes = [
    {elapsedMs: 3000, rttP50Ms: 5, mediaAckP95Ms: 62, transitP95Ms: 55, freezeMaxMs: 85},
    {elapsedMs: 4000, rttP50Ms: 5, mediaAckP95Ms: 64, transitP95Ms: 52, freezeMaxMs: 80},
    {elapsedMs: 5000, rttP50Ms: 5, mediaAckP95Ms: 60, transitP95Ms: 50, freezeMaxMs: 82}
  ];
  const euWarn = evaluateWifiDiagnostics(spikes, euCh36);
  assert.equal(euWarn.kind, 'awdl_active');
  assert.match(euWarn.detail, /DE 区.*44/);
  assert.match(euWarn.detail, /仅关闭 AirDrop 不够/);

  // EU Ch44 steady -> optimal
  const euOk = evaluateWifiDiagnostics([{elapsedMs: 5000, rttP50Ms: 5, mediaAckP95Ms: 8}], euCh44);
  assert.equal(euOk.kind, 'optimal');
  assert.equal(euOk.chipText, '5GHz Ch44 · 80MHz');
  assert.equal(euOk.warnBadge, false);

  // 2.4GHz steady -> calm advisory; with spikes -> awdl_active
  const calm24 = evaluateWifiDiagnostics([], band24);
  assert.equal(calm24.kind, 'channel_advisory');
  assert.equal(calm24.severity, 'info');
  assert.equal(calm24.warnBadge, false);
  assert.equal(calm24.chipText, '2.4GHz Ch6 · 20MHz');

  const warn24 = evaluateWifiDiagnostics(spikes, band24);
  assert.equal(warn24.kind, 'awdl_active');
  assert.equal(warn24.warnBadge, true);

  // High baseline RTT (>= 20 ms) is general congestion/WAN, NOT AWDL or full_scan
  const highRtt = [
    {elapsedMs: 3000, rttP50Ms: 35, videoRttMaxMs: 260, mediaAckP95Ms: 250, freezeMaxMs: 90},
    {elapsedMs: 4000, rttP50Ms: 34, videoRttMaxMs: 240, mediaAckP95Ms: 210, freezeMaxMs: 90},
    {elapsedMs: 5000, rttP50Ms: 36, videoRttMaxMs: 220, mediaAckP95Ms: 205, freezeMaxMs: 90}
  ];
  assert.equal(evaluateWifiDiagnostics(highRtt, wired).kind, 'none');
  assert.equal(evaluateWifiDiagnostics(highRtt, euCh44).kind, 'optimal');

  // Sample 0 warmup (elapsedMs <= 2500) is skipped when samples.length > 2
  const warmupOnly = [
    {elapsedMs: 1400, rttP50Ms: 5, videoRttMaxMs: 320, mediaAckP95Ms: 290},
    {elapsedMs: 2400, rttP50Ms: 5, videoRttMaxMs: 6, mediaAckP95Ms: 8},
    {elapsedMs: 3400, rttP50Ms: 5, videoRttMaxMs: 6, mediaAckP95Ms: 8}
  ];
  assert.equal(evaluateWifiDiagnostics(warmupOnly, euCh44).kind, 'optimal');

  // Idle frames (fps === 0 or _framesUnchanged) do not trigger stutter warnings
  const idleSpikes = [
    {elapsedMs: 3000, rttP50Ms: 4, fps: 0, presentFps: 0, freezeMaxMs: 120, mediaAckP95Ms: 70},
    {elapsedMs: 4000, rttP50Ms: 4, _framesUnchanged: true, freezeMaxMs: 120, mediaAckP95Ms: 70},
    {elapsedMs: 5000, rttP50Ms: 4, fps: 0, freezeMaxMs: 120, mediaAckP95Ms: 70}
  ];
  assert.equal(evaluateWifiDiagnostics(idleSpikes, wired).kind, 'none');
});

test('evaluateWifiDiagnostics never false-positives awdl_active on healthy-Wi-Fi desktop pauses while still catching real AWDL spikes', async () => {
  const {evaluateWifiDiagnostics} = await import('../src/renderer/wifi-diagnostics.mjs');
  const wifiCh149 = parseAirPortProfile(makeAirPortJson({channel: '149 (5GHz, 80MHz)', countryCode: 'CN'}), AWDL_IFACES);
  const wifiCh36 = parseAirPortProfile(makeAirPortJson({channel: '36 (5GHz, 160MHz)', countryCode: 'CN'}), AWDL_IFACES);
  const wired = parseAirPortProfile(makeAirPortJson({status: 'spairport_status_off'}), NO_AWDL_IFACES);

  // (a) Healthy-Wi-Fi real-desktop pauses (freezeMaxMs 80..3000 ms, mediaAckP95 <= 10 ms, transitP95 <= 8 ms)
  // MUST NEVER trigger awdl_active on optimal Ch149, off-channel Ch36, or wired!
  const desktopPauses = [
    {elapsedMs: 3000, fps: 95, presentFps: 95, rtt: 3.4, rttP50Ms: 3.3, videoRttMaxMs: 5.1, mediaAckP95Ms: 6.0, transitP95Ms: 5.0, freezeMaxMs: 80, tcpRetransmits: 0},
    {elapsedMs: 4000, fps: 63, presentFps: 63, rtt: 3.6, rttP50Ms: 3.4, videoRttMaxMs: 6.2, mediaAckP95Ms: 6.5, transitP95Ms: 4.8, freezeMaxMs: 195, tcpRetransmits: 0},
    {elapsedMs: 5000, fps: 44, presentFps: 44, rtt: 4.1, rttP50Ms: 3.5, videoRttMaxMs: 14.9, mediaAckP95Ms: 8.3, transitP95Ms: 6.1, freezeMaxMs: 482, tcpRetransmits: 0},
    {elapsedMs: 6000, fps: 12, presentFps: 12, rtt: 3.5, rttP50Ms: 3.4, videoRttMaxMs: 5.5, mediaAckP95Ms: 7.2, transitP95Ms: 5.2, freezeMaxMs: 515, tcpRetransmits: 0},
    {elapsedMs: 7000, fps: 58, presentFps: 58, rtt: 3.2, rttP50Ms: 3.3, videoRttMaxMs: 4.9, mediaAckP95Ms: 5.8, transitP95Ms: 4.4, freezeMaxMs: 3017, tcpRetransmits: 0},
    {elapsedMs: 8000, fps: 80, presentFps: 80, rtt: 3.8, rttP50Ms: 3.5, videoRttMaxMs: 7.0, mediaAckP95Ms: 6.9, transitP95Ms: 5.3, freezeMaxMs: 321, tcpRetransmits: 0}
  ];
  assert.equal(evaluateWifiDiagnostics(desktopPauses, wifiCh149).kind, 'optimal');
  assert.equal(evaluateWifiDiagnostics(desktopPauses, wifiCh149).warnBadge, false);
  assert.equal(evaluateWifiDiagnostics(desktopPauses, wifiCh36).kind, 'channel_advisory');
  assert.equal(evaluateWifiDiagnostics(desktopPauses, wifiCh36).warnBadge, false);
  assert.equal(evaluateWifiDiagnostics(desktopPauses, wired).kind, 'none');
  assert.equal(evaluateWifiDiagnostics(desktopPauses, null).kind, 'none');

  // Historical stale cumulative tcpRetransmits (unchanged across samples) + desktop pauses must NOT trigger awdl_active
  const staleRetransmitPauses = desktopPauses.map(s => ({...s, tcpRetransmits: 1}));
  assert.equal(evaluateWifiDiagnostics(staleRetransmitPauses, wifiCh149).kind, 'optimal');
  assert.equal(evaluateWifiDiagnostics(staleRetransmitPauses, wifiCh36).kind, 'channel_advisory');

  // Near-static low-FPS desktop (< 10 FPS) with mild network bump must NOT trigger awdl_active via freeze alone
  const lowFpsStatic = [
    {elapsedMs: 3000, fps: 2, presentFps: 2, rtt: 4, rttP50Ms: 4, mediaAckP95Ms: 28, transitP95Ms: 12, freezeMaxMs: 500},
    {elapsedMs: 4000, fps: 3, presentFps: 3, rtt: 4, rttP50Ms: 4, mediaAckP95Ms: 26, transitP95Ms: 12, freezeMaxMs: 400},
    {elapsedMs: 5000, fps: 2, presentFps: 2, rtt: 4, rttP50Ms: 4, mediaAckP95Ms: 27, transitP95Ms: 12, freezeMaxMs: 450}
  ];
  assert.equal(evaluateWifiDiagnostics(lowFpsStatic, wifiCh149).kind, 'optimal');

  // (b) Genuine AWDL network spikes STILL trigger awdl_active cleanly:
  // 1. Strong mediaAckP95Ms >= 45 alone (even without freezeMaxMs)
  const ackSpikes = [
    {elapsedMs: 3000, fps: 60, rttP50Ms: 4.5, mediaAckP95Ms: 48, transitP95Ms: 18, freezeMaxMs: 20},
    {elapsedMs: 4000, fps: 60, rttP50Ms: 4.5, mediaAckP95Ms: 62, transitP95Ms: 22, freezeMaxMs: 25},
    {elapsedMs: 5000, fps: 60, rttP50Ms: 4.5, mediaAckP95Ms: 55, transitP95Ms: 19, freezeMaxMs: 18}
  ];
  assert.equal(evaluateWifiDiagnostics(ackSpikes, wifiCh36).kind, 'awdl_active');
  assert.equal(evaluateWifiDiagnostics(ackSpikes, wifiCh36).warnBadge, true);

  // 2. Strong transitP95Ms >= 40 alone
  const transitSpikes = [
    {elapsedMs: 3000, fps: 60, rttP50Ms: 4.5, mediaAckP95Ms: 20, transitP95Ms: 42, freezeMaxMs: 30},
    {elapsedMs: 4000, fps: 60, rttP50Ms: 4.5, mediaAckP95Ms: 22, transitP95Ms: 50, freezeMaxMs: 30},
    {elapsedMs: 5000, fps: 60, rttP50Ms: 4.5, mediaAckP95Ms: 25, transitP95Ms: 44, freezeMaxMs: 30}
  ];
  assert.equal(evaluateWifiDiagnostics(transitSpikes, wifiCh36).kind, 'awdl_active');

  // 3. freezeMaxMs >= 65 + elevated network tail (mediaAckP95 >= 25 or transitP95 >= 20 or rtt >= 20 or increasing tcpRetransmits) during active motion
  const corroboratedFreeze = [
    {elapsedMs: 3000, fps: 60, rtt: 4.5, rttP50Ms: 4.5, mediaAckP95Ms: 28, transitP95Ms: 12, freezeMaxMs: 75, tcpRetransmits: 0},
    {elapsedMs: 4000, fps: 60, rtt: 4.5, rttP50Ms: 4.5, mediaAckP95Ms: 12, transitP95Ms: 22, freezeMaxMs: 82, tcpRetransmits: 0},
    {elapsedMs: 5000, fps: 60, rtt: 22, rttP50Ms: 4.5, mediaAckP95Ms: 12, transitP95Ms: 12, freezeMaxMs: 78, tcpRetransmits: 0}
  ];
  assert.equal(evaluateWifiDiagnostics(corroboratedFreeze, wifiCh36).kind, 'awdl_active');

  const retransmitFreeze = [
    {elapsedMs: 2000, fps: 60, rtt: 4.5, rttP50Ms: 4.5, mediaAckP95Ms: 8, transitP95Ms: 6, freezeMaxMs: 16, tcpRetransmits: 0},
    {elapsedMs: 3000, fps: 60, rtt: 4.5, rttP50Ms: 4.5, mediaAckP95Ms: 8, transitP95Ms: 6, freezeMaxMs: 80, tcpRetransmits: 1},
    {elapsedMs: 4000, fps: 60, rtt: 4.5, rttP50Ms: 4.5, mediaAckP95Ms: 8, transitP95Ms: 6, freezeMaxMs: 85, tcpRetransmits: 2},
    {elapsedMs: 5000, fps: 60, rtt: 4.5, rttP50Ms: 4.5, mediaAckP95Ms: 8, transitP95Ms: 6, freezeMaxMs: 90, tcpRetransmits: 3}
  ];
  assert.equal(evaluateWifiDiagnostics(retransmitFreeze, wifiCh36).kind, 'awdl_active');
});

// ---------------------------------------------------------------------------
// 5. Performance panel HUD integration + onHudDirty hook
// ---------------------------------------------------------------------------

class FakeElement {
  children = [];
  dataset = {};
  classList = {toggle() {}};
  handlers = {};
  setAttribute(k, v) { this[k] = v; }
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = items; }
  addEventListener(type, fn) {
    (this.handlers[type] ||= []).push(fn);
  }
  dispatch(type, event = {stopPropagation() {}, preventDefault() {}}) {
    for (const fn of this.handlers[type] || []) fn(event);
  }
  get textContent() { return this.text ?? this.children.map(c => c.textContent).join(''); }
  set textContent(v) { this.text = v; }
  find(id) {
    if (this.id === id) return this;
    for (const n of this.children) {
      const m = n.find(id);
      if (m) return m;
    }
  }
}

test('performance panel renders Wi-Fi chip, diagnostic banner, #perf-toggle warning badge, and fires onHudDirty', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const {createPerformancePanel} = await import('../src/renderer/performance.mjs');

  const hud = new FakeElement();
  const toggleBtn = new FakeElement();
  toggleBtn.id = 'perf-toggle';
  toggleBtn.title = '显示或隐藏性能面板 (Ctrl/Cmd+Shift+S)';
  const savedDoc = global.document;
  t.after(() => {
    if (savedDoc === undefined) delete global.document;
    else global.document = savedDoc;
  });
  global.document = {
    getElementById: id => id === 'perf-hud' ? hud : id === 'perf-toggle' ? toggleBtn : null,
    createElement: () => new FakeElement(),
    createElementNS: () => new FakeElement()
  };

  let dirtyCount = 0;
  const panel = createPerformancePanel({
    video: {closest: () => null, focus() {}},
    onExport: () => true,
    onHudDirty: () => { dirtyCount++; }
  });

  const wifiChip = hud.find('perf-wifi-chip');
  const wifiHint = hud.find('perf-wifi-hint');
  const flow = hud.find('perf-flow');
  const exportBtn = hud.find('perf-export');
  const syncBtn = hud.find('perf-vsync');

  assert.equal(wifiChip.hidden, true);
  assert.equal(wifiHint.hidden, true);
  assert.equal(toggleBtn.dataset.wifiWarn, '');
  assert.equal(dirtyCount, 0);

  const wifiCh149 = parseAirPortProfile(makeAirPortJson({channel: '149 (5GHz, 80MHz)', countryCode: 'CN'}), AWDL_IFACES);
  const wifiCh36 = parseAirPortProfile(makeAirPortJson({channel: '36 (5GHz, 160MHz)', countryCode: 'CN'}), AWDL_IFACES);

  // Optimal Ch149: chip visible, banner hidden, no toolbar warning
  panel.setWifiInfo(wifiCh149);
  assert.equal(wifiChip.hidden, false);
  assert.equal(wifiChip.textContent, '5GHz Ch149 · 80MHz');
  assert.equal(wifiChip.dataset.tone, 'ok');
  assert.equal(wifiHint.hidden, true);
  assert.equal(toggleBtn.dataset.wifiWarn, '');
  assert.equal(dirtyCount, 0, 'closed HUD must not fire onHudDirty');

  // Off-channel Ch36 while HUD closed + real AWDL samples -> #perf-toggle warning lights up immediately!
  panel.setWifiInfo(wifiCh36);
  assert.equal(wifiChip.textContent, '5GHz Ch36 · 160MHz');
  assert.equal(wifiChip.dataset.tone, 'info');
  assert.equal(wifiHint.hidden, false);
  assert.equal(wifiHint.dataset.severity, 'info');
  assert.equal(toggleBtn.dataset.wifiWarn, '');

  const awdlRows = loadCsv('mac-awdl-airdrop-on.csv').slice(2, 10);
  panel.setTarget({width: 3840, height: 2160, fps: 60}, true);
  for (const row of awdlRows) panel.push(row);
  assert.equal(toggleBtn.dataset.wifiWarn, 'true');
  assert.match(toggleBtn.title, /AWDL 离信道卡顿/);
  assert.equal(wifiHint.hidden, false);
  assert.equal(wifiHint.dataset.severity, 'warn');
  assert.equal(wifiChip.dataset.tone, 'warn');
  assert.equal(dirtyCount, 0, 'closed HUD still does not fire onHudDirty on push');

  // Opening HUD fires onHudDirty
  panel.toggle(true);
  assert.equal(dirtyCount, 1);

  // Pushing a sample while open fires onHudDirty
  panel.push(loadCsv('mac-awdl-airdrop-on.csv')[10]);
  assert.equal(dirtyCount, 2);

  // Changing Wi-Fi info while open fires onHudDirty; identical Wi-Fi info does not
  panel.setWifiInfo(wifiCh149);
  assert.equal(dirtyCount, 3);
  panel.setWifiInfo(wifiCh149);
  assert.equal(dirtyCount, 3);

  // Details toggle, scroll, sync button click, export + exportResult + timer clear all fire onHudDirty
  flow.dispatch('toggle');
  assert.equal(dirtyCount, 4);

  hud.dispatch('scroll');
  assert.equal(dirtyCount, 5);

  syncBtn.dispatch('click');
  assert.equal(dirtyCount, 6);

  exportBtn.dispatch('click');
  assert.equal(dirtyCount, 7);

  panel.exportResult('已导出本次会话的性能采样。');
  assert.equal(dirtyCount, 8);

  t.mock.timers.tick(6500);
  assert.equal(dirtyCount, 9);

  // Inert (authentication) HUD hides Wi-Fi chip/banner and clears warning badge
  hud.inert = true;
  panel.setWifiInfo(wifiCh36);
  assert.equal(wifiChip.hidden, true);
  assert.equal(wifiHint.hidden, true);
  assert.equal(toggleBtn.dataset.wifiWarn, '');
  hud.inert = false;

  // Reset closes HUD without firing onHudDirty and clears warning badge
  panel.setWifiInfo(wifiCh36);
  const beforeReset = dirtyCount;
  panel.reset();
  assert.equal(dirtyCount, beforeReset);
  assert.equal(toggleBtn.dataset.wifiWarn, '');
  assert.equal(toggleBtn.title, '显示或隐藏性能面板 (Ctrl/Cmd+Shift+S)');
});
