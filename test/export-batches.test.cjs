'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {createExporter}=require('../src/main/export.cjs');
const {serializeCsv,serializeCsvAsync,MAX_ROWS}=require('../src/main/report.cjs');

const samples=n=>Array.from({length:n},(_,i)=>({
  transport:'metal',codec:'H265',elapsedMs:(i+1)*1000,width:3520,height:1980,
  hostSampleId:i+1, hostIntervalMs:1001, hostSampleAgeMs:75, fps:119.9, presentFps:119,
  presentIntervalP95Ms:10.1, powerEfficientEncoder:true, extra:'discarded'
}));

test('batched export reproduces the same bytes, whitelist and history limit',async()=>{
  for (const rows of [[],samples(1),samples(31),samples(32),samples(33),[null,...samples(MAX_ROWS)]]) {
    const csv=await serializeCsvAsync(rows);
    assert.deepEqual(Buffer.from(csv),Buffer.from(serializeCsv(rows)));
    assert.ok(!csv.includes('discarded'));
  }
});

test('export offers the event loop a turn at least once every 32 rows',async()=>{
  let reads=0, previous=0, turns=0, pending;
  const rows=Array.from({length:MAX_ROWS},()=>({get fps(){reads++;return 60;}}));
  const active=()=>{
    assert.ok(reads-previous<=32);
    previous=reads;
    return true;
  };
  const pulse=()=>{turns++;pending=setImmediate(pulse);};
  pending=setImmediate(pulse);
  try {
    await serializeCsvAsync(rows,active);
    assert.equal(reads,MAX_ROWS);
    assert.ok(turns>=Math.floor(MAX_ROWS/32));
  } finally {clearImmediate(pending);}
});

test('host ordering, sparse rows, invalid durations and enums fail across batches',async()=>{
  const rows=samples(130);
  const bad=[
    [null,...rows.slice(1)],
    rows.toSpliced(64,1,{hostSampleId:64}),
    rows.toSpliced(80,1,{presentIntervalMs:501}),
    rows.toSpliced(128,1,{codec:'unexpected'})
  ];
  delete rows[90];
  for(const input of [null,...bad,rows]) {
    let message;
    assert.throws(()=>serializeCsv(input),e=>{message=e.message;return e instanceof TypeError;});
    await assert.rejects(serializeCsvAsync(input),{name:'TypeError',message});
  }
});

test('canceled export stops before processing later rows',async()=>{
  const rows=samples(200);
  rows[160]=null;
  assert.equal(await serializeCsvAsync(rows,()=>false),null);
  let live=true;
  const result=serializeCsvAsync(rows,()=>live);
  live=false;
  assert.equal(await result,null);
});

test('changed viewer between chunks or just before write cannot save or receive feedback',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'uni-export-batches-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const filePath=path.join(dir,'snapshot.csv');
  const notices=[];
  let session, change;
  const save=createExporter({getSession:()=>session,
    pick:async()=>{ if(change) setImmediate(change); return {filePath}; },
    notify:(...args)=>notices.push(args)});
  const viewer=()=>({id:'same',role:'viewer',phase:'streaming'});
  for (const update of [{id:'next'},{phase:'handoff'},{authentication:true},{role:'host'}]) {
    session=viewer();
    change=()=>Object.assign(session,update);
    await save('same',samples(130));
    assert.deepEqual(session,{...viewer(),...update});
  }
  session=viewer();
  change=null;
  await save('same',[{get fps(){queueMicrotask(()=>{session=null;});return 60;}}]);
  assert.equal(session,null);
  assert.deepEqual(await fs.readdir(dir),[]);
  assert.deepEqual(notices,[]);

  session=viewer();
  const retry=samples(130);
  await save('same',retry);
  assert.deepEqual(await fs.readFile(filePath),Buffer.from(serializeCsv(retry)));
  assert.equal(notices.length,1);
});
