'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

async function setup(t) {
  const {attachInput} = await import('../src/renderer/pointer.mjs');
  const video = new EventTarget();
  const events = [], frames = new Map(), captured = new Set();
  let index = 0;
  const globals = {
    window: new EventTarget(),
    requestAnimationFrame: fn => {frames.set(++index, fn); return index;},
    cancelAnimationFrame: id => frames.delete(id)
  };
  for (const [key, value] of Object.entries(globals)) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, {value, configurable:true});
    t.after(() => {
      if (saved) Object.defineProperty(globalThis, key, saved);
      else delete globalThis[key];
    });
  }
  Object.assign(video, {
    videoWidth:1920, videoHeight:1080, clientHeight:800,
    getBoundingClientRect: () => ({left:0, top:50, width:800, height:800}),
    focus() {},
    setPointerCapture: id => captured.add(id),
    hasPointerCapture: id => captured.has(id),
    releasePointerCapture: id => captured.delete(id)
  });
  const reset = attachInput(video, data => events.push(data));
  function dispatch(type, payload, target = video) {
    const event = Object.assign(new Event(type, {cancelable:true}), payload);
    target.dispatchEvent(event);
    return event.defaultPrevented;
  }
  const mouse = (type, buttons, button, extra) =>
    dispatch(type, {pointerId:1, buttons, button, clientX:400, clientY:450, ...extra});
  const key = (type, code, metaKey = false, repeat = false) =>
    dispatch(type, {code, metaKey, repeat});
  return {events, frames, captured, dispatch, mouse, key, reset};
}

test('left + right + middle chords arrive as pointermove, release at clamped edge', async t => {
  const {mouse, events} = await setup(t);
  mouse('pointerdown',1,0);
  mouse('pointermove',3,2);
  mouse('pointermove',7,1);
  mouse('pointermove',6,0);
  mouse('pointermove',2,1);
  mouse('pointerup',0,2,{clientX:901,clientY:40});
  mouse('lostpointercapture',0,-1);
  const buttons=events.filter(e => e.type==='button');
  assert.deepEqual(buttons.map(e => [e.button,e.down]), [
    [0,true],[2,true],[1,true],[0,false],[1,false],[2,false]
  ]);
  assert.equal(buttons[0].x,.5);
  assert.equal(buttons[0].y,.5);
  assert.equal(buttons.at(-1).x,1);
  assert.equal(buttons.at(-1).y,0);
  assert.equal(events.at(-1).type,'button');
});

test('black bars cannot initiate drag, secondary pointer cannot steal a drag, blur releases it', async t => {
  const {mouse, events, frames, captured, dispatch} = await setup(t);
  mouse('pointerdown',1,0,{clientY:55});
  mouse('pointermove',1,-1);
  mouse('pointerup',0,0);
  assert.equal(events.length,0);
  mouse('pointerdown',2,2);
  mouse('pointermove',1,0,{pointerId:3});
  mouse('pointerup',0,0,{pointerId:3});
  assert.equal(events.length,1);
  mouse('pointermove',2,-1);
  assert.equal(frames.size,1);
  dispatch('blur',{},window);
  assert.equal(frames.size,0);
  assert.equal(captured.size,0);
  mouse('pointerup',0,2);
  assert.deepEqual(events.map(e=>e.type),['button','reset']);
});

test('pending movement precedes a wheel event, lost pointer cancels queued movement', async t => {
  const {mouse, events, frames} = await setup(t);
  mouse('pointermove',0,-1,{clientX:200});
  mouse('wheel',0,-1,{deltaMode:1,deltaX:1,deltaY:-2});
  assert.equal(frames.size,0);
  assert.deepEqual(events, [
    {type:'move',x:.25,y:.5},
    {type:'wheel',x:.5,y:.5,dx:16,dy:-32}
  ]);
  mouse('pointerdown',1,0);
  mouse('pointermove',1,-1);
  mouse('lostpointercapture',0,-1);
  assert.equal(events.at(-1).type,'reset');
  assert.equal(frames.size,0);
});

test('missing Command chord releases come before Meta-up and preserve Shift', async t => {
  const {key, events} = await setup(t);
  key('keydown','ShiftLeft');
  key('keydown','MetaLeft',true);
  key('keydown','KeyC',true);
  key('keyup','MetaLeft');
  key('keyup','KeyC');
  key('keyup','ShiftLeft');
  assert.deepEqual(events.map(e=>[e.code,e.down]), [
    ['ShiftLeft',true],['MetaLeft',true],['KeyC',true],
    ['KeyC',false],['MetaLeft',false],['ShiftLeft',false]
  ]);
});

test('missing Meta-up is reconciled on the next ordinary key, blur clears stale keys', async t => {
  const {key, events, dispatch} = await setup(t);
  key('keydown','MetaRight',true);
  key('keydown','KeyC',true);
  assert.equal(key('keydown','KeyQ',true),false);
  key('keydown','KeyA');
  key('keydown','KeyA',false,true);
  dispatch('blur');
  key('keyup','KeyA');
  assert.deepEqual(events.map(e=>e.type==='reset'?'reset':[e.code,e.down]), [
    ['MetaRight',true],['KeyC',true],['KeyC',false],['MetaRight',false],
    ['KeyA',true],['KeyA',true],'reset'
  ]);
});
