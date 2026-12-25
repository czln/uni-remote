'use strict';
// CPU-only. No IPC, GUI, socket, file dialog, disk write or actual session.
// The sentinel measures gaps between opportunities for a setImmediate
// callback, including the synchronous work before the first yield. One
// observed gap can include garbage collection or OS scheduling as well.
const assert=require('node:assert/strict');
const {performance}=require('node:perf_hooks');
const {setImmediate:nextTurn}=require('node:timers/promises');
const {serializeCsv,serializeCsvAsync,MAX_ROWS,CSV_COLUMNS}=require('../../src/main/report.cjs');

function sample(i) {
  const id=i+1, tick=1000+(i%7)*0.072, fps=120000/tick;
  return {
    elapsedMs:id*1000, intervalMs:tick, ageSamples:Math.min(id,10)*119,
    width:3520, height:1980, fps, captureFps:fps, encodeFps:fps, sendFps:fps,
    receiveFps:fps, presentFps:fps-1, mbps:97.63, sendMbps:98.16, rtt:4.5, controlRtt:5.4,
    loss:null, dropped:1, freezes:null, jitterMs:null, bufferMs:null,
    decodeMs:4.31, encodeMs:9.176, processingMs:6.9, assemblyMs:2.59, packetQueueMs:0.014,
    frameAgeMs:27.62, frameAgeP95Ms:35.12, presentWaitMs:7.8, lastFrameAgoMs:5.3,
    frames:119*id, jitterTargetMs:null, codec:'H265', powerEfficientEncoder:true,
    powerEfficientDecoder:true, limitation:null, transport:'metal',
    captureMs:0.28, captureDropped:0, transitMs:5.3, renderMs:7.32, clockBoundMs:1.35,
    inputFrameMs:29.8, inputFrameP95Ms:43.5, inputSamples:8, captureQueueMs:0.16, transitP95Ms:9.55,
    tcpPackets:8204*id, tcpRetransmits:Math.floor(id/9), tcpRetransmitBytes:1380*Math.floor(id/9),
    tcpBufferedBytes:47000, captureCoalesced:0, presentIntervalMs:8.326, presentIntervalP95Ms:11.378,
    presentIntervalMaxMs:18.403, presentIntervalSamples:Math.min(id,10)*119-1,
    mediaAckMs:8.63, mediaAckP95Ms:10.12, targetKbps:100000, rttP50Ms:5.1,
    rttP95Ms:7.93, rttMaxMs:18.05, rttSamples:Math.min(47,5*id), hostIntervalMs:tick,
    hostSampleAgeMs:i%37?72:965, hostSampleId:id, inputMatched10s:8, inputSuperseded10s:0,
    inputExpired10s:0, inputPending:1, drawableWidth:2582, drawableHeight:1453, hostLateMs:i%37?null:35,
    visibleAgeP95Ms:41.79,visibleAgeOver50Pct:1.426,visibleAgeOver100Pct:0.1,
    visibleAgeDurationMs:Math.min(id,10)*991.67, displaySync:i%600>=300,
    skipOther:0,skipCredit:0,skipLatest:0,skipEncoder:0,skipAdmission:0,skipCodec:0,
    packetQueueP95Ms:0.047,encodeP95Ms:11.92,hostLoopLagMaxMs:1.55,relayBlockedMs:12.34,
    tcpPeakBufferedBytes:115000,ackWaitP95Ms:0.16,videoRttMaxMs:7.15,viewerLoopLagMaxMs:1.91,
    controlRttMaxMs:6.73,controlRttAgeMs:87.1,controlRttCount:5,
    hostCpuPct:107.25,viewerCpuPct:37.8,intervalP99Ms:17.28,visibleAgeP50Ms:31.4,
    visibleAgeP99Ms:62.85,inputFrameP99Ms:64.2,freezeMaxMs:0
  };
}

async function measure(serialize,rows,expected) {
  await nextTurn();
  let turns=0, maxGapMs=0, pending;
  const begin=performance.now();
  let previous=begin;
  function observe() {
    const now=performance.now();
    maxGapMs=Math.max(maxGapMs,now-previous);
    previous=now;
    return now;
  }
  function pulse() {
    observe();
    turns++;
    pending=setImmediate(pulse);
  }
  pending=setImmediate(pulse);
  let csv, totalMs;
  try {
    csv=await serialize(rows,()=>true);
    totalMs=observe()-begin;
  } finally {clearImmediate(pending);}
  assert.ok(Buffer.from(csv).equals(expected),'CSV bytes changed');
  return {totalMs,maxGapMs,turns};
}

function describe(values) {
  const xs=values.slice().sort((a,b)=>a-b), mid=Math.floor(xs.length/2);
  const median=xs.length%2 ? xs[mid] : (xs[mid-1]+xs[mid])/2;
  return {median,p95:xs[Math.ceil(xs.length*0.95)-1],max:xs.at(-1)};
}

async function main() {
  const rows=Array.from({length:MAX_ROWS},(_,i)=>sample(i));
  assert.deepEqual(Object.keys(rows[0]),CSV_COLUMNS);
  const expected=Buffer.from(serializeCsv(rows));
  const strategies={A:serializeCsv,B:serializeCsvAsync};
  const trials=[];
  for (const arm of 'ABBA') await measure(strategies[arm],rows,expected);
  const order='ABBA'.repeat(10);
  for (const arm of order) trials.push({arm,...await measure(strategies[arm],rows,expected)});
  const summary={};
  for(const [arm,serialize] of Object.entries(strategies)) {
    const armTrials=trials.filter(t=>t.arm===arm);
    const stats=key=>describe(armTrials.map(t=>t[key]));
    summary[arm]={function:serialize.name,n:armTrials.length,
      maxGapMs:stats('maxGapMs'),totalMs:stats('totalMs'),turns:stats('turns')};
  }
  console.log(JSON.stringify({node:process.version,rows:rows.length,columns:CSV_COLUMNS.length,
    bytes:expected.length,order,summary,trials}));
}
module.exports={sample};
if (require.main===module) main().catch(error=>{console.error(error);process.exitCode=1;});
