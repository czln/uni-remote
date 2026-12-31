'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {buildIdentity}=require('../scripts/build-identity.cjs');

function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'uni-build-id-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const write=(filename,contents)=>{
    const file=path.join(dir,filename);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,contents);
  };
  const sources=['package.json','package-lock.json','scripts/build-identity.cjs','scripts/pack-mac.cjs',
    'scripts/package.cjs','scripts/mac-first-login/build.sh','src/main/app.cjs','src/renderer/index.html',
    'native/mac/Host.mm','native/mac/launcher/Main.cc','native/mac/first-login/embed.sh'];
  for(const item of sources) write(item,'initial');
  return {dir,write,sources};
}
test('build input identity includes production code, manifests and packaging, independent of path',t=>{
  const a=fixture(t),b=fixture(t);
  const stamp=buildIdentity(a.dir);
  assert.match(stamp,/^[a-f0-9]{64}$/);
  assert.equal(buildIdentity(b.dir),stamp);
  for (const f of a.sources) {
    a.write(f,'edited');
    assert.notEqual(buildIdentity(a.dir),stamp,f);
    a.write(f,'initial');
  }
  a.write('docs/manual.md','unrelated');
  a.write('src/.DS_Store','metadata');
  a.write('work/trace.txt','not a build input');
  assert.equal(buildIdentity(a.dir),stamp);
  a.write('src/new.cjs','new');
  assert.notEqual(buildIdentity(a.dir),stamp);
});

test('refuse missing or linked production inputs rather than identifying a partial source tree',
  {skip:process.platform==='win32'},t=>{
    const f=fixture(t);
    const target=path.join(f.dir,'package.json');
    fs.unlinkSync(target);
    assert.throws(()=>buildIdentity(f.dir));
    fs.symlinkSync('package-lock.json',target);
    assert.throws(()=>buildIdentity(f.dir),/普通文件/);
  });
