'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {macDisplayRoute,routeMatches,tryExtension,wakeAfterConsent}=require('../src/main/mac-display-route.cjs');
const {createVirtualDisplay}=require('../src/main/virtual-display.cjs');
const {selectHostDisplay}=require('../src/main/host-display.cjs');
const {modeMatches}=require('../src/main/mac-console.cjs');
const {prepareDetachedLogin}=require('../src/main/detached-login.cjs');
const {t}=require('../src/shared/i18n-main.mjs');

function routing(state) {
  const ctx={state,attempts:0,authorized:true};
  ctx.machine={physicalState:()=>ctx.state};
  ctx.route=(independent,after)=>macDisplayRoute({machine:ctx.machine,independent,
    alive:()=>ctx.authorized,wait:async()=>{ctx.attempts++;after?.(ctx);}});
  return ctx;
}
test('the live Mac inventory determines the two modes even with a drawable headless placeholder',async()=>{
  const ctx=routing(1);
  ctx.machine.outputState=()=>1;
  await assert.rejects(ctx.route(false),{message:t('main.outputPolicy.noPhysical')});
  const detached=await ctx.route(true);
  assert.equal(detached,'headless');
  assert.ok(routeMatches(ctx.machine,detached));
  ctx.state=2;
  assert.equal(routeMatches(ctx.machine,detached),false);
  assert.equal(await ctx.route(false),'physical');
  assert.equal(await ctx.route(true),'extension');
  assert.equal(ctx.attempts,0);
  for (ctx.state of [undefined,0,4,5,'1',true]) {
    await assert.rejects(ctx.route(false));
    await assert.rejects(ctx.route(true));
  }
  ctx.machine.physicalState=()=>{throw Error('private');};
  await assert.rejects(ctx.route(true),{message:t('main.outputPolicy.unknown')});
});
test('a sleeping main really gets an extension attempt before any wake question',async()=>{
  const f=routing(3),calls=[];
  assert.equal(await f.route(false),'physical');
  assert.equal(await f.route(true),'extension');
  assert.ok(routeMatches(f.machine,'extension'));
  assert.ok(!routeMatches(f.machine,'physical'));
  const options={machine:f.machine,authorized:()=>f.authorized,
    acquire:async()=>{calls.push('open');return 'virtual';},
    cleanup:async()=>calls.push('close'),wake:async()=>{calls.push('consent');f.state=2;}};
  assert.equal(await tryExtension(options),'virtual');
  assert.deepEqual(calls,['open']);
  calls.length=0;
  const acquire=async()=>{calls.push('open');if(f.state===3) throw Error('not drawable');return 'second';};
  assert.equal(await tryExtension({...options,acquire}),'second');
  assert.deepEqual(calls,['open','close','consent','open']);
  f.state=3;
  f.authorized=false;
  calls.length=0;
  await assert.rejects(tryExtension({...options,acquire}));
  assert.ok(!calls.includes('consent'));
});
test('if macOS wakes a panel during registration, retry without requesting another wake',async()=>{
  const f=routing(3),calls=[];
  const display=await tryExtension({machine:f.machine,authorized:()=>true,
    acquire:async()=>{
      calls.push(f.state);
      if(f.state===3){f.state=2;throw Error('screen changed');}
      return 'extension';
    },cleanup:()=>calls.push('close'),wake:()=>assert.fail('already awake')});
  assert.equal(display,'extension');
  assert.deepEqual(calls,[3,'close',2]);
});

test('a wake is scoped to a single authorized choice, the original display and console',async()=>{
  const f=routing(3),calls=[];
  let main=5;
  Object.assign(f.machine,{display:{extensionMain:()=>main},primaryDrawable:()=>f.state===2,
    wakePhysical:(id,locked)=>{calls.push([id,locked]);return 12;},
    finishDetached:token=>calls.push(token)});
  const opts={machine:f.machine,authorized:()=>f.authorized,locked:true,wait:async()=>{f.state=2;}};
  await assert.rejects(wakeAfterConsent({...opts,ask:()=>false}));
  await assert.rejects(wakeAfterConsent({...opts,ask:()=>{main=9;return true;}}));
  await assert.rejects(wakeAfterConsent({...opts,ask:()=>{f.authorized=false;return true;}}));
  assert.deepEqual(calls,[]);
  f.authorized=true;
  await wakeAfterConsent({...opts,ask:()=>true});
  assert.deepEqual(calls,[[9,true],12]);
});
test('a detached desktop refresh is distinct from login and only follows stale sleeping records',async()=>{
  const calls=[];
  let state=2;
  const machine={physicallyDetached:()=>true,outputState:()=>state,
    loginOutput:{eligible:()=>{throw Error('login only');}},
    detachedDrawable:()=>state===1,detachedFallback:()=>true,
    bareConsole:()=>state===4,refreshDetachedDesktop(){calls.push('desktop');state=1;return 81;},
    finishDetached:token=>calls.push(token)};
  const opts={machine,authorized:()=>true,mode:{width:1920,height:1080,fps:60},desktop:true};
  await assert.rejects(prepareDetachedLogin({...opts,authorized:()=>false}));
  assert.deepEqual(calls,[]);
  assert.equal(await prepareDetachedLogin(opts),null);
  assert.equal(await prepareDetachedLogin(opts),null);
  state=4;
  assert.deepEqual(await prepareDetachedLogin(opts),opts.mode);
  assert.deepEqual(calls,['desktop',81]);
});
const settings={width:3840,height:2160,fps:60,virtual:true};
function lease() {
  const f={time:0,main:{id:1,bounds:{x:0,y:0,width:1512,height:982},scaleFactor:2,displayFrequency:120},
    target:{id:-2147483646,bounds:{x:-1920,y:10,width:1920,height:1080},scaleFactor:2,displayFrequency:60},
    live:true,closed:0,verified:0,opened:0,bound:true};
  const screen={getPrimaryDisplay:()=>f.main,getAllDisplays:()=>[f.main,f.target]};
  const pointer={owned:true};
  const api={
    open(){throw Error('unexpected primary creation');},
    promote(){throw Error('unexpected primary promotion');},
    sleepingPrimary(){throw Error('legacy check used');},
    openExtension(...args){assert.deepEqual(args,[1,3840,2160,60]);f.opened++;return pointer;},
    extensionState:p=>p===pointer?1:-1,extensionBound:p=>p===pointer && f.bound,
    id:()=>0x80000002,valid:p=>p===pointer && f.live,
    verify(id,d,q,hz,p,main){
      assert.equal(id,0x80000002);assert.equal(main,1);assert.equal(p,pointer);
      assert.deepEqual(d,f.target);
      f.verified++;
      const data={id,main,width:3840,height:2160,pointWidth:1920,pointHeight:1080,hz,x:-1920,y:10};
      for (const invalid of [{main:id},{x:0},{y:0},{main:0},{main:undefined},{hz:30}])
        assert.equal(modeMatches({...data,...invalid},id,d,q,hz,main),false);
      return modeMatches(data,id,d,q,hz,main);
    },
    close(p){assert.equal(p,pointer);f.closed++;return 1;},restored:()=>1
  };
  const primary=createVirtualDisplay({api,screen,now:()=>f.time,wait:async ms=>{f.time+=ms;},timeoutMs:350});
  const acquire=()=>selectHostDisplay({screen,primary,settings,macRoute:'extension',alive:()=>f.live});
  return Object.assign(f,{api,screen,primary,acquire});
}
test('the extension is independently verified without promoting or moving a physical main',async()=>{
  const f=lease();
  const d=await f.acquire();
  assert.deepEqual(d,f.target);
  assert.equal(f.verified,1);
  assert.equal(f.primary.extended,true);
  assert.deepEqual(f.primary.currentExtension(),d);
  assert.ok(f.primary.valid());
  f.target.bounds.x++;
  assert.equal(f.primary.currentExtension(),null);
  assert.equal(f.primary.valid(),false);
  assert.equal(d.bounds.x,-1920);
  assert.equal(await f.primary.release(),true);
  assert.equal(f.primary.currentExtension(),null);
  assert.equal(f.closed,1);
});
test('an expired ID, duplicate target, changed main or hotplug cannot redirect extension input',async()=>{
  for (const mutate of [f=>{f.target.id=2;},f=>{f.main.id=55;},
    f=>{f.screen.getAllDisplays=()=>[f.main,f.target,f.target];},
    f=>{f.screen.getAllDisplays=()=>[f.main];},f=>{f.bound=false;}]) {
    const f=lease();
    await f.acquire();
    mutate(f);
    assert.equal(f.primary.currentExtension(),null);
    await f.primary.release();
    assert.equal(f.closed,1);
  }
});
test('extension acquisition fails closed before/after a mode probe and during cancellation',async()=>{
  for (const mutate of [f=>{delete f.api.verify;},f=>{delete f.api.extensionState;},
    f=>{f.api.id=()=>1;},f=>{f.api.extensionState=()=>-1;},f=>{f.api.verify=()=>{f.main.id=3;return true;};},
    f=>{f.api.verify=()=>{f.target.bounds.x++;return true;};},
    f=>{f.api.verify=()=>{f.live=false;return true;};}]) {
    const f=lease();
    mutate(f);
    await assert.rejects(f.acquire());
    assert.equal(f.primary.active,false);
    assert.equal(f.closed,f.opened);
    assert.equal(f.primary.currentExtension(),null);
  }
});
