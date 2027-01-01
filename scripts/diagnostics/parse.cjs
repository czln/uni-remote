'use strict';

// A strict reader for Uni Remote's own comma-free export format. Keep this
// portable so the standalone viewer can use the same code as the test suite.
function parseSession(text, schema) {
  if (typeof text !== 'string' || text.length > 2 * 1024 * 1024) {
    throw Error('请选择不超过 2 MB 的会话 CSV。');
  }
  const {CSV_COLUMNS, APPROVED_CODECS, APPROVED_LIMITATIONS, MAX_ROWS} = schema;
  const inputCounts = {inputMatched10s:128, inputSuperseded10s:128, inputExpired10s:128, inputPending:32};
  const flowCounts = {skipOther:65535,skipCredit:65535,skipLatest:65535,skipEncoder:65535,
    skipAdmission:65535,skipCodec:65535,tcpPeakBufferedBytes:0xffffffff,controlRttCount:1000};
  const flowTimes = {packetQueueP95Ms:30000,encodeP95Ms:30000,hostLoopLagMaxMs:30000,relayBlockedMs:30000,
    ackWaitP95Ms:60000,videoRttMaxMs:60000,viewerLoopLagMaxMs:60000,controlRttMaxMs:60000,controlRttAgeMs:60000};
  const audioCounts = {audioSendDropped:65535,audioUnderruns:65535,audioOverruns:65535};
  const audioRates = {audioSendPps:2000,audioRcvPps:2000};
  const nativeTransport = t => t === 'metal' || t === 'd3d11';
  const nativeStart = CSV_COLUMNS.indexOf('hostCpuPct');
  const validAxis = (size,source,transport) => Number.isInteger(size) && size >= 1 &&
    Number.isSafeInteger(source) && source >= 1 &&
    (transport==='d3d11' ? size<=16384 : size<=8192 && (transport==='metal' || size<=source));
  const v14 = CSV_COLUMNS.slice(0,CSV_COLUMNS.indexOf('freezeMaxMs')+1);
  const v13 = CSV_COLUMNS.slice(0,CSV_COLUMNS.indexOf('controlRttCount')+1);
  const v12 = CSV_COLUMNS.slice(0,CSV_COLUMNS.indexOf('displaySync')+1);
  const v11 = CSV_COLUMNS.slice(0,CSV_COLUMNS.indexOf('visibleAgeDurationMs')+1);
  const v10 = CSV_COLUMNS.slice(0,CSV_COLUMNS.indexOf('hostLateMs')+1);
  const v9 = CSV_COLUMNS.slice(0,CSV_COLUMNS.indexOf('drawableHeight')+1);
  const v8 = CSV_COLUMNS.slice(0,CSV_COLUMNS.indexOf('inputPending')+1);
  const v7 = CSV_COLUMNS.slice(0,CSV_COLUMNS.indexOf('hostSampleId')+1);
  const v6 = CSV_COLUMNS.slice(0,CSV_COLUMNS.indexOf('rttSamples')+1);
  const v5 = CSV_COLUMNS.slice(0,CSV_COLUMNS.indexOf('targetKbps')+1);
  const v4 = CSV_COLUMNS.slice(0,CSV_COLUMNS.indexOf('presentIntervalSamples')+1);
  const intervalPreview = v4.filter(k=>k!=='captureCoalesced');
  const v3 = CSV_COLUMNS.slice(0,CSV_COLUMNS.indexOf('tcpBufferedBytes')+1);
  const v2 = CSV_COLUMNS.slice(0,CSV_COLUMNS.indexOf('limitation')+1);
  const legacy = v2.filter(k => k !== 'intervalMs' && k !== 'ageSamples')
    .map(k => k === 'powerEfficientEncoder' ? 'hardware' : k);
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/, MAX_ROWS + 3);
  const header = lines.shift();
  const columns = header === CSV_COLUMNS.join(',') ? CSV_COLUMNS
    : header === v14.join(',') ? v14
    : header === v13.join(',') ? v13
    : header === v12.join(',') ? v12
    : header === v11.join(',') ? v11
    : header === v10.join(',') ? v10
    : header === v9.join(',') ? v9
    : header === v8.join(',') ? v8
    : header === v7.join(',') ? v7
    : header === v6.join(',') ? v6
    : header === v5.join(',') ? v5
    : header === v4.join(',') ? v4
    : header === intervalPreview.join(',') ? intervalPreview
    : header === v3.join(',') ? v3
    : header === v2.join(',') ? v2
    : header === legacy.join(',') ? legacy : null;
  if (!columns) throw Error('列名不匹配，请选择 Uni Remote 面板导出的会话 CSV。');
  if (lines.at(-1) === '') lines.pop();
  if (lines.length < 1 || lines.length > MAX_ROWS) throw Error('记录条数应在 1 到 1,800 之间。');
  let previous = -1, lastHostId = 0;
  return lines.map((line, index) => {
    const fail = () => { throw Error('第 ' + (index + 2) + ' 行的采样格式无效。'); };
    const cells = line.split(',', columns.length + 1);
    if (cells.length !== columns.length) fail();
    const row = Object.fromEntries(CSV_COLUMNS.map(k => [k, null]));
    for (let i = 0; i < columns.length; i++) {
      const key = columns[i], value = cells[i];
      if (value === '') continue;
      if (key === 'hardware' || key === 'powerEfficientEncoder' || key === 'powerEfficientDecoder' ||
          key === 'displaySync' || key === 'audioHostActive' || key === 'audioActive') {
        if (value !== 'true' && value !== 'false') fail();
        // The early hardware flag and the final energy efficiency flag differ.
        if (key !== 'hardware') row[key] = value === 'true';
      } else if (key === 'transport') {
        if (!nativeTransport(value) && value!=='webrtc') fail();
        row[key]=value;
      } else if (key === 'codec' || key === 'limitation') {
        const allowed = key === 'codec' ? APPROVED_CODECS : APPROVED_LIMITATIONS;
        if (!allowed.includes(value)) fail();
        row[key] = value;
      } else {
        const number = Number(value);
        if (value !== String(number) || !Number.isFinite(number) || number < 0 ||
            number > (key === 'loss' ? 100 : Number.MAX_SAFE_INTEGER)) fail();
        if (key === 'captureCoalesced' && (!Number.isInteger(number) || number > 65535)) fail();
        if ((key === 'mediaAckMs' || key === 'mediaAckP95Ms') && number > 30000) fail();
        if (key === 'targetKbps' && (!Number.isInteger(number) || number < 500 || number > 160000)) fail();
        if (Object.hasOwn(inputCounts,key) && (!Number.isInteger(number) || number > inputCounts[key])) fail();
        if (Object.hasOwn(flowCounts,key) && (!Number.isInteger(number) || number > flowCounts[key])) fail();
        if (Object.hasOwn(flowTimes,key) && number > flowTimes[key]) fail();
        if (nativeStart >= 0 && i >= nativeStart) {
          if (!nativeTransport(row.transport)) fail();
          if (key.endsWith('Ms')) {
            if (number > 60000) fail();
          } else if (key.endsWith('CpuPct')) {
            if (number > 6400) fail();
          } else if (Object.hasOwn(audioCounts, key)) {
            if (!Number.isInteger(number) || number > audioCounts[key]) fail();
          } else if (Object.hasOwn(audioRates, key)) {
            if (number > audioRates[key]) fail();
          } else fail();
        }
        if (key === 'rttSamples' && (!Number.isInteger(number) || number > 64)) fail();
        if (key.startsWith('rtt') && key.endsWith('Ms') && number > 8000) fail();
        if (key === 'hostIntervalMs' && (number < 1 || number > 60000)) fail();
        if (key === 'hostSampleAgeMs' && number > 2500) fail();
        if (key === 'hostSampleId' && (!Number.isSafeInteger(number) || number < 1)) fail();
        if (key === 'presentIntervalSamples' && (!Number.isInteger(number) || number > 2048)) fail();
        if (key.startsWith('presentInterval') && key.endsWith('Ms') && (!number || number > 500)) fail();
        row[key] = number;
      }
    }
    if (row.elapsedMs == null || row.elapsedMs < previous) fail();
    if ((row.displaySync != null || row.audioHostActive != null || row.audioActive != null) &&
        !nativeTransport(row.transport)) fail();
    if (row.drawableWidth != null || row.drawableHeight != null) {
      if (!validAxis(row.drawableWidth,row.width,row.transport) ||
          !validAxis(row.drawableHeight,row.height,row.transport)) fail();
    }
    if (row.hostLateMs!=null && (
      !Number.isInteger(row.hostLateMs) || row.hostLateMs<1 || row.hostLateMs>500 ||
      !nativeTransport(row.transport) || row.hostSampleId==null || row.hostSampleAgeMs==null || row.hostIntervalMs==null
    )) fail();
    // Match the viewer-only export contract, leaving older columns untouched.
    const {visibleAgeP95Ms:p95, visibleAgeOver50Pct:over50,
      visibleAgeOver100Pct:over100, visibleAgeDurationMs:span}=row;
    if (p95!=null || over50!=null || over100!=null || span!=null) {
      if (!nativeTransport(row.transport) || row.clockBoundMs==null || !(row.presentFps>0) ||
          !Number.isInteger(row.ageSamples) || row.ageSamples<1 || row.ageSamples>2048 ||
          !Number.isInteger(row.presentIntervalSamples) || row.presentIntervalSamples<1 || row.presentIntervalSamples>2048 ||
          p95==null || p95>10500 || over50==null || over50>100 || over100==null || over100>over50 ||
          !(span>0 && span<=10000)) fail();
    }
    if (row.hostSampleId != null) {
      if (row.hostSampleId <= lastHostId) fail();
      lastHostId = row.hostSampleId;
    }
    previous = row.elapsedMs;
    return row;
  });
}

if (typeof module !== 'undefined') module.exports = {parseSession};
