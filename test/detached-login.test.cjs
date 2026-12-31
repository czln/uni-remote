'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {prepareDetachedLogin}=require('../src/main/detached-login.cjs');
const {createSessionPower}=require('../src/main/session-power.cjs');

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

function reconnect({desktop=false,advance=()=>{}}={}) {
  const f=run();
  Object.assign(f,{state:1,display:true,retiring:true,fallback:false,polls:0});
  Object.assign(f.machine,{
    detachedRetiring:()=>f.retiring,
    detachedFallback:()=>f.fallback,
    refreshDetachedDesktop(){f.calls.push('desktop');return 38;},
    bareConsole:()=>f.state===3 && !f.physical
  });
  f.prepare=()=>prepareDetachedLogin({
    machine:f.machine,authorized:()=>f.allowed,mode:{width:3840,height:2160,fps:120},desktop,
    wait:async ms=>{if (ms===80) advance(f,++f.polls);},
    keepAwake:()=>f.calls.push('hold'),
    trace:(stage,status)=>f.trace.push([stage,status])
  });
  return f;
}

for (const desktop of [false,true]) test('retired 4K120 main must disappear before '+(desktop?'desktop':'login')+' reacquisition',async()=>{
  const f=reconnect({desktop,advance(f,n) {
    if (n===4) {f.retiring=false;f.fallback=true;}
  }});
  assert.equal(await f.prepare(),null);
  assert.equal(f.polls,6,'three stable replacement samples, none from the retiring screen');
  assert.deepEqual(f.calls,desktop?['desktop','hold',38]:['refresh','hold',42]);
  assert.deepEqual(f.trace,[['detached',1],['retiring',1],['refresh',1],['output',1]]);
});

test('a bare console may replace the old screen only after it settles',async()=>{
  const f=reconnect({advance(f,n){
    if (n===3) {f.state=3;f.display=false;f.retiring=false;}
  }});
  assert.deepEqual(await f.prepare(),{width:3840,height:2160,fps:120});
  assert.equal(f.polls,5);
  assert.deepEqual(f.calls,['refresh','hold',42]);
});

test('no reuse on timeout, unrelated replacement, late hotplug or loss of trust',async()=>{
  for (const [mutate,reason] of [
    [()=>{},/旧显示器记录/],
    [f=>{f.retiring=false;},/身份未确认/],
    [f=>{f.physical=true;},/无屏环境/],
    [f=>{f.allowed=false;},/授权/],
    [f=>{if (f.polls===44) f.state=3;},/旧显示器记录/]
  ]) {
    const f=reconnect({advance:mutate});
    await assert.rejects(f.prepare(),reason);
    assert.deepEqual(f.calls,['refresh','hold',42]);
  }
});

test('headless power is acquired before the short assertion ends and never after revocation',async()=>{
  const f=reconnect();
  f.retiring=false;f.fallback=true;
  assert.equal(await f.prepare(),null);
  assert.deepEqual(f.calls,['refresh','hold',42]);
  const cancelled=reconnect();
  cancelled.machine.refreshDetached=()=>{cancelled.allowed=false;return 71;};
  await assert.rejects(cancelled.prepare(),/授权/);
  assert.deepEqual(cancelled.calls,[71]);
  const refused=reconnect();
  refused.machine.refreshDetached=()=>0;
  await assert.rejects(refused.prepare(),/无法刷新/);
  assert.deepEqual(refused.calls,[]);
});

test('a cancelled handoff keeps power until headless retirement even after the active route is cleared',async()=>{
  const stopped=[];
  const power=createSessionPower({start:()=>7,stop:id=>stopped.push(id)});
  const restoring=Promise.withResolvers();
  power.start('prevent-display-sleep','headless');
  // The stream ended before the desktop became available. No route at stop.
  power.stop(restoring.promise);
  assert.deepEqual(stopped,[]);
  restoring.resolve();
  await restoring.promise;
  assert.deepEqual(stopped,[7]);

  // Reusing the same assertion on a physical output must replace its policy.
  power.start('prevent-display-sleep','headless');
  power.start('prevent-display-sleep','physical');
  power.stop(new Promise(()=>{}));
  assert.deepEqual(stopped,[7,7]);
});

test('a late display restore cannot drop the successor power assertion across unlock or reconnect',async()=>{
  const events=[];
  let id=0;
  const power=createSessionPower({
    start(type){events.push(type);return id++;},stop(token){events.push(token);}
  });
  const first=Promise.withResolvers();
  power.start('prevent-display-sleep','headless');
  power.start('prevent-display-sleep','headless'); // In-place unlock.
  power.stop(first.promise);
  assert.deepEqual(events,['prevent-display-sleep']);
  power.start('prevent-display-sleep','headless'); // Quick reconnect.
  first.resolve(true);
  await first.promise;
  assert.deepEqual(events,['prevent-display-sleep']);
  const second=Promise.withResolvers();
  power.stop(second.promise);
  second.reject(Error('display restore failed'));
  await assert.rejects(second.promise);
  assert.deepEqual(events,['prevent-display-sleep',0]);
  power.start('prevent-app-suspension');
  power.start('prevent-display-sleep');
  power.stop();
  power.stop();
  assert.deepEqual(events.slice(-4),['prevent-app-suspension','prevent-display-sleep',1,2]);
});
