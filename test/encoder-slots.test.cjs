'use strict';

// Inert unit tests for 1-slot vs 2-slot encoder negotiation, native binding,
// UI persistence, HUD status, and fullscreen layout allowance.
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {setImmediate:drain}=require('node:timers/promises');
const {Controller,quality}=require('../src/main/session.cjs');
const {validLayout}=require('../src/main/native-video.cjs');

const peer={id:'a'.repeat(64),name:'测试设备',platform:'darwin',host:'192.0.2.2',port:49762};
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

function setupSession(t,{request,locked=false,supported=true,metal=true,hz=120,fullscreen=false}={}) {
  const link=channel(locked),next=channel(),opens=[],prepared=[],layouts=[];
  link.nativeVideo=metal;
  const state={enabled:true,devices:[],fullscreen};
  const native=Object.assign(options=>{
    opens.push(options);
    return {
      loginVisible:()=>true,
      layout(rect,allowFullscreen){layouts.push({rect,allowFullscreen});},
      stop(){}
    };
  },{latestFrame:true,singleSlotEncoder:supported,localCursor:true,trialLib:{}});
  const c=new Controller({
    state,native,isLocal:()=>true,update(){},emit(){},onPair(){},onEnd(){},trialAllowed:()=>true,
    pairing:{trusted:()=>[peer],dial:({expectedId})=>expectedId?next:link},
    prepare(_native,settings) {
      prepared.push(settings);
      return {virtual:settings.virtual,display:{id:9,bounds:{width:1920,height:1080},scaleFactor:2,displayFrequency:hz}};
    }
  });
  t.after(()=>c.stop());
  if (request) c.connect(peer.host,peer.port,request);
  else c.incoming(link,peer.host);
  link.emit('ready');
  return {link,next,c,state,opens,prepared,layouts};
}

function nativeVideoFixture({version=1,legacy=false,hasLayoutOverlays=!legacy,singleSlot=()=>true,latest=()=>true,enable=()=>true}={}) {
  const source=fs.readFileSync(path.join(__dirname,'../src/main/native-video.cjs'),'utf8');
  const events=[];
  const layoutCalls=[];
  const layoutOverlayCalls=[];
  class Pipe {
    constructor({fd}) {assert.equal(fd,92);events.push('adopt');}
    on() {}
    once() {}
    pipe(socket) {return socket;}
    unpipe() {}
    destroy() {events.push('destroy');}
  }
  const socket={pipe(p){events.push('connect');return p;},unpipe(){}};
  const lib={func(signature) {
    const name=signature.match(/ur_\w+/)[0];
    if (legacy && ['ur_use_local_cursor','ur_use_latest_frame','ur_use_single_slot_encoder'].includes(name))
      throw Error('unsupported symbol');
    if (!hasLayoutOverlays && name==='ur_layout_overlays')
      throw Error('unsupported symbol');
    return (...args)=>{
      if (name==='ur_version') return version;
      events.push(name);
      if (['ur_open','ur_open_login','ur_open_login_viewer'].includes(name)) {
        args.at(-1).writeInt32LE(92);
        return 42;
      }
      assert.equal(args[0],42);
      if (name==='ur_use_single_slot_encoder') return singleSlot();
      if (name==='ur_use_latest_frame') return latest();
      if (name==='ur_use_local_cursor') return enable();
      if (name==='ur_login_visible' || name==='ur_login_source_ready') return true;
      if (name==='ur_status') return 1;
      if (name==='ur_flash_enable') return true;
      if (name==='ur_layout') layoutCalls.push(args.slice(1));
      if (name==='ur_layout_overlays') layoutOverlayCalls.push(args.slice(1));
    };
  }};
  const mod={exports:{}};
  vm.runInNewContext(source,{module:mod,Buffer,require(name) {
    if (name==='koffi') return {load:()=>lib};
    if (name==='node:net') return {Socket:Pipe};
    if (name==='node:fs') return {closeSync:fd=>events.push('close '+fd)};
    if (name==='node:path' || name==='node:os') return {};
    throw Error('unexpected dependency');
  },setInterval(){return 1;},clearInterval(){},clearTimeout(){}});
  const launch=mod.exports.loadVideo('fixture',{getNativeWindowHandle:()=>Buffer.alloc(8,1)},version,{flashLab:true});
  const open=opts=>launch({role:'host',authentication:false,localCursor:false,displayId:1,socket,
    format:{width:3840,height:2160,fps:120,codec:'H265',kbps:100000},...opts});
  return {launch,events,open,layoutCalls,layoutOverlayCalls};
}

test('quality validates encoderSlots, omits default 2, and includes 1 on 60/120 FPS native only',()=>{
  for (const fps of [30,60,120]) {
    const base={...desktop,fps};
    assert.deepEqual(quality(base,true),base);
    assert.deepEqual(quality({...base,encoderSlots:2},true),base);
    assert.equal('encoderSlots' in quality({...base,encoderSlots:2},true),false);
    assert.deepEqual(quality({...base,encoderSlots:1},true),fps===30?base:{...base,encoderSlots:1});
    assert.throws(()=>quality({...base,encoderSlots:1},false),/仅支持原生视频链路/);
  }
  for (const encoderSlots of [0,3,-1,1.5,'1','2',null,true,false,{}]) {
    assert.throws(()=>quality({...desktop,encoderSlots},true),/编码流水模式/);
  }
});

test('session negotiates 1-slot when requested and supported, falls back on legacy hosts, and omits default 2',async t=>{
  for (const [requested,supported] of [[1,true],[1,false],[2,true],[undefined,true]]) {
    const request=requested===undefined?desktop:{...desktop,encoderSlots:requested};
    const viewer=setupSession(t,{request}),server=setupSession(t,{supported});
    const [start]=viewer.link.sent;
    const expectedWire=requested===1?{...desktop,encoderSlots:1}:desktop;
    assert.deepEqual(start.settings,expectedWire);
    assert.equal(viewer.state.session.encoderSlotsRequested,requested===1?1:undefined);
    server.link.emit('message',start);
    await drain();
    const active=requested===1 && supported;
    const [ready]=server.link.sent;
    assert.equal(ready.type,'videoReady');
    assert.equal(ready.encoderSlots,active?1:undefined);
    assert.equal(server.opens[0].encoderSlots,active?1:undefined);
    viewer.link.emit('message',ready);
    assert.equal(viewer.opens[0].encoderSlots,undefined);
    viewer.opens[0].onReady();
    assert.equal(viewer.state.session.phase,'streaming');
    assert.equal(viewer.state.session.video.encoderSlots,active?1:undefined);
  }
});

test('1-slot preference follows 60 Hz negotiation, rejects non-native peers, and rejects login/trial/30fps/unsolicited replies',async t=>{
  const request={...desktop,encoderSlots:1};
  const compatible=setupSession(t,{request,metal:false});
  assert.deepEqual(compatible.link.sent,[]);
  assert.equal(compatible.state.session,null);
  assert.match(compatible.state.error,/原生视频链路/);

  const viewer60=setupSession(t,{request}),server60=setupSession(t,{hz:60});
  server60.link.emit('message',viewer60.link.sent[0]);
  await drain();
  assert.equal(server60.opens[0].format.fps,60);
  assert.equal(server60.opens[0].encoderSlots,1);
  viewer60.link.emit('message',server60.link.sent[0]);
  assert.equal(viewer60.state.session.video.encoderSlots,1);

  // Connect refuses mixing trial with encoderSlots: 1
  const trialViewer=setupSession(t);
  trialViewer.c.stop();
  assert.throws(()=>trialViewer.c.connect(peer.host,peer.port,{...desktop,virtual:true,cursorMode:'local',encoderSlots:1},'pilot'),
    /性能对照/);

  // Unsolicited videoReady encoderSlots fails viewer before opening video
  const unsolicited=setupSession(t,{request:desktop});
  unsolicited.link.emit('message',{type:'videoReady',format:{...desktop,kbps:100000,codec:'H265'},encoderSlots:1});
  assert.equal(unsolicited.state.session,null);
  assert.equal(unsolicited.opens.length,0);

  // Host rejects login, trial, 30 FPS, non-metal, and invalid wire values
  for (const msg of [
    {type:'start',video:'metal',authentication:true,settings:{...login,encoderSlots:1}},
    {type:'start',video:'metal',trial:'pilot',settings:{...desktop,virtual:true,cursorMode:'local',encoderSlots:1}},
    {type:'start',video:'metal',settings:{...desktop,fps:30,encoderSlots:1}},
    {type:'start',settings:{...desktop,fps:60,encoderSlots:1}},
    {type:'start',video:'metal',settings:{...desktop,encoderSlots:2}}
  ]) {
    const server=setupSession(t,{locked:msg.authentication===true});
    server.link.emit('message',msg);
    await drain();
    assert.equal(server.state.session,null);
    assert.equal(server.prepared.length,0);
  }
});

test('1-slot preference stays off lock-screen media and is renegotiated cleanly after handoff',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const request={...desktop,encoderSlots:1};
  const {c,state,link,next,opens}=setupSession(t,{request,locked:true});
  c.command(state.session.id,'openLogin');
  assert.equal(state.session.encoderSlotsRequested,undefined);
  assert.deepEqual(link.sent,[{type:'start',settings:login,stats:false,authentication:true,video:'metal'}]);
  link.emit('message',{type:'videoReady',authentication:true,format:{...login,kbps:40000,codec:'H265'}});
  assert.equal(opens[0].encoderSlots,undefined);
  opens[0].onReady();
  link.emit('message',{type:'consoleReady'});
  t.mock.timers.tick(450);
  next.emit('ready');
  assert.equal(state.session.encoderSlotsRequested,1);
  assert.deepEqual(next.sent,[{type:'start',settings:request,stats:true,video:'metal'}]);
});

test('native-video calls ur_use_single_slot_encoder before transfer, cleans up on refusal, and guards legacy/invalid calls',()=>{
  for (const fps of [60,120]) {
    const {launch,open,events}=nativeVideoFixture();
    assert.equal(launch.singleSlotEncoder,true);
    assert.throws(()=>{launch.singleSlotEncoder=false;},TypeError);
    const video=open({encoderSlots:1,latestFrame:true,format:{width:2560,height:1600,fps,codec:'H265',kbps:60000}});
    video.stop();
    assert.deepEqual(events,['ur_open','adopt','ur_use_latest_frame','ur_use_single_slot_encoder','connect','ur_start','destroy','ur_close']);
  }

  // Default 2 / undefined never invokes ur_use_single_slot_encoder, even on legacy libs
  for (const flags of [{},{legacy:true},{version:2}]) {
    const {launch,open,events}=nativeVideoFixture(flags);
    assert.equal(launch.singleSlotEncoder,flags.legacy!==true && (flags.version??1)===1);
    open({encoderSlots:2}).stop();
    assert.equal(events.includes('ur_use_single_slot_encoder'),false);
  }

  const format={width:1920,height:1080,fps:60,codec:'H265',kbps:40000};
  const {open,events}=nativeVideoFixture();
  for (const extra of [{authentication:true},{authentication:undefined},{role:'viewer'},{trialMode:0},
    {format:{...format,fps:30}},{format:{...format,codec:'H264'}},{encoderSlots:0},{encoderSlots:3},{encoderSlots:'1'}]) {
    assert.throws(()=>open({format,encoderSlots:1,...extra}),/单帧零排队|编码流水/);
  }
  assert.deepEqual(events,[]);

  for (const singleSlot of [()=>false,()=>undefined,()=>{throw Error('native');}]) {
    const failed=nativeVideoFixture({singleSlot});
    assert.throws(()=>failed.open({format,encoderSlots:1}),/无法启用 1 帧零排队编码/);
    assert.deepEqual(failed.events,['ur_open','adopt','ur_use_single_slot_encoder','destroy','ur_close']);
  }
});

test('validLayout and session layout command permit y=0 and 12-element overlay ONLY for desktop fullscreen, never windowed or login',t=>{
  const full=[0,0,3024,1964,0,0,0,0];
  const fullOverlay=[0,0,3024,1964,0,0,0,0,0,38,3024,51];
  const fullDualOverlay=[0,0,3024,1964,2572,98,440,500,0,38,3024,51];
  const windowed=[0,51,1020,657,0,0,0,0];
  const windowedOverlay=[0,51,1020,657,0,0,0,0,0,0,1020,51];
  assert.equal(validLayout(full),false);
  assert.equal(validLayout(full,false),false);
  assert.equal(validLayout(full,true),true);
  assert.equal(validLayout(windowed),true);
  assert.equal(validLayout(windowed,true),true);
  // 12-element chrome overlay layout is accepted ONLY when allowFullscreen === true.
  assert.equal(validLayout(fullOverlay),false);
  assert.equal(validLayout(fullOverlay,false),false);
  assert.equal(validLayout(fullOverlay,1),false);
  assert.equal(validLayout(windowedOverlay),false);
  assert.equal(validLayout(windowedOverlay,false),false);
  assert.equal(validLayout(fullOverlay,true),true);
  assert.equal(validLayout(fullDualOverlay,true),true);
  assert.equal(validLayout([0,0,3024,1964,0,0,0,0,0,0,0,0],true),true);
  for (const bad of [
      [0,0,0,1964,0,0,0,0],[0,0,3024,0,0,0,0,0],[0,-1,3024,1964,0,0,0,0],
      [0,0,3024,1964,NaN,0,0,0],[0,0,32769,1964,0,0,0,0],[0,0,3024,1964],
      [0,0,3024,1964,0,0,0,0,-1,38,3024,51],[0,0,3024,1964,0,0,0,0,0,-1,3024,51],
      [0,0,3024,1964,0,0,0,0,0,38,-5,51],[0,0,3024,1964,0,0,0,0,0,38,3024,NaN],
      [0,0,3024,1964,0,0,0,0,0,38,32769,51],[0,0,3024,1964,0,0,0,0,0,38,Infinity,51],
      [0,0,3024,1964,0,0,0,0,0,38],[0,0,3024,1964,0,0,0,0,0,38,3024,51,0]]) {
    assert.equal(validLayout(bad,true),false);
  }

  // When ur_layout_overlays is bound: pads 8-element calls with 0,0,0,0 and passes 12-element overlays directly,
  // while blocking y=0 and 12-element layouts on windowed and login viewers.
  const {open,layoutCalls,layoutOverlayCalls}=nativeVideoFixture({hasLayoutOverlays:true});
  const deskViewer=open({role:'viewer',authentication:false});
  deskViewer.layout(full);
  deskViewer.layout(full,false);
  deskViewer.layout(full,1);
  deskViewer.layout(fullOverlay,false);
  deskViewer.layout(windowedOverlay,false);
  assert.equal(layoutOverlayCalls.length,0);
  assert.equal(layoutCalls.length,0);
  deskViewer.layout(full,true);
  deskViewer.layout(fullDualOverlay,true);
  assert.deepEqual(layoutOverlayCalls,[[...full,0,0,0,0],fullDualOverlay]);
  assert.equal(layoutCalls.length,0);
  deskViewer.stop();

  const loginViewer=open({role:'viewer',authentication:true,format:{...login,codec:'H265',kbps:40000}});
  loginViewer.layout(full,true);
  loginViewer.layout(fullOverlay,true);
  loginViewer.layout(windowedOverlay,true);
  assert.equal(layoutOverlayCalls.length,2);
  loginViewer.layout(windowed,true);
  assert.deepEqual(layoutOverlayCalls,[[...full,0,0,0,0],fullDualOverlay,[...windowed,0,0,0,0]]);
  loginViewer.stop();

  // Older dylib / Windows DLL without ur_layout_overlays falls back cleanly to 8-arg ur_layout.
  const legacyFx=nativeVideoFixture({hasLayoutOverlays:false});
  const legacyDesk=legacyFx.open({role:'viewer',authentication:false});
  legacyDesk.layout(full,false);
  legacyDesk.layout(fullOverlay,false);
  assert.equal(legacyFx.layoutCalls.length,0);
  legacyDesk.layout(full,true);
  legacyDesk.layout(fullDualOverlay,true);
  assert.deepEqual(legacyFx.layoutCalls,[full,fullDualOverlay.slice(0,8)]);
  legacyDesk.stop();

  const legacyLogin=legacyFx.open({role:'viewer',authentication:true,format:{...login,codec:'H265',kbps:40000}});
  legacyLogin.layout(full,true);
  legacyLogin.layout(fullOverlay,true);
  legacyLogin.layout(windowed,true);
  assert.deepEqual(legacyFx.layoutCalls,[full,fullDualOverlay.slice(0,8),windowed]);
  legacyLogin.stop();

  // session.cjs forwards state.fullscreen === true && !view.authentication
  const desktopViewer=setupSession(t,{request:desktop,fullscreen:false});
  desktopViewer.link.emit('message',{type:'videoReady',format:{...desktop,kbps:100000,codec:'H265'}});
  desktopViewer.opens[0].onReady();
  desktopViewer.c.command(desktopViewer.state.session.id,'layout',full);
  desktopViewer.state.fullscreen=true;
  desktopViewer.c.command(desktopViewer.state.session.id,'layout',fullOverlay);
  assert.deepEqual(desktopViewer.layouts,[
    {rect:full,allowFullscreen:false},
    {rect:fullOverlay,allowFullscreen:true}
  ]);

  const lockedViewer=setupSession(t,{request:desktop,locked:true,fullscreen:true});
  lockedViewer.c.command(lockedViewer.state.session.id,'openLogin');
  lockedViewer.link.emit('message',{type:'videoReady',authentication:true,format:{...login,kbps:40000,codec:'H265'}});
  lockedViewer.opens[0].onReady();
  lockedViewer.c.command(lockedViewer.state.session.id,'layout',fullOverlay);
  assert.deepEqual(lockedViewer.layouts,[{rect:fullOverlay,allowFullscreen:false}]);
});

test('UI persists encoderSlots, preserves preference across 30 FPS toggles, and omits default 2',async t=>{
  class Control extends EventTarget {
    children=[];parentElement={};attributes={};
    classList=Object.assign(new Set(),{remove(n){this.delete(n);},toggle(n,on){if(on)this.add(n);else this.delete(n);}});
    constructor(text='',value=''){super();this.textContent=text;this.value=value;}
    append(...items){this.children.push(...items);}
    replaceChildren(...items){this.children=items;this.value=items[0]?.value??'';}
    focus(){document.activeElement=this;}
    setAttribute(k,v){this.attributes[k]=v;}
    querySelector(){return new Control();}
    showModal(){this.open=true;}
    close(){this.open=false;}
  }
  const html=fs.readFileSync(path.join(__dirname,'../src/renderer/index.html'),'utf8');
  assert.match(html,/id="encoder-slots"[^>]*aria-label="编码流水模式"/);
  assert.match(html,/value="2"[^>]*selected[^>]*>2 帧流水 · 追帧率/);
  assert.match(html,/value="1"[^>]*>1 帧零排队 · 追延迟/);

  async function mount(storage) {
    const {createUI}=await import('../src/renderer/ui.mjs');
    const nodes=Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map(m=>[m[1],new Control()]));
    const get=id=>nodes[id];
    const saved={document:global.document,window:global.window,Option:global.Option};
    t.after(()=>{for(const [k,v] of Object.entries(saved)) if(v===undefined) delete global[k]; else global[k]=v;});
    global.document=Object.assign(new EventTarget(),{getElementById:get,hasFocus:()=>true,
      createElement:()=>new Control(),createElementNS:()=>new Control()});
    global.window=Object.assign(new EventTarget(),{localStorage:storage});
    global.Option=Control;
    get('fps').value='60';
    get('local-cursor').checked=true;
    const calls=[];
    const ui=createUI({connect:(...args)=>calls.push(args)});
    const render=(extra={})=>ui.render({platform:'darwin',nativeVideo:true,name:'主控',
      enabled:false,addresses:['192.0.2.10'],port:peer.port,trusted:[peer],devices:[peer],session:null,...extra});
    const manual=()=>{get('host').value=peer.host;get('manual').onsubmit({preventDefault(){}});};
    const device=()=>get('devices').children[0].children.at(-1).onclick();
    return {get,render,manual,device,calls};
  }

  const data=new Map();
  const storage={getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v)};
  const first=await mount(storage);
  first.render();
  first.get('resolution').value='3840x2160';
  const sel=first.get('encoder-slots');
  assert.equal(sel.disabled,false);
  assert.equal(sel.value,'2');
  first.manual();
  assert.equal('encoderSlots' in first.calls[0][2],false);

  sel.value='1';
  sel.onchange();
  assert.equal(data.get('uni-remote.encoderSlots'),'1');
  first.manual();
  assert.equal(first.calls[1][2].encoderSlots,1);

  // Temporary switch to 30 FPS disables control and omits encoderSlots without erasing saved preference
  first.get('fps').value='30';
  first.get('fps').onchange();
  assert.equal(sel.disabled,true);
  assert.equal(sel.value,'2');
  first.manual();
  assert.equal('encoderSlots' in first.calls[2][2],false);

  first.get('fps').value='120';
  first.get('fps').onchange();
  assert.equal(sel.disabled,false);
  assert.equal(sel.value,'1');
  first.device();
  assert.deepEqual(first.calls[3][2],{width:3840,height:2160,fps:120,cursorMode:'local',encoderSlots:1});

  // Non-native disables encoderSlots and blocks connection without fallback
  first.render({nativeVideo:false});
  assert.equal(sel.disabled,true);
  assert.equal(first.get('connect').disabled,true);
  first.manual();
  assert.equal(first.calls.length,4);
  assert.match(first.get('connect-error').textContent,/缺少原生视频组件/);

  // Restored across windows
  const second=await mount(storage);
  second.render();
  assert.equal(second.get('encoder-slots').value,'1');
  second.manual();
  assert.equal(second.calls[0][2].encoderSlots,1);
  second.get('encoder-slots').value='2';
  second.get('encoder-slots').onchange();
  assert.equal(data.get('uni-remote.encoderSlots'),'2');
  second.manual();
  assert.equal('encoderSlots' in second.calls[1][2],false);

  // Corrupted storage defaults safely to '2'
  data.set('uni-remote.encoderSlots','99');
  const third=await mount(storage);
  third.render();
  assert.equal(third.get('encoder-slots').value,'2');

  // Unavailable storage stays usable in memory with a toast warning
  t.mock.timers.enable({apis:['setTimeout']});
  const denied=()=>{throw Error('denied');};
  const noStore=await mount({getItem:denied,setItem:denied});
  noStore.render();
  noStore.get('encoder-slots').value='1';
  noStore.get('encoder-slots').onchange();
  assert.match(noStore.get('notice').textContent,/无法保存编码流水模式/);
  noStore.manual();
  assert.equal(noStore.calls[0][2].encoderSlots,1);
});

test('Perf HUD setEncoderSlots shows active 1-slot, default 2-slot, fallback warning, and resets cleanly',async t=>{
  class Element {
    children=[];dataset={};classList={toggle(){}};handlers={};
    setAttribute(k,v){this[k]=v;}
    append(...items){this.children.push(...items);}
    replaceChildren(...items){this.children=items;}
    addEventListener(type,fn){this.handlers[type]=fn;}
    get textContent(){return this.text??this.children.map(c=>c.textContent).join('');}
    set textContent(v){this.text=v;}
    find(id){if(this.id===id) return this; for(const n of this.children){const m=n.find(id); if(m) return m;}}
  }
  const {createPerformancePanel}=await import('../src/renderer/performance.mjs');
  const hud=new Element(),saved=global.document;
  t.after(()=>{if(saved===undefined) delete global.document; else global.document=saved;});
  global.document={getElementById:k=>k==='perf-hud'?hud:null,createElement:()=>new Element(),createElementNS:()=>new Element()};
  const panel=createPerformancePanel({video:{closest:()=>null,focus(){}}});
  const badge=hud.find('perf-encoder-slots');
  assert.equal(badge.hidden,true);

  panel.setTarget({width:3840,height:2160,fps:120},true);
  panel.setEncoderSlots(undefined,undefined);
  assert.equal(badge.hidden,false);
  assert.equal(badge.textContent,'2 帧流水');
  assert.equal(badge.dataset.tone,undefined);

  panel.setEncoderSlots(1,1);
  assert.equal(badge.hidden,false);
  assert.equal(badge.textContent,'1 帧零排队');
  assert.equal(badge.dataset.tone,'ok');

  panel.setEncoderSlots(1,undefined);
  assert.equal(badge.hidden,false);
  assert.match(badge.textContent,/2 帧流水.*未启用/);
  assert.equal(badge.dataset.tone,'warn');

  hud.inert=true;
  panel.setEncoderSlots(1,1);
  assert.equal(badge.hidden,true);
  hud.inert=false;

  panel.reset();
  assert.equal(badge.hidden,true);
  assert.equal(badge.textContent,'');

  panel.setTarget({width:3840,height:2160,fps:60},false);
  panel.setEncoderSlots(undefined,undefined);
  assert.equal(badge.hidden,true);
  panel.setEncoderSlots(1,1);
  assert.equal(badge.hidden,false);
  assert.equal(badge.dataset.tone,'warn');
});
