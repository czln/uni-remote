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

function fixture(t,role='viewer',flags={},request=desktop) {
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
    state,update(){f.phases.push(state.session?.phase);},onPair(){},
    onEnd(...args){f.ends.push(args);},isLocal:ip=>ip===host,canResume:()=>f.available,
    pairing:{trusted:()=>f.pins,dial(args){
      const next=f.dials.length===0?link:channel({loginRequired:false});
      f.dials.push({args,link:next});return next;
    }},
    prepare(...args){f.prepared.push(args);return f.source;},
    emit(type,body){f.events.push({type,body});},
    native(opts){f.video=opts;return {stop(){f.stops++;},input(){f.marks++;return 1;}};},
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

test('login inactivity releases the session even before the first explicit user action',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const now=Date.now();
  const f=fixture(t);
  assert.ok(f.state.session.loginDeadlineMs>=now+120000 && f.state.session.loginDeadlineMs<=Date.now()+120000);
  t.mock.timers.tick(120001);
  assert.equal(f.state.session,null);
  assert.deepEqual(f.link.sent,[]);
  assert.equal(f.link.opens,0);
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
test('a paired application re-establishes a fresh desktop over TLS after a console transition', {timeout:7000}, async t=>{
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
      timeoutMs:3000,nativeVideo:true,lockScreen:true,independentDisplay:true});
    const side={state:{devices:[],enabled:true},modes:[],opens:0,stops:0,pairing};
    side.controller=new Controller({
      state:side.state,pairing,update(){},emit(){},onEnd(){},onPair(){},isLocal:ip=>ip===host,
      prepare(native,settings,authentication,mayCreateLoginDisplay,loginMode) {
        side.modes.push({native,settings,authentication,mayCreateLoginDisplay,loginMode});
        return {virtual:!!settings.virtual,
          display:{id:42,bounds:{width:1920,height:1080},scaleFactor:2,displayFrequency:120},
          input:{handle(){assert.fail('no input requested');},releaseAll(){return true;}}};
      },
      native(opts) {
        side.opens++;
        queueMicrotask(opts.onReady);
        return {stop(){side.stops++;}};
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
  const loginId=a.state.session.id;
  a.controller.command(loginId,'openLogin');
  await both('streaming');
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
});

test('loss of authentication media cannot create a desktop without confirmation',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=viewingLogin(t);
  f.link.emit('loginMediaEnded');
  assert.equal(f.phase,'handoff');
  assert.equal(f.stops,1);
  f.command('input',event);
  assert.equal(f.link.sent.at(-1).type,'watching');
  t.mock.timers.tick(7999);
  assert.equal(f.phase,'handoff');
  t.mock.timers.tick(1);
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

test('the eight login display modes follow the selected desktop, independently of the 1080p30 login stream',async t=>{
  const sizes=[[1920,1080],[2560,1600],[3024,1964],[3840,2160]];
  for (const [index,[width,height]] of sizes.entries()) {
    for (const fps of [30,60,120]) {
      const request={width,height,fps,virtual:true};
      const mode={width,height,fps:fps===120?120:60};
      const loginMode=index*2+(fps===120?2:1);
      for (const firstLogin of [false,true]) {
        const viewer=fixture(t,'viewer',{firstLogin},request);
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

test('only the host may decode an explicitly opted-in, whitelisted login display mode',async t=>{
  const invalid=[0,9,-1,1.5,Number.MAX_SAFE_INTEGER,'1',true,false,null,[1],desktopMode];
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

test('one handoff timer covers confirmation, quiet period and incomplete TLS handshake',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const delay of [6500,7800]) {
    const f=viewingLogin(t);
    f.link.emit('loginMediaEnded');
    t.mock.timers.tick(delay);
    f.link.receive({type:'consoleReady'});
    t.mock.timers.tick(7999-delay);
    assert.equal(f.phase,'handoff');
    t.mock.timers.tick(1);
    assert.equal(f.state.session,null);
    assert.equal(f.c.active,null);
    assert.equal(f.c.pendingResume,null);
    assert.match(f.state.error,/未确认/);
    assert.equal(f.dials.length,delay===6500?2:1);
    assert.equal(f.dials.at(-1).link.closed,true);
    t.mock.timers.tick(1000);
    assert.equal(f.state.session,null);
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

test('even a delayed timer cannot allow a TLS callback past the monotonic handoff deadline',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const delayed of ['redial','ready']) {
    const f=viewingLogin(t);
    let time=500;
    f.c.now=()=>time;
    f.link.receive({type:'consoleReady'});
    if (delayed==='ready') t.mock.timers.tick(500);
    time+=8001;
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
  t.mock.timers.tick(30001);
  assert.equal(ordinary.state.session,null);
  assert.equal(ordinary.dials.length,2);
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

test('first login deadline covers TCP backoff and stalled TLS, with an independent attempt ceiling',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=viewingLogin(t,{firstLogin:true});
  f.link.receive({type:'consoleReady'});
  t.mock.timers.tick(450);
  refuse(f.dials[1].link);
  t.mock.timers.tick(900);
  const stalled=f.dials[2].link;
  t.mock.timers.tick(30000-1350-1);
  assert.equal(f.phase,'handoff');
  t.mock.timers.tick(1);
  assert.equal(f.state.session,null);
  assert.equal(stalled.closed,true);
  assert.match(f.state.error,/超时/);
  const g=viewingLogin(t,{firstLogin:true});
  g.link.receive({type:'consoleReady'});
  for (let i=0;i<16;i++) {
    t.mock.timers.tick(Math.min(450*2**i,2000));
    assert.equal(g.dials.length,i+2);
    refuse(g.dials.at(-1).link);
  }
  assert.equal(g.state.session,null);
  assert.equal(g.c.pendingResume,null);
  t.mock.timers.tick(5000);
  assert.equal(g.dials.length,17);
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

test('cursor preference is stripped for compatibility and malformed values cannot start capture',async t=>{
  const {quality}=require('../src/main/session.cjs');
  assert.deepEqual(quality({...login,cursorMode:'local'},false),login);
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
