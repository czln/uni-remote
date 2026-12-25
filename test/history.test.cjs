const test=require('node:test');
const assert=require('node:assert/strict');

test('viewer drops stale host and ping observations independently, then clears all samples',async()=>{
  const {createHistory}=await import('../src/renderer/history.mjs');
  let t=41000;
  const history=createHistory(()=>t);
  history.host({captureFps:58,encodeMs:12.4});
  history.ping(3.2);
  t+=1500;
  assert.deepEqual(history.push({fps:55}),{fps:55,encodeMs:12.4,captureFps:58,hostSampleAgeMs:1500,controlRtt:3.2,elapsedMs:1500});
  t+=1300;
  assert.deepEqual(history.push({fps:0}),{fps:0,controlRtt:3.2,elapsedMs:2800});
  t+=7100;
  assert.equal(history.push({}).controlRtt,null);
  history.ping(2);history.host({captureFps:61});history.clear();
  assert.deepEqual(history.snapshot(),[]);
  assert.deepEqual(history.push({}),{controlRtt:null,elapsedMs:9900});
});
test('diagnostic history only retains the latest 1800 intervals',async()=>{
  const {createHistory}=await import('../src/renderer/history.mjs');
  let t=0;
  const history=createHistory(()=>t);
  for(let i=1;i<=1850;i++) {t+=1000;history.push({fps:i});}
  const rows=history.snapshot();
  assert.equal(rows.length,1800);
  assert.equal(rows[0].fps,51);assert.equal(rows.at(-1).fps,1850);
  rows.length=0;
  assert.equal(history.snapshot().length,1800);
});

test('normal and late host reports never override or manufacture local Metal display sync',async()=>{
  const {createHistory}=await import('../src/renderer/history.mjs');
  const {serializeCsv}=require('../src/main/report.cjs');
  let t=0;
  const history=createHistory(()=>t);
  const local={transport:'metal',intervalMs:1000};
  let reads=0;
  const host=(at,id)=>{
    t=at;
    history.host({hostSampleId:id,hostIntervalMs:1000,captureFps:120,
      get displaySync(){++reads;return true;},get transport(){++reads;return 'webrtc';}});
  };
  host(950,1);
  t=1000;
  assert.equal(history.push(local).displaySync,undefined);
  t=2000;
  const prior=history.push({...local,displaySync:false});
  host(2050,2);
  host(2950,3);
  t=3000;
  const current=history.push({...local,displaySync:true});
  const late=history.correction();
  assert.equal(late.hostSampleId,2);
  assert.equal(late.hostLateMs,50);
  assert.equal(prior.displaySync,false);
  assert.equal(late.displaySync,false);
  assert.equal(current.displaySync,true);
  assert.equal(current.transport,'metal');
  assert.equal(reads,0);
  const lines=serializeCsv(history.snapshot()).trimEnd().split('\r\n');
  const syncColumn=lines[0].split(',').indexOf('displaySync');
  assert.deepEqual(lines.map(line=>line.split(',')[syncColumn]),['displaySync','','false','true']);
  history.clear();
  assert.equal(history.push(local).displaySync,undefined);
  for (const sample of [{displaySync:true},{transport:'webrtc',displaySync:false},
    {...local,displaySync:'true'},{...local,displaySync:1}]) {
    assert.equal(history.push(sample).displaySync,undefined);
  }
});

test('control peaks belong to one desktop sample and cannot be supplied by the host',async()=>{
  const {createHistory}=await import('../src/renderer/history.mjs');
  let t=0;
  const h=createHistory(()=>t),metal={transport:'metal',intervalMs:1000};
  t=80;h.ping(72.1);t=940;h.ping(3.6);
  h.host({controlRttMaxMs:850,videoRttMaxMs:350,viewerLoopLagMaxMs:350,ackWaitP95Ms:350});
  t=1000;
  const one=h.push({...metal,videoRttMaxMs:61});
  assert.deepEqual([one.controlRttCount,one.controlRttMaxMs,one.controlRttAgeMs,one.controlRtt,one.videoRttMaxMs],[2,72.1,60,3.6,61]);
  assert.equal(one.ackWaitP95Ms,undefined);
  t=2000;
  const two=h.push(metal);
  assert.deepEqual([two.controlRttCount,two.controlRttMaxMs,two.controlRttAgeMs,two.controlRtt],[0,null,1060,null]);
  h.ping(70);h.clear();
  assert.equal(h.push(metal).controlRttCount,0);
});

test('a missing tick is blank and adjacent host intervals never double-count source skips',async()=>{
  const {createHistory}=await import('../src/renderer/history.mjs');
  let t=0;
  const h=createHistory(()=>t);
  h.host({hostSampleId:1,captureDropped:2,hostIntervalMs:999});
  t=100;
  assert.equal(h.push({intervalMs:1000}).captureDropped,2);
  t=1100;
  assert.equal(h.push({}).captureDropped,undefined);
  t=1120;
  h.host({hostSampleId:2,captureDropped:12,hostIntervalMs:1001});
  t=2080;
  h.host({hostSampleId:3,captureDropped:0,hostIntervalMs:1002});
  t=2100;
  const second=h.push({intervalMs:998});
  assert.deepEqual([second.hostSampleId,second.captureDropped,second.hostSampleAgeMs,second.intervalMs,second.hostIntervalMs],
    [2,12,980,998,1001]);
  h.host({hostSampleId:1,captureDropped:200});
  h.host({hostSampleId:3,captureDropped:100});
  t=3100;
  assert.equal(h.push({}).hostSampleId,3);
  assert.equal(h.snapshot().reduce((sum,r)=>sum+(r.captureDropped??0),0),14);
  assert.equal(h.push({}).hostSampleId,undefined);
});

test('backlog, duplicates and stale reports are bounded across session changes',async()=>{
  const {createHistory}=await import('../src/renderer/history.mjs');
  let t=0;
  const h=createHistory(()=>t);
  for (let i=1;i<=8;i++) h.host({hostSampleId:i,captureFps:i});
  assert.equal(h.push({}).hostSampleId,7);
  t=2501;
  assert.equal(h.push({}).hostSampleId,undefined);
  h.host({hostSampleId:9});
  h.clear();
  h.host({hostSampleId:1});
  assert.equal(h.push({}).hostSampleId,1);
  h.host({captureFps:60});
  assert.equal(h.push({}).captureFps,60);
  assert.equal(h.push({}).captureFps,undefined);
});

test('a missing native report is repaired from an adjacent pair without shifting the rest of the session',async()=>{
  const {createHistory}=await import('../src/renderer/history.mjs');
  const {serializeCsv}=require('../src/main/report.cjs');
  const {parseSession}=require('../scripts/diagnostics/parse.cjs');
  const schema=require('../src/main/report.cjs');
  const start=4519.43;
  let at=start;
  const h=createHistory(()=>at);
  function host(ms,id,sendFps,captureDropped) {
    at=start+ms;
    h.host({hostSampleId:id,hostIntervalMs:1000,sendFps,captureDropped});
  }
  function report(ms,rate) {
    at=start+ms;
    return h.push({transport:'metal',intervalMs:1000,presentFps:rate});
  }
  // Relative arrivals from capture63's delayed reporting window.
  host(13061,13,106,12); report(13123,97);
  at=start+14000;h.ping(4);
  const early=report(14127,96);
  const saved=h.snapshot();
  host(14305,14,106,14);
  host(15038,15,46,72);
  at=start+15061;h.ping(303);
  const current=report(15127,39);
  const correction=h.correction();
  assert.equal(early.hostSampleId,undefined);
  assert.equal(saved[1].hostSampleId,undefined);
  assert(Object.isFrozen(correction));
  assert.strictEqual(correction,h.snapshot()[1]);
  assert.deepEqual([correction.hostLateMs,correction.hostSampleId,correction.hostSampleAgeMs,correction.controlRtt,
    correction.presentFps,correction.elapsedMs],[178,14,822,4,96,14127]);
  assert.deepEqual([current.hostSampleId,current.hostSampleAgeMs,current.controlRtt,current.presentFps,
    current.sendFps,current.captureDropped,current.hostLateMs],[15,89,303,39,46,72,undefined]);
  host(16035,16,112,8);
  assert.equal(report(16126,108).hostSampleId,16);
  assert.equal(h.correction(),undefined);
  const rows=parseSession(serializeCsv(h.snapshot()),schema);
  assert.deepEqual(rows.map(r=>r.hostSampleId),[13,14,15,16]);
  assert.deepEqual(rows.map(r=>r.hostLateMs),[null,178,null,null]);
  assert.equal(rows.reduce((n,r)=>n+r.captureDropped,0),106);
});

test('ambiguous gaps remain blank, and a new host sample is never duplicated across a reset',async()=>{
  const {createHistory}=await import('../src/renderer/history.mjs');
  function example({first=1,second=2,third=3,old=2200,last=2970,tick=3000,base=960,stamp=1000}={}) {
    let at=0;const h=createHistory(()=>at);
    const local={transport:'metal',intervalMs:1000};
    const add=(t,id)=>{at=t;h.host({hostSampleId:id,hostIntervalMs:1000,sendFps:55});};
    add(base,first);at=1000;h.push(local);
    at=2000;h.push({...local,intervalMs:stamp});
    add(old,second);add(last,third);at=tick;
    assert.equal(h.push(local).hostSampleId,third);
    return h;
  }
  for(const opt of [{first:2,second:4,third:5},{third:9},{old:2501},{last:2490},
    {last:2600,tick:3300},{stamp:620},{base:200}]) {
    const h=example(opt);
    assert.equal(h.snapshot()[1].hostSampleId,undefined);
    assert.equal(h.correction(),undefined);
    assert.equal(h.push({transport:'metal'}).hostSampleId,undefined);
  }
  const h=example();assert.equal(h.correction().hostSampleId,2);
  h.clear();
  assert.equal(h.correction(),undefined);
  assert.deepEqual(h.snapshot(),[]);
});

test('native recovery works at the history bound and never edits already delivered views',async()=>{
  const {createHistory}=await import('../src/renderer/history.mjs');
  let t=10000;const h=createHistory(()=>t);
  const local={transport:'metal',intervalMs:1000};
  const send=id=>h.host({hostSampleId:id,hostIntervalMs:1000,captureDropped:1});
  for (let i=1;i<=1799;i++) {t+=956;send(i);t+=44;h.push(local);}
  t+=1000;h.push(local);
  const before=h.snapshot();
  t+=33;send(1800);t+=920;send(1801);t+=47;h.push(local);
  const after=h.snapshot();
  assert.equal(before.length,1800);
  assert.equal(before.at(-1).hostSampleId,undefined);
  assert.equal(after.length,1800);
  assert.equal(after[0].hostSampleId,2);
  assert.equal(after.at(-2).hostLateMs,33);
  assert.equal(after.at(-1).hostSampleId,1801);
});
