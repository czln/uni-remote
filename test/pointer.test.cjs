'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

async function setup(t, options) {
  const {attachInput, MOVE_INTERVAL_MS} = await import('../src/renderer/pointer.mjs');
  const video = new EventTarget();
  const page = Object.assign(new EventTarget(), {hidden: false, focused: true, hasFocus() {return this.focused;}});
  const events = [], timers = new Map(), captured = new Set();
  let nowMs = 100, index = 0;
  const globals = {
    window: new EventTarget(),
    performance: {now: () => nowMs},
    setTimeout: (fn, delay = 0) => {
      const id = ++index;
      const wait = Math.max(0, Number(delay) || 0);
      timers.set(id, {fn, at: nowMs + wait, delay: wait});
      return id;
    },
    clearTimeout: id => { timers.delete(id); }
  };
  for (const [key, value] of Object.entries(globals)) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, {value, configurable: true});
    t.after(() => {
      if (saved) Object.defineProperty(globalThis, key, saved);
      else delete globalThis[key];
    });
  }
  Object.assign(video, {
    ownerDocument: page,
    videoWidth: 1920, videoHeight: 1080, clientHeight: 800,
    getBoundingClientRect: () => ({left: 0, top: 50, width: 800, height: 800}),
    focus() {},
    setPointerCapture: id => captured.add(id),
    hasPointerCapture: id => captured.has(id),
    releasePointerCapture: id => captured.delete(id)
  });
  const reset = attachInput(video, data => events.push(data), options);
  function advance(ms) {
    const target = nowMs + ms;
    while (true) {
      let nextId = null, nextEntry = null;
      for (const [id, entry] of timers) {
        if (entry.at <= target && (!nextEntry || entry.at < nextEntry.at)) {
          nextId = id;
          nextEntry = entry;
        }
      }
      if (!nextEntry) break;
      timers.delete(nextId);
      nowMs = nextEntry.at;
      nextEntry.fn();
    }
    nowMs = target;
  }
  function skew(ms) {
    nowMs += ms;
  }
  function dispatch(type, payload, target = video) {
    const {timeStamp, ...rest} = payload || {};
    const event = Object.assign(new Event(type, {cancelable: true}), rest);
    if (timeStamp !== undefined) Object.defineProperty(event, 'timeStamp', {value: timeStamp});
    target.dispatchEvent(event);
    return event.defaultPrevented;
  }
  const mouse = (type, buttons, button, extra) =>
    dispatch(type, {pointerId: 1, buttons, button, clientX: 400, clientY: 450, ...extra});
  const key = (type, code, metaKey = false, repeat = false) =>
    dispatch(type, {code, metaKey, repeat});
  return {events, timers, captured, dispatch, mouse, key, reset, advance, skew, MOVE_INTERVAL_MS, page, video};
}

test('Windows viewer keeps physical Ctrl, Win, Alt and Shift by default on both hosts', async t => {
  let peer='win32';
  const {events,dispatch}=await setup(t,{getPlatform:()=> 'win32',getPeerPlatform:()=>peer});
  for (peer of ['win32','darwin']) {
    for (const [stem,flag] of [['Control','ctrlKey'],['Meta','metaKey'],['Alt','altKey'],['Shift','shiftKey']]) {
      const code=stem+'Right';
      dispatch('keydown',{code,[flag]:true});
      dispatch('keydown',{code:'KeyC',[flag]:true});
      dispatch('keyup',{code:'KeyC',[flag]:true});
      dispatch('keyup',{code});
      assert.deepEqual(events.splice(0).map(e=>[e.code,e.down]),[
        [code,true],['KeyC',true],['KeyC',false],[code,false]
      ]);
    }
  }
});

test('Windows Win-up and missing Win-up recovery preserve held keys and repeats on either host',async t=>{
  let peer='win32';
  const {key,events}=await setup(t,{
    platform:'win32',getPeerPlatform:()=>peer,swapCtrlMeta:()=>true
  });
  for (peer of ['win32','darwin']) {
    for (const side of ['Left','Right']) for (const missedUp of [false,true]) {
      const wire=(peer==='darwin'?'Control':'Meta')+side;
      key('keydown','KeyA');
      key('keydown','Meta'+side,true);
      key('keydown','KeyA',true,true);
      if (!missedUp) key('keyup','Meta'+side);
      // A repeat with metaKey=false can be the first evidence of Win-up.
      key('keydown','KeyA',false,true);
      key('keyup','KeyA');
      if (missedUp) key('keyup','Meta'+side);
      assert.deepEqual(events.splice(0).map(e=>[e.code,e.down]),[
        ['KeyA',true],[wire,true],['KeyA',true],[wire,false],['KeyA',true],['KeyA',false]
      ]);
    }
  }
});

test('Ctrl and Command swap only for a Windows viewer of a Mac desktop, with matching releases', async t => {
  let platform='win32',peer='darwin',swap=true,login=false;
  const {key,events,dispatch,reset}=await setup(t,{
    getPlatform:()=>platform,getPeerPlatform:()=>peer,swapCtrlMeta:()=>swap,isLogin:()=>login
  });
  for (const side of ['Left','Right']) {
    swap=true;
    dispatch('keydown',{code:'Control'+side,ctrlKey:true});
    dispatch('keydown',{code:'KeyC',ctrlKey:true});
    dispatch('keyup',{code:'KeyC',ctrlKey:true});
    swap=false;
    key('keyup','Control'+side);
    swap=true;
    key('keydown','Meta'+side,true);
    key('keyup','Meta'+side);
    assert.deepEqual(events.splice(0).map(e=>[e.code,e.down]),[
      ['Meta'+side,true],['KeyC',true],['KeyC',false],['Meta'+side,false],
      ['Control'+side,true],['Control'+side,false]
    ]);
  }
  key('keydown','ControlLeft');
  reset();
  peer='win32';
  key('keyup','ControlLeft');
  key('keydown','ControlLeft',false,true);
  key('keydown','ControlLeft');
  key('keyup','ControlLeft');
  platform='darwin';
  peer='darwin';
  key('keydown','ControlLeft');
  key('keyup','ControlLeft');
  login=true;
  platform='win32';
  key('keydown','ControlRight');
  key('keyup','ControlRight');
  key('keydown','MetaLeft',true);
  key('keyup','MetaLeft');
  assert.deepEqual(events.map(e=>e.type==='reset'?'reset':[e.code,e.down]),[
    ['MetaLeft',true],'reset',['ControlLeft',true],['ControlLeft',false],
    ['ControlLeft',true],['ControlLeft',false]
  ]);
});

test('Windows Ctrl+C and blur reach both desktop input adapters with the intended modifier',async t=>{
  const {createInput}=require('../src/main/input.cjs');
  let peer='darwin';
  const {events,dispatch,mouse}=await setup(t,{
    platform:'win32',getPeerPlatform:()=>peer,swapCtrlMeta:()=>true
  });
  // Exercise the wire validator and key tables with in-memory adapters only.
  const screen={getPrimaryDisplay:()=>({id:2,bounds:{x:0,y:0,width:1280,height:800},scaleFactor:2})};
  function deliver(host) {
    dispatch('keydown',{code:'ControlLeft',ctrlKey:true});
    dispatch('keydown',{code:'KeyC',ctrlKey:true});
    dispatch('keyup',{code:'KeyC',ctrlKey:true});
    mouse('pointerdown',1,0);
    dispatch('blur');
    for (const event of events.splice(0)) assert.equal(host.handle(event),true);
  }
  const mac=[],win=[];
  const mocks={
    CGEventCreateKeyboardEvent:(_,code,down)=>({code,down}),
    CGEventCreateMouseEvent:(_,type,point)=>({type,point}),
    CGEventSetFlags:(e,flags)=>{e.flags=flags;},
    CGEventSetIntegerValueField(){},
    CGEventPost:(_,e)=>mac.push(e),
    CFRelease(){}
  };
  deliver(createInput(screen,{platform:peer,outputReady:()=>true,
    ffi:{struct:fields=>fields,load:()=>({func:name=>mocks[name]})}
  }));
  const command=1<<20;
  assert.deepEqual(mac,[
    {code:55,down:true,flags:command},{code:8,down:true,flags:command},{code:8,down:false,flags:command},
    {type:1,point:{x:640,y:400},flags:command},{type:2,point:{x:640,y:400},flags:command},
    {code:55,down:false,flags:0}
  ]);
  peer='win32';
  deliver(createInput(screen,{platform:peer,serviceHost:true,outputReady:()=>true,
    ffi:{load:()=>assert.fail('Unexpected native binding')},
    nativeVideo:{winInputInit:()=>true,winInputSend:(...args)=>{win.push(args);return 1;}}
  }));
  assert.deepEqual(win,[
    [2,0,29,0,8],[2,0,46,0,8],[2,0,46,0,10],
    [1,32768,32768,0,0x8003],[1,32768,32768,0,0x8005],[2,0,29,0,10]
  ]);
});

test('Windows task switching and window shortcuts stay local and clear captured input', async t => {
  const {events,mouse,dispatch,captured,advance}=await setup(t,{
    platform:'win32',getPeerPlatform:()=> 'darwin',swapCtrlMeta:()=>true
  });
  for (const code of ['Tab','F4','Space','Escape']) {
    dispatch('keydown',{code:'AltLeft',altKey:true});
    mouse('pointerdown',1,0);
    assert.equal(dispatch('keydown',{code,altKey:true}),false);
    assert.equal(dispatch('keyup',{code,altKey:true}),false);
    dispatch('keyup',{code:'AltLeft'});
    assert.equal(captured.size,0);
    advance(5);
    assert.deepEqual(events.splice(0),[
      {type:'key',code:'AltLeft',down:true},
      {type:'button',button:0,down:true,x:0.5,y:0.5},
      {type:'reset'}
    ]);
  }
  dispatch('keydown',{code:'MetaLeft',metaKey:true});
  assert.equal(dispatch('keydown',{code:'Tab',metaKey:true}),false);
  dispatch('keyup',{code:'MetaLeft'});
  assert.deepEqual(events.splice(0),[{type:'key',code:'ControlLeft',down:true},{type:'reset'}]);
  dispatch('keydown',{code:'MetaRight',metaKey:true});
  dispatch('keydown',{code:'ShiftLeft',metaKey:true,shiftKey:true});
  assert.equal(dispatch('keydown',{code:'KeyS',metaKey:true,shiftKey:true}),false);
  dispatch('keyup',{code:'ShiftLeft',metaKey:true});
  dispatch('keyup',{code:'MetaRight'});
  assert.deepEqual(events.splice(0),[
    {type:'key',code:'ControlRight',down:true},
    {type:'key',code:'ShiftLeft',down:true},
    {type:'reset'}
  ]);
  assert.equal(dispatch('keydown',{code:'Space',altKey:true,ctrlKey:true}),true);
  assert.deepEqual(events,[{type:'key',code:'Space',down:true}]);
});

test('Windows background hover, wheel, keys and queued drag moves cannot resume after loss of focus',async t=>{
  const {events,mouse,key,captured,advance,page,video}=await setup(t,{platform:'win32'});
  mouse('pointerdown',1,0);
  key('keydown','ControlLeft');
  mouse('pointerrawupdate',1,-1,{clientX:200});
  mouse('pointerrawupdate',1,-1,{clientX:300});
  page.focused=false;
  advance(5);
  assert.equal(captured.size,0);
  assert.deepEqual(events.splice(0).map(e=>e.type),['button','key','move','reset']);
  mouse('pointermove',0,-1);
  mouse('pointerrawupdate',0,-1);
  mouse('pointerdown',1,0);
  mouse('wheel',0,-1,{deltaMode:0,deltaX:0,deltaY:7});
  key('keydown','KeyT');
  page.focused=true;
  key('keyup','ControlLeft');
  mouse('pointerup',0,0);
  assert.deepEqual(events,[]);
  mouse('pointerdown',1,0);
  page.hidden=true;
  page.dispatchEvent(new Event('visibilitychange'));
  mouse('pointerdown',1,0);
  page.hidden=false;
  video.inert=true;
  mouse('pointerdown',1,0);
  assert.equal(captured.size,0);
  assert.deepEqual(events.map(e=>e.type),['button','reset']);
});

test('a UAC pause drops queued input without moving focus or carrying presses into the desktop',async t=>{
  let paused=false;
  const {video,events,mouse,key,captured,advance,timers}=await setup(t,{
    platform:'win32',isPaused:()=>paused
  });
  mouse('pointerdown',1,0);
  key('keydown','ControlLeft');
  mouse('pointermove',1,-1,{clientX:200});
  mouse('pointermove',1,-1,{clientX:300});
  assert.equal(timers.size,1);
  paused=true;
  video.focus=video.blur=()=>assert.fail('A pause must not change focus');
  advance(5);
  assert.equal(captured.size,0);
  assert.deepEqual(events.splice(0).map(e=>e.type),['button','key','move','reset']);
  mouse('pointerdown',1,0);
  mouse('pointermove',0,-1);
  mouse('pointerrawupdate',0,-1);
  mouse('wheel',0,-1,{deltaMode:0,deltaX:1,deltaY:2});
  key('keydown','KeyA');
  assert.equal(captured.size,0);
  paused=false;
  mouse('pointermove',1,-1);
  mouse('pointerup',0,0);
  key('keyup','ControlLeft');
  key('keydown','KeyA',false,true);
  key('keyup','KeyA');
  assert.deepEqual(events,[]);
  key('keydown','KeyB');
  key('keyup','KeyB');
  assert.deepEqual(events,[{type:'key',code:'KeyB',down:true},{type:'key',code:'KeyB',down:false}]);
});

test('Windows native viewport uses negotiated dimensions, ignores letterboxes and bounds page scrolling',async t=>{
  const {video,mouse,events}=await setup(t,{platform:'win32'});
  video.dataset={nativeWidth:'2560',nativeHeight:'1600'};
  video.clientWidth=1200;
  video.getBoundingClientRect=()=>({left:20,top:60,width:1200,height:800});
  const scroll=(extra)=>mouse('wheel',0,-1,{clientX:620,clientY:460,deltaMode:2,deltaX:1,deltaY:-2,...extra});
  scroll({clientY:72});
  mouse('pointerdown',1,0,{clientY:72});
  scroll({deltaX:NaN});
  scroll({deltaY:Infinity});
  assert.deepEqual(events,[]);
  scroll();
  scroll({deltaX:-9,deltaY:15});
  mouse('pointerdown',1,0,{clientX:20,clientY:85});
  mouse('pointerup',0,0,{clientX:1230,clientY:950});
  assert.deepEqual(events,[
    {type:'wheel',dx:1200,dy:-1600,x:0.5,y:0.5},
    {type:'wheel',dx:-10000,dy:10000,x:0.5,y:0.5},
    {type:'button',button:0,down:true,x:0,y:0},
    {type:'button',button:0,down:false,x:1,y:1}
  ]);
});

test('first pointer move sends immediately, burst coalesces to latest within 2ms window, and resumes immediate after idle', async t => {
  const {mouse, events, timers, advance, MOVE_INTERVAL_MS} = await setup(t);
  assert.equal(MOVE_INTERVAL_MS, 2);

  mouse('pointermove', 0, -1, {clientX: 200});
  assert.equal(timers.size, 0);
  assert.deepEqual(events, [{type: 'move', x: 0.25, y: 0.5}]);

  advance(0.5);
  mouse('pointermove', 0, -1, {clientX: 300});
  advance(0.5);
  mouse('pointermove', 0, -1, {clientX: 500});
  advance(0.5);
  mouse('pointermove', 0, -1, {clientX: 600});
  assert.equal(events.length, 1);
  assert.equal(timers.size, 1);

  advance(0.4);
  assert.equal(events.length, 1);

  advance(0.1);
  assert.equal(timers.size, 0);
  assert.deepEqual(events, [
    {type: 'move', x: 0.25, y: 0.5},
    {type: 'move', x: 0.75, y: 0.5}
  ]);

  advance(0.5);
  mouse('pointermove', 0, -1, {clientX: 700});
  assert.equal(events.length, 2);
  assert.equal(timers.size, 1);

  advance(MOVE_INTERVAL_MS - 0.5);
  assert.equal(timers.size, 0);
  assert.deepEqual(events.at(-1), {type: 'move', x: 0.875, y: 0.5});

  advance(MOVE_INTERVAL_MS + 10);
  mouse('pointermove', 0, -1, {clientX: 100});
  assert.equal(timers.size, 0);
  assert.deepEqual(events.at(-1), {type: 'move', x: 0.125, y: 0.5});
});

test('left + right + middle chords arrive as pointermove, release at clamped edge', async t => {
  const {mouse, events, timers} = await setup(t);
  mouse('pointerdown', 1, 0);
  mouse('pointermove', 3, 2);
  mouse('pointermove', 7, 1);
  mouse('pointermove', 6, 0);
  mouse('pointermove', 2, 1);
  mouse('pointerup', 0, 2, {clientX: 901, clientY: 40});
  mouse('lostpointercapture', 0, -1);
  const buttons = events.filter(e => e.type === 'button');
  assert.deepEqual(buttons.map(e => [e.button, e.down]), [
    [0, true], [2, true], [1, true], [0, false], [1, false], [2, false]
  ]);
  assert.equal(buttons[0].x, 0.5);
  assert.equal(buttons[0].y, 0.5);
  assert.equal(buttons.at(-1).x, 1);
  assert.equal(buttons.at(-1).y, 0);
  assert.equal(events.at(-1).type, 'button');
  assert.equal(timers.size, 0);
});

test('black bars cannot initiate drag, secondary pointer cannot steal a drag, blur releases it', async t => {
  const {mouse, events, timers, captured, dispatch, advance} = await setup(t);
  mouse('pointerdown', 1, 0, {clientY: 55});
  mouse('pointermove', 1, -1);
  mouse('pointerup', 0, 0);
  assert.equal(events.length, 0);
  mouse('pointerdown', 2, 2);
  mouse('pointermove', 1, 0, {pointerId: 3});
  mouse('pointerup', 0, 0, {pointerId: 3});
  assert.equal(events.length, 1);
  mouse('pointermove', 2, -1);
  assert.equal(events.length, 2);
  advance(1);
  mouse('pointermove', 2, -1, {clientX: 600});
  assert.equal(timers.size, 1);
  dispatch('blur', {}, window);
  assert.equal(timers.size, 0);
  assert.equal(captured.size, 0);
  advance(20);
  mouse('pointerup', 0, 2);
  assert.deepEqual(events.map(e => e.type), ['button', 'move', 'reset']);
});

test('pending movement precedes click, drag release, wheel, and key boundaries', async t => {
  const {mouse, key, events, timers, advance} = await setup(t);
  mouse('pointermove', 0, -1, {clientX: 200});
  advance(1);
  mouse('pointermove', 0, -1, {clientX: 300});
  assert.equal(timers.size, 1);
  mouse('pointerdown', 1, 0, {clientX: 400});
  assert.equal(timers.size, 0);

  advance(0.5);
  mouse('pointermove', 1, -1, {clientX: 500});
  advance(0.5);
  mouse('pointermove', 1, -1, {clientX: 600});
  assert.equal(timers.size, 1);
  mouse('pointerup', 0, 0, {clientX: 700});
  assert.equal(timers.size, 0);

  advance(1);
  mouse('pointermove', 0, -1, {clientX: 200});
  assert.equal(timers.size, 1);
  mouse('wheel', 0, -1, {clientX: 400, deltaMode: 1, deltaX: 1, deltaY: -2});
  assert.equal(timers.size, 0);

  advance(1);
  mouse('pointermove', 0, -1, {clientX: 100});
  assert.equal(timers.size, 1);
  key('keydown', 'KeyA');
  assert.equal(timers.size, 0);

  advance(1);
  mouse('pointermove', 0, -1, {clientX: 300});
  assert.equal(timers.size, 1);
  key('keyup', 'KeyA');
  assert.equal(timers.size, 0);

  advance(20);
  assert.deepEqual(events, [
    {type: 'move', x: 0.25, y: 0.5},
    {type: 'move', x: 0.375, y: 0.5},
    {type: 'button', button: 0, down: true, x: 0.5, y: 0.5},
    {type: 'move', x: 0.75, y: 0.5},
    {type: 'button', button: 0, down: false, x: 0.875, y: 0.5},
    {type: 'move', x: 0.25, y: 0.5},
    {type: 'wheel', dx: 16, dy: -32, x: 0.5, y: 0.5},
    {type: 'move', x: 0.125, y: 0.5},
    {type: 'key', code: 'KeyA', down: true},
    {type: 'move', x: 0.375, y: 0.5},
    {type: 'key', code: 'KeyA', down: false}
  ]);
});

test('chord transition during drag flushes pending move before button without trailing move', async t => {
  const {mouse, events, timers, advance} = await setup(t);
  mouse('pointerdown', 1, 0, {clientX: 400});
  mouse('pointermove', 1, -1, {clientX: 500});
  advance(0.5);
  mouse('pointermove', 1, -1, {clientX: 600});
  assert.equal(timers.size, 1);
  advance(0.5);
  mouse('pointermove', 3, 2, {clientX: 700});
  assert.equal(timers.size, 0);
  advance(20);
  assert.deepEqual(events, [
    {type: 'button', button: 0, down: true, x: 0.5, y: 0.5},
    {type: 'move', x: 0.625, y: 0.5},
    {type: 'move', x: 0.75, y: 0.5},
    {type: 'button', button: 2, down: true, x: 0.875, y: 0.5}
  ]);
});

test('lostpointercapture, reset, and stop cancel queued movement and prevent stuck events', async t => {
  const {mouse, key, events, timers, captured, dispatch, reset, advance} = await setup(t);
  mouse('pointerdown', 1, 0);
  mouse('pointermove', 1, -1, {clientX: 500});
  advance(1);
  mouse('pointermove', 1, -1, {clientX: 600});
  assert.equal(timers.size, 1);
  mouse('lostpointercapture', 0, -1);
  assert.equal(timers.size, 0);
  assert.equal(captured.size, 0);
  assert.equal(events.at(-1).type, 'reset');
  advance(20);
  assert.equal(events.length, 3);

  const afterLost = events.length;
  key('keydown', 'KeyA');
  mouse('pointerdown', 1, 0);
  mouse('pointermove', 1, -1, {clientX: 500});
  advance(1);
  mouse('pointermove', 1, -1, {clientX: 600});
  assert.equal(timers.size, 1);
  reset();
  assert.equal(timers.size, 0);
  assert.equal(captured.size, 0);
  advance(1);
  key('keyup', 'KeyA');
  mouse('pointermove', 1, -1, {clientX: 700});
  mouse('pointerup', 0, 0);
  // First clean move after reset fires immediately even within the old interval.
  mouse('pointermove', 0, -1, {clientX: 200});
  advance(20);
  assert.deepEqual(events.slice(afterLost), [
    {type: 'key', code: 'KeyA', down: true},
    {type: 'button', button: 0, down: true, x: 0.5, y: 0.5},
    {type: 'move', x: 0.625, y: 0.5},
    {type: 'reset'},
    {type: 'move', x: 0.25, y: 0.5}
  ]);

  const afterReset = events.length;
  key('keydown', 'KeyB');
  mouse('pointerdown', 1, 0);
  mouse('pointermove', 1, -1, {clientX: 500});
  advance(1);
  mouse('pointermove', 1, -1, {clientX: 600});
  assert.equal(timers.size, 1);
  reset.stop();
  assert.equal(timers.size, 0);
  assert.equal(captured.size, 0);
  advance(20);
  mouse('pointermove', 0, -1, {clientX: 200});
  mouse('pointerdown', 1, 0);
  mouse('wheel', 0, -1, {deltaMode: 0, deltaX: 0, deltaY: 10});
  key('keydown', 'KeyC');
  dispatch('blur', {}, window);
  reset();
  reset.stop();
  assert.deepEqual(events.slice(afterReset), [
    {type: 'key', code: 'KeyB', down: true},
    {type: 'button', button: 0, down: true, x: 0.5, y: 0.5},
    {type: 'move', x: 0.625, y: 0.5},
    {type: 'reset'}
  ]);
});

test('stalled timer is superseded when a newer move arrives past the interval', async t => {
  const {mouse, events, timers, advance, skew, MOVE_INTERVAL_MS} = await setup(t);
  mouse('pointermove', 0, -1, {clientX: 200});
  advance(1);
  mouse('pointermove', 0, -1, {clientX: 300});
  assert.equal(timers.size, 1);
  skew(MOVE_INTERVAL_MS + 4);
  mouse('pointermove', 0, -1, {clientX: 600});
  assert.equal(timers.size, 0);
  advance(20);
  assert.deepEqual(events, [
    {type: 'move', x: 0.25, y: 0.5},
    {type: 'move', x: 0.75, y: 0.5}
  ]);
});

test('missing Command chord releases come before Meta-up and preserve Shift', async t => {
  const {key, events} = await setup(t);
  key('keydown', 'ShiftLeft');
  key('keydown', 'MetaLeft', true);
  key('keydown', 'KeyC', true);
  key('keyup', 'MetaLeft');
  key('keyup', 'KeyC');
  key('keyup', 'ShiftLeft');
  assert.deepEqual(events.map(e => [e.code, e.down]), [
    ['ShiftLeft', true], ['MetaLeft', true], ['KeyC', true],
    ['KeyC', false], ['MetaLeft', false], ['ShiftLeft', false]
  ]);
});

test('missing Meta-up is reconciled on the next ordinary key, blur clears stale keys', async t => {
  const {key, events, dispatch} = await setup(t);
  key('keydown', 'MetaRight', true);
  key('keydown', 'KeyC', true);
  assert.equal(key('keydown', 'KeyQ', true), false);
  key('keydown', 'KeyA');
  key('keydown', 'KeyA', false, true);
  dispatch('blur');
  key('keyup', 'KeyA');
  assert.deepEqual(events.map(e => e.type === 'reset' ? 'reset' : [e.code, e.down]), [
    ['MetaRight', true], ['KeyC', true], ['KeyC', false], ['MetaRight', false],
    ['KeyA', true], ['KeyA', true], 'reset'
  ]);
});

test('a login resize without blur cancels the drag, delayed move and held key exactly once',async t=>{
  const {dispatch,key,mouse,events,timers,captured,advance}=await setup(t,{isLogin:()=>true});
  key('keydown','ShiftLeft');
  mouse('pointerdown',1,0);
  mouse('pointermove',1,-1,{clientX:450});
  mouse('pointermove',1,-1,{clientX:460});
  assert.equal(timers.size,1);
  assert.equal(captured.size,1);
  events.length=0;
  dispatch('resize',{},window);
  dispatch('resize',{},window);
  assert.equal(timers.size,0);
  assert.equal(captured.size,0);
  advance(20);
  key('keyup','ShiftLeft');
  mouse('pointerup',0,0);
  assert.deepEqual(events,[{type:'reset'}]);
  mouse('pointermove',0,-1,{clientX:600});
  assert.deepEqual(events.at(-1),{type:'move',x:.75,y:.5});
});

test('login handoff discards held Enter until a new press and keeps normal auto-repeat', async t => {
  const {key, events, reset} = await setup(t);
  key('keydown', 'Enter');
  // clearSession resets the shared video input on the way to the desktop.
  reset();
  assert.equal(key('keydown', 'Enter', false, true), true);
  key('keydown', 'Enter', false, true);
  key('keyup', 'Enter');
  assert.deepEqual(events, [{type: 'key', code: 'Enter', down: true}, {type: 'reset'}]);

  key('keydown', 'Enter');
  key('keydown', 'Enter', false, true);
  key('keydown', 'Enter', false, true);
  key('keyup', 'Enter');
  key('keydown', 'Enter', false, true);
  assert.deepEqual(events.slice(2), [true, true, true, false].map(down => ({type: 'key', code: 'Enter', down})));
});

test('stale repeats and releases cannot disturb a new session Command chord', async t => {
  const {key, events, reset} = await setup(t);
  key('keydown', 'KeyA');
  key('keydown', 'MetaLeft', true);
  reset();
  key('keydown', 'MetaRight', true);
  key('keydown', 'KeyC', true);
  key('keydown', 'KeyA', false, true);
  key('keyup', 'KeyA');
  key('keyup', 'MetaLeft');
  assert.deepEqual(events.slice(3).map(e => [e.code, e.down]), [
    ['MetaRight', true], ['KeyC', true]
  ]);
  key('keyup', 'MetaRight');
  assert.deepEqual(events.slice(5).map(e => [e.code, e.down]), [
    ['KeyC', false], ['MetaRight', false]
  ]);
});

test('new input, blur and pagehide require a fresh press for each key before repeating', async t => {
  const {key, events, dispatch} = await setup(t);
  key('keydown', 'KeyA', false, true);
  key('keydown', 'KeyB');
  key('keydown', 'KeyA', false, true);
  dispatch('blur');
  key('keydown', 'KeyB', false, true);
  key('keydown', 'KeyA');
  dispatch('pagehide', {}, window);
  key('keydown', 'KeyA', false, true);
  assert.deepEqual(events, [
    {type: 'key', code: 'KeyB', down: true}, {type: 'reset'},
    {type: 'key', code: 'KeyA', down: true}, {type: 'reset'}
  ]);
});

test('login drops both sides of Command, Option and Control shortcuts, including repeats', async t => {
  const {events, dispatch, key} = await setup(t, {isLogin: () => true});
  for (const [modifier, flag] of [['Meta', 'metaKey'], ['Alt', 'altKey'], ['Control', 'ctrlKey']]) {
    for (const side of ['Left', 'Right']) {
      const code = modifier + side;
      dispatch('keydown', {code, [flag]: true});
      assert.equal(dispatch('keydown', {code: 'KeyV', [flag]: true}), true);
      dispatch('keydown', {code: 'KeyV', [flag]: true, repeat: true});
      key('keyup', code);
      key('keydown', 'KeyV', false, true);
      key('keyup', 'KeyV');
    }
    // Focus can change while a modifier is already held.
    dispatch('keydown', {code: 'KeyA', shiftKey: true, [flag]: true});
    dispatch('keyup', {code: 'KeyA', [flag]: true});
    key('keydown', modifier + 'Left');
    key('keyup', modifier + 'Left');
  }
  assert.deepEqual(events, []);
  key('keydown', 'KeyV');
  key('keyup', 'KeyV');
  assert.deepEqual(events.map(e => [e.code, e.down]), [['KeyV', true], ['KeyV', false]]);
});

test('login allows Shift and releases previously sent keys even under a blocked modifier', async t => {
  const {events, dispatch, key} = await setup(t, {isLogin: () => true});
  key('keydown', 'ShiftLeft');
  dispatch('keydown', {code: 'Digit1', shiftKey: true});
  dispatch('keydown', {code: 'ControlRight', ctrlKey: true, shiftKey: true});
  dispatch('keyup', {code: 'Digit1', ctrlKey: true, shiftKey: true});
  dispatch('keyup', {code: 'ShiftLeft', ctrlKey: true});
  key('keyup', 'ControlRight');
  key('keydown', 'KeyW');
  assert.equal(key('keyup', 'KeyW', true), false);
  assert.deepEqual(events.map(e => [e.code, e.down]), [
    ['ShiftLeft', true], ['Digit1', true], ['Digit1', false], ['ShiftLeft', false],
    ['KeyW', true], ['KeyW', false]
  ]);
});

test('login releases held ordinary keys before Command can swallow keyup and preserves Shift', async t => {
  const {events, key} = await setup(t, {isLogin: () => true});
  for (const side of ['Left', 'Right']) {
    key('keydown', 'ShiftRight');
    key('keydown', 'ArrowLeft');
    key('keydown', 'Meta' + side, true);
    // ArrowLeft keyup never reaches the page. Neither a stale repeat nor
    // Command itself may turn into input in the system window.
    key('keyup', 'Meta' + side);
    key('keydown', 'ArrowLeft', false, true);
    key('keydown', 'ArrowLeft');
    key('keyup', 'ArrowLeft');
    key('keyup', 'ShiftRight');
    assert.deepEqual(events.splice(0).map(e => [e.code, e.down]), [
      ['ShiftRight', true], ['ArrowLeft', true], ['ArrowLeft', false],
      ['ArrowLeft', true], ['ArrowLeft', false], ['ShiftRight', false]
    ]);
  }
});

test('login ignores redundant downs and recovers even if the Command press itself was missed', async t => {
  const {events, key} = await setup(t, {isLogin: () => true});
  key('keydown', 'ArrowRight');
  key('keydown', 'ArrowRight', false, true);
  key('keydown', 'ArrowRight');
  assert.equal(key('keydown', 'Tab', true), false);
  key('keyup', 'Tab', true);
  key('keyup', 'MetaLeft');
  key('keyup', 'ArrowRight');
  assert.deepEqual(events.map(e => [e.code, e.down]), [['ArrowRight', true], ['ArrowRight', false]]);
});

test('login filter follows session changes and leaves local and desktop shortcuts intact', async t => {
  let login = true;
  const {events, key, reset} = await setup(t, {isLogin: () => login});
  for (const code of ['KeyQ', 'KeyW', 'Tab']) {
    assert.equal(key('keydown', code, true), false);
    assert.equal(key('keyup', code, true), false);
  }
  key('keydown', 'MetaLeft', true);
  key('keydown', 'KeyV', true);
  reset();
  login = false;
  key('keydown', 'KeyV', false, true);
  key('keydown', 'MetaLeft', true);
  key('keydown', 'KeyV', true);
  key('keyup', 'MetaLeft');
  assert.deepEqual(events.map(e => e.type === 'reset' ? 'reset' : [e.code, e.down]), [
    'reset', ['MetaLeft', true], ['KeyV', true], ['KeyV', false], ['MetaLeft', false]
  ]);
});

test('login accepts every physical code in the native wire table and rejects other keys', async t => {
  const {key, events} = await setup(t, {isLogin: () => true});
  const wire = require('node:fs').readFileSync(require.resolve('../native/mac/first-login/Wire.mm'), 'utf8');
  const codes = Array.from(wire.matchAll(/\{\s*@"(\w+)"\s*,\s*\d+\s*\}/g), match => match[1]);
  assert.ok(codes.includes('KeyA') && codes.includes('ShiftRight') && codes.includes('NumpadEnter'));
  for (const code of [...codes, 'F1', 'F12', 'F20', 'Home', 'End', 'Insert', 'PageUp', 'PageDown',
    'CapsLock', 'NumLock', 'NumpadEqual', 'AudioVolumeUp', 'IntlRo', 'Unidentified', 'KeyAB', 'Digit10']) {
    key('keydown', code);
    key('keyup', code);
  }
  assert.deepEqual(events, codes.flatMap(code => [
    {type: 'key', code, down: true}, {type: 'key', code, down: false}
  ]));
});

test('login consumes trackpad scrolling and secondary clicks without capture or disturbing queued moves', async t => {
  const {events, mouse, timers, captured, advance} = await setup(t, {isLogin: () => true});
  mouse('pointermove', 0, -1);
  advance(1);
  mouse('pointermove', 0, -1, {clientX: 600});
  assert.equal(mouse('wheel', 0, -1, {deltaX: 1, deltaY: -3, deltaMode: 0}), true);
  for (const [buttons, button] of [[2, 2], [4, 1]]) {
    assert.equal(mouse('pointerdown', buttons, button), true);
    mouse('pointermove', buttons, -1);
    assert.equal(captured.size, 0);
    mouse('pointerup', 0, button);
  }
  assert.equal(timers.size, 1);
  advance(20);
  assert.deepEqual(events, [
    {type: 'move', x: 0.5, y: 0.5}, {type: 'move', x: 0.75, y: 0.5}
  ]);
});

test('login drag ignores secondary buttons and releases left at the image edge before the final up', async t => {
  const {events, mouse, captured, advance} = await setup(t, {isLogin: () => true});
  mouse('pointerdown', 1, 0);
  mouse('pointermove', 3, 2);
  mouse('pointermove', 7, 1);
  mouse('pointermove', 7, -1, {clientX: 600});
  mouse('pointermove', 6, 0, {clientX: 901, clientY: 40});
  assert.equal(captured.size, 0);
  assert.deepEqual(events.at(-1), {type: 'button', button: 0, down: false, x: 1, y: 0});
  assert.deepEqual(events.at(-2), {type: 'move', x: 0.75, y: 0.5});
  const count = events.length;
  mouse('lostpointercapture', 6, -1);
  mouse('pointermove', 2, 1);
  mouse('pointerup', 0, 2, {clientX: 901, clientY: 40});
  advance(20);
  assert.equal(events.length, count);
  assert.deepEqual(events.filter(e => e.type !== 'move'), [
    {type: 'button', button: 0, down: true, x: 0.5, y: 0.5},
    {type: 'button', button: 0, down: false, x: 1, y: 0}
  ]);
});

test('login recognizes a new left press during a secondary chord but never adopts an outside drag', async t => {
  const {events, mouse, captured, dispatch} = await setup(t, {isLogin: () => true});
  mouse('pointerdown', 2, 2);
  mouse('pointermove', 3, 0, {clientY: 55});
  mouse('pointermove', 3, -1);
  mouse('pointermove', 2, 0);
  assert.equal(captured.size, 0);
  assert.deepEqual(events, []);
  mouse('pointermove', 3, 0);
  assert.equal(captured.size, 1);
  mouse('pointermove', 1, 2);
  mouse('pointermove', 1, -1, {clientX: 600});
  dispatch('blur', {}, window);
  assert.equal(captured.size, 0);
  mouse('pointerup', 0, 0);
  assert.deepEqual(events.filter(e => e.type !== 'move'), [
    {type: 'button', button: 0, down: true, x: 0.5, y: 0.5}, {type: 'reset'}
  ]);
});

test('login resets on an unmappable left release during a chord and cancels pending drag input', async t => {
  const {events, key, mouse, captured, timers, advance} = await setup(t, {isLogin: () => true});
  key('keydown', 'ShiftRight');
  mouse('pointerdown', 1, 0);
  mouse('pointermove', 5, 1);
  mouse('pointermove', 5, -1, {clientX: 600});
  assert.equal(timers.size, 1);
  mouse('pointermove', 4, 0, {clientX: NaN});
  mouse('lostpointercapture', 4, -1);
  key('keyup', 'ShiftRight');
  advance(20);
  assert.equal(captured.size, 0);
  assert.equal(timers.size, 0);
  assert.deepEqual(events, [
    {type: 'key', code: 'ShiftRight', down: true},
    {type: 'button', button: 0, down: true, x: 0.5, y: 0.5},
    {type: 'move', x: 0.5, y: 0.5}, {type: 'reset'}
  ]);
});

test('stale desktop chord recovery cannot emit unsupported releases in login mode', async t => {
  let login = false;
  const {events, key, mouse} = await setup(t, {isLogin: () => login});
  key('keydown', 'MetaLeft', true);
  key('keydown', 'F1', true);
  mouse('pointerdown', 2, 2);
  login = true;
  const start = events.length;
  mouse('pointerup', 0, 2);
  key('keydown', 'Tab');
  key('keyup', 'Tab');
  assert.deepEqual(events.slice(start), [
    {type: 'key', code: 'Tab', down: true}, {type: 'key', code: 'Tab', down: false}
  ]);
});

test('desktop wheel, middle click and function keys resume after login reset', async t => {
  let login = true;
  const {events, mouse, key, reset} = await setup(t, {isLogin: () => login});
  mouse('pointerdown', 1, 0);
  reset();
  login = false;
  mouse('pointerup', 0, 0);
  mouse('wheel', 0, -1, {deltaX: 0, deltaY: 2, deltaMode: 0});
  mouse('pointerdown', 4, 1);
  mouse('pointerup', 0, 1);
  key('keydown', 'F2');
  key('keyup', 'F2');
  assert.deepEqual(events, [
    {type: 'button', button: 0, down: true, x: 0.5, y: 0.5}, {type: 'reset'},
    {type: 'wheel', dx: 0, dy: 2, x: 0.5, y: 0.5},
    {type: 'button', button: 1, down: true, x: 0.5, y: 0.5},
    {type: 'button', button: 1, down: false, x: 0.5, y: 0.5},
    {type: 'key', code: 'F2', down: true}, {type: 'key', code: 'F2', down: false}
  ]);
});

test('pointerrawupdate delivers low-latency moves, deduplicates matching pointermove, and leaves chord buttons to pointermove', async t => {
  const {events, mouse, timers, advance} = await setup(t);
  mouse('pointerrawupdate', 0, -1, {clientX: 200});
  assert.deepEqual(events, [{type: 'move', x: 0.25, y: 0.5}]);
  // Matching pointermove at vsync must not re-send or schedule a duplicate move.
  advance(5);
  mouse('pointermove', 0, -1, {clientX: 200});
  assert.equal(timers.size, 0);
  assert.equal(events.length, 1);

  // Stale pointermove with strictly older timestamp must not jump cursor backwards.
  mouse('pointerrawupdate', 0, -1, {clientX: 600, timeStamp: 200});
  assert.equal(events.length, 2);
  advance(5);
  mouse('pointermove', 0, -1, {clientX: 400, timeStamp: 195});
  assert.equal(events.length, 2);
  mouse('pointermove', 0, -1, {clientX: 600, timeStamp: 200});
  assert.equal(events.length, 2);

  // During captured drag, pointerrawupdate moves clamp and chord button changes stay on pointermove.
  mouse('pointerdown', 1, 0, {clientX: 400});
  mouse('pointerrawupdate', 1, -1, {clientX: 500});
  assert.deepEqual(events.at(-1), {type: 'move', x: 0.625, y: 0.5});
  // Chord right-button press arrives on pointerrawupdate first: ignored there, handled by pointermove.
  mouse('pointerrawupdate', 3, 2, {clientX: 600});
  assert.equal(events.filter(e => e.type === 'button').length, 1);
  mouse('pointermove', 3, 2, {clientX: 600});
  assert.deepEqual(events.at(-1), {type: 'button', button: 2, down: true, x: 0.75, y: 0.5});

  // Secondary pointer raw updates during captured drag are ignored.
  const beforeSecondary = events.length;
  mouse('pointerrawupdate', 0, -1, {pointerId: 2, clientX: 100});
  assert.equal(events.length, beforeSecondary);

  // Uncaptured raw update with buttons held outside/inside is ignored.
  mouse('pointerup', 0, 2, {clientX: 600});
  const beforeUncaptured = events.length;
  mouse('pointerrawupdate', 1, -1, {clientX: 300});
  assert.equal(events.length, beforeUncaptured);
});

test('getBoundingClientRect is cached via ResizeObserver and invalidated on resize, scroll, reset and stop', async t => {
  const {attachInput} = await import('../src/renderer/pointer.mjs');
  const observers = [];
  class FakeResizeObserver {
    constructor(cb) {
      this.cb = cb;
      this.observed = [];
      this.disconnected = false;
      observers.push(this);
    }
    observe(target) { this.observed.push(target); }
    disconnect() { this.disconnected = true; }
  }
  const savedRO = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver');
  const savedWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const savedPerf = Object.getOwnPropertyDescriptor(globalThis, 'performance');
  const win = new EventTarget();
  let nowMs = 100;
  Object.defineProperty(globalThis, 'ResizeObserver', {value: FakeResizeObserver, configurable: true});
  Object.defineProperty(globalThis, 'window', {value: win, configurable: true});
  Object.defineProperty(globalThis, 'performance', {value: {now: () => nowMs}, configurable: true});
  t.after(() => {
    if (savedRO) Object.defineProperty(globalThis, 'ResizeObserver', savedRO);
    else delete globalThis.ResizeObserver;
    if (savedWin) Object.defineProperty(globalThis, 'window', savedWin);
    else delete globalThis.window;
    if (savedPerf) Object.defineProperty(globalThis, 'performance', savedPerf);
    else delete globalThis.performance;
  });

  let rectCalls = 0;
  let rect = {left: 0, top: 0, width: 0, height: 0};
  const events = [];
  const video = Object.assign(new EventTarget(), {
    videoWidth: 1920, videoHeight: 1080, clientHeight: 800,
    getBoundingClientRect() { rectCalls++; return rect; },
    focus() {}, setPointerCapture() {}, hasPointerCapture: () => false, releasePointerCapture() {}
  });
  const reset = attachInput(video, data => events.push(data), {moveIntervalMs: 1});
  assert.equal(observers.length, 1);
  assert.deepEqual(observers[0].observed, [video]);

  const sendMove = clientX => {
    nowMs += 5;
    video.dispatchEvent(Object.assign(new Event('pointermove'), {
      pointerId: 1, buttons: 0, button: -1, clientX, clientY: 400
    }));
  };

  // Zero-sized rect (hidden stage) is never cached.
  sendMove(100);
  assert.equal(rectCalls, 1);
  rect = {left: 0, top: 0, width: 800, height: 800};
  sendMove(200);
  sendMove(300);
  sendMove(400);
  assert.equal(rectCalls, 2);

  // ResizeObserver invalidates cache.
  rect = {left: 100, top: 0, width: 800, height: 800};
  observers[0].cb();
  sendMove(500);
  assert.equal(rectCalls, 3);
  assert.deepEqual(events.at(-1), {type: 'move', x: 0.5, y: 0.5});

  // window resize and scroll invalidate cache.
  win.dispatchEvent(new Event('resize'));
  sendMove(500);
  assert.equal(rectCalls, 4);
  win.dispatchEvent(new Event('scroll'));
  sendMove(500);
  assert.equal(rectCalls, 5);

  // reset() invalidates cache; reset.stop() disconnects ResizeObserver.
  reset();
  sendMove(500);
  assert.equal(rectCalls, 6);
  reset.stop();
  assert.equal(observers[0].disconnected, true);
});

test('mapPoint tolerates IEEE-754 edge rounding while rejecting out-of-frame and letterbox clicks', async () => {
  const {mapPoint} = await import('../src/renderer/pointer.mjs');
  const fsRect = {left: 0, top: 0, width: 1512, height: 945};

  // Exact 16:10 fullscreen (2560x1600 -> 1512x945): scale = 945/1600 = 0.590625,
  // where h * scale = 944.9999999999999 and y at rect.bottom exceeds 1 by ~2e-16.
  assert.deepEqual(mapPoint(fsRect, 2560, 1600, 756, 945, false), {x: 0.5, y: 1});
  assert.deepEqual(mapPoint(fsRect, 2560, 1600, 1512, 945, false), {x: 1, y: 1});
  assert.deepEqual(mapPoint(fsRect, 2560, 1600, 0, 0, false), {x: 0, y: 0});
  assert.deepEqual(mapPoint(fsRect, 2560, 1600, 1512, 0, false), {x: 1, y: 0});
  assert.deepEqual(mapPoint(fsRect, 2560, 1600, 0, 945, false), {x: 0, y: 1});

  // Genuine 1px out-of-frame points still return null when clamp=false.
  assert.equal(mapPoint(fsRect, 2560, 1600, -1, 472, false), null);
  assert.equal(mapPoint(fsRect, 2560, 1600, 1513, 472, false), null);
  assert.equal(mapPoint(fsRect, 2560, 1600, 756, -1, false), null);
  assert.equal(mapPoint(fsRect, 2560, 1600, 756, 946, false), null);

  // Letterboxed 16:9 video in 16:10 rect (video spans y in [47.25, 897.75]).
  assert.deepEqual(mapPoint(fsRect, 1920, 1080, 756, 47.25, false), {x: 0.5, y: 0});
  assert.deepEqual(mapPoint(fsRect, 1920, 1080, 756, 897.75, false), {x: 0.5, y: 1});
  assert.equal(mapPoint(fsRect, 1920, 1080, 756, 46, false), null);
  assert.equal(mapPoint(fsRect, 1920, 1080, 756, 899, false), null);
  assert.equal(mapPoint(fsRect, 1920, 1080, 756, 945, false), null);
  assert.deepEqual(mapPoint(fsRect, 1920, 1080, 756, 945, true), {x: 0.5, y: 1});
});

test('native tiers cover both fullscreen edges and genuine letterboxes reject clicks',async()=>{
  const {mapPoint}=await import('../src/renderer/pointer.mjs');
  const rect={left:0,top:0,width:1512,height:949};
  for (const [w,h] of [[1512,948],[3024,1898]]) {
    for (const x of [0,378,756,1512]) for (const y of [0,0.25,474.5,948.75,949])
      assert.deepEqual(mapPoint(rect,w,h,x,y),{x:x/1512,y:y/949});
    assert.equal(mapPoint(rect,w,h,756,-1),null);
  }
  for (const [w,h] of [[2560,1600],[3840,2160]]) {
    for (const y of [0,1,948,949]) assert.equal(mapPoint(rect,w,h,756,y),null);
  }
  const win={left:0,top:0,width:2560/1.5,height:960};
  assert.deepEqual(mapPoint(win,1706,960,0,480),{x:0,y:0.5});
  assert.deepEqual(mapPoint(win,1706,960,win.width,480),{x:1,y:0.5});
});

test('fullscreen snap uses physical pixels at native and fractional display scales',async()=>{
  const {mapPoint}=await import('../src/renderer/pointer.mjs');
  for (const [w,h,width,height,dpr] of [[1920,1060,2560,1415,1],[1512,948,3024,1898,2],
      [3024,1898,3024,1898,2],[1706,960,2560,1440,1.5],[1462,822,2560,1440,1.75],
      [1706,960,3840,2160,2.25],[1138,628,2560,1415,2.25]]) {
    const rect={left:0,top:0,width:width/dpr,height:height/dpr};
    const options={fullscreen:true,dpr};
    assert.deepEqual(mapPoint(rect,w,h,0,0,options),{x:0,y:0});
    assert.deepEqual(mapPoint(rect,w,h,rect.width,rect.height,options),{x:1,y:1});
  }
  const rect={left:0,top:0,width:1512,height:949};
  for (const [w,h] of [[2560,1600],[3840,2160]])
    assert.equal(mapPoint(rect,w,h,756,0,{fullscreen:true,dpr:2}),null);
  assert.equal(mapPoint(rect,1512,948,756,0,{fullscreen:false,dpr:2}),null);
  assert.deepEqual(mapPoint(rect,1512,948,756,0,{fullscreen:false,dpr:2,clamp:true}),{x:0.5,y:0});
  assert.equal(mapPoint({left:0,top:0,width:1920/2.25,height:480},852,480,0,240,{fullscreen:true,dpr:2.25}),null);
});

test('input reads live fullscreen state and display scale on each pointer event',async t=>{
  let fullscreen=false;
  const {video,events,mouse}=await setup(t,{isFullscreen:()=>fullscreen});
  video.getBoundingClientRect=()=>({left:0,top:0,width:1512,height:949});
  video.videoWidth=1512;
  video.videoHeight=948;
  const move=()=>mouse('pointermove',0,-1,{clientX:756,clientY:0});
  window.devicePixelRatio=2;
  move();
  fullscreen=true;
  window.devicePixelRatio=3;
  move();
  assert.deepEqual(events,[]);
  window.devicePixelRatio=2;
  move();
  assert.deepEqual(events,[{type:'move',x:0.5,y:0}]);
});
