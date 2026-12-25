'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {prepareDetachedLogin}=require('../src/main/detached-login.cjs');

// Pure policy tests. These do not load CoreGraphics, power management,
// the screen capture API or input support.
function run() {
  const ctx={allowed:true,physical:false,state:2,display:false,calls:[],trace:[]};
  const mode={width:3840,height:2160,fps:60};
  ctx.machine={
    physicallyDetached:()=>!ctx.physical,
    outputState:()=>ctx.state,
    detachedDrawable:()=>ctx.display,
    loginOutput:{eligible:()=>ctx.state===3 && !ctx.physical},
    refreshDetached(){ctx.calls.push('refresh');return 42;},
    finishDetached(token){ctx.calls.push(token);}
  };
  ctx.prepare=(request=mode)=>prepareDetachedLogin({
    machine:ctx.machine,authorized:()=>ctx.allowed,mode:request,
    trace:(stage,status)=>ctx.trace.push([stage,status])
  });
  return ctx;
}

test('invalid mode, untrusted peer and connected hardware cannot refresh a stale output',async()=>{
  const f=run();
  await assert.rejects(f.prepare({width:123,height:456,fps:60}));
  f.allowed=false;
  await assert.rejects(f.prepare());
  f.allowed=true;f.physical=true;
  await assert.rejects(f.prepare());
  f.machine.physicallyDetached=()=>undefined;
  await assert.rejects(f.prepare());
  assert.deepEqual(f.calls,[]);
});

test('a physical hotplug at any preflight sample interrupts the detached request',async()=>{
  const f=run();
  let calls=0;
  f.machine.physicallyDetached=()=>++calls<3;
  await assert.rejects(f.prepare(),/无屏环境/);
  assert.deepEqual(f.calls,[]);
});

test('only a verified virtual output can replace a stale sleeping primary',async()=>{
  const f=run();
  f.machine.refreshDetached=()=>{
    f.calls.push('refresh');f.state=1;f.display=true;
    return 42;
  };
  assert.equal(await f.prepare(),null);
  assert.deepEqual(f.calls,['refresh',42]);
  assert.deepEqual(f.trace,[['detached',2],['refresh',1],['output',1]]);
});

test('loss of authorization during refresh immediately retires the owner token',async()=>{
  const f=run();
  f.machine.refreshDetached=()=>{f.allowed=false;return 105;};
  await assert.rejects(f.prepare(),/授权/);
  assert.deepEqual(f.calls,[105]);
});

test('neither an empty console nor another drawable virtual screen requests activity',async()=>{
  const f=run();
  f.state=3;
  assert.deepEqual(await f.prepare(),{width:3840,height:2160,fps:60});
  f.state=1;
  await assert.rejects(f.prepare(),/身份未确认/);
  f.display=true;
  assert.equal(await f.prepare(),null);
  assert.deepEqual(f.calls,[]);
});

test('a verified active system placeholder can wake an idle, still-locked login window once',async()=>{
  const f=run();
  f.state=1;f.display=true;
  f.machine.detachedFallback=()=>true;
  assert.equal(await f.prepare(),null);
  assert.deepEqual(f.calls,['refresh',42]);
  assert.deepEqual(f.trace,[['detached',1],['refresh',1],['output',1]]);
});

test('changing an active placeholder aborts before refresh or releases its token',async()=>{
  for (const changedAt of [2,3]) {
    const f=run();
    f.state=1;f.display=true;
    let checks=0;
    f.machine.detachedFallback=()=>++checks<changedAt;
    await assert.rejects(f.prepare(),/占位屏/);
    assert.deepEqual(f.calls,changedAt===2?[]:['refresh',42]);
  }
});
