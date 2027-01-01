'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {crc32,inflateSync}=require('node:zlib');
const {randomBytes}=require('node:crypto');
const {EventEmitter}=require('node:events');
const {setImmediate:drain}=require('node:timers/promises');
const {Controller}=require('../src/main/session.cjs');
const {encodeCursorPng,createCursorCache,cursorMessage,readCursor,STD_CURSORS,isStandardCursor}=require('../src/main/cursor-png.cjs');
const {setup,desktop,peer}=require('./cursor-ui-fixture.cjs');

const custom={visible:true,stdCode:0,id:'00112233aabbccdd',w:4,h:2,hx:1,hy:0,scale:2,rgba:Buffer.alloc(32,128)};
const full=cursorMessage(custom,createCursorCache());
const ref={type:'cursor',visible:true,id:custom.id};
const std={type:'cursor',visible:true,std:'ew-resize'};
const hidden={type:'cursor',visible:false};

test('cursor PNG has canonical RGBA chunks, CRCs, unfiltered rows and bounded dimensions',()=>{
  const bytes=Buffer.from(full.png,'base64');
  assert.equal(bytes.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  let offset=8;
  for (const name of ['IHDR','IDAT','IEND']) {
    const n=bytes.readUInt32BE(offset);
    assert.equal(bytes.toString('ascii',offset+4,offset+8),name);
    const data=bytes.subarray(offset+8,offset+8+n);
    assert.equal(crc32(bytes.subarray(offset+4,offset+8+n)),bytes.readUInt32BE(offset+8+n));
    if (name==='IHDR') assert.equal(data.toString('hex'),'00000004000000020806000000');
    if (name==='IDAT') {
      const row=Buffer.concat([Buffer.from([0]),custom.rgba.subarray(0,16)]);
      assert.deepEqual(inflateSync(data),Buffer.concat([row,row]));
    }
    if (name==='IEND') assert.equal(n,0);
    offset+=12+n;
  }
  assert.equal(offset,bytes.length);
  for (const n of [0,-1,129,NaN,Infinity,'1',.5]) {
    assert.throws(()=>encodeCursorPng(n,1,Buffer.alloc(4)),RangeError);
    assert.throws(()=>encodeCursorPng(1,n,Buffer.alloc(4)),RangeError);
  }
  assert.throws(()=>encodeCursorPng(2,1,Buffer.alloc(4)),RangeError);
  const large=cursorMessage({...custom,w:128,h:128,rgba:randomBytes(128*128*4)},createCursorCache());
  assert(large.png.length<=65536 && readCursor(large));
});

test('cursor cache refreshes hits and evicts least recently used after 64 entries',()=>{
  const cache=createCursorCache();
  for (let i=0;i<64;i++) cache.set(i,i);
  assert.equal(cache.get(0),0);
  cache.set(64,64);
  assert.equal(cache.size,64);
  assert.equal(cache.get(1),undefined);
  assert.equal(cache.get(0),0);
  cache.clear();
  assert.equal(cache.size,0);
  assert.equal(STD_CURSORS.length,28);
  assert.equal(STD_CURSORS[5],'ew-resize');
  assert.equal(STD_CURSORS[27],'help');
  assert(!isStandardCursor(null) && !isStandardCursor('url(x)'));
});

function endpoint(t,role,cursorMode,queue) {
  const link=Object.assign(new EventEmitter(),{
    peer,peerId:peer.id,ready:true,trustedReconnect:true,nativeVideo:true,displayRecovery:true,sent:[],
    send(msg){this.sent.push(msg);return true;},
    openVideo(use){use({});return true;},
    close(reason){this.ready=false;this.emit('close',reason);}
  });
  const state={enabled:true,devices:[],platform:'darwin'};
  const fx={link,state,events:[],polls:0};
  const native=Object.assign(options=>{
    fx.video=options;
    return {stop(){},pollCursor(){fx.polls++;return queue.shift();}};
  },{localCursor:true});
  const c=fx.c=new Controller({
    state,native,isLocal:()=>true,update(){},emit(){},onEnd(){},onPair(){},
    pairing:{trusted:()=>[peer],dial:()=>link},
    prepare:()=>({input:{handle:()=>true,releaseAll(){}},
      display:{id:1,bounds:{width:1920,height:1080},scaleFactor:1,displayFrequency:60}})
  });
  c.on('cursor',e=>fx.events.push(e));
  t.after(()=>c.stop());
  if (role==='viewer') c.connect(peer.host,peer.port,{width:1920,height:1080,fps:60,cursorMode});
  else c.incoming(link,peer.host);
  link.emit('ready');
  return fx;
}
async function connect(t,mode='local',queue=[]) {
  const host=endpoint(t,'host',mode,queue),viewer=endpoint(t,'viewer',mode,[]);
  host.link.emit('message',viewer.link.sent.shift());
  await drain();
  viewer.link.emit('message',host.link.sent.shift());
  viewer.link.emit('message',std);
  assert.equal(viewer.events.length,0);
  viewer.video.onReady();
  host.video.onReady();
  assert.equal(host.polls,0);
  host.link.emit('message',viewer.link.sent.shift());
  assert.equal(host.state.session.phase,'streaming');
  return {host,viewer};
}
test('host polls immediately, coalesces input at 4 ms, deduplicates PNGs and stops both timers',async t=>{
  t.mock.timers.enable({apis:['setTimeout','setInterval']});
  const {host}=await connect(t,'local',[custom,custom,{visible:true,stdCode:5},{visible:false}]);
  const input=type=>host.link.emit('message',{type:'input',event:{type,x:.5,y:.5}});
  assert.deepEqual(host.link.sent,[full]);
  input('move');input('button');input('move');
  t.mock.timers.tick(3);
  assert.equal(host.polls,1);
  t.mock.timers.tick(1);
  assert.equal(host.polls,2);
  assert.deepEqual(host.link.sent.at(-1),ref);
  t.mock.timers.tick(12);
  assert.deepEqual(host.link.sent.at(-1),std);
  t.mock.timers.tick(16);
  assert.deepEqual(host.link.sent,[full,ref,std,hidden]);
  input('button');
  host.link.close();
  t.mock.timers.tick(100);
  assert.equal(host.polls,4);
});
test('display interruption retires the polling epoch and discards delayed input',async t=>{
  t.mock.timers.enable({apis:['setTimeout','setInterval']});
  const {host}=await connect(t);
  host.link.emit('message',{type:'input',event:{type:'move'}});
  assert(host.c.active.recoverDisplay());
  t.mock.timers.tick(50);
  assert.equal(host.polls,1);
});
test('viewer strictly validates messages and gates by role, phase, login, trial and negotiated mode',async t=>{
  const {host,viewer}=await connect(t);
  const send=msg=>viewer.link.emit('message',msg);
  for (const msg of [std,hidden,full,ref]) send(msg);
  const id=viewer.state.session.id;
  assert.deepEqual(viewer.events,[std,hidden,full,ref].map(({type,...cursor})=>({id,cursor})));
  send({...full,hx:199,hy:-10});
  assert.deepEqual([viewer.events.at(-1).cursor.hx,viewer.events.at(-1).cursor.hy],[1,0]);
  for (const msg of [{...hidden,visible:0},{...hidden,std:'text'},{...std,std:'url(x)'},{...std,trial:true},
    {...ref,id:'short'},{...ref,id:'z'.repeat(16)},{...ref,id:12},{...ref,w:1},{...full,w:0},{...full,w:129},
    {...full,h:1.1},{...full,w:2},{...full,hx:Infinity},{...full,hy:null},{...full,scale:4.01},{...full,scale:.49},
    {...full,png:'a'.repeat(65540)},{...full,png:'AAAA'},{...full,png:full.png.slice(0,-4)+'!!!!'},
    {...full,png:full.png.slice(0,-4)+'AAAA'}]) send(msg);
  viewer.state.session.authentication=true;send(std);
  viewer.state.session.authentication=false;
  viewer.c.active.trial='test';send(hidden);
  viewer.c.active.trial=undefined;
  host.link.emit('message',std);
  assert.equal(host.events.length,0);
  assert.equal(viewer.events.length,5);
  assert(viewer.link.ready && host.link.ready);
  const remote=await connect(t,'remote');
  remote.viewer.link.emit('message',std);
  assert.equal(remote.viewer.events.length,0);
  assert.equal(remote.host.polls,0);
});

test('local cursor follows hover, captured drags, toolbar, focus, UAC and session lifecycle',async t=>{
  const {state,video,move,css,setCursor,bar}=await setup(t);
  const local={...desktop,video:{...desktop.video,cursorMode:'local'}};
  const active=()=>video.classList.has('synced-pointer');
  state(local);
  document.activeElement=bar;
  setCursor(std);
  assert(!active());
  move();assert(active());assert.equal(css(),'ew-resize');
  setCursor({visible:true,std:'url(evil)'});assert.equal(css(),'ew-resize');
  move(450,120);assert(!active());assert.equal(css(),undefined);
  move();setCursor(hidden);assert.equal(css(),'none');
  for (const [target,name] of [[video,'pointerleave'],[window,'blur'],[bar,'pointerenter'],[document,'visibilitychange']]) {
    target.dispatchEvent(new Event(name));assert(!active());move();assert(active());
  }
  document.hidden=true;move();assert(!active());
  document.hidden=false;move();
  video.hasPointerCapture=()=>true;
  video.dispatchEvent(new Event('pointerleave'));move(450,120);assert(active());
  video.hasPointerCapture=()=>false;
  video.dispatchEvent(Object.assign(new Event('lostpointercapture'),{clientX:450,clientY:120}));
  assert(!active());
  move();assert(active());
  state({...local,hostDesktopState:'uacBlocked'});
  assert.equal(video.inert,false);
  assert(!active());assert.equal(css(),undefined);
  move();setCursor(std);assert(!active());assert.equal(css(),undefined);
  state(local);move();assert(active());assert.equal(css(),'ew-resize');
  assert.equal(document.activeElement,bar);
  state(desktop);assert(!active());assert.equal(css(),undefined);
  state({...local,id:'next'});move();assert.equal(css(),'default');
  state(null);assert(!active());
});

test('custom cursor preloads in wire order, ignores stale loads and reuses cached images',async t=>{
  const {state,video,move,css,setCursor}=await setup(t);
  const local={...desktop,video:{...desktop.video,cursorMode:'local'}};
  const images=[],old=global.Image;
  global.Image=class {constructor(){images.push(this);}};
  t.after(()=>{if (old) global.Image=old;else delete global.Image;});
  state(local);move();setCursor(full);setCursor(std);
  images[0].onload();assert.equal(css(),'ew-resize');
  setCursor(ref);assert.match(css(),/^image-set\(url\("data:image\/png;base64,.*"\) 2x\) 1 0, default$/);
  assert.equal(images.length,1);
  const other={...full,id:'1234567890abcdef',scale:1};
  setCursor(other);setCursor(std);setCursor({visible:true,id:other.id});
  images[1].onload();assert.match(css(),/^url\(/);
  setCursor(full);
  state({...local,id:'new'});move();images[2].onload();setCursor(ref);
  assert.equal(css(),'default');assert(video.classList.has('synced-pointer'));
});
