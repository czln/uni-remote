'use strict';
// Offline verifier. No Electron, profile, GUI or network dependencies.
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const VIDEO=['intervalMs','frames','presentFps','dropped','drawableWidth','drawableHeight',
  'frameAgeMs','frameAgeP95Ms','presentIntervalMs','presentIntervalP95Ms','presentIntervalMaxMs'];
const SLOT=['ordinal','active','offsetMs','mainGapMs','mainTicks','mainSpanMs',
  'firstArrivalMs','saveMs','bridgeCalls','bridgeMs','bridgeMaxMs',
  'rendererGapMs','rendererTicks','rendererSpanMs','totalMs'];
const plan=Array.from({length:14},(_,n)=>({
  ordinal:3+3*Math.floor(n/2)+n%2,
  active:n%2===0,
  offset:[228,269,309,245,286,327,261][Math.floor(n/2)]
}));
const validOrder=order=>typeof order==='string' && /^(?:ABBA|BAAB){1,4}$/.test(order);
const label=(index,arm)=>'trial-'+String(index+1).padStart(2,'0')+'-'+arm+'.json';
function numeric(n,lo=0,hi=100000) {
  assert(Number.isFinite(n) && n>=lo && n<=hi,'Invalid measurement');
}
function schema(row,keys) {
  assert(row && typeof row==='object' && !Array.isArray(row));
  assert.deepEqual(Object.keys(row).sort(),keys.slice().sort());
}

function validate(data,expectedArm,bytes) {
  schema(data,['arm','bytes','verified','video','slots']);
  assert(data.arm===expectedArm && ['A','B'].includes(data.arm));
  assert(Number.isInteger(bytes) && bytes>0 && bytes<=4000000 && data.bytes===bytes && data.verified===7);
  assert(Array.isArray(data.slots) && data.slots.length===plan.length);
  assert(Array.isArray(data.video) && data.video.length>=23 && data.video.length<=26);
  let frames=0;
  for (let i=0;i<data.video.length;i++) {
    const row=data.video[i];
    schema(row,VIDEO);
    numeric(row.intervalMs,1,5000);
    numeric(row.frames);
    numeric(row.presentFps,0,1000);
    numeric(row.dropped);
    assert(Number.isInteger(row.frames) && Number.isInteger(row.dropped));
    assert(Math.abs(row.frames-frames-row.presentFps*row.intervalMs/1000)<0.001);
    frames=row.frames;
    if (i<2 && row.drawableWidth===null) assert.equal(row.drawableHeight,null);
    else {
      numeric(row.drawableWidth,1,2560);
      numeric(row.drawableHeight,1,1600);
      assert(Number.isInteger(row.drawableWidth) && Number.isInteger(row.drawableHeight));
      if (i>=2) assert(row.drawableWidth===data.video[2].drawableWidth &&
        row.drawableHeight===data.video[2].drawableHeight,'Drawing geometry changed');
    }
    for (const group of [VIDEO.slice(6,8),VIDEO.slice(8)]) {
      if (row[group[0]]===null) assert(group.every(key=>row[key]===null));
      else {
        let last=0;
        for (const key of group) {numeric(row[key],last,60000);last=row[key];}
      }
    }
  }
  for (let i=0;i<plan.length;i++) {
    const row=data.slots[i],spec=plan[i];
    schema(row,SLOT);
    assert(row.ordinal===spec.ordinal && row.active===spec.active);
    numeric(row.offsetMs,spec.offset-2,460);
    for (const who of ['main','renderer']) {
      numeric(row[who+'SpanMs'],440,1000);
      numeric(row[who+'GapMs'],0,row[who+'SpanMs']);
      assert(Number.isInteger(row[who+'Ticks']) && row[who+'Ticks']>0);
    }
    assert.equal(row.bridgeCalls,spec.active?(expectedArm==='A'?1:58):0);
    numeric(row.bridgeMs,0,450);
    numeric(row.bridgeMaxMs,0,row.bridgeMs);
    if (spec.active) {
      numeric(row.firstArrivalMs,0,row.mainSpanMs);
      numeric(row.saveMs,0,row.mainSpanMs);
      numeric(row.totalMs,row.bridgeMs-0.01,row.rendererSpanMs);
    } else {
      assert(row.firstArrivalMs===null && row.saveMs===null && row.totalMs===null && row.bridgeMs===0);
    }
  }
}

const rounded=v=>Math.round(v*1000)/1000;
function stats(values) {
  const a=values.filter(v=>v!==null).sort((x,y)=>x-y);
  if (!a.length) return null;
  const middle=Math.floor(a.length/2);
  return {n:a.length,p50:rounded(a.length%2?a[middle]:(a[middle-1]+a[middle])/2),
    p95:rounded(a[Math.ceil(a.length*.95)-1]),max:rounded(a.at(-1))};
}
function rate(rows) {
  const ms=rows.reduce((n,r)=>n+r.intervalMs,0);
  const frames=rows.reduce((n,r)=>n+Math.round(r.presentFps*r.intervalMs/1000),0);
  return {intervals:rows.length,ms:rounded(ms),frames,fps:rounded(1000*frames/ms),
    dropped:rows.reduce((n,r)=>n+r.dropped,0)};
}
function describe(trials) {
  const slots=trials.flatMap(r=>r.slots).filter(r=>r.active);
  const controls=trials.flatMap(r=>r.slots).filter(r=>!r.active);
  // The native sample that follows each pulse describes a complete interval.
  // Neither FPS nor dropped counts can be narrowed to just the file write.
  const windows=active=>trials.flatMap(t=>t.slots.filter(s=>s.active===active)
    .map(s=>t.video[s.ordinal]));
  const steady=trials.flatMap(t=>t.video.slice(2,23));
  const rolling=trials.flatMap(t=>t.video.slice(11,23));
  const metrics=(rows,fields)=>Object.fromEntries(fields.map(k=>[k,stats(rows.map(r=>r[k]))]));
  return {
    steady:rate(steady),duringExport:rate(windows(true)),duringControl:rate(windows(false)),
    exportTiming:metrics(slots,['mainGapMs','rendererGapMs','firstArrivalMs','saveMs','bridgeMs','bridgeMaxMs','totalMs']),
    controlTiming:metrics(controls,['mainGapMs','rendererGapMs']),
    rolling10s:metrics(rolling,['frameAgeP95Ms','presentIntervalP95Ms','presentIntervalMaxMs'])
  };
}
function summary(order,items,columns=101) {
  assert([72,76,77,94,101].includes(columns));
  assert(validOrder(order) && Array.isArray(items) && items.length===order.length);
  const bytes=items[0].bytes;
  // Bytes are deterministic for the fixed 1,800-row pressure fixtures.
  // A label edit cannot turn a legacy trace into the current workload.
  const expectedBytes = {72:719578,76:780807,77:790719,94:915163,101:980061};
  assert.equal(bytes,expectedBytes[columns]);
  items.forEach((t,i)=>validate(t,order[i],bytes));
  const {drawableWidth,drawableHeight}=items[0].video[2];
  assert(items.every(t=>t.video[2].drawableWidth===drawableWidth && t.video[2].drawableHeight===drawableHeight));
  return {order,bytes,rows:1800,columns,drawableWidth,drawableHeight,
    perTrial:items.map((t,i)=>({trial:i+1,arm:t.arm,...describe([t])})),
    A:describe(items.filter(t=>t.arm==='A')),B:describe(items.filter(t=>t.arm==='B'))};
}
function readJSON(file) {
  const stat=fs.lstatSync(file);
  assert(stat.isFile() && stat.size>0 && stat.size<=256*1024);
  return JSON.parse(fs.readFileSync(file,'utf8'));
}
function verify(root) {
  assert(fs.lstatSync(root).isDirectory());
  const recorded=readJSON(path.join(root,'summary.json'));
  const {order}=recorded;
  assert(validOrder(order));
  const files=Array.from(order,(arm,i)=>label(i,arm));
  assert.deepEqual(fs.readdirSync(root).sort(),[...files,'summary.json'].sort());
  const out=summary(order,files.map(f=>readJSON(path.join(root,f))),recorded.columns);
  assert.deepEqual(recorded,out);
  return out;
}
if (require.main===module) {
  try {
    assert(process.argv.length===3);
    const result=verify(process.argv[2]);
    console.log(JSON.stringify({order:result.order,A:result.A,B:result.B}));
  } catch {console.error('Unverified export stream experiment');process.exitCode=1;}
}
module.exports={plan,VIDEO,SLOT,validOrder,label,validate,summary,readJSON,verify};
