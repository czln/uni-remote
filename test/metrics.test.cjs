'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  METRIC_KEYS,
  HOST_STATS_KEYS,
  CODECS,
  LIMITATIONS,
  emptyMetrics,
  sanitizeHostStats,
  sanitizeControlRtt,
  sanitizeMetrics,
} = require('../src/main/metrics.cjs');

const hostFlow={
  skipOther:65535, skipCredit:65535, skipLatest:65535,
  skipEncoder:65535, skipAdmission:65535, skipCodec:65535,
  packetQueueP95Ms:30000, encodeP95Ms:30000, hostLoopLagMaxMs:30000,
  relayBlockedMs:30000, tcpPeakBufferedBytes:0xffffffff
};
const viewerFlow={
  ackWaitP95Ms:60000, videoRttMaxMs:60000, viewerLoopLagMaxMs:60000,
  controlRttMaxMs:60000, controlRttAgeMs:60000, controlRttCount:1000
};
const hostNative={
  hostCpuPct:151.25
};
const viewerNative={
  viewerCpuPct:35.5, intervalP99Ms:42.75, visibleAgeP50Ms:42.5,
  visibleAgeP99Ms:91.1, inputFrameP99Ms:117.5, freezeMaxMs:80
};
const hostAudio={
  audioHostActive:true, audioSendPps:100, audioSendDropped:0
};
const viewerAudio={
  audioActive:true, audioRcvPps:100, audioBufMs:18.5, audioUnderruns:0, audioOverruns:0
};
const missingFlow=Object.fromEntries(Object.keys({...hostFlow,...hostNative,...hostAudio}).map(key=>[key,null]));

test('shared metric schema defines the exact flat keys and null defaults', () => {
  const expected = [
    'elapsedMs', 'intervalMs', 'ageSamples', 'width', 'height', 'fps',
    'captureFps', 'encodeFps', 'sendFps', 'receiveFps', 'presentFps',
    'mbps', 'sendMbps', 'rtt', 'controlRtt', 'loss', 'dropped', 'freezes',
    'jitterMs', 'bufferMs', 'decodeMs', 'encodeMs', 'processingMs',
    'assemblyMs', 'packetQueueMs', 'frameAgeMs', 'frameAgeP95Ms',
    'presentWaitMs', 'lastFrameAgoMs', 'frames', 'jitterTargetMs',
    'codec', 'powerEfficientEncoder', 'powerEfficientDecoder', 'limitation',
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
  ...Object.keys(hostFlow), ...Object.keys(viewerFlow),
  ...Object.keys(hostNative), ...Object.keys(viewerNative),
  ...Object.keys(hostAudio), ...Object.keys(viewerAudio),
  ];
  assert.deepEqual([...METRIC_KEYS], expected);
  assert.deepEqual([...HOST_STATS_KEYS], [
    'captureFps', 'encodeFps', 'sendFps', 'sendMbps',
    'encodeMs', 'packetQueueMs', 'powerEfficientEncoder', 'limitation',
    'captureMs','captureDropped','captureQueueMs','captureCoalesced',
  'tcpPackets','tcpRetransmits','tcpRetransmitBytes','tcpBufferedBytes',
  'mediaAckMs','mediaAckP95Ms','targetKbps',
  'hostIntervalMs','hostSampleId',
  ...Object.keys(hostFlow),
  ...Object.keys(hostNative),
  ...Object.keys(hostAudio),
  ]);
  assert.deepEqual([...CODECS], ['H264', 'H265', 'VP8', 'VP9', 'AV1']);
  assert.deepEqual([...LIMITATIONS], ['none', 'cpu', 'bandwidth', 'other']);

  const empty = emptyMetrics();
  assert.deepEqual(Object.keys(empty), expected);
  for (const key of expected) assert.equal(empty[key], null);
});

test('sanitizeHostStats validates allowlist, bounds, types, and strips extra keys', () => {
  const valid = {
    captureFps: 120,
    encodeFps: 119.5,
    sendFps: 119.5,
    sendMbps: 42.75,
    encodeMs: 2.4,
    packetQueueMs: -0,
    mediaAckMs: 7.25, mediaAckP95Ms: 9.875, targetKbps: 27500,
    hostIntervalMs:999.5,hostSampleId:2,hostSampleAgeMs:300,
    powerEfficientEncoder: true,
    limitation: 'none',
    extra: 'ignored',
  };
  assert.deepEqual(sanitizeHostStats(valid), {
    ...missingFlow,
    captureFps: 120,
    encodeFps: 119.5,
    sendFps: 119.5,
    sendMbps: 42.75,
    encodeMs: 2.4,
    packetQueueMs: 0,
    mediaAckMs: 7.25, mediaAckP95Ms: 9.875, targetKbps: 27500,
    hostIntervalMs:999.5,hostSampleId:2,
    captureMs:null, captureDropped:null, captureCoalesced:null, captureQueueMs:null,
    tcpPackets:null,tcpRetransmits:null,tcpRetransmitBytes:null,tcpBufferedBytes:null,
    powerEfficientEncoder: true,
    limitation: 'none',
  });

  // Partial sample defaults omitted allowlisted keys to null.
  assert.deepEqual(sanitizeHostStats({ captureFps: 60, powerEfficientEncoder: null }), {
    ...missingFlow,
    captureFps: 60,
    encodeFps: null,
    sendFps: null,
    sendMbps: null,
    encodeMs: null,
    packetQueueMs: null,
    mediaAckMs:null,mediaAckP95Ms:null,targetKbps:null,
    hostIntervalMs:null,hostSampleId:null,
    captureMs:null, captureDropped:null, captureCoalesced:null, captureQueueMs:null,
    tcpPackets:null,tcpRetransmits:null,tcpRetransmitBytes:null,tcpBufferedBytes:null,
    powerEfficientEncoder: null,
    limitation: null,
  });

  // Boundary values.
  assert.deepEqual(sanitizeHostStats({
    captureFps: 0,
    encodeFps: 1000,
    sendFps: 1000,
    sendMbps: 10000,
    encodeMs: 60000,
    packetQueueMs: 60000,
    captureMs:60000, captureDropped:65535, captureCoalesced:6, captureQueueMs:60000,
    mediaAckMs:0,mediaAckP95Ms:30000,targetKbps:160000,
    hostIntervalMs:60000,hostSampleId:Number.MAX_SAFE_INTEGER,
    tcpPackets:125,tcpRetransmits:1,tcpRetransmitBytes:1200,tcpBufferedBytes:0,
    powerEfficientEncoder: false,
    limitation: 'other',
  }), {
    ...missingFlow,
    captureFps: 0,
    encodeFps: 1000,
    sendFps: 1000,
    sendMbps: 10000,
    encodeMs: 60000,
    packetQueueMs: 60000,
    captureMs:60000, captureDropped:65535, captureCoalesced:6, captureQueueMs:60000,
    mediaAckMs:0,mediaAckP95Ms:30000,targetKbps:160000,
    hostIntervalMs:60000,hostSampleId:Number.MAX_SAFE_INTEGER,
    tcpPackets:125,tcpRetransmits:1,tcpRetransmitBytes:1200,tcpBufferedBytes:0,
    powerEfficientEncoder: false,
    limitation: 'other',
  });

  // Prototype pollution attempt does not leak.
  const parsed = JSON.parse('{"captureFps":60,"__proto__":{"polluted":true}}');
  const clean = sanitizeHostStats(parsed);
  assert.equal(clean.captureFps, 60);
  assert.equal(({}).polluted, undefined);

  // Malformed inputs return null.
  for (const bad of [
    null,
    undefined,
    'str',
    123,
    [],
    {},
    { unrelated: 1 },
    { captureFps: null },
    { captureFps: -0.1 },
    { captureFps: 1000.1 },
    { captureFps: NaN },
    { captureFps: Infinity },
    { captureFps: '60' },
    { sendMbps: 10001 },
    { encodeMs: 60001 },
    { packetQueueMs: -1 },
    { captureCoalesced: -1 },
    { captureCoalesced: 1.5 },
    { captureCoalesced: 65536 },
    { tcpPackets: -1 },
    { tcpRetransmits: 0.5 },
    { tcpRetransmitBytes: Infinity },
    { tcpBufferedBytes: 0x100000000 },
    { powerEfficientEncoder: 1 },
    { powerEfficientEncoder: 'true' },
    { limitation: 'thermal' },
    { limitation: 0 },
  ]) {
    assert.equal(sanitizeHostStats(bad), null);
  }
});

test('flow counters are bounded integers and valid timing samples can be fractional or missing',()=>{
  for (const [key,max] of Object.entries({...hostFlow,...viewerFlow})) {
    const integral=!key.endsWith('Ms');
    for (const clean of Object.hasOwn(hostFlow,key)?[sanitizeMetrics,sanitizeHostStats]:[sanitizeMetrics]) {
      for (const n of [0,max,integral?1:0.375,null,undefined]) {
        const result=clean({sendFps:60,[key]:n});
        assert.equal(result[key],n??null,key);
        assert.equal(result.sendFps,60);
      }
      for (const bad of [max+1,-1,NaN,Infinity,{},[],true,'0','=1',...(integral?[0.1]:[])])
        assert.equal(clean({[key]:bad}),null,key);
    }
  }
});

test('only the viewer can report ACK admission, local stalls and control-channel measurements',()=>{
  assert.equal(sanitizeHostStats(viewerFlow),null);
  const sample={...hostFlow};
  for (const key of Object.keys(viewerFlow)) Object.defineProperty(sample,key,{
    enumerable:true,get(){assert.fail('unexpected peer property read: '+key);}
  });
  assert.deepEqual(sanitizeHostStats(sample),sanitizeHostStats(hostFlow));
  const all=sanitizeMetrics({...hostFlow,...viewerFlow});
  for (const [key,value] of Object.entries({...hostFlow,...viewerFlow})) assert.equal(all[key],value,key);
});

test('native latency tail and CPU metrics require Metal transport and isolate viewer fields from peer reports',()=>{
  assert.equal(sanitizeHostStats(viewerNative),null);
  const withViewer={...hostNative};
  for (const key of Object.keys(viewerNative)) Object.defineProperty(withViewer,key,{
    enumerable:true,get(){assert.fail('peer tried to override '+key);}
  });
  assert.deepEqual(sanitizeHostStats(withViewer),sanitizeHostStats(hostNative));
  for (const [key,value] of Object.entries({...hostNative,...viewerNative})) {
    const max=key.endsWith('CpuPct')?6400:60000;
    const cleanSample=sample=>sanitizeMetrics({transport:'metal',...sample});
    for (const clean of Object.hasOwn(hostNative,key)?[cleanSample,sanitizeHostStats]:[cleanSample]) {
      for (const n of [0,value,max,null,undefined]) assert.equal(clean({sendFps:50,[key]:n})[key],n??null,key);
      for (const bad of [max+1,Infinity,NaN,-1,'0',false,{},'@x'])
        assert.equal(clean({[key]:bad}),null,key);
    }
    assert.equal(sanitizeMetrics({transport:'webrtc',[key]:value}),null,key);
    assert.equal(sanitizeMetrics({[key]:value}),null,key);
  }
});

test('host report identity and duration are bounded metadata, with age assigned only by the viewer', () => {
  const metadata={hostIntervalMs:1,hostSampleId:1,hostSampleAgeMs:0};
  for (const fields of [{hostIntervalMs:999},{hostSampleId:8},{hostSampleAgeMs:1},metadata,
    {...metadata,captureFps:null,encodeMs:null}]) assert.equal(sanitizeHostStats(fields),null);
  const sample=sanitizeHostStats({...metadata,captureFps:0});
  assert.equal(sample.hostIntervalMs,1);
  assert.equal(sample.hostSampleId,1);
  assert(!Object.hasOwn(sample,'hostSampleAgeMs'));
  assert.equal(sanitizeMetrics({...sample,hostSampleAgeMs:0}).hostSampleAgeMs,0);
  assert.equal(sanitizeMetrics({hostSampleAgeMs:2500}).hostSampleAgeMs,2500);
  for (const [key,values] of Object.entries({
    hostIntervalMs:[0,0.999,60000.01], hostSampleId:[0,1.5,Number.MAX_SAFE_INTEGER+1],
    hostSampleAgeMs:[2500.01]
  })) {
    for (const value of [...values,-1,'1',true,NaN,Infinity,{},'=1']) {
      const input={sendFps:60,[key]:value};
      assert.equal(sanitizeMetrics(input),null);
      if (key==='hostSampleAgeMs') assert.deepEqual(sanitizeHostStats(input),sanitizeHostStats({sendFps:60}));
      else assert.equal(sanitizeHostStats(input),null);
    }
  }
});

test('only the viewer can record bounded late arrivals of complete Metal host reports', () => {
  const base={transport:'metal',hostSampleId:1,hostIntervalMs:1000.5,hostSampleAgeMs:0};
  for (const hostLateMs of [1,22,500]) {
    assert.equal(sanitizeMetrics({...base,hostLateMs}).hostLateMs,hostLateMs);
    assert.equal(sanitizeHostStats({hostLateMs}),null);
    assert.deepEqual(sanitizeHostStats({...base,sendFps:60,hostLateMs}),sanitizeHostStats({...base,sendFps:60}));
  }
  for (const hostLateMs of [null,undefined]) {
    assert.equal(sanitizeMetrics({transport:'webrtc',hostLateMs}).hostLateMs,null);
  }
  for (const hostLateMs of [0,-1,1.5,500.1,501,NaN,Infinity,'1','=1',true,{},[]]) {
    assert.equal(sanitizeMetrics({...base,hostLateMs}),null);
  }
  for (const key of Object.keys(base)) {
    for (const absent of [null,undefined]) assert.equal(sanitizeMetrics({...base,hostLateMs:5,[key]:absent}),null);
  }
  for (const override of [{transport:'webrtc'},{hostSampleId:0},{hostSampleAgeMs:2501},{hostIntervalMs:0}]) {
    assert.equal(sanitizeMetrics({...base,hostLateMs:5,...override}),null);
  }
  let reads=0;
  const sample={...base,encodeFps:60,get hostLateMs() { return ++reads===1 ? 10 : -1; }};
  assert(!Object.hasOwn(sanitizeHostStats(sample),'hostLateMs'));
  assert.equal(reads,0);
  assert.equal(sanitizeMetrics(sample).hostLateMs,10);
  assert.equal(reads,1);
});

test('frame confirmation uses bounded sender values and never exposes frame IDs or raw times', () => {
  for (const sanitize of [sanitizeMetrics,sanitizeHostStats]) {
    const sample=sanitize({mediaAckMs:0,mediaAckP95Ms:0,targetKbps:500,
      encodedUS:10000,ackUS:10500,seq:45,receiver:'private'});
    assert.equal(sample.mediaAckMs,0);
    assert.equal(sample.mediaAckP95Ms,0);
    assert.equal(sample.targetKbps,500);
    for (const key of ['encodedUS','ackUS','seq','receiver']) assert(!Object.hasOwn(sample,key));
    for (const key of ['mediaAckMs','mediaAckP95Ms']) {
      for (const bad of [-1,30000.01,NaN,Infinity,'12','=A1',true]) assert.equal(sanitize({[key]:bad}),null);
    }
    for (const bad of [0,499,160001,500.5,Infinity,'60000',{}]) assert.equal(sanitize({targetKbps:bad}),null);
  }
  assert.equal(sanitizeHostStats({mediaAckMs:null,mediaAckP95Ms:null,targetKbps:null}),null);
});

test('media heartbeat distribution is viewer-only, bounded, and independent of host frame acknowledgements', () => {
  const snapshot={rttP50Ms:0,rttP95Ms:41.25,rttMaxMs:8000,rttSamples:64};
  const row=sanitizeMetrics({...snapshot,rtt:3.5,mediaAckMs:8.4,controlRtt:4.8});
  for (const key of Object.keys(snapshot)) assert.equal(row[key],snapshot[key]);
  assert.equal(row.rtt,3.5);
  assert.equal(row.mediaAckMs,8.4);
  assert.equal(row.controlRtt,4.8);
  assert.equal(sanitizeHostStats(snapshot),null);
  const host=sanitizeHostStats({...snapshot,sendFps:120});
  for (const key of Object.keys(snapshot)) assert(!Object.hasOwn(host,key));
  for (const key of Object.keys(snapshot)) {
    const bad=key==='rttSamples'?[0.1,65]:[8000.01];
    for (const value of [...bad,-1,NaN,Infinity,{},'1','=99'])
      assert.equal(sanitizeMetrics({[key]:value}),null);
  }
});

test('input timing counts are bounded viewer observations, never accepted from the host', () => {
  const counters={inputMatched10s:128,inputSuperseded10s:128,inputExpired10s:128,inputPending:32};
  assert.equal(sanitizeHostStats(counters),null);
  assert.deepEqual(sanitizeHostStats({...counters,sendFps:60}),sanitizeHostStats({sendFps:60}));
  const row=sanitizeMetrics(counters);
  for (const [key,max] of Object.entries(counters)) {
    assert.equal(row[key],max);
    assert.equal(sanitizeMetrics({[key]:0})[key],0);
    assert.equal(sanitizeMetrics({[key]:null})[key],null);
    for (const value of [max+1,0.1,-1,NaN,Infinity,true,'3',{},'=2']) {
      assert.equal(sanitizeMetrics({[key]:value}),null);
    }
  }
});

test('the viewer alone supplies drawable dimensions in pairs bounded by source pixels', () => {
  const shape={width:2560,height:1600,drawableWidth:2001,drawableHeight:1400};
  const sample=sanitizeMetrics(shape);
  assert.equal(sample.drawableWidth,2001);
  assert.equal(sample.drawableHeight,1400);
  assert.equal(sanitizeHostStats(shape),null);
  assert.deepEqual(sanitizeHostStats({...shape,sendFps:60}),sanitizeHostStats({sendFps:60}));
  assert.equal(sanitizeMetrics({drawableWidth:null,drawableHeight:null}).drawableWidth,null);
  for (const key of ['drawableWidth','drawableHeight']) {
    for (const val of [0,1.5,-1,null,undefined,NaN,Infinity,'4',true]) {
      assert.equal(sanitizeMetrics({...shape,[key]:val}),null);
    }
  }
  for (const changes of [{width:null},{height:undefined},{height:1599.5},{width:2000},{height:1399}])
    assert.equal(sanitizeMetrics({...shape,...changes}),null);
});

test('time-weighted frame age is local to the viewer and never supplied by host reports',()=>{
  const visible={visibleAgeP95Ms:83,visibleAgeOver50Pct:12,visibleAgeOver100Pct:1.2,visibleAgeDurationMs:9732.02};
  const base={transport:'metal',ageSamples:1050,presentIntervalSamples:1049,clockBoundMs:1.5,presentFps:99.9};
  assert.equal(sanitizeHostStats(visible),null);
  const host=sanitizeHostStats({...visible,sendFps:105});
  assert.deepEqual(host,sanitizeHostStats({sendFps:105}));
  const viewer=sanitizeMetrics({...base,...visible,...host});
  for (const [key,value] of Object.entries(visible)) {
    assert(!Object.hasOwn(host,key));
    assert.equal(viewer[key],value);
    let reads=0;
    const sample={...base,...visible,sendFps:105,get [key]() {return ++reads===1?value:NaN;}};
    assert.deepEqual(sanitizeHostStats(sample),host);
    assert.equal(reads,0);
    assert.equal(sanitizeMetrics(sample)[key],value);
    assert.equal(reads,1);
    for (const invalid of [null,undefined,-1,NaN,Infinity,true,'0','=1',[],{}])
      assert.equal(sanitizeMetrics({...base,...visible,[key]:invalid}),null);
  }
});

test('only a local Metal sample can supply the actual boolean display sync state',()=>{
  for (const displaySync of [true,false]) {
    assert.equal(sanitizeMetrics({transport:'metal',displaySync}).displaySync,displaySync);
    assert.equal(sanitizeMetrics({transport:'webrtc',displaySync}),null);
    assert.equal(sanitizeMetrics({displaySync}),null);
    assert.equal(sanitizeHostStats({displaySync}),null);
    assert.deepEqual(sanitizeHostStats({sendFps:59,displaySync}),sanitizeHostStats({sendFps:59}));
  }
  for (const displaySync of [null,undefined]) {
    assert.equal(sanitizeMetrics({transport:'metal',displaySync}).displaySync,null);
    assert.equal(sanitizeMetrics({transport:'webrtc',displaySync}).displaySync,null);
  }
  for (const displaySync of [0,1,NaN,'true','false','TRUE','=TRUE()','',[],{}]) {
    assert.equal(sanitizeMetrics({transport:'metal',displaySync}),null);
  }
  let reads=0;
  const sample={transport:'metal',sendFps:60,get displaySync(){return ++reads===1?false:'untrusted';}};
  assert(!Object.hasOwn(sanitizeHostStats(sample),'displaySync'));
  assert.equal(reads,0);
  assert.equal(sanitizeMetrics(sample).displaySync,false);
  assert.equal(reads,1);
});

test('sanitizeControlRtt validates finite non-negative milliseconds', () => {
  assert.equal(sanitizeControlRtt(0), 0);
  assert.equal(sanitizeControlRtt(-0), 0);
  assert.equal(sanitizeControlRtt(12.5), 12.5);
  assert.equal(sanitizeControlRtt({ ms: 8.2 }), 8.2);
  assert.equal(sanitizeControlRtt(60000), 60000);

  for (const bad of [-1, NaN, Infinity, -Infinity, 60001, '10', null, undefined, {}, []]) {
    assert.equal(sanitizeControlRtt(bad), null);
  }
});

test('sanitizeMetrics validates full flat schema and rejects malformed fields', () => {
  const full = sanitizeMetrics({
    elapsedMs: 5000,
    width: 2560,
    height: 1600,
    fps: 120,
    rtt: 3.2,
    controlRtt: 1.8,
    loss: 0.5,
    codec: 'H265',
    powerEfficientEncoder: true,
    powerEfficientDecoder: false,
    limitation: 'bandwidth',
    ignoredKey: 'nope',
  });
  assert.equal(full.elapsedMs, 5000);
  assert.equal(full.codec, 'H265');
  assert.equal(full.powerEfficientEncoder, true);
  assert.equal(full.powerEfficientDecoder, false);
  assert.equal(full.limitation, 'bandwidth');
  assert.equal(full.frameAgeMs, null);
  assert.equal('ignoredKey' in full, false);

  assert.equal(sanitizeMetrics(null), null);
  assert.equal(sanitizeMetrics([]), null);
  assert.equal(sanitizeMetrics({ codec: 'MPEG2' }), null);
  assert.equal(sanitizeMetrics({ limitation: 'bad' }), null);
  assert.equal(sanitizeMetrics({ powerEfficientEncoder: 'yes' }), null);
  assert.equal(sanitizeMetrics({ powerEfficientDecoder: 1 }), null);
  assert.equal(sanitizeMetrics({ loss: 101 }), null);
  assert.equal(sanitizeMetrics({ fps: -1 }), null);
  assert.equal(sanitizeMetrics({ rtt: NaN }), null);
});

test('fullscreen Metal drawable can exceed the stream size up to 8192 per axis',()=>{
  const row={transport:'metal',width:1512,height:948,drawableWidth:3024,drawableHeight:1898};
  const sample=sanitizeMetrics(row);
  assert.deepEqual([sample.drawableWidth,sample.drawableHeight],[3024,1898]);
  for (const key of ['drawableWidth','drawableHeight']) {
    assert.equal(sanitizeMetrics({...row,[key]:8192})[key],8192);
    assert.equal(sanitizeMetrics({...row,[key]:8193}),null);
  }
});
