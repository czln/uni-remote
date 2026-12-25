'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
const path=require('node:path');
const {inspect,report}=require('../scripts/mac-cec-history.cjs');

const start='2026-12-24T23:50:59',end='2026-12-25T00:51:00';
const args=['studio-mini',start,end];
const last='2026-12-24T23:57:23.553';
const rows=JSON.stringify([['2026-12-24T23:51:25.019','imageViewOn'],
  ['2026-12-24T23:51:25.310','tvOn'],['2026-12-24T23:57:23.097','standbyRequest'],[last,'tvStandby']]);

test('a late standby acknowledgement does not undo a TV power-on during the observed interval',()=>{
  const text=report(rows,start,end);
  assert.match(text,/开机请求 1 条，电视开机回报 1 条，电视待机回报 1 条/);
  assert.match(text,/未通过保持待机验收/);
  for(const raw of ['[]',JSON.stringify([[last,'standbyRequest']]),JSON.stringify([[last,'tvStandby']])])
    assert.match(report(raw,start,end),/未取得全程待机证明/);
});

test('time bounds, dates and SSH destinations validate before the first operation',()=>{
  const calls=[];
  for(const bad of [['-F',start,end],['bad;name',start,end],['studio-mini',end,start],
    ['studio-mini','2026-02-30T00:00:00',end],['studio-mini',start,end+'\n'],
    ['studio-mini',start,end+';oops'],['studio-mini',start,end,'--other']])
    assert.equal(inspect(bad,{gate:()=>calls.push('gate'),run:()=>calls.push('remote')}).code,64);
  assert.deepEqual(calls,[]);
});

test('only a verified target and typed records are accepted, private diagnostics cannot escape',()=>{
  const gate=argv=>assert.deepEqual(argv,['studio-mini','--installed-only']);
  const ok=inspect(args,{gate,run:(command,argv,options)=>{
    assert.equal(command,'/usr/bin/ssh');
    assert(argv.includes('StrictHostKeyChecking=yes'));
    assert(argv.includes('ForwardAgent=no'));
    assert.equal(argv.at(-1),'/usr/bin/python3 -I -B - '+start+' '+end);
    assert.equal(options.shell,undefined);
    assert(options.input.includes('"/usr/bin/log", "show"'));
    return rows;
  }});
  assert.equal(ok.code,0);
  assert.match(ok.message,/23:57:23.553  电视回报待机/);
  let attempted=false;
  const fail=()=>{throw Error('PRIVATE');};
  assert.equal(inspect(args,{gate:fail,run:()=>{attempted=true;}}).code,1);
  assert.equal(attempted,false);
  for(const run of [fail,()=>JSON.stringify([[last,'PRIVATE']]),()=>JSON.stringify([[last,'tvOn','PRIVATE']]),
    ()=>JSON.stringify([[last,'tvStandby'],[start+'.000','tvOn']]),()=>JSON.stringify([[end+'.000','tvOn']])]) {
    const result=inspect(args,{gate,run});
    assert.equal(result.code,1);
    assert(!result.message.includes('PRIVATE'));
  }
});

test('the on-host filter distinguishes the TV from the playback device without accessing any system log',
  {skip:process.platform!=='darwin'},()=>{
  const source=path.join(__dirname,'../scripts/mac-cec-history.py');
  execFileSync('/usr/bin/python3',['-I','-B','-c',`
import runpy,sys
read = runpy.run_path(sys.argv[1])["classify"]
assert read("TX: Playback Device 1 -> TV: <Image View On>")=="imageViewOn"
assert read("TX: Playback Device 1 -> Broadcast: <Active Source> 1.0.0.0")=="activeSource"
assert read("RX: TV -> Broadcast: <Report Power Status> On")=="tvOn"
assert read("RX: TV -> Broadcast: <Report Power Status> Standby")=="tvStandby"
assert read("RX: TV -> Playback Device 1: <Report Power Status> Standby to On")=="tvOther"
assert read("TX: Playback Device 1 -> Broadcast: <Report Power Status> Standby") is None
assert read("RX: TV -> Playback Device 1: <Give Device Power Status>")=="unclassified"
assert read("RX: TV -> Broadcast: <Standby>") is None
assert read("TX: Playback Device 1 -> Broadcast: <Standby>")=="standbyRequest"
assert read("unrecognized private text")=="unclassified"
`,source],{stdio:'pipe'});
});
