'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createInput } = require('../src/main/input.cjs');

const key = (code, down = true) => ({ type: 'key', code, down });
const move = (x = 0.5, y = 0.5) => ({ type: 'move', x, y });
const button = (button, down, x = 0.5, y = 0.5) => ({ type: 'button', x, y, button, down });
const wheel = (dx, dy) => ({ type: 'wheel', x: 0, y: 1, dx, dy });

// Never open real system input libraries in tests, including on macOS.
function host(platform, displayId, options={}) {
  const state = {
    display: { id: 2, bounds: { x: 0, y: 0, width: 1280, height: 800 }, scaleFactor: 2 },
    events: [], freed: [], fail: false
  };
  const screen = { getPrimaryDisplay: () => state.display };
  const funcs = {
    CGEventCreateMouseEvent: (_, type, point, button) => ({ type, point, button }),
    CGEventCreateKeyboardEvent: (_, code, down) => ({ code, down }),
    CGEventCreateScrollWheelEvent2: (_, unit, count, y, x) => ({ unit, count, y, x }),
    CGEventSetFlags: (e, flags) => { e.flags = flags; },
    CGEventSetIntegerValueField: (e, field, value) => { e[field] = value; },
    CGEventPostToPid: (pid,event) => state.events.push({pid,event}),
    CGEventPost: (_, event) => {
      if (state.fail) throw Error('mock post failed');
      state.events.push(event);
    },
    CFRelease: event => state.freed.push(event),
    SendInput(count, input, size) {
      assert.equal(count, 1);
      assert.equal(input.length, 40);
      assert.equal(size, 40);
      state.events.push(input.readUInt32LE(0) === 1
        ? { scan: input.readUInt16LE(10), flags: input.readUInt32LE(12) }
        : { x: input.readInt32LE(8), y: input.readInt32LE(12),
          data: input.readInt32LE(16), flags: input.readUInt32LE(20) });
      if (state.fail) { state.fail = false; return 0; }
      return 1;
    }
  };
  const ffi = {
    load: () => ({ func: name => { assert.ok(Object.hasOwn(funcs, name)); return funcs[name]; } }),
    struct: fields => fields, sizeof: () => 8
  };
  return Object.assign(state, createInput(screen, { displayId, platform, ffi,outputReady:()=>true,...options }));
}

test('a sleeping display blocks cleanup, including retried releases after a wake',()=>{
  for (const loginOwner of [undefined,()=>321]) {
    let ready=true;
    const h=host('darwin',2,{loginOwner,outputReady:()=>ready});
    h.handle(key('ShiftLeft'));
    h.handle(button(0,true));
    assert.equal(h.events.length,2);
    ready=false;
    assert.equal(h.handle({type:'reset'}),true);
    ready=true;
    assert.equal(h.releaseAll(),true);
    assert.throws(()=>h.handle(key('KeyX')),/显示输出/);
    assert.equal(h.events.length,2);
  }
});

test('the final power check is mandatory even for a wheel after a move and for a verified PID',()=>{
  assert.throws(()=>host('darwin',2,{outputReady:null}),/显示状态/);
  let calls=0;
  const desktop=host('darwin',2,{outputReady:()=>++calls===1});
  assert.throws(()=>desktop.handle(wheel(1,1)),/显示输出/);
  assert.equal(desktop.events.length,1);
  assert.equal(desktop.freed.length,2);
  for (const read of [()=>false,()=>undefined,()=>{throw Error('private');}]) {
    const login=host('darwin',2,{loginOwner:()=>123,outputReady:read});
    assert.throws(()=>login.handle(move()),/显示输出/);
    assert.equal(login.events.length,0);
    assert.equal(login.freed.length,1);
  }
});

test('a system sleep notification irrevocably freezes the current input route',()=>{
  const h=host('darwin',2);
  h.handle(button(0,true));
  h.freeze();
  assert.equal(h.releaseAll(),true);
  assert.equal(h.events.length,1);
  assert.throws(()=>h.handle(move()),/显示输出/);
});

test('input rejects unknown commands, invalid coordinates and non-whitelisted key values before native calls', () => {
  for (const platform of ['darwin', 'win32']) {
    const h = host(platform);
    for (const event of [null, undefined, [], 'reset', {}, { type: '__proto__' },
      { type: 'exec' }, { ...move(), extra: true }, move(-0.01, 0), move(1.01, 1),
      move(Infinity, 0), move(0, NaN), move('0', 1), button(3, true), button(1, 1),
      wheel(10001, 0), wheel(NaN, 1), wheel({}, 1), key('constructor'), key('__proto__'),
      key('KeyA', 1), key(0), key('KeyA\0'), { type: 'key', code: 'KeyA' }]) {
      assert.equal(h.handle(event), false);
    }
    assert.equal(h.handle(key('KeyA', false)), true);
    assert.equal(h.handle(button(0, false)), true);
    assert.deepEqual(h.events, []);
  }
});

test('macOS targets Retina points, drags, double clicks and releases held mouse after display loss', () => {
  const h = host('darwin');
  h.handle(button(0, true));
  h.handle(button(0, false));
  h.handle(button(0, true));
  h.handle(move(1, 1));
  h.display = null;
  assert.throws(() => h.handle(move()), /主显示器/);
  assert.equal(h.releaseAll(), true);
  assert.deepEqual(h.events.map(e => e.type), [1, 2, 1, 6, 2]);
  assert.equal(h.events[2][1], 2);
  assert.deepEqual(h.events[0].point, { x: 640, y: 400 });
  assert.deepEqual(h.events.at(-1).point, { x: 1279, y: 799 });
  assert.deepEqual(h.freed, h.events);
});

test('macOS simultaneous modifiers, repeats, pixel wheel, focus reset and idempotent disconnect', () => {
  const h = host('darwin');
  h.handle(key('ShiftLeft'));
  h.handle(key('ShiftRight'));
  h.handle(key('ShiftLeft', false));
  h.handle(key('KeyA'));
  h.handle(key('KeyA'));
  h.handle(wheel(-2, 10));
  h.handle(button(2, true));
  assert.equal(h.handle({ type: 'reset' }), true);
  assert.equal(h.releaseAll(), true);
  assert.equal(h.events[4].code, 0);
  assert.equal(h.events[4][8], 1);
  assert.deepEqual(h.events[6], { unit: 0, count: 2, x: 2, y: -10, flags: 1 << 17 });
  assert.deepEqual(h.events.slice(-3).map(e => [e.type ?? e.code, e.flags]),
    [[4, 1 << 17], [0, 1 << 17], [60, 0]]);
  assert.equal(h.events.length, 11);
  h.fail = true;
  assert.throws(() => h.handle(move()), /mock post failed/);
  assert.equal(h.freed.length, h.events.length + 1);
});

test('Windows maps absolute primary-screen input independently of DPI and encodes signed wheel deltas', () => {
  const h = host('win32');
  h.display.scaleFactor = 1.25;
  h.handle(move(0, 1));
  h.handle(button(1, true));
  h.handle(wheel(100, 100));
  h.handle({ type: 'reset' });
  assert.deepEqual(h.events[0], { x: 0, y: 65535, data: 0, flags: 0x8001 });
  assert.deepEqual(h.events[1], { x: 32768, y: 32768, data: 0, flags: 0x8021 });
  assert.deepEqual(h.events.slice(3).map(e => [e.flags, e.data]), [[0x800, -120], [0x1000, 120], [0x8041, 0]]);
});

test('Windows uses extended scan codes and attempts every release despite one native error', () => {
  const h = host('win32');
  h.handle(key('ControlRight'));
  h.handle(key('ControlRight'));
  h.handle(key('KeyC'));
  h.fail = true;
  assert.equal(h.releaseAll(), false);
  assert.equal(h.releaseAll(), true);
  assert.deepEqual(h.events, [
    { scan: 29, flags: 9 }, { scan: 46, flags: 8 },
    { scan: 46, flags: 10 }, { scan: 29, flags: 11 },
    { scan: 46, flags: 10 } // Only the failed KeyC release is retried.
  ]);
  h.fail = true;
  assert.throws(() => h.handle(key('ArrowRight')), /Windows/);
});

test('both platforms reject stale primary displays for all input while allowing a final reset', () => {
  for (const platform of ['darwin', 'win32']) {
    const h = host(platform, 2);
    h.handle(key('ShiftLeft'));
    h.handle(button(0, true));
    h.display.id = 3;
    for (const event of [key('KeyZ'), key('ShiftLeft', false), button(0, false), move(), wheel(4, 6)]) {
      assert.throws(() => h.handle(event), /主显示器已更换/);
    }
    assert.equal(h.events.length, 2);
    h.display = null;
    assert.throws(() => h.handle(key('KeyA')), /主显示器不可用/);
    assert.equal(h.handle({ type: 'reset' }), true);
    assert.equal(h.events.length, 4);
    assert.equal(h.releaseAll(), true);
    assert.equal(h.events.length, 4);
  }
});

test('a failed mouse release keeps its original position until retry even without a display', () => {
  const h = host('darwin', 2);
  h.handle(button(2, true, 0.25, 0.5));
  h.display = null;
  h.fail = true;
  assert.equal(h.handle({ type: 'reset' }), false);
  h.fail = false;
  assert.equal(h.releaseAll(), true);
  assert.equal(h.releaseAll(), true);
  assert.deepEqual(h.events.map(e => e.type), [3, 4]);
  assert.deepEqual(h.events[1].point, { x: 320, y: 400 });
});

test('login input only targets the locally verified system owner, never the global desktop',()=>{
  let owner=200, allowed=true;
  const h=host('darwin',2,{loginOwner:()=>owner,authorize:()=>allowed});
  assert.equal(h.handle(key('MetaLeft')),false);
  assert.equal(h.handle(key('F1')),false);
  assert.equal(h.handle(wheel(1,1)),false);
  assert.equal(h.handle(button(2,true)),false);
  assert.equal(h.handle(key('KeyA')),true);
  assert.equal(h.handle(key('KeyA')),false);
  assert.equal(h.handle(move()),true);
  assert.equal(h.events.length,2);
  assert(h.events.every(e=>e.pid===200));
  owner=0;
  assert.throws(()=>h.handle(key('Enter')),/已失效/);
  allowed=false;
  assert.throws(()=>h.handle(move()),/已改变/);
  assert.equal(h.releaseAll(),true);
  assert.equal(h.events.length,2);
  assert.equal(h.freed.length,3);
});

test('per-turn handle context shares validated display and console check without leaking to releaseAll',()=>{
  let primaryReads=0;
  let modeReads=0;
  const turns=[];
  const display={id:2,bounds:{x:0,y:0,width:1280,height:800},scaleFactor:2};
  const screen={getPrimaryDisplay(){primaryReads++;return display;}};
  const funcs={
    CGEventCreateMouseEvent:(_,type,point,btn)=>({type,point,btn}),
    CGEventCreateKeyboardEvent:(_,code,down)=>({code,down}),
    CGEventCreateScrollWheelEvent2:(_,unit,count,y,x)=>({unit,count,y,x}),
    CGEventSetFlags:(e,flags)=>{e.flags=flags;},
    CGEventSetIntegerValueField:(e,field,value)=>{e[field]=value;},
    CGEventPost:()=>{},
    CFRelease:()=>{}
  };
  const ffi={load:()=>({func:name=>funcs[name]}),struct:f=>f,sizeof:()=>8};
  const input=createInput(screen,{
    displayId:2,platform:'darwin',ffi,
    authorize(turn) {
      modeReads++;
      if (turn) turn.consoleOk=true;
      return true;
    },
    outputReady(turn) {
      turns.push(turn);
      if (!turn?.consoleOk) modeReads++;
      const d=turn?.display ?? screen.getPrimaryDisplay();
      return d?.id===2;
    }
  });
  input.handle(move());
  input.handle(button(0,true));
  input.handle(wheel(1,2));
  input.handle(key('KeyA'));
  assert.equal(primaryReads,4);
  assert.equal(modeReads,4);
  assert.equal(turns.length,5);
  assert(turns.every(t=>t && t.consoleOk===true && t.display===display));
  assert.equal(turns[2],turns[3]); // move + wheel share one synchronous turn
  assert.notEqual(turns[0],turns[1]);

  // releaseAll runs outside any handle() turn and must re-read live state.
  turns.length=0;
  assert.equal(input.releaseAll(),true);
  assert(turns.length>=1 && turns.every(t=>t===undefined));
  assert(primaryReads>4 && modeReads>4);
});
