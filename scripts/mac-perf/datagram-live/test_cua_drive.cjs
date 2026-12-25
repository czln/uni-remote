'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SWIFT_SRC = path.join(__dirname, 'cua-drive.swift');
const NONEXISTENT_BUNDLE = 'local.uniremote.nonexistent.unit.test';

let tmpDir;
let binPath;

function runBin(args) {
  return spawnSync(binPath, args, {
    encoding: 'utf8',
    timeout: 10_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function parseJsonStdout(res) {
  assert.ok(res.stdout && res.stdout.trim().length > 0, `expected JSON on stdout, got empty (stderr=${res.stderr})`);
  return JSON.parse(res.stdout);
}

test.before(() => {
  assert.equal(process.platform, 'darwin', 'cua-drive.swift requires macOS');
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cua-drive-test-'));
  binPath = path.join(tmpDir, 'cua-drive');

  const compile = spawnSync(
    'xcrun',
    [
      'swiftc',
      '-O',
      SWIFT_SRC,
      '-framework', 'AppKit',
      '-framework', 'ApplicationServices',
      '-framework', 'CoreGraphics',
      '-o', binPath,
    ],
    { encoding: 'utf8', timeout: 60_000 },
  );

  assert.equal(compile.status, 0, `swiftc failed:\nstdout:\n${compile.stdout}\nstderr:\n${compile.stderr}`);
  assert.equal(compile.stderr.trim(), '', `expected zero swiftc warnings, got:\n${compile.stderr}`);
  assert.equal(compile.stdout.trim(), '', `expected empty swiftc stdout, got:\n${compile.stdout}`);
  fs.accessSync(binPath, fs.constants.X_OK);
});

test.after(() => {
  if (tmpDir) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('--help, -h, help, and subcommand --help print complete usage and exit 0', () => {
  for (const args of [['--help'], ['-h'], ['help'], ['select-prefs', '--help'], ['daily-workload', '-h']]) {
    const res = runBin(args);
    assert.equal(res.status, 0, `expected exit 0 for ${args.join(' ')}, got ${res.status} (${res.stderr})`);
    for (const token of [
      'inspect',
      'select-prefs',
      'connect',
      'disconnect',
      'toggle-perf',
      'export-csv',
      'daily-workload',
      '--fps',
      '--mode',
      '--latest',
      '--keep-front',
      '--open',
      '--seconds',
    ]) {
      assert.ok(res.stdout.includes(token), `help output missing "${token}"`);
    }
  }
});

test('missing or unknown subcommands exit with usage code 2 and JSON error', () => {
  for (const args of [[], ['bogus-cmd'], ['--unknown']]) {
    const res = runBin(args);
    assert.equal(res.status, 2, `expected exit 2 for [${args.join(', ')}], got ${res.status}`);
    const body = parseJsonStdout(res);
    assert.equal(body.ok, false);
    assert.equal(typeof body.error, 'string');
    assert.ok(body.error.length > 0);
  }
});

test('select-prefs argument validation rejects missing, out-of-range, and duplicate flags', () => {
  const badCases = [
    ['select-prefs'],
    ['select-prefs', '--mode', '0'],
    ['select-prefs', '--fps', '30', '--mode', '0'],
    ['select-prefs', '--fps', '90', '--mode', '0'],
    ['select-prefs', '--fps', 'abc', '--mode', '0'],
    ['select-prefs', '--fps', '60', '--mode', '3'],
    ['select-prefs', '--fps', '60', '--mode', '5'],
    ['select-prefs', '--fps', '60', '--mode', '-1'],
    ['select-prefs', '--fps', '60', '--latest', 'maybe'],
    ['select-prefs', '--fps', '60', '--mode', '0', '--latest', 'maybe'],
    ['select-prefs', '--fps', '60', '--fps', '120'],
    ['select-prefs', '--fps', '60', '--mode', '0', '--mode', '1'],
    ['select-prefs', '--fps', '60', '--keep-front=1'],
    ['select-prefs', '--fps', '60', '--bogus'],
  ];

  for (const args of badCases) {
    const res = runBin(args);
    assert.equal(res.status, 2, `expected exit 2 for [${args.join(' ')}], got ${res.status}`);
    const body = parseJsonStdout(res);
    assert.equal(body.ok, false);
  }
});

test('toggle-perf, daily-workload, connect, disconnect, export-csv, and inspect validate arguments', () => {
  const badCases = [
    ['inspect', '--bogus'],
    ['inspect', '--pid', '0'],
    ['inspect', '--pid', '-5'],
    ['inspect', '--pid', 'notanint'],
    ['inspect', '--bundle-id', ''],
    ['inspect', '--bundle-id', 'a', '--bundle-id', 'b'],
    ['connect', '--timeout', '0'],
    ['connect', '--timeout', '999'],
    ['connect', '--bogus'],
    ['disconnect', '--timeout', '0.1'],
    ['disconnect', '--bogus'],
    ['toggle-perf'],
    ['toggle-perf', '--open'],
    ['toggle-perf', '--open', 'yes'],
    ['toggle-perf', '--open', 'true', '--open', 'false'],
    ['toggle-perf', '--open', 'true', '--bogus'],
    ['export-csv', '--sheet-timeout', '0'],
    ['export-csv', '--sheet-timeout', '999'],
    ['export-csv', '--bogus'],
    ['daily-workload'],
    ['daily-workload', '--seconds'],
    ['daily-workload', '--seconds', '0'],
    ['daily-workload', '--seconds', '-10'],
    ['daily-workload', '--seconds', '5000'],
    ['daily-workload', '--seconds', 'NaN'],
    ['daily-workload', '--seconds', 'inf'],
    ['daily-workload', '--seconds', '10', '--seconds', '20'],
    ['daily-workload', '--seconds', '10', '--seed', '-1'],
    ['daily-workload', '--seconds', '10', '--bogus'],
  ];

  for (const args of badCases) {
    const res = runBin(args);
    assert.equal(res.status, 2, `expected exit 2 for [${args.join(' ')}], got ${res.status}`);
    const body = parseJsonStdout(res);
    assert.equal(body.ok, false);
  }
});

test('valid invocations for all subcommands parse cleanly and fail safely on nonexistent bundle ID without sending input', () => {
  const validCases = [
    ['inspect', '--bundle-id', NONEXISTENT_BUNDLE],
    ['select-prefs', '--fps', '60', '--bundle-id', NONEXISTENT_BUNDLE],
    ['select-prefs', '--fps', '120', '--latest', 'on', '--bundle-id', NONEXISTENT_BUNDLE],
    ['select-prefs', '--fps', '60', '--mode', '0', '--bundle-id', NONEXISTENT_BUNDLE],
    ['select-prefs', '--fps', '60', '--mode', '4', '--latest', 'off', '--bundle-id', NONEXISTENT_BUNDLE],
    ['select-prefs', '--fps=120', '--mode=2', '--latest=on', '--keep-front', `--bundle-id=${NONEXISTENT_BUNDLE}`],
    ['select-prefs', '--fps', '120', '--mode', '1', '--bundle-id', NONEXISTENT_BUNDLE],
    ['connect', '--timeout', '2', '--bundle-id', NONEXISTENT_BUNDLE],
    ['disconnect', '--timeout', '4', '--keep-front', '--bundle-id', NONEXISTENT_BUNDLE],
    ['toggle-perf', '--open', 'true', '--bundle-id', NONEXISTENT_BUNDLE],
    ['toggle-perf', '--open=false', '--bundle-id', NONEXISTENT_BUNDLE],
    ['export-csv', '--sheet-timeout', '4', '--bundle-id', NONEXISTENT_BUNDLE],
    ['daily-workload', '--seconds', '30', '--seed', '12345', '--bundle-id', NONEXISTENT_BUNDLE],
    ['daily-workload', '--seconds=15', '--keep-front', `--bundle-id=${NONEXISTENT_BUNDLE}`],
  ];

  for (const args of validCases) {
    const res = runBin(args);
    assert.equal(
      res.status,
      1,
      `expected runtime exit 1 (not usage error 2) for [${args.join(' ')}], got ${res.status}: ${res.stdout}\n${res.stderr}`,
    );
    const body = parseJsonStdout(res);
    assert.equal(body.ok, false);
    assert.match(body.error, /not running|Accessibility permission|Event posting permission/i);
  }
});

test('cua-drive.swift references exact Uni Remote DOM IDs and enforces daily-workload safety invariants', () => {
  const src = fs.readFileSync(SWIFT_SRC, 'utf8');

  // Bundle ID & AX attribute contract.
  assert.ok(src.includes('"local.uniremote.desktop"'));
  assert.ok(src.includes('"AXDOMIdentifier"'));
  assert.ok(src.includes('"AXManualAccessibility"'));

  // Exact DOM IDs from src/renderer/index.html and src/renderer/performance.mjs
  // (plus optional #media-mode / #perf-media-mode handled gracefully when absent on main).
  for (const domId of [
    '"fps"',
    '"latest-frame"',
    '"local-cursor"',
    '"connect"',
    '"connect-error"',
    '"host"',
    '"resolution"',
    '"end"',
    '"cancel"',
    '"phase"',
    '"stage"',
    '"remote-video"',
    '"perf-toggle"',
    '"perf-hud"',
    '"perf-export"',
    '"perf-close"',
    '"perf-export-feedback"',
  ]) {
    assert.ok(src.includes(domId), `cua-drive.swift missing DOM id ${domId}`);
  }
  assert.ok(src.includes('"mediaModePresent"'), 'cua-drive.swift must report optional #media-mode presence');

  // Exact media-mode dropdown mapping: 0->0, 4->1, 2->2, 1->3.
  assert.match(src, /case 0:\s*return 0/);
  assert.match(src, /case 4:\s*return 1/);
  assert.match(src, /case 2:\s*return 2/);
  assert.match(src, /case 1:\s*return 3/);

  // Safety invariant: never synthesize Cmd/Ctrl shortcuts.
  assert.ok(!src.includes('.maskCommand'), 'cua-drive.swift must not synthesize Command shortcuts');
  assert.ok(!src.includes('.maskControl'), 'cua-drive.swift must not synthesize Control shortcuts');
  assert.ok(!src.includes('activateIgnoringOtherApps'), 'must not use deprecated activateIgnoringOtherApps');
});
