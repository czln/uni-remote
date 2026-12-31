'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {createEnrollment}=require('../src/main/login-enrollment.cjs');

const owner='a'.repeat(64), peer='b'.repeat(64), other='c'.repeat(64);
const entry=id=>({id,platform:'darwin',name:'模拟设备'});
const installation='0123456789abcdef0123456789abcdef';
const standard='{"enabled":true}',off='{"enabled":false}';
const sharing=JSON.stringify({enabled:true,firstLoginSetup:installation});
const armed=JSON.stringify({enabled:true,firstLogin:installation});
const record=JSON.stringify({version:1,owner,peer});
const local=(process.platform==='win32' || process.getuid?.()===0) ? test.skip : test;
function setup(t) {
  const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'uni-enrollment-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const dir=path.join(root,'app');
  fs.mkdirSync(dir,{mode:0o700});
  const pref=path.join(dir,'sharing.json');
  fs.writeFileSync(pref,sharing,{mode:0o600,flag:'wx'});
  const opts={dir,pairing:{id:owner,trusted:()=>[entry(peer),entry(other)]},eligible:()=>true};
  return {opts,root,dir,pref,state:()=>fs.readFileSync(pref,'utf8'),file:path.join(dir,'first-login.json'),create:overrides=>createEnrollment({...opts,...overrides})};
}

local('enrollment is opt-in, private and idempotent for each controller',t=>{
  const f=setup(t), grant=f.create();
  assert.equal(grant.read(),null);
  assert.equal(grant.mode(),installation);
  assert.equal(grant.disable(),true);
  assert.equal(f.state(),standard);
  assert.equal(grant.disable(),false);
  assert.throws(()=>grant.enable(peer));
  grant.activate(installation);
  assert.deepEqual(fs.readdirSync(f.dir),['sharing.json']);
  const initial=fs.lstatSync(f.pref).ino;
  assert.equal(grant.enable(peer),peer);
  const gated=fs.lstatSync(f.pref);
  assert.notEqual(gated.ino,initial);
  assert.equal(gated.mode&0o7777,0o600);
  assert.equal(f.state(),armed);
  const st=fs.lstatSync(f.file);
  assert.equal(st.mode&0o7777,0o600);
  assert.equal(st.nlink,1);
  assert.equal(fs.readFileSync(f.file,'utf8'),record);
  assert.equal(f.create().read(),peer);
  assert.equal(grant.enable(peer),peer);
  assert.equal(fs.lstatSync(f.file).ino,st.ino);
  assert.equal(fs.lstatSync(f.pref).ino,gated.ino);
  assert.equal(f.create().enable(other),other);
  assert.deepEqual(f.create().readAll(),[peer,other]);
  assert.equal(grant.disable(other),true);
  assert.deepEqual(grant.readAll(),[peer]);
  assert.equal(fs.readFileSync(f.file,'utf8'),record);
  assert.equal(grant.disable(),true);
  assert.equal(f.state(),standard);
  assert.equal(grant.read(),null);
  grant.activate(installation);
  assert.equal(grant.enable(other),other);
  assert.equal(grant.read(),other);
});

local('enable requires affirmative eligibility and one exact controller pin',t=>{
  const f=setup(t);
  for (const eligible of [()=>false,()=>1,()=>Promise.resolve(true),undefined,()=>{throw Error('private');}])
    assert.throws(()=>f.create({eligible}).enable(peer),/无法启用/);
  for (const value of [undefined,null,owner,'',peer.toUpperCase(),peer+'\n',new String(peer),'0'.repeat(64)])
    assert.throws(()=>f.create().enable(value),/无法启用/);
  for (const trusted of [null,()=>[],()=>[entry(peer),entry(peer)],()=>[{...entry(peer),platform:'unsupported'}],
      ()=>[entry(other)],()=>[entry(peer),{...entry(peer),platform:'win32'}]])
    assert.throws(()=>f.create({pairing:{id:owner,trusted}}).enable(peer),/无法启用/);
  assert.throws(()=>f.create({pairing:{id:owner.toUpperCase(),trusted:f.opts.pairing.trusted}}).enable(peer));
  assert.deepEqual(fs.readdirSync(f.dir),['sharing.json']);
});

local('Mac and Windows opt-ins are platform-bound and individually revocable',t=>{
  const f=setup(t);
  const pins=[entry(peer),{...entry(other),platform:'win32'}];
  const grant=f.create({pairing:{id:owner,trusted:()=>pins}});
  grant.enable(peer);
  assert.throws(()=>grant.enable(other,'darwin'));
  assert.deepEqual(grant.readAll(),[peer]);
  grant.enable(other,'win32');
  assert.deepEqual(grant.readAll(),[peer,other]);
  assert.deepEqual(f.create().readAll(),[]);
  grant.disable(peer);
  assert.equal(grant.read(),other);
  assert.equal(grant.disable(other),true);
  assert.equal(f.state(),sharing);
});

local('revocation still works after losing eligibility, trust or the previous owner identity',t=>{
  const f=setup(t);
  for (const pairing of [{id:owner,trusted:()=>[]},{...f.opts.pairing,id:other}]) {
    if (!f.create().mode()) f.create().activate(installation);
    f.create().enable(peer);
    const stale=f.create({pairing,eligible:()=>false});
    assert.equal(stale.read(),null);
    assert.equal(stale.disable(),true);
    assert.deepEqual(fs.readdirSync(f.dir),['sharing.json']);
  }
});

local('eligibility changes and a concurrent writer never overwrite a new decision',t=>{
  const f=setup(t);
  let i=0;
  assert.throws(()=>f.create({eligible:()=>++i===1}).enable(peer));
  assert.deepEqual(fs.readdirSync(f.dir),['sharing.json']);
  const second=f.create();
  const first=f.create({eligible:()=>{
    if (fs.readdirSync(f.dir).length>1) second.enable(other);
    return true;
  }});
  assert.throws(()=>first.enable(peer));
  assert.equal(second.read(),other);
  assert.deepEqual(fs.readdirSync(f.dir).sort(),['first-login.json','sharing.json']);
});

local('only full revocation can remove malformed private records and allow a clean reinstall',t=>{
  const f=setup(t),grant=f.create();
  for (const data of ['',record+'\n','{',record.replace('1','true'),record.replace(peer,owner),
        record.replace('"version":1','"version":1,"version":1'),record.replace('}',',"x":1}'),'x'.repeat(1048577)]) {
    fs.writeFileSync(f.file,data,{mode:0o600});
    assert.equal(grant.read(),null);
    assert.throws(()=>grant.enable(peer));
    assert.throws(()=>grant.disable(peer),/记录不可用/);
    assert.equal(fs.readFileSync(f.file,'utf8'),data);
    assert.equal(grant.disable(),true);
    assert.equal(fs.existsSync(f.file),false);
    grant.activate(installation);
    assert.equal(grant.enable(peer),peer);
  }
});

local('full and targeted revocation leave a racing replacement untouched',t=>{
  for (const target of [undefined,peer]) {
    const f=setup(t),grant=f.create();
    grant.enable(peer);
    const newer=record.replace(peer,other);
    const rename=fs.renameSync;
    const hook=t.mock.method(fs,'renameSync',(source,dest)=>{
      rename(source,dest);
      if (dest===f.pref) {
        fs.writeFileSync(f.file+'.new',newer,{mode:0o600});
        rename(f.file+'.new',f.file);
      }
    });
    assert.throws(()=>grant.disable(target),/记录不可用/);
    hook.mock.restore();
    assert.equal(fs.readFileSync(f.file,'utf8'),newer);
    assert.equal(grant.read(),null);
  }
});

local('links and insecure modes are never followed or overwritten',t=>{
  const f=setup(t);
  const sibling=path.join(f.root,'original');
  fs.writeFileSync(sibling,record,{mode:0o600});
  function denied(view) {
    assert.equal(view.read(),null);
    assert.throws(()=>view.disable(),/记录不可用/);
    assert.throws(()=>view.enable(peer),/记录不可用/);
  }
  fs.symlinkSync(sibling,f.file);
  denied(f.create());
  fs.unlinkSync(f.file);
  fs.linkSync(sibling,f.file);
  denied(f.create());
  fs.unlinkSync(f.file);
  fs.writeFileSync(f.file,record,{mode:0o600});
  fs.chmodSync(f.file,0o644);
  denied(f.create());
  fs.chmodSync(f.file,0o600);
  fs.chmodSync(f.dir,0o777);
  denied(f.create());
  fs.chmodSync(f.dir,0o700);
  const alias=path.join(f.root,'alias');
  fs.symlinkSync(f.dir,alias);
  denied(f.create({dir:alias}));
  assert.equal(fs.readFileSync(sibling,'utf8'),record);
  assert.equal(fs.readFileSync(f.file,'utf8'),record);
});


local('an old opt-in stays inactive on ordinary restart or re-pair until explicit consent',t=>{
  const f=setup(t), grant=f.create();
  grant.enable(peer);
  for (const data of [off,sharing]) {
    fs.writeFileSync(f.pref,data);
    const stamp=fs.statSync(f.file,{bigint:true}).ctimeNs;
    assert.equal(grant.recordedPeer(),peer);
    assert.equal(grant.read(),null);
    assert.equal(f.create().read(),null);
    assert.equal(fs.statSync(f.file,{bigint:true}).ctimeNs,stamp);
    assert.equal(f.state(),data);
  }
  assert.equal(grant.enable(peer),peer);
  assert.equal(f.state(),armed);
  assert.equal(grant.read(),peer);
  fs.writeFileSync(f.pref,off);
  assert.throws(()=>grant.enable(peer));
  assert.equal(grant.disable(),true);
  assert.equal(f.state(),off);
  assert.equal(grant.disable(),false);
  fs.writeFileSync(f.pref,sharing);
  assert.equal(grant.read(),null);
});

local('revocation disarms sharing even if unlink fails, so re-trusting the same Mac cannot rearm it',t=>{
  const f=setup(t), grant=f.create();
  grant.enable(peer);
  const unlink=fs.unlinkSync;
  const mock=t.mock.method(fs,'unlinkSync',target=>{
    if (target===f.file) throw Error('simulated failure');
    return unlink(target);
  });
  assert.throws(()=>grant.disable(),/记录不可用/);
  mock.mock.restore();
  assert.equal(f.state(),standard);
  assert.equal(grant.recordedPeer(),peer);
  assert.equal(grant.read(),null);
  const saved=f.opts.pairing.trusted;
  f.opts.pairing.trusted=()=>[];
  assert.equal(grant.read(),null);
  f.opts.pairing.trusted=saved;
  assert.equal(f.create().read(),null);
  assert.equal(grant.disable(),true);
  assert.equal(grant.recordedPeer(),null);
  grant.activate(installation);
  assert.equal(grant.enable(peer),peer);
});

local('a failed marker update cannot prevent deleting the grant or leave a new grant behind',t=>{
  const f=setup(t), grant=f.create();
  function failReplacement() {
    return t.mock.method(fs,'renameSync',()=>{throw Error('simulated failure');});
  }
  const failedEnable=failReplacement();
  assert.throws(()=>grant.enable(peer),/记录不可用/);
  failedEnable.mock.restore();
  assert.equal(grant.read(),null);
  assert.equal(grant.recordedPeer(),null);
  assert.equal(f.state(),sharing);
  assert.deepEqual(fs.readdirSync(f.dir),['sharing.json']);
  grant.enable(peer);
  const failedDisable=failReplacement();
  assert.throws(()=>grant.disable(),/记录不可用/);
  failedDisable.mock.restore();
  assert.equal(grant.read(),null);
  assert.equal(grant.recordedPeer(),null);
  assert.equal(f.state(),armed);
  assert.equal(grant.disable(),true);
  assert.equal(f.state(),standard);
  fs.writeFileSync(f.pref,armed);
  assert.equal(grant.enable(other),other);
  assert.equal(grant.read(),other);
});

local('only an existing, private, regular, affirmative sharing record can be armed',t=>{
  const f=setup(t), grant=f.create();
  for (const data of [off,'{"enabled":1}','{"firstLogin":true,"enabled":true}',
      '{"enabled":true,"firstLogin":1}','{"enabled":false,"firstLogin":true}','{}','']) {
    fs.writeFileSync(f.pref,data);
    assert.throws(()=>grant.enable(peer));
    assert.equal(f.state(),data);
    assert.equal(grant.recordedPeer(),null);
  }
  fs.unlinkSync(f.pref);
  assert.throws(()=>grant.enable(peer));
  assert.equal(grant.disable(),false);
  assert(!fs.existsSync(f.pref));
  const sibling=path.join(f.root,'untouched');
  fs.writeFileSync(sibling,sharing,{mode:0o600});
  for (const create of [fs.symlinkSync,fs.linkSync]) {
    create(sibling,f.pref);
    assert.throws(()=>grant.enable(peer));
    assert.throws(()=>grant.disable());
    fs.unlinkSync(f.pref);
    assert.equal(fs.readFileSync(sibling,'utf8'),sharing);
  }
  fs.writeFileSync(f.pref,sharing,{mode:0o600});
  grant.enable(peer);
  fs.chmodSync(f.pref,0o644);
  assert.equal(grant.read(),null);
  assert.throws(()=>grant.disable());
  assert.equal(grant.recordedPeer(),null);
});

local('a concurrent shutdown wins even if trust and UI eligibility remain true',t=>{
  const f=setup(t);
  const grant=f.create({eligible:()=>{
    if (fs.existsSync(f.file)) fs.writeFileSync(f.pref,off);
    return true;
  }});
  assert.throws(()=>grant.enable(peer));
  assert.equal(f.state(),off);
  assert.equal(grant.read(),null);
  assert.equal(grant.recordedPeer(),null);
});

local('final revalidation rolls back a fresh marker when pre-existing consent loses its peer',t=>{
  const f=setup(t);
  fs.writeFileSync(f.file,record,{mode:0o600});
  const grant=f.create({pairing:{id:owner,trusted:()=>f.state()===armed?[]:[entry(peer)]}});
  assert.throws(()=>grant.enable(peer));
  assert.equal(f.state(),sharing);
  assert.equal(grant.recordedPeer(),peer);
  assert.equal(f.create().read(),null);
});
local('unreadable grants do not prevent independently revoking a previously enabled marker',t=>{
  const f=setup(t), grant=f.create();
  grant.enable(peer);
  fs.chmodSync(f.file,0o644);
  assert.equal(grant.recordedPeer(),null);
  assert.throws(()=>grant.disable(),/记录不可用/);
  assert.equal(f.state(),standard);
  fs.chmodSync(f.file,0o600);
  assert.equal(grant.read(),null);
  assert.equal(grant.recordedPeer(),peer);
});
