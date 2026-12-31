'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {macLoginInstaller}=require('../src/main/mac-login-installer.cjs');

function fixture(options={}) {
  const calls=[];
  const file={isFile:()=>true,nlink:1,mode:0o644,uid:0,gid:0,ino:5,dev:1,ctimeMs:12,size:1200};
  const f=macLoginInstaller({
    executable:'/Applications/Uni Remote.app/Contents/MacOS/Uni Remote',system:'23.4.0',
    stat:path=>path.startsWith('/Applications/') || (calls.length && path.includes('LaunchDaemons')) ? file : undefined,
    machine:{verifyLoginInstaller:async()=>true,firstLoginInstallation:()=>null},
    run:async (...args)=>{calls.push(args);},...options
  });
  return {...f,calls};
}

test('only fixed signed settings actions can open the system Installer',async()=>{
  const f=fixture();
  assert.equal(f.present(),false);
  assert.equal(f.problem(),'');
  assert.deepEqual(f.calls,[]);
  for(const arg of [true,1,null,'install','../Enable.pkg','/tmp/test.pkg','toString','__proto__','remove;','enable\n']) {
    assert.equal(await f.open(arg,()=>true),false);
  }
  assert.equal(f.calls.length,0);
  for(const action of ['enable','remove']) {
    assert(await f.open(action,()=>true));
    const [path,args,opts]=f.calls.at(-1);
    assert.equal(path,'/usr/bin/open');
    assert.deepEqual(args,['-W','-n','-a','/System/Library/CoreServices/Installer.app',
      '/Applications/Uni Remote.app/Contents/Resources/FirstLogin/'+(action==='enable'?'Enable':'Remove')+'.pkg']);
    assert.equal(opts.shell,undefined);
    assert.deepEqual(Object.keys(opts.env),['PATH']);
  }
});

test('a canceled or unchanged job and a replaced installer resource cannot report success',async()=>{
  const file={isFile:()=>true,nlink:1,mode:0o644,uid:0,gid:0,ino:5,dev:1,ctimeMs:12,size:1200};
  const unchanged=fixture({stat:()=>file});
  assert.equal(await unchanged.open('enable',()=>true),false);
  assert.equal(unchanged.calls.length,1);
  let swapped=false;
  const tampered=fixture({stat:()=>swapped?{...file,ino:6}:file,machine:{
    verifyLoginInstaller:async()=>{swapped=true;return true;},firstLoginInstallation(){}}});
  assert.equal(await tampered.open('enable',()=>true),false);
  assert.equal(tampered.calls.length,0);
});

test('stale copies, unsigned or incomplete installs and a lost focus check cannot request approval',async()=>{
  for(const opts of [{executable:'/Users/foo/Applications/Uni Remote.app/Contents/MacOS/Uni Remote'},
      {executable:'/Applications/Other.app/Contents/MacOS/Uni Remote'},{system:'23.3.0'},{system:'older'},
      {machine:null},{stat:()=>undefined},{stat:()=>({isFile:()=>false})},{stat(){throw Error('untrusted data');}},
      {machine:{verifyLoginInstaller:async()=>false,firstLoginInstallation(){}}}]) {
    const f=fixture(opts);
    assert.equal(await f.open('enable',()=>true),false);
    assert.equal(f.calls.length,0);
    assert.doesNotMatch(f.problem(),/untrusted data/);
  }
  const f=fixture();
  let n=0;
  assert.equal(await f.open('enable',()=>++n===1),false);
  assert.equal(f.calls.length,0);
});
