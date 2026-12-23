'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {readFileSync} = require('node:fs');
const schema = require('../src/main/report.cjs');
const {parseSession} = require('../scripts/diagnostics/parse.cjs');
const parse = csv => parseSession(csv, schema);
const csv = schema.serializeCsv([
  {elapsedMs: 0, frames: 1, codec: 'H264', powerEfficientEncoder: false},
  {elapsedMs: 1234, fps: 0, loss: 0, rtt: 1e-7, limitation: 'none', powerEfficientDecoder: true},
]);

test('offline reader matches the app exporter and distinguishes zero and missing', () => {
  const rows = parse(csv);
  assert.equal(rows[0].fps, null);
  assert.equal(rows[1].fps, 0);
  assert.equal(rows[1].loss, 0);
  assert.equal(rows[0].powerEfficientEncoder, false);
  assert.equal(rows[1].powerEfficientDecoder, true);
  assert.equal(rows[1].rtt, 1e-7);
  assert.equal(schema.serializeCsv(rows), csv);
  assert.deepEqual(parse('\uFEFF' + csv.trimEnd().replaceAll('\r\n', '\n')), rows);
});

test('a beta desktop session can be inspected without inventing missing fields', () => {
  const legacy = readFileSync(path.resolve(__dirname, '../docs/mac-session.csv'), 'utf8');
  const rows = parse(legacy);
  assert.equal(rows.length, 10);
  assert.equal(rows[4].fps, 0);
  assert.equal(rows[4].frameAgeMs, null);
  assert.equal(rows[1].powerEfficientEncoder, null);
  assert.equal(rows[1].ageSamples, null);
  assert.equal(rows[1].intervalMs, null);
  assert.equal(rows[1].captureFps, null);
});

test('the offline reader refuses injected strings, modified headers and malformed metrics', () => {
  for (const illegal of ['NaN', 'Infinity', '1e100', '-0', '-1', '0xFF', '1,0', ' 100', '=SUM(A1)', '1\r']) {
    assert.throws(() => parse(csv.replace('1234', illegal)));
  }
  for (const bad of [csv.replace('elapsedMs', '__proto__'), csv.replace('fps,', 'rtt,'),
    csv.replace('H264', '<img>'), csv.replace('false', '1'), csv.replace('none', 'unknown'),
    csv.replace('1234', ''), csv.replace('1234', '500,'),
    schema.serializeCsv([{elapsedMs: 9}, {elapsedMs: 1}]),
    schema.serializeCsv([{elapsedMs: 0, loss: 10}]).replace(',10,', ',101,')]) {
    assert.throws(() => parse(bad));
  }
});

test('oversize, excessive rows, blank or incomplete CSV are rejected', () => {
  const [head, first] = csv.split('\r\n');
  assert.equal(parse(head + '\n' + (first + '\n').repeat(1800)).length, 1800);
  for (const bad of [head, head + '\n', head + '\n0', csv + '\n', '',
    head + '\n' + (first + '\n').repeat(1801), 'x'.repeat(2*1024*1024 + 1)]) {
    assert.throws(() => parse(bad));
  }
});

test('the standalone report bundles the same native frame counts and no external requests', () => {
  const {build} = require('../scripts/diagnostics/build.cjs');
  const html = build();
  const data = JSON.parse(html.match(/<script id="data" type="application\/json">(.*?)<\/script>/s)[1]);
  assert.equal(data.session.length, 10);
  assert.deepEqual(data.runs.map(r => r.frames.length), [400, 549, 360, 492, 331]);
  for (const r of data.runs) {
    assert.equal(r.decoded, r.presented + r.stale + r.notDisplayed);
    for (const key of ['encodeMs', 'relayMs', 'decodeMs', 'renderMs', 'captureCallbackToPresentMs',
                      'sourceToPresentMs', 'presentIntervalMs']) {
      const valid = r.frames.map(f => f[key]).filter(Number.isFinite).sort((a, b) => a - b);
      for (const p of [50, 95, 99]) {
        assert.equal(valid[Math.ceil(p/100 * valid.length) - 1] ?? null, r[key + 'P' + p]);
      }
    }
  }
  assert.match(html, /connect-src 'none'/);
  assert.doesNotMatch(html, /https?:\/\/|\bfetch\s*\(|localStorage|indexedDB|<script[^>]+\bsrc=/i);
});
