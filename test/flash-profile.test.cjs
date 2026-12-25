'use strict';

// Only the finite schedule and the control state machine. No network,
// actual display, credentials, desktop capture or input injection.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {profile,eligible,openTrials}=require('../src/main/flash-profile.cjs');
const {Controller}=require('../src/main/session.cjs');
const peerId='a'.repeat(64),peer={id:peerId,platform:'darwin'};
const screen={width:3840,height:2160,fps:120,virtual:true,cursorMode:'local'};
const host='192.168.80.10',port=49762;

function channel(extra) {
  return Object.assign(new EventEmitter(),{
    ready:true,peerId,peer,loginRequired:false,firstLogin:false,lockScreen:true,
    trustedReconnect:true,nativeVideo:true,independentDisplay:true,displayHints:true,
    sent:[],send(message) {this.sent.push(message);return true;},
    openVideo(begin) {begin({});return true;},
    close(reason) {
      if (this.closed) return;
      this.closed=true;
      this.ready=false;
      this.emit('close',reason);
    }
  },extra);
}
function setup(t,flags={},opts={}) {
  const link=channel(flags),next=channel(),dials=[],opens=[],pins=[peer];
  const state={enabled:false,devices:[],session:null};
  const native=Object.assign(data=>{
    opens.push(data);
    return {loginVisible:()=>true,stop(){}};
  },{trialLib:{},localCursor:true});
  const control=new Controller({
    native,state,emit(){},update(){},onPair(){assert.fail('unexpected pairing');},onEnd(){},
    isLocal:ip=>ip===host,trialAllowed:()=>true,manualLoginConfirmation:true,
    pairing:{trusted:()=>pins,dial(args) {
      dials.push(args);
      return dials.length===1?link:next;
    }},...opts
  });
  t.after(()=>control.stop());
  const connect=(name='pilot')=>control.connect(host,port,screen,name);
  const cmd=(key,value=null)=>control.command(state.session.id,key,value);
  return {link,next,dials,opens,pins,state,control,connect,cmd};
}

test('same four-stage desktop profiles reverse complete trials, including FPS order',()=>{
  for (const [name,n] of Object.entries({pilot:10,full:24,codec:16,network:12})) {
    const plan=profile(name);
    assert.equal(plan.length,n);
    assert.ok(plan.every(x=>[60,120].includes(x.fps) && (x.mode===0 || x.path==='node')));
    const block=name==='pilot'?plan:plan.slice(0,n/2);
    if (name!=='pilot') assert.deepEqual(plan.slice(n/2),[...block].reverse());
    assert.equal(new Set(block.map(x=>[x.path,x.mode,x.fps].join('/'))).size,block.length);
    for (let i=0;i<block.length;i+=2) {
      assert.equal(block[i].path,block[i+1].path);
      assert.equal(block[i].mode,block[i+1].mode);
      assert.equal(block[i].fps+block[i+1].fps,180);
    }
    plan[0].mode=99;
    assert.equal(profile(name)[0].mode,0);
  }
  for (const name of ['__proto__','unknown',null,[],{}]) assert.throws(()=>profile(name));
});

test('a trial requires an independently confirmed, trusted Mac desktop and exact source',()=>{
  assert.equal(eligible(channel(),screen,'full'),true);
  for (const extra of [{ready:false},{loginRequired:true},{loginRequired:undefined},{firstLogin:true},
    {peer:{platform:'win32'}},{trustedReconnect:false},{nativeVideo:false},{independentDisplay:false}])
    assert.equal(eligible(channel(extra),screen,'full'),false);
  for (const change of [{width:1920},{height:1080},{virtual:false},{cursorMode:'remote'},{fps:60}])
    assert.equal(eligible(channel(),{...screen,...change},'pilot'),false);
  assert.equal(eligible(channel(),screen,'toString'),false);
  assert.throws(()=>openTrials({native:{trialLib:{}},role:'viewer',profileName:'pilot',
    options:{authentication:true},authorized:()=>true}),/条件已变化/);
});

test('unavailable or ambiguous trust fails before starting a trial',t=>{
  const a=setup(t,{}, {trialAllowed:undefined});
  assert.throws(()=>a.connect(),/未开启/);
  const b=setup(t);
  b.pins.length=0;
  assert.throws(()=>b.connect(),/已配对/);
  b.pins.push(peer,peer);
  assert.throws(()=>b.connect(),/已配对/);
  b.pins.pop();
  b.state.devices.push({host,port,id:'b'.repeat(64)});
  assert.throws(()=>b.connect(),/已配对/);
  assert.deepEqual([a.dials,b.dials],[[],[]]);
});

test('a trial pins even an undiscovered endpoint and cannot initiate a new pairing or a boot login',t=>{
  const a=setup(t);
  a.connect();
  assert.equal(a.dials[0].expectedId,peerId);
  a.link.emit('pair',{code:'',peer});
  assert.equal(a.state.session,null);
  const b=setup(t,{loginRequired:true,firstLogin:true});
  b.connect();b.link.emit('ready');
  assert.equal(b.state.session,null);
  assert.deepEqual(b.link.sent,[]);
});

test('a locked trusted user must confirm a normal isolated login before a new desktop trial',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=setup(t,{loginRequired:true});
  f.connect();f.link.emit('ready');
  assert.equal(f.state.session.phase,'login');
  assert.deepEqual(f.link.sent,[]);
  f.cmd('openLogin');
  assert.deepEqual(f.link.sent,[{type:'start',settings:{width:1920,height:1080,fps:30},
    stats:false,authentication:true,loginDisplay:true,loginMode:8,video:'metal'}]);
  f.link.emit('message',{type:'videoReady',authentication:true,
    format:{width:1920,height:1080,fps:30,codec:'H265',kbps:40000}});
  assert.equal(f.opens.length,1);
  assert.equal(f.opens[0].authentication,true);
  assert.equal(f.opens[0].trialMode,undefined);
  f.opens[0].onReady();
  f.cmd('confirmLoginSurface');
  assert.equal(f.state.session.loginControl,true);
  f.link.emit('message',{type:'consoleReady'});
  t.mock.timers.tick(450);
  assert.equal(f.dials.length,2);
  assert.equal(f.dials[1].expectedId,peerId);
  f.next.emit('ready');
  assert.deepEqual(f.next.sent,[{type:'start',settings:screen,stats:true,video:'metal',trial:'pilot'}]);
  assert.equal(f.state.session.authentication,undefined);
});

test('an extended desktop startup deadline never applies to the authentication preview',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=setup(t,{loginRequired:true});
  f.connect();f.link.emit('ready');f.cmd('openLogin');
  t.mock.timers.tick(25000);
  assert.equal(f.state.session,null);
  const desktop=setup(t);
  desktop.connect();desktop.link.emit('ready');
  t.mock.timers.tick(25000);
  assert.equal(desktop.state.session.phase,'negotiating');
  t.mock.timers.tick(60000);
  assert.equal(desktop.state.session,null);
  assert.match(desktop.state.error,/保持窗口可见/);
});

test('a missing peer acknowledgement cannot silently downgrade a comparison to a regular desktop',t=>{
  const f=setup(t);
  f.connect();f.link.emit('ready');
  f.link.emit('message',{type:'videoReady',virtual:true,cursorMode:'local',
    format:{width:3840,height:2160,fps:120,kbps:100000,codec:'H265'}});
  assert.equal(f.state.session,null);
  assert.equal(f.opens.length,0);
});

test('viewer input is ignored and host rejects stray input during a trial',t=>{
  const f=setup(t);
  f.connect();f.link.emit('ready');
  const c=f.control.active;
  c.view.phase='streaming';
  f.cmd('input',{type:'move',x:.25,y:.75});
  assert.equal(f.link.sent.length,1);
  c.view.role='host';
  c.input={handle(){assert.fail('must not inject input');},releaseAll(){return true;}};
  f.link.emit('message',{type:'input',event:{type:'reset'}});
  assert.equal(f.state.session,null);
});
