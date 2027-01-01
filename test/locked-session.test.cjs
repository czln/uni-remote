'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {setImmediate:drain,setTimeout:wait}=require('node:timers/promises');
const path=require('node:path');
const fs=require('node:fs');
const os=require('node:os');
const {makePairing}=require('../src/main/pairing.cjs');
const {Controller}=require('../src/main/session.cjs');
const {LOGIN_FRAME_UNAVAILABLE}=require('../src/main/native-video.cjs');

// Exercise only the state machine. pairing.test.cjs covers the real TLS
// assertions behind these link attributes. No desktop, input API or login.
const host='127.0.0.1',port=49762,peerId='a'.repeat(64);
const desktop={width:3840,height:2160,fps:120,virtual:true};
const login={width:1920,height:1080,fps:30};
const authStart={type:'start',settings:login,video:'metal',authentication:true,stats:false};
const independentAuthStart={...authStart,loginDisplay:true,loginMode:8};
const desktopMode={width:3840,height:2160,fps:120};
const authReady={type:'videoReady',authentication:true,format:{...login,kbps:40000,codec:'H265'}};
const event={type:'move',x:.3,y:.5};

function channel(flags={}) {
  const link=Object.assign(new EventEmitter(),{
    loginRequired:true,lockScreen:true,trustedReconnect:true,nativeVideo:true,independentDisplay:true,
    peerId,peer:{id:peerId,name:'测试设备',platform:'darwin'},ready:false,sent:[],opens:0,
    authorize() { this.ready=true; this.emit('ready'); },
    send(data) { assert.equal(this.ready,true); this.sent.push(data); return true; },
    receive(data) { this.emit('message',data); },
    openVideo(use) { this.opens++; use({}); return true; },
    close(reason='closed') {
      if (this.closed) return;
      this.closed=true;
      this.ready=false;
      this.emit('close',reason);
    },
  },flags);
  return link;
}

function fixture(t,role='viewer',flags={},request=desktop,manualLoginConfirmation=false) {
  const link=channel(flags);
  const state={enabled:true,devices:[],session:null};
  const f={link,state,pins:[{id:peerId}],dials:[],events:[],prepared:[],ends:[],phases:[],inputs:0,releases:0,
    stops:0,marks:0,available:true,
    source:{
      display:{id:9,bounds:{width:1920,height:1080},scaleFactor:2,displayFrequency:120},
      input:{handle(){f.inputs++;return true;},releaseAll(){f.releases++;return true;}},
    },
    command(action,payload) {this.c.command(state.session?.id,action,payload);},
    get phase(){return state.session?.phase;},
  };
  f.c=new Controller({
    state,manualLoginConfirmation,update(){f.phases.push(state.session?.phase);},onPair(){},
    onEnd(...args){f.ends.push(args);},isLocal:ip=>ip===host,canResume:()=>f.available,
    pairing:{trusted:()=>f.pins,dial(args){
      const next=f.dials.length===0?link:channel({loginRequired:false});
      f.dials.push({args,link:next});return next;
    }},
    prepare(...args){f.prepared.push(args);return f.source;},
    emit(type,body){f.events.push({type,body});},
    native(opts){f.video=opts;return {loginVisible:()=>true,stop(){f.stops++;},input(){f.marks++;return 1;}};},
  });
  t.after(()=>f.c.stop());
  if (role==='host') f.c.incoming(link,host);
  else f.c.connect(host,port,request);
  link.authorize();
  return f;
}

function viewingLogin(t,flags={}) {
  const f=fixture(t,'viewer',flags);
  f.command('openLogin');
  f.link.receive(authReady);
  f.video.onReady();
  assert.equal(f.phase,'streaming');
  return f;
}

test('Mac fullscreen preview never replays a confirmation or authorizes input while hidden',t=>{
  const f=fixture(t,'viewer',{},desktop,true);
  f.state.platform='darwin';
  f.command('openLogin');
  f.link.receive(authReady);
  f.video.onReady();
  let visible=false;
  f.c.active.video.loginVisible=()=>visible;
  f.c.active.video.loginLayoutPending=()=>!visible;
  f.command('confirmLoginSurface',null);
  assert.equal(f.state.session.loginControl,false);
  visible=true;
  f.command('input',event);
  assert.deepEqual(f.link.sent,[independentAuthStart]);
  f.command('confirmLoginSurface',null);
  assert.equal(f.state.session.loginControl,true);
  visible=false;
  f.command('input',event);
  assert.deepEqual(f.link.sent.at(-1),{type:'input',event:{type:'reset'}});
  f.pins.length=0;
  f.command('input',event);
  assert.equal(f.phase,undefined);
  assert.equal(f.link.sent.length,3);
});

test('a Mac login layout pause fails closed if releasing held input fails',t=>{
  for (const send of [()=>false,()=>{throw Error('send failed');}]) {
    const f=viewingLogin(t);
    f.state.platform='darwin';
    f.c.active.video.loginVisible=()=>false;
    f.c.active.video.loginLayoutPending=()=>true;
    f.link.send=send;
    f.command('input',event);
    assert.equal(f.phase,undefined);
    assert.equal(f.stops,1);
    assert.match(f.state.error,/按键|键鼠|输入/);
  }
});

test('a visible notice preserves normal login input and requires independent desktop confirmation',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const mediaFirst of [false,true]) {
    const f=fixture(t,'viewer',{firstLogin:true},desktop,true);
    f.command('openLogin');
    f.link.receive({...authReady,systemNotice:true});
    f.video.onReady();
    assert.equal(f.state.session.systemNotice,true);
    assert.equal(f.state.session.loginControl,false);
    f.command('input',event);
    assert.deepEqual(f.link.sent,[independentAuthStart]);
    f.command('confirmLoginSurface',null);
    assert.equal(f.state.session.loginControl,true);
    const inputs=[event,...[true,false].map(down=>({type:'button',button:0,down,x:.5,y:.9})),
      ...[true,false].map(down=>({type:'key',code:'Tab',down}))];
    for (const input of inputs) f.command('input',input);
    assert.deepEqual(f.link.sent.slice(1),[{type:'watching',loginControl:true},
      ...inputs.map(event=>({type:'input',event}))]);
    if (mediaFirst) {
      f.link.emit('loginMediaEnded');
      assert.equal(f.phase,'handoff');
      assert.ok(!f.link.sent.some(e=>e.type==='consoleConfirmed'));
    }
    f.link.receive({type:'consoleReady'});
    assert.ok(f.link.sent.some(e=>e.type==='consoleConfirmed'));
    assert.equal(f.dials.length,1);
    f.c.stop();
  }
});

test('a notice cannot be announced by an ordinary locked session or an unconfirmed client',t=>{
  for (const [firstLogin,manual,flag] of [[false,true,true],[true,false,true],[true,true,1]]) {
    const f=fixture(t,'viewer',{firstLogin},desktop,manual);
    f.command('openLogin');
    f.link.receive({...authReady,systemNotice:flag});
    assert.equal(f.state.session,null);
    assert.equal(f.link.opens,0);
  }
});

test('only the current viewer can open the system login surface, with no early video or diagnostics',t=>{
  const f=fixture(t);
  assert.equal(f.phase,'login');
  const id=f.state.session.id;
  f.c.command('stale','openLogin');
  f.command('approve',true);
  f.command('watching');
  f.command('input',event);
  f.link.emit('latency',5);
  assert.deepEqual(f.link.sent,[]);
  assert.deepEqual(f.events,[]);
  assert.equal(f.link.opens,0);
  f.command('openLogin');
  f.command('openLogin');
  assert.equal(f.phase,'negotiating');
  assert.deepEqual(f.link.sent,[independentAuthStart]);
  assert.equal(f.events.length,1);
  assert.deepEqual(f.events[0],{type:'begin',body:{id,role:'viewer',settings:login,native:true,authentication:true}});
  f.link.receive(authReady);
  assert.equal(f.video.authentication,true);
  f.command('input',event);
  assert.deepEqual(f.link.sent,[independentAuthStart]);
  f.video.onReady();
  f.command('input',event);
  assert.deepEqual(f.link.sent.slice(1),[{type:'watching'},{type:'input',event}]);
  f.link.emit('latency',10);
  f.link.receive({type:'hostStats',sample:{encodeFps:60}});
  f.video.onSample({presentFps:55,transport:'metal'});
  assert.equal(f.marks,0);
  assert.deepEqual(f.events.map(e=>e.type),['begin']);
});

test('a login viewer must prove a visible presented frame before watching or forwarding input',t=>{
  for (const visible of [undefined,()=>false,()=>1,()=>{throw Error('internal');}]) {
    const f=fixture(t);
    f.command('openLogin');
    f.link.receive(authReady);
    f.c.active.video.loginVisible=visible;
    f.video.onReady();
    f.command('input',event);
    assert.equal(f.phase,undefined);
    assert.equal(f.state.error,LOGIN_FRAME_UNAVAILABLE);
    assert.deepEqual(f.link.sent,[independentAuthStart]);
    assert.equal(f.stops,1);
  }
});

test('initial blank errors stay local even if a late media close or deadline follows',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const finish of [
    f=>f.video.onError(Error(LOGIN_FRAME_UNAVAILABLE)),
    f=>f.link.emit('loginMediaEnded'),
    ()=>t.mock.timers.tick(25000)
  ]) {
    const f=fixture(t);
    f.command('openLogin');
    f.link.receive(authReady);
    finish(f);
    f.link.emit('loginMediaEnded');
    f.video.onError(Error('internal'));
    f.video.onReady();
    assert.equal(f.phase,undefined);
    assert.equal(f.state.error,LOGIN_FRAME_UNAVAILABLE);
    assert.deepEqual(f.link.sent,[independentAuthStart]);
    assert.equal(f.stops,1);
  }
});

test('a blank login disables all input, resets first, and does not authorize a desktop',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const lose of [
    f=>f.video.onError(Error(LOGIN_FRAME_UNAVAILABLE)),
    f=>{f.c.active.video.loginBlank=()=>true;f.link.emit('loginMediaEnded');},
    f=>{f.c.active.video.loginVisible=()=>false;f.command('input',event);},
    f=>{f.c.active.video.loginVisible=()=>{throw Error('internal');};f.command('input',{type:'key',down:true,code:'Digit2'});}
  ]) {
    const f=viewingLogin(t);
    const id=f.state.session.id;
    f.command('input',{type:'key',code:'ShiftLeft',down:true});
    f.command('input',{type:'button',x:.2,y:.4,down:true,button:0});
    const before=f.link.sent.length;
    const send=f.link.send;
    f.link.send=function(payload){assert.equal(f.stops,0);return send.call(this,payload);};
    lose(f);
    f.command('input',event);
    f.c.command(id,'input',{type:'key',code:'ShiftLeft',down:false});
    f.video.onReady();
    f.video.onError(Error(LOGIN_FRAME_UNAVAILABLE));
    assert.equal(f.phase,'handoff');
    assert.deepEqual(f.link.sent.slice(before),[{type:'input',event:{type:'reset'}}]);
    assert.equal(f.stops,1);
    assert.equal(f.marks,0);
    t.mock.timers.tick(8000);
    assert.equal(f.phase,'handoff');
    f.link.close('lost preview');
    assert.equal(f.phase,undefined);
    assert.equal(f.state.error,LOGIN_FRAME_UNAVAILABLE);
    assert.equal(f.dials.length,1);
  }
});

test('control closure cannot overwrite a native black-frame error or leave a partial reset active',t=>{
  const close=viewingLogin(t);
  close.c.active.video.loginBlank=()=>true;
  close.link.close('generic closure');
  assert.equal(close.state.error,LOGIN_FRAME_UNAVAILABLE);
  for (const reject of [()=>false,()=>{throw Error('reset failed');}]) {
    const f=viewingLogin(t);
    f.link.send=reject;
    f.video.onError(Error(LOGIN_FRAME_UNAVAILABLE));
    assert.equal(f.phase,undefined);
    assert.equal(f.state.error,LOGIN_FRAME_UNAVAILABLE);
    assert.equal(f.stops,1);
    assert.equal(f.dials.length,1);
  }
});

test('a blank viewer releases held host keys before host media teardown, retrying a failed reset',async t=>{
  for (const failReset of [false,true]) {
    const source=fixture(t,'host');
    const viewer=viewingLogin(t);
    const held=new Set();
    let attempts=0;
    function release() {
      assert.equal(source.stops,0);
      attempts++;
      if (failReset && attempts===1) return false;
      held.clear();
      return true;
    }
    source.source.input={
      releaseAll:release,
      handle(event) {
        if (event.type==='reset') return release();
        assert(event.down);
        held.add(event.type);
        return true;
      }
    };
    source.link.receive(authStart);
    await drain();
    source.video.onReady();
    source.link.receive({type:'watching'});
    viewer.link.send=packet=>{source.link.receive(packet);return true;};
    viewer.command('input',{type:'key',code:'ShiftLeft',down:true});
    viewer.command('input',{type:'button',button:0,down:true,x:.5,y:.5});
    assert.equal(held.size,2);
    viewer.video.onError(Error(LOGIN_FRAME_UNAVAILABLE));
    assert.equal(held.size,0);
    assert.equal(attempts,failReset?2:1);
    source.link.emit('loginMediaEnded');
    assert.equal(source.stops,1);
  }
});

test('focus reset has no renderer fields and a confirmed transition after a blank uses fresh TLS',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const firstLogin of [false,true]) {
    const f=viewingLogin(t,{firstLogin});
    const old=f.state.session.id;
    f.c.active.video.loginVisible=()=>false;
    f.command('input',{type:'reset',extra:'ignored'});
    assert.equal(f.phase,'streaming');
    assert.deepEqual(f.link.sent.at(-1),{type:'input',event:{type:'reset'}});
    f.video.onError(Error(LOGIN_FRAME_UNAVAILABLE));
    assert.equal(f.phase,'handoff');
    t.mock.timers.tick(250);
    assert.equal(f.dials.length,1);
    f.link.receive({type:'consoleReady'});
    assert.deepEqual(f.link.sent.at(-1),{type:'consoleConfirmed'});
    t.mock.timers.tick(450);
    assert.equal(f.dials.length,2);
    const next=f.dials[1].link;
    next.authorize();
    f.c.command(old,'input',event);
    f.video.onError(Error(LOGIN_FRAME_UNAVAILABLE));
    assert.equal(f.phase,'negotiating');
    assert.equal(next.sent.length,1);
    assert.equal(next.sent[0].type,'start');
    assert.equal(next.sent[0].authentication,undefined);
  }
});

test('host login stream is distinct from the desktop, releases input and never sends stats',async t=>{
  const f=fixture(t,'host');
  f.command('openLogin');
  assert.equal(f.phase,'login');
  assert.deepEqual(f.prepared,[]);
  assert.equal(f.link.opens,0);
  f.link.receive({...authStart,stats:true});
  await drain();
  assert.deepEqual(f.prepared,[[true,login,true,false,undefined]]);
  assert.equal(f.video.authentication,true);
  assert.deepEqual(f.link.sent,[authReady]);
  f.link.receive({type:'watching'});
  f.link.receive({type:'input',event});
  assert.equal(f.inputs,0);
  f.video.onReady();
  f.link.receive({type:'input',event,mark:9});
  assert.equal(f.inputs,1);
  assert.equal(f.marks,0);
  f.video.onSample({captureFps:30});
  f.command('hostStats',{encodeFps:30});
  assert.deepEqual(f.link.sent,[authReady]);
  f.c.consoleReady();
  assert.deepEqual(f.link.sent.at(-1),{type:'consoleReady'});
  assert.equal(f.phase,'handoff');
  f.link.receive({type:'consoleConfirmed'});
  assert.equal(f.releases,1);
  assert.equal(f.stops,1);
  assert.equal(f.state.session,null);
  f.link.receive({type:'input',event});
  assert.equal(f.inputs,1);
});

test('host rejects input from a watching peer when its own login surface is no longer visible',async t=>{
  for (const visible of [()=>false,undefined,()=>{throw Error('native unavailable');}]) {
    const f=fixture(t,'host');
    f.link.receive(authStart);
    await drain();
    f.link.receive({type:'watching'});
    f.video.onReady();
    assert.equal(f.phase,'streaming');
    f.link.receive({type:'input',event});
    assert.equal(f.inputs,1);
    f.c.active.video.loginVisible=visible;
    f.link.receive({type:'input',event});
    assert.equal(f.phase,'handoff');
    assert.equal(f.inputs,1);
    assert.equal(f.releases,1);
    f.link.receive({type:'input',event});
    assert.equal(f.inputs,1);
  }
});

test('login cannot be forged or downgraded to another mode',async t=>{
  for (const role of ['viewer','host']) {
    for (const flag of ['trustedReconnect','lockScreen','nativeVideo']) {
      const f=fixture(t,role,{[flag]:false});
      assert.equal(f.state.session,null);
      assert.deepEqual(f.prepared,[]);
      assert.equal(f.link.opens,0);
    }
  }
  for (const [flags,msg] of [
    [{},{...authStart,authentication:false}],
    [{},{...authStart,video:undefined}],
    [{},{...authStart,settings:desktop}],
    [{},{...authStart,settings:{...login,virtual:true}}],
    [{loginRequired:false},authStart],
  ]) {
    const f=fixture(t,'host',flags);
    f.link.receive(msg);
    await drain();
    assert.equal(f.state.session,null);
    assert.deepEqual(f.prepared,[]);
    assert.equal(f.link.opens,0);
  }
  for (const msg of [authReady,{...authReady,authentication:false},{...authReady,virtual:true}]) {
    const f=fixture(t);
    if (msg!==authReady) f.command('openLogin');
    f.link.receive(msg);
    assert.equal(f.state.session,null);
    assert.equal(f.link.opens,0);
  }
});

test('cancellation while preparing login cannot attach video to a new connection',async t=>{
  const f=fixture(t,'host');
  let resume;
  const pending=new Promise(resolve=>{resume=resolve;});
  const source=f.source;
  f.source=pending;
  f.link.receive(authStart);
  await drain();
  assert.equal(f.prepared.length,1);
  f.c.stop();
  const next=channel();
  f.c.incoming(next,host);
  next.authorize();
  resume(source);
  await drain();
  assert.equal(f.link.opens,0);
  assert.equal(next.opens,0);
  assert.equal(f.phase,'login');
  assert.deepEqual(next.sent,[]);
});

test('unlock discards login state, then dials the same pin with the requested desktop format',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=viewingLogin(t);
  const stale=f.state.session.id;
  f.link.receive({type:'consoleReady'});
  assert.equal(f.phase,'handoff');
  assert.equal(f.state.session.authentication,true);
  assert.equal(f.state.session.loginDeadlineMs,undefined);
  assert.equal(f.state.session.video,undefined);
  assert.deepEqual(f.ends,[['viewer',{resuming:true}]]);
  assert.equal(f.stops,1);
  t.mock.timers.tick(500);
  assert.equal(f.dials.length,2);
  assert.equal(f.phase,'handoff');
  assert.equal(f.state.session.authentication,true);
  assert.equal(f.state.session.peer.id,peerId);
  assert.deepEqual(f.dials[1].link.sent,[]);
  const next=f.dials[1];
  assert.deepEqual(next.args,{host,port,expectedId:peerId});
  next.link.authorize();
  assert.notEqual(f.state.session.id,stale);
  assert.equal(f.phase,'negotiating');
  assert.equal(f.state.session.authentication,undefined);
  assert.equal(f.phases.includes(undefined),false);
  assert.equal(f.c.pendingResume,null);
  f.c.command(stale,'input',event);
  f.c.cancel(stale);
  assert.deepEqual(next.link.sent,[{type:'start',video:'metal',settings:desktop,stats:true}]);
  assert.equal(next.link.ready,true);
  f.c.stop();
  assert.deepEqual(f.ends,[['viewer',{resuming:true}],['viewer']]);
});

test('revocation, cancellation or an unavailable viewer suppress any automatic reconnect',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const cancel of [f=>{f.pins=[];},f=>f.c.stop(),f=>{f.available=false;}]) {
    const f=viewingLogin(t);
    f.link.receive({type:'consoleReady'});
    cancel(f);
    t.mock.timers.tick(500);
    assert.equal(f.dials.length,1);
    assert.equal(f.state.session,null);
  }
  const f=fixture(t);
  f.link.receive({type:'consoleReady'});
  t.mock.timers.tick(500);
  assert.equal(f.dials.length,1);
  assert.equal(f.state.session,null);
});

test('automatic reconnect refuses new pairing, different peer, lost trust, re-lock and fallback',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const changes of [null,{peerId:'b'.repeat(64)},{trustedReconnect:false},{loginRequired:true},{nativeVideo:false}]) {
    const f=viewingLogin(t);
    f.link.receive({type:'consoleReady'});
    t.mock.timers.tick(500);
    const next=f.dials[1].link;
    if (changes) {
      Object.assign(next,changes);
      next.authorize();
    } else next.emit('pair',{peer:next.peer,code:'00000000'});
    assert.equal(f.state.session,null);
    assert.equal(next.closed,true);
    assert.equal(next.opens,0);
    assert.deepEqual(next.sent,[]);
  }
});

test('operator time alone never grants input or expires a healthy login',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=fixture(t);
  assert.ok(Number.isSafeInteger(f.state.session.loginStartedMs));
  assert.equal(f.state.session.loginDeadlineMs,undefined);
  t.mock.timers.tick(600001);
  assert.equal(f.phase,'login');
  assert.deepEqual(f.link.sent,[]);
  assert.equal(f.link.opens,0);
  f.c.cancel(f.state.session.id);
  assert.equal(f.state.session,null);
});

test('independent primary must be negotiated and verified with exact dimensions and rate',async t=>{
  const unsupported=fixture(t,'viewer',{loginRequired:false,independentDisplay:false});
  assert.equal(unsupported.state.session,null);
  assert.deepEqual(unsupported.link.sent,[]);
  const format={width:3840,height:2160,fps:120,kbps:100000,codec:'H265'};
  const ready={type:'videoReady',virtual:true,format};
  for (const msg of [{...ready,virtual:false},{...ready,format:{...format,fps:60}},
      {...ready,format:{...format,width:1920,height:1080}},{...ready,authentication:true}]) {
    const f=fixture(t,'viewer',{loginRequired:false});
    f.link.receive(msg);
    assert.equal(f.state.session,null);
    assert.equal(f.link.opens,0);
  }
  for (const negotiated of [false,true]) {
    const f=fixture(t,'host',{loginRequired:false,independentDisplay:negotiated});
    f.link.receive({type:'start',settings:desktop,video:'metal'});
    await drain();
    assert.equal(f.state.session,null);
    assert.equal(f.prepared.length,Number(negotiated));
    assert.equal(f.link.opens,0);
  }
  const f=fixture(t,'host',{loginRequired:false});
  f.source.virtual=true;
  f.link.receive({type:'start',settings:desktop,video:'metal'});
  await drain();
  assert.deepEqual(f.link.sent,[ready]);
  assert.equal(f.video.authentication,false);
  assert.equal(f.state.session.video.virtual,true);
});

// Real loopback TLS, temporary identities and mock endpoints at both media
// boundaries. In particular, the login socket must close before a new one
// is authorized, even when the old media and control sockets close together.
for (const manualLoginConfirmation of [false,true]) test(
  'a paired Mac re-establishes a fresh TLS desktop after unlock, manual confirmation='+manualLoginConfirmation,
  {timeout:9000}, async t=>{
  const {macDisplayRoute}=require('../src/main/mac-display-route.cjs');
  let physical=2,confirmed=0;
  const selected=[];
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'uni-locked-'));
  const sides=[];
  let server,locked=false;
  t.after(async()=>{
    for (const side of sides) side.controller.stop();
    if (server) await new Promise(resolve=>server.close(resolve));
    fs.rmSync(dir,{recursive:true,force:true});
  });
  async function endpoint(name) {
    const pairing=await makePairing({dir:path.join(dir,name),name,platform:'darwin',
      timeoutMs:3000,nativeVideo:true,lockScreen:true,independentDisplay:true,displayHints:true});
    const side={state:{platform:'darwin',devices:[],enabled:true},modes:[],opens:0,stops:0,pairing};
    side.controller=new Controller({
      state:side.state,pairing,manualLoginConfirmation,update(){},emit(){},onEnd(){},onPair(){},isLocal:ip=>ip===host,
      inspectDisplays:async()=>[{width:3840,height:2160,hz:60},{width:2560,height:1600,hz:120}],
      async prepare(native,settings,authentication,mayCreateLoginDisplay,loginMode) {
        const route=await macDisplayRoute({machine:{physicalState:()=>physical},alive:()=>locked===authentication,
          independent:authentication ? mayCreateLoginDisplay : !!settings.virtual});
        selected.push(authentication?'login':route);
        side.modes.push({native,settings,authentication,mayCreateLoginDisplay,loginMode});
        return {virtual:!!settings.virtual,
          display:{id:authentication?0:42,bounds:{width:1920,height:1080},scaleFactor:2,displayFrequency:120},
          input:{handle(){assert.fail('no input requested');},releaseAll(){return true;}}};
      },
      native(opts) {
        side.opens++;
        queueMicrotask(opts.onReady);
        return {loginVisible:()=>true,confirmLoginSurface(){confirmed++;return true;},stop(){side.stops++;}};
      },
    });
    sides.push(side);
    return side;
  }
  const a=await endpoint('viewer'),b=await endpoint('host');
  server=await b.pairing.listen({host,port:0,isLocked:()=>locked,allowAddress:ip=>ip===host,
    onSession:(s,ip)=>b.controller.incoming(s,ip)});
  const connect=()=>a.controller.connect(host,server.address().port,desktop);
  async function both(phase) {
    for (let i=0;i<300;i++) {
      if (sides.every(s=>s.state.session?.phase===phase)) return;
      await wait(5);
    }
    assert.fail('Expected '+phase+' states, saw '+sides.map(s=>s.state.session?.phase || s.state.error).join(', '));
  }
  connect();
  await both('pairing');
  for (const s of sides) s.controller.command(s.state.session.id,'approve',true);
  await both('streaming');
  a.controller.stop();
  await both(undefined);
  locked=true;
  connect();
  await both('login');
  assert.equal(b.modes.length,1);
  async function confirmVisible() {
    if (!manualLoginConfirmation) return both('streaming');
    for (let i=0;i<300 && a.state.session?.phase!=='streaming';i++) await wait(5);
    assert.equal(a.state.session.phase,'streaming');
    assert.equal(a.state.session.loginControl,false);
    assert.equal(b.state.session.phase,'negotiating');
    a.controller.command(a.state.session.id,'input',event);
    const count=confirmed;
    a.controller.command(a.state.session.id,'confirmLoginSurface',null);
    await both('streaming');
    assert.equal(confirmed,count+1);
    assert.ok(sides.every(s=>s.state.session.loginControl===true));
  }
  const loginId=a.state.session.id;
  a.controller.command(loginId,'openLogin');
  await confirmVisible();
  assert.equal(b.state.session.authentication,true);
  locked=false;
  b.controller.consoleReady();
  await both('streaming');
  assert.notEqual(a.state.session.id,loginId);
  assert.equal(a.controller.active.link.trustedReconnect,true);
  assert.equal(a.controller.active.link.peerId,b.pairing.id);
  assert.equal(a.controller.active.link.loginRequired,false);
  assert.deepEqual(b.modes.map(m=>m.authentication),[false,true,false]);
  assert.deepEqual(b.modes.map(m=>m.mayCreateLoginDisplay),[false,true,false]);
  assert.deepEqual(b.modes.map(m=>m.loginMode),[undefined,desktopMode,undefined]);
  assert.deepEqual(b.modes.map(m=>m.settings),[desktop,login,desktop]);
  for (const s of sides) {assert.equal(s.opens,3);assert.equal(s.stops,2);}
  // Repeat after a second lock with a display that is not in the host's
  // current inventory. A signed-in host still makes the final mode check.
  a.controller.stop();
  await both(undefined);
  locked=true;
  physical=1; // The next connection must re-evaluate attachment after unplug.
  a.controller.connect(host,server.address().port,{width:3520,height:1980,fps:120,virtual:true});
  await both('login');
  for (let i=0;i<100 && !a.state.session?.displayOptions;i++) await wait(5);
  assert.deepEqual(a.state.session.displayOptions?.alternatives?.map(r=>r.code),[4,7]);
  assert.equal(b.modes.length,3);
  assert.equal(b.state.session.displayOptions,undefined);
  a.controller.command(a.state.session.id,'openLogin',7);
  await confirmVisible();
  assert.equal(b.state.session.authentication,true);
  assert.deepEqual(b.modes.at(-1).loginMode,{width:3840,height:2160,fps:60});
  assert.deepEqual(b.modes.at(-1).settings,login);
  locked=false;
  b.controller.consoleReady();
  await both('streaming');
  assert.deepEqual(b.modes.at(-1).settings,{...desktop,fps:60});
  assert.deepEqual(b.modes.map(m=>m.authentication),[false,true,false,true,false]);
  assert.equal(b.state.session.displayOptions,undefined);
  assert.equal(a.state.session.displayOptions,undefined);
  assert.equal(a.controller.active.link.displayHints,false);
  assert.deepEqual(selected,['extension','login','extension','login','headless']);
  a.controller.stop();
  await both(undefined);
  locked=true;
  a.controller.connect(host,server.address().port,desktopMode);
  await both('login');
  a.controller.command(a.state.session.id,'openLogin');
  await both(undefined);
  assert.match(a.state.error,/未检测到物理显示器.*独立主屏/);
  assert.equal(b.opens,5); // No stream or input surface was opened on rejection.
});

test('loss of authentication media cannot create a desktop without confirmation',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=viewingLogin(t);
  f.link.emit('loginMediaEnded');
  assert.equal(f.phase,'handoff');
  assert.equal(f.stops,1);
  f.command('input',event);
  assert.equal(f.link.sent.at(-1).type,'watching');
  t.mock.timers.tick(80001);
  assert.equal(f.phase,'handoff');
  f.c.cancel(f.state.session.id);
  assert.equal(f.state.session,null);
  assert.equal(f.dials.length,1);
  assert.equal(f.stops,1);
});

test('media can end before the authenticated control message, and a late cancel stays scoped',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=viewingLogin(t);
  const previous=f.state.session.id;
  f.video.onError(Error('stream suspended'));
  assert.equal(f.phase,'handoff');
  f.link.receive({type:'consoleReady'});
  assert.equal(f.link.sent.at(-1).type,'consoleConfirmed');
  assert.equal(f.c.pendingResume,previous);
  f.c.cancel(previous);
  t.mock.timers.tick(600);
  assert.equal(f.dials.length,1);
  assert.equal(f.stops,1);
  const g=viewingLogin(t);
  g.link.emit('loginMediaEnded');
  g.link.receive({type:'consoleReady'});
  g.c.cancel(previous);
  t.mock.timers.tick(500);
  assert.equal(g.dials.length,2);
});

test('host stops input on the first transition signal even before control confirmation',async t=>{
  const f=fixture(t,'host');
  f.link.receive(authStart);
  await drain();
  f.video.onReady();
  f.link.receive({type:'watching'});
  f.link.emit('loginMediaEnded');
  f.link.receive({type:'input',event});
  f.c.consoleReady();
  f.c.consoleReady();
  assert.equal(f.phase,'handoff');
  assert.equal(f.releases,1);
  assert.equal(f.inputs,0);
  assert.equal(f.link.sent.filter(m=>m.type==='consoleReady').length,1);
  f.link.receive({type:'consoleConfirmed'});
  assert.equal(f.state.session,null);
  assert.equal(f.stops,1);
});

test('a login fallback is a separate capability, never a request for a virtual desktop',async t=>{
  const normal=fixture(t,'viewer',{},login);
  normal.command('openLogin');
  assert.deepEqual(normal.link.sent,[authStart]);
  const supported=fixture(t,'host');
  supported.link.receive(independentAuthStart);
  await drain();
  assert.deepEqual(supported.prepared,[[true,login,true,true,desktopMode]]);
  assert.deepEqual(supported.link.sent,[authReady]);
  assert.equal(supported.video.authentication,true);
  for (const msg of [
    {...authStart,loginDisplay:false},{...authStart,loginDisplay:'true'},
    {...authStart,loginDisplay:1},{...authStart,loginDisplay:null},
    {...independentAuthStart,settings:desktop},
    {...independentAuthStart,settings:{...login,virtual:true}},
  ]) {
    const f=fixture(t,'host');
    f.link.receive(msg);
    await drain();
    assert.equal(f.state.session,null);
    assert.equal(f.prepared.length,0);
    assert.equal(f.link.opens,0);
  }
  const desktopHost=fixture(t,'host',{loginRequired:false});
  desktopHost.link.receive({type:'start',settings:login,video:'metal',loginDisplay:true});
  const noOptIn=fixture(t,'host',{independentDisplay:false});
  noOptIn.link.receive(independentAuthStart);
  const old=fixture(t,'host',{independentDisplay:false});
  old.link.receive(authStart);
  await drain();
  assert.deepEqual(old.prepared,[[true,login,true,false,undefined]]);
  for (const f of [desktopHost,noOptIn]) {
    assert.equal(f.state.session,null);
    assert.deepEqual(f.prepared,[]);
  }
});

test('the ten login display modes follow the selected desktop, independently of the 1080p30 login stream',async t=>{
  const sizes=[[1920,1080],[2560,1600],[3024,1964],[3840,2160],[3520,1980]];
  for (const [index,[width,height]] of sizes.entries()) {
    for (const fps of [30,60,120]) {
      const request={width,height,fps,virtual:true};
      const mode={width,height,fps:fps===120?120:60};
      const loginMode=index*2+(fps===120?2:1);
      for (const firstLogin of [false,true]) {
        const viewer=fixture(t,'viewer',{firstLogin,near4k:index===4},request);
        viewer.command('openLogin');
        assert.deepEqual(viewer.link.sent,[{...authStart,loginDisplay:true,loginMode}]);
        assert.deepEqual(viewer.events[0].body,{
          id:viewer.state.session.id,role:'viewer',settings:login,native:true,authentication:true,
        });
        const receiver=fixture(t,'host');
        receiver.source.display={id:9,bounds:{width,height},scaleFactor:1,displayFrequency:mode.fps};
        receiver.link.receive(viewer.link.sent[0]);
        await drain();
        assert.deepEqual(receiver.prepared,[[true,login,true,true,mode]]);
        assert.equal(receiver.video.authentication,true);
        const {format}=receiver.video;
        assert.equal(format.fps,30);
        assert.ok(format.width<=1920 && format.height<=1080);
        assert.deepEqual(receiver.link.sent,[{type:'videoReady',authentication:true,format}]);
        viewer.link.receive(receiver.link.sent[0]);
        assert.equal(viewer.video.authentication,true);
        assert.deepEqual(viewer.video.format,format);
        viewer.c.stop();
        receiver.c.stop();
      }
    }
  }
  const legacy=fixture(t,'host');
  legacy.link.receive({...authStart,loginDisplay:true});
  await drain();
  assert.deepEqual(legacy.prepared,[[true,login,true,true,{width:1920,height:1080,fps:60}]]);
  assert.deepEqual(legacy.link.sent,[authReady]);
});

const near={width:3520,height:1980,fps:120};

test('near-4K is opt-in on native links, including hosts without independent display support',async t=>{
  const {quality}=require('../src/main/session.cjs');
  for (const fps of [30,60,120]) {
    const settings={...near,fps};
    assert.throws(()=>quality(settings,false),/仅支持原生视频链路/);
    assert.deepEqual(quality(settings,true),settings);
    const flags={loginRequired:false,independentDisplay:false};
    const viewer=fixture(t,'viewer',{...flags,near4k:true},settings);
    const host=fixture(t,'host',flags);
    const start={type:'start',settings,stats:true,video:'metal'};
    assert.deepEqual(viewer.link.sent,[start]);
    host.link.receive(start);
    await drain();
    const format={...settings,kbps:fps===120?100000:60000,codec:'H265'};
    assert.deepEqual(host.link.sent,[{type:'videoReady',format}]);
    viewer.link.receive(host.link.sent[0]);
    assert.deepEqual(viewer.video.format,format);
    assert.deepEqual(host.video.format,format);
    assert.equal(viewer.video.authentication,false);
    const fallback=fixture(t,'host',flags);
    fallback.link.receive({type:'start',settings});
    await drain();
    assert.equal(fallback.state.session,null);
    assert.equal(fallback.prepared.length,0);
    assert.equal(fallback.link.opens,0);
  }
  for (const bad of [{height:1983},{width:3842},{fps:119}])
    assert.throws(()=>quality({...near,...bad},true));
});

test('near-4K rejects legacy and compatibility peers before any login prompt or start',t=>{
  for (const loginRequired of [false,true]) {
    for (const flags of [{},{near4k:false},{near4k:1},{near4k:'true'},{near4k:true,nativeVideo:false}]) {
      const f=fixture(t,'viewer',{...flags,loginRequired},near);
      assert.equal(f.state.session,null);
      assert.equal(f.phases.includes('login'),false);
      assert.equal(f.link.opens,0);
      assert.deepEqual(f.link.sent,[]);
      if (flags.nativeVideo===false) assert.match(f.state.error,/原生视频链路/);
      else assert.match(f.state.error,/3520 × 1980/);
    }
  }
  for (const near4k of [undefined,true]) {
    const f=fixture(t,'viewer',{loginRequired:false,trustedReconnect:false,near4k,
      authorize(){ this.emit('pair',{code:'12345678',peer:this.peer}); }},near);
    assert.equal(f.phases.includes('pairing'),near4k===true);
    assert.deepEqual(f.link.sent,[]);
  }
  const f=fixture(t,'viewer',{near4k:true,firstLogin:true},near);
  assert.equal(f.phase,'login');
  f.link.near4k=false;
  f.command('openLogin');
  assert.equal(f.state.session,null);
  assert.deepEqual(f.link.sent,[]);
});

test('near-4K desktop handoff requires a fresh host offer and retains virtual mode',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const settings={...near,virtual:true};
  for (const firstLogin of [false,true]) {
    for (const near4k of [undefined,true]) {
      const f=fixture(t,'viewer',{near4k:true,firstLogin},settings);
      f.command('openLogin');
      assert.deepEqual(f.link.sent,[{...authStart,loginDisplay:true,loginMode:10}]);
      f.link.receive(authReady);
      f.video.onReady();
      f.link.receive({type:'consoleReady'});
      t.mock.timers.tick(500);
      const next=f.dials[1].link;
      next.near4k=near4k;
      next.authorize();
      if (near4k) {
        assert.deepEqual(next.sent,[{type:'start',video:'metal',settings,stats:true}]);
        assert.equal(f.phase,'negotiating');
        next.receive({type:'videoReady',virtual:true,format:{...near,fps:60,kbps:60000,codec:'H265'}});
      } else {
        assert.deepEqual(next.sent,[]);
        assert.match(f.state.error,/3520 × 1980/);
      }
      assert.equal(next.opens,0);
      assert.equal(f.state.session,null);
      assert.equal(f.c.pendingResume,null);
    }
  }
});

test('only the host may decode an explicitly opted-in, whitelisted login display mode',async t=>{
  const invalid=[0,11,-1,1.5,Number.MAX_SAFE_INTEGER,'1','9','10',true,false,null,[1],desktopMode];
  for (const [role,flags,msg] of [
    ...invalid.map(loginMode=>['host',{},{...independentAuthStart,loginMode}]),
    ['host',{},{...authStart,loginMode:1}],
    ['host',{},{...authStart,loginDisplay:false,loginMode:1}],
    ['host',{},{...authStart,settings:{...login,loginMode:1,loginDisplay:true}}],
    ['host',{},{...independentAuthStart,authentication:false}],
    ['host',{independentDisplay:false},independentAuthStart],
    ['host',{loginRequired:false},{type:'start',settings:desktop,video:'metal',loginMode:8,loginDisplay:true}],
    ['host',{},{type:'watching',loginMode:1,loginDisplay:true}],
    ['viewer',{},{...authReady,loginMode:1,loginDisplay:true}],
  ]) {
    const f=fixture(t,role,flags);
    if (role==='viewer') f.command('openLogin');
    f.link.receive(msg);
    await drain();
    assert.equal(f.state.session,null);
    assert.deepEqual(f.prepared,[]);
    assert.equal(f.link.opens,0);
  }
  const duplicate=fixture(t,'host');
  duplicate.link.receive(independentAuthStart);
  duplicate.link.receive({...independentAuthStart,loginMode:1});
  await drain();
  assert.equal(duplicate.state.session,null);
  assert.deepEqual(duplicate.prepared,[]);
  assert.equal(duplicate.link.opens,0);
});

test('both sides of pending handoff remain single-session and cancellable without input or telemetry',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const delay of [0,500]) {
    const f=viewingLogin(t),id=f.state.session.id;
    f.link.receive({type:'consoleReady'});
    t.mock.timers.tick(delay);
    assert.equal(f.phase,'handoff');
    assert.equal(f.c.pendingResume,id);
    assert.throws(()=>f.c.connect(host,port,desktop),/已有连接/);
    const incoming=channel();
    f.c.incoming(incoming,host);
    assert.equal(incoming.closed,true);
    const pending=f.dials.at(-1).link;
    const packets=pending.sent.length,events=f.events.length;
    f.command('openLogin');
    f.command('input',event);
    f.command('layout',[1,2,3,4]);
    f.link.emit('latency',7);
    f.video.onSample({presentFps:60});
    f.link.receive({type:'hostStats',sample:{encodeFps:60}});
    assert.equal(f.events.length,events);
    assert.equal(pending.sent.length,packets);
    f.c.cancel(id);
    t.mock.timers.tick(9000);
    assert.equal(f.dials.length,delay?2:1);
    assert.equal(f.state.session,null);
    assert.equal(f.c.active,null);
    assert.equal(f.c.pendingResume,null);
    assert.deepEqual(f.ends,[['viewer',{resuming:true}],['viewer']]);
    assert.equal(f.stops,1);
  }
});

test('a slow transition waits for a positive console signal and can be cancelled',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const delay of [6500,7800,91000]) {
    const f=viewingLogin(t);
    f.link.emit('loginMediaEnded');
    t.mock.timers.tick(delay);
    assert.equal(f.dials.length,1);
    f.link.receive({type:'consoleReady'});
    t.mock.timers.tick(450);
    assert.equal(f.dials.length,2);
    assert.equal(f.phase,'handoff');
    f.c.stop();
    assert.equal(f.c.active,null);
    assert.equal(f.c.pendingResume,null);
    assert.equal(f.dials.at(-1).link.closed,true);
  }
});

test('network change, trust revocation, sleep and dial failures leave no pending session',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const delay of [0,500]) {
    for (const change of [f=>{f.c.isLocal=()=>false;},f=>{f.pins=[];},f=>{f.available=false;},
        f=>{f.c.stop('本机已休眠');},f=>{f.c.canResume=()=>{throw Error('unavailable');};}]) {
      const f=viewingLogin(t);
      f.link.receive({type:'consoleReady'});
      t.mock.timers.tick(delay);
      change(f);
      if (delay && !f.dials[1].link.closed) f.dials[1].link.authorize();
      t.mock.timers.tick(500);
      assert.equal(f.state.session,null);
      assert.equal(f.c.active,null);
      assert.equal(f.c.pendingResume,null);
      assert.equal(f.dials.length,delay?2:1);
      assert.equal(f.ends.length,2);
      if (delay) assert.deepEqual(f.dials[1].link.sent,[]);
    }
  }
  const failed=viewingLogin(t);
  failed.c.pairing.dial=()=>{throw Error('dial failed');};
  failed.link.receive({type:'consoleReady'});
  t.mock.timers.tick(500);
  assert.equal(failed.state.session,null);
  assert.deepEqual(failed.ends,[['viewer',{resuming:true}],['viewer']]);
});

test('late redial and TLS callbacks recheck the current grant',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const delayed of ['redial','ready']) {
    const f=viewingLogin(t);
    let time=500;
    f.c.now=()=>time;
    f.link.receive({type:'consoleReady'});
    if (delayed==='ready') t.mock.timers.tick(500);
    time+=8001;
    f.pins=[];
    if (delayed==='redial') t.mock.timers.tick(500);
    else f.dials[1].link.authorize();
    assert.equal(f.state.session,null);
    assert.equal(f.c.active,null);
    assert.equal(f.c.pendingResume,null);
    assert.equal(f.dials.length,delayed==='redial'?1:2);
    if (delayed==='ready') assert.deepEqual(f.dials[1].link.sent,[]);
  }
});

function refuse(link) {
  link.peerId=undefined;
  link.connectionRefused=true;
  link.close('连接被拒绝');
}

test('only verified first login followed by consoleReady permits waiting for desktop startup',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=viewingLogin(t,{firstLogin:true});
  assert.equal(f.state.session.firstLogin,true);
  const id=f.state.session.id;
  f.link.emit('loginMediaEnded');
  t.mock.timers.tick(7600);
  assert.equal(f.dials.length,1);
  f.link.receive({type:'consoleReady'});
  t.mock.timers.tick(450);
  const attached=f.state.session.id;
  assert.notEqual(attached,id);
  for (const backoff of [900,1800,2000,2000,2000]) {
    const n=f.dials.length;
    const attempt=f.dials.at(-1);
    assert.deepEqual(attempt.args,{host,port,expectedId:peerId});
    assert.deepEqual(attempt.link.sent,[]);
    refuse(attempt.link);
    assert.equal(f.phase,'handoff');
    assert.equal(f.state.session.firstLogin,true);
    assert.equal(f.state.session.authentication,true);
    f.command('openLogin');
    f.command('input',event);
    f.video.onSample({presentFps:30});
    assert.equal(f.events.length,1);
    t.mock.timers.tick(backoff-1);
    assert.equal(f.dials.length,n);
    t.mock.timers.tick(1);
    assert.equal(f.dials.length,n+1);
    assert.equal(f.state.session.id,attached);
  }
  const desktopLink=f.dials.at(-1).link;
  desktopLink.authorize();
  assert.equal(f.phase,'negotiating');
  assert.equal(f.state.session.firstLogin,undefined);
  assert.equal(f.state.session.authentication,undefined);
  assert.equal(f.c.pendingResume,null);
  assert.deepEqual(desktopLink.sent,[{type:'start',settings:desktop,video:'metal',stats:true}]);
  assert.deepEqual(f.ends,[['viewer',{resuming:true}]]);
  assert.equal(f.stops,1);
  assert.equal(f.link.sent.filter(m=>m.type==='start').length,1);
  assert.equal(f.link.sent.filter(m=>m.type==='consoleConfirmed').length,1);
});

test('boot marker cannot be used by a viewer hello or outside explicit locked login',t=>{
  for (const [role,flags] of [['host',{}],['viewer',{loginRequired:false}],['viewer',{lockScreen:false}],
      ['viewer',{trustedReconnect:false}],['viewer',{nativeVideo:false}]]) {
    const f=fixture(t,role,{...flags,firstLogin:true});
    assert.equal(f.state.session,null);
    assert.deepEqual(f.link.sent,[]);
    assert.equal(f.link.opens,0);
  }
});

test('media loss, old login, cancelled sign-in and failed confirmation never start boot retries',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const lost=viewingLogin(t,{firstLogin:true});
  lost.link.emit('loginMediaEnded');
  t.mock.timers.tick(8000);
  assert.equal(lost.phase,'handoff');
  lost.c.stop();
  assert.equal(lost.state.session,null);
  assert.equal(lost.dials.length,1);
  for (const finish of [
    f=>f.link.close('disconnected'),
    f=>f.c.cancel(f.state.session.id),
    f=>{f.link.send=()=>false;f.link.receive({type:'consoleReady'});},
  ]) {
    const f=viewingLogin(t,{firstLogin:true});
    finish(f);
    t.mock.timers.tick(30001);
    assert.equal(f.dials.length,1);
    assert.equal(f.state.session,null);
  }
  const ordinary=viewingLogin(t);
  ordinary.link.receive({type:'consoleReady'});
  t.mock.timers.tick(450);
  refuse(ordinary.dials.at(-1).link);
  t.mock.timers.tick(900);
  assert.equal(ordinary.dials.length,3);
  ordinary.dials.at(-1).link.authorize();
  assert.equal(ordinary.phase,'negotiating');
  assert.equal(ordinary.state.session.authentication,undefined);
});

test('boot retries fail closed on unknown failure, policy refusal, certificate change or re-lock',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const abort of [
    link=>link.close('ECONNREFUSED'),
    link=>{link.peerId=undefined;link.close('对方拒绝');},
    link=>{link.connectionRefused=true;link.close('证书已交换');},
    link=>link.emit('pair',{peer:link.peer,code:'00000000'}),
    link=>{link.loginRequired=true;link.authorize();},
    link=>{link.peerId='b'.repeat(64);link.authorize();},
    link=>{link.trustedReconnect=false;link.authorize();},
    link=>{link.nativeVideo=false;link.authorize();},
  ]) {
    const f=viewingLogin(t,{firstLogin:true});
    f.link.receive({type:'consoleReady'});
    t.mock.timers.tick(450);
    const next=f.dials[1].link;
    abort(next);
    t.mock.timers.tick(31000);
    assert.equal(f.dials.length,2);
    assert.deepEqual(next.sent,[]);
    assert.equal(f.state.session,null);
  }
});

test('boot retry quiet periods recheck network, pin, viewer availability and cancellation',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const change of [
    f=>{f.state.addresses=['192.168.1.8'];},
    f=>{f.state.devices=[{id:peerId,host:'127.0.0.2',port}];},
    f=>{f.state.devices=[{id:'b'.repeat(64),host,port}];},
    f=>{f.pins=[];},
    f=>{f.available=false;},
    f=>f.c.cancel(f.state.session.id),
    f=>f.c.cancel(f.c.pendingResume),
  ]) {
    const f=viewingLogin(t,{firstLogin:true});
    f.link.receive({type:'consoleReady'});
    t.mock.timers.tick(450);
    refuse(f.dials[1].link);
    change(f);
    t.mock.timers.tick(900);
    assert.equal(f.dials.length,2);
    assert.equal(f.state.session,null);
    assert.equal(f.c.pendingResume,null);
    assert.deepEqual(f.ends,[['viewer',{resuming:true}],['viewer']]);
  }
});

test('desktop startup retries past 30 seconds, keeps the pin and obeys cancellation',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const firstLogin of [false,true]) {
    const f=viewingLogin(t,{firstLogin});
    const original=f.state.session.id;
    f.link.receive({type:'consoleReady'});
    for (let i=0;i<24;i++) {
      t.mock.timers.tick(Math.min(450*2**i,2000));
      assert.equal(f.dials.length,i+2);
      assert.equal(f.dials.at(-1).args.expectedId,peerId);
      refuse(f.dials.at(-1).link);
    }
    assert.equal(f.phase,'handoff');
    f.c.cancel(original);
    t.mock.timers.tick(10000);
    assert.equal(f.state.session,null);
    assert.equal(f.c.pendingResume,null);
    assert.equal(f.dials.length,25);
  }
});

test('a local pointer only changes a negotiated native desktop capture, never the system login surface',async t=>{
  const ready={type:'videoReady',virtual:true,format:{width:3840,height:2160,kbps:100000,fps:120,codec:'H265'}};
  for (const cursorMode of ['local','remote']) {
    const request={...desktop,cursorMode};
    const screen=fixture(t,'viewer',{loginRequired:false},request);
    assert.deepEqual(screen.link.sent[0].settings,request);
    screen.link.receive({...ready,cursorMode});
    assert.equal(screen.state.session.video.cursorMode,cursorMode);
    assert.equal(screen.video.localCursor,undefined);
    const initial=fixture(t,'viewer',{},request);
    initial.command('openLogin');
    assert.deepEqual(initial.link.sent,[independentAuthStart]);
    initial.link.receive({...authReady,cursorMode});
    assert.equal(initial.link.opens,0);
    assert.equal(initial.state.session,null);
    const signIn=fixture(t,'host');
    signIn.link.receive({...authStart,settings:{...login,cursorMode}});
    assert.equal(signIn.state.session,null);
    assert.equal(signIn.prepared.length,0);
    for (const capability of [true,false]) {
      const host=fixture(t,'host',{loginRequired:false});
      host.source.virtual=true;
      host.c.native.localCursor=capability;
      host.link.receive({type:'start',settings:request,video:'metal'});
      await drain();
      assert.equal(host.video.localCursor,capability && cursorMode==='local' ? true : undefined);
      assert.deepEqual(host.link.sent,[{...ready,...(capability?{cursorMode}:{})}]);
    }
  }
  const old=fixture(t,'viewer',{loginRequired:false},{...desktop,cursorMode:'local'});
  old.link.receive(ready);
  assert(old.state.session.video);
  assert.equal(old.state.session.video.cursorMode,undefined);
  const mismatch=fixture(t,'viewer',{loginRequired:false},{...desktop,cursorMode:'remote'});
  mismatch.link.receive({...ready,cursorMode:'local'});
  assert.equal(mismatch.link.opens,0);
  assert.equal(mismatch.state.session,null);
});

test('cursor preference rejects non-native quality and malformed values cannot start capture',async t=>{
  const {quality}=require('../src/main/session.cjs');
  assert.throws(()=>quality({...login,cursorMode:'local'},false),/仅支持原生视频链路/);
  for(const cursorMode of [false,'',null,'unexpected',{},1]) {
    assert.throws(()=>quality({...login,cursorMode},true));
    const f=fixture(t,'host',{loginRequired:false});
    f.link.receive({type:'start',settings:{...desktop,cursorMode},video:'metal'});
    await drain();
    assert.equal(f.link.opens,0);
    assert.equal(f.prepared.length,0);
    assert.equal(f.state.session,null);
  }
});

const hints={near4k:true,displayHints:true};
const largeRequest={width:3520,height:1980,fps:120,cursorMode:'local',virtual:true};
const query={type:'queryDisplays'};
const response={type:'displayChoices',modes:[4,7]};
const lockedChoice=(t,options={},wanted=largeRequest)=>fixture(t,'viewer',{...hints,...options},wanted);

test('only the settled trusted lock confirmation may query supported independent displays',async t=>{
  for(const [flags,wanted] of [[{firstLogin:true},largeRequest],[{displayHints:undefined},largeRequest],
      [{},desktopMode],[{loginRequired:false},largeRequest],[{independentDisplay:false},largeRequest]]) {
    const f=lockedChoice(t,flags,wanted);
    assert(!f.link.sent.some(x=>x.type===query.type));
    assert(!f.state.session?.displayOptions);
  }
  for(const [flags,message] of [[{}, {...query,settings:{}}],[{loginRequired:false},query],
      [{displayHints:undefined},query],[{independentDisplay:false},query]]) {
    const f=fixture(t,'host',{...hints,...flags});
    let count=0; f.c.inspectDisplays=()=>{count++;};
    f.link.receive(message);
    await drain();
    assert.equal(count,0);
    assert.equal(f.state.session,null);
    assert.equal(f.link.opens,0);
  }
});

test('display suggestions send only bounded virtual mode codes once and cannot authorize streaming',async t=>{
  const f=fixture(t,'host',hints);
  let n=0;f.c.inspectDisplays=async()=>{
    n++;
    return [{width:3840,height:2160,hz:60,ignored:'not sent'},{width:2560,height:1600,hz:120,id:42}];
  };
  f.link.receive(query);await drain();
  assert.equal(n,1);assert.deepEqual(f.link.sent,[response]);
  assert.equal(f.link.opens,0);assert.equal(f.prepared.length,0);assert.equal(f.phase,'login');
  f.link.receive(query);await drain();
  assert.equal(n,1);assert(f.link.closed);
  for(const v of [null,{},[{}],[{width:3520,height:1980,hz:30}],Array(2).fill({width:1920,height:1080,hz:60})]){
    const g=fixture(t,'host',hints);g.c.inspectDisplays=()=>v;
    g.link.receive(query);await drain();
    assert.deepEqual(g.link.sent,[{...response,modes:[]}]);assert.equal(g.phase,'login');
  }
});

test('late inventory cannot affect login, restart the timeout, or cross cancellation',async t=>{
  for(const act of [f=>f.c.stop(), f=>f.link.receive(independentAuthStart),
      f=>{f.link.trustedReconnect=false;}]){
    let resolve;
    const f=fixture(t,'host',hints);
    f.c.inspectDisplays=()=>new Promise(r=>{resolve=r;});
    f.link.receive(query);await drain();act(f);
    resolve([{width:2560,height:1600,hz:120}]);await drain();
    assert(!f.link.sent.some(m=>m.type===response.type));
  }
  const g=lockedChoice(t);
  const deadline=g.state.session.loginDeadlineMs;
  g.command('openLogin',null);
  g.link.receive(response);
  assert.equal(g.phase,'negotiating');
  assert.equal(g.state.session.displayOptions,undefined);
  assert.equal(g.state.session.loginDeadlineMs,deadline);
  assert.deepEqual(g.link.sent,[query,{...authStart,loginDisplay:true,loginMode:10}]);
});

test('a selected reusable mode changes only the new desktop after successful authentication',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const [selected,code,size] of [
    [null,10,largeRequest],
    [4,4,{...largeRequest,width:2560,height:1600}],
    [7,7,{...largeRequest,width:3840,height:2160,fps:60}]
  ]){
    const f=lockedChoice(t);
    assert.deepEqual(f.link.sent,[query]);
    assert(!f.state.session.displayOptions);
    f.link.receive(response);
    assert.deepEqual(f.state.session.displayOptions,{
      requested:{width:3520,height:1980,fps:120},
      alternatives:[{code:4,width:2560,height:1600,fps:120},{code:7,width:3840,height:2160,fps:60}]});
    assert.equal(f.phase,'login');
    f.command('openLogin',selected);
    assert(!f.state.session.displayOptions);
    assert.deepEqual(f.link.sent,[query,{...authStart,loginDisplay:true,loginMode:code}]);
    f.link.receive(authReady);f.video.onReady();
    f.link.receive({type:'consoleReady'});
    t.mock.timers.tick(450);
    const next=f.dials[1].link;
    next.near4k=true;
    next.authorize();
    assert.deepEqual(next.sent[0].settings,size);
    assert.equal(next.sent[0].stats,true);
  }
});

test('suggestions never raise FPS, change the default, or offer a redundant choice',t=>{
  for(const fps of [30,60,120]) {
    const f=lockedChoice(t,{}, {...largeRequest,fps});
    f.link.receive(response);
    assert.deepEqual(f.state.session.displayOptions.alternatives.map(v=>v.fps),[fps,Math.min(fps,60)]);
    f.command('openLogin',4);
    assert.equal(f.link.sent.at(-1).loginMode,fps===120?4:3);
    const g=lockedChoice(t,{}, {...largeRequest,fps,width:2560,height:1600});
    g.link.receive(response);
    assert.equal(g.state.session.displayOptions,undefined);
  }
  for (const modes of [[],[10],[4,7,10]]) {
    const f=lockedChoice(t);f.link.receive({...response,modes});
    assert.equal(f.state.session.displayOptions,undefined);
    assert.equal(f.phase,'login');
  }
});

test('unknown, repeated, forged and stale choices never start video',t=>{
  for(const modes of [null,{},[0],[11],['4'],[3,4],[7,4],[4,4],[4.5],[true],[1,3,5,7,9,10]]){
    const f=lockedChoice(t);f.link.receive({...response,modes});
    assert.equal(f.state.session,null);assert.equal(f.link.opens,0);
  }
  const twice=lockedChoice(t);twice.link.receive(response);twice.link.receive(response);
  assert.equal(twice.state.session,null);
  for(const selected of [0,2,3,5,10,11,'7',true,{},[4]]){
    const f=lockedChoice(t);f.link.receive(response);
    f.state.session.displayOptions.alternatives.push({code:selected,width:1920,height:1080,fps:60});
    f.command('openLogin',selected);
    assert(f.link.closed);assert.deepEqual(f.link.sent,[query]);
  }
  const f=lockedChoice(t);f.command('openLogin',4);
  assert(f.link.closed);
  const g=lockedChoice(t);g.link.receive(response);g.link.trustedReconnect=false;g.command('openLogin',4);
  assert(g.link.closed);assert.deepEqual(g.link.sent,[query]);
});

test('authentication viewer cannot change desktop synchronization or record its state',t=>{
  const f=viewingLogin(t);
  let changes=0;
  f.c.active.video.sync=()=>{changes++;};
  f.command('displaySync',true);
  f.command('displaySync',false);
  f.video.onSample({transport:'metal',displaySync:true,presentFps:30});
  assert.equal(changes,0);
  assert.equal(f.events.filter(e=>e.type==='nativeStats').length,0);
  assert.equal(f.phase,'streaming');
});

const dynamicSizes=[[3024,1898],[1512,948],[3520,1978]];

test('dynamic desktop requests send the exact size in start',t=>{
  for (const [width,height] of dynamicSizes) {
    const request={width,height,fps:60,virtual:true};
    const viewer=fixture(t,'viewer',{loginRequired:false},request);
    assert.deepEqual(viewer.link.sent,[{type:'start',settings:request,video:'metal',stats:true}]);
  }
});

test('first-login broker gets 1080p display codes and desktop resumes at the requested size',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const [width,height] of dynamicSizes) for (const fps of [30,60,120]) {
    const request={width,height,fps,virtual:true};
    const f=fixture(t,'viewer',{firstLogin:true},request);
    f.command('openLogin');
    assert.deepEqual(f.link.sent,[{...authStart,loginDisplay:true,loginMode:fps===120?2:1}]);
    f.link.receive(authReady);
    f.video.onReady();
    f.link.receive({type:'consoleReady'});
    t.mock.timers.tick(500);
    const next=f.dials[1].link;
    next.authorize();
    assert.deepEqual(next.sent,[{type:'start',settings:request,video:'metal',stats:true}]);
    f.c.stop();
  }
});

test('locked Aqua negotiates validated loginSize separately from the isolated login video',async t=>{
  for (const [width,height] of dynamicSizes) for (const fps of [30,60,120]) {
    const request={width,height,fps,virtual:true};
    const viewer=fixture(t,'viewer',{},request);
    viewer.command('openLogin');
    const loginSize={width,height,fps:Math.max(60,fps)};
    assert.deepEqual(viewer.link.sent,[{...authStart,loginDisplay:true,loginSize}]);
    const host=fixture(t,'host');
    host.link.receive(viewer.link.sent[0]);
    await drain();
    assert.deepEqual(host.prepared,[[true,login,true,true,loginSize]]);
    viewer.c.stop();
    host.c.stop();
  }
  const size={width:1512,height:948,fps:60};
  for (const bad of [{loginSize:null},{loginSize:[]},{loginMode:1},{loginDisplay:false},
      {settings:{...login,loginSize:size}},...[{width:638},{width:3023},{height:949},{height:2162},
        {fps:30},{fps:'60'},{extra:true}].map(change=>({loginSize:{...size,...change}}))]) {
    const f=fixture(t,'host');
    f.link.receive({...authStart,loginDisplay:true,loginSize:size,...bad});
    await drain();
    assert.equal(f.state.session,null);
    assert.deepEqual(f.prepared,[]);
  }
});
