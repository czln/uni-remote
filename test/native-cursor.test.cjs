'use strict';
// Inert main-process bindings. No sockets, user input or real capture.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../src/main/native-video.cjs'),'utf8');

function fixture({version=1,legacy=false,enable=()=>true,latest=()=>true,adopt=true,flashLab=false,
    visibility=()=>true,status=()=>1,missingVisibility=false}={}) {
  const events=[];
  const timers=new Map();
  const poll=()=>{for (const [id,ms] of timers) if (ms===20) id();};
  class Pipe {
    constructor({fd,highWaterMark}) {
      assert.equal(fd,92);
      assert.equal(highWaterMark,262144);
      if (!adopt) throw Error('adoption failed');
      events.push('adopt');
    }
    on() {}
    once() {}
    pipe(socket) {return socket;}
    unpipe() {}
    destroy() {events.push('destroy');}
  }
  const socket={pipe(p){events.push('connect');return p;},unpipe(){}};
  const lib={func(signature) {
    const name=signature.match(/ur_\w+/)[0];
    if (legacy && ['ur_use_local_cursor','ur_use_latest_frame'].includes(name)) throw Error('unsupported symbol');
    if (['ur_login_visible','ur_login_source_ready'].includes(name) && missingVisibility) throw Error('unsupported symbol');
    return (...args)=>{
      if (name==='ur_version') return version;
      events.push(name);
      if (['ur_open','ur_open_login','ur_open_login_viewer'].includes(name)) {
        args.at(-1).writeInt32LE(92);
        return 42;
      }
      assert.equal(args[0],42);
      if (name==='ur_use_local_cursor') return enable();
      if (name==='ur_use_latest_frame') return latest();
      if (name==='ur_login_visible' || name==='ur_login_source_ready') return visibility();
      if (name==='ur_status') return status();
      if (name==='ur_flash_enable') return true;
      if (name==='ur_flash_visibility') return 7;
    };
  }};
  const mod={exports:{}};
  vm.runInNewContext(source,{module:mod,Buffer,require(name) {
    if (name==='koffi') return {load:()=>lib};
    if (name==='node:net') return {Socket:Pipe};
    if (name==='node:fs') return {closeSync:fd=>events.push('close '+fd)};
    if (name==='node:path' || name==='node:os') return {};
    throw Error('unexpected dependency');
  },setInterval(fn,ms){timers.set(fn,ms);return fn;},clearInterval(fn){timers.delete(fn);},clearTimeout(){}});
  const launch=mod.exports.loadVideo('fixture',{getNativeWindowHandle:()=>Buffer.alloc(8,1)},version,{flashLab});
  const open=opts=>launch({role:'host',authentication:false,localCursor:true,displayId:1,socket,
    format:{width:1920,height:1080,fps:30,codec:'H265',kbps:40000},...opts});
  return {launch,events,open,poll};
}

test('latest frame starts on the host before transfer, independently of cursor and lab flags',()=>{
  for (const fps of [60,120]) {
    const {launch,open,events}=fixture();
    assert.equal(launch.latestFrame,true);
    assert.equal(launch.trialLib,undefined);
    const video=open({latestFrame:true,localCursor:false,
      format:{width:2560,height:1600,fps,codec:'H265',kbps:60000}});
    video.stop();
    assert.deepEqual(events,['ur_open','adopt','ur_use_latest_frame','connect','ur_start','destroy','ur_close']);
  }
});

test('unsupported latest frame requests fail before capture and native refusal cleans up',()=>{
  const format={width:1920,height:1080,fps:60,codec:'H265',kbps:40000};
  for (const flags of [{version:2},{legacy:true}]) assert.equal(fixture(flags).launch.latestFrame,false);
  const {open,events}=fixture({flashLab:true});
  for (const extra of [{authentication:true},{authentication:undefined},{role:'viewer'},{trialMode:0},
    {format:{...format,fps:30}},{format:{...format,codec:'H264'}}])
    assert.throws(()=>open({format,latestFrame:true,...extra}),/最新帧策略/);
  assert.deepEqual(events,[]);
  const failed=fixture({latest:()=>false});
  assert.throws(()=>failed.open({format,latestFrame:true}),/无法启用最新帧策略/);
  assert.deepEqual(failed.events,['ur_open','adopt','ur_use_latest_frame','destroy','ur_close']);
});

test('only explicit desktop trials enable the comparison endpoints before transfer',()=>{
  for (const flags of [{},{version:2,flashLab:true}]) {
    const {launch,open,events}=fixture(flags);
    assert.equal(launch.trialLib,undefined);
    assert.throws(()=>open({trialMode:0}),/不能参与/);
    assert.deepEqual(events,[]);
  }
  const {launch,events,open}=fixture({flashLab:true});
  assert.ok(launch.trialLib);
  for (const config of [{trialMode:4},{trialMode:-1},{trialMode:1.5},{trialMode:0,authentication:true}])
    assert.throws(()=>open(config),/不能参与/);
  assert.deepEqual(events,[]);
  const video=open({trialMode:0,format:{width:3840,height:2160,fps:120,kbps:100000,codec:'H265'}});
  assert.ok(events.indexOf('ur_flash_enable')>=0 && events.indexOf('ur_flash_enable')<events.indexOf('connect'));
  assert.equal(video.visibility(),0);
  assert(!events.includes('ur_flash_visibility'));
  video.stop();
  const viewer=open({role:'viewer',trialMode:1,format:{width:3840,height:2160,fps:60,kbps:60000,codec:'H265'}});
  assert.equal(viewer.visibility(),7);
  viewer.stop();
  assert.equal(viewer.visibility(),0);
  assert.equal(events.filter(v=>v==='ur_flash_visibility').length,1);
  const normal=open({role:'viewer'});
  assert.equal(normal.visibility,undefined);
  normal.stop();
});

test('only an isolated, visibly presented login surface allows viewer input',()=>{
  const missing=fixture({missingVisibility:true});
  assert.throws(()=>missing.open({role:'viewer',authentication:true}),/不能验证登录画面/);
  assert.deepEqual(missing.events,[]);
  const desktop=missing.open({role:'viewer'});
  assert.equal(desktop.loginVisible(),false);
  desktop.stop();
  for (const initial of [false,1,undefined,()=>{throw Error('binding failed');}]) {
    let visible=initial;
    let running=0;
    const {events,open,poll}=fixture({
      visibility:()=>typeof visible==='function'?visible():visible,
      status:()=>running
    });
    let ready=0;
    const failures=[];
    const session=open({role:'viewer',authentication:true,
      onReady(){ready++;},onError(error){failures.push(error.message);},
      onSample(){assert.fail('login must not produce samples');}});
    poll();
    assert(!events.includes('ur_login_visible'));
    running=1;
    poll();
    assert.equal(ready,0);
    assert.equal(session.loginVisible(),false);
    visible=true;
    poll();poll();
    assert.equal(ready,1);
    assert.equal(session.loginVisible(),true);
    visible=initial;
    assert.equal(session.loginVisible(),false);
    visible=true;
    assert.equal(session.loginVisible(),true);
    running=-9;
    assert.equal(session.loginBlank(),true);
    poll();poll();
    assert.deepEqual(failures,['未收到清晰的系统登录画面，已停止输入。请勿盲输密码。']);
    assert.equal(session.loginVisible(),false);
    assert.equal(session.loginBlank(),false);
    session.stop();
    assert.equal(events.filter(e=>e==='ur_close').length,1);
    assert(!events.includes('ur_metrics'));
  }
});

test('host login requires a guarded capture source and checks it between status polls',()=>{
  const old=fixture({missingVisibility:true});
  assert.throws(()=>old.open({role:'host',authentication:true}),/不能验证登录画面/);
  assert.deepEqual(old.events,[]);
  let allowed=false,ready=0,status=1;
  const {events,open,poll}=fixture({visibility:()=>allowed,status:()=>status});
  const media=open({role:'host',authentication:true,onReady(){++ready;},
    onError(error){assert.match(error.message,/未收到清晰的系统登录画面/);}});
  poll();
  assert.equal(ready,0);
  allowed=true;
  poll();
  assert.equal(ready,1);
  assert(media.loginVisible());
  allowed=false;
  assert(!media.loginVisible());
  status=-9;poll();
  assert.equal(events.at(-1),'ur_close');
  assert.equal(ready,1);
  assert(!events.includes('ur_metrics'));
});

test('initial native blank and status errors cannot trigger ready or leak error text',()=>{
  for (const status of [()=>-9,()=>{throw Error('internal');}]) {
    const {open,poll,events}=fixture({status});
    let failure;
    const session=open({role:'viewer',authentication:true,
      onReady(){assert.fail('blank cannot be ready');},onError(error){failure=error.message;}});
    poll();
    assert.match(failure,/未收到清晰的系统登录画面.*请勿盲输密码/);
    assert.doesNotMatch(failure,/internal/);
    assert.equal(session.loginVisible(),false);
    assert.equal(events.at(-1),'ur_close');
  }
});

test('a negotiated desktop opts into local cursor once before any media flow',()=>{
  const {launch,open,events}=fixture();
  assert.equal(launch.localCursor,true);
  assert.throws(()=>{launch.localCursor=false;},TypeError);
  const session=open();
  session.stop();
  session.stop();
  assert.deepEqual(events,['ur_open','adopt','ur_use_local_cursor','connect','ur_start','destroy','ur_close']);
});

test('login, viewer, ambiguous authentication and missing opt-in never suppress the host cursor',()=>{
  for (const opts of [{role:'viewer'},{role:'viewer',authentication:true},{authentication:true},
    {authentication:0},{authentication:null},{authentication:undefined},{role:'other'},
    {localCursor:1},{localCursor:'true'},{localCursor:undefined},{localCursor:false}]) {
    const {open,events}=fixture();
    open(opts).stop();
    assert.equal(events.includes('ur_use_local_cursor'),false);
    assert.equal(events[0],opts.authentication===true?(opts.role==='viewer'?'ur_open_login_viewer':'ur_open_login'):'ur_open');
  }
});

test('legacy and test-only libraries cannot advertise the option and remain usable',()=>{
  for (const opts of [{legacy:true},...([101,102,103,104].map(version=>({version})))]) {
    const {launch,open,events}=fixture(opts);
    assert.equal(launch.localCursor,false);
    assert.throws(()=>{launch.localCursor=true;},TypeError);
    assert.throws(()=>open(),/不支持本机指针/);
    assert.deepEqual(events,[]);
    open({localCursor:undefined}).stop();
    assert.deepEqual(events,['ur_open','adopt','connect','ur_start','destroy','ur_close']);
  }
});

test('native rejection tears down both ends without starting or forwarding the connection',()=>{
  for (const enable of [()=>false,()=>undefined,()=>{throw Error('native error');}]) {
    const {open,events}=fixture({enable});
    assert.throws(()=>open(),/无法启用本机指针/);
    assert.deepEqual(events,['ur_open','adopt','ur_use_local_cursor','destroy','ur_close']);
  }
  const {open,events}=fixture({adopt:false});
  assert.throws(()=>open(),/adoption failed/);
  assert.deepEqual(events,['ur_open','close 92','ur_close']);
});

test('login streams refuse diagnostic markers and non-login media sizes on both ends',()=>{
  for (const role of ['viewer','host']) {
    const {open,events}=fixture();
    const a=open({role,authentication:true});
    assert.equal(a.input(14),0);
    assert(!events.includes('ur_input'));
    a.stop();
    const format={width:1920,height:1080,fps:30,codec:'H265',kbps:40000};
    for(const change of [{kbps:60000},{width:1922},{height:1082},{width:0},{height:901},
        {width:1920.1},{width:NaN},{fps:60},{codec:'H264'}]){
      assert.throws(()=>open({role,authentication:true,format:{...format,...change}}),/登录视频参数/);
    }
  }
});

test('control QoS helper binds ur_control_qos optionally and validates fd',()=>{
  const calls=[];
  function loadWith(qosFn) {
    const mod={exports:{}};
    const lib={func(signature){
      const name=signature.match(/ur_\w+/)[0];
      if (name==='ur_control_qos') {
        if (!qosFn) throw Error('missing');
        return fd=>{calls.push(fd);return qosFn(fd);};
      }
      if (name==='ur_version') return ()=>1;
      return ()=>{};
    }};
    vm.runInNewContext(source,{module:mod,Buffer,require(name){
      if (name==='koffi') return {load:()=>lib};
      if (name==='node:net' || name==='node:fs' || name==='node:path' || name==='node:os') return {};
      throw Error('unexpected');
    }});
    return mod.exports.loadVideo('fixture',null,1);
  }
  const withQos=loadWith(fd=>fd===7);
  assert.equal(withQos.classifyControl(7),true);
  assert.equal(withQos.classifyControl(8),false);
  for (const bad of [-1,NaN,Infinity,1.5,'7',null,undefined]) assert.equal(withQos.classifyControl(bad),false);
  assert.deepEqual(calls,[7,8]);
  assert.equal(loadWith(null).classifyControl(7),false);
  assert.equal(loadWith(()=>{throw Error('boom');}).classifyControl(7),false);
});
