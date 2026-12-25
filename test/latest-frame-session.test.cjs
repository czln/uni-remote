'use strict';

// Exercise both halves of negotiation with inert links and video endpoints.
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {setImmediate:drain}=require('node:timers/promises');
const {Controller,quality}=require('../src/main/session.cjs');
const peer={id:'a'.repeat(64),platform:'darwin'},host='192.0.2.2';
const desktop={width:3840,height:2160,fps:120};
const login={width:1920,height:1080,fps:30};

function channel(loginRequired=false) {
  return Object.assign(new EventEmitter(),{
    peer,peerId:peer.id,ready:true,loginRequired,trustedReconnect:true,
    nativeVideo:true,lockScreen:true,independentDisplay:true,sent:[],
    send(message){this.sent.push(message);return true;},
    sampleDesktopRtt(){this.sampled=true;},
    openVideo(begin){begin({});return true;},
    close(reason){this.ready=false;this.emit('close',reason);}
  });
}

function setup(t,{request,locked=false,supported=true,metal=true,hz=120}={}) {
  const link=channel(locked),next=channel(),opens=[],prepared=[];
  link.nativeVideo=metal;
  const state={enabled:true,devices:[]};
  const native=Object.assign(options=>{
    opens.push(options);
    return {loginVisible:()=>true,stop(){}};
  },{latestFrame:supported,localCursor:true,trialLib:{}});
  const c=new Controller({
    state,native,isLocal:()=>true,update(){},emit(){},onPair(){},onEnd(){},trialAllowed:()=>true,
    pairing:{trusted:()=>[peer],dial:({expectedId})=>expectedId?next:link},
    prepare(_native,settings) {
      prepared.push(settings);
      return {virtual:settings.virtual,display:{id:9,bounds:{width:1920,height:1080},scaleFactor:2,displayFrequency:hz}};
    }
  });
  t.after(()=>c.stop());
  if (request) c.connect(host,49762,request);
  else c.incoming(link,host);
  link.emit('ready');
  return {link,next,c,state,opens,prepared};
}

test('latest frame is an opt-in boolean for 60/120 FPS native desktops only',()=>{
  for (const fps of [30,60,120]) {
    const base={...desktop,fps};
    assert.deepEqual(quality({...base,latestFrame:false},true),base);
    assert.deepEqual(quality({...base,latestFrame:true},true),fps===30?base:{...base,latestFrame:true});
    assert.deepEqual(quality({...base,latestFrame:true},false),quality(base,false));
  }
  for (const latestFrame of [null,1,'false','true',{}]) assert.throws(()=>quality({...desktop,latestFrame},true));
});

test('only a requested and supported host enables latest frame, and a legacy reply still streams',async t=>{
  for (const [requested,supported] of [[true,true],[true,false],[false,true]]) {
    const request=requested?{...desktop,latestFrame:true}:desktop;
    const viewer=setup(t,{request}),server=setup(t,{supported});
    const [start]=viewer.link.sent;
    assert.deepEqual(start.settings,request);
    assert.equal(viewer.state.session.latestFrameRequested===true,requested);
    server.link.emit('message',start);
    await drain();
    const active=requested && supported;
    const [ready]=server.link.sent;
    assert.equal(ready.type,'videoReady');
    assert.equal(ready.latestFrame,active?true:undefined);
    assert.equal(server.opens[0].latestFrame,active?true:undefined);
    viewer.link.emit('message',ready);
    assert.equal(viewer.opens[0].latestFrame,undefined);
    viewer.opens[0].onReady();
    assert.equal(viewer.link.sampled,true);
    assert.equal(server.link.sampled,undefined);
    assert.equal(viewer.state.session.phase,'streaming');
    assert.equal(viewer.state.session.video.latestFrame===true,active);
  }
});

test('a 120 FPS preference follows a 60 Hz native negotiation but stays off the WebRTC wire',async t=>{
  const request={...desktop,latestFrame:true};
  const compatible=setup(t,{request,metal:false});
  assert.deepEqual(compatible.link.sent,[{type:'start',settings:{...desktop,fps:60},stats:true}]);
  assert.equal(compatible.state.session.latestFrameRequested,true);
  const viewer=setup(t,{request}),server=setup(t,{hz:60});
  server.link.emit('message',viewer.link.sent[0]);
  await drain();
  assert.equal(server.opens[0].format.fps,60);
  assert.equal(server.opens[0].latestFrame,true);
  viewer.link.emit('message',server.link.sent[0]);
  assert.equal(viewer.state.session.video.latestFrame,true);
});

test('unsolicited acknowledgements and login or trial overrides fail before capture',async t=>{
  const viewer=setup(t,{request:desktop});
  viewer.link.emit('message',{type:'videoReady',format:{...desktop,kbps:100000,codec:'H265'},latestFrame:true});
  assert.equal(viewer.state.session,null);
  assert.equal(viewer.opens.length,0);
  for (const locked of [true,false]) {
    const server=setup(t,{locked});
    const base=locked?login:{...desktop,virtual:true,cursorMode:'local'};
    server.link.emit('message',{type:'start',video:'metal',settings:{...base,latestFrame:true},
      ...(locked?{authentication:true}:{trial:'pilot'})});
    await drain();
    assert.equal(server.state.session,null);
    assert.equal(server.prepared.length,0);
  }
});

test('a saved preference stays out of lock-screen media and is renegotiated after handoff',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const request={...desktop,latestFrame:true};
  const {c,state,link,next,opens}=setup(t,{request,locked:true});
  c.command(state.session.id,'openLogin');
  assert.equal(state.session.latestFrameRequested,undefined);
  assert.deepEqual(link.sent,[{type:'start',settings:login,stats:false,authentication:true,video:'metal'}]);
  link.emit('message',{type:'videoReady',authentication:true,format:{...login,kbps:40000,codec:'H265'}});
  assert.equal(opens[0].latestFrame,undefined);
  opens[0].onReady();
  assert.equal(link.sampled,undefined);
  link.emit('message',{type:'consoleReady'});
  t.mock.timers.tick(450);
  next.emit('ready');
  assert.equal(state.session.latestFrameRequested,true);
  assert.deepEqual(next.sent,[{type:'start',settings:request,stats:true,video:'metal'}]);
});
