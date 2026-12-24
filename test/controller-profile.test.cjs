'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {createControllerProfile}=require('../src/main/controller-profile.cjs');

const local=process.platform==='win32' || process.getuid?.()===0 ? test.skip : test;
const id='a'.repeat(64),other='b'.repeat(64);
const credentials={key:'mock-only',cert:'mock-cert'}, saved={owner:id,peers:[{id:other,name:'模拟设备'}]};
const write=(target,data)=>fs.writeFileSync(target,data,{flag:'wx',mode:0o600});
function setup(t) {
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'ur-profile-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const home=path.join(root,'home'),defaultDir=path.join(home,'Library','Application Support','Uni Remote');
  const dir=path.join(home,'项目','主控 Mac · 联调');
  const identity=path.join(dir,'identity.json'),trust=path.join(dir,'trusted.json');
  const locator=path.join(defaultDir,'controller-profile.json');
  fs.mkdirSync(defaultDir,{recursive:true,mode:0o700});
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  write(identity,JSON.stringify(credentials));
  write(trust,JSON.stringify(saved));
  const profile=createControllerProfile({home,defaultDir});
  return {root,home,defaultDir,dir,locator,identity,trust,profile};
}
function denied(fn) {
  assert.throws(fn,error=>error.message==='无法安全使用主控资料，请检查资料位置、文件及访问权限。');
}

local('selection reads a single snapshot, never redirects userData or copies profile data',t=>{
  const {profile,dir,defaultDir,home,identity,trust,locator}=setup(t);
  const before=[identity,trust].map(file=>fs.lstatSync(file,{bigint:true}).ctimeNs);
  assert.equal(profile.read(),null);
  assert.equal(profile.clear(),false);
  const selection=profile.inspect(dir);
  assert.deepEqual(selection.credentials,credentials);
  assert.deepEqual(selection.saved,saved);
  assert.equal(selection.dir,dir);
  assert(selection.valid());
  assert.deepEqual(fs.readdirSync(defaultDir),[]);
  assert.deepEqual(profile.set(dir,id),{dir,id});
  const stat=fs.lstatSync(locator);
  assert.equal(stat.mode&0o7777,0o600);
  assert.equal(stat.nlink,1);
  assert.equal(fs.readFileSync(locator,'utf8'),JSON.stringify({dir,id}));
  assert.deepEqual(fs.readdirSync(defaultDir),['controller-profile.json']);
  assert.deepEqual(createControllerProfile({home,defaultDir}).read(),{dir,id});
  profile.set(dir,id);
  assert.notEqual(fs.lstatSync(locator).ino,stat.ino);
  assert.equal(profile.clear(),true);
  assert.equal(profile.read(),null);
  assert.deepEqual([identity,trust].map(file=>fs.lstatSync(file,{bigint:true}).ctimeNs),before);
  assert.deepEqual(fs.readdirSync(dir).sort(),['identity.json','trusted.json']);
});

local('only canonical paths under home and a fixed application directory are accepted',t=>{
  const {root,home,dir,defaultDir,profile}=setup(t);
  const alias=path.join(home,'shortcut');
  fs.symlinkSync(path.dirname(dir),alias);
  for (const input of [dir+'/',dir+'/../'+path.basename(dir),dir+'\n',dir+'\u202E',dir+'\0',home,
    path.join(alias,path.basename(dir)),defaultDir,path.dirname(defaultDir),path.join(defaultDir,'cache'),
    path.join(root,'home_other'),null,1,{},new String(dir),'.','relative/path']) {
    denied(()=>profile.inspect(input));
    denied(()=>profile.set(input,id));
  }
  for (const wrong of [dir,defaultDir+'/',defaultDir+'/../Uni Remote',path.join(home,'Uni Remote'),undefined])
    denied(()=>createControllerProfile({home,defaultDir:wrong}));
  for (const value of [undefined,null,1,'',id+'\n',id.toUpperCase(),'x'.repeat(64),new String(id)])
    denied(()=>profile.set(dir,value));
  assert.deepEqual(fs.readdirSync(defaultDir),[]);
});

local('missing default directory is never created and aliased parents never receive a locator',t=>{
  const {defaultDir,profile,dir}=setup(t);
  const moved=defaultDir+'-moved';
  fs.renameSync(defaultDir,moved);
  const reject=()=>{
    denied(()=>profile.read());
    denied(()=>profile.set(dir,id));
    denied(()=>profile.clear());
  };
  reject();
  assert(!fs.existsSync(defaultDir));
  fs.symlinkSync(moved,defaultDir);
  reject();
  assert.deepEqual(fs.readdirSync(moved),[]);
  fs.unlinkSync(defaultDir);
  fs.renameSync(moved,defaultDir);
  for (const folder of [defaultDir,path.dirname(defaultDir)]) {
    fs.chmodSync(folder,0o720);
    reject();
    fs.chmodSync(folder,0o700);
  }
});

local('locator startup and clearing do not touch selected files, even if they are missing',t=>{
  const {dir,profile}=setup(t);
  profile.set(dir,id);
  fs.renameSync(dir,dir+'-offline');
  assert.deepEqual(profile.read(),{dir,id});
  denied(()=>profile.inspect(dir));
  assert(profile.clear());
  assert(!fs.existsSync(dir));
});

local('inspect refuses broken or ambiguous JSON without leaking parser fragments or filenames',t=>{
  const {dir,profile,identity,trust}=setup(t);
  for (const file of [identity,trust]) {
    const saved=fs.readFileSync(file);
    for (const raw of ['', '{broken private fragment', 'null', 'true', '[]', '"string"', '{}\n',
      '{"v":"private","v":"hidden"}','{"v":"\\u0041"}',Buffer.from([123,34,120,34,58,34,255,34,125]),
      Buffer.concat([Buffer.from([239,187,191]),saved]),Buffer.alloc((file===identity?65536:1048576)+1,65)]) {
      fs.writeFileSync(file,raw);
      denied(()=>profile.inspect(dir));
    }
    fs.writeFileSync(file,saved);
  }
});

local('snapshot rejects symlinks, aliases, hardlinks, directories and permissive modes',t=>{
  const {home,profile,dir,identity,trust}=setup(t);
  for (const file of [identity,trust]) {
    const sibling=path.join(home,'sibling');
    const before=fs.readFileSync(file);
    const reject=()=>{
      denied(()=>profile.inspect(dir));
      denied(()=>profile.set(dir,id));
    };
    fs.renameSync(file,sibling);
    reject();
    fs.symlinkSync(sibling,file);
    reject();
    fs.unlinkSync(file);
    fs.linkSync(sibling,file);
    reject();
    fs.unlinkSync(file);
    fs.mkdirSync(file,{mode:0o700});
    reject();
    fs.rmdirSync(file);
    fs.renameSync(sibling,file);
    for (const mode of [0o644,0o400,0o700]) {
      fs.chmodSync(file,mode);
      reject();
    }
    fs.chmodSync(file,0o600);
    assert.deepEqual(fs.readFileSync(file),before);
  }
  for (const folder of [dir,path.dirname(dir),home]) {
    fs.chmodSync(folder,0o722);
    denied(()=>profile.inspect(dir));
    fs.chmodSync(folder,0o700);
  }
});

local('valid checks metadata alone and detects replacements, permission changes and revocation',t=>{
  const {profile,dir,identity,trust}=setup(t);
  const once=profile.inspect(dir);
  const opening=t.mock.method(fs,'openSync',()=>{throw Error('unexpected read');});
  assert.equal(once.valid(),true);
  assert.equal(opening.mock.callCount(),0);
  opening.mock.restore();
  write(path.join(dir,'unrelated'),'cache only');
  assert(once.valid());
  for (const file of [trust,identity]) {
    let before=profile.inspect(dir);
    const data=fs.readFileSync(file);
    write(file+'.replacement',data);
    fs.renameSync(file+'.replacement',file);
    assert.equal(before.valid(),false);
    before=profile.inspect(dir);
    fs.chmodSync(file,0o640);
    assert.equal(before.valid(),false);
    fs.chmodSync(file,0o600);
    before=profile.inspect(dir);
    fs.writeFileSync(file,'{}');
    assert.equal(before.valid(),false);
    fs.writeFileSync(file,data);
    before=profile.inspect(dir);
    fs.linkSync(file,file+'.link');
    assert.equal(before.valid(),false);
    fs.unlinkSync(file+'.link');
  }
  const current=profile.inspect(dir);
  fs.chmodSync(dir,0o720);
  assert.equal(current.valid(),false);
  fs.chmodSync(dir,0o700);
  fs.unlinkSync(trust);
  assert.equal(current.valid(),false);
});

local('a replacement racing open, read or the second file is never accepted',t=>{
  const {profile,dir,identity,trust}=setup(t);
  function replace(file) {
    write(file+'.next',fs.readFileSync(file));
    fs.renameSync(file+'.next',file);
  }
  const open=fs.openSync,read=fs.readSync;
  for (const trigger of [identity,trust]) {
    let done=false;
    const mock=t.mock.method(fs,'openSync',(file,...args)=>{
      if (!done && file===trigger) {
        done=true;
        const target=identity+'.next';
        write(target,JSON.stringify(credentials));
        fs.renameSync(target,identity);
      }
      return open(file,...args);
    });
    denied(()=>profile.inspect(dir));
    mock.mock.restore();
    assert(done);
  }
  let changed=false;
  const mock=t.mock.method(fs,'readSync',(...args)=>{
    const count=read(...args);
    if (!changed) {changed=true; replace(identity);}
    return count;
  });
  denied(()=>profile.inspect(dir));
  mock.mock.restore();
  assert(changed);
});

local('bad locators fail closed and can be removed without parsing target paths',t=>{
  const {profile,dir,home,defaultDir,locator}=setup(t);
  for (const raw of ['','{','[]','{"dir":"test"}',JSON.stringify({id,dir:defaultDir}),JSON.stringify({dir,id,extra:1}),
    JSON.stringify({dir,id:id.toUpperCase()}),JSON.stringify({dir:home+'ish',id}),
    JSON.stringify({dir:dir+'/..',id}),JSON.stringify({dir:dir+'\n',id}),
    '{"id":"x","id":"'+id+'","dir":'+JSON.stringify(dir)+'"}', 'x'.repeat(4097)]) {
    write(locator,raw);
    denied(()=>profile.read());
    denied(()=>profile.set(dir,id));
    assert.equal(fs.readFileSync(locator,'utf8'),raw);
    assert(profile.clear());
  }
});

local('a locator cannot be a link or insecure file, and clearing it will not delete a target',t=>{
  const {profile,dir,home,locator}=setup(t);
  const elsewhere=path.join(home,'other');
  const raw=JSON.stringify({dir,id});
  write(elsewhere,raw);
  const reject=()=>{
    denied(()=>profile.read());
    denied(()=>profile.clear());
    denied(()=>profile.set(dir,id));
  };
  for (const link of [fs.symlinkSync,fs.linkSync]) {
    link(elsewhere,locator);
    reject();
    assert.equal(fs.readFileSync(elsewhere,'utf8'),raw);
    fs.unlinkSync(locator);
  }
  write(locator,raw);
  fs.chmodSync(locator,0o644);
  reject();
});

local('a failed publication cleans its own temporary file, preserving the previous selection',t=>{
  const {profile,dir,defaultDir}=setup(t);
  profile.set(dir,id);
  for (const method of ['writeFileSync','fsyncSync','renameSync']) {
    const fault=t.mock.method(fs,method,()=>{throw Error('sensitive fake data');});
    denied(()=>profile.set(dir,other));
    fault.mock.restore();
    assert.deepEqual(profile.read(),{dir,id});
    assert.deepEqual(fs.readdirSync(defaultDir),['controller-profile.json']);
  }
});

local('a concurrent profile modification or a newer controller selection wins before publication',t=>{
  const {profile,dir,identity,locator,defaultDir}=setup(t);
  const sync=fs.fsyncSync;
  profile.set(dir,id);
  for (const file of [identity,locator]) {
    const next=file===identity ? JSON.stringify(credentials) : JSON.stringify({dir,id:other});
    const mock=t.mock.method(fs,'fsyncSync',fd=>{
      sync(fd);
      write(file+'.next',next);
      fs.renameSync(file+'.next',file);
    });
    denied(()=>profile.set(dir,'c'.repeat(64)));
    mock.mock.restore();
    assert.deepEqual(profile.read(),{dir,id:file===identity?id:other});
    assert.deepEqual(fs.readdirSync(defaultDir),['controller-profile.json']);
  }
});

local('present uses only lstat, performs no parsing and rejects unsafe paths',t=>{
  const {profile,locator,defaultDir,dir}=setup(t);
  const names=[];
  const probe=expected=>{
    const open=t.mock.method(fs,'openSync',()=>{throw Error('unexpected open');});
    const verify=fs.lstatSync;
    const stat=t.mock.method(fs,'lstatSync',(name,options)=>{
      names.push(name);
      return verify(name,options);
    });
    if (expected===null) denied(()=>profile.present());
    else assert.equal(profile.present(),expected);
    stat.mock.restore();
    assert.equal(open.mock.callCount(),0);
    open.mock.restore();
    assert(names.every(name=>name!==dir && !name.startsWith(dir+'/')));
    names.length=0;
  };
  probe(false);
  write(locator,'{invalid');
  probe(true);
  fs.chmodSync(locator,0o644);
  probe(null);
  fs.unlinkSync(locator);
  fs.symlinkSync(dir,locator);
  probe(null);
  fs.unlinkSync(locator);
  fs.chmodSync(defaultDir,0o722);
  probe(false); // No selector means an ordinary user of the existing profile.
  write(locator,'{}');
  probe(null);
  fs.unlinkSync(locator);
  fs.chmodSync(defaultDir,0o700);
  fs.rmdirSync(defaultDir);
  probe(false);
  assert(!fs.existsSync(defaultDir));
  fs.symlinkSync(dir,defaultDir);
  probe(null);
});

local('only ensureDefault may create the final 0700 folder, never its parents',t=>{
  const {profile,defaultDir,dir}=setup(t);
  const parent=path.dirname(defaultDir);
  assert.equal(profile.ensureDefault(),false);
  fs.rmdirSync(defaultDir);
  assert(!profile.present());
  profile.inspect(dir);
  assert(!fs.existsSync(defaultDir));
  assert.equal(profile.ensureDefault(),true);
  assert.equal(fs.lstatSync(defaultDir).mode&0o7777,0o700);
  assert.deepEqual(fs.readdirSync(defaultDir),[]);
  assert(!profile.present());
  profile.set(dir,id);
  assert(profile.present());
  assert.equal(profile.ensureDefault(),false);
  assert.deepEqual(profile.read(),{dir,id});
  profile.clear();
  fs.rmdirSync(defaultDir);
  fs.chmodSync(parent,0o720);
  denied(()=>profile.ensureDefault());
  assert(!fs.existsSync(defaultDir));
  fs.chmodSync(parent,0o700);
  fs.rmdirSync(parent);
  denied(()=>profile.ensureDefault());
  assert(!profile.present());
  assert(!fs.existsSync(parent));
});

local('ensureDefault never follows a symlink to another profile or a substituted parent',t=>{
  const {defaultDir,dir,profile}=setup(t);
  const parent=path.dirname(defaultDir);
  fs.rmdirSync(defaultDir);
  fs.symlinkSync(dir,defaultDir);
  denied(()=>profile.ensureDefault());
  fs.unlinkSync(defaultDir);
  fs.rmdirSync(parent);
  fs.symlinkSync(dir,parent);
  denied(()=>profile.ensureDefault());
  denied(()=>profile.present());
  assert.deepEqual(fs.readdirSync(dir).sort(),['identity.json','trusted.json']);
});

local('case aliases of profile files or the locator are never selected, overwritten or cleared',t=>{
  const {profile,identity,trust,dir,locator}=setup(t);
  for (const name of [identity,trust]) {
    const alias=path.join(dir,path.basename(name).toUpperCase());
    fs.renameSync(name,alias);
    denied(()=>profile.inspect(dir));
    denied(()=>profile.set(dir,id));
    fs.renameSync(alias,name);
  }
  profile.set(dir,id);
  const alias=path.join(path.dirname(locator),path.basename(locator).toUpperCase());
  fs.renameSync(locator,alias);
  if (fs.existsSync(locator)) {
    denied(()=>profile.read());
    denied(()=>profile.clear());
    denied(()=>profile.set(dir,id));
  } else assert.equal(profile.read(),null);
  assert(fs.existsSync(alias));
});

local('a changed target during rename disarms only this new selection',t=>{
  const {profile,dir,locator,identity}=setup(t);
  const rename=fs.renameSync;
  for (const competing of [false,true]) {
    const mock=t.mock.method(fs,'renameSync',(from,to)=>{
      rename(from,to);
      if (to!==locator) return;
      write(identity+'.new',JSON.stringify(credentials));
      rename(identity+'.new',identity);
      if (competing) {
        write(locator+'.new',JSON.stringify({dir,id:other}));
        rename(locator+'.new',locator);
      }
    });
    denied(()=>profile.set(dir,id));
    mock.mock.restore();
    assert.deepEqual(profile.read(),competing?{dir,id:other}:null);
  }
});

local('a queued local decision cannot affect a different selection, including the same identity selected again',t=>{
  const {dir,profile,locator}=setup(t);
  profile.set(dir,id);
  const same=profile.guardSelection();
  assert.equal(same(),true);
  profile.set(dir,id);
  assert.equal(same(),false);
  fs.writeFileSync(locator,'{');
  const broken=profile.guardSelection();
  assert.equal(broken(),true);
  assert.equal(profile.clear(),true);
  assert.equal(broken(),false);
  denied(()=>profile.guardSelection());
});
