'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {setTimeout:wait}=require('node:timers/promises');
const {makePairing}=require('../src/main/pairing.cjs');
const {Controller}=require('../src/main/session.cjs');
const {EventEmitter}=require('node:events');
const {installFullscreen}=require('../src/main/window-fullscreen.cjs');

const address='127.0.0.1';
const settings={width:2560,height:1600,virtual:true,fps:120,audio:true,cursorMode:'local'};
const move={type:'move',x:.25,y:.5};

// Real TLS and video reservation with temporary mutually trusted profiles.
// Only the OS console and codec endpoints are simulated.
async function setup(t,{direct=false,legacy=false,unified=false,request=settings,route='headless',olderMedia}={}) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'uni-unlock-'));
  const f={locked:false,owner:true,connections:0,inputs:[],source:[],viewer:[],phases:[],controllers:[],
    transitions:[],releases:[],closed:[],prepared:[]};
  t.after(async()=>{
    for (const c of f.controllers) c.stop();
    if (f.server) await new Promise(done=>f.server.close(done));
    fs.rmSync(root,{recursive:true,force:true});
  });
  async function endpoint(role) {
    const host=role==='host';
    const lockedCapture=unified && olderMedia!==role;
    const pairing=await makePairing({dir:path.join(root,role),name:role,platform:'darwin',
      nativeVideo:true,nativeAudio:true,nativeHdr:true,lockScreen:true,independentDisplay:true,
      displayRecovery:true,unlockContinuation:legacy!==role,timeoutMs:3000,
      lockedCapture,captureRoute:()=>route,
      ownsDesktop:host?()=>f.owner:undefined});
    const state={enabled:true,platform:'darwin',devices:[],addresses:[address]};
    const native=Object.assign(options=>{
      (host?f.source:f.viewer).push(options);
      if (options.directTls) queueMicrotask(options.onReady);
      else if (host) {
        options.socket.write(Buffer.from([1]));
        queueMicrotask(options.onReady);
      } else options.socket.once('data',options.onReady);
      return {directPort:options.directTls && host?55000:undefined,
        stop(){f.closed.push(role);options.socket?.destroy();},loginVisible:()=>true,confirmLoginSurface:()=>true,
        holdForUnlock(){assert.ok(host && options.lockedCapture);return 91;},
        resumeDesktop(first,next){
          assert.ok(options.authentication && options.lockedCapture);
          assert.equal(first,91);
          assert.equal(next.authentication,false);
          assert.deepEqual(next.format,options.format);
          f.transitions.push(next);
          if (host) queueMicrotask(next.onReady);
          return true;
        }};
    },{directTlsHost:direct,directTlsViewer:direct,localCursor:true,audioViewer:true,audioHost:true,
      lockedCapture,latestFrame:true,singleSlotEncoder:true});
    const c=new Controller({state,native,pairing,manualLoginConfirmation:true,
      isLocal:ip=>ip===address,emit(){},onPair(){},onEnd(_,opts){f.releases.push(opts);},
      update(){if (!host) f.phases.push([state.session?.phase,state.session?.desktopTransition]);},
      async prepare(_,q,login) {
        f.prepared.push({login,q,carried:c.active.carried?.display?.id});
        return {display:{id:login&&!c.active.lockedCapture?0:9,bounds:{x:0,y:0,width:request.width,height:request.height},
            scaleFactor:1,displayFrequency:120},
          virtual:!!q.virtual,input:{releaseAll:()=>true,handle(){f.inputs.push(login?'login':'desktop');return true;}}};
      }});
    f.controllers.push(c);
    return c;
  }
  f.host=await endpoint('host');
  f.client=await endpoint('viewer');
  f.server=await f.host.pairing.listen({host:address,port:0,isLocked:()=>f.locked,
    allowAddress:ip=>ip===address,onSession:(link,ip)=>{++f.connections;f.host.incoming(link,ip);}});
  f.until=async check=>{
    for (let i=0;i<500;i++) {if (check()) return;await wait(8);}
    assert.fail('session state: '+JSON.stringify(f.controllers.map(c=>[c.state.session?.phase,c.state.error])));
  };
  f.both=phase=>f.until(()=>f.controllers.every(c=>c.state.session?.phase===phase));
  const connect=()=>f.client.connect(address,f.server.address().port,request);
  connect();await f.both('pairing');
  for (const c of f.controllers) c.command(c.active.id,'approve',true);
  await f.both('streaming');
  f.client.stop();await f.both(undefined);
  f.locked=true;
  connect();await f.both('login');
  f.original=f.client.active.link;
  f.id=f.client.active.id;
  f.client.command(f.id,'openLogin',null);
  await f.until(()=>f.client.state.session?.phase==='streaming');
  f.client.command(f.id,'confirmLoginSurface',null);
  await f.both('streaming');
  f.client.command(f.id,'input',move);
  await f.until(()=>f.inputs.length===1);
  f.phases.length=0;
  return f;
}

test('re-entering fullscreen with a transiently obscured 4K120 login view keeps the original connection',async t=>{
  const request={...settings,width:3840,height:2160};
  const f=await setup(t,{direct:true,unified:true,request});
  const {client,original,id}=f;
  const endpoint=client.active.video;
  const win=Object.assign(new EventEmitter(),{isDestroyed:()=>false,isFullScreen:()=>false});
  installFullscreen({win,state:client.state,changed(){}});
  const sent=[];
  const send=original.send;
  original.send=message=>{if (message.type==='input') sent.push(message.event);return send(message);};
  let pending=false;
  endpoint.loginVisible=()=>!pending;
  endpoint.loginLayoutPending=()=>pending;
  win.emit('enter-full-screen');
  win.emit('leave-full-screen');
  pending=true;
  win.emit('enter-full-screen');
  client.command(id,'input',move);
  client.command(id,'input',{type:'key',code:'Tab',down:true});
  client.command(id,'input',{type:'button',button:0,down:true,x:.5,y:.5});
  assert.equal(client.state.error,'');
  assert.equal(client.active.link,original);
  assert.equal(client.state.session.phase,'streaming');
  assert.equal(client.state.session.loginControl,true);
  assert.deepEqual(sent,[{type:'reset'}]);
  assert.deepEqual(f.transitions,[]);
  assert.equal(f.connections,2);
  pending=false;
  const next={...move,x:.85};
  client.command(id,'input',next);
  assert.deepEqual(sent,[{type:'reset'},next]);
  await f.until(()=>f.inputs.length===3);
  f.locked=false;
  f.host.consoleReady();
  await f.until(()=>f.transitions.length===2);
  f.transitions[0].onReady();
  await f.both('streaming');
  assert.equal(client.active.link,original);
  assert.equal(f.connections,2);
  assert.equal(client.state.session.video.fps,120);
  assert.equal(client.state.fullscreen,true);
});

test('a genuine frame loss after a local fullscreen pause still closes the unified stream',async t=>{
  const f=await setup(t,{direct:true,unified:true});
  const video=f.client.active.video;
  video.loginVisible=()=>false;
  video.loginLayoutPending=()=>true;
  f.client.command(f.id,'input',move);
  assert.equal(f.client.state.session.phase,'streaming');
  video.loginLayoutPending=()=>false;
  f.client.command(f.id,'input',move);
  await f.both(undefined);
  assert.match(f.client.state.error,/登录画面/);
  assert.deepEqual(f.transitions,[]);
  assert.equal(f.connections,2);
});

for (const route of ['headless','primary']) test('one 4K120 video endpoint survives Mac unlock on '+route,async t=>{
  const request={width:3840,height:2160,fps:120,audio:true,latestFrame:true,encoderSlots:1,
    cursorMode:'local',...(route==='headless'?{virtual:true}:{})};
  const f=await setup(t,{direct:true,unified:true,request,route});
  const locked=f.source[1];
  assert.deepEqual(locked.format,{width:3840,height:2160,fps:120,kbps:100000,codec:'H265'});
  assert.equal(locked.lockedCapture.route,route);
  assert.equal(locked.lockedCapture.encoderSlots,1);
  assert.equal(locked.lockedCapture.latestFrame,true);
  assert.equal(locked.audio,undefined);
  assert.equal(locked.hdr,undefined);
  assert.equal(locked.displayId,9);
  assert.deepEqual(f.viewer[1].directTls.proof,locked.directTls.proof);
  assert.equal(f.original.directMediaMaterial(),null);
  assert.equal(f.original.lockedMediaMaterial(),null);
  f.closed.length=0;
  f.releases.length=0;
  f.locked=false;
  f.host.consoleReady();
  await f.until(()=>f.transitions.length===2);
  assert.deepEqual(f.transitions.map(x=>x.role),['viewer','host']);
  assert.deepEqual(f.closed,[]);
  assert.equal(f.prepared.at(-1).carried,9);
  assert.ok(f.releases.length===2 && f.releases.every(x=>x.keepDisplay && x.resuming));
  assert.equal(f.client.active.link,f.original);
  assert.equal(f.client.state.session.keepPicture,true);
  assert.equal(f.client.state.session.phase,'negotiating');
  assert.ok(f.transitions.every(x=>x.audio===true));
  assert.equal(f.transitions[1].localCursor,true);
  f.client.command(f.client.active.id,'input',move);
  f.client.command(f.id,'input',move);
  assert.deepEqual(f.inputs,['login']);
  f.transitions[0].onReady();
  await f.both('streaming');
  assert.equal(f.client.state.session.keepPicture,undefined);
  assert.equal(f.client.state.session.video.directTls,true);
  assert.equal(f.client.state.session.video.fps,120);
  f.client.command(f.id,'input',move);
  f.client.command(f.client.active.id,'input',move);
  await f.until(()=>f.inputs.length===2);
  assert.deepEqual(f.inputs,['login','desktop']);
  assert.equal(f.source.length,2);
  assert.equal(f.viewer.length,2);
  assert.equal(f.connections,2);
  f.client.stop();
  await f.both(undefined);
  assert.deepEqual(f.closed.sort(),['host','viewer']);
});

for (const fps of [30,60]) test('locked capture respects the requested '+fps+' FPS setting through unlock',async t=>{
  const request={width:3520,height:1980,fps,virtual:true,audio:false};
  const f=await setup(t,{direct:true,unified:true,request});
  assert.deepEqual(f.source[1].format,{width:3520,height:1980,fps,kbps:60000,codec:'H265'});
  f.locked=false;
  f.host.consoleReady();
  await f.until(()=>f.transitions.length===2);
  assert.ok(f.transitions.every(x=>!x.audio && x.format.fps===fps));
  f.transitions[0].onReady();
  await f.both('streaming');
  assert.equal(f.source.length,2);
  assert.equal(f.viewer.length,2);
});

for (const [name,opts] of [
  ['older host',{olderMedia:'host'}],['older viewer',{olderMedia:'viewer'}],
  ['physical extension',{route:'primary'}],
  ['HDR primary',{route:'primary',request:{width:3840,height:2160,fps:120,hdr:true}}]
]) test('separate preview retains control continuity for '+name,async t=>{
  const f=await setup(t,{direct:true,unified:true,...opts});
  const preview=f.source[1];
  assert.equal(preview.lockedCapture,undefined);
  assert.equal(preview.directTls,undefined);
  assert.equal(preview.format.fps,30);
  assert.ok(preview.format.width<=1920 && preview.format.height<=1080);
  f.locked=false;
  f.host.consoleReady();
  await f.until(()=>f.viewer.length===3);
  await f.both('streaming');
  assert.equal(f.client.active.link,f.original);
  assert.equal(f.transitions.length,0);
  assert.equal(f.viewer[2].format.fps,120);
});

for (const failure of ['owner','relock','wrongFrame','revoked','missingFrame'])
  test('locked stream fails closed on '+failure,async t=>{
    const f=await setup(t,{direct:true,unified:true});
    const link=f.host.active.link;
    const send=link.send;
    link.send=msg=>{
      if (msg.type==='consoleReady') {
        if (failure==='owner') f.owner=false;
        if (failure==='relock') f.locked=true;
        if (failure==='missingFrame') delete msg.firstDesktopFrame;
        if (failure==='wrongFrame') msg.firstDesktopFrame=0;
        if (failure==='revoked') f.host.pairing.forget(link.peerId);
      }
      return send(msg);
    };
    f.locked=false;
    f.host.consoleReady();
    await f.both(undefined);
    assert.equal(f.transitions.length,0);
    assert.deepEqual(f.inputs,['login']);
    assert.equal(f.connections,2);
  });

for (const direct of [false,true]) test('Mac unlock keeps pinned control and renews media, direct='+direct,async t=>{
  const f=await setup(t,{direct});
  assert.equal(f.original.directMediaMaterial(),null);
  assert.equal(f.host.active.link.offerUnlockedDesktop(),null);
  assert.equal(f.viewer[1].authentication,true);
  assert.equal(f.viewer[1].audio,undefined);
  if (!direct) {
    f.source[1].socket.destroy();
    await f.both('handoff');
    f.client.command(f.id,'input',move);
    assert.equal(f.original.loginRequired,true);
  }
  f.locked=false;
  f.host.consoleReady();
  await f.until(()=>f.client.state.session?.phase==='streaming' && f.client.active.id!==f.id);
  await f.both('streaming');
  assert.equal(f.connections,2);
  assert.equal(f.client.active.link,f.original);
  assert.equal(f.original.loginRequired,false);
  assert.equal(f.original.unlockContinuation,false);
  assert.equal(f.original.listenerCount('message'),1);
  assert.equal(f.original.displayRecovery,true);
  assert.ok(f.phases.some(([phase,mode])=>phase==='handoff' && mode==='verifying'));
  assert.ok(f.phases.some(([phase,mode])=>phase==='negotiating' && mode==='opening'));
  assert.ok(f.phases.every(([phase])=>phase && phase!=='connecting' && phase!=='pairing'));
  assert.equal(f.client.state.session.desktopTransition,undefined);
  const desktop=f.viewer[2];
  assert.equal(desktop.authentication,false);
  assert.equal(desktop.format.fps,120);
  assert.equal(desktop.format.width,2560);
  assert.equal(desktop.audio,true);
  if (direct) {
    assert.deepEqual(f.source[2].directTls.proof,desktop.directTls.proof);
    assert.notDeepEqual(f.viewer[0].directTls.proof,desktop.directTls.proof);
  } else assert.notEqual(desktop.socket,f.viewer[1].socket);
  f.viewer[1].onError(Error('retired login media'));
  f.client.command(f.id,'input',move);
  f.client.command(f.client.active.id,'input',move);
  await f.until(()=>f.inputs.length===2);
  assert.deepEqual(f.inputs,['login','desktop']);
  assert.ok(f.host.recoverDisplay());
  await f.until(()=>f.viewer.length===4);
  await f.both('streaming');
  assert.equal(f.client.active.link,f.original);
  if (direct) assert.notDeepEqual(f.viewer[3].directTls.proof,desktop.directTls.proof);
});

for (const failure of ['owner','locked','revoked','wrongAck','changedAddress','cancel'])
  test('Mac unlock refuses desktop on '+failure,async t=>{
    const f=await setup(t);
    f.locked=false;
    if (failure==='changedAddress') f.client.state.addresses=[];
    const send=f.original.send;
    f.original.send=message=>{
      if (message.type==='consoleConfirmed') {
        if (failure==='owner') f.owner=false;
        if (failure==='locked') f.locked=true;
        if (failure==='revoked') f.host.pairing.forget(f.host.active.link.peerId);
        if (failure==='wrongAck') message={...message,token:'stale'};
        if (failure==='cancel') {f.client.cancel(f.id);return false;}
      }
      return send(message);
    };
    f.host.consoleReady();
    await f.both(undefined);
    assert.equal(f.connections,2);
    assert.equal(f.source.length,2);
    assert.equal(f.viewer.length,2);
    assert.deepEqual(f.inputs,['login']);
  });

for (const legacy of ['host','viewer']) test('Mac unlock with legacy '+legacy+' retains verified redial',async t=>{
  const f=await setup(t,{legacy});
  f.locked=false;
  f.host.consoleReady();
  await f.until(()=>f.client.active?.link!==f.original && f.client.state.session?.phase==='streaming');
  await f.both('streaming');
  assert.equal(f.connections,3);
  assert.equal(f.client.active.link.peerId,f.original.peerId);
  assert.equal(f.viewer[2].format.fps,120);
});

test('locked headless capture carries a non-preset HiDPI stream through unlock at the same size',async t=>{
  const request={...settings,width:3024,height:1898};
  const f=await setup(t,{direct:true,unified:true,request});
  const locked=f.source[1];
  assert.equal(locked.lockedCapture.route,'headless');
  assert.deepEqual(locked.format,{width:3024,height:1898,fps:120,kbps:100000,codec:'H265'});
  f.locked=false;
  f.host.consoleReady();
  await f.until(()=>f.transitions.length===2);
  for (const next of f.transitions) assert.deepEqual(next.format,locked.format);
  f.transitions[0].onReady();
  await f.both('streaming');
  assert.equal(f.client.active.link,f.original);
  assert.equal(f.source.length,2);
});
