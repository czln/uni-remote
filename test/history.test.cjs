const test=require('node:test');
const assert=require('node:assert/strict');

test('viewer drops stale host and ping observations independently, then clears all samples',async()=>{
  const {createHistory}=await import('../src/renderer/history.mjs');
  let t=41000;
  const history=createHistory(()=>t);
  history.host({captureFps:58,encodeMs:12.4});
  history.ping(3.2);
  t+=1500;
  assert.deepEqual(history.push({fps:55}),{fps:55,encodeMs:12.4,captureFps:58,controlRtt:3.2,elapsedMs:1500});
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
