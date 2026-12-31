'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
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

test('Installer completion leaves job verification to the settings generation check and rejects a swapped package',async()=>{
  const file={isFile:()=>true,nlink:1,mode:0o644,uid:0,gid:0,ino:5,dev:1,ctimeMs:12,size:1200};
  const unchanged=fixture({stat:path=>{assert(path.startsWith('/Applications/'));return file;}});
  assert.equal(await unchanged.open('enable',()=>true),true);
  assert.equal(unchanged.calls.length,1);
  let swapped=false;
  const tampered=fixture({stat:()=>swapped?{...file,ino:6}:file,machine:{
    verifyLoginInstaller:async()=>{swapped=true;return true;},firstLoginInstallation(){}}});
  assert.equal(await tampered.open('enable',()=>true),false);
  assert.equal(tampered.calls.length,0);
});

test('stale copies, unsigned or incomplete installs and changed eligibility cannot request approval',async()=>{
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

test('only a private immutable copy of a group-writable owner package reaches Installer', {
  skip:process.platform==='win32'||process.getuid?.()===0
},async t=>{
  const dir=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'uni-installer-test-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const fixtureFile=path.join(dir,'source.pkg');
  fs.writeFileSync(fixtureFile,'fixture');
  fs.chmodSync(fixtureFile,0o664);
  const open=fs.openSync;
  t.mock.method(fs,'openSync',(file,...args)=>open(
    file==='/Applications/Uni Remote.app/Contents/Resources/FirstLogin/Enable.pkg'?fixtureFile:file,...args));
  let staged;
  const f=fixture({stat:()=>fs.lstatSync(fixtureFile),run:async(cmd,args)=>{
    staged=args.at(-1);
    assert.equal(path.basename(staged),'Enable.pkg');
    assert.equal(fs.statSync(path.dirname(staged)).mode&0o777,0o700);
    assert.equal(fs.statSync(staged).mode&0o777,0o400);
    assert.equal(fs.readFileSync(staged,'utf8'),'fixture');
  }});
  assert(await f.open('enable',()=>true));
  assert(staged && !fs.existsSync(path.dirname(staged)));
  assert.equal(fs.statSync(fixtureFile).mode&0o777,0o664);
  fs.chmodSync(fixtureFile,0o666);
  assert.equal(await f.open('enable',()=>true),false);
});
