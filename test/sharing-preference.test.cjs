'use strict';
const test=require('node:test');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const assert=require('node:assert/strict');
const {sharingPreference}=require('../src/main/sharing-preference.cjs');

function sample(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ur-sharing-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'sharing.json');
  const pref=sharingPreference(dir);
  return {dir,file,pref};
}
test('an ordinary sharing toggle never re-enables an older first login grant',t=>{
  const {dir,file,pref}=sample(t);
  assert.equal(pref.read(),false);
  fs.writeFileSync(file,'{"enabled":true,"firstLogin":true}',{mode:0o600});
  assert(pref.read());
  for (const name of ['firstLoginSetup','firstLogin']) {
    fs.writeFileSync(file,JSON.stringify({enabled:true,[name]:'b'.repeat(32)}));
    assert(pref.read());
    fs.writeFileSync(file,JSON.stringify({enabled:true,[name]:'b'.repeat(31)}));
    assert(!pref.read());
  }
  pref.save(false);
  assert(!pref.read());
  pref.save(true);
  assert(pref.read());
  assert.equal(fs.readFileSync(file,'utf8'),'{"enabled":true}');
  if (process.platform!=='win32') assert.equal(fs.statSync(file).mode&0o777,0o600);
  assert.deepEqual(fs.readdirSync(dir),['sharing.json']);
  for(const invalid of ['true',1,null,{}]) assert.throws(()=>pref.save(invalid));
});
test('bad, ambiguous or too large settings always leave the listener off',t=>{
  const {file,pref}=sample(t);
  for (const raw of ['{}','null','{"enabled":false,"enabled":true}','{"enabled":true,"flag":0}',
      '{"enabled":1}','{"enabled":"true"}','{"enabled":true,"firstLogin":false}',' '.repeat(4096)]) {
    fs.writeFileSync(file,raw,{mode:0o600});
    assert(!pref.read());
  }
  if (process.platform!=='win32') {
    pref.save(true);
    fs.chmodSync(file,0o644);
    assert(!pref.read());
  }
});
test('saving does not write through an existing link or leave partial files',{skip:process.platform==='win32'},t=>{
  for (const link of [fs.symlinkSync,fs.linkSync]) {
    const {dir,file,pref}=sample(t);
    const other=path.join(dir,'other');
    fs.writeFileSync(other,'{"enabled":true}',{mode:0o600});
    link(other,file);
    assert(!pref.read());
    pref.save(false);
    assert(!pref.read());
    assert.equal(fs.readFileSync(other,'utf8'),'{"enabled":true}');
    assert(fs.lstatSync(file).isFile());
    assert.deepEqual(fs.readdirSync(dir).sort(),['other','sharing.json']);
  }
});
test('a failed atomic publication does not preserve the temporary file',t=>{
  const {dir,file,pref}=sample(t);
  fs.mkdirSync(file);
  assert.throws(()=>pref.save(true));
  assert.deepEqual(fs.readdirSync(dir),['sharing.json']);
  assert(!pref.read());
});
