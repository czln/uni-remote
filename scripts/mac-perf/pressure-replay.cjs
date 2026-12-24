'use strict';
// Offline sanity check for the two observable delay hints. Echo times are
// evaluation labels only. No echo, timer, socket or device is used by the HUD.
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {pressureHint}=require('../../src/renderer/pressure.mjs');
const {parseSession}=require('../diagnostics/parse.cjs');
const schema=require('../../src/main/report.cjs');
const docs=path.resolve(__dirname,'../../docs');
const read=file=>fs.readFileSync(file,'utf8');
function table(file) {
  const [header,...body]=read(file).trimEnd().split(/\r?\n/);
  const keys=header.split(',');
  assert(keys.includes('echoSamples') && keys.includes('echoOver20Ms'));
  return body.map(row=>{
    const values=row.split(',');
    assert.equal(values.length,keys.length);
    return Object.fromEntries(values.map((v,i)=>[keys[i],v]));
  });
}
function count(refs,input) {
  const groups=Map.groupBy(refs,r=>r.tag || (r.group+'-'+r.profile));
  const byClass={};
  for (const [key,labels] of groups) {
    const rows=parseSession(input(key),schema);
    assert.equal(rows.length,labels.length+2);
    for(const [j,r] of labels.entries()) {
      const i=j+2;
      assert(!r.ordinal || Number(r.ordinal)===i+1);
      const n=Number(r.echoSamples),over=Number(r.echoOver20Ms);
      assert(Number.isInteger(n) && Number.isInteger(over) && over>=0 && n>=over);
      const k=!n?'missing':over?'slow':'normal';
      const stats=byClass[k]??={intervals:0,retransmit:0,transitAndAck:0};
      ++stats.intervals;
      const now=rows[i];
      now._framesUnchanged=now.frames>0 && rows[i-1].frames===now.frames && now.intervalMs>=800;
      const hint=pressureHint(rows.slice(Math.max(0,i-4),i+1));
      if(hint==='近期多次重传且帧确认耗时偏高') ++stats.retransmit;
      if(hint==='传输与帧确认 P95 多次达到 40 ms') ++stats.transitAndAck;
    }
  }
  return {sessions:groups.size,...byClass};
}
function archived() {
  const input=key=>{
    assert(/^capture\d+-window-(?:1440p|1600p|4k)(?:60|120)$/.test(key));
    return read(path.join(docs,'mac-sessions',key+'.csv'));
  };
  const logs=['mac-echo-windows','mac-echo-followup-windows','mac-echo-animation-windows','mac-loop-intervals'];
  return count(logs.flatMap(name=>table(path.join(docs,name+'.csv'))),input);
}
function paired(dir) {
  return count(table(path.join(dir,'by-second','intervals.csv')),key=>{
    assert(/^(?:prod4|prod16|sim19|sim4)0[1-8]$/.test(key));
    return read(path.join(dir,key,'samples.csv'));
  });
}
if (require.main===module) {
  assert(process.argv.length===2 || process.argv.length===3);
  console.log('Historical captures',JSON.stringify(archived()));
  if (process.argv[2]) console.log('Paired trials',JSON.stringify(paired(process.argv[2])));
}
module.exports={archived,paired};
