'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const schema = require('../src/main/report.cjs');
const {parseSession} = require('../scripts/diagnostics/parse.cjs');
const {
  serializeCsv,
  MAX_ROWS,
  CSV_COLUMNS,
  APPROVED_CODECS,
  APPROVED_LIMITATIONS,
} = schema;

const FLOW_COLUMNS=[
  'skipOther','skipCredit','skipLatest','skipEncoder','skipAdmission','skipCodec',
  'packetQueueP95Ms','encodeP95Ms','hostLoopLagMaxMs','relayBlockedMs','tcpPeakBufferedBytes',
  'ackWaitP95Ms','videoRttMaxMs','viewerLoopLagMaxMs','controlRttMaxMs','controlRttAgeMs','controlRttCount',
  'hostCpuPct','viewerCpuPct','intervalP99Ms','visibleAgeP50Ms','visibleAgeP99Ms','inputFrameP99Ms','freezeMaxMs',
  'audioHostActive','audioSendPps','audioSendDropped',
  'audioActive','audioRcvPps','audioBufMs','audioUnderruns','audioOverruns'
];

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
  'transport','captureMs','captureDropped','transitMs','renderMs','clockBoundMs',
  'inputFrameMs','inputFrameP95Ms','inputSamples','captureQueueMs','transitP95Ms',
  'tcpPackets','tcpRetransmits','tcpRetransmitBytes','tcpBufferedBytes',
  'captureCoalesced',
  'presentIntervalMs','presentIntervalP95Ms','presentIntervalMaxMs','presentIntervalSamples',
  'mediaAckMs','mediaAckP95Ms','targetKbps',
  'rttP50Ms','rttP95Ms','rttMaxMs','rttSamples',
  'hostIntervalMs','hostSampleAgeMs','hostSampleId',
  'inputMatched10s','inputSuperseded10s','inputExpired10s','inputPending',
  'drawableWidth','drawableHeight',
  'hostLateMs',
  'visibleAgeP95Ms','visibleAgeOver50Pct','visibleAgeOver100Pct','visibleAgeDurationMs',
  'displaySync',
  ...FLOW_COLUMNS,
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
    transport:'metal', captureMs:2, captureDropped:0, transitMs:3, renderMs:4, clockBoundMs:1,
    inputFrameMs:24,inputFrameP95Ms:37,inputSamples:9,captureQueueMs:4,transitP95Ms:10,
    tcpPackets:12456,tcpRetransmits:1,tcpRetransmitBytes:1300,tcpBufferedBytes:2048,
    captureCoalesced:4,
    presentIntervalMs:16.667,presentIntervalP95Ms:22.002,presentIntervalMaxMs:50,presentIntervalSamples:59,
    mediaAckMs:8.125,mediaAckP95Ms:12.75,targetKbps:28500,
    rttP50Ms:4.123,rttP95Ms:22.03,rttMaxMs:115.005,rttSamples:48,
    hostIntervalMs:1000.375,hostSampleAgeMs:8.5,hostSampleId:1,
    inputMatched10s:9,inputSuperseded10s:2,inputExpired10s:0,inputPending:1,
    drawableWidth:1280,drawableHeight:720,
    hostLateMs:null,
    visibleAgeP95Ms:null,visibleAgeOver50Pct:null,visibleAgeOver100Pct:null,visibleAgeDurationMs:null,
    displaySync:null,
    ...Object.fromEntries(FLOW_COLUMNS.map(key=>[key,null])),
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
  const row = makeFullRow({ freezes: -0, codec: 'AV1', powerEfficientEncoder: false, powerEfficientDecoder: true, limitation: 'bandwidth',
    visibleAgeP95Ms:53.125,visibleAgeOver50Pct:5.4,visibleAgeOver100Pct:0,visibleAgeDurationMs:9811.5,displaySync:false });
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
    'metal','2','0','3','4','1','24','37','9','4','10','12456','1','1300','2048',
    '4','16.667','22.002','50','59',
    '8.125','12.75','28500',
    '4.123','22.03','115.005','48',
    '1000.375','8.5','1',
    '9','2','0','1',
    '1280','720',
    '',
    '53.125','5.4','0','9811.5',
    'false',
    ...FLOW_COLUMNS.map(()=>''),
  ];
  assert.deepEqual(cells, expectedValues);
});

test('continuous presentation timing round-trips while previous native exports keep missing intervals', () => {
  const csv=serializeCsv([makeFullRow(),{elapsedMs:2000,presentIntervalSamples:0}]);
  const [active,idle]=parseSession(csv,schema);
  assert.equal(active.presentIntervalMs,16.667);
  assert.equal(active.presentIntervalP95Ms,22.002);
  assert.equal(active.presentIntervalMaxMs,50);
  assert.equal(active.presentIntervalSamples,59);
  assert.equal(idle.presentIntervalSamples,0);
  assert.equal(idle.presentIntervalMs,null);
  const lines=splitCsvLines(csv);
  assert.equal(active.mediaAckMs,8.125);
  assert.equal(active.mediaAckP95Ms,12.75);
  assert.equal(active.targetKbps,28500);
  assert.equal(active.rttP50Ms,4.123);
  assert.equal(active.rttP95Ms,22.03);
  assert.equal(active.rttMaxMs,115.005);
  assert.equal(active.rttSamples,48);
  assert.equal(active.hostIntervalMs,1000.375);
  assert.equal(active.hostSampleAgeMs,8.5);
  assert.equal(active.hostSampleId,1);
  assert.equal(active.hostLateMs,null);
  const v14=lines.map(l=>l.split(',').slice(0,EXPECTED_COLUMNS.indexOf('freezeMaxMs')+1));
  assert.equal(v14[0].length,101);
  assert.deepEqual(parseSession(v14.map(cells=>cells.join(',')).join('\n'),schema),[active,idle]);
  const v13=lines.map(l=>l.split(',').slice(0,EXPECTED_COLUMNS.indexOf('controlRttCount')+1));
  assert.equal(v13[0].length,94);
  assert.deepEqual(parseSession(v13.map(cells=>cells.join(',')).join('\n'),schema),[active,idle]);
  const v12=lines.map(l=>l.split(',').slice(0,EXPECTED_COLUMNS.indexOf('displaySync')+1));
  assert.equal(v12[0].length,77);
  assert.deepEqual(parseSession(v12.map(cells=>cells.join(',')).join('\n'),schema),[active,idle]);
  const v11=lines.map(l=>l.split(',').slice(0,EXPECTED_COLUMNS.indexOf('visibleAgeDurationMs')+1));
  assert.equal(v11[0].length,76);
  assert.deepEqual(parseSession(v11.map(cells=>cells.join(',')).join('\n'),schema),[active,idle]);
  const v10=lines.map(l=>l.split(',').slice(0,EXPECTED_COLUMNS.indexOf('hostLateMs')+1));
  assert.equal(v10[0].length,72);
  assert.deepEqual(parseSession(v10.map(cells=>cells.join(',')).join('\n'),schema),[active,idle]);
  const v9=lines.map(l=>l.split(',').slice(0,EXPECTED_COLUMNS.indexOf('drawableHeight')+1));
  const [withDrawable]=parseSession(v9.map(cells=>cells.join(',')).join('\n'),schema);
  assert.equal(v9[0].length,71);
  assert.deepEqual(withDrawable,active);
  const v8=lines.map(l=>l.split(',').slice(0,EXPECTED_COLUMNS.indexOf('inputPending')+1));
  const [withInputCounts]=parseSession(v8.map(cells=>cells.join(',')).join('\n'),schema);
  assert.equal(withInputCounts.inputMatched10s,9);
  assert.equal(withInputCounts.inputExpired10s,0);
  assert.equal(withInputCounts.drawableWidth,null);
  assert.equal(withInputCounts.drawableHeight,null);
  const v7=v8.map(cells=>cells.slice(0,-4));
  const [withHostTime]=parseSession(v7.map(cells=>cells.join(',')).join('\n'),schema);
  assert.equal(withHostTime.hostSampleId,1);
  for (const key of EXPECTED_COLUMNS.slice(v7[0].length)) assert.equal(withHostTime[key],null);
  const v6=v7.map(cells=>cells.slice(0,-3));
  const [withHeartbeat]=parseSession(v6.map(cells=>cells.join(',')).join('\n'),schema);
  assert.equal(withHeartbeat.rttSamples,48);
  for (const key of EXPECTED_COLUMNS.slice(v6[0].length)) assert.equal(withHeartbeat[key],null);
  const v5=v6.map(cells=>cells.slice(0,-4));
  const [withFeedback]=parseSession(v5.map(cells=>cells.join(',')).join('\n'),schema);
  assert.equal(withFeedback.mediaAckMs,8.125);
  assert.equal(withFeedback.targetKbps,28500);
  assert.equal(withFeedback.rtt,14.5);
  for (const key of EXPECTED_COLUMNS.slice(v5[0].length)) assert.equal(withFeedback[key],null);
  const v4=v5.map(cells=>cells.slice(0,-3));
  const [previous]=parseSession(v4.map(cells=>cells.join(',')).join('\n'),schema);
  assert.equal(previous.presentIntervalMs,16.667);
  assert.equal(previous.captureCoalesced,4);
  for (const key of EXPECTED_COLUMNS.slice(v4[0].length)) assert.equal(previous[key],null);
  const preview=v4.map(cells=>cells.filter((_,i)=>EXPECTED_COLUMNS[i]!=='captureCoalesced').join(',')).join('\n');
  const [previewRow]=parseSession(preview,schema);
  assert.equal(previewRow.presentIntervalSamples,59);
  assert.equal(previewRow.captureCoalesced,null);
  const older=v4.map(cells=>cells.slice(0,-5).join(',')).join('\n');
  const [legacy]=parseSession(older,schema);
  assert.equal(legacy.tcpBufferedBytes,2048);
  assert.equal(legacy.transport,'metal');
  const v3Length=EXPECTED_COLUMNS.indexOf('tcpBufferedBytes')+1;
  for (const key of EXPECTED_COLUMNS.slice(v3Length)) assert.equal(legacy[key],null);
  for (let n=v3Length+1;n<EXPECTED_COLUMNS.length;n++) {
    if ([v4,v5,v6,v7,v8,v9,v10,v11,v12,v13,v14].some(version=>version[0].length===n)) continue;
    const partial=lines.map(l=>l.split(',').slice(0,n).join(',')).join('\n');
    assert.throws(()=>parseSession(partial,schema));
  }
});

test('export and import reject impossible continuous presentation and media feedback fields', () => {
  const [header,raw]=splitCsvLines(serializeCsv([makeFullRow()]));
  for (const key of EXPECTED_COLUMNS.slice(EXPECTED_COLUMNS.indexOf('presentIntervalMs'),EXPECTED_COLUMNS.indexOf('visibleAgeP95Ms'))) {
    const invalid=key==='presentIntervalSamples' ? [2049,0.5,-1] :
      key==='hostIntervalMs' ? [0,0.99,60000.01,-1] :
      key==='hostSampleId' ? [0,1.5,Number.MAX_SAFE_INTEGER+1,-1] :
      key==='hostSampleAgeMs' ? [2500.01,-1] :
      key==='hostLateMs' ? [0,1.5,-1,501] :
      key.startsWith('drawable') ? [0,-1,1.5,8193] :
      key==='inputPending' ? [33,0.5,-1] :
      key.startsWith('input') ? [129,0.5,-1] :
      key==='rttSamples' ? [65,0.5,-1] :
      key.startsWith('rtt') ? [8000.001,-1] :
      key==='targetKbps' ? [499,160001,500.5,-1] :
      key.startsWith('mediaAck') ? [30000.001,-1] : [500.001,0,-1];
    for (const val of invalid) {
      assert.throws(()=>serializeCsv([makeFullRow({[key]:val})]),TypeError);
      const cells=raw.split(',');
      cells[EXPECTED_COLUMNS.indexOf(key)]=String(val);
      assert.throws(()=>parseSession(header+'\n'+cells.join(','),schema));
    }
  }
  const row=makeFullRow({presentIntervalMaxMs:500,presentIntervalSamples:2048,
    mediaAckMs:0,mediaAckP95Ms:30000,targetKbps:160000,
    rttP50Ms:0,rttP95Ms:50,rttMaxMs:8000,rttSamples:64,
    hostIntervalMs:60000,hostSampleAgeMs:2500,hostSampleId:Number.MAX_SAFE_INTEGER,
    inputMatched10s:128,inputSuperseded10s:128,inputExpired10s:128,inputPending:32});
  assert.deepEqual(parseSession(serializeCsv([row]),schema),[row]);
});

test('late arrivals round-trip only for complete and ordered Metal host reports',()=>{
  const rows=[
    makeFullRow({hostLateMs:1,hostSampleAgeMs:0}),
    makeFullRow({elapsedMs:2000,hostSampleId:2}),
    makeFullRow({elapsedMs:3000,hostSampleId:4,hostLateMs:500,hostSampleAgeMs:0})
  ];
  const csv=serializeCsv(rows);
  const [header,first,onTime,last]=splitCsvLines(csv);
  assert.equal(header.split(',').length,EXPECTED_COLUMNS.length);
  assert.deepEqual([first,onTime,last].map(line=>line.split(',')[EXPECTED_COLUMNS.indexOf('hostLateMs')]),['1','','500']);
  assert.deepEqual(parseSession(csv,schema),rows);
  for (const [key,value] of [['hostSampleId',null],['hostIntervalMs',null],['hostSampleAgeMs',null],
    ['transport',null],['transport','webrtc']]) {
    assert.throws(()=>serializeCsv([{...rows[0],[key]:value}]),TypeError);
    const cells=first.split(',');
    cells[EXPECTED_COLUMNS.indexOf(key)]=value??'';
    assert.throws(()=>parseSession(header+'\n'+cells.join(','),schema));
  }
  assert.throws(()=>serializeCsv([rows[0],rows[1],{...rows[2],hostSampleId:2}]),/host sample/);
});

test('visible age export and import require one complete calibrated Metal observation',()=>{
  const age={visibleAgeP95Ms:83.375,visibleAgeOver50Pct:8.5,visibleAgeOver100Pct:1.25,visibleAgeDurationMs:9900.125};
  const base=makeFullRow(age);
  const [header,raw]=splitCsvLines(serializeCsv([base]));
  const csv=changes=>{
    const cells=raw.split(',');
    for (const [key,value] of Object.entries(changes)) cells[EXPECTED_COLUMNS.indexOf(key)]=value??'';
    return header+'\n'+cells.join(',');
  };
  const invalid=changes=>{
    assert.throws(()=>serializeCsv([{...base,...changes}]),TypeError);
    assert.throws(()=>parseSession(csv(changes),schema),/采样格式无效/);
  };
  for (const [key,values] of Object.entries({
    visibleAgeP95Ms:[10500.001],visibleAgeDurationMs:[0,10000.001],
    visibleAgeOver50Pct:[100.001,1],visibleAgeOver100Pct:[100.001,8.501],
    presentFps:[0],clockBoundMs:[],ageSamples:[0,1.5,2049],presentIntervalSamples:[0,1.5,2049],
  })) {
    for (const value of [null,...values,-0.01,NaN,Infinity,true,'=1']) invalid({[key]:value});
  }
  invalid({transport:null});
  invalid({transport:'webrtc'});
  invalid({visibleAgeOver50Pct:100.01,visibleAgeOver100Pct:100.01});
  // Every partial combination is invalid even when the populated values are zero.
  const keys=Object.keys(age);
  for (let bits=1;bits<15;bits++) {
    invalid(Object.fromEntries(keys.map((key,i)=>[key,bits&(1<<i)?(i===3?1:0):null])));
  }
  const upper=makeFullRow({visibleAgeP95Ms:10500,visibleAgeOver50Pct:100,visibleAgeOver100Pct:100,
    visibleAgeDurationMs:10000,ageSamples:2048,presentIntervalSamples:2048});
  const lower=makeFullRow({visibleAgeP95Ms:0,visibleAgeOver50Pct:0,visibleAgeOver100Pct:0,
    visibleAgeDurationMs:0.001,clockBoundMs:0,presentFps:0.05,ageSamples:1,presentIntervalSamples:1});
  for (const row of [base,upper,lower,{elapsedMs:1,transport:'webrtc'},
      {elapsedMs:1,transport:'metal',ageSamples:0,presentIntervalSamples:0,presentFps:0}]) {
    const decoded=parseSession(serializeCsv([row]),schema)[0];
    for (const k of keys) assert.equal(decoded[k],row[k]??null);
  }
});

test('a 72-column backfilled row retains every original value without inventing visible age',()=>{
  const [names,values]=splitCsvLines(serializeCsv([makeFullRow({hostLateMs:7})]))
    .map(line=>line.split(',').slice(0,72).join(','));
  const [prior]=parseSession('\uFEFF'+names+'\n'+values+'\n',schema);
  assert.equal(prior.hostLateMs,7);
  for (const key of EXPECTED_COLUMNS.slice(72)) assert.equal(prior[key],null);
  assert.deepEqual(splitCsvLines(serializeCsv([prior])),
    [EXPECTED_COLUMNS.join(','),values+','.repeat(EXPECTED_COLUMNS.length-72)]);
  for(const n of [1,2,3]) {
    const tail=EXPECTED_COLUMNS.slice(72,72+n).join(',');
    assert.throws(()=>parseSession(names+','+tail+'\n'+values+','.repeat(n),schema),/列名不匹配/);
  }
});

test('sync state survives async and chunked CSV export without confusing false and missing',async()=>{
  const rows=[true,false,undefined,null].map((displaySync,i)=>({
    elapsedMs:1000*(i+1),transport:'metal',displaySync
  }));
  rows.push({elapsedMs:5000,transport:'webrtc'});
  const csv=serializeCsv(rows);
  assert.equal(await schema.serializeCsvAsync(rows),csv);
  assert.equal(await schema.serializeCsvChunks([rows.slice(0,1),rows.slice(1)]),csv);
  const lines=splitCsvLines(csv);
  const sync=EXPECTED_COLUMNS.indexOf('displaySync');
  assert.deepEqual(lines.map(l=>l.split(',')[sync]),['displaySync','true','false','','','']);
  const replaceSync=(line,value)=>{
    const cells=line.split(',');
    cells[sync]=value;
    return lines[0]+'\n'+cells.join(',');
  };
  assert.deepEqual(parseSession(csv,schema).map(r=>r.displaySync),[true,false,null,null,null]);
  const invalid={transport:'metal',displaySync:'false'};
  await assert.rejects(schema.serializeCsvChunks([rows,[invalid]]),/Invalid performance sample at row 5/);
  for (const displaySync of [true,false]) {
    assert.throws(()=>serializeCsv([{displaySync}]),TypeError);
    assert.throws(()=>serializeCsv([{transport:'webrtc',displaySync}]),TypeError);
    assert.throws(()=>parseSession(replaceSync(lines.at(-1),displaySync),schema),/采样格式无效/);
  }
  for (const value of ['TRUE','FALSE','0','1','yes','false ','=TRUE()']) {
    assert.throws(()=>parseSession(replaceSync(lines[3],value),schema),/采样格式无效/);
  }
});

test('legacy 76-column Metal rows keep existing visible age with sync unknown',()=>{
  const row=makeFullRow({visibleAgeP95Ms:36.1,visibleAgeOver50Pct:4,
    visibleAgeOver100Pct:0,visibleAgeDurationMs:8731.5});
  const legacy=splitCsvLines(serializeCsv([row])).map(line=>line.split(',').slice(0,76).join(','));
  assert.deepEqual(parseSession(legacy.join('\r\n'),schema),[row]);
  assert.deepEqual(splitCsvLines(serializeCsv(parseSession(legacy.join('\n'),schema))),
    [EXPECTED_COLUMNS.join(','),legacy[1]+','.repeat(EXPECTED_COLUMNS.length-76)]);
});

test('transport measurements round-trip in chunks and remain missing in 77-column reports',async()=>{
  const row=makeFullRow({displaySync:false,captureDropped:15,
    skipOther:0,skipCredit:1,skipLatest:2,skipEncoder:3,skipAdmission:4,skipCodec:5,
    packetQueueP95Ms:0.5,encodeP95Ms:20,hostLoopLagMaxMs:2.5,relayBlockedMs:0,tcpPeakBufferedBytes:12000,
    ackWaitP95Ms:1.25,videoRttMaxMs:83.5,viewerLoopLagMaxMs:2,controlRttMaxMs:75.5,controlRttAgeMs:47,controlRttCount:7});
  const next=makeFullRow({elapsedMs:2000,hostSampleId:2,controlRttCount:0});
  const report=serializeCsv([row,next]);
  assert.equal(await schema.serializeCsvChunks([[row],[next]]),report);
  assert.deepEqual(parseSession(report,schema),[row,next]);
  const legacy=splitCsvLines(report).map(line=>line.split(',').slice(0,77).join(','));
  const [old]=parseSession(legacy.join('\n'),schema);
  assert.equal(old.displaySync,false);
  assert.equal(old.captureDropped,15);
  for (const key of FLOW_COLUMNS) assert.equal(old[key],null,key);
});

test('latency tail and CPU metrics survive chunking while 94-column v13 reports stay readable',async()=>{
  const rows=Array.from({length:5},(_,i)=>makeFullRow({
    elapsedMs:1000*(i+1),hostSampleId:i+1,
    hostCpuPct:119.5,viewerCpuPct:40.375,intervalP99Ms:112.35,visibleAgeP50Ms:45.5,
    visibleAgeP99Ms:125,inputFrameP99Ms:188.2,freezeMaxMs:102.5,controlRttCount:7
  }));
  const csv=await schema.serializeCsvChunks([rows.slice(0,3),rows.slice(3)]);
  assert.deepEqual(parseSession(csv,schema),rows);
  const prior=splitCsvLines(csv).map(line=>line.split(',').slice(0,94).join(',')).join('\n');
  const [old]=parseSession(prior,schema);
  assert.equal(old.controlRttCount,7);
  for (const key of EXPECTED_COLUMNS.slice(94)) assert.equal(old[key],null,key);
});

test('export and import require both drawable axes and valid source dimensions',()=>{
  const row=makeFullRow({width:8193,height:8193,drawableWidth:1,drawableHeight:8192});
  const csv=serializeCsv([row]);
  assert.deepEqual(parseSession(csv,schema),[row]);
  const [header,raw]=splitCsvLines(csv);
  for (const [key,value] of [['width',null],['height',null],['drawableWidth',null],['drawableHeight',null],
    ['height',8192.1],['width',0],['drawableWidth',8193],['drawableHeight',8193]]) {
    assert.throws(()=>serializeCsv([{...row,[key]:value}]),TypeError);
    const cells=raw.split(',');
    cells[EXPECTED_COLUMNS.indexOf(key)]=value??'';
    assert.throws(()=>parseSession(header+'\n'+cells.join(','),schema));
  }
});

test('accepts all approved codec and limitation enum values', () => {
  const rows = APPROVED_CODECS.map((codec, idx) =>
    makeFullRow({
      elapsedMs: idx * 1000, hostSampleId: idx + 1,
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
    assert.throws(() => serializeCsv([{ transport:'metal', displaySync:value }]), TypeError);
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

test('host report ids may skip reports but never repeat across missing fields',()=>{
  const series=[{hostSampleId:5},{}, {hostSampleId:8}];
  assert.doesNotThrow(()=>serializeCsv(series));
  for (const hostSampleId of [4,5]) assert.throws(()=>serializeCsv([series[0],{}, {hostSampleId}]),/host sample/);
});

test('a low-tier Metal stream retains the upscaled fullscreen drawable through CSV export',()=>{
  const row=makeFullRow({transport:'metal',width:1512,height:948,drawableWidth:3024,drawableHeight:1898});
  assert.deepEqual(parseSession(serializeCsv([row]),schema),[row]);
});
