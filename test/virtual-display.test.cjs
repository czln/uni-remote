'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {createVirtualDisplay}=require('../src/main/virtual-display.cjs');
const {resolveFormat}=require('../src/main/native-video.cjs');

const hd={width:1920,height:1080,fps:60};
function display(id=101,{width,height,fps}=hd,scaleFactor=1,displayFrequency=Math.max(60,fps)) {
  return {id,scaleFactor,bounds:{width:width/scaleFactor,height:height/scaleFactor},displayFrequency};
}
function fixture({primary=display(),timeoutMs=500,wait,screen,api,restoreTimeoutMs,onRestoreError}={}) {
  const ctx={time:0,opens:[],closed:[],primary,reads:0};
  ctx.api={
    open(...args){ctx.opens.push(args);return {id:100+ctx.opens.length};},
    id:p=>p.id,
    promote:()=>1,
    valid:p=>!ctx.closed.includes(p.id),
    close:p=>ctx.closed.push(p.id),
    ...api
  };
  ctx.vd=createVirtualDisplay({
    api:ctx.api,now:()=>ctx.time,wait:wait??(async ms=>{ctx.time+=ms;}),timeoutMs,restoreTimeoutMs,onRestoreError,
    screen:screen??{getPrimaryDisplay(){ctx.reads++;return ctx.primary;}}
  });
  return ctx;
}

test('supports each physical mode and promotes a 30 fps request at 60 Hz',async()=>{
  for (const [width,height,fps,scale,hz] of [
    [1512,948,60,1,60],[3024,1898,120,2,120],[3520,1978,120,2,120],
    [1920,1080,30,1,60],[2560,1600,60,2,59.5],[3024,1964,120,2,120.8],[3840,2160,30,2,0],
    [3520,1980,60,2,59.94],[3520,1980,120,2,119.88]
  ]) {
    const settings={width,height,fps};
    const f=fixture({primary:display(101,settings,scale,hz)});
    assert.equal(f.vd.active,false);
    assert.equal(f.vd.valid(),false);
    assert.equal(await f.vd.acquire(settings),f.primary);
    assert.deepEqual(f.opens,[[width,height,Math.max(60,fps)]]);
    assert.equal(f.vd.active,true);
    assert.equal(f.vd.valid(),true);
    f.vd.release();
    f.vd.release();
    assert.equal(f.vd.valid(),false);
    assert.equal(f.vd.active,false);
    assert.deepEqual(f.closed,[101]);
  }
});

function leaseFixture(extra={}) {
  const handle={private:'NEVER-SERIALIZE'},events=[];
  const f=fixture({api:{
    sleepingPrimary:()=>true,
    sleepSnapshot(id){events.push(['snapshot',id]);return handle;},
    openChecked(h,...args){assert.equal(h,handle);events.push(['open',...args]);return {id:101};},
    closeSleepSnapshot(h){assert.equal(h,handle);events.push(['release']);},
    ...extra
  }});
  return Object.assign(f,{handle,events});
}
test('a sleep snapshot is single-use, remains private and outlives a power-only transition',async()=>{
  const f=leaseFixture();
  const lease=f.vd.sleepLease(-2147483647);
  assert.deepEqual(JSON.parse(JSON.stringify(lease)),{id:-2147483647});
  assert.equal(f.vd.ownsSleepLease(lease,0x80000001),true);
  assert.equal(f.vd.ownsSleepLease({...lease},lease.id),false);
  assert.equal(f.vd.sleepLease(lease.id),null);
  assert.equal(f.vd.sleepingPrimary(lease.id),false);
  await assert.rejects(f.vd.acquire(hd),/取消/);
  f.api.sleepingPrimary=()=>false;
  assert.equal(await lease.acquire(hd,()=>true),f.primary);
  await assert.rejects(lease.acquire(hd,()=>true),/取消/);
  lease.release();lease.release();
  assert.deepEqual(f.events,[['snapshot',0x80000001],['open',1920,1080,60],['release']]);
  assert.deepEqual(f.opens,[]);
  assert(f.vd.valid());
  await f.vd.release();
  assert.deepEqual(f.closed,[101]);
});

test('sleep reservations reject missing bindings, unsupported modes, expiration and cross-session reuse',async()=>{
  for (const key of ['sleepSnapshot','openChecked','closeSleepSnapshot']) {
    const f=leaseFixture({[key]:undefined});
    assert(!f.vd.supportsSleepLease);
    assert.equal(f.vd.sleepLease(13),null);
    assert.deepEqual(f.events,[]);
  }
  for (const v of [null,0,undefined,'13',-1,0x100000000])
    assert.equal(leaseFixture().vd.sleepLease(v),null);
  assert.equal(leaseFixture({sleepingPrimary:()=>false}).vd.sleepLease(13),null);
  assert.equal(leaseFixture({sleepSnapshot:()=>null}).vd.sleepLease(13),null);
  for (const mode of ['expired','invalid','closed','cancelled','failed']) {
    const f=leaseFixture();
    const first=f.vd.sleepLease(13);
    if (mode==='expired') f.time=500;
    if (mode==='closed') first.release();
    if (mode==='failed') f.api.openChecked=()=>null;
    await assert.rejects(first.acquire(mode==='invalid'?{...hd,fps:10}:hd,()=>mode!=='cancelled'));
    await f.vd.release();
    const next=f.vd.sleepLease(13);
    first.release();
    assert(!f.vd.ownsSleepLease(first,13));
    assert(f.vd.ownsSleepLease(next,13));
    await assert.rejects(first.acquire(hd,()=>true));
    next.release();
    assert.deepEqual(f.events,[['snapshot',13],['release'],['snapshot',13],['release']]);
    assert.deepEqual(f.opens,[]);
  }
});

test('native snapshot and checked open unwind once under synchronous cancellation',async()=>{
  for (const step of ['snapshot','open','release']) {
    const events=[];
    const f=leaseFixture({
      sleepSnapshot(){events.push('snapshot');if(step==='snapshot') f.vd.release();return {id:13};},
      openChecked(){events.push('open');f.vd.release();events.push('returned');return {id:101};},
      closeSleepSnapshot(){events.push('release');if(step==='release') f.vd.release();}
    });
    const lease=f.vd.sleepLease(13);
    if (step==='snapshot') assert.equal(lease,null);
    else if (step==='open') await assert.rejects(lease.acquire(hd,()=>true),/取消/);
    else lease.release();
    await f.vd.release();
    assert.deepEqual(events,step==='open'?['snapshot','open','returned','release']:['snapshot','release']);
    assert.deepEqual(f.closed,step==='open'?[101]:[]);
    assert.deepEqual(f.opens,[]);
  }
});

test('releasing a checked lease while independent verification is pending retires that display',async()=>{
  const pending=Promise.withResolvers(),entered=Promise.withResolvers();
  const f=leaseFixture({verify:()=>{entered.resolve();return pending.promise;}});
  const lease=f.vd.sleepLease(13);
  const cancelled=assert.rejects(lease.acquire(hd,()=>true),/取消/);
  await entered.promise;
  lease.release();
  await cancelled;
  pending.resolve(true);
  assert.deepEqual(f.closed,[101]);
  assert(!f.vd.valid());
  assert.deepEqual(f.events,[['snapshot',13],['open',1920,1080,60],['release']]);
});

test('sleeping login opens only the checked ID and uses normal verification and restoration',async()=>{
  const probes=[],attempts=[],verified=[],restored=[];
  const f=fixture({api:{
    sleepingPrimary(id){probes.push(id);return true;},
    openSleeping(...args){attempts.push(args);return {id:101};},
    verify(id,d,q,hz){verified.push([id,d,q,hz]);return true;},
    close(p){f.closed.push(p.id);return 23;},
    restored(token){restored.push(token);return 1;}
  }});
  const expected=-2147483647,asUnsigned=0x80000001;
  assert.equal(f.vd.sleepingPrimary(expected),true);
  assert.equal(await f.vd.acquireSleeping(expected,hd,()=>true),f.primary);
  assert.deepEqual(probes,[asUnsigned,asUnsigned]);
  assert.deepEqual(attempts,[[asUnsigned,1920,1080,60]]);
  assert.equal(f.reads,3);
  assert.deepEqual(verified,[[101,f.primary,hd,60]]);
  await assert.rejects(f.vd.acquireSleeping(expected,hd,()=>true),/已改变/);
  assert.equal(f.vd.valid(),true);
  assert.deepEqual(f.closed,[]);
  const pending=f.vd.release();
  assert.equal(f.vd.sleepingPrimary(expected),false);
  assert.equal(await pending,true);
  assert.deepEqual(f.closed,[101]);
  assert.deepEqual(restored,[23]);
  assert.deepEqual(f.opens,[]);
});

test('sleeping login rejects missing, stale, invalid, or cancelled routes without ordinary open',async()=>{
  for (const overrides of [
    {sleepingPrimary:undefined},{sleepingPrimary:()=>false},{sleepingPrimary:()=>1},
    {openSleeping:undefined},{openSleeping:()=>null},{openSleeping:()=>{throw Error('private');}}
  ]) {
    const f=fixture({api:{sleepingPrimary:()=>true,openSleeping:()=>({id:101}),...overrides}});
    await assert.rejects(f.vd.acquireSleeping(13,hd,()=>true),e=>!e.message.includes('private'));
    assert.deepEqual(f.opens,[]);
    assert.deepEqual(f.closed,[]);
  }
  let sleeping=true;
  const f=fixture({api:{sleepingPrimary:()=>sleeping,openSleeping:()=>({id:101})}});
  for (const id of [null,undefined,0,-1,'13',0x100000000]) {
    await assert.rejects(f.vd.acquireSleeping(id,hd,()=>true));
  }
  await assert.rejects(f.vd.acquireSleeping(13,hd,()=>false),/取消/);
  assert.equal(f.vd.sleepingPrimary(13),true);
  sleeping=false;
  await assert.rejects(f.vd.acquireSleeping(13,hd,()=>true),/已改变/);
  assert.deepEqual(f.opens,[]);
  assert.deepEqual(f.closed,[]);
});

test('a late sleeping-login native return cannot retain an abandoned display',async()=>{
  const f=fixture({api:{sleepingPrimary:()=>true,openSleeping(){f.vd.release();return {id:101};}}});
  await assert.rejects(f.vd.acquireSleeping(13,hd,()=>true),/取消/);
  assert.deepEqual(f.closed,[101]);
  assert.deepEqual(f.opens,[]);
  assert.equal(f.vd.active,false);
});

test('converts signed native and Chromium IDs to the same unsigned ID',async()=>{
  for (const [native,electron] of [[0x80000001,-2147483647],[-2147483647,0x80000001],[0x80000001n,-2147483647]]) {
    const f=fixture({primary:display(electron),api:{id:()=>native,verify:async(id,d,settings)=>{
      assert.equal(id,0x80000001);
      assert.equal(d,f.primary);
      assert.deepEqual(settings,hd);
      return true;
    }}});
    assert.equal(await f.vd.acquire(hd),f.primary);
    assert.ok(f.vd.valid());
    f.vd.release();
  }
});

test('needs two consecutive matching polls, including stable point scaling and refresh',async()=>{
  const target=display(101,hd,1,61);
  const sequence=[null,display(1),display(101,{...hd,width:1919}),display(101,hd,1,30),
    display(101,hd,1,61.1),display(),null,display(101,hd,2,59),display(),target];
  let i=0;
  const f=fixture({screen:{getPrimaryDisplay:()=>sequence[i++]}});
  assert.equal(await f.vd.acquire(hd),target);
  assert.equal(i,sequence.length);
});

test('retries promotion without requiring a primary before it is promoted',async()=>{
  let attempts=0;
  const f=fixture({api:{promote:()=>++attempts<3?0:1,valid:()=>attempts>=3}});
  await f.vd.acquire(hd);
  assert.equal(attempts,3);
  assert.equal(f.reads,2);
});

test('alive check cancels before open or on a later poll',async()=>{
  const f=fixture();
  await assert.rejects(f.vd.acquire(hd,()=>false),/取消/);
  assert.deepEqual(f.opens,[]);
  const pending=f.vd.acquire(hd,()=>f.time===0);
  await assert.rejects(pending,/取消/);
  assert.deepEqual(f.closed,[101]);
  assert.equal(f.vd.active,false);
});

test('a single deadline covers promotion, primary lag and failed independent verification',async()=>{
  for (const config of [{api:{promote:()=>0}},{primary:null},{api:{verify:async()=>false}},
    {api:{verify:async()=>1}}]) {
    const f=fixture({...config,timeoutMs:125});
    await assert.rejects(f.vd.acquire(hd),/超时/);
    assert.equal(f.time,125);
    assert.deepEqual(f.closed,[101]);
    assert.equal(f.vd.active,false);
  }
});

test('reports the last unconfirmed display step and retires each failed lease exactly once',async()=>{
  for(const [config,pattern] of [
    [{api:{promote:()=>0}},/macOS.*主屏超时/],
    [{api:{promote:()=>-2}},/已接受.*原布局没有变化/],
    [{primary:display(8)},/读取新主屏超时/],
    [{api:{verify:async()=>false}},/核对.*刷新率超时/],
    [{api:{verify:async()=>new Promise(()=>{})}},/核对.*刷新率超时/]
  ]) {
    const f=fixture({...config,timeoutMs:130});
    await assert.rejects(f.vd.acquire(hd),pattern);
    assert.deepEqual(f.closed,[101]);
    assert.equal(f.vd.active,false);
  }
});

test('reports local errors without leaking foreign error text or leaking a pointer',async()=>{
  const fail=()=>{throw Error('untrusted detail');};
  for (const [config,message,opened=true] of [
    [{api:{open:()=>null}},/无法创建/,false],
    [{api:{open:()=>0}},/无法创建/,false],
    [{api:{open:fail}},/无法创建/,false],
    [{api:{id:()=>0}},/标识/],
    [{api:{id:fail}},/标识/],
    [{api:{promote:fail}},/无法将虚拟显示器/],
    [{api:{promote:()=>-1}},/无法将虚拟显示器/],
    [{api:{valid:()=>false}},/已失效/],
    [{api:{valid:fail}},/已失效/],
    [{screen:{getPrimaryDisplay:fail}},/读取主显示器/],
    [{wait:async()=>fail()},/初始化失败/],
    [{api:{verify:async()=>fail()}},/初始化失败/],
  ]) {
    const f=fixture(config);
    await assert.rejects(f.vd.acquire(hd),err=>{
      assert.match(err.message,message);
      assert.doesNotMatch(err.message,/untrusted detail/);
      return true;
    });
    assert.deepEqual(f.closed,opened?[101]:[]);
    assert.equal(f.vd.active,false);
  }
});

test('pending poll cancellation and replacement cannot free another session',async()=>{
  for (const disconnect of [false,true]) {
    const gate=Promise.withResolvers();
    let first=true;
    const f=fixture({wait:()=>{if(first){first=false;return gate.promise;}return Promise.resolve();}});
    const rejected=assert.rejects(f.vd.acquire(hd),/取消/);
    if (disconnect) f.vd.release();
    f.primary=display(102);
    assert.equal(await f.vd.acquire(hd),f.primary);
    if (disconnect) gate.resolve();
    else gate.reject(Error('late failure'));
    await rejected;
    assert.equal(f.vd.valid(),true);
    assert.deepEqual(f.closed,[101]);
    f.vd.release();
    assert.deepEqual(f.closed,[101,102]);
  }
});

test('an open callback can release its own lease before returning a handle',async()=>{
  const f=fixture({api:{
    open(){f.vd.release();return {id:103};},
    close(p){f.closed.push(p.id);throw Error('close failed');}
  }});
  await assert.rejects(f.vd.acquire(hd),/取消/);
  f.vd.release();
  assert.deepEqual(f.closed,[103]);
});

test('active lease revalidates primary, geometry and native handle without closing it',async()=>{
  const screen={getPrimaryDisplay:()=>f.primary};
  const f=fixture({screen});
  await f.vd.acquire(hd);
  for (const d of [null,display(1),display(101,hd,2),display(101,hd,1,120),{...display(),scaleFactor:2}]) {
    f.primary=d;
    assert.equal(f.vd.valid(),false);
  }
  f.primary=display();
  const valid=f.api.valid;
  f.api.valid=()=>false;
  assert.equal(f.vd.valid(),false);
  f.api.valid=()=>{throw Error('invalid');};
  assert.equal(f.vd.valid(),false);
  f.api.valid=valid;
  assert.equal(f.vd.valid(),true);
  screen.getPrimaryDisplay=()=>{throw Error('screen not ready');};
  assert.equal(f.vd.valid(),false);
  assert.deepEqual(f.closed,[]);
});

test('a probe must pass and the primary must still match after it resolves',async()=>{
  let attempts=0;
  const f=fixture({wait:async ms=>{
    f.time+=ms;
    if (attempts===2) f.primary=display();
  },api:{async verify(id,primary){
    attempts++;
    if (attempts===1) return false;
    if (attempts===2) f.primary=display(101,hd,2);
    if (attempts===3) assert.equal(primary.scaleFactor,1);
    return true;
  }}});
  assert.equal(await f.vd.acquire(hd),f.primary);
  assert.equal(attempts,3);
  assert.equal(f.vd.valid(),true);
});

test('late success and late failure of a released probe cannot affect a successor',async()=>{
  for (const disconnect of [true,false]) {
    const started=Promise.withResolvers(),pending=Promise.withResolvers();
    const f=fixture({api:{verify(id){
      if (id===102) return true;
      started.resolve();
      return pending.promise;
    }}});
    const cancelled=assert.rejects(f.vd.acquire(hd),/取消/);
    await started.promise;
    assert.equal(f.vd.active,false);
    if (disconnect) f.vd.release();
    f.primary=display(102);
    await f.vd.acquire(hd);
    await cancelled;
    if (disconnect) pending.resolve(true);
    else pending.reject(Error('obsolete probe'));
    await Promise.resolve();
    assert.equal(f.vd.valid(),true);
    assert.deepEqual(f.closed,[101]);
    f.vd.release();
    assert.deepEqual(f.closed,[101,102]);
  }
});

test('a positive probe cannot authorize an invalid or cancelled session',async()=>{
  for (const [change,msg] of [
    [f=>{f.api.valid=()=>false;},/失效/],
    [f=>{f.time=600;},/超时/],
    [f=>{f.connected=false;},/取消/]
  ]) {
    const f=fixture({api:{async verify(){change(f);return true;}}});
    f.connected=true;
    await assert.rejects(f.vd.acquire(hd,()=>f.connected),msg);
    assert.deepEqual(f.closed,[101]);
  }
});

test('a hung native mode reader cannot hold a lease past the deadline',async()=>{
  const f=fixture({timeoutMs:65,api:{verify:()=>new Promise(()=>{})}});
  await assert.rejects(f.vd.acquire(hd),/超时/);
  assert.deepEqual(f.closed,[101]);
});

test('release drops the handle synchronously and polls only the returned token until restored',async()=>{
  const observed=[],states=[2,2,0,1],warnings=[];
  const f=fixture({onRestoreError:s=>warnings.push(s),api:{
    close(p){f.closed.push(p.id);return 0xffffffff;},
    restored(token){observed.push(token);return states.shift();}
  }});
  await f.vd.acquire(hd);
  assert.equal(f.vd.restoring,null);
  const end=f.vd.release();
  assert.equal(f.vd.restoring,end);
  assert.deepEqual(f.closed,[101]);
  assert.equal(f.vd.active,false);
  assert.equal(f.vd.release(),end);
  assert.equal(await end,true);
  assert.equal(f.vd.restoring,null);
  assert.deepEqual(observed,Array(4).fill(0xffffffff));
  assert.deepEqual(warnings,[]);
  assert.deepEqual(f.closed,[101]);
});

test('unconfirmed restoration reports one local message and never retries close',async()=>{
  for (const [state,match] of [[-2,/未能还原/],[-1,/保留当前设置/],[0,/未确认/],[2,/仍保留/],
    [true,/未确认/],[-3,/未确认/],[5,/未确认/],['3',/未确认/],['4',/未确认/],
    ['throw',/未确认/],['pointer',/未确认/],['close',/未确认/]]) {
    const warnings=[];
    const f=fixture({restoreTimeoutMs:105,onRestoreError:s=>{warnings.push(s);throw Error('closed UI');},api:{
      close(p){f.closed.push(p.id);if(state==='close')throw Error('private');return state==='pointer'?p:5;},
      restored(){if (state==='throw') throw Error('private');return state;}
    }});
    await f.vd.acquire(hd);
    assert.equal(await f.vd.release(),false);
    assert.equal(warnings.length,1);
    assert.match(warnings[0],match);
    assert.doesNotMatch(warnings[0],/private/);
    assert.equal(f.time,state===0 || state===2?155:50);
    await f.vd.release();
    assert.deepEqual(f.closed,[101]);
  }
});

test('a retained screen can still recover after an external change or a failed restoration',async()=>{
  for (const state of [3,4]) {
    const states=[state,state,1],warnings=[];
    const f=fixture({restoreTimeoutMs:105,onRestoreError:s=>warnings.push(s),api:{
      close(p){f.closed.push(p.id);return 6;},
      restored(token){assert.equal(token,6);return states.shift();}
    }});
    await f.vd.acquire(hd);
    const cleanup=f.vd.release();
    assert.equal(f.vd.restoring,cleanup);
    assert.equal(await cleanup,true);
    assert.equal(f.time,155);
    assert.deepEqual(states,[]);
    assert.deepEqual(warnings,[]);
    assert.deepEqual(f.closed,[101]);
    assert.equal(f.vd.restoring,null);
  }
});

test('combined restore warnings distinguish a retained screen from one already removed',async()=>{
  for (const [pending,terminal,why,other] of [[3,-1,/保留当前设置/,/未能还原/],[4,-2,/未能还原/,/保留当前设置/]]) {
    for (const retained of [true,false]) {
      const states=retained?[pending,pending,pending]:[pending,terminal];
      const warnings=[];
      const f=fixture({restoreTimeoutMs:105,onRestoreError:s=>warnings.push(s),api:{
        close(p){f.closed.push(p.id);return 7;},
        restored(token){assert.equal(token,7);return states.shift();}
      }});
      await f.vd.acquire(hd);
      assert.equal(await f.vd.release(),false);
      assert.equal(f.time,retained?155:130);
      assert.deepEqual(states,[]);
      assert.equal(warnings.length,1);
      assert.match(warnings[0],why);
      assert.doesNotMatch(warnings[0],other);
      assert.equal(warnings[0].includes('仍保留独立主屏'),retained);
      assert.deepEqual(f.closed,[101]);
    }
  }
});

test('reconnect waits for native teardown, survives cancellation, and can borrow a matching residual',async()=>{
  const blocked=Promise.withResolvers(),started=Promise.withResolvers(),warnings=[];
  const f=fixture({onRestoreError:s=>warnings.push(s),restoreTimeoutMs:80,api:{
    close(p){f.closed.push(p.id);return f.closed.length;},
    restored(token){return token===1?2:1;},
    open(...args){f.opens.push(args);return {id:101,lease:f.opens.length};},
    valid:p=>p.lease>f.closed.length,
  },async wait(ms){
    if (ms===80) {started.resolve();await blocked.promise;}
    f.time+=ms;
  }});
  await f.vd.acquire(hd);
  const cancelled=assert.rejects(f.vd.acquire(hd),/取消/);
  await started.promise;
  const reconnect=f.vd.acquire(hd);
  await cancelled;
  assert.equal(f.opens.length,1);
  blocked.resolve();
  assert.equal(await reconnect,f.primary);
  assert.equal(f.opens.length,2);
  assert.equal(warnings.length,1);
  assert.match(warnings[0],/保留独立主屏/);
  assert.equal(await f.vd.release(),true);
  assert.deepEqual(f.closed,[101,101]);
});

test('a pending restore cannot extend the next connection deadline',async()=>{
  const unblock=Promise.withResolvers();
  let active=true;
  const f=fixture({timeoutMs:65,api:{close:()=>1,restored:()=>active?2:1},
    wait:async ms=>{if(ms===80)await unblock.promise;f.time+=ms;}});
  await f.vd.acquire(hd);
  const cleanup=f.vd.release();
  await assert.rejects(f.vd.acquire(hd),/超时/);
  assert.equal(f.opens.length,1);
  active=false;unblock.resolve();
  assert.equal(await cleanup,true);
});

test('an incompatible residual is reported without requesting an additional screen',async()=>{
  const f=fixture({api:{open(...args){f.opens.push(args);return null;},waiting:()=>true}});
  await assert.rejects(f.vd.acquire(hd),/系统仍保留独立主屏/);
  assert.equal(f.opens.length,1);
  assert.deepEqual(f.closed,[]);
});

test('a matching borrowed 120 Hz source keeps the requested 30 or 60 FPS transport',async()=>{
  for (const fps of [30,60]) for (const electronHz of [0,119,120]) {
    const goal={width:2560,height:1600,fps};
    const f=fixture({primary:display(101,goal,2,electronHz),api:{
      hz(p){assert.equal(p.id,101);return 120;},
      async verify(id,d,settings,hz) {
        assert.equal(id,101);
        assert.equal(hz,120);
        assert.equal(d,f.primary);
        assert.deepEqual(settings,goal);
        return {hz:119.88};
      }
    }});
    const source=await f.vd.acquire({...goal,hz:30,sourceHz:30});
    assert.deepEqual(f.opens,[[2560,1600,60]]);
    assert.equal(source.displayFrequency,electronHz||119.88);
    assert.equal(f.vd.verifiedHz,119.88);
    assert.equal(f.primary.displayFrequency,electronHz);
    assert.equal(resolveFormat(goal,source).fps,fps);
    assert.equal(f.vd.valid(),true);
    f.primary=display(101,goal,2,60);
    assert.equal(f.vd.valid(),false);
    await f.vd.release();
    assert.equal(f.vd.verifiedHz,undefined);
  }
});

test('a source rate cannot be downgraded, invented, or overridden by the request',async()=>{
  for (const [fps,hz] of [[120,60],[60,90],[60,0],[60,NaN],[30,30],[60,'120']]) {
    const f=fixture({api:{hz:()=>hz,verify:()=>true}});
    await assert.rejects(f.vd.acquire({...hd,fps,hz:120,sourceHz:120}),/刷新率/);
    assert.deepEqual(f.closed,[101]);
  }
  const missing=fixture({api:{hz:()=>120}});
  await assert.rejects(missing.vd.acquire(hd),/刷新率/);
  for (const [native,check,frequency] of [[120,60,0],[60,120,0],[120,120,60],[120,NaN,120],[undefined,120,120]]) {
    const f=fixture({timeoutMs:160,primary:display(101,hd,1,frequency),api:{
      hz:native===undefined ? undefined : ()=>native,verify:()=>({hz:check})
    }});
    await assert.rejects(f.vd.acquire({...hd,hz:120,sourceHz:120}),/超时/);
    assert.deepEqual(f.closed,[101]);
  }
});

test('only recognized current virtual modes can be suggested after a blocked display request',async()=>{
  const {decodeReusableModes}=require('../src/main/mac-console.cjs');
  assert.deepEqual(decodeReusableModes('0\n'),[]);
  const modes=decodeReusableModes('72\n');
  assert.deepEqual(modes,[{width:2560,height:1600,hz:120},{width:3840,height:2160,hz:60}]);
  assert.deepEqual(decodeReusableModes('12\n'),[modes[0]]);
  for (const bad of [null,72,'00\n','72','72\r\n','1024\n','9999\n','0100\n',' A\n','-1\n','1\n2\n'])
    assert.equal(decodeReusableModes(bad),null);
  for (const error of [null,Error('private')]) {
    const f=fixture({api:{open(){return null;},waiting:()=>true,async reusable(){
      if(error) throw error;
      return [...modes,{width:3024,height:1964,hz:1000},null];
    }}});
    await assert.rejects(f.vd.acquire(hd),e=>{
      assert.match(e.message,/系统仍保留独立主屏/);
      assert.doesNotMatch(e.message,/private|3024|1000/);
      if (!error) assert.match(e.message,/2560 × 1600.*120 FPS.*3840 × 2160.*60 FPS/);
      return true;
    });
    assert(!f.vd.active);
    assert.deepEqual(f.closed,[]);
  }
});

test('the fifth probe bit pair preserves every old mask and rejects malformed records',()=>{
  const {decodeReusableModes}=require('../src/main/mac-console.cjs');
  const sizes=[[1920,1080],[2560,1600],[3024,1964],[3840,2160],[3520,1980]];
  for (let mask=0;mask<=1023;mask++) {
    const expected=[];
    for (const [i,[width,height]] of sizes.entries()) {
      if ((mask & (2<<(i*2)))!==0) expected.push({width,height,hz:120});
      else if ((mask & (1<<(i*2)))!==0) expected.push({width,height,hz:60});
    }
    assert.deepEqual(decodeReusableModes(mask+'\n'),expected);
  }
  for (const bad of ['1024\n','1023\n\n','1e3\n','0001\n','256','256\r\n',' 512\n','1023.0\n'])
    assert.equal(decodeReusableModes(bad),null);
});

test('near-4K reader requires matching HiDPI geometry, supported rates and the selected source',async()=>{
  const {modeMatches}=require('../src/main/mac-console.cjs');
  const goal={width:3520,height:1980,fps:120};
  const d=display(101,goal,2,119.88);
  const data={id:101,width:3520,height:1980,pointWidth:1760,pointHeight:990,hz:119.88};
  assert(modeMatches(data,101,d,goal,120));
  for (const wrong of [{width:3840},{height:1964},{pointWidth:1761},{pointHeight:989},{hz:60},{hz:121}])
    assert(!modeMatches({...data,...wrong},101,d,goal,120));
  assert(!modeMatches({...data,pointWidth:3520,pointHeight:1980},101,display(101,goal),goal,120));
  assert(!modeMatches(data,101,d,goal,60));
  for (const fps of [30,60,120]) {
    const target={...goal,fps};
    const f=fixture({primary:d,api:{hz:()=>120,verify:(id,primary,settings,hz)=>
      modeMatches(data,id,primary,settings,hz)?{hz:data.hz}:false}});
    const primary=await f.vd.acquire(target);
    assert.deepEqual(f.opens,[[3520,1980,Math.max(60,fps)]]);
    assert.deepEqual(primary.bounds,{width:1760,height:990});
    const format=resolveFormat(target,primary);
    assert.deepEqual([format.width,format.height,format.fps],[3520,1980,fps]);
    assert(f.vd.valid());
    f.primary=display(101,goal);
    assert(!f.vd.valid());
    await f.vd.release();
    assert.deepEqual(f.closed,[101]);
  }
  const wrongRate=fixture({primary:d,api:{hz:()=>60,verify:()=>true}});
  await assert.rejects(wrongRate.vd.acquire(goal),/刷新率/);
  assert.deepEqual(wrongRate.closed,[101]);
  const wrongScale=fixture({primary:display(101,goal),timeoutMs:120});
  await assert.rejects(wrongScale.vd.acquire(goal),/超时/);
  assert.deepEqual(wrongScale.closed,[101]);
});

test('blocked screen suggestions reflect the measured near-4K mode and preserve the old layout',async()=>{
  const {decodeReusableModes}=require('../src/main/mac-console.cjs');
  for (const [mask,hz] of [[256,60],[512,120],[768,120]]) {
    const f=fixture({api:{open:()=>null,waiting:()=>true,reusable:async()=>decodeReusableModes(mask+'\n')}});
    await assert.rejects(f.vd.acquire(hd),e=>{
      assert.equal(e.message,'系统仍保留独立主屏，可尝试 3520 × 1980（最高 '+hz+' FPS）。');
      return true;
    });
    assert(!f.vd.active);
    assert.deepEqual(f.closed,[]);
  }
  const f=fixture();
  await f.vd.acquire(hd);
  for (const [width,height] of [[638,480],[3842,2160],[1512,949],[3023,1898]])
    await assert.rejects(f.vd.acquire({width,height,fps:120}),/参数无效/);
  assert(f.vd.valid());
  assert.deepEqual(f.closed,[]);
  await f.vd.release();
});

test('Windows dynamic display.id binding supports all 5 SIZES at integer and fractional DPI and locks slot.id after verify',async()=>{
  const {sameScreen}=require('../src/main/console-state.cjs');
  for (const [width,height,fps,scale,measuredHz] of [
    [1920,1080,30,1,60],
    [1920,1080,60,1,59.94],
    [1920,1080,120,1.25,119.88],
    [2560,1600,60,2,60],
    [2560,1600,120,2,120],
    [3024,1964,60,2,60],
    [3024,1964,120,2,119.88],
    [3840,2160,60,2,60],
    [3840,2160,120,1.5,120],
    [3840,2160,120,1.75,119.88],
    [3520,1980,60,1,60],
    [3520,1980,60,1.25,59.94],
    [3520,1980,120,2,119.88],
  ]) {
    const goal={width,height,fps};
    const vddDisplay={
      id:2779098405,
      scaleFactor:scale,
      bounds:{x:0,y:0,width:Math.round(width/scale),height:Math.round(height/scale)},
      displayFrequency:Math.round(measuredHz),
    };
    const verifyCalls=[];
    const f=fixture({
      primary:vddDisplay,
      api:{
        platform:'win32',
        open(...args){f.opens.push(args);return 1n;},
        id:()=>0,
        hz:()=>Math.max(60,fps),
        promote:()=>1,
        valid:p=>p===1n && !f.closed.includes(p),
        verify(id,primary,settings,hz,handle){
          verifyCalls.push({id,primary,settings,hz,handle});
          return {hz:measuredHz};
        },
        close(p){f.closed.push(p);return 10n;},
        restored:()=>1,
      },
    });
    const acquired=await f.vd.acquire(goal);
    assert.deepEqual(f.opens,[[width,height,Math.max(60,fps)]]);
    assert.equal(verifyCalls.length,1);
    assert.equal(verifyCalls[0].id,2779098405);
    assert.equal(verifyCalls[0].handle,1n);
    assert.equal(f.vd.verifiedHz,measuredHz);
    assert.equal(f.vd.active,true);
    assert.equal(f.vd.valid(),true);
    assert.equal(sameScreen(acquired,vddDisplay),true);
    const fmt=resolveFormat(goal,acquired);
    assert.deepEqual([fmt.width,fmt.height,fmt.fps],[width,height,fps]);

    // Switching primary to a different monitor with identical dimensions must invalidate the locked slot.id.
    f.primary={...vddDisplay,id:2528732444};
    assert.equal(f.vd.valid(),false);
    f.primary=vddDisplay;
    assert.equal(f.vd.valid(),true);
    assert.equal(await f.vd.release(),true);
    assert.equal(f.vd.active,false);
    assert.deepEqual(f.closed,[1n]);
  }

  // Fractional rounding mismatch (3520x1980 @ 150% DPI -> 2347*1.5 = 3520.5 -> 3521) is rejected cleanly.
  const badFrac=fixture({
    timeoutMs:150,
    primary:{id:2779098405,scaleFactor:1.5,bounds:{x:0,y:0,width:2347,height:1320},displayFrequency:60},
    api:{platform:'win32',id:()=>0,hz:()=>60,promote:()=>1,valid:()=>true,verify:()=>({hz:60})},
  });
  await assert.rejects(badFrac.vd.acquire({width:3520,height:1980,fps:60}),/读取新主屏超时/);
});

test('Windows dynamic binding waits for Electron WM_DISPLAYCHANGE instead of binding stale pre-promotion physical primary',async()=>{
  const lgTv={id:2528732444,scaleFactor:2,bounds:{x:0,y:0,width:1920,height:1080},displayFrequency:120};
  const vdd={id:2779098405,scaleFactor:2,bounds:{x:0,y:0,width:1920,height:1080},displayFrequency:120};
  let currentPrimary=lgTv;
  let allDisplays=[lgTv];
  let pollsAfterPromote=0;
  let promoted=false;
  const verifiedIds=[];
  const f=fixture({
    timeoutMs:2000,
    screen:{
      getPrimaryDisplay(){
        if (promoted && ++pollsAfterPromote===3) {
          currentPrimary=vdd;
          allDisplays=[vdd,{...lgTv,bounds:{x:1920,y:0,width:1920,height:1080}}];
        }
        return currentPrimary;
      },
      getAllDisplays:()=>allDisplays,
    },
    api:{
      platform:'win32',
      open(...args){f.opens.push(args);return 7n;},
      id:()=>0,
      hz:()=>120,
      promote(){promoted=true;return 1;},
      valid:()=>true,
      verify(id){verifiedIds.push(id);return {hz:119.88};},
      close(p){f.closed.push(p);return 1n;},
      restored:()=>1,
    },
  });
  const acquired=await f.vd.acquire({width:3840,height:2160,fps:120});
  assert.equal(acquired.id,2779098405);
  assert.deepEqual(verifiedIds,[2779098405]);
  assert.equal(f.vd.valid(),true);
  currentPrimary=lgTv;
  assert.equal(f.vd.valid(),false);
  assert.equal(await f.vd.release(),true);
});

test('Windows virtual display reports Windows-specific errors and polls uint64_t restore tokens',async()=>{
  for (const [promoteVal,pattern] of [
    [0,/Windows.*主屏超时/],
    [-2,/Windows.*原布局没有变化/],
  ]) {
    const f=fixture({
      timeoutMs:130,
      api:{platform:'win32',id:()=>0,promote:()=>promoteVal},
    });
    await assert.rejects(f.vd.acquire(hd),pattern);
    assert.deepEqual(f.closed,[101]);
  }

  // uint64_t BigInt restore token polls 0 -> 0 -> 1 cleanly.
  const states=[0,0,1];
  const seenTokens=[];
  const warnings=[];
  const bigToken=0x1_0000_0007n;
  const fOk=fixture({
    onRestoreError:msg=>warnings.push(msg),
    primary:{id:2779098405,scaleFactor:1,bounds:{x:0,y:0,width:1920,height:1080},displayFrequency:60},
    api:{
      platform:'win32',
      id:()=>0,
      hz:()=>60,
      promote:()=>1,
      valid:()=>true,
      verify:()=>({hz:60}),
      close(p){fOk.closed.push(p.id);return bigToken;},
      restored(tok){seenTokens.push(tok);return states.shift();},
    },
  });
  await fOk.vd.acquire(hd);
  assert.equal(await fOk.vd.release(),true);
  assert.deepEqual(seenTokens,[bigToken,bigToken,bigToken]);
  assert.deepEqual(warnings,[]);

  // Windows restore state -1 reports RESTORE_FAILED cleanly.
  const failWarnings=[];
  const fFail=fixture({
    onRestoreError:msg=>failWarnings.push(msg),
    primary:{id:2779098405,scaleFactor:1,bounds:{x:0,y:0,width:1920,height:1080},displayFrequency:60},
    api:{
      platform:'win32',
      id:()=>0,
      hz:()=>60,
      promote:()=>1,
      valid:()=>true,
      verify:()=>({hz:60}),
      close(p){fFail.closed.push(p.id);return 42n;},
      restored:()=>-1,
    },
  });
  await fFail.vd.acquire(hd);
  assert.equal(await fFail.vd.release(),false);
  assert.equal(failWarnings.length,1);
  assert.match(failWarnings[0],/未能还原/);
});

test('virtual-display and host-display forward exclusive:true on win32 and leave macOS api.open 3-arg untouched',async()=>{
  const {selectHostDisplay}=require('../src/main/host-display.cjs');
  const goal={width:2560,height:1600,fps:60};

  // 1. Windows host via selectHostDisplay forwards virtualExclusive:true -> api.open(w, h, hz, true).
  const winDisplay={id:2779098405,scaleFactor:2,bounds:{x:0,y:0,width:1280,height:800},displayFrequency:60};
  const winScreen={getPrimaryDisplay:()=>winDisplay,getAllDisplays:()=>[winDisplay]};
  const winEx=fixture({
    primary:winDisplay,
    screen:winScreen,
    api:{
      platform:'win32',
      open(...args){winEx.opens.push(args);return 1n;},
      id:()=>0,
      hz:()=>60,
      promote:()=>1,
      valid:()=>true,
      verify:()=>({hz:60}),
      close(p){winEx.closed.push(p);return 1n;},
      restored:()=>1,
    },
  });
  const acquiredWinEx=await selectHostDisplay({
    screen:winScreen,
    primary:winEx.vd,
    settings:{...goal,virtual:true,virtualExclusive:true},
    alive:()=>true,
  });
  assert.equal(acquiredWinEx.id,2779098405);
  assert.deepEqual(winEx.opens,[[2560,1600,60,true]]);
  await winEx.vd.release();

  // Direct acquire with explicit { exclusive: true } and { exclusive: false } override on win32.
  await winEx.vd.acquire(goal,()=>true,{exclusive:true});
  assert.deepEqual(winEx.opens.at(-1),[2560,1600,60,true]);
  await winEx.vd.release();

  await winEx.vd.acquire({...goal,virtualExclusive:true},()=>true,{exclusive:false});
  assert.deepEqual(winEx.opens.at(-1),[2560,1600,60]);
  await winEx.vd.release();

  // Windows host without virtualExclusive keeps default non-exclusive 3-arg open call.
  await selectHostDisplay({
    screen:winScreen,
    primary:winEx.vd,
    settings:{...goal,virtual:true},
    alive:()=>true,
  });
  assert.deepEqual(winEx.opens.at(-1),[2560,1600,60]);
  await winEx.vd.release();

  // 2. macOS host (both platform:'darwin' and omitted platform) ignores exclusive completely -> 3-arg api.open!
  for (const platform of ['darwin',undefined]) {
    const macDisplay=display(101,goal,2,60);
    const macScreen={getPrimaryDisplay:()=>macDisplay};
    const macF=fixture({
      primary:macDisplay,
      screen:macScreen,
      api:{
        ...(platform?{platform}:{}),
        open(...args){macF.opens.push(args);return {id:101};},
        valid:()=>true,
      },
    });
    const acquiredMac=await selectHostDisplay({
      screen:macScreen,
      primary:macF.vd,
      settings:{...goal,virtual:true,virtualExclusive:true},
      alive:()=>true,
    });
    assert.equal(acquiredMac,macDisplay);
    assert.deepEqual(macF.opens,[[2560,1600,60]]);
    await macF.vd.release();

    await macF.vd.acquire(goal,()=>true,{exclusive:true});
    assert.deepEqual(macF.opens,[[2560,1600,60],[2560,1600,60]]);
    await macF.vd.release();
  }
});
