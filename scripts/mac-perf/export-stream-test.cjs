'use strict';
// CPU tests only. Synthetic JS objects and disposable work/loop-* storage.
// No Electron imports, network connection, capture, system input or window.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {setTimeout:wait}=require('node:timers/promises');
const fs=require('node:fs');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const {makeProbe,install,monitor}=require('./export-stream-probe.cjs');
const {plan,validOrder,validate,summary,label,verify}=require('./export-stream-results.cjs');
const {sample}=require('./export-pressure.cjs');
const {serializeCsv}=require('../../src/main/report.cjs');
const work=path.resolve(__dirname,'../../work');
const expected=serializeCsv(Array.from({length:1800},(_,i)=>sample(i)));
const bytes=Buffer.byteLength(expected);
const scratch=()=>fs.mkdtempSync(path.join(work,'loop-'));

function row(i) {
  return {intervalMs:1000,frames:120*(i+1),presentFps:120,dropped:0,drawableWidth:2560,drawableHeight:1600,
    frameAgeMs:19,frameAgeP95Ms:26,presentIntervalMs:8.33,presentIntervalP95Ms:10,presentIntervalMaxMs:41};
}
function trial(arm) {
  return {arm,bytes,verified:7,video:Array.from({length:24},(_,i)=>row(i)),
    slots:plan.map(({ordinal,active,offset})=>({
      ordinal,active,offsetMs:offset,mainGapMs:8,mainTicks:100,mainSpanMs:450,
      firstArrivalMs:active?8:null,saveMs:active?15:null,
      bridgeCalls:active?(arm==='A'?1:58):0,bridgeMs:active?10:0,bridgeMaxMs:active?(arm==='A'?10:1):0,
      rendererGapMs:14,rendererTicks:100,rendererSpanMs:450,totalMs:active?23:null
    }))};
}

test('ABBA schedule, count and timing reconstruction',()=>{
  assert(validOrder('ABBA') && validOrder('BAABABBA'));
  assert(!validOrder('AAA') && !validOrder('BABBA') && !validOrder('ABBA'.repeat(5)));
  const items=Array.from('ABBA',trial);
  // The fourth interval contains the pulse after the third stats delivery.
  items[0].video[3].presentFps=106;
  for (const r of items[0].video.slice(3)) r.frames-=14;
  const out=summary('ABBA',items);
  assert.equal(out.A.exportTiming.mainGapMs.n,14);
  assert.equal(out.columns,101);
  assert.equal(out.bytes,980061);
  const v94=items.map(row=>({...row,bytes:915163}));
  assert.equal(summary('ABBA',v94,94).columns,94);
  assert.throws(()=>summary('ABBA',v94,101));
  assert.throws(()=>summary('ABBA',items,94));
  const v77=items.map(row=>({...row,bytes:790719}));
  assert.equal(summary('ABBA',v77,77).columns,77);
  assert.throws(()=>summary('ABBA',v77,94));
  assert.throws(()=>summary('ABBA',items,77));
  assert.throws(()=>summary('ABBA',items,76));
  const v76=items.map(row=>({...row,bytes:780807}));
  assert.equal(summary('ABBA',v76,76).columns,76);
  assert.throws(()=>summary('ABBA',v76,77));
  assert.throws(()=>summary('ABBA',items,72));
  const legacy=items.map(row=>({...row,bytes:719578}));
  assert.equal(summary('ABBA',legacy,72).columns,72);
  assert.throws(()=>summary('ABBA',legacy,76));
  assert.equal(out.A.duringExport.fps,119);
  assert.equal(out.A.duringControl.fps,120);
  assert.equal(out.B.duringExport.fps,120);
  assert.equal(out.A.rolling10s.presentIntervalMaxMs.max,41);
});

test('reject wrong identity of trial, partial files, metadata leaks and invalid measurements',()=>{
  for(const change of [
    t=>t.arm='B',t=>t.slots.pop(),t=>t.video.pop()&&t.video.pop(),
    t=>t.slots[0].firstArrivalMs=null,t=>t.slots[2].bridgeCalls=58,t=>t.verified=8,
    t=>t.video[12].frames++,t=>t.video[14].presentFps=Infinity,t=>t.slots[0].token='extra',
    t=>t.video[15].label='extra',t=>t.video[17].drawableWidth=2100,
    t=>t.video[2].frameAgeP95Ms=0,t=>t.slots[0].totalMs=0,t=>t.slots[1].active=true
  ]) {
    const t=trial('A'); change(t);
    assert.throws(()=>validate(t,'A',bytes));
  }
});

test('offline check requires all fixed observations and an identical summary',()=>{
  const root=scratch();
  try {
    const items=Array.from('BAAB',trial);
    const record=summary('BAAB',items);
    const write=(target,data)=>fs.writeFileSync(path.join(root,target),JSON.stringify(data));
    write('summary.json',record);
    items.forEach((r,i)=>write(label(i,r.arm),r));
    assert.deepEqual(verify(root),record);
    record.B.steady.fps=121;
    write('summary.json',record);
    assert.throws(()=>verify(root));
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});

async function simulate(arm) {
  const root=scratch();
  const probe=makeProbe(arm,root);
  const id='temporary';
  const state={session:{id,role:'viewer',phase:'streaming',video:{fps:120}}};
  let deliver;
  const win={isVisible:()=>true,isMinimized:()=>false,webContents:{
    send(_channel,type,payload) {
      const copy=structuredClone(payload);
      setImmediate(()=>deliver(type,copy));
    }
  }};
  const names=['window','location','document'];
  const old=names.map(k=>Object.getOwnPropertyDescriptor(globalThis,k));
  try {
    globalThis.location={href:pathToFileURL(path.resolve(__dirname,'../../src/renderer/index.html')).href};
    globalThis.document={visibilityState:'visible'};
    globalThis.window={uni:{
      listen(fn) {deliver=fn;},
      command(action,payload,target) {
        const copy=structuredClone(payload);
        setImmediate(()=>assert(probe.handle(action,copy,target)));
      }
    }};
    await probe.ready({win,state,js:async source=>{
      assert(source.includes(sample.toString()));
      return install(id,arm,sample,monitor,'已导出本次会话的性能采样。');
    }});
    for(let i=0;i<24;i++) {
      probe.sample({...row(i),width:2560,height:1600,codec:'H265',transport:'metal'});
      const spec=plan.find(s=>s.ordinal===i+1);
      if (spec) await wait(spec.offset+570);
      await probe.step({i});
    }
    assert.deepEqual(fs.readdirSync(root),['trial.json']);
    validate(JSON.parse(fs.readFileSync(path.join(root,'trial.json'),'utf8')),arm,bytes);
    assert.equal(probe.handle('exportStats',[],id),false);
  } finally {
    names.forEach((k,i)=>old[i]?Object.defineProperty(globalThis,k,old[i]):delete globalThis[k]);
    fs.rmSync(root,{recursive:true,force:true});
  }
}
test('disposable mock transports run the real sender, serializer, exclusive file creation and verification',
  {skip:process.env.UR_EXPORT_CPU_INTEGRATION!=='1'},async()=>{
    await simulate('A');
    await simulate('B');
  });
