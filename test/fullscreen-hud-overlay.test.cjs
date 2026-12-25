'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {EventEmitter}=require('node:events');
const {resolveBitmapDimensions,createHudOverlayController}=require('../src/main/hud-overlay.cjs');

function makeImage({width,height,bitmap,scaleFactors,scaledSizes,empty=false}) {
  return {
    isEmpty:()=>empty,
    getSize:sf=>{
      if (sf!==undefined && scaledSizes && scaledSizes[sf]) return scaledSizes[sf];
      return {width,height};
    },
    ...(scaleFactors ? {getScaleFactors:()=>scaleFactors} : {}),
    toBitmap:()=>bitmap
  };
}

function deferred() {
  let resolve,reject;
  const promise=new Promise((res,rej)=>{resolve=res;reject=rej;});
  return {promise,resolve,reject};
}

async function flushMicrotasks(rounds=6) {
  for (let i=0;i<rounds;i++) await Promise.resolve();
}

// Mirrors Viewer.mm + Shader.h exact NDC and SDF math.
function computeHudUniform(hudRect,boundsW,boundsH,outputW,outputH) {
  const sx=outputW/boundsW;
  const sy=outputH/boundsH;
  const scale=0.5*(sx+sy);
  const hx=hudRect[0]*sx;
  const hy=hudRect[1]*sy;
  const hw=hudRect[2]*sx;
  const hh=hudRect[3]*sy;
  return {
    rectNdc:[
      2*hx/outputW-1,
      1-2*hy/outputH,
      2*(hx+hw)/outputW-1,
      1-2*(hy+hh)/outputH
    ],
    sizePx:[hw,hh],
    radiusPx:13*scale
  };
}

function evalHudSdfAlpha(u,v,sizeW,sizeH,radiusPx) {
  const halfW=Math.max(sizeW*0.5,0.5);
  const halfH=Math.max(sizeH*0.5,0.5);
  const r=Math.max(0,Math.min(radiusPx,Math.min(halfW,halfH)));
  const px=(u-0.5)*sizeW;
  const py=(v-0.5)*sizeH;
  const qx=Math.abs(px)-(halfW-r);
  const qy=Math.abs(py)-(halfH-r);
  const outLen=Math.hypot(Math.max(qx,0),Math.max(qy,0));
  const inDist=Math.min(Math.max(qx,qy),0);
  const dist=outLen+inDist-r;
  const t=Math.max(0,Math.min(1,(-dist-(-0.75))/(0.75-(-0.75))));
  return t*t*(3-2*t);
}

test('resolveBitmapDimensions handles 1x, 2x Retina, 3x, fractional HiDPI, and invalid inputs',()=>{
  // 1x display: getSize() == physical size
  const bmp1x=Buffer.alloc(440*500*4);
  assert.deepEqual(
    resolveBitmapDimensions(makeImage({width:440,height:500,bitmap:bmp1x}),bmp1x,440,500),
    {width:440,height:500}
  );

  // 2x Retina: getSize() returns DIP size, toBitmap() returns 2x physical pixels
  const bmp2x=Buffer.alloc(880*1000*4);
  assert.deepEqual(
    resolveBitmapDimensions(makeImage({width:440,height:500,bitmap:bmp2x}),bmp2x,440,500),
    {width:880,height:1000}
  );

  // 2x Retina with getScaleFactors() and getSize(sf)
  assert.deepEqual(
    resolveBitmapDimensions(
      makeImage({width:440,height:500,bitmap:bmp2x,scaleFactors:[1,2],scaledSizes:{1:{width:440,height:500},2:{width:880,height:1000}}}),
      bmp2x,440,500
    ),
    {width:880,height:1000}
  );

  // 2x Retina where getSize() already reports physical pixels
  assert.deepEqual(
    resolveBitmapDimensions(makeImage({width:880,height:1000,bitmap:bmp2x}),bmp2x,440,500),
    {width:880,height:1000}
  );

  // 3x scale factor
  const bmp3x=Buffer.alloc(300*450*4);
  assert.deepEqual(
    resolveBitmapDimensions(makeImage({width:100,height:150,bitmap:bmp3x}),bmp3x,100,150),
    {width:300,height:450}
  );

  // Fractional 1.5x HiDPI with ceil rounding on odd DIP dimensions
  const bmpFrac=Buffer.alloc(662*752*4);
  assert.deepEqual(
    resolveBitmapDimensions(makeImage({width:441,height:501,bitmap:bmpFrac}),bmpFrac,441,501),
    {width:662,height:752}
  );

  // Clipped Electron capture (actual captured height smaller than requested DIP height)
  const bmpClipped=Buffer.alloc(880*1700*4);
  assert.deepEqual(
    resolveBitmapDimensions(makeImage({width:440,height:850,bitmap:bmpClipped}),bmpClipped,440,900),
    {width:880,height:1700}
  );

  // Uint8Array input also accepted
  const u8=new Uint8Array(200*100*4);
  assert.deepEqual(
    resolveBitmapDimensions(makeImage({width:100,height:50,bitmap:u8}),u8,100,50),
    {width:200,height:100}
  );

  // Invalid / mismatched / empty / oversized inputs return null
  assert.equal(resolveBitmapDimensions(makeImage({width:440,height:500,bitmap:bmp1x,empty:true}),bmp1x,440,500),null);
  assert.equal(resolveBitmapDimensions(makeImage({width:440,height:500,bitmap:Buffer.alloc(0)}),Buffer.alloc(0),440,500),null);
  assert.equal(resolveBitmapDimensions(makeImage({width:440,height:500,bitmap:Buffer.alloc(12345)}),Buffer.alloc(12345),440,500),null);
  assert.equal(resolveBitmapDimensions(makeImage({width:440,height:500,bitmap:Buffer.alloc(100)}),Buffer.alloc(100),440,500),null);
  assert.equal(resolveBitmapDimensions(null,null,440,500),null);
  const oversized=Buffer.alloc(4097*1*4);
  assert.equal(resolveBitmapDimensions(makeImage({width:4097,height:1,bitmap:oversized}),oversized,4097,1),null);
});

test('hud-overlay controller captures fullscreen HUD, uploads 2x BGRA, and clears when bar revealed or closed',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const uploads=[];
  const captures=[];
  const viewer={
    hudOverlay(bmp,w,h,rect) {
      uploads.push({bmp,w,h,rect});
      return true;
    }
  };
  let allowed=true;
  const ctrl=createHudOverlayController({
    capturePage:async rect=>{
      captures.push(rect);
      const bmp=Buffer.alloc(rect.width*2*rect.height*2*4,0xab);
      return makeImage({width:rect.width,height:rect.height,bitmap:bmp});
    },
    getViewer:()=>viewer,
    isAllowed:()=>allowed
  });

  // Windowed layout -> clears overlay, does not capture.
  assert.equal(ctrl.onLayout([0,51,1512,898,1060,60,440,500],false),false);
  assert.equal(ctrl.isActive(),false);
  assert.equal(captures.length,0);
  assert.deepEqual(uploads.at(-1),{bmp:null,w:0,h:0,rect:[0,0,0,0]});

  // Fullscreen with bar hidden and HUD closed -> clears overlay, does not capture.
  assert.equal(ctrl.onLayout([0,0,1512,949,0,0,0,0],true),false);
  assert.equal(captures.length,0);
  assert.deepEqual(uploads.at(-1),{bmp:null,w:0,h:0,rect:[0,0,0,0]});

  // Fullscreen with bar hidden and HUD open (fractional height rounded via floor/ceil).
  assert.equal(ctrl.onLayout([0,0,1512,949,1060,60,440,500.25],true),true);
  assert.equal(ctrl.isActive(),true);
  await flushMicrotasks();
  assert.equal(captures.length,1);
  assert.deepEqual(captures[0],{x:1060,y:60,width:440,height:501});
  assert.equal(uploads.at(-1).w,880);
  assert.equal(uploads.at(-1).h,1002);
  assert.deepEqual(uploads.at(-1).rect,[1060,60,440,501]);
  assert.equal(uploads.at(-1).bmp.byteLength,880*1002*4);

  // Redundant identical layout call does not trigger an unnecessary extra capture.
  assert.equal(ctrl.onLayout([0,0,1512,949,1060,60,440,500.25],true),true);
  await flushMicrotasks();
  assert.equal(captures.length,1);

  // Top bar revealed (rect.y = 51) -> clears immediately.
  assert.equal(ctrl.onLayout([0,51,1512,898,1060,111,440,500],true),false);
  assert.equal(ctrl.isActive(),false);
  assert.deepEqual(uploads.at(-1),{bmp:null,w:0,h:0,rect:[0,0,0,0]});

  // Bar hidden again + login/authentication active -> must NEVER capture and must clear!
  allowed=false;
  assert.equal(ctrl.onLayout([0,0,1512,949,1060,60,440,500],true),false);
  assert.equal(ctrl.isActive(),false);
  assert.equal(captures.length,1);
  assert.deepEqual(uploads.at(-1),{bmp:null,w:0,h:0,rect:[0,0,0,0]});
});

test('hud-overlay controller coalesces markDirty bursts, enforces single in-flight capture, and schedules 1 follow-up',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const uploads=[];
  let activeCount=0, maxConcurrent=0;
  const pending=[];
  const viewer={
    hudOverlay(bmp,w,h,rect) {
      uploads.push({w,h,rect,cleared:bmp===null});
      return true;
    }
  };
  const ctrl=createHudOverlayController({
    minIntervalMs:60,
    capturePage:rect=>{
      activeCount++;
      maxConcurrent=Math.max(maxConcurrent,activeCount);
      const d=deferred();
      pending.push({rect,resolve:val=>{activeCount--;d.resolve(val);}});
      return d.promise;
    },
    getViewer:()=>viewer,
    isAllowed:()=>true
  });

  // Opening HUD launches capture #1 immediately.
  ctrl.onLayout([0,0,1512,949,1060,60,440,500],true);
  assert.equal(pending.length,1);
  assert.equal(maxConcurrent,1);

  // Burst of 10 markDirty() calls while capture #1 is in flight must not launch capture #2.
  for (let i=0;i<10;i++) assert.equal(ctrl.markDirty(),true);
  t.mock.timers.tick(20);
  assert.equal(pending.length,1);
  assert.equal(maxConcurrent,1);

  // Complete capture #1 at t=20ms: follow-up capture #2 is throttled to t=60ms (40ms remaining).
  const bmp=Buffer.alloc(880*1000*4);
  pending.shift().resolve(makeImage({width:440,height:500,bitmap:bmp}));
  await flushMicrotasks();
  assert.equal(uploads.length,1);
  assert.equal(uploads[0].cleared,false);
  assert.equal(pending.length,0);

  t.mock.timers.tick(39);
  assert.equal(pending.length,0);
  t.mock.timers.tick(1);
  assert.equal(pending.length,1);
  assert.equal(maxConcurrent,1);

  // Complete capture #2: no more dirty marks -> no further captures.
  pending.shift().resolve(makeImage({width:440,height:500,bitmap:bmp}));
  await flushMicrotasks();
  assert.equal(uploads.length,2);
  t.mock.timers.tick(1000);
  assert.equal(pending.length,0);

  // After 1000ms (> 60ms), next 1 Hz stats markDirty() captures immediately.
  ctrl.markDirty();
  assert.equal(pending.length,1);
  pending.shift().resolve(makeImage({width:440,height:500,bitmap:bmp}));
  await flushMicrotasks();
  assert.equal(uploads.length,3);
});

test('hud-overlay controller clear() cancels timers and discards stale in-flight captures via epoch',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const uploads=[];
  const pending=[];
  const viewer={
    hudOverlay(bmp,w,h,rect) {
      uploads.push({cleared:bmp===null,w,h,rect});
      return true;
    }
  };
  const ctrl=createHudOverlayController({
    minIntervalMs:60,
    capturePage:rect=>{
      const d=deferred();
      pending.push({rect,d});
      return d.promise;
    },
    getViewer:()=>viewer,
    isAllowed:()=>true
  });

  // Start capture #1, then clear() before it resolves.
  ctrl.onLayout([0,0,1512,949,1060,60,440,500],true);
  assert.equal(pending.length,1);
  ctrl.clear();
  assert.equal(ctrl.isActive(),false);
  assert.equal(uploads.length,1);
  assert.equal(uploads[0].cleared,true);

  // Stale capture #1 resolves late -> MUST be discarded (no upload!).
  pending.shift().d.resolve(makeImage({width:440,height:500,bitmap:Buffer.alloc(880*1000*4)}));
  await flushMicrotasks();
  assert.equal(uploads.length,1);

  // Re-open, clear while in flight, then re-open BEFORE old capture resolves ->
  // old capture is discarded AND a fresh capture runs for the new epoch!
  ctrl.onLayout([0,0,1512,949,1060,60,440,500],true);
  assert.equal(pending.length,1);
  ctrl.clear();
  ctrl.onLayout([0,0,1512,949,1060,60,440,620],true);
  assert.equal(pending.length,1); // still waiting on old promise to settle

  pending.shift().d.resolve(makeImage({width:440,height:500,bitmap:Buffer.alloc(880*1000*4)}));
  await flushMicrotasks();
  t.mock.timers.tick(60);
  assert.equal(pending.length,1);
  assert.deepEqual(pending[0].rect,{x:1060,y:60,width:440,height:620});
  pending.shift().d.resolve(makeImage({width:440,height:620,bitmap:Buffer.alloc(880*1240*4)}));
  await flushMicrotasks();
  assert.equal(uploads.at(-1).cleared,false);
  assert.equal(uploads.at(-1).h,1240);
});

test('hud-overlay controller falls back to clearing native overlay on capture error or empty/mismatched bitmap',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const uploads=[];
  const viewer={
    hudOverlay(bmp,w,h,rect) {
      uploads.push({cleared:bmp===null,w,h,rect});
      return true;
    }
  };
  let mode='ok';
  const ctrl=createHudOverlayController({
    minIntervalMs:60,
    capturePage:async rect=>{
      if (mode==='throw') throw Error('compositor unavailable');
      if (mode==='empty') return makeImage({width:0,height:0,bitmap:Buffer.alloc(0),empty:true});
      if (mode==='mismatch') return makeImage({width:rect.width,height:rect.height,bitmap:Buffer.alloc(123)});
      return makeImage({width:rect.width,height:rect.height,bitmap:Buffer.alloc(rect.width*rect.height*4)});
    },
    getViewer:()=>viewer,
    isAllowed:()=>true
  });

  // Initial capture succeeds.
  ctrl.onLayout([0,0,1512,949,1060,60,440,500],true);
  await flushMicrotasks();
  assert.equal(uploads.at(-1).cleared,false);

  // Subsequent capture rejects -> clears native overlay so Viewer.mm falls back to _layer.mask.
  mode='throw';
  t.mock.timers.tick(100);
  ctrl.markDirty();
  await flushMicrotasks();
  assert.equal(uploads.at(-1).cleared,true);

  // Empty image -> clears native overlay.
  mode='empty';
  t.mock.timers.tick(100);
  ctrl.markDirty();
  await flushMicrotasks();
  assert.equal(uploads.at(-1).cleared,true);

  // Mismatched bitmap length -> clears native overlay.
  mode='mismatch';
  t.mock.timers.tick(100);
  ctrl.markDirty();
  await flushMicrotasks();
  assert.equal(uploads.at(-1).cleared,true);

  // Recovery when capture succeeds again.
  mode='ok';
  t.mock.timers.tick(100);
  ctrl.markDirty();
  await flushMicrotasks();
  assert.equal(uploads.at(-1).cleared,false);
  assert.equal(uploads.at(-1).w,440);
  assert.equal(uploads.at(-1).h,500);
});

function loadNativeVideoWithMockKoffi({includeHudOverlay=true}={}) {
  const source=fs.readFileSync(path.resolve(__dirname,'../src/main/native-video.cjs'),'utf8');
  const hudCalls=[];
  class FakeSocket extends EventEmitter {
    pipe(dest){return dest;}
    unpipe(){}
    destroy(){this.destroyed=true;}
  }
  const fakeLib={
    func(sig) {
      const name=sig.match(/([a-z0-9_]+)\s*\(/)?.[1];
      if (name==='ur_hud_overlay') {
        if (!includeHudOverlay) throw Error('missing symbol');
        return (...args)=>hudCalls.push(args);
      }
      if (name==='ur_version') return ()=>1;
      if (name==='ur_open' || name==='ur_open_login_viewer' || name==='ur_open_login') {
        return (...args)=>{
          const fdBuf=args.at(-1);
          if (Buffer.isBuffer(fdBuf)) fdBuf.writeInt32LE(42,0);
          return {ptr:name};
        };
      }
      if (name==='ur_status') return ()=>1;
      if (name==='ur_metrics') return ()=>0;
      if (name==='ur_login_visible' || name==='ur_login_source_ready') return ()=>true;
      if (name==='ur_flash_enable') return ()=>true;
      return ()=>true;
    }
  };
  const mod={exports:{}};
  vm.runInNewContext(source,{
    module:mod,
    Buffer,
    Uint8Array,
    require(name) {
      if (name==='koffi') return {load:()=>fakeLib};
      if (name==='node:net') return {Socket:FakeSocket};
      if (name==='node:fs') return {closeSync(){}};
      if (name==='node:path' || name==='node:os') return {};
      throw Error('unexpected dependency: '+name);
    },
    setInterval(){return 1;},
    clearInterval(){},
    setTimeout(){return 1;},
    clearTimeout(){}
  });
  const fakeWin={getNativeWindowHandle:()=>Buffer.alloc(8,1)};
  const launch=mod.exports.loadVideo('/fake/UniVideo.dylib',fakeWin,1,{flashLab:true});
  return {launch,hudCalls,FakeSocket};
}

test('native-video loadVideo binds ur_hud_overlay, validates inputs, and refuses login/host/trial/stopped handles',()=>{
  const format={width:3840,height:2160,fps:120,kbps:100000,codec:'H265'};
  const loginFormat={width:1920,height:1080,fps:30,kbps:40000,codec:'H265'};

  // 1. Old dylib lacking ur_hud_overlay exposes hudOverlay=false and returns false cleanly.
  const oldFx=loadNativeVideoWithMockKoffi({includeHudOverlay:false});
  assert.equal(oldFx.launch.hudOverlay,false);
  const oldViewer=oldFx.launch({
    role:'viewer',format,socket:new oldFx.FakeSocket(),authentication:false,
    onReady(){},onSample(){},onError(){}
  });
  assert.equal(oldViewer.hudOverlay(Buffer.alloc(16),2,2,[0,0,2,2]),false);
  assert.equal(oldViewer.hudOverlay(null,0,0,[0,0,0,0]),false);
  oldViewer.stop();

  // 2. New dylib with ur_hud_overlay exposes hudOverlay=true and enforces all guards.
  const fx=loadNativeVideoWithMockKoffi({includeHudOverlay:true});
  assert.equal(fx.launch.hudOverlay,true);

  const viewer=fx.launch({
    role:'viewer',format,socket:new fx.FakeSocket(),authentication:false,
    onReady(){},onSample(){},onError(){}
  });
  const goodBuf=Buffer.alloc(4*4*4,0x55);
  assert.equal(viewer.hudOverlay(goodBuf,4,4,[1060,60,440,500]),true);
  assert.equal(fx.hudCalls.length,1);
  assert.equal(fx.hudCalls[0][1],goodBuf);
  assert.deepEqual(fx.hudCalls[0].slice(2),[4,4,1060,60,440,500]);

  // Explicit clear works.
  assert.equal(viewer.hudOverlay(null,0,0,[0,0,0,0]),true);
  assert.equal(fx.hudCalls.length,2);
  assert.equal(fx.hudCalls[1][1],null);
  assert.deepEqual(fx.hudCalls[1].slice(2),[0,0,0,0,0,0]);

  // Invalid dimensions / buffer length / rect must be refused without calling native.
  assert.equal(viewer.hudOverlay(goodBuf,4,3,[1060,60,440,500]),false);
  assert.equal(viewer.hudOverlay(Buffer.alloc(0),0,0,[1060,60,440,500]),false);
  assert.equal(viewer.hudOverlay(Buffer.alloc(4097*4),4097,1,[0,0,10,10]),false);
  assert.equal(viewer.hudOverlay(goodBuf,4,4,[-1,60,440,500]),false);
  assert.equal(viewer.hudOverlay(goodBuf,4,4,[1060,60,0,500]),false);
  assert.equal(viewer.hudOverlay(goodBuf,4,4,[1060,60,NaN,500]),false);
  assert.equal(viewer.hudOverlay('not-a-buffer',4,4,[0,0,4,4]),false);
  assert.equal(fx.hudCalls.length,2);

  // Stopped handle refuses all calls.
  viewer.stop();
  assert.equal(viewer.hudOverlay(goodBuf,4,4,[1060,60,440,500]),false);
  assert.equal(viewer.hudOverlay(null,0,0,[0,0,0,0]),false);
  assert.equal(fx.hudCalls.length,2);

  // Authentication/login viewer MUST refuse hudOverlay completely.
  const loginViewer=fx.launch({
    role:'viewer',format:loginFormat,socket:new fx.FakeSocket(),authentication:true,
    onReady(){},onSample(){},onError(){}
  });
  assert.equal(loginViewer.hudOverlay(goodBuf,4,4,[1060,60,440,500]),false);
  assert.equal(loginViewer.hudOverlay(null,0,0,[0,0,0,0]),false);
  assert.equal(fx.hudCalls.length,2);
  loginViewer.stop();

  // Host handle MUST refuse hudOverlay completely.
  const host=fx.launch({
    role:'host',format,displayId:1,socket:new fx.FakeSocket(),authentication:false,
    onReady(){},onSample(){},onError(){}
  });
  assert.equal(host.hudOverlay(goodBuf,4,4,[1060,60,440,500]),false);
  assert.equal(fx.hudCalls.length,2);
  host.stop();

  // Flash-lab trial viewer MUST refuse hudOverlay completely.
  const trialViewer=fx.launch({
    role:'viewer',format,socket:new fx.FakeSocket(),authentication:false,trialMode:0,
    onReady(){},onSample(){},onError(){}
  });
  assert.equal(trialViewer.hudOverlay(goodBuf,4,4,[1060,60,440,500]),false);
  assert.equal(fx.hudCalls.length,2);
  trialViewer.stop();
});

test('Metal HUD NDC mapping and 13pt rounded-box SDF match across 1x and 2x displays',()=>{
  const displays=[
    {name:'14" MBP native notch fullscreen @ 2x',bw:1512,bh:949,ow:3024,oh:1898,hud:[1060,60,440,500]},
    {name:'4K external display @ 2x',bw:1920,bh:1080,ow:3840,oh:2160,hud:[1468,60,440,520]},
    {name:'1080p display @ 1x',bw:1920,bh:1080,ow:1920,oh:1080,hud:[1468,60,440,520]}
  ];
  for (const d of displays) {
    const u=computeHudUniform(d.hud,d.bw,d.bh,d.ow,d.oh);
    const scale=d.ow/d.bw;
    const [ndcL,ndcT,ndcR,ndcB]=u.rectNdc;
    // Map Metal NDC back to top-left framebuffer pixels.
    const pxL=(ndcL+1)*0.5*d.ow;
    const pxR=(ndcR+1)*0.5*d.ow;
    const pxT=(1-ndcT)*0.5*d.oh;
    const pxB=(1-ndcB)*0.5*d.oh;
    assert(Math.abs(pxL-d.hud[0]*scale)<1e-9,d.name);
    assert(Math.abs(pxR-(d.hud[0]+d.hud[2])*scale)<1e-9,d.name);
    assert(Math.abs(pxT-d.hud[1]*scale)<1e-9,d.name);
    assert(Math.abs(pxB-(d.hud[1]+d.hud[3])*scale)<1e-9,d.name);
    assert.equal(u.radiusPx,13*scale,d.name);

    // Center is 100% opaque; all 4 quad corners outside 13pt arc are 0% alpha.
    assert.equal(evalHudSdfAlpha(0.5,0.5,u.sizePx[0],u.sizePx[1],u.radiusPx),1,d.name);
    for (const [cu,cv] of [[0,0],[1,0],[0,1],[1,1]]) {
      assert.equal(evalHudSdfAlpha(cu,cv,u.sizePx[0],u.sizePx[1],u.radiusPx),0,`${d.name} corner (${cu},${cv})`);
    }
    // Exactly on the rounded corner arc has dist == 0 -> alpha == 0.5 (smooth 1px AA).
    const r=u.radiusPx;
    const arcX=(r-r*Math.SQRT1_2)/u.sizePx[0];
    const arcY=(r-r*Math.SQRT1_2)/u.sizePx[1];
    assert(Math.abs(evalHudSdfAlpha(arcX,arcY,u.sizePx[0],u.sizePx[1],u.radiusPx)-0.5)<1e-6,d.name);
  }
});

test('compiled UniVideo.dylib exports ur_hud_overlay symbol and Koffi ABI matches when available',t=>{
  const dylib=path.resolve(__dirname,'../work/native/UniVideo.dylib');
  if (process.platform!=='darwin' || process.arch!=='arm64' || !fs.existsSync(dylib)) {
    t.skip('UniVideo.dylib not built in this environment');
    return;
  }
  const symbols=execFileSync('nm',['-gU',dylib],{encoding:'utf8'});
  assert.match(symbols,/\b_ur_hud_overlay\b/);

  let koffi=null;
  try { koffi=require('koffi'); } catch {}
  if (koffi) {
    const lib=koffi.load(dylib);
    const fn=lib.func('void ur_hud_overlay(void *, const uint8_t *, int, int, double, double, double, double)');
    // Calling with nullptr endpoint is a safe no-op, proving symbol export + Koffi marshalling for both null & Buffer.
    fn(null,null,0,0,0,0,0,0);
    fn(null,Buffer.alloc(16,0xff),2,2,10,20,2,2);
  }
});
