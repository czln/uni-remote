const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {createExporter}=require('../src/main/export.cjs');

test('only active viewer can export a bounded snapshot, once, to a fresh CSV',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'uni-export-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  let id='x';
  const session={id,role:'host',phase:'streaming'};
  const notices=[];
  let chosen=path.join(dir,'perf.csv'), count=0, change=false;
  const save=createExporter({getSession:()=>session,pick:async()=>{
    count++;
    if(change) session.id='reconnected';
    return {filePath:chosen,canceled:!chosen};
  },notify:(sid,notice)=>notices.push([sid,notice])});
  const rows=[{width:1920,fps:59.1,host:'ignore-me'}];
  await save(id,rows);
  session.role='viewer';session.phase='negotiating';
  await save(id,rows);
  session.phase='streaming';
  await save('wrong',rows);await save(id,[]);await save(id,new Array(1801));
  assert.equal(count,0);
  await Promise.all([save(id,rows),save(id,rows)]);
  assert.equal(count,1);assert.equal(notices.length,1);
  const csv=await fs.readFile(chosen,'utf8');
  assert.match(csv,/59\.1/);assert(!csv.includes('ignore-me'));
  await save(id,[{fps:0}]);
  assert.equal(await fs.readFile(chosen,'utf8'),csv);
  assert.match(notices.at(-1)[1],/存在/);
  chosen=path.join(dir,'invalid.txt');
  await save(id,rows);
  chosen='';
  await save(id,rows);
  chosen=path.join(dir,'next.csv');change=true;
  await save(id,rows);
  assert.deepEqual(await fs.readdir(dir),['perf.csv']);
});

test('a new viewer gets a retry result while the old Save dialog is still closing',async()=>{
  const session={id:'old',role:'viewer',phase:'streaming'};
  const notices=[];
  let done,asked=0;
  const save=createExporter({getSession:()=>session,
    pick:()=>{asked++;return new Promise(resolve=>{done=resolve;});},
    notify:(id,message)=>notices.push([id,message])});
  const rows=[{fps:60}];
  const old=save('old',rows);
  await save('old',rows);
  session.id='new';
  await save('old',rows);
  await save('new',[]);
  session.authentication=true;
  await save('new',rows);
  session.authentication=false;
  assert.deepEqual(notices,[]);
  await save('new',rows);
  assert.equal(asked,1);
  assert.deepEqual(notices,[['new','上一份采样仍在保存，请稍后重试。']]);
  done({canceled:true});
  await old;
  assert.equal(notices.length,1);
  const retry=save('new',rows);
  assert.equal(asked,2);
  done({canceled:true});
  await retry;
  assert.deepEqual(notices.at(-1),['new','']);
});

test('authentication never starts or completes a pending desktop export',async()=>{
  const session={id:'viewer',role:'viewer',phase:'streaming',authentication:true};
  let picks=0;
  const save=createExporter({getSession:()=>session,
    pick:async()=>{picks++;session.authentication=true;return {canceled:true};},
    notify:()=>assert.fail('No authentication feedback')});
  await save('viewer',[{fps:60}]);
  assert.equal(picks,0);
  session.authentication=false;
  await save('viewer',[{fps:60}]);
  assert.equal(picks,1);
});
