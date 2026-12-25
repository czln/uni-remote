'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {outputPolicy,SLEEP_MESSAGE,UNKNOWN_MESSAGE,LAYOUT_MESSAGE}=require('../src/main/output-policy.cjs');

test('sleeping, inactive or unknown output denies both desktop modes without trying to change the display',()=>{
  for (const state of [undefined,null,true,0,2,4,99]) {
    let tried=false;
    const policy=outputPolicy({outputState:()=>state,layoutPermitted:()=>{tried=true;return true;}},'darwin');
    const reason=[2,4].includes(state)?SLEEP_MESSAGE:UNKNOWN_MESSAGE;
    for (const virtual of [true,false]) assert.throws(()=>policy.requireReady(virtual),{message:reason});
    assert(!policy.ready() && !tried);
  }
});

test('a new virtual screen needs a separate hardware check, including with no online outputs',()=>{
  for (const state of [1,3]) {
    const machine={outputState:()=>state};
    const policy=outputPolicy(machine,'darwin');
    assert.equal(policy.ready(),state===1);
    for (const read of [null,()=>false,()=>1,()=>{throw Error('private');}]) {
      machine.layoutPermitted=read;
      assert.throws(()=>policy.requireReady(true),{message:LAYOUT_MESSAGE});
    }
    machine.layoutPermitted=()=>true;
    policy.requireReady(true);
    assert.equal(policy.ready(),state===1);
  }
});

test('output permission is never cached and no Mac probe is required for Windows',()=>{
  let value=1;
  const machine={outputState:()=>value};
  const policy=outputPolicy(machine,'darwin');
  assert(policy.ready());
  value=2;
  assert(!policy.ready());
  machine.outputState=()=>{throw Error('private');};
  assert.throws(()=>policy.requireReady(),{message:UNKNOWN_MESSAGE});
  assert(outputPolicy(machine,'win32').ready());
});

test('only a positively bare sleeping system fallback permits output creation without input',()=>{
  for (const state of [2,4]) {
    const machine={outputState:()=>state,bareConsole:()=>true};
    const policy=outputPolicy(machine,'darwin');
    policy.requireReady(true);
    assert.equal(policy.ready(),false);
    assert.throws(()=>policy.requireReady(),{message:SLEEP_MESSAGE});
    for (const denied of [()=>1,()=>false,()=>{throw Error('internal');}]) {
      machine.bareConsole=denied;
      assert.throws(()=>policy.requireReady(true),{message:SLEEP_MESSAGE});
    }
  }
});
