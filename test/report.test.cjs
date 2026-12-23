'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  serializeCsv,
  MAX_ROWS,
  CSV_COLUMNS,
  APPROVED_CODECS,
  APPROVED_LIMITATIONS,
} = require('../src/main/report.cjs');

const EXPECTED_COLUMNS = [
  'elapsedMs', 'intervalMs', 'ageSamples',
  'width',
  'height',
  'fps',
  'captureFps',
  'encodeFps',
  'sendFps',
  'receiveFps',
  'presentFps',
  'mbps',
  'sendMbps',
  'rtt',
  'controlRtt',
  'loss',
  'dropped',
  'freezes',
  'jitterMs',
  'bufferMs',
  'decodeMs',
  'encodeMs',
  'processingMs',
  'assemblyMs',
  'packetQueueMs',
  'frameAgeMs',
  'frameAgeP95Ms',
  'presentWaitMs',
  'lastFrameAgoMs',
  'frames',
  'jitterTargetMs',
  'codec',
  'powerEfficientEncoder',
  'powerEfficientDecoder',
  'limitation',
];

function makeFullRow(overrides = {}) {
  return {
    elapsedMs: 1000, intervalMs: 998.5, ageSamples: 60,
    width: 1920,
    height: 1080,
    fps: 60,
    captureFps: 60,
    encodeFps: 59.8,
    sendFps: 59.7,
    receiveFps: 59.6,
    presentFps: 59.5,
    mbps: 12.4,
    sendMbps: 12.6,
    rtt: 14.5,
    controlRtt: 18.2,
    loss: 0.25,
    dropped: 1,
    freezes: 0,
    jitterMs: 1.8,
    bufferMs: 8.5,
    decodeMs: 2.1,
    encodeMs: 3.4,
    processingMs: 10.6,
    assemblyMs: 0.9,
    packetQueueMs: 0.3,
    frameAgeMs: 21.4,
    frameAgeP95Ms: 29.7,
    presentWaitMs: 4.1,
    lastFrameAgoMs: 16.6,
    frames: 60,
    jitterTargetMs: 10,
    codec: 'H264',
    powerEfficientEncoder: true,
    powerEfficientDecoder: false,
    limitation: 'none',
    ...overrides,
  };
}

function splitCsvLines(csv) {
  assert.ok(csv.endsWith('\r\n'), 'CSV must end with RFC 4180 CRLF');
  assert.ok(!csv.startsWith('\uFEFF'), 'CSV must be plain UTF-8 without BOM');
  assert.equal(csv.replace(/\r\n/g, '').includes('\n'), false, 'CSV must not contain bare LF');
  assert.equal(csv.replace(/\r\n/g, '').includes('\r'), false, 'CSV must not contain bare CR');
  return csv.slice(0, -2).split('\r\n');
}

test('exports expected schema columns and empty rows produce header-only RFC4180 CSV', () => {
  assert.deepEqual(CSV_COLUMNS, EXPECTED_COLUMNS);
  assert.equal(MAX_ROWS, 1800);

  const csv = serializeCsv([]);
  const lines = splitCsvLines(csv);
  assert.equal(lines.length, 1);
  assert.equal(lines[0], EXPECTED_COLUMNS.join(','));
});

test('serializes full typed diagnostic rows accurately', () => {
  const row = makeFullRow({ freezes: -0, codec: 'AV1', powerEfficientEncoder: false, powerEfficientDecoder: true, limitation: 'bandwidth' });
  const csv = serializeCsv([row]);
  const lines = splitCsvLines(csv);

  assert.equal(lines.length, 2);
  const cells = lines[1].split(',');
  assert.equal(cells.length, EXPECTED_COLUMNS.length);

  const expectedValues = [
    '1000', '998.5', '60',
    '1920',
    '1080',
    '60',
    '60',
    '59.8',
    '59.7',
    '59.6',
    '59.5',
    '12.4',
    '12.6',
    '14.5',
    '18.2',
    '0.25',
    '1',
    '0',
    '1.8',
    '8.5',
    '2.1',
    '3.4',
    '10.6',
    '0.9',
    '0.3',
    '21.4',
    '29.7',
    '4.1',
    '16.6',
    '60',
    '10',
    'AV1',
    'false',
    'true',
    'bandwidth',
  ];
  assert.deepEqual(cells, expectedValues);
});

test('accepts all approved codec and limitation enum values', () => {
  const rows = APPROVED_CODECS.map((codec, idx) =>
    makeFullRow({
      elapsedMs: idx * 1000,
      codec,
      limitation: APPROVED_LIMITATIONS[idx % APPROVED_LIMITATIONS.length],
    })
  );

  const lines = splitCsvLines(serializeCsv(rows));
  assert.equal(lines.length, rows.length + 1);

  for (let i = 0; i < rows.length; i += 1) {
    const cells = lines[i + 1].split(',');
    assert.equal(cells[EXPECTED_COLUMNS.indexOf('codec')], APPROVED_CODECS[i]);
    assert.equal(
      cells[EXPECTED_COLUMNS.indexOf('limitation')],
      APPROVED_LIMITATIONS[i % APPROVED_LIMITATIONS.length]
    );
  }
});

test('serializes null, undefined, and missing fields as blank cells and supports null-prototype rows', () => {
  const nullProtoRow = Object.assign(Object.create(null), {
    elapsedMs: 500,
    fps: null,
    codec: null,
    powerEfficientEncoder: undefined,
    limitation: null,
  });

  const csv = serializeCsv([{}, nullProtoRow]);
  const lines = splitCsvLines(csv);
  assert.equal(lines.length, 3);

  const emptyCells = lines[1].split(',');
  assert.equal(emptyCells.length, EXPECTED_COLUMNS.length);
  assert.ok(emptyCells.every((cell) => cell === ''));

  const partialCells = lines[2].split(',');
  assert.equal(partialCells.length, EXPECTED_COLUMNS.length);
  assert.equal(partialCells[0], '500');
  for (let i = 1; i < partialCells.length; i += 1) {
    assert.equal(partialCells[i], '');
  }
});

test('keeps at most the 1800 most recent samples', () => {
  const rows = [];
  for (let i = 0; i < 2005; i += 1) {
    rows.push({ elapsedMs: i * 1000, fps: 60 });
  }

  const lines = splitCsvLines(serializeCsv(rows));
  assert.equal(lines.length, MAX_ROWS + 1);

  const firstDataCells = lines[1].split(',');
  const lastDataCells = lines[lines.length - 1].split(',');
  assert.equal(firstDataCells[0], String(205 * 1000));
  assert.equal(lastDataCells[0], String(2004 * 1000));
});

test('strips identifiers and arbitrary unallowlisted properties without leaking them', () => {
  const row = makeFullRow({
    userId: 'user-12345',
    sessionId: 'sess-secret',
    peerId: 'peer-abc',
    hostname: 'workstation.internal',
    ip: '192.168.1.42',
    token: 'bearer-xyz',
    notes: '=CMD|" /C calc"!A0',
    arbitraryString: 'should-not-appear',
  });

  const csv = serializeCsv([row]);
  const lines = splitCsvLines(csv);
  assert.equal(lines.length, 2);
  assert.equal(lines[0], EXPECTED_COLUMNS.join(','));
  assert.equal(lines[1].split(',').length, EXPECTED_COLUMNS.length);

  for (const forbidden of [
    'user-12345',
    'sess-secret',
    'peer-abc',
    'workstation.internal',
    '192.168.1.42',
    'bearer-xyz',
    'CMD',
    'calc',
    'should-not-appear',
    'userId',
    'sessionId',
  ]) {
    assert.equal(csv.includes(forbidden), false, `CSV must not contain ${forbidden}`);
  }
});

test('rejects non-array inputs and non-plain-object rows', () => {
  for (const badRows of [null, undefined, 'elapsedMs', 42, {}, true]) {
    assert.throws(() => serializeCsv(badRows), TypeError);
  }

  class CustomSample {
    constructor() {
      this.fps = 60;
    }
  }

  for (const badRow of [null, undefined, 'row', 123, true, [], new Date(), new Map(), new CustomSample()]) {
    assert.throws(() => serializeCsv([badRow]), TypeError);
  }

  const sparse = [];
  sparse[1] = { fps: 60 };
  assert.throws(() => serializeCsv(sparse), TypeError);
});

test('rejects unsafe numeric values and formula injection payloads', () => {
  const unsafeNumericValues = [
    NaN,
    Infinity,
    -Infinity,
    -1,
    -0.001,
    '60',
    '=1+1',
    '+1+1',
    '-1+1',
    '@SUM(A1:A2)',
    '\t=1+1',
    '\r\n=1+1',
    '=HYPERLINK("https://example.invalid")',
    true,
    false,
    {},
    [],
  ];

  for (const unsafe of unsafeNumericValues) {
    assert.throws(() => serializeCsv([{ fps: unsafe }]), Error);
  }
});

test('rejects unsupported codec, limitation, and boolean values including formula strings', () => {
  const unsafeCodecs = ['=H264', '+H264', '-H264', '@H264', 'H264\r\n=1+1', 'H264,evil', 'h264', 'MP4', '', 264, {}];
  for (const codec of unsafeCodecs) {
    assert.throws(() => serializeCsv([{ codec }]), Error);
  }

  const unsafeLimitations = ['=cpu', '+none', '-other', '@bandwidth', 'cpu\n=1+1', 'NONE', 'thermal', '', 0, {}];
  for (const limitation of unsafeLimitations) {
    assert.throws(() => serializeCsv([{ limitation }]), Error);
  }

  const unsafeBooleans = ['true', 'false', '=TRUE()', 1, 0, {}, []];
  for (const value of unsafeBooleans) {
    assert.throws(() => serializeCsv([{ powerEfficientEncoder: value }]), TypeError);
    assert.throws(() => serializeCsv([{ powerEfficientDecoder: value }]), TypeError);
  }
});

test('validates single-read getter safety and ensures no output cell starts with a formula trigger', () => {
  let reads = 0;
  const row = {};
  Object.defineProperty(row, 'fps', {
    enumerable: true,
    get() {
      reads += 1;
      return reads === 1 ? 60 : '=1+1';
    },
  });

  const csv = serializeCsv([row]);
  assert.equal(reads, 1);

  const lines = splitCsvLines(csv);
  for (const line of lines) {
    for (const cell of line.split(',')) {
      assert.doesNotMatch(cell, /^[=+\-@\t\r\n]/);
    }
  }
});
