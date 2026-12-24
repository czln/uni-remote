'use strict';
// Usage: node scripts/mac-perf/export-stream.cjs --run ABBA
//        node scripts/mac-perf/export-stream.cjs --check work/bench/export-stream-ABBA
// Every trial starts a new renderer, two disposable loopback peers and the
// synthetic-only ABI 101 hardware encoder/decoder. No display or input API.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {spawnSync}=require('node:child_process');
const {validOrder,validate,label,verify,summary,readJSON}=require('./export-stream-results.cjs');
const work=path.resolve(__dirname,'../../work');
const options={UR_RETINA:'1',UR_CONSTANT_TARGET:'1',UR_MOTION:'1',UR_VIEW_SIZE:'workspace'};

function privateDir(dir) {
  assert(path.dirname(dir)===work && /^loop-[A-Za-z0-9]{6}$/.test(path.basename(dir)));
  const st=fs.lstatSync(dir);
  assert(st.isDirectory() && st.uid===process.getuid() && !(st.mode&0o077));
}
function child() {
  const {app}=require('electron');
  console.error('Synthetic export session initialized');
  const dir=app.getPath('userData'),arm=process.env.UR_EXPORT_ARM;
  privateDir(dir);
  assert(!app.isPackaged && process.argv.includes('--user-data-dir='+dir) && ['A','B'].includes(arm));
  for (const key of Object.keys(process.env)) if (key.startsWith('UR_') && key!=='UR_EXPORT_ARM')
    assert(Object.hasOwn(options,key),'Unexpected fixture option');
  for (const [key,value] of Object.entries(options)) assert.equal(process.env[key],value);
  const probe=require('./export-stream-probe.cjs').makeProbe(arm,dir);
  require('./session.cjs').launch({profiles:[['1600p120',2560,120,1600]],host:'127.0.0.1',
    fixture:true,folder:path.join(dir,'observed'),seconds:24,
    ready:probe.ready,step:probe.step,exportProbe:probe});
}

function runTrial(arm,bytes) {
  const dir=fs.mkdtempSync(path.join(work,'loop-'));
  privateDir(dir);
  try {
    const env={...process.env};
    for (const key of Object.keys(env)) if (key.startsWith('UR_')) delete env[key];
    delete env.ELECTRON_RUN_AS_NODE;
    Object.assign(env,options,{UR_EXPORT_ARM:arm});
    const r=spawnSync(require('electron'),[__filename,'--user-data-dir='+dir],
      {env,timeout:55000,maxBuffer:1024*1024,encoding:'utf8'});
    if (r.status!==0 || r.error) {
      const log=(r.stderr||'')+(r.stdout||'');
      const clue=['Invalid stress window','Export timings unavailable','Export did not match',
        'Unexpected fixture option','Unable to start chunk','active native layout','Timeout pair','Timeout video',
        'native video','Export failed','samples','import','module','AssertionError'].find(t=>log.includes(t));
      const lines=[...log.matchAll(/(export-stream(?:-probe)?|session)\.cjs:(\d+):\d+/g)]
        .map(m=>m[1]+':'+m[2]).slice(0,4);
      console.error('Incomplete fixture',r.error?.code??r.status??'timeout',log.includes('Synthetic export session initialized')?'launched':'not launched',clue??'startup',lines.join(','));
      throw Error('Fixture aborted');
    }
    const visible=readJSON(path.join(dir,'observed','visibility.json'));
    assert(visible.filter(x=>x.event==='visible' && x.visible && !x.minimized).length===24);
    assert(!visible.some(x=>['hidden','hide','minimize'].includes(x.event)));
    const data=readJSON(path.join(dir,'trial.json'));
    validate(data,arm,bytes);
    return data;
  } finally {
    // Only delete the fresh, verified loop directory created by this process.
    privateDir(dir);
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});
  }
}

function run(order) {
  assert(validOrder(order));
  assert(process.platform==='darwin' && process.arch==='arm64' && process.getuid()!==0);
  assert(fs.lstatSync(work).isDirectory());
  const bench=path.join(work,'bench');
  assert(fs.lstatSync(bench).isDirectory() && fs.lstatSync(path.join(bench,'Fixture.dylib')).isFile());
  const folder=path.join(bench,'export-stream-'+order);
  fs.mkdirSync(folder,{mode:0o700}); // Never mix or replace trial sets.
  const {sample}=require('./export-pressure.cjs');
  const {serializeCsv}=require('../../src/main/report.cjs');
  const bytes=Buffer.byteLength(serializeCsv(Array.from({length:1800},(_,i)=>sample(i))));
  const write=(name,data)=>fs.writeFileSync(path.join(folder,name),JSON.stringify(data)+'\n',{flag:'wx',mode:0o600});
  const items=Array.from(order,(arm,index)=>{
    const item=runTrial(arm,bytes);
    write(label(index,arm),item);
    console.log('Verified',index+1,arm,item.verified,'exports',item.bytes,'bytes each');
    return item;
  });
  write('summary.json',summary(order,items));
  return verify(folder);
}
function main() {
  if (process.versions.electron) return child();
  const [mode,args]=process.argv.slice(2);
  if (process.argv.length!==4 || !['--run','--check'].includes(mode)) throw Error('Invalid command');
  const report=mode==='--run'?run(args):verify(args);
  const {order,drawableWidth,drawableHeight,A,B}=report;
  console.log(JSON.stringify({order,drawableWidth,drawableHeight,A,B}));
}
// Electron's development loader imports the script as a project module.
if (require.main===module || (process.versions.electron && process.argv.includes(__filename))) {
  try {
    process.umask(0o077);
    main();
  } catch (error) {
    if (process.versions.electron) {
      const location=String(error.stack).match(/export-stream(?:-probe)?\.cjs:\d+:\d+/)?.[0];
      console.error('Test initialization failed',location||'unavailable');
      require('electron').app.exit(1);
    } else {
      const location=String(error.stack).match(/export-stream(?:-results)?\.cjs:\d+:\d+/)?.[0];
      console.error('Export stream test incomplete',location||'unavailable');
      process.exitCode=1;
    }
  }
}
