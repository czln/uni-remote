'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {decodeFlags,modeMatches}=require('../src/main/mac-console.cjs');
const {consoleMode,sameScreen}=require('../src/main/console-state.cjs');

test('OS console result overrides a missed Electron lock event and rejects inactive sessions',()=>{
  for (let flags=0;flags<16;flags++) {
    const session=decodeFlags(flags);
    const state={session,canAuthenticate:true};
    assert.equal(consoleMode(state),flags===15?'login':flags===7?'desktop':'blocked');
    assert.equal(consoleMode({...state,lockEvent:true}),flags===15?'login':'blocked');
    assert.equal(consoleMode({...state,canAuthenticate:false}),flags===7?'desktop':'blocked');
    assert.equal(consoleMode({...state,asleep:true}),'blocked');
    assert.equal(consoleMode({...state,disposed:true}),'blocked');
  }
  assert.equal(consoleMode({lockEvent:true}),'blocked');
  assert.equal(consoleMode({requiresSession:true,lockEvent:false}),'blocked');
  assert.equal(consoleMode({requiresSession:false,lockEvent:false}),'desktop');
  assert.equal(consoleMode({session:null}),'blocked');
});

test('independent mode must agree with both backing pixels and desktop points',()=>{
  const disp={id:29,bounds:{x:0,y:0,width:1920,height:1080},scaleFactor:2};
  const goal={width:3840,height:2160,fps:60};
  const data={id:29,width:3840,height:2160,pointWidth:1920,pointHeight:1080,hz:59.94};
  assert(modeMatches(data,29,disp,goal));
  for (const invalid of [{width:1920},{height:1080},{pointWidth:3840},{id:30},{hz:0},{hz:NaN},{hz:120}])
    assert(!modeMatches({...data,...invalid},29,disp,goal));
  assert(!modeMatches(data,29,{...disp,scaleFactor:1},goal));
  assert(!modeMatches(data,29,disp,{...goal,fps:120}));
  assert(sameScreen(disp,structuredClone(disp)));
  assert(!sameScreen(disp,{...disp,bounds:{...disp.bounds,y:-1080}}));
  assert(!sameScreen(disp,undefined));
});

test('a higher source rate requires the separate host-selected rate and an agreeing mode probe',()=>{
  const disp={id:8,bounds:{width:1280,height:800},scaleFactor:2,displayFrequency:0};
  const data={id:8,width:2560,height:1600,pointWidth:1280,pointHeight:800,hz:119.88};
  for (const fps of [30,60]) {
    const settings={width:2560,height:1600,fps,hz:120,sourceHz:120};
    assert(!modeMatches(data,8,disp,settings));
    assert(modeMatches(data,8,disp,settings,120));
    assert(!modeMatches(data,8,{...disp,displayFrequency:60},settings,120));
    for (const wrong of [{id:9},{height:1440},{pointWidth:2560},{hz:60},{hz:121}])
      assert(!modeMatches({...data,...wrong},8,disp,settings,120));
    for (const invalid of [0,30,90,'120',NaN,null])
      assert(!modeMatches(data,8,disp,settings,invalid));
    assert(!modeMatches({...data,hz:60},8,disp,{...settings,fps:120},60));
  }
});
