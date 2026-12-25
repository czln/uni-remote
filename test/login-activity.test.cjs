'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createLoginActivity}=require('../scripts/mac-login-proof/legacy-login-activity.cjs');

// Pure mocks. No native library, GUI, network, or actual power assertion.
function fixture() {
  const calls=[];
  const screen={id:13},other={id:81};
  const f={calls,allowed:true,screen,other,count:0,states:[0,1]};
  f.api={
    open(){calls.push('open');return 41;},
    state(handle){assert.equal(handle,41);calls.push('poll');return f.states.shift()??0;},
    close(handle){assert.equal(handle,41);calls.push('close');}
  };
  f.power={
    start(type){calls.push(type);return 0;},
    stop(handle){assert.equal(handle,0);calls.push('release');}
  };
  f.wait=async ms=>{assert.equal(ms,25);calls.push('tick');};
  f.original=()=>f.screen;
  f.primary={sleepingPrimary:id=>id===13,active:true,valid:()=>true};
  f.select=async()=>{calls.push('select');return other;};
  f.authorized=()=>f.allowed;
  f.independent=true;
  f.make=()=>createLoginActivity(f);
  return f;
}

test('remote activity precedes selection and only the owner releases its assertion',async()=>{
  const f=fixture(),lease=f.make();
  assert.equal(await lease.prepare(f),f.other);
  assert.deepEqual(f.calls,['open','poll','tick','poll','prevent-display-sleep','select']);
  await assert.rejects(lease.prepare(f),/正在准备|在准备/);
  lease.release();
  lease.release();
  assert.deepEqual(f.calls.slice(6),['close','release']);
});

test('no wake before authorization or while the previous display is retiring',async()=>{
  for (const allowed of [false,null,1,'true']) {
    const f=fixture();
    f.allowed=allowed;
    await assert.rejects(f.make().prepare(f),/授权/);
    assert.deepEqual(f.calls,[]);
  }
  const f=fixture(),lease=f.make();
  const old=Promise.withResolvers();
  f.primary.restoring=old.promise;
  const cancelled=assert.rejects(lease.prepare(f),/取消/);
  lease.release();
  old.resolve(false);
  await cancelled;
  assert.deepEqual(f.calls,[]);
});

test('cancellation while waiting never tears down a replacement, and a delayed callback cannot select a surface',async()=>{
  const old=fixture(),next=fixture(),pending=Promise.withResolvers();
  old.wait=()=>pending.promise;
  const a=old.make(),b=next.make();
  const cancelled=assert.rejects(a.prepare(old),/取消/);
  a.release();
  assert.equal(await b.prepare(next),next.other);
  pending.resolve();
  await cancelled;
  assert.deepEqual(old.calls,['open','poll','close']);
  assert.equal(next.calls.at(-1),'select');
  b.release();
  assert.deepEqual(next.calls.slice(-2),['close','release']);
});

test('an unavailable, failed or hung worker cannot open a screen or leave a lease',async()=>{
  for (const states of [[-1],[2],[null],[]]) {
    const f=fixture();
    f.states=states;
    await assert.rejects(f.make().prepare(f),/活动/);
    assert.equal(f.calls.at(-1),'close');
    assert(!f.calls.includes('select'));
    assert(f.calls.length<=123);
  }
  const f=fixture();
  f.api=undefined;
  await assert.rejects(f.make().prepare(f),/显示组件/);
  assert.deepEqual(f.calls,[]);
});

test('revocation, physical wake, changed ID, invalid lease, and selection failure all release before returning',async()=>{
  for (const problem of ['revoked','wake','changed','physical','empty','invalid','selection']) {
    const f=fixture();
    f.wait=async()=>{
      if (problem==='revoked') f.allowed=false;
      if (problem==='wake') f.primary.sleepingPrimary=()=>false;
      if (problem==='changed') f.screen={id:9};
    };
    if (problem==='physical') f.select=async()=>f.screen;
    if (problem==='empty') {
      f.screen=null;
      f.primary.headless=()=>true;
      f.primary.active=false;
    }
    if (problem==='invalid') f.primary.valid=()=>false;
    if (problem==='selection') f.select=async()=>{throw Error('selection');};
    await assert.rejects(f.make().prepare(f),/授权|主屏|selection/);
    assert.equal(f.calls.filter(c=>c==='close').length,1);
    assert.equal(f.calls.filter(c=>c==='release').length,problem==='revoked'?0:1);
    if (['revoked','wake','changed'].includes(problem)) assert(!f.calls.includes('select'));
  }
});

test('direct login still uses the verified original screen and a late display cannot survive cancel',async()=>{
  const f=fixture();
  f.independent=false;
  f.primary.sleepingPrimary=()=>assert.fail('should not inspect virtual options');
  f.select=async()=>f.screen;
  const lease=f.make();
  assert.equal(await lease.prepare(f),f.screen);
  lease.release();
  const late=fixture(),waiting=late.make(),done=Promise.withResolvers();
  late.states=[1];
  late.select=()=>done.promise;
  const cancelled=assert.rejects(waiting.prepare(late),/取消/);
  waiting.release();
  done.resolve(late.other);
  await cancelled;
  assert.deepEqual(late.calls.slice(-2),['close','release']);
});

function captured() {
  const f=fixture();
  const bound={
    id:f.screen.id,
    async acquire() {
      assert(!f.calls.includes('snapshot-close'));
      f.calls.push('checked-open');
      return f.other;
    },
    release(){f.calls.push('snapshot-close');}
  };
  f.bound=bound;
  f.primary.sleepLease=id=>{
    assert.equal(id,bound.id);
    f.calls.push('snapshot');
    return bound;
  };
  f.primary.ownsSleepLease=(lease,id)=>lease===bound && id===bound.id;
  f.select=lease=>{
    assert.equal(lease,bound);
    return lease.acquire();
  };
  return f;
}

test('a pre-wake snapshot survives the same television waking up but is retired immediately after selection',async()=>{
  const f=captured();
  f.wait=async()=>{
    f.primary.sleepingPrimary=()=>assert.fail('no fresh sleeping-only lookup after a snapshot');
  };
  const activity=f.make();
  assert.equal(await activity.prepare(f),f.other);
  assert.deepEqual(f.calls,['snapshot','open','poll','poll','prevent-display-sleep','checked-open','snapshot-close']);
  activity.release();
  activity.release();
  assert.deepEqual(f.calls.slice(7),['close','release']);
});

test('old libraries retain the sleeping-only fallback and cannot claim a woken physical TV',async()=>{
  for (const awake of [false,true]) {
    const f=fixture();
    f.primary.supportsSleepLease=false;
    f.primary.sleepLease=()=>assert.fail('unsupported binding');
    f.wait=async()=>{f.primary.sleepingPrimary=()=>!awake;};
    f.select=async lease=>{assert.equal(lease,undefined);return f.other;};
    const activity=f.make();
    if (awake) await assert.rejects(activity.prepare(f),/状态已改变/);
    else assert.equal(await activity.prepare(f),f.other);
    activity.release();
  }
});

test('lost snapshot or identity, mismatched geometry, and late revocation cannot fall back to the television',async()=>{
  for (const step of ['missing','exception','wrong','revoked','timeout','changed','geometry','physical','invalid']) {
    const f=captured();
    if (step==='missing') f.primary.sleepLease=()=>null;
    if (step==='exception') f.primary.sleepLease=()=>{throw Error('private detail');};
    if (step==='wrong') {f.bound.id=19;f.primary.sleepLease=()=>f.bound;}
    if (step==='revoked') f.wait=async()=>{f.allowed=false;};
    if (step==='timeout') f.states=[];
    if (step==='changed') f.wait=async()=>{f.screen={id:91};};
    if (step==='geometry') f.bound.acquire=async()=>{throw Error('主屏布局已改变');};
    if (step==='physical') f.bound.acquire=async()=>f.screen;
    if (step==='invalid') f.primary.valid=()=>false;
    const activity=f.make();
    await assert.rejects(activity.prepare(f),e=>!/private detail/.test(e.message));
    activity.release();
    const neverCaptured=['missing','exception'].includes(step);
    assert.equal(f.calls.filter(s=>s==='snapshot-close').length,neverCaptured?0:1,step);
    if (neverCaptured || step==='wrong') assert(!f.calls.includes('open'));
    if (step!=='invalid') assert(!f.calls.includes('checked-open'));
  }
});

test('reentrant cancellation never hands a released token to the constructor or closes it twice',async()=>{
  for (const step of ['capture','activation','poll','ready','readback','selection','close']) {
    const f=captured(),activity=f.make();
    let first=true;
    if (step==='capture') f.primary.sleepLease=()=>{activity.release();return f.bound;};
    if (step==='activation') f.api.open=()=>{activity.release();return 41;};
    if (step==='poll') f.api.state=()=>{activity.release();return 1;};
    if (step==='ready') f.power.start=()=>{activity.release();return 0;};
    if (step==='readback') f.original=()=>{if(!first) activity.release();first=false;return f.screen;};
    if (step==='selection') f.select=async token=>{assert.equal(token,f.bound);activity.release();return f.other;};
    if (step==='close') f.bound.release=()=>{f.calls.push('snapshot-close');activity.release();};
    await assert.rejects(activity.prepare(f),/取消/);
    activity.release();
    assert.equal(f.calls.filter(s=>s==='snapshot-close').length,1,step);
    if (step!=='close') assert(!f.calls.includes('checked-open'));
  }
});

test('the activity, selector and virtual-display adapter share one checked snapshot and preserve the resulting holder',async()=>{
  const {selectHostDisplay}=require('../src/main/host-display.cjs');
  const {createVirtualDisplay}=require('../src/main/virtual-display.cjs');
  const f=fixture();
  let now=0,awake=false,retired=false;
  const initial={id:-2147483647,scaleFactor:2,bounds:{width:1920,height:1080}};
  const virtual={id:81,scaleFactor:1,bounds:{width:2560,height:1600},displayFrequency:60};
  let display=initial;
  const token={};
  const screen={getPrimaryDisplay:()=>display};
  const api={
    sleepingPrimary:id=>!awake && id===0x80000001,
    sleepSnapshot(id){assert.equal(id,0x80000001);assert(!awake);f.calls.push('snapshot');return token;},
    open(){assert.fail('no ordinary open');},
    openSleeping(){assert.fail('no post-wake guess');},
    openChecked(s,w,h,hz){
      assert.equal(s,token);
      assert(awake);
      assert.deepEqual([w,h,hz],[2560,1600,60]);
      f.calls.push('checked-open');
      return virtual;
    },
    closeSleepSnapshot(s){assert.equal(s,token);f.calls.push('snapshot-close');},
    id:holder=>holder.id,
    promote(holder){assert.equal(holder,virtual);display=virtual;return 1;},
    valid:holder=>!retired && holder===virtual,
    close(holder){assert.equal(holder,virtual);retired=true;}
  };
  const primary=createVirtualDisplay({api,screen,now:()=>now,wait:async ms=>{now+=ms;}});
  f.primary=primary;
  f.original=screen.getPrimaryDisplay;
  f.wait=async()=>{awake=true;};
  f.select=sleepLease=>selectHostDisplay({sleepLease,primary,screen,alive:f.authorized,
    authentication:true,mayCreateLoginDisplay:true,loginMode:{width:2560,height:1600,fps:60},
    settings:{width:1920,height:1080,fps:30}});
  const activity=f.make();
  assert.equal(await activity.prepare(f),virtual);
  assert.deepEqual(f.calls,['snapshot','open','poll','poll','prevent-display-sleep','checked-open','snapshot-close']);
  activity.release();
  assert(primary.valid());
  await primary.release();
  assert(retired && !primary.active);
});
