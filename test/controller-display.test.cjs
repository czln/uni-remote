'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {computeControllerDisplay:compute,readControllerDisplay:read}=require('../src/main/controller-display.cjs');

const size=(width,height)=>({width,height});
const mac={platform:'darwin',id:42,internal:true,bounds:{x:0,y:0,...size(1512,982)},scaleFactor:2};
const metrics={screenNumber:mac.id,frameWidth:1512,frameHeight:982,scaleFactor:2,safeTop:32,visibleTop:33,menuBarVisibleInFullscreen:false};

test('14-inch MacBook Pro uses the notch and menu area, never the bottom or side Dock',()=>{
  for (const [visibleTop,lowHeight,highHeight] of [[33,948,1898],[37,944,1890]]) {
    for (const [x,bottom] of [[0,72],[67,0],[0,0]]) {
      const workArea={x,y:visibleTop,...size(1512-x,982-visibleTop-bottom)};
      const expected={displayId:42,scaleFactor:2,fullscreen:size(3024,highHeight),
        low:size(1512,lowHeight),high:size(3024,highHeight)};
      assert.deepEqual(compute({...mac,workArea,scaleFactor:1,macScreenMetrics:{...metrics,visibleTop}}),expected);
      assert.deepEqual(compute({...mac,workArea}),expected);
    }
  }
  assert.deepEqual(compute({...mac,macScreenMetrics:{...metrics,visibleTop:0}}).high,size(3024,1900));
});

test('unnotched Mac displays reserve only a permanently visible fullscreen menu',()=>{
  for (const [width,height,scaleFactor,internal] of [[1440,900,2,true],[1920,1080,2,false],
      [2560,1440,2,false],[2560,1440,1,false],[1920,1080,1,false]]) {
    const bounds={x:1500,y:-height,width,height};
    const workArea={x:1560,y:25-height,width:width-60,height:height-110};
    for (const menuBarVisibleInFullscreen of [true,false]) {
      const macScreenMetrics={screenNumber:mac.id,frameWidth:width,frameHeight:height,scaleFactor,safeTop:0,visibleTop:25,menuBarVisibleInFullscreen};
      const result=compute({...mac,bounds,workArea,internal,macScreenMetrics});
      assert.deepEqual(result.fullscreen,size(width*scaleFactor,(height-(menuBarVisibleInFullscreen?25:0))*scaleFactor));
    }
    assert.deepEqual(compute({...mac,bounds,workArea,internal,scaleFactor}).fullscreen,size(width*scaleFactor,height*scaleFactor));
  }
});

test('Windows ignores the taskbar, rounds physical pixels, and floors both tiers to even sizes',()=>{
  for (const [scaleFactor,w,h,hiW,hiH] of [[1.25,2048,1152,2560,1440],[1.5,1707,960,2560,1440],
      [1.75,1463,823,2560,1440],[2,1920,1080,3840,2160],[2.5,1536,864,3840,2160]]) {
    const display=compute({platform:'win32',id:3,bounds:size(w,h),workArea:size(w,h-40),scaleFactor});
    assert.deepEqual(display.fullscreen,size(Math.round(w*scaleFactor),Math.round(h*scaleFactor)));
    assert.deepEqual(display.high,size(hiW,hiH));
    assert.deepEqual(display.low,size(w-w%2,h-h%2));
  }
});

test('1x performance tiers keep ultrawide aspect and collapse at 1080p and below',()=>{
  for (const [w,h,low] of [[3840,2160,size(1920,1080)],[3440,1440,size(2580,1080)],
      [2560,1440,size(1920,1080)],[1920,1080,null],[1366,768,null],[640,480,null]]) {
    const display=compute({platform:'win32',bounds:size(w,h),scaleFactor:1});
    assert.deepEqual(display.high,size(w,h));
    assert.deepEqual(display.low,low);
  }
  assert.equal(compute({bounds:size(638,480)}),null);
  assert.equal(compute({bounds:size(640,479)}),null);
  assert.equal(compute({bounds:size(1366,768),scaleFactor:NaN}).scaleFactor,1);
});

test('16-inch MacBook Pro, 5K and custom caps preserve aspect and eliminate duplicate tiers',()=>{
  const large=compute({...mac,bounds:size(1728,1117),macScreenMetrics:{...metrics,frameWidth:1728,frameHeight:1117}});
  assert.deepEqual(large.fullscreen,size(3456,2168));
  assert.deepEqual(large.high,size(3442,2160));
  assert.deepEqual(large.low,size(1728,1084));
  const five=compute({...mac,bounds:size(2560,1440)});
  assert.deepEqual(five.fullscreen,size(5120,2880));
  assert.deepEqual(five.high,size(3840,2160));
  assert.deepEqual(five.low,size(2560,1440));
  assert.equal(compute({...mac,bounds:size(2560,1440),maxWidth:1920,maxHeight:1080}).low,null);
});

test('live content overrides predictions, calibrates only the matched screen and follows display changes',()=>{
  let display=mac,full=true,measured=metrics;
  const rect={x:25,y:55,...size(900,600)},handle=Buffer.alloc(8,1);
  const topExclusionCache=new Map();
  const win={getBounds:()=>rect,isFullScreen:()=>full,getNativeWindowHandle:()=>handle,getContentBounds:()=>size(1512,945)};
  const screen={getDisplayMatching:r=>r===rect ? display : null};
  const native={windowScreenMetrics:v=>v===handle ? measured : null};
  const current=()=>read({win,screen,native,platform:'darwin',topExclusionCache});
  assert.deepEqual(current().high,size(3024,1890));
  assert.deepEqual(topExclusionCache.get(42),{top:37,width:1512,height:982,
    safeTop:32,visibleTop:33,menuBarVisibleInFullscreen:false});
  full=false;
  assert.deepEqual(current().low,size(1512,944));
  display={id:11,bounds:size(1920,1080),scaleFactor:1};
  measured=null;
  assert.equal(current().low,null);
  display={...display,scaleFactor:2};
  assert.deepEqual(current().high,size(3840,2160));
  display=mac;
  measured=metrics;
  assert.deepEqual(current().high,size(3024,1890));
  native.windowScreenMetrics=()=>{throw Error('unavailable');};
  assert.deepEqual(current().high,size(3024,1964));
  assert.equal(topExclusionCache.has(42),false);
  display=null;
  assert.equal(current(),null);
});


test('a stale Mac screen cannot supply scale or insets for another monitor',()=>{
  const bounds={x:1512,y:-1080,...size(1920,1080)};
  const display={platform:'darwin',id:11,bounds,internal:false,scaleFactor:1};
  const expected={displayId:11,scaleFactor:1,fullscreen:size(1920,1080),low:null,high:size(1920,1080)};
  const sameSize={...metrics,screenNumber:display.id,frameWidth:1920,frameHeight:1080};
  for (const mismatch of [metrics,{...sameSize,screenNumber:42},{...sameSize,screenNumber:undefined},
      {...sameSize,frameWidth:1918},{...sameSize,frameHeight:1082}]) {
    assert.deepEqual(compute({...display,macScreenMetrics:mismatch}),expected);
    const win={getBounds:()=>bounds,getNativeWindowHandle:()=>1,isFullScreen:()=>true,getContentBounds:()=>bounds};
    const topExclusionCache=new Map();
    assert.deepEqual(read({win,screen:{getDisplayMatching:()=>display},native:{windowScreenMetrics:()=>mismatch},
      platform:'darwin',topExclusionCache}),expected);
    assert.equal(topExclusionCache.get(11).safeTop,undefined);
  }
  assert.equal(compute({...display,macScreenMetrics:{...sameSize,frameWidth:1919}}).scaleFactor,2);
});

function calibrationFixture(display,measured) {
  const topExclusionCache=new Map();
  const state={display,measured,content:null,topExclusionCache};
  const win={getBounds:()=>state.display.bounds,getNativeWindowHandle:()=>1,
    isFullScreen:()=>!!state.content,getContentBounds:()=>state.content};
  state.read=()=>read({win,screen:{getDisplayMatching:()=>state.display},
    native:{windowScreenMetrics:()=>state.measured},platform:'darwin',topExclusionCache});
  return state;
}

test('fullscreen exit animation cannot replace a calibration or affect the next windowed prediction',()=>{
  const f=calibrationFixture({...mac,bounds:{...mac.bounds,y:-982}},metrics);
  for (const bad of [size(1512,780),{...size(1512,945),y:-980},size(1500,945),size(1512,901)]) {
    f.content=bad;
    assert.deepEqual(f.read().high,size(3024,1898));
    assert.equal(f.topExclusionCache.size,0);
    f.content=null;
    assert.deepEqual(f.read().high,size(3024,1898));
  }
  f.content={...size(1512,945),y:-946};
  assert.deepEqual(f.read().high,size(3024,1890));
  f.content=size(1512,780);
  assert.deepEqual(f.read().high,size(3024,1890));
  f.content=null;
  assert.deepEqual(f.read().high,size(3024,1890));
});

test('fullscreen menu preference changes invalidate the calibration on the next read in both directions',()=>{
  const f=calibrationFixture(mac,{...metrics,safeTop:0,visibleTop:25});
  for (const visible of [true,false]) {
    f.content=size(1512,visible?982:957);
    f.read();
    assert.equal(f.topExclusionCache.size,1);
    f.content=null;
    f.measured.menuBarVisibleInFullscreen=visible;
    assert.deepEqual(f.read().high,size(3024,visible?1914:1964));
    assert.equal(f.topExclusionCache.size,0);
  }
});

test('display bounds, safe area, visible frame and fallback work area each invalidate the calibration',()=>{
  for (const change of [{width:1513},{height:983},{safeTop:35},{visibleTop:36},{workArea:{y:35}}]) {
    const f=calibrationFixture({...mac,workArea:{y:33}},change.workArea?null:{...metrics});
    f.content=size(1512,945);
    f.read();
    assert.equal(f.topExclusionCache.size,1);
    f.content=null;
    if (change.workArea) f.display.workArea=change.workArea;
    else if (change.width || change.height) f.display.bounds={...mac.bounds,...change};
    else Object.assign(f.measured,change);
    f.read();
    assert.equal(f.topExclusionCache.size,0);
  }
});
