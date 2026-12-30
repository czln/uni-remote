'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');

const filename = require.resolve('../src/main/preload.cjs');
const preload = new vm.Script(readFileSync(filename, 'utf8'), { filename });

function fixture() {
  const calls = [];
  const state = {
    process: { platform: 'win32' },
    document: { hasFocus: () => true, hidden: false },
    navigator: { userActivation: { isActive: true } },
    require(name) {
      assert.equal(name, 'electron');
      return {
        contextBridge: { exposeInMainWorld(key, value) { state[key] = value; } },
        ipcRenderer: { send(...message) { calls.push(message); } },
      };
    },
  };
  preload.runInNewContext(state);
  return { ...state, calls, command: state.uni.command };
}

test('Windows preload requires fresh user activation in a visible, focused document for login and wake actions', () => {
  for (const action of ['openLogin', 'confirmLoginSurface', 'wakeDisplay']) {
    const { calls, command, document, navigator } = fixture();
    const dispatch = () => command(action, null, 'current-session');
    document.hasFocus = () => false;
    dispatch();
    document.hasFocus = () => true;
    document.hidden = true;
    dispatch();
    document.hidden = false;
    navigator.userActivation.isActive = false;
    dispatch();
    delete navigator.userActivation;
    dispatch();
    assert.deepEqual(calls, []);
    navigator.userActivation = { isActive: true };
    dispatch();
    assert.deepEqual(calls, [['uni:cmd', action, null, 'current-session']]);
  }
});

test('Windows preload keeps display-mode selection separate from login confirmation', () => {
  const { calls, command } = fixture();
  for (const action of ['openLogin', 'confirmLoginSurface', 'wakeDisplay']) {
    for (const badId of [undefined, null, 17, {}]) command(action, null, badId);
    for (const payload of [undefined, true, 1.5, '1', {}, [1], Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      command(action, payload, 's');
    }
  }
  command('confirmLoginSurface', 1, 's');
  command('openLogin', null, '');
  assert.deepEqual(calls, []);
  command('openLogin', 1, 's');
  assert.deepEqual(calls, [['uni:cmd', 'openLogin', 1, 's']]);
});
