'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {makePermissions}=require('../src/main/mac-permissions.cjs');

const library='/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics';
const preflight='bool CGPreflightScreenCaptureAccess()';
const prompt='bool CGRequestScreenCaptureAccess()';
const denied={screen:false,input:false};
const allowed={screen:true,input:true};

function fixture({platform='darwin',fail,unavailable=false}={}) {
  const state={...denied,fallback:'denied',approve:false};
  const calls=[];
  function record(name) {
    calls.push(name);
    if (name===fail) throw Error('Unavailable API');
  }
  const ffi={load(path){
    record(path);
    return {func(name){
      record(name);
      if (name===preflight) return ()=>{record('check');return state.screen;};
      if (name===prompt) return ()=>{
        record('screenPrompt');
        if (state.approve) state.screen=true;
        return true;
      };
      throw Error('Unexpected binding');
    }};
  }};
  const systemPreferences={
    getMediaAccessStatus(name) {record('fallback:'+name);return state.fallback;},
    isTrustedAccessibilityClient(ask) {
      record(ask?'inputPrompt':'inputCheck');
      if (ask && state.approve) state.input=true;
      return ask || state.input;
    }
  };
  return {state,calls,...makePermissions({platform,systemPreferences,ffi:unavailable?null:ffi})};
}

test('no OS calls during construction or on other platforms',()=>{
  assert.deepEqual(fixture().calls,[]);
  for (const platform of ['win32','linux']) {
    const p=fixture({platform});
    assert.deepEqual(p.check(),allowed);
    for (const name of ['screen','input','invalid']) assert.deepEqual(p.request(name),allowed);
    assert.deepEqual(p.calls,[]);
  }
});

test('checks reuse bindings, refresh grants and revocations, and never prompt',()=>{
  const {state,calls,check}=fixture();
  Object.assign(state,allowed);
  const first=check();
  Object.assign(state,denied);
  assert.deepEqual(check(),denied);
  assert.deepEqual(first,allowed);
  assert.deepEqual(calls,[library,preflight,'check','inputCheck','check','inputCheck']);
});

test('native denial, unexpected result or exception cannot be overridden by Electron',()=>{
  for (const fail of [undefined,'check']) {
    const {calls,check,state}=fixture({fail});
    state.fallback='granted';
    assert.deepEqual(check(),denied);
    state.screen='true';
    state.input=1;
    assert.deepEqual(check(),denied);
    assert(!calls.includes('fallback:screen'));
  }
});

test('only a missing native binding or library enables the Electron fallback',()=>{
  for (const options of [{unavailable:true},{fail:library},{fail:preflight}]) {
    const {calls,check,state}=fixture(options);
    for (const value of ['granted','denied','not-determined',true]) {
      state.fallback=value;
      assert.deepEqual(check(),{screen:value==='granted',input:false});
    }
    assert.equal(calls.filter(name=>name==='fallback:screen').length,4);
  }
});

test('explicit requests prompt only for the selected permission and skip existing grants',()=>{
  const {request,calls,state}=fixture();
  state.approve=true;
  assert.deepEqual(request('screen'),{screen:true,input:false});
  assert.equal(calls.filter(x=>x==='inputPrompt').length,0);
  assert.deepEqual(request('screen'),{screen:true,input:false});
  assert.deepEqual(request('input'),allowed);
  assert.deepEqual(request('input'),allowed);
  assert.deepEqual(calls.filter(x=>x.endsWith('Prompt')),['screenPrompt','inputPrompt']);
  assert.equal(calls.filter(x=>x===prompt).length,1);
});

test('a successful prompt call alone never grants permission',()=>{
  const {request,calls}=fixture();
  assert.deepEqual(request('input'),denied);
  assert.deepEqual(request('screen'),denied);
  assert.deepEqual(calls.filter(x=>x.endsWith('Prompt')),['inputPrompt','screenPrompt']);
});

test('invalid requests never bind or invoke a prompt',()=>{
  const {request,calls}=fixture();
  for (const which of [null,undefined,'','all','SCREEN',' screen ','__proto__',1,true,['screen'],
    {toString:()=> 'input'}]) assert.deepEqual(request(which),denied);
  assert(!calls.includes(prompt));
  assert(!calls.some(x=>x.endsWith('Prompt')));
});

test('missing APIs and OS errors fail closed for each permission independently',()=>{
  for (const fail of [prompt,'screenPrompt','inputPrompt','inputCheck','fallback:screen']) {
    const {check,request}=fixture({fail,unavailable:fail==='fallback:screen'});
    assert.deepEqual(check(),denied);
    assert.deepEqual(request('screen'),denied);
    assert.deepEqual(request('input'),denied);
  }
  const p=makePermissions({platform:'darwin',systemPreferences:null,ffi:null});
  assert.deepEqual(p.check(),denied);
  assert.deepEqual(p.request('screen'),denied);
  assert.deepEqual(p.request('input'),denied);

  const first=fixture({fail:'screenPrompt'});
  first.state.input=true;
  assert.deepEqual(first.request('screen'),{screen:false,input:true});
  const second=fixture({fail:'inputPrompt'});
  second.state.screen=true;
  assert.deepEqual(second.request('input'),{screen:true,input:false});
});

test('event posting is an independent, read-only status and does not request access',()=>{
  let value=false,calls=0,lookups=0;
  const ffi={load(){return {func(name){
    assert.equal(name,'bool CGPreflightPostEventAccess()');
    lookups++;
    return ()=>{calls++;if(value==='failure') throw Error();return value;};
  }};}};
  const permission=makePermissions({platform:'darwin',ffi,systemPreferences:null});
  assert.equal(calls,0);
  assert.equal(permission.canPost(),false);
  value=true;assert.equal(permission.canPost(),true);
  value='failure';assert.equal(permission.canPost(),null);
  value=1;assert.equal(permission.canPost(),null);
  assert.equal(calls,4);
  assert.equal(lookups,1);
  assert.equal(makePermissions({platform:'darwin',ffi:null}).canPost(),null);
  assert.equal(makePermissions({platform:'win32',ffi}).canPost(),null);
  assert.equal(lookups,1);
});
