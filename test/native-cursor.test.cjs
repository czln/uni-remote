'use strict';
// Inert main-process bindings. No sockets, user input or real capture.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../src/main/native-video.cjs'),'utf8');

function fixture({version=1,legacy=false,enable=()=>true,adopt=true}={}) {
  const events=[];
  class Pipe {
    constructor({fd}) {
      assert.equal(fd,92);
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
    if (name==='ur_use_local_cursor' && legacy) throw Error('unsupported symbol');
    return (...args)=>{
      if (name==='ur_version') return version;
      events.push(name);
      if (['ur_open','ur_open_login','ur_open_login_viewer'].includes(name)) {
        args.at(-1).writeInt32LE(92);
        return 42;
      }
      assert.equal(args[0],42);
      if (name==='ur_use_local_cursor') return enable();
    };
  }};
  const mod={exports:{}};
  vm.runInNewContext(source,{module:mod,Buffer,require(name) {
    if (name==='koffi') return {load:()=>lib};
    if (name==='node:net') return {Socket:Pipe};
    if (name==='node:fs') return {closeSync:fd=>events.push('close '+fd)};
    if (name==='node:path' || name==='node:os') return {};
    throw Error('unexpected dependency');
  },setInterval:()=>1,clearInterval(){},clearTimeout(){}});
  const launch=mod.exports.loadVideo('fixture',{getNativeWindowHandle:()=>Buffer.alloc(8,1)},version);
  const open=opts=>launch({role:'host',authentication:false,localCursor:true,displayId:1,socket,
    format:{width:1920,height:1080,fps:30,codec:'H265',kbps:40000},...opts});
  return {launch,events,open};
}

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
