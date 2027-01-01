'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {selectHostDisplay,settleHostDisplays,currentPrimary,DISPLAY_FAILURE}=require('../src/main/host-display.cjs');

const display={id:8,bounds:{width:1920,height:1080},scaleFactor:2};
test('display recovery waits for retirement and stable geometry, including late DPI notifications',async()=>{
  let retired=false,polls=0;
  const primary={restoring:Promise.resolve().then(()=>{retired=true;})};
  const screen={getPrimaryDisplay:()=>{
    assert.equal(retired,true);
    if (!polls) return null;
    return {...display,id:polls===1?4:9,scaleFactor:polls<4?1:2};
  }};
  await settleHostDisplays({screen,machine:{physicalState:()=>2},primary,alive:()=>polls<12,
    wait:async()=>{polls++;}});
  assert.equal(polls,6);
  const none={getPrimaryDisplay:()=>null,getAllDisplays:()=>[]};
  polls=0;
  await settleHostDisplays({screen:none,machine:{physicalState:()=>1},alive:()=>polls<5,wait:async()=>{polls++;}});
  assert.equal(polls,2,'a real headless configuration can settle');
  polls=0;
  await assert.rejects(settleHostDisplays({screen:none,machine:{physicalState:()=>2},alive:()=>polls<3,wait:async()=>{polls++;}}));
  assert.equal(polls,3,'cancellation interrupts an incomplete inventory');
});

function fixture() {
  const requests=[];
  let alive=true;
  const options={settings:{width:1920,height:1080,fps:30},
    authentication:true,mayCreateLoginDisplay:true,alive:()=>alive,
    screen:{getPrimaryDisplay:()=>null},
    primary:{headless:()=>true,acquire:async (q,check)=>{
      requests.push(q);
      assert.equal(check(),true);
      return display;
    }}};
  return {options,requests,stop:()=>{alive=false;}};
}
test('only exact allowlisted preparation failures cross the login boundary',async()=>{
  const f=fixture();
  for(const reason of Object.values(DISPLAY_FAILURE)) {
    f.options.primary.acquire=async()=>{throw Error(reason);};
    await assert.rejects(selectHostDisplay(f.options),e=>e.message===reason);
    f.options.primary.acquire=async()=>{throw Error(reason+' PRIVATE-DATA');};
    await assert.rejects(selectHostDisplay(f.options),e=>!e.message.includes('PRIVATE-DATA'));
  }
});

test('a wake during independent login requires a matching live reservation or fails closed',async()=>{
  const {createVirtualDisplay}=require('../src/main/virtual-display.cjs');
  let time=0,sleeping=true,original=display,opened=0,closed=0;
  const screen={getPrimaryDisplay:()=>original};
  const primary=createVirtualDisplay({screen,now:()=>time,wait:async ms=>{time+=ms;},api:{
    sleepingPrimary:id=>sleeping && id===8,sleepSnapshot:()=>({}),closeSleepSnapshot(){closed++;},
    openChecked(h,w,height,hz) {
      assert.deepEqual([w,height,hz],[3840,2160,60]);
      opened++;
      original={...display,id:10,displayFrequency:60};
      return {id:10};
    },
    open:()=>assert.fail('generic open'),openSleeping:()=>assert.fail('new sleeping open'),
    id:p=>p.id,promote:()=>1,valid:()=>true,verify:()=>true,close(){}
  }});
  const sleepLease=primary.sleepLease(8);
  sleeping=false;
  const options={...fixture().options,primary,screen,sleepLease,loginMode:{width:3840,height:2160,fps:60}};
  for (const changes of [
    {authentication:false},{mayCreateLoginDisplay:false},{mayCreateLoginDisplay:1},
    {sleepLease:{...sleepLease}},{sleepLease:{id:8,acquire:()=>assert.fail()}},
    {screen:{getPrimaryDisplay:()=>({...display,id:9})}},{screen:{getPrimaryDisplay:()=>null}},
    {primary:fixture().options.primary}
  ]) await assert.rejects(selectHostDisplay({...options,...changes}),/休眠主屏/);
  assert.equal(opened,0);
  assert.equal(await selectHostDisplay(options),original);
  assert.equal(opened,1);
  sleepLease.release();
  assert.equal(closed,1);
  await primary.release();
  original=display;
  await assert.rejects(selectHostDisplay(options),/休眠主屏/);
});

test('authentication leaves the existing display alone, including a virtual primary',async()=>{
  const f=fixture();
  f.options.screen.getPrimaryDisplay=()=>display;
  f.options.primary.headless=()=>{throw Error('not necessary');};
  assert.equal(await selectHostDisplay(f.options),display);
  assert.deepEqual(f.requests,[]);
});

test('an independent desktop after unlock checks the sleeping TV again after login display retirement',async()=>{
  const f=fixture(),calls=[];
  const settings={width:3840,height:2160,fps:120,virtual:true,cursorMode:'local'};
  const options={...f.options,settings,authentication:false,mayCreateLoginDisplay:false};
  const {primary,screen}=options;
  screen.getPrimaryDisplay=()=>assert.fail('retirement is pending');
  primary.restoring=Promise.resolve().then(()=>{
    primary.restoring=null;
    screen.getPrimaryDisplay=()=>({...display,id:37});
  });
  primary.sleepingPrimary=id=>id===37;
  primary.acquireSleeping=async(id,request,alive)=>{
    calls.push([id,request,alive()]);
    return display;
  };
  assert.equal(await selectHostDisplay(options),display);
  assert.deepEqual(calls,[[37,settings,true]]);
  primary.acquireSleeping=async()=>{throw Error('休眠主屏状态已改变');};
  await assert.rejects(selectHostDisplay(options),/已改变/);
  await assert.rejects(selectHostDisplay({...options,authentication:true}),/不能创建/);
  assert.deepEqual(f.requests,[]);
});

test('desktop cancellation during retirement or the sleeping check cannot open a display',async()=>{
  for (const duringProbe of [false,true]) {
    const f=fixture();
    f.options.screen.getPrimaryDisplay=()=>display;
    const {primary}=f.options;
    primary.restoring=Promise.resolve().then(()=>{
      primary.restoring=null;
      if (!duringProbe) f.stop();
    });
    primary.sleepingPrimary=()=>{assert(duringProbe);f.stop();return true;};
    primary.acquireSleeping=()=>assert.fail('request cancelled');
    await assert.rejects(selectHostDisplay({...f.options,authentication:false,
      settings:{width:2560,height:1600,fps:60,virtual:true}}),/结束/);
    assert.deepEqual(f.requests,[]);
  }
});

test('ordinary desktop, awake primary, older libraries and empty desktop keep existing selection',async()=>{
  const f=fixture();
  const {screen,primary}=f.options;
  const settings={width:2560,height:1600,fps:60,virtual:true};
  const options={...f.options,authentication:false,settings};
  primary.acquireSleeping=()=>assert.fail('unexpected sleeping acquisition');
  screen.getPrimaryDisplay=()=>display;
  primary.sleepingPrimary=()=>assert.fail('original desktop must not probe');
  assert.equal(await selectHostDisplay({...options,settings:{...settings,virtual:false}}),display);
  primary.sleepingPrimary=()=>false;
  assert.equal(await selectHostDisplay(options),display);
  delete primary.sleepingPrimary;
  assert.equal(await selectHostDisplay(options),display);
  screen.getPrimaryDisplay=()=>null;
  assert.equal(await selectHostDisplay(options),display);
  assert.deepEqual(f.requests,[settings,settings,settings]);
});

test('only explicit independent authentication can replace a confirmed sleeping primary',async()=>{
  const f=fixture(), requests=[];
  const asleep={...display,id:13};
  f.options.screen.getPrimaryDisplay=()=>asleep;
  f.options.primary.headless=()=>assert.fail('sleeping is not an empty topology');
  f.options.primary.sleepingPrimary=id=>id===13;
  f.options.primary.acquireSleeping=async(id,q,alive)=>{
    assert(alive());
    requests.push([id,q]);
    return display;
  };
  for (const flags of [
    {authentication:false},{authentication:1},{primary:{...f.options.primary,active:true}},
    {primary:{...f.options.primary,sleepingPrimary:()=>false}},
    {primary:{...f.options.primary,sleepingPrimary:()=>1}}
  ]) assert.equal(await selectHostDisplay({...f.options,...flags}),asleep);
  for (const optIn of [false,1,undefined])
    await assert.rejects(selectHostDisplay({...f.options,mayCreateLoginDisplay:optIn}),/休眠.*独立主屏/);
  assert.deepEqual(requests,[]);
  const loginMode={width:3840,height:2160,fps:60};
  assert.equal(await selectHostDisplay({...f.options,loginMode:{...loginMode,virtual:true}}),display);
  assert.deepEqual(requests,[[13,loginMode]]);
  assert.deepEqual(f.options.settings,{width:1920,height:1080,fps:30});
  await assert.rejects(selectHostDisplay({...f.options,loginMode:{...loginMode,fps:90}}),/无效/);
  delete f.options.primary.acquireSleeping;
  await assert.rejects(selectHostDisplay(f.options),/临时显示器/);
  assert.deepEqual(f.requests,[]);
});

test('a cancelled or stale sleeping-screen request never calls generic acquire',async()=>{
  const f=fixture();
  f.options.screen.getPrimaryDisplay=()=>display;
  f.options.primary.sleepingPrimary=()=>true;
  f.options.primary.acquireSleeping=async()=>{throw Error('private');};
  await assert.rejects(selectHostDisplay(f.options),e=>/临时显示器/.test(e.message)&&!e.message.includes('private'));
  for (const [cause,pattern] of [['等待虚拟显示器生效超时',/及时.*相同/],['无法将虚拟显示器设为主显示器',/切换临时主屏/],
    ['无法创建虚拟显示器',/复用.*分辨率/]]) {
    f.options.primary.acquireSleeping=async()=>{throw Error(cause);};
    await assert.rejects(selectHostDisplay(f.options),pattern);
  }
  f.options.primary.sleepingPrimary=()=>{f.stop();return true;};
  await assert.rejects(selectHostDisplay(f.options),/结束/);
  assert.deepEqual(f.requests,[]);
});
test('a trusted independent login on a confirmed empty topology defaults to 1080p unless a validated desktop mode was selected',async()=>{
  const f=fixture();
  f.options.settings={width:3840,height:2160,fps:120};
  assert.equal(await selectHostDisplay(f.options),display);
  assert.deepEqual(f.requests,[{width:1920,height:1080,fps:60}]);
  f.options.loginMode={width:3840,height:2160,fps:60};
  await selectHostDisplay(f.options);
  assert.deepEqual(f.requests.at(-1),f.options.loginMode);
  for (const mode of [{width:1,height:1,fps:120},{width:3840,height:2160,fps:240},null])
    await assert.rejects(selectHostDisplay({...f.options,loginMode:mode}),/无效/);
  for (const invalid of [undefined, {...display,id:-1},{...display,bounds:{}},{...display,scaleFactor:NaN}])
    assert.equal(currentPrimary({getPrimaryDisplay:()=>invalid}),null);
  assert.equal(currentPrimary({getPrimaryDisplay(){throw Error('offline');}}),null);
});
test('never create a login display from missing permission, a stale enumeration or invalid settings',async()=>{
  for (const flag of [false,undefined,1,'yes']) {
    const f=fixture();
    f.options.mayCreateLoginDisplay=flag;
    await assert.rejects(selectHostDisplay(f.options),/显示器/);
    assert.deepEqual(f.requests,[]);
  }
  for (const input of [{authentication:false},{settings:{virtual:true}},{primary:null},
      {primary:{headless:()=>false}}, {primary:{active:true,headless:()=>true}}]) {
    const f=fixture();
    await assert.rejects(selectHostDisplay({...f.options,...input}),/主屏|显示器/);
    assert.deepEqual(f.requests,[]);
  }
});
test('a restoration cannot create input for a cancelled login or overwrite a newer primary',async()=>{
  const f=fixture();
  f.options.primary.restoring=Promise.resolve().then(f.stop);
  await assert.rejects(selectHostDisplay(f.options),/结束/);
  assert.deepEqual(f.requests,[]);
  const next=fixture();
  next.options.primary.restoring=Promise.resolve().then(()=>{next.options.screen.getPrimaryDisplay=()=>display;});
  assert.equal(await selectHostDisplay(next.options),display);
  assert.deepEqual(next.requests,[]);
});

test('near-4K can support a headless login without increasing authentication video limits',async()=>{
  for (const fps of [60,120]) {
    const f=fixture();
    const loginMode={width:3520,height:1980,fps};
    const request={...f.options,loginMode};
    await selectHostDisplay(request);
    assert.deepEqual(f.requests,[loginMode]);
    assert.deepEqual(request.settings,{width:1920,height:1080,fps:30});
    await selectHostDisplay({...request,screen:{getPrimaryDisplay:()=>display}});
    await assert.rejects(selectHostDisplay({...request,mayCreateLoginDisplay:false}),/无可用|没有可用/);
    await assert.rejects(selectHostDisplay({...request,authentication:false}),/没有可用/);
    for (const wrong of [{height:1979},{width:3519},{fps:30},{fps:'120'}])
      await assert.rejects(selectHostDisplay({...request,loginMode:{...loginMode,...wrong}}),/无效/);
    assert.deepEqual(f.requests,[loginMode]);
  }
});

test('supported sizes include presets and even dimensions within the display limits',()=>{
  const {supportedSize,DISPLAY_SIZES,MIN_DISPLAY_WIDTH,MAX_DISPLAY_WIDTH,
    MIN_DISPLAY_HEIGHT,MAX_DISPLAY_HEIGHT}=require('../src/main/host-display.cjs');
  assert.deepEqual([MIN_DISPLAY_WIDTH,MAX_DISPLAY_WIDTH,MIN_DISPLAY_HEIGHT,MAX_DISPLAY_HEIGHT],[640,3840,480,2160]);
  for (const pair of DISPLAY_SIZES) assert(supportedSize(...pair));
  for (const pair of [[640,480],[1512,948],[3024,1898],[3520,1978],[1080,1920]])
    assert(supportedSize(...pair));
  for (const pair of [[638,480],[3842,2160],[640,478],[640,2162],[1512,949],[3023,1898],
      ['1512',948],[640,480.5],[NaN,1080],[1920,Infinity]])
    assert(!supportedSize(...pair));
});
