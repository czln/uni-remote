'use strict';
// Inert main-process bindings. No sockets, user input or real capture.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../src/main/native-video.cjs'),'utf8');

function fixture({version=1,legacy=false,cursorPoll,enable=()=>true,latest=()=>true,adopt=true,flashLab=false,
    visibility=()=>true,status=()=>1,missingVisibility=false,desktopReady=()=>false,layoutPending=()=>false}={}) {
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
    if (name==='ur_login_layout_pending' && legacy) throw Error('unsupported symbol');
    return (...args)=>{
      if (name==='ur_version') return version;
      events.push(name);
      if (name==='ur_open_locked_stream') {
        assert.equal(args.length,18);
        const viewer=args[0]!==0n;
        assert.equal(args[1],viewer?0:1);
        assert.equal(args[8],viewer?15999:0);
        assert.deepEqual(args.slice(2,6),[3840,2160,120,100000]);
        assert.deepEqual(args.slice(-2),[!viewer,!viewer]);
        if (!viewer) args[15].writeUInt16LE(15999);
        return 42;
      }
      if (['ur_open','ur_open_login','ur_open_login_viewer'].includes(name)) {
        args.at(-1).writeInt32LE(92);
        return 42;
      }
      assert.equal(args[0],42);
      if (name==='ur_cursor_poll') return cursorPoll(...args.slice(1));
      if (name==='ur_use_local_cursor') return enable();
      if (name==='ur_use_latest_frame') return latest();
      if (name==='ur_login_visible' || name==='ur_login_source_ready') return visibility();
      if (name==='ur_login_layout_pending') return layoutPending();
      if (name==='ur_status') return status();
      if (name==='ur_hold_locked_stream') return 12n;
      if (name==='ur_resume_locked_stream') return args[1]===12;
      if (name==='ur_desktop_frame_ready') return desktopReady();
      if (name==='ur_flash_enable') return true;
      if (name==='ur_flash_visibility') return 7;
    };
  }};
  const mod={exports:{}};
  vm.runInNewContext(source,{module:mod,Buffer,require(name) {
    if (name==='koffi') return {load:()=>lib};
    if (name==='node:net') return {Socket:Pipe};
    if (name==='./relay-pressure.cjs') return {observeRelay:()=>({stop(){}})};
    if (name==='node:fs') return {closeSync:fd=>events.push('close '+fd)};
    if (name==='node:path' || name==='node:os') return {};
    throw Error('unexpected dependency');
  },setInterval(fn,ms){timers.set(fn,ms);return fn;},clearInterval(fn){timers.delete(fn);},clearTimeout(){}});
  const launch=mod.exports.loadVideo('fixture',{getNativeWindowHandle:()=>Buffer.alloc(8,1)},version,{flashLab});
  const open=opts=>launch({role:'host',authentication:false,localCursor:true,displayId:1,socket,
    format:{width:1920,height:1080,fps:30,codec:'H265',kbps:40000},...opts});
  return {launch,events,open,poll};
}

for (const role of ['host','viewer']) test('Mac locked bridge keeps one endpoint through the first desktop frame on '+role,()=>{
  let ready=false;
  const {launch,events,poll}=fixture({desktopReady:()=>ready,layoutPending:()=>true});
  const format={width:3840,height:2160,fps:120,codec:'H265',kbps:100000};
  const keys=()=>({localAddress:'127.0.0.1',remoteAddress:'127.0.0.1',certDer:Buffer.alloc(1,1),
    peerPin:Buffer.alloc(32,1),rawKey:Buffer.alloc(97,1),proof:Buffer.alloc(32,1)});
  const opts={role,format,sourceHz:120,displayId:1,authentication:true,directPort:role==='viewer'?15999:undefined,
    lockedCapture:{latestFrame:true,encoderSlots:1},onReady:()=>events.push('login')};
  for (const bad of [{audio:true},{hdr:true},{localCursor:true},{trialMode:1},{authentication:false}]) {
    const directTls=keys();
    assert.throws(()=>launch({...opts,directTls,...bad}));
    assert.ok(directTls.rawKey.every(x=>!x) && directTls.proof.every(x=>!x));
  }
  assert.deepEqual(events,[]);
  const directTls=keys();
  const video=launch({...opts,directTls});
  assert.equal(video.loginLayoutPending?.(),role==='viewer'?false:undefined);
  assert.ok(directTls.rawKey.every(x=>!x) && directTls.proof.every(x=>!x));
  const desktop={role,format,authentication:false,audio:true,onReady:()=>events.push('desktop')};
  assert.equal(video.resumeDesktop(12,desktop),false);
  poll();
  assert.equal(video.loginVisible(),true);
  assert.equal(video.loginLayoutPending?.(),role==='viewer'?true:undefined);
  assert.equal(video.holdForUnlock(),role==='host'?12:0);
  assert.equal(video.resumeDesktop(12,{...desktop,format:{...format,width:1920}}),false);
  assert.equal(video.resumeDesktop(12,desktop),true);
  assert.equal(video.loginVisible(),false);
  assert.equal(video.loginLayoutPending?.(),role==='viewer'?false:undefined);
  assert.equal(video.resumeDesktop(12,desktop),false);
  poll();
  assert.ok(!events.includes('desktop'));
  ready=true;
  poll();
  video.stop();
  video.stop();
  assert.deepEqual(events.filter(x=>x==='login' || x==='desktop' ||
    /^(ur_open|ur_start|ur_close|ur_resume)/.test(x)),
    ['ur_open_locked_stream','ur_start','login','ur_resume_locked_stream','desktop','ur_close']);
});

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

test('Mac login layout status is limited to a ready viewer and requires a positive native check',()=>{
  for (const pending of [false,true,1,undefined,()=>{throw Error('unavailable');}]) {
    const f=fixture({layoutPending:()=>typeof pending==='function'?pending():pending});
    const video=f.open({role:'viewer',authentication:true,onReady(){}});
    assert.equal(video.loginLayoutPending(),false);
    f.poll();
    assert.equal(video.loginLayoutPending(),pending===true);
    video.stop();
    assert.equal(video.loginLayoutPending(),false);
    assert.equal(f.events.filter(e=>e==='ur_login_layout_pending').length,1);
  }
  const old=fixture({legacy:true});
  const video=old.open({role:'viewer',authentication:true,onReady(){}});
  old.poll();
  assert.equal(video.loginLayoutPending,undefined);
  assert.equal(video.loginVisible(),true);
  video.stop();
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

test('cursor ABI reuses scratch storage, preserves uint64 values and decodes hundredths of a DIP',()=>{
  let buffers;
  const {open}=fixture({cursorPoll(seq,meta,hash,rgba,capacity) {
    assert.equal(capacity,128*128*4);
    if (buffers) {
      for (const [i,current] of [seq,meta,hash,rgba].entries()) assert.equal(current,buffers[i]);
      assert.equal(seq[0],0xffffffffffffffffn);
      return 0;
    }
    buffers=[seq,meta,hash,rgba];
    assert.equal(seq[0],0n);
    seq[0]=0xffffffffffffffffn;
    hash[0]=0xabcde123456789n;
    meta.set([1,0,3,2,125,50,150]);
    rgba[23]=42;
    return 1;
  }});
  const video=open();
  const cursor=video.pollCursor();
  assert.equal(cursor.id,'00abcde123456789');
  assert.equal(cursor.hx,1.25);
  assert.equal(cursor.hy,.5);
  assert.equal(cursor.scale,1.5);
  assert.equal(cursor.rgba.length,24);
  assert.equal(cursor.rgba[23],42);
  assert.equal(video.pollCursor(),undefined);
  video.stop();
  assert.equal(video.pollCursor(),undefined);
});
