'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {createLoginItem}=require('../src/main/login-item.cjs');

function fixture({platform='darwin',isPackaged=true,busy=()=>false,onWrite,standardProfile}={}) {
  const reads=[],writes=[];
  const state={status:'not-registered',openAtLogin:false};
  const app={
    isPackaged,
    getLoginItemSettings(opts) {reads.push(opts);return {...state};},
    setLoginItemSettings(opts) {
      writes.push(opts);
      if (onWrite) return onWrite(state,opts);
      state.openAtLogin=opts.openAtLogin;
      state.status=opts.openAtLogin?'enabled':'not-registered';
    }
  };
  return {reads,writes,state,app,...createLoginItem({platform,app,busy,standardProfile})};
}

test('a custom profile cannot change the default identity login item, even when already registered',()=>{
  const m=fixture({standardProfile:false});
  for (const enabled of [false,true]) {
    Object.assign(m.state,{status:enabled?'enabled':'not-registered',openAtLogin:enabled});
    const status=m.read();
    assert.equal(status.available,false);
    assert.equal(status.enabled,false);
    assert.match(status.message,/配对资料.*默认身份/);
    assert.deepEqual(m.set(!enabled),status);
    assert.deepEqual(m.reads,[]);
    // A diagnostic reads the OS, independently of the running test profile.
    const diagnostic=createLoginItem({app:m.app,platform:'darwin',busy:()=>true});
    assert.equal(diagnostic.read().enabled,enabled);
    diagnostic.set(!enabled);
    assert.deepEqual(m.writes,[]);
    m.reads.length=0;
  }
});

test('no changes on startup or refresh, no calls outside packaged macOS',()=>{
  const m=fixture();
  assert.deepEqual(m.reads,[]);
  assert.deepEqual(m.read(),{enabled:false,available:true,message:''});
  Object.assign(m.state,{status:'enabled',openAtLogin:true});
  assert.deepEqual(m.read(),{enabled:true,available:true,message:''});
  assert.deepEqual(m.writes,[]);
  for (const opts of [{platform:'win32'},{platform:'linux'},{isPackaged:false}]) {
    const a=fixture(opts);
    assert.equal(a.read(),null);
    assert.equal(a.set(true),null);
    assert.deepEqual([a.reads,a.writes],[[],[]]);
  }
});

test('only changes mainAppService on an explicit boolean and reads back the OS status',()=>{
  const m=fixture();
  assert.equal(m.set(true).enabled,true);
  assert.equal(m.reads.length,2);
  assert.equal(m.set(true).enabled,true);
  assert.equal(m.set(false).enabled,false);
  assert.equal(m.reads.length,5);
  for (const args of m.reads) assert.deepEqual(args,{type:'mainAppService'});
  assert.deepEqual(m.writes,[true,false].map(openAtLogin=>({type:'mainAppService',openAtLogin})));
});

test('blocked while busy, gate unavailable or given objects and coercible values',()=>{
  const m=fixture();
  for (const bad of [undefined,null,1,0,'true','false',[true],{type:'daemonService',openAtLogin:true}]) m.set(bad);
  createLoginItem({app:m.app,platform:'darwin'}).set(true);
  assert.deepEqual(m.writes,[]);
  for (const busy of [()=>true,()=>undefined,()=>0]) {
    const n=fixture({busy});
    assert.equal(n.set(true).enabled,false);
    assert.deepEqual(n.writes,[]);
  }
});

test('pending approval and missing services need a system action',()=>{
  const m=fixture({onWrite(state){state.status='requires-approval';}});
  const pending=m.set(true);
  assert.equal(pending.enabled,false);
  assert.equal(pending.available,false);
  assert.match(pending.message,/批准/);
  m.set(true);
  m.state.status='not-found';
  assert.match(m.read().message,/找不到/);
  assert.equal(m.writes.length,1);
  const missing=fixture();
  missing.state.status='not-found';
  assert.equal(missing.read().available,true);
  assert.equal(missing.writes.length,0);
  assert.equal(missing.set(true).enabled,true);
  assert.equal(missing.writes.length,1);
  Object.assign(m.state,{status:'enabled',openAtLogin:true});
  assert.deepEqual(m.read(),{enabled:true,available:true,message:''});
});

test('silent OS failure, thrown write, partial update and inconsistent readbacks',()=>{
  for (const onWrite of [()=>{},()=>{throw Error('private details');}]) {
    const m=fixture({onWrite});
    const result=m.set(true);
    assert.equal(result.enabled,false);
    assert.match(result.message,/尚未生效/);
    assert.doesNotMatch(result.message,/private/);
    Object.assign(m.state,{status:'enabled',openAtLogin:true});
    assert.equal(m.set(false).enabled,true);
  }
  const n=fixture({onWrite(state){
    Object.assign(state,{status:'enabled',openAtLogin:true});
    throw Error('partial success');
  }});
  assert.deepEqual(n.set(true),{enabled:true,available:true,message:''});
  const unknown=fixture();
  for (const status of ['other','enabled',undefined]) {
    unknown.state.status=status;
    assert.equal(unknown.set(true).available,false);
  }
  unknown.app.getLoginItemSettings=()=>{throw Error('private details');};
  assert.match(unknown.set(true).message,/无法确认/);
  assert.deepEqual(unknown.writes,[]);
});

test('the preload refuses login-item IPC without local focus and a recent activation',()=>{
  const calls=[];
  const context={document:{hasFocus:()=>false},navigator:{},require(name){
    assert.equal(name,'electron');
    return {contextBridge:{exposeInMainWorld(key,api){context[key]=api;}},
      ipcRenderer:{send(...args){calls.push(args);}}};
  }};
  vm.runInNewContext(fs.readFileSync(require.resolve('../src/main/preload.cjs'),'utf8'),context);
  const {command}=context.uni;
  command('firstLoginMode','enable');
  command('loginItem',true);
  context.document.hasFocus=()=>true;
  command('loginItem',true);
  context.navigator.userActivation={isActive:false};
  command('loginItem',true);
  command('firstLoginMode','enable');
  context.navigator.userActivation.isActive=true;
  command('firstLoginMode','enable','session');
  command('firstLoginMode',{action:'enable'});
  command('firstLoginMode','/tmp/unknown.pkg');
  context.document.hidden=true;
  command('firstLoginMode','enable');
  context.document.hidden=false;
  command('loginItem',true,'session');
  command('loginItem',{openAtLogin:true});
  context.document.hasFocus=()=>false;
  command('loginItem',true);
  assert.deepEqual(calls,[]);
  context.document.hasFocus=()=>true;
  command('loginItem',true);
  assert.deepEqual(calls,[['uni:cmd','loginItem',true,undefined]]);
  for (const action of ['enable','disable','remove']) {
    command('firstLoginMode',action);
    assert.deepEqual(calls.at(-1),['uni:cmd','firstLoginMode',action,undefined]);
  }
});

test('unavailable app registration stays visibly unconfirmed until a successful OS readback',()=>{
  for (const onWrite of [()=>{},()=>{throw Error('sensitive string');}]) {
    const m=fixture({onWrite});
    m.state.status='not-found';
    assert.match(m.read().message,/找不到/);
    assert.match(m.set(true).message,/注册尚未生效/);
    assert.match(m.read().message,/注册尚未生效/);
    assert.equal(m.writes.length,1);
    m.state.status='requires-approval';
    assert.match(m.read().message,/批准/);
    Object.assign(m.state,{status:'enabled',openAtLogin:true});
    assert.equal(m.read().message,'');
    Object.assign(m.state,{status:'not-found',openAtLogin:false});
    assert.match(m.read().message,/找不到/);
    assert.equal(m.writes.length,1);
  }
});
