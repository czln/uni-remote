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
