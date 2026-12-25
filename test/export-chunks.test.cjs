'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {randomUUID}=require('node:crypto');
const {setImmediate:nextTurn}=require('node:timers/promises');
const {performance}=require('node:perf_hooks');
const {serializeCsv,MAX_ROWS}=require('../src/main/report.cjs');
const {createExporter}=require('../src/main/export.cjs');

const viewer=()=>({id:'watching',role:'viewer',phase:'streaming'});
const start=(count=33)=>({token:randomUUID(),count});
const piece=({token,offset,count})=>({token,offset,rows:Array.from({length:count},(_,i)=>({
  hostSampleId:offset+i+1,elapsedMs:(offset+i+1)*1000,transport:'metal',fps:119.76
}))});
async function destination(t) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'uni-export-chunks-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  return path.join(dir,'capture.csv');
}

test('pull IPC selects a local destination before requesting at most 32 immutable samples per turn',async t=>{
  const {createExportSender}=await import('../src/renderer/export-chunks.mjs');
  const {createHistory}=await import('../src/renderer/history.mjs');
  const filePath=await destination(t);
  const session=viewer();
  let clock=0;
  const history=createHistory(()=>clock);
  for (let i=0;i<MAX_ROWS;i++) {
    clock+=1000;
    history.host({hostSampleId:i+1,hostIntervalMs:1000,skipCredit:i%7,hostLoopLagMaxMs:1.25,
      hostCpuPct:121.75});
    history.push({transport:'metal',fps:119.8,width:3520,height:1980,
      ackWaitP95Ms:0.25,viewerLoopLagMaxMs:1.5,viewerCpuPct:35.25,freezeMaxMs:24.5,private:'discard'});
  }
  const rows=history.snapshot(), notices=[], lengths=[];
  let choose,done,descriptor,pulls=0;
  // Clone only the values carried by an actual message. No Electron needed.
  const source=createExportSender((action,data,id)=>{
    const payload=structuredClone(data);
    if (action==='exportStats') {
      descriptor=payload;
      done=save(id,payload);
    } else {
      assert.equal(action,'exportChunk');
      lengths.push(payload.rows.length);
      setImmediate(()=>save.chunk(id,payload));
    }
  },message=>notices.push(message));
  const save=createExporter({getSession:()=>session,
    pick:()=>new Promise(resolve=>{choose=resolve;}),
    request:msg=>{
      assert.deepEqual(msg,{id:session.id,token:descriptor.token,offset:pulls*32,
        count:Math.min(32,MAX_ROWS-pulls*32)});
      pulls++;
      source.pull(structuredClone(msg));
    },
    notify:(id,message,token)=>source.result({id,message,token})});
  assert.equal(source.begin(session.id,rows,true),true);
  assert.equal(source.begin(session.id,rows,true),false);
  assert.deepEqual(Object.keys(descriptor).sort(),['count','token']);
  assert.equal(descriptor.count,MAX_ROWS);
  const old={id:session.id,token:randomUUID(),offset:0,count:32};
  source.pull(old);
  source.result({...old,message:'old'});
  assert.deepEqual(notices,[]);
  assert.equal(pulls,0);
  assert.deepEqual(lengths,[]);
  clock+=1000;
  history.push({fps:99});
  choose({filePath});
  await done;
  assert.equal(pulls,57);
  assert.deepEqual(lengths,[...Array(56).fill(32),8]);
  assert.match(notices[0],/已导出/);
  const data=await fs.readFile(filePath,'utf8');
  assert.equal(data,serializeCsv(rows));
  const [names,...samples]=data.trimEnd().split('\r\n').map(line=>line.split(','));
  for (const index of [0,31,32,MAX_ROWS-1]) {
    assert.equal(samples[index][names.indexOf('skipCredit')],String(index%7));
    assert.equal(samples[index][names.indexOf('ackWaitP95Ms')],'0.25');
    assert.equal(samples[index][names.indexOf('hostCpuPct')],'121.75');
    assert.equal(samples[index][names.indexOf('viewerCpuPct')],'35.25');
    assert.equal(samples[index][names.indexOf('freezeMaxMs')],'24.5');
  }
  if (process.platform!=='win32') assert.equal((await fs.stat(filePath)).mode & 0o777,0o600);
});

test('IPC rejects a single array and invalid envelopes before opening any dialog',async()=>{
  const session=viewer(),notices=[];
  let picks=0;
  const save=createExporter({getSession:()=>session,pick:async()=>{picks++;return {canceled:true};},
    request:()=>assert.fail('Must not pull'),notify:(...args)=>notices.push(args)});
  for(const bad of [[],[{}],null,{},start(0),start(1801),start(1.5),start('3'),
      {token:'invalid',count:1},{...start(),path:'forbidden'}]) await save(session.id,bad);
  assert.equal(picks,0);
  const valid=start(1);
  await save(session.id,valid);
  assert.equal(picks,1);
  assert.deepEqual(notices,[[session.id,'',valid.token]]);
});

test('bad sizes, offsets, duplicates, missing entries or stale host numbering never produce partial files',async t=>{
  const filePath=await destination(t),session=viewer();
  for (const corrupt of [
    d=>d.rows.pop(),d=>d.rows.push({}),d=>d.offset++,d=>{delete d.rows[0];},
    d=>{d.extra='unknown';},d=>{d.rows[0].hostSampleId=32;},d=>{d.rows[0].fps=-1;},
    (d,save)=>save.chunk(session.id,d)
  ]) {
    const notices=[];
    const save=createExporter({getSession:()=>session,pick:async()=>({filePath}),
      request:query=>{
        const d=piece(query);
        save.chunk('previous',d);
        save.chunk(session.id,{...d,token:randomUUID()});
        if (d.offset) corrupt(d,save);
        save.chunk(session.id,d);
      },notify:(...args)=>notices.push(args)});
    const descriptor=start();
    await save(session.id,descriptor);
    assert.equal(notices.length,1);
    assert.equal(notices[0][2],descriptor.token);
    assert.doesNotMatch(notices[0][1],/已导出/);
  }
  assert.deepEqual(await fs.readdir(path.dirname(filePath)),[]);
});

test('transfers stop on session replacement, phase change, cancellation, or teardown and allow a clean retry',async t=>{
  const filePath=await destination(t),notices=[];
  let session,action,pulls=0;
  const save=createExporter({getSession:()=>session,pick:async()=>({filePath}),
    request:q=>{
      pulls++;
      if (action) action(q);
      save.chunk(q.id,piece(q));
    },notify:(...args)=>notices.push(args)});
  for (action of [
    ()=>{session=viewer();},()=>{session=null;},()=>{session.authentication=true;},
    ()=>{session.phase='handoff';},()=>{session.role='host';},
    q=>save.cancel(q.id,{token:q.token}),()=>save.cancel()
  ]) {
    session=viewer();
    pulls=0;
    await save(session.id,start());
    assert.equal(pulls,1);
    assert.deepEqual(notices,[]);
  }
  assert.deepEqual(await fs.readdir(path.dirname(filePath)),[]);
  session=viewer();
  action=q=>{save.cancel('old',{token:q.token});save.cancel(q.id,start());save.cancel(undefined,undefined);};
  await save(session.id,start(1));
  assert.match(notices[0][1],/已导出/);
  const original=await fs.readFile(filePath);
  await save(session.id,start(33));
  assert.match(notices[1][1],/已存在/);
  assert.deepEqual(await fs.readFile(filePath),original);
});

test('missing response times out, ignores a late page, and a subsequent export can succeed',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const filePath=await destination(t),session=viewer(),notices=[];
  let stalled;
  const save=createExporter({getSession:()=>session,pick:async()=>({filePath}),
    request:q=>{
      if(!stalled) {stalled=piece(q);return;}
      save.chunk(q.id,stalled);
      save.chunk(q.id,piece(q));
    },notify:(...args)=>notices.push(args)});
  const first=save(session.id,start());
  await nextTurn();
  assert.ok(stalled);
  t.mock.timers.tick(5001);
  await first;
  assert.match(notices[0][1],/超时/);
  assert.deepEqual(await fs.readdir(path.dirname(filePath)),[]);
  await save(session.id,start(1));
  assert.match(notices[1][1],/已导出/);
});

test('overall transfer deadline applies even if every requested page arrives',async t=>{
  const filePath=await destination(t),session=viewer(),notices=[];
  let now=0,pulls=0;
  t.mock.method(performance,'now',()=>now);
  const save=createExporter({getSession:()=>session,pick:async()=>({filePath}),
    request:q=>{pulls++;now+=3500;save.chunk(q.id,piece(q));},
    notify:(...args)=>notices.push(args)});
  await save(session.id,start(200));
  assert.equal(pulls,5);
  assert.match(notices[0][1],/超时/);
  assert.deepEqual(await fs.readdir(path.dirname(filePath)),[]);
});

test('renderer honors ordered pulls, teardown, stale replies and the bounded legacy fixture',async()=>{
  const {createExportSender}=await import('../src/renderer/export-chunks.mjs');
  const sent=[],shown=[];
  const sender=createExportSender((...args)=>sent.push(args),s=>shown.push(s));
  const id='same',rows=piece({count:33,offset:0}).rows;
  assert.ok(!sender.begin(id,[],true));
  assert.ok(!sender.begin(id,new Array(1801),true));
  assert.ok(sender.begin(id,rows,true));
  const {token}=sent[0][1];
  sender.pull({id,token,offset:0,count:32});
  sender.pull({id,token,offset:0,count:32});
  assert.deepEqual(sent.map(s=>s[0]),['exportStats','exportChunk','exportCancel']);
  assert.equal(shown.length,1);
  sender.result({id,token,message:'old'});
  assert.equal(shown.length,1);
  assert.ok(sender.begin(id,rows,true));
  const next=sent.at(-1)[1].token;
  assert.notEqual(next,token);
  sender.cancel();
  assert.deepEqual(sent.at(-1),['exportCancel',{token:next},id]);
  assert.ok(!sender.begin(id,new Array(65),false));
  assert.ok(sender.begin(id,rows,false));
  assert.deepEqual(sent.at(-1),['exportStats',rows,id]);
  sender.result({id,message:'legacy'});
  assert.equal(shown.at(-1),'legacy');
});

test('only the current transfer can cancel a pending picker, duplicates and busy retries stay separate',async t=>{
  const filePath=await destination(t),session=viewer(),notices=[];
  let choose,picks=0,pulls=0;
  const save=createExporter({getSession:()=>session,
    pick:()=>{picks++;return new Promise(resolve=>{choose=resolve;});},
    request:()=>pulls++,notify:(...args)=>notices.push(args)});
  const first=start(),other=start();
  const waiting=save(session.id,first);
  await save(session.id,first);
  await save(session.id,other);
  assert.equal(picks,1);
  assert.equal(notices.length,1);
  assert.match(notices[0][1],/仍在保存/);
  assert.equal(notices[0][2],other.token);
  save.cancel(session.id,{token:first.token});
  choose({filePath});
  await waiting;
  assert.equal(pulls,0);
  assert.equal(notices.length,1);
  assert.deepEqual(await fs.readdir(path.dirname(filePath)),[]);
});

test('closing just after the final page stops the pre-write handoff',async t=>{
  const filePath=await destination(t),session=viewer(),notices=[];
  const save=createExporter({getSession:()=>session,pick:async()=>({filePath}),
    request:q=>{
      const response=piece(q);
      Object.defineProperty(response.rows[0],'fps',{get(){
        queueMicrotask(()=>save.cancel());
        return 120;
      }});
      save.chunk(q.id,response);
    },notify:(...args)=>notices.push(args)});
  await save(session.id,start(1));
  assert.deepEqual(notices,[]);
  assert.deepEqual(await fs.readdir(path.dirname(filePath)),[]);
});
