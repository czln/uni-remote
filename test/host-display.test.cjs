'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {selectHostDisplay,currentPrimary}=require('../src/main/host-display.cjs');

const display={id:8,bounds:{width:1920,height:1080},scaleFactor:2};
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
test('authentication leaves the existing display alone, including a virtual primary',async()=>{
  const f=fixture();
  f.options.screen.getPrimaryDisplay=()=>display;
  f.options.primary.headless=()=>{throw Error('not necessary');};
  assert.equal(await selectHostDisplay(f.options),display);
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
    for (const wrong of [{height:1978},{width:3518},{fps:30},{fps:'120'}])
      await assert.rejects(selectHostDisplay({...request,loginMode:{...loginMode,...wrong}}),/无效/);
    assert.deepEqual(f.requests,[loginMode]);
  }
});
