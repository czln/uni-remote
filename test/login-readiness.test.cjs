'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readLoginReadiness} = require('../src/main/login-readiness.cjs');

const root='/Library/PrivilegedHelperTools/local.uniremote.readiness';
const ready={available:true,console:true,loginDone:false,screen:true,canPost:true,accessibility:true,display:true};
const unknown=Object.fromEntries(Object.keys(ready).map(k=>[k,false]));
const encode=data=>JSON.stringify(data)+'\n';
const error=code=>Object.assign(new Error('private details'),{code});

function fixture({body=encode(ready),parent={},file={},opened={},clock=50000,uptime=30}={}) {
  const regular={uid:0,gid:0,mode:0o100644,nlink:1,ino:1,dev:2,size:Buffer.byteLength(body),
    isFile:()=>true,mtimeMs:30000,...file};
  const counters={open:0,read:0,close:0};
  const io={
    lstatSync(path) {
      if (path===root+'/result.json') return regular;
      assert.ok(['/Library','/Library/PrivilegedHelperTools',root].includes(path));
      return {uid:0,gid:0,mode:0o41755,isDirectory:()=>true,...parent};
    },
    openSync(path,flags) {
      assert.equal(path,root+'/result.json');
      assert.ok(flags&0x20000000);
      assert.equal(flags&3,0);
      counters.open++;
      return 9;
    },
    fstatSync(fd) {assert.equal(fd,9); return {...regular,...opened};},
    readSync(fd,buf,start,max,offset) {
      assert.equal(fd,9);assert.equal(start,0);assert.equal(max,192);assert.equal(offset,0);
      counters.read++;
      return Buffer.from(body).copy(buf);
    },
    closeSync(fd) {assert.equal(fd,9);counters.close++;}
  };
  const options={io,platform:'darwin',uptime:()=>uptime,now:()=>clock};
  return {io,options,counters,read:()=>readLoginReadiness(options)};
}

test('LoginWindow report exposes only the seven current booleans and closes the file',()=>{
  for (const data of [ready,unknown,{...ready,screen:false},{...unknown,available:true,console:true,loginDone:true}]) {
    const sample=fixture({body:encode(data)});
    assert.deepEqual(sample.read(),{status:'current',...data});
    assert.deepEqual(sample.counters,{open:1,read:1,close:1});
  }
});

test('reports from another boot, future dates and invalid clocks never reveal flags',()=>{
  for (const [details,status] of [
    [{file:{mtimeMs:19000}},'stale'], [{file:{mtimeMs:20000}},'stale'],
    [{file:{mtimeMs:50001}},'invalid'], [{file:{mtimeMs:NaN}},'invalid'],
    [{clock:NaN},'invalid'], [{uptime:NaN},'invalid'], [{uptime:-1},'invalid']
  ]) {
    const sample=fixture(details);
    assert.deepEqual(sample.read(),{status});
    assert.deepEqual(sample.counters,{open:1,read:0,close:1});
  }
});

test('rejects untrusted parents, links, writable modes and oversized files before open',()=>{
  for (const parent of [{uid:501},{gid:80},{mode:0o775},{mode:0o757},{isDirectory:()=>false}]) {
    const sample=fixture({parent});
    assert.deepEqual(sample.read(),{status:'invalid'});assert.equal(sample.counters.open,0);
  }
  for (const file of [{uid:501},{gid:80},{mode:0o664},{mode:0o666},{mode:0o4644},
      {size:0},{size:192},{size:1e9},{nlink:2},{isFile:()=>false}]) {
    const sample=fixture({file});
    assert.deepEqual(sample.read(),{status:'invalid'});assert.equal(sample.counters.open,0);
  }
});

test('rejects inode changes, short reads, system errors and malformed or expanded schemas',()=>{
  for (const opened of [{uid:501},{dev:7},{ino:4},{nlink:2},{size:190}]) {
    const sample=fixture({opened});
    assert.deepEqual(sample.read(),{status:'invalid'});assert.equal(sample.counters.close,1);
  }
  for (const code of ['EACCES','EIO','ELOOP','ENOENT']) {
    const sample=fixture();
    sample.io.readSync=()=>{throw error(code);};
    assert.deepEqual(sample.read(),{status:code==='ENOENT'?'missing':'invalid'});
    assert.equal(sample.counters.close,1);
  }
  for (const body of ['','null\n','[]\n','bad','{}\n',encode({...ready,name:'private'}),
      encode({...ready,screen:1}),encode({...ready,canPost:undefined}),encode({...ready,available:false}),
      encode({...ready,loginDone:true}),encode({...ready,console:false}),encode({...unknown,display:true}),
      encode(ready).replace('{','{"screen":false,'),encode(ready).trim(),encode(ready)+'\0']) {
    assert.deepEqual(fixture({body}).read(),{status:'invalid'});
  }
});

test('no diagnostic is required on other systems or when no package is present',()=>{
  const sample=fixture();
  let called=false;
  sample.io.lstatSync=()=>{called=true;throw error('ENOENT');};
  assert.deepEqual(readLoginReadiness({...sample.options,platform:'win32'}),{status:'missing'});
  assert.equal(called,false);
  assert.deepEqual(sample.read(),{status:'missing'});assert.equal(called,true);
});
