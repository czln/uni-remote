'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter,once}=require('node:events');
const {readFileSync}=require('node:fs');
const {createRequire}=require('node:module');
const {duplexPair}=require('node:stream');
const tls=require('node:tls');
const {VIDEO_ALPN}=require('../src/main/media-tls.cjs');
const {t:tr}=require('../src/shared/i18n-main.mjs');

const format={width:1920,height:1080,kbps:40000,fps:30,codec:'H265'};
const hwnd=0x1abcdef2345n;
const file=require.resolve('../src/main/native-video.cjs');
const code=readFileSync(file,'utf8');
const desktopCalls=['ur_open','ur_open_login','ur_open_login_viewer','ur_open_direct_viewer',
  'ur_enable_still_recovery','ur_enable_audio','ur_enable_hdr','ur_metrics','ur_input','ur_sync',
  'ur_viewer_set_audio','ur_hud_overlay','ur_source_hz','ur_tcp','ur_win_desktop_state'];

// A controlled stream with post-handshake metadata. The last test also
// exercises an actual TLS 1.3 connection over a pair of memory streams.
function mockSocket() {
  const socket=Object.create(tls.TLSSocket.prototype);
  const fields={encrypted:true,connecting:false,destroyed:false,readable:true,writable:true,
    alpnProtocol:VIDEO_ALPN,getProtocol:()=> 'TLSv1.3',isSessionReused:()=>false,
    writes:[],pause(){this.paused=true;},resume(){this.paused=false;},
    write(bytes){this.writes.push(bytes);return !this.block;},
    destroy(){this.destroyed=true;this.emit('close');}};
  for (const [name,value] of Object.entries(fields)) Object.defineProperty(socket,name,{value,writable:true});
  EventEmitter.call(socket);
  for (const name of ['on','once','emit','off','removeListener'])
    Object.defineProperty(socket,name,{value:EventEmitter.prototype[name]});
  return socket;
}

function fixture(t,{missing,win,stream,system=false}={}) {
  const f={calls:[],status:0,visible:false,control:false,ready:0,errors:[],received:[],replies:[],
    socket:stream || mockSocket()};
  const pointer={};
  const symbols={
    ur_version:()=>1,
    ur_win_open_login_viewer(...args){f.opened=args;return pointer;},
    ur_start(){if (f.startError) throw Error('start failed');},
    ur_close(){},
    ur_status:()=>f.status,
    ur_login_visible:()=>f.visible,
    ur_win_login_can_control(){if (f.controlError) throw Error();return f.control;},
    ur_win_login_layout_pending(){return !!f.redrawing;},
    ur_win_login_receive(_p,bytes,n) {
      if (f.receive) return f.receive(bytes,n);
      f.received.push(Buffer.from(bytes));
      return n;
    },
    ur_win_login_feedback(_p,bytes,size) {
      if (f.feedback) return f.feedback(bytes,size);
      const next=f.replies.shift();
      if (!next) return 0;
      next.copy(bytes);
      return next.length;
    },
    ur_layout(_p,...args){f.layout=args;}
  };
  for (const name of desktopCalls) symbols[name]=()=>true;
  if (system) Object.assign(symbols,{
    ur_win_is_service_host:()=>true,ur_win_login_available:()=>f.locked===true,
    ur_open_direct_host:()=>{throw Error('raw desktop used');},ur_login_source_ready:()=>f.visible,
    ur_win_open_login_host:(w,h)=>{f.opened=[w,h];return pointer;},
    ur_win_input_init:()=>true,ur_win_input_shutdown:()=>{},
    ur_confirm_login_window:()=>{f.confirmed=true;return true;},
    ur_win_login_input:p=>p===pointer && f.confirmed && f.locked && f.visible ? 1 : -1
  });
  const lib={func(signature){
    const name=signature.match(/\bur_\w+/)[0];
    if (name===missing || !symbols[name]) throw Error('unsupported');
    return (...args)=>{
      if (name!=='ur_version') f.calls.push(name);
      return symbols[name](...args);
    };
  }};
  const mod={exports:{}};
  const req=id=>id==='koffi' ? {load:()=>lib} : createRequire(file)(id);
  new Function('module','require',code)(mod,req);
  const handle=Buffer.alloc(8);handle.writeBigUInt64LE(hwnd);
  f.native=mod.exports.loadVideo('mock.dll',win===undefined ? {getNativeWindowHandle:()=>handle} : win,
    1,{platform:'win32'});
  f.launch=opts=>{
    const ep=f.native({role:'viewer',format,socket:f.socket,authentication:true,
      onReady(){f.ready++;},onError(error){f.errors.push(error);},...opts});
    t.after(()=>ep.stop());
    return ep;
  };
  return f;
}

test('SYSTEM login media requires a live lock source, token consent, and a separate endpoint',t=>{
  t.mock.timers.enable({apis:['setInterval']});
  const opts={role:'host',displayId:1};
  for (const missing of ['ur_win_login_input','ur_win_login_available','ur_login_source_ready',
    'ur_confirm_login_window','ur_win_open_login_host','ur_win_input_init']) {
    const f=fixture(t,{system:true,win:null,missing});
    assert.equal(f.native.loginHost,false);
    assert.throws(()=>f.launch(opts));
  }
  const f=fixture(t,{system:true,win:null});
  assert.equal(f.native.loginHost,true);
  assert.equal(f.native.loginViewer,false);
  assert.throws(()=>f.launch(opts));
  f.locked=true;
  const ep=f.launch(opts);
  assert.deepEqual(f.opened,[1920,1080]);
  assert.equal(ep.confirmLoginSurface(),false);
  f.visible=true;f.status=1;
  f.replies.push(Buffer.alloc(12137,1));
  t.mock.timers.tick(25);
  assert.equal(f.ready,1);
  assert.equal(f.socket.writes[0].length,12137);
  assert.equal(ep.loginInput(1,1,2,0,0),-1);
  assert.equal(ep.confirmLoginSurface(),true);
  assert.equal(ep.loginInput(1,1,2,0,0),1);
  f.locked=false;f.visible=false;
  assert.equal(ep.loginInput(1,1,2,0,0),-1);
  ep.stop();
  assert.equal(ep.loginInput(1,1,2,0,0),-1);
  assert.ok(!f.calls.some(name=>desktopCalls.includes(name)));
});

test('Windows only advertises login with the complete isolated viewer ABI and a live window',t=>{
  for (const missing of ['ur_win_open_login_viewer','ur_win_login_receive','ur_win_login_feedback',
    'ur_login_visible','ur_win_login_can_control','ur_win_login_layout_pending','ur_open_direct_viewer']) {
    const f=fixture(t,{missing});
    assert.equal(f.native.loginViewer,false,missing);
    assert.throws(()=>f.launch(),{message:tr('main.nativeVideo.noIsolatedLogin')});
    assert.deepEqual(f.calls,[]);
  }
  for (const win of [null,{getNativeWindowHandle:()=>Buffer.alloc(8)},
    {getNativeWindowHandle:()=>Buffer.alloc(8,1),isDestroyed:()=>true}]) {
    const f=fixture(t,{win});
    assert.equal(f.native.loginViewer,false);
    assert.throws(()=>f.launch());
    assert.deepEqual(f.calls,[]);
  }
});

test('Windows login rejects desktop features, hosting and invalid TLS before opening a surface',t=>{
  const f=fixture(t);
  assert.equal(f.native.loginViewer,true);
  for (const o of [{role:'host'},{authentication:false},{authentication:1},{directPort:12345},
    {audio:true},{hdr:true},{localCursor:true},{trialMode:0},{encoderSlots:2},{latestFrame:true},
    {socket:null},{socket:{encrypted:true}},{socket:new EventEmitter()}]) assert.throws(()=>f.launch(o));
  for (const patch of [{fps:60},{kbps:60000},{codec:'H264'},{width:1922},{height:1082},{height:539},
    {width:1},{width:NaN}]) assert.throws(()=>f.launch({format:{...format,...patch}}));
  for (const props of [{connecting:true},{destroyed:true},{encrypted:false},{readable:false},{writable:false},
    {alpnProtocol:'uni-remote/1'},{getProtocol:()=> 'TLSv1.2'},{isSessionReused:()=>true}]) {
    assert.throws(()=>f.launch({socket:Object.assign(mockSocket(),props)}));
  }
  const bad={proof:Buffer.alloc(32,1),rawKey:Buffer.alloc(97,1)};
  assert.throws(()=>f.launch({directTls:bad}));
  assert.deepEqual(bad.proof,Buffer.alloc(32));
  assert.deepEqual(bad.rawKey,Buffer.alloc(97));
  assert.deepEqual(f.calls,[]);
});

test('Windows login separates visible preview and control, rejects overlays and suppresses diagnostics',t=>{
  t.mock.timers.enable({apis:['setInterval']});
  const f=fixture(t);
  const ep=f.launch();
  assert.deepEqual(f.opened,[hwnd,1920,1080]);
  assert.deepEqual(f.calls,['ur_win_open_login_viewer','ur_start']);
  assert.equal(ep.loginCanControl(),false);
  f.status=1;
  t.mock.timers.tick(21);
  assert.equal(f.ready,0);
  f.visible=true;
  t.mock.timers.tick(21);
  assert.equal(f.ready,1);
  assert.equal(ep.loginVisible(),true);
  assert.equal(ep.loginCanControl(),false);
  const area=[0,50,1080,720,0,0,0,0];
  for (const invalid of [[...area,0,0,0,0],[0,0,...area.slice(2)],
    [...area.slice(0,4),1,1,64,64]]) ep.layout(invalid,true);
  assert.equal(f.layout,undefined);
  ep.layout(area);
  assert.deepEqual(f.layout,area);
  f.control=true;
  assert.equal(ep.loginCanControl(),true);
  f.redrawing=true;
  assert.equal(ep.loginLayoutPending(),true);
  f.redrawing=false;
  assert.equal(ep.loginLayoutPending(),false);
  f.visible=false;
  assert.equal(ep.loginCanControl(),false);
  f.visible=true;f.controlError=true;
  assert.equal(ep.loginCanControl(),false);
  assert.equal(ep.input(1),0);
  assert.equal(ep.setAudio(true),false);
  assert.equal(ep.hudOverlay(null),false);
  ep.sync(false);
  t.mock.timers.tick(1500);
  assert.equal(f.ready,1);
  assert.ok(!f.calls.some(name=>desktopCalls.includes(name)));
  ep.stop();ep.stop();
  assert.equal(ep.loginVisible(),false);
  assert.equal(ep.loginCanControl(),false);
  assert.equal(f.socket.destroyed,true);
  assert.deepEqual(f.socket.eventNames(),[]);
  assert.equal(f.calls.filter(name=>name==='ur_close').length,1);
  const count=f.calls.length;
  t.mock.timers.tick(100);
  assert.equal(f.calls.length,count);
  assert.deepEqual(f.errors,[]);
});

test('Windows login preserves exact byte order under partial TLS chunks and both directions of backpressure',t=>{
  t.mock.timers.enable({apis:['setInterval']});
  const f=fixture(t);
  const ep=f.launch();
  const source=Buffer.concat([Buffer.alloc(65536,11),Buffer.alloc(65536,22),Buffer.alloc(33,44)]);
  let attempts=0;
  f.receive=(bytes,n)=>{
    assert.ok(n<=65536 && n===bytes.length);
    if (++attempts===2) return 0;
    f.received.push(Buffer.from(bytes));
    return n;
  };
  const chunk=Buffer.from(source);
  f.socket.emit('data',chunk);
  assert.equal(f.socket.paused,true);
  assert.equal(f.received.length,1);
  f.socket.block=true;
  f.replies.push(Buffer.alloc(72,1),Buffer.alloc(144,2));
  t.mock.timers.tick(25);
  assert.equal(f.socket.paused,false);
  assert.deepEqual(Buffer.concat(f.received),source);
  assert.ok(chunk.every(n=>n===0));
  assert.deepEqual(f.socket.writes,[Buffer.alloc(72,1)]);
  f.socket.block=false;f.socket.emit('drain');
  t.mock.timers.tick(5);
  assert.deepEqual(f.socket.writes,[Buffer.alloc(72,1),Buffer.alloc(144,2)]);
  assert.deepEqual(f.errors,[]);
  ep.stop();
});

test('a failed login feed or terminal status closes exactly once without leaking retained chunks',t=>{
  t.mock.timers.enable({apis:['setInterval']});
  for (const reason of ['end','error','close','short','oversize','throw','negative','feedback','badStatus','decoder','blank']) {
    const f=fixture(t);
    f.receive=()=>{if(reason==='throw')throw Error('private native failure');return reason==='short'?4:0;};
    const ep=f.launch();
    const first=Buffer.alloc(47,5);
    f.socket.emit('data',first);
    if (reason==='oversize') f.socket.emit('data',Buffer.alloc(262145));
    if (['end','error','close'].includes(reason)) f.socket.emit(reason,Error('private network failure'));
    if (reason==='negative' || reason==='decoder') f.feedback=()=>-1;
    if (reason==='feedback') f.feedback=()=>20;
    if (reason==='blank') f.status=-9;
    if (reason==='badStatus' || reason==='decoder') f.status=-4;
    t.mock.timers.tick(30);
    assert.equal(f.errors.length,1,reason);
    assert.doesNotMatch(f.errors[0].message,/private/);
    assert.equal(f.errors[0].nativeStatus,f.status===-4?-4:-9,reason);
    assert.equal(f.socket.destroyed,true);
    assert.ok(first.every(n=>n===0));
    assert.deepEqual(f.socket.eventNames(),[]);
    ep.stop();
    assert.equal(f.calls.filter(name=>name==='ur_close').length,1);
  }
  const f=fixture(t);
  f.startError=true;
  assert.throws(()=>f.launch());
  assert.equal(f.socket.destroyed,true);
  assert.deepEqual(f.calls,['ur_win_open_login_viewer','ur_start','ur_close']);
});

test('Windows bridge handles the TLS media proof boundary, frame bytes and feedback in memory',
  {timeout:6000},async t=>{
    const {private:key,cert}=await require('selfsigned').generate([{name:'commonName',value:'localhost'}],
      {keyType:'ec',curve:'P-256',algorithm:'sha256'});
    const [a,b]=duplexPair();
    const opts={key,cert,ca:cert,minVersion:'TLSv1.3',maxVersion:'TLSv1.3',ALPNProtocols:[VIDEO_ALPN]};
    const server=new tls.TLSSocket(a,{...opts,isServer:true,requestCert:true});
    const client=tls.connect({...opts,socket:b,servername:'localhost'});
    t.after(()=>{for(const s of [server,client,a,b]) s.destroy();});
    await Promise.all([once(server,'secure'),once(client,'secureConnect')]);
    const f=fixture(t,{stream:client});
    const sample=Buffer.alloc(530000,33);
    const ack=Buffer.alloc(72);ack.writeUInt32LE(0x31565255);ack.writeUInt32LE(2,4);ack.writeBigUInt64LE(1n,8);
    const reply=once(server,'data');
    let ep,used=0,blocked=false;
    f.receive=(bytes,n)=>{
      if (!blocked) {blocked=true;return 0;}
      assert.deepEqual(bytes,sample.subarray(used,used+n));
      used+=n;
      if (used===sample.length) f.replies.push(ack);
      return n;
    };
    // The proof acknowledgement and the first frame can arrive in one TLS read.
    const open=()=>{
      const ok=client.read(1);
      if (!ok) return;
      assert.equal(ok[0],1);
      client.off('readable',open);
      ep=f.launch();
    };
    client.on('readable',open);
    server.write(Buffer.concat([Buffer.from([1]),sample]));
    const [bytes]=await reply;
    assert.deepEqual(bytes,ack);
    assert.equal(used,sample.length);
    assert.deepEqual(f.errors,[]);
    ep.stop();
  });
