'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {macLoginInstaller}=require('../src/main/mac-login-installer.cjs');

const base='/Applications/Uni Remote.app/Contents/Resources/FirstLogin/';
const executable='/Applications/Uni Remote.app/Contents/MacOS/Uni Remote';
const machine={verifyLoginInstaller:async()=>true,firstLoginInstallation:()=>null,firstLoginInstallationAsync:async()=>null};

function fixture(t) {
  const dir=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'uni-installer-test-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const files=new Map();
  for (const name of ['Enable.pkg','Remove.pkg']) {
    const local=path.join(dir,name);
    fs.writeFileSync(local,'fixture '+name);
    fs.chmodSync(local,process.platform==='win32'?0o444:0o644);
    files.set(base+name,local);
  }
  const open=fs.openSync;
  t.mock.method(fs,'openSync',(file,...args)=>open(files.get(file)??file,...args));
  const stat=file=>files.has(file)?fs.lstatSync(files.get(file),{bigint:true}):undefined;
  const calls=[];
  const create=(options={})=>macLoginInstaller({
    executable,system:'23.4.0',stat,machine,run:async (...args)=>{calls.push(args);},...options
  });
  return {create,stat,calls,source:files.get(base+'Enable.pkg')};
}

test('only fixed signed settings actions can open private snapshots in the system Installer',async t=>{
  const {create,calls,source}=fixture(t);
  const checked=[];
  const f=create({machine:{...machine,verifyLoginInstaller:async(action,data)=>{
    checked.push([action,data.toString()]);
    return true;
  }},run:async(...args)=>{
    calls.push(args);
    const [cmd,argv,opts]=args;
    assert.equal(cmd,'/usr/bin/open');
    assert.deepEqual(argv.slice(0,-1),['-W','-n','-a','/System/Library/CoreServices/Installer.app']);
    assert.equal(opts.shell,undefined);
    assert.deepEqual(Object.keys(opts.env),['PATH']);
    const staged=argv.at(-1);
    assert(!staged.startsWith(base));
    const name=calls.length===1?'Enable.pkg':'Remove.pkg';
    assert.equal(path.basename(staged),name);
    if (process.platform!=='win32') {
      assert.equal(fs.statSync(path.dirname(staged)).mode&0o777,0o700);
      assert.equal(fs.statSync(staged).mode&0o777,0o400);
    }
    // Replacing the original after verification must not change Installer's input.
    if (calls.length===1) {
      fs.chmodSync(source,0o644);
      fs.writeFileSync(source,'changed');
    }
    assert.equal(fs.readFileSync(staged,'utf8'),'fixture '+name);
  }});
  assert.equal(f.present(),false);
  assert.equal(f.problem(),'');
  for(const arg of [true,1,null,'install','../Enable.pkg','/tmp/test.pkg','toString','__proto__','remove;','enable\n']) {
    assert.equal(await f.open(arg,()=>true),false);
  }
  assert.deepEqual(calls,[]);
  assert.deepEqual(checked,[]);
  for(const action of ['enable','remove']) {
    assert(await f.open(action,()=>true));
    assert(!fs.existsSync(path.dirname(calls.at(-1)[1].at(-1))));
  }
  assert.deepEqual(checked,[['enable','fixture Enable.pkg'],['remove','fixture Remove.pkg']]);
  assert.equal(calls.length,2);
});

test('the private package stays available throughout an interactive Installer session',async t=>{
  const {create}=fixture(t);
  for (const action of ['enable','remove']) {
    let file;
    const f=create({run:async(cmd,args,opts)=>{
      file=args.at(-1);
      assert.equal(opts.timeout??0,0,'timing out open -W would leave Installer running');
      await new Promise(resolve=>setImmediate(resolve));
      assert.equal(fs.readFileSync(file,'utf8'),'fixture '+path.basename(file));
    }});
    assert(await f.open(action,()=>true));
    assert(!fs.existsSync(path.dirname(file)));
  }
});

test('a changed package, owner, group or nanosecond timestamp cannot survive verification',async t=>{
  const {create,stat,calls}=fixture(t);
  const original=stat(base+'Enable.pkg');
  for(const field of ['dev','ino','uid','gid','mode','nlink','size','ctimeNs','mtimeNs']) {
    let verified=false;
    const f=create({stat:file=>verified?{...original,isFile:()=>true,[field]:original[field]+1n}:stat(file),
      machine:{...machine,verifyLoginInstaller:async()=>{verified=true;return true;}}});
    assert.equal(await f.open('enable',()=>true),false,field);
    assert(verified);
  }
  assert.equal(calls.length,0);
});

test('stale copies, incomplete native interfaces and changed eligibility cannot request approval',async t=>{
  const {create,calls}=fixture(t);
  for(const opts of [{executable:'/Users/foo/Applications/Uni Remote.app/Contents/MacOS/Uni Remote'},
      {executable:'/Applications/Other.app/Contents/MacOS/Uni Remote'},{system:'23.3.0'},{system:'older'},
      {machine:null},{stat:()=>undefined},{stat:()=>({isFile:()=>false})},{stat(){throw Error('untrusted data');}},
      {machine:{...machine,firstLoginInstallationAsync:undefined}},
      {machine:{...machine,verifyLoginInstaller:async()=>false}}]) {
    const f=create(opts);
    assert.equal(await f.open('enable',()=>true),false);
    assert.doesNotMatch(f.problem(),/untrusted data/);
  }
  let n=0;
  assert.equal(await create().open('enable',()=>++n===1),false);
  assert.equal(calls.length,0);
});

test('a read-only fixed launchctl probe distinguishes a leftover job from absence and errors',async t=>{
  const {create}=fixture(t);
  const label='system/local.uniremote.firstlogin.broker';
  const fields=label+' = {\n\tpath = /Library/LaunchDaemons/local.uniremote.firstlogin.broker.plist\n'+
    '\tprogram = /Library/PrivilegedHelperTools/local.uniremote.firstlogin/UniLoginBroker\n'+
    '\tusername = '+os.userInfo().username+'\n}\n';
  for(const [result,expected] of [[fields,true],[fields.replace('username = ','username = other-'),null],
      [fields.replace('/Library/','/tmp/'),null],[fields.replace('UniLoginBroker','Other'),null],
      [113,false],[1,null],['ETIMEDOUT',null]]) {
    const calls=[];
    const f=create({run:async(cmd,args,opts)=>{
      calls.push([cmd,args,opts.timeout]);
      if (result===fields || String(result).includes('\n')) return {stdout:result};
      throw Object.assign(Error('probe failed'),{code:result});
    }});
    assert.equal(await f.loaded(),expected);
    assert.deepEqual(calls,[['/bin/launchctl',['print',label],2000]]);
  }
});

test('only single-link packages owned by root or the current user are eligible',async t=>{
  const {create,stat,calls}=fixture(t);
  const original=stat(base+'Enable.pkg');
  const fstat=fs.fstatSync;
  let metadata;
  const observed=s=>({...s,isFile:()=>true,...metadata});
  t.mock.method(fs,'fstatSync',(fd,options)=>observed(fstat(fd,options)));
  let checks=0;
  const f=create({stat:file=>observed(stat(file)),machine:{...machine,verifyLoginInstaller:async()=>{checks++;return true;}}});
  for (const bad of [{uid:original.uid+1n},{size:0n},{size:8388609n},{nlink:2n},
                     {mode:0o100666n},{mode:0o104644n},{mode:0o102644n}]) {
    metadata=bad;
    assert.equal(await f.open('enable',()=>true),false);
  }
  assert.equal(checks,0);
  for (const good of [{uid:0n,mode:0o100644n},{uid:original.uid,mode:0o100664n}]) {
    metadata=good;
    assert(await f.open('enable',()=>true));
    const staged=calls.at(-1)[1].at(-1);
    assert(!staged.startsWith(base) && !fs.existsSync(path.dirname(staged)));
  }
  assert.equal(checks,2);
});

test('snapshot reads tolerate short reads but reject EOF and descriptor changes',async t=>{
  const {create,calls}=fixture(t);
  const read=fs.readSync,fstat=fs.fstatSync;
  let truncate=false;
  t.mock.method(fs,'readSync',(fd,buffer,offset,length,position)=>
    truncate && offset ? 0 : read(fd,buffer,offset,Math.min(2,length),position));
  const f=create({machine:{...machine,verifyLoginInstaller:async(action,bytes)=>bytes.toString()==='fixture Enable.pkg'}});
  assert(await f.open('enable',()=>true));
  truncate=true;
  assert.equal(await f.open('enable',()=>true),false);
  truncate=false;
  let observed=0;
  t.mock.method(fs,'fstatSync',(fd,options)=>{
    const s=fstat(fd,options);
    return ++observed===2 ? {...s,isFile:()=>true,ctimeNs:s.ctimeNs+1n} : s;
  });
  assert.equal(await f.open('enable',()=>true),false);
  assert.equal(calls.length,1);
});

test('a partial snapshot write or failed launch cleans up without masking the original error',async t=>{
  const {create,calls}=fixture(t);
  const write=fs.writeFileSync;
  let staged;
  const partial=t.mock.method(fs,'writeFileSync',(file,data,options)=>{
    staged=file;
    write(file,data.subarray(0,1),options);
    throw Error('ENOSPC');
  });
  await assert.rejects(create().open('enable',()=>true),/ENOSPC/);
  assert(staged && !fs.existsSync(path.dirname(staged)));
  assert.equal(calls.length,0);
  partial.mock.restore();
  const failed=create({run:async(cmd,args)=>{staged=args.at(-1);throw Error('launch failed');}});
  await assert.rejects(failed.open('remove',()=>true),/launch failed/);
  assert.equal(path.basename(staged),'Remove.pkg');
  assert(!fs.existsSync(path.dirname(staged)));
});
