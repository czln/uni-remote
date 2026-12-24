'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {monitorEventLoopDelay,performance}=require('node:perf_hooks');
const {setTimeout:wait}=require('node:timers/promises');
const {sampler,observeHost}=require('./event-loop-sampler.cjs');

const format={width:2560,height:1600,fps:120};
const keys=['role','profile','ordinal','hostSampleId','elapsedMs','intervalMs','resolutionMs',
  'ticks','p50Ms','p95Ms','maxMs','utilization','cpuMs'];
function fixture(){
  let time=9e6,cpu={user:800000,system:1250000},elu={idle:100,active:100};
  const rows=[],hist={
    enabled:false,resets:0,count:12,max:18_456_300,
    enable(){assert(!this.enabled);this.enabled=true;},
    disable(){assert(this.enabled);this.enabled=false;},
    reset(){this.resets++;},
    percentile(n){assert(this.count>0);return {50:1_032_000,95:1_784_000}[n];}
  };
  const io={create:()=>hist,now:()=>time,cpu:()=>cpu,elu:()=>elu,write:line=>{
    assert.match(line,/^UR_LOOP \{[^\r\n]*\}$/);
    const row=JSON.parse(line.slice(8));
    assert.deepEqual(Object.keys(row),keys);
    rows.push(row);
  }};
  return {io,hist,rows,tick(ms=1000,share=.25){
    time+=ms;
    cpu={user:cpu.user+1_200_000,system:cpu.system+125_271};
    elu={idle:elu.idle+ms*(1-share),active:elu.active+ms*share};
  }};
}

test('viewer intervals and process CPU are relative, permit multiple cores and never copy unknown properties',()=>{
  const f=fixture(), ob=sampler('viewer',{...format,unknown:'PRIVATE'},f.io);
  f.tick(1000.12345);ob.sample();
  assert.deepEqual(f.rows[0],{role:'viewer',profile:'1600p120',ordinal:1,hostSampleId:null,
    elapsedMs:1000.123,intervalMs:1000.123,resolutionMs:1,ticks:12,
    p50Ms:1.032,p95Ms:1.784,maxMs:18.456,utilization:.25,cpuMs:1325.271});
  f.hist.count=0;
  f.tick(999.887);ob.sample();
  const second=f.rows[1];
  assert.deepEqual([second.elapsedMs,second.intervalMs,second.ordinal,second.ticks],[2000.01,999.887,2,0]);
  for (const key of ['p50Ms','p95Ms','maxMs']) assert.equal(second[key],null);
  ob.stop();ob.stop();f.tick();ob.sample();
  assert.equal(f.hist.resets,2);
  assert(!f.hist.enabled);
  assert.equal(f.rows.length,2);
});

test('missing embedded-loop and process counters do not become idle measurements',()=>{
  const f=fixture();
  f.io.elu=()=>({idle:0,active:0});
  f.io.cpu=()=>null;
  const ob=sampler('viewer',format,f.io);
  f.tick();ob.sample();
  assert.equal(f.rows[0].utilization,null);
  assert.equal(f.rows[0].cpuMs,null);
  f.io.elu=()=>({idle:0,active:99});
  f.tick();ob.sample();
  assert.equal(f.rows[1].utilization,null);
  ob.stop();
});

test('matches the host ordinal after callback, leaves a gap on filtering, and cleans up after stop',()=>{
  let count,stop=0,options;
  const bridge=o=>{options=o;return {stop(){stop++;},input:()=>10};};
  const f=fixture();
  const open=observeHost(bridge,()=>count,f.io);
  let calls=0;
  const media=open({role:'host',authentication:false,format,onSample:s=>{
    assert.equal(s.data,'sensitive mock value');
    if (++calls!==2) count=(count??0)+1;
  }});
  assert.equal(media.input(),10);
  for (let i=0;i<3;i++){
    f.tick();
    options.onSample({data:'sensitive mock value'});
  }
  assert.deepEqual(f.rows.map(r=>[r.ordinal,r.hostSampleId]),[[1,1],[2,null],[3,2]]);
  assert(!JSON.stringify(f.rows).includes('sensitive mock value'));
  media.stop();
  assert.equal(stop,1);
  assert(!f.hist.enabled);
  const second=open({role:'host',authentication:false,format,onSample(){}});
  f.tick();options.onSample({});
  assert.equal(f.rows[3].ordinal,1);
  second.stop();
});

test('missing, login, malformed and non-LAN formats are rejected and failures release the monitor',()=>{
  const f=fixture();
  const open=observeHost(()=>{throw Error('relay unavailable');},()=>0,f.io);
  for (const o of [null,{},{role:'viewer',authentication:false,format},
    {role:'host',authentication:true,format},{role:'host',format}])
    assert.throws(()=>open(o),/Ordinary LAN/);
  assert.throws(()=>open({role:'host',authentication:false,format}),/relay unavailable/);
  assert(!f.hist.enabled);
  for (const bad of [null,{}, {...format,width:'2560'},{...format,height:1080},
    {...format,fps:30},{...format,width:3520,height:1980,fps:60}])
    assert.throws(()=>sampler('viewer',bad,f.io),/format/);
  assert.throws(()=>sampler('unlisted',format,f.io),/role/);
  for(const id of ['1',0,-1,NaN,Infinity,1.5,{},Number.MAX_SAFE_INTEGER+1]){
    const ob=sampler('host',format,f.io);
    f.tick();assert.throws(()=>ob.sample(id),/Invalid LAN/);
    assert(!f.hist.enabled);
  }
  const ob=sampler('viewer',format,f.io);
  f.tick();assert.throws(()=>ob.sample(1),/Invalid LAN/);
  assert.equal(f.rows.length,0);
});

test('every approved LAN profile has a fixed, non-identifying label',()=>{
  for(const [width,height,label] of [[2560,1440,'1440p'],[2560,1600,'1600p'],[3840,2160,'4k'],
    [3024,1964,'1964p'],[3520,1980,'1980p']]) {
    for (const fps of width===3520?[120]:[60,120]) {
      const f=fixture(), ob=sampler('host',{width,height,fps},f.io);
      f.tick();ob.sample(1);ob.stop();
      assert.equal(f.rows[0].profile,label+fps);
    }
  }
});

test('real monotonic monitor sees an injected stall and produces numerical samples',async()=>{
  const f=fixture();
  f.io.create=()=>monitorEventLoopDelay({resolution:1});
  f.io.now=()=>performance.now();
  f.io.cpu=()=>process.cpuUsage();
  f.io.elu=()=>performance.eventLoopUtilization();
  const ob=sampler('viewer',format,f.io);
  try {
    await wait(35);
    const end=performance.now()+20;
    while(performance.now()<end) {} // synthetic event loop stall
    await wait(40);
    ob.sample();
    const r=f.rows[0];
    assert(r.ticks>0 && r.maxMs>=15);
    assert(r.p50Ms>0 && r.p95Ms>=r.p50Ms && r.maxMs>=r.p95Ms);
    assert(Number.isFinite(r.cpuMs) && r.cpuMs>=0);
    assert(r.elapsedMs>=70 && r.intervalMs===r.elapsedMs);
  } finally {ob.stop();}
});
