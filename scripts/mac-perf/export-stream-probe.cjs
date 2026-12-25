'use strict';
// Synthetic 1600p120 loopback only. An export is compared with a nearby
// no-export observation in the same stream. No UI dialogs or input.
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {createExporter}=require('../../src/main/export.cjs');
const {serializeCsv,MAX_ROWS,CSV_COLUMNS}=require('../../src/main/report.cjs');
const {sample}=require('./export-pressure.cjs');

const SUCCESS='已导出本次会话的性能采样。';
const {VIDEO,SLOT,plan}=require('./export-stream-results.cjs');
const pickFields=(obj,keys)=>Object.fromEntries(keys.map(k=>[k,obj[k]]));

// Same low-rate sentinel on both event loops. No IPC polling. Values include
// the nominal 4 ms period, other scheduled work and timer coalescing.
function monitor() {
  const start=performance.now();
  let last=start, gap=0, ticks=0;
  const tick=()=>{
    const now=performance.now();
    gap=Math.max(gap,now-last);
    last=now;
  };
  const timer=setInterval(()=>{ticks++;tick();},4);
  return ()=>{
    clearInterval(timer);
    tick();
    return {gap,ticks,span:last-start};
  };
}

// This function executes in the ordinary renderer via the fixture's existing
// executeJavaScript hook. Its only transport is the unmodified preload bridge.
// The supplied sample factory and monitor are local test source functions.
async function install(id,arm,makeSample,watch,success) {
  const {createExportSender}=await import(new URL('./export-chunks.mjs',location.href).href);
  const samples=Array.from({length:1800},(_,i)=>Object.freeze(makeSample(i)));
  const {command,listen}=window.uni;
  let slot;
  function send(action,payload,target) {
    const begin=performance.now();
    command(action,payload,target);
    const ms=performance.now()-begin;
    slot.bridgeMs+=ms;
    slot.bridgeMaxMs=Math.max(slot.bridgeMaxMs,ms);
    slot.bridgeCalls++;
  }
  function finished(message) {
    if (!slot || !slot.active || slot.totalMs!==null || message!==success) throw Error('Export failed');
    slot.totalMs=performance.now()-slot.start;
  }
  const sender=createExportSender(send,finished);
  listen((type,p)=>{
    if (p?.id!==id) return;
    if (type==='exportPull' && slot && arm==='B') sender.pull(p);
    if (type==='exportResult' && slot) {
      if (arm==='A') finished(p.message);
      else sender.result(p);
    }
    if (type!=='stressWindow') return;
    if (slot || document.visibilityState!=='visible') throw Error('Invalid stress window');
    slot={ordinal:p.ordinal,active:p.active,totalMs:null,bridgeCalls:0,bridgeMs:0,bridgeMaxMs:0};
    const stop=watch();
    setTimeout(()=>{
      const {gap,ticks,span}=stop();
      const {ordinal,totalMs,bridgeCalls,bridgeMs,bridgeMaxMs}=slot;
      slot=null;
      command('stressTiming',{ordinal,totalMs,bridgeCalls,bridgeMs,bridgeMaxMs,
        rendererGapMs:gap,rendererTicks:ticks,rendererSpanMs:span},id);
    },450);
    slot.start=performance.now();
    if (!p.active) return;
    const rows=samples.slice();
    if (arm==='A') send('exportStats',rows,id);
    else if (!sender.begin(id,rows,true)) throw Error('Unable to start chunk transfer');
  });
  return samples.length;
}

function makeProbe(arm,root) {
  assert(arm==='A'||arm==='B');
  assert.equal(MAX_ROWS,1800);
  assert.equal(CSV_COLUMNS.length,94);
  assert.equal(CSV_COLUMNS.at(-1),'controlRttCount');
  const expected=Buffer.from(serializeCsv(Array.from({length:MAX_ROWS},(_,i)=>sample(i))));
  const video=[],slots=[],files=[];
  let target,win,state,save,slot,queued=false,closed=false,failed=false;
  const live=()=>!closed && target && state.session===target &&
    target.phase==='streaming' && target.role==='viewer' && !target.authentication;
  const post=(type,data)=>win.webContents.send('uni:event',type,data);
  function notify(id,message,token) {
    if (!live() || target.id!==id || !slot?.active || message!==SUCCESS ||
        !slot.received || slot.saveMs!==null) {failed=true;return;}
    slot.saveMs=performance.now()-slot.received;
    post('exportResult',{id,message,token});
  }
  const pick=async()=>({canceled:false,filePath:slot.filePath});
  async function legacy(id,rows) {
    assert.equal(rows.length,MAX_ROWS);
    const {filePath}=await pick();
    assert(live());
    const csv=serializeCsv(rows);
    await fs.writeFile(filePath,csv,{mode:0o600,flag:'wx',encoding:'utf8'});
    notify(id,SUCCESS);
  }
  function settle() {
    if (!slot?.main || !slot?.renderer) return;
    if (slot.active!==(slot.saveMs!==null && slot.renderer.totalMs!==null)) failed=true;
    const {gap,ticks,span}=slot.main;
    slots.push(pickFields({...slot,...slot.renderer,mainGapMs:gap,mainTicks:ticks,mainSpanMs:span},SLOT));
    slot=null;
  }
  function handle(action,payload,id) {
    if (closed || !['exportStats','exportChunk','exportCancel','stressTiming'].includes(action)) return false;
    if (!live() || target.id!==id || !slot) {failed=true;return true;}
    if (action==='stressTiming') {
      if (slot.renderer || payload.ordinal!==slot.ordinal) failed=true;
      else {slot.renderer=payload;settle();}
    } else if (action==='exportStats' && slot.active && !slot.received) {
      slot.received=performance.now();
      slot.firstArrivalMs=slot.received-slot.start;
      (arm==='A'?legacy:save)(id,payload).catch(()=>{failed=true;});
    } else if (action==='exportChunk' && slot.active && arm==='B') save.chunk(id,payload);
    else failed=true;
    return true;
  }
  function onSample(row) {
    if (closed) return;
    if (row.transport!=='metal' || row.width!==2560 || row.height!==1600 ||
        row.codec!=='H265' || slot || queued) {failed=true;return;}
    video.push(pickFields(row,VIDEO));
    const spec=plan[slots.length];
    if (!spec || video.length!==spec.ordinal) return;
    const preceding=performance.now();
    queued=true;
    setTimeout(()=>{
      queued=false;
      if (!live() || !win.isVisible() || win.isMinimized() || slot) {failed=true;return;}
      const {ordinal,active}=spec;
      const filePath=path.join(root,'export-'+ordinal+'.csv');
      if (active) files.push(filePath);
      const now=performance.now();
      slot={ordinal,active,filePath,start:now,offsetMs:now-preceding,firstArrivalMs:null,saveMs:null};
      const stop=monitor();
      setTimeout(()=>{slot.main=stop();settle();},450);
      post('stressWindow',{id:target.id,ordinal,active});
    },spec.offset);
  }
  async function ready(context) {
    ({win,state}=context);
    target=state.session;
    assert(live());
    assert.equal(target.video.fps,120);
    save=createExporter({getSession:()=>state.session,pick,notify,
      request:payload=>post('exportPull',payload)});
    // Only known fixture code and the disposable session UUID are evaluated.
    const setup='('+install.toString()+')('+[JSON.stringify(target.id),JSON.stringify(arm),
      sample.toString(),monitor.toString(),JSON.stringify(SUCCESS)].join(',')+')';
    assert.equal(await context.js(setup),MAX_ROWS);
  }
  async function step({i}) {
    assert(!failed,'Export timings unavailable, stream changed or deadline missed');
    if (i!==23) return;
    assert(live() && !slot && !queued && slots.length===plan.length && video.length>=23);
    closed=true;
    assert.equal(files.length,7);
    // All verification happens *after* every timed interval.
    for (const file of files) {
      const info=await fs.lstat(file);
      assert(info.isFile() && (info.mode&0o777)===0o600 && info.size===expected.length);
      assert((await fs.readFile(file)).equals(expected),'Export did not match the reference bytes');
      await fs.unlink(file);
    }
    await fs.writeFile(path.join(root,'trial.json'),JSON.stringify({
      arm,bytes:expected.length,verified:files.length,video,slots
    }),{flag:'wx',mode:0o600});
  }
  return {sample:onSample,handle,ready,step};
}
module.exports={makeProbe,plan,VIDEO,SLOT,monitor,install};
