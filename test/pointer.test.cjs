'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

async function setup(t, options) {
  const {attachInput, MOVE_INTERVAL_MS} = await import('../src/renderer/pointer.mjs');
  const video = new EventTarget();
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
    const event = Object.assign(new Event(type, {cancelable: true}), payload);
    target.dispatchEvent(event);
    return event.defaultPrevented;
  }
  const mouse = (type, buttons, button, extra) =>
    dispatch(type, {pointerId: 1, buttons, button, clientX: 400, clientY: 450, ...extra});
  const key = (type, code, metaKey = false, repeat = false) =>
    dispatch(type, {code, metaKey, repeat});
  return {events, timers, captured, dispatch, mouse, key, reset, advance, skew, MOVE_INTERVAL_MS};
}

test('first pointer move sends immediately, burst coalesces to latest within 4-8ms window, and resumes immediate after idle', async t => {
  const {mouse, events, timers, advance, MOVE_INTERVAL_MS} = await setup(t);
  assert.ok(MOVE_INTERVAL_MS >= 4 && MOVE_INTERVAL_MS <= 8);

  mouse('pointermove', 0, -1, {clientX: 200});
  assert.equal(timers.size, 0);
  assert.deepEqual(events, [{type: 'move', x: 0.25, y: 0.5}]);

  advance(1);
  mouse('pointermove', 0, -1, {clientX: 300});
  advance(1);
  mouse('pointermove', 0, -1, {clientX: 500});
  advance(1);
  mouse('pointermove', 0, -1, {clientX: 600});
  assert.equal(events.length, 1);
  assert.equal(timers.size, 1);

  advance(MOVE_INTERVAL_MS - 4);
  assert.equal(events.length, 1);

  advance(1);
  assert.equal(timers.size, 0);
  assert.deepEqual(events, [
    {type: 'move', x: 0.25, y: 0.5},
    {type: 'move', x: 0.75, y: 0.5}
  ]);

  advance(1);
  mouse('pointermove', 0, -1, {clientX: 700});
  assert.equal(events.length, 2);
  assert.equal(timers.size, 1);

  advance(MOVE_INTERVAL_MS - 1);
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

  advance(1);
  mouse('pointermove', 1, -1, {clientX: 500});
  advance(1);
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
  advance(1);
  mouse('pointermove', 1, -1, {clientX: 600});
  assert.equal(timers.size, 1);
  advance(1);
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
