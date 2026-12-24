'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {controllerMenu,safeToSwitch}=require('../src/main/controller-menu.cjs');

const original='a'.repeat(64),alternate='b'.repeat(64);
const standard='/mock/default',source='/mock/selected-private';
const entry=()=>({dir:source,id:original});
const privateError=()=>Error('SENSITIVE '+source);
const fixed=error=>error instanceof Error && /[\u4e00-\u9fff]/.test(error.message) &&
  !/SENSITIVE|selected-private/.test(error.message);

// No local path is consulted. Delayed actions use explicit gates, so a test
// can change focus, registration or the selection while a sheet is open.
function fixture({custom=false,initial=null}={}) {
  const state={record:initial,valid:true,trusted:true,corrupt:false,focused:true,visible:true,local:true,
    destroyed:false,idle:true,viewerId:original,choice:{canceled:false,filePaths:[source]},response:1};
  const calls={selected:[],ordinary:[],checked:[],confirm:[],pick:[],written:[],warnings:[],
    relaunched:[],clear:0,ensure:0,quit:0};
  const win={isDestroyed:()=>state.destroyed,isFocused:()=>state.focused,isVisible:()=>state.visible};
  const dir=custom?source:standard;
  const options={dir,platform:'darwin',name:'模拟主控'};
  const store={
    present:()=>state.record!==null,
    guardSelection(){
      const at=state.record,corrupt=state.corrupt;
      return ()=>at!==null && at===state.record && corrupt===state.corrupt;
    },
    read(){
      if (state.corrupt) throw privateError();
      return state.record && {...state.record};
    },
    inspect(target){
      calls.selected.push(target);
      if (state.offline) throw privateError();
      return {dir:target,credentials:{key:'SENSITIVE'},saved:{owner:original},valid:()=>state.valid};
    },
    ensureDefault(){calls.ensure++;return false;},
    set(target,id){calls.written.push({dir:target,id});state.record={dir:target,id};},
    clear(){calls.clear++;state.record=null;return true;}
  };
  const app={
    relaunch(args){calls.relaunched.push(args);},
    quit(){calls.quit++;}
  };
  const dialog={
    async showOpenDialog(parent,opts){
      calls.pick.push({parent,opts});
      return state.choice;
    },
    async showMessageBox(parent,opts){
      calls.confirm.push({parent,opts});
      return {response:await state.response};
    }
  };
  async function create(data) {
    if (!Object.hasOwn(data,'viewerProfile')) {
      calls.ordinary.push(data);
      return {id:custom?original:alternate};
    }
    calls.checked.push(data);
    if (state.check) await state.check();
    return {id:state.viewerId,trusted:()=>state.trusted?[{id:alternate}]:[]};
  }
  const menu=controllerMenu({app,win,dialog,dir,defaultDir:standard,options,
    local:()=>state.local,idle:()=>state.idle,store,create});
  function item() {
    const menuItem=menu.menu(custom?original:alternate,message=>calls.warnings.push(message));
    assert.equal(menuItem.label,'连接');
    return menuItem.submenu[0];
  }
  return {menu,item,click:()=>item().click(),state,calls,win,app,store,dialog};
}

function unchanged(f) {
  assert.deepEqual(f.calls.written,[]);
  assert.equal(f.calls.clear,0);
  assert.equal(f.calls.quit,0);
  assert.deepEqual(f.calls.relaunched,[]);
  assert.equal(f.menu.busy,false);
}
function reopened(f) {
  assert.deepEqual(f.calls.relaunched,[{args:[]}]);
  assert.equal(f.calls.quit,1);
  assert.deepEqual(f.calls.warnings,[]);
}
function safePrompts(f) {
  for (const {parent,opts} of [...f.calls.pick,...f.calls.confirm]) {
    assert.equal(parent,f.win);
    assert.doesNotMatch(JSON.stringify(opts),/SENSITIVE|selected-private/);
  }
  for (const {opts} of f.calls.confirm) {
    assert.equal(opts.cancelId,0);
    assert.equal(opts.defaultId,0);
    assert.equal(opts.buttons[0],'取消');
  }
}

test('current profile is used normally until the owner confirms a future viewer-only launch',async()=>{
  const f=fixture({custom:true});
  const started=await f.menu.start();
  assert.equal(started.pairing.id,original);
  assert.equal(started.valid,undefined);
  assert.match(f.item().label,/当前主控资料/);
  const gate=Promise.withResolvers();
  f.state.response=gate.promise;
  const changing=f.click();
  assert.equal(f.menu.busy,true);
  await f.click();
  assert.equal(f.calls.pick.length,0);
  assert.equal(f.calls.confirm.length,1);
  assert.equal(f.calls.selected.length,0);
  assert.equal(f.calls.ensure,0);
  gate.resolve(1);
  await changing;
  await f.click(); // A delayed click after commit cannot schedule a second relaunch.
  assert.deepEqual(f.calls.selected,[source]);
  assert.equal(f.calls.checked.length,1);
  assert.equal(f.calls.ensure,1);
  assert.deepEqual(f.calls.written,[entry()]);
  safePrompts(f);
  reopened(f);
});

test('standard profile asks for a single directory and consent before reading an existing pairing',async()=>{
  const f=fixture();
  await f.menu.start();
  assert.match(f.item().label,/选择已有主控资料/);
  assert.equal(f.calls.ordinary.length,1);
  assert.deepEqual(f.calls.selected,[]);
  const gate=Promise.withResolvers();
  f.state.choice=gate.promise;
  const changing=f.click();
  await f.click();
  assert.equal(f.calls.pick.length,1);
  assert.equal(f.calls.confirm.length,0);
  assert.deepEqual(f.calls.selected,[]);
  const properties=f.calls.pick[0].opts.properties;
  assert(properties.includes('openDirectory') && properties.includes('dontAddToRecent'));
  assert(properties.includes('noResolveAliases') && !properties.includes('multiSelections'));
  gate.resolve({canceled:false,filePaths:[source]});
  await changing;
  assert.equal(f.calls.confirm.length,1);
  assert.equal(f.calls.checked.length,1);
  assert.deepEqual(f.calls.selected,[source]);
  assert.deepEqual(f.calls.written,[entry()]);
  safePrompts(f);
  reopened(f);
});

test('cold viewer start uses only the selected pairing and restore clears only the locator',async()=>{
  const f=fixture({initial:entry()});
  const selected=await f.menu.start();
  assert.equal(selected.pairing.id,original);
  assert(selected.valid());
  assert.deepEqual(f.calls.ordinary,[]);
  assert.deepEqual(f.calls.selected,[source]);
  assert.equal(f.calls.checked[0].dir,standard);
  assert.equal(f.calls.checked[0].viewerProfile.credentials.key,'SENSITIVE');
  assert.equal(f.calls.confirm.length,0);
  assert.match(f.item().label,/返回默认资料/);
  f.state.response=0;
  await f.click();
  unchanged(f);
  assert(selected.valid());
  f.state.response=1;
  await f.click();
  assert.equal(f.state.record,null);
  assert.equal(f.calls.clear,1);
  assert.deepEqual(f.calls.written,[]);
  assert.deepEqual(f.calls.selected,[source]);
  assert(!selected.valid());
  safePrompts(f);
  reopened(f);
});

test('canceled or malformed directory replies never authorize an identity read',async()=>{
  for (const choice of [{canceled:true,filePaths:[source]},{canceled:false,filePaths:[]},
    {canceled:false,filePaths:[source,standard]}]) {
    const f=fixture();
    await f.menu.start();
    f.state.choice=choice;
    await f.click();
    unchanged(f);
    assert.equal(f.calls.confirm.length,0);
    assert.equal(f.calls.selected.length,0);
  }
  for (const response of [0,-1,undefined,'1',true]) {
    const f=fixture({custom:true});
    await f.menu.start();
    f.state.response=response;
    await f.click();
    unchanged(f);
    assert.equal(f.calls.selected.length,0);
    assert.equal(f.calls.ensure,0);
  }
});

test('locked, inactive, destroyed and busy windows cannot initiate or approve changes',async()=>{
  for (const change of [{local:false},{focused:false},{visible:false},{destroyed:true},{idle:false}]) {
    for (const pending of [false,true]) {
      const f=fixture({custom:true});
      await f.menu.start();
      const gate=Promise.withResolvers();
      f.state.response=gate.promise;
      if (!pending) Object.assign(f.state,change);
      const action=f.click();
      assert.equal(f.calls.confirm.length,Number(pending));
      if (pending) Object.assign(f.state,change);
      gate.resolve(1);
      await action;
      unchanged(f);
      assert.deepEqual(f.calls.selected,[]);
    }
  }
});

test('directory picker loses authority on blur and if another instance selects a profile',async()=>{
  for (const change of [{focused:false},{local:false},{record:entry()}]) {
    const f=fixture();
    await f.menu.start();
    const gate=Promise.withResolvers();
    f.state.choice=gate.promise;
    const action=f.click();
    Object.assign(f.state,change);
    gate.resolve({canceled:false,filePaths:[source]});
    await action;
    unchanged(f);
    assert.equal(f.calls.confirm.length,0);
    assert.deepEqual(f.calls.selected,[]);
  }
});

test('identity verification cannot outlive a grant or switch the currently running identity',async()=>{
  for (const change of [{viewerId:alternate},{valid:false},{local:false},{idle:false},{record:entry()}]) {
    const f=fixture({custom:true});
    await f.menu.start();
    f.state.check=async()=>{Object.assign(f.state,change);};
    await f.click();
    assert.equal(f.calls.checked.length,1);
    assert.equal(f.calls.ensure,0);
    unchanged(f);
  }
});

test('selected profiles permanently lose authority after a change, revocation or unreadable locator',async()=>{
  for (const change of [{valid:false},{record:entry()},{record:null},{record:{...entry(),id:alternate}},
    {record:{...entry(),dir:'/mock/new'}},{corrupt:true}]) {
    const f=fixture({initial:entry()});
    const selected=await f.menu.start();
    assert(selected.valid());
    const before={...f.state};
    Object.assign(f.state,change);
    assert(!selected.valid());
    assert(!f.calls.checked[0].viewerProfile.valid());
    Object.assign(f.state,before);
    assert(!f.calls.checked[0].viewerProfile.valid());
    assert(!selected.valid());
    assert.deepEqual(f.calls.ordinary,[]);
    unchanged(f);
  }
});

test('stale restore confirmation cannot clear the selection made by another instance',async()=>{
  const f=fixture({initial:entry()});
  await f.menu.start();
  const gate=Promise.withResolvers();
  f.state.response=gate.promise;
  const action=f.click();
  f.state.record={...entry(),id:alternate};
  gate.resolve(1);
  await action;
  assert.equal(f.state.record.id,alternate);
  unchanged(f);
});

test('broken, stale or mismatched startup never silently switches to a different identity',async()=>{
  for (const change of [{corrupt:true},{offline:true},{viewerId:alternate},{valid:false},{idle:false}]) {
    const f=fixture({initial:entry()});
    Object.assign(f.state,change,{response:0});
    assert.equal(await f.menu.start(),null);
    assert.deepEqual(f.calls.ordinary,[]);
    unchanged(f);
    safePrompts(f);
  }
  const locked=fixture({initial:entry()});
  Object.assign(locked.state,{local:false,offline:true});
  assert.equal(await locked.menu.start(),null);
  assert.equal(locked.calls.confirm.length,0);
  assert.deepEqual(locked.calls.ordinary,[]);
  unchanged(locked);
});

test('explicit startup recovery removes a damaged selection, preserving unrelated data',async()=>{
  const f=fixture({initial:entry()});
  f.state.corrupt=true;
  const started=await f.menu.start();
  assert.equal(started.pairing.id,alternate);
  assert.equal(started.valid,undefined);
  assert.equal(f.calls.clear,1);
  assert.equal(f.calls.ordinary.length,1);
  assert.equal(f.calls.checked.length,0);
  assert.equal(f.calls.selected.length,0);
  assert.equal(f.calls.written.length,0);
  safePrompts(f);
});

test('failures from file access, identity validation or relaunch cannot disclose underlying details',async()=>{
  for (const stage of ['inspect','check','set','relaunch','confirm']) {
    const f=fixture({custom:true});
    await f.menu.start();
    const fail=()=>{throw privateError();};
    if (stage==='confirm') f.dialog.showMessageBox=async()=>fail();
    else if (stage==='check') f.state.check=fail;
    else if (stage==='relaunch') f.app.relaunch=fail;
    else f.store[stage]=fail;
    await f.click();
    assert.equal(f.calls.warnings.length,1);
    assert(fixed(Error(f.calls.warnings[0])));
    assert.equal(f.calls.quit,0);
    assert.equal(f.menu.busy,false);
    safePrompts(f);
  }
});

test('registration must be inactive and both kinds of saved incoming consent must be off',t=>{
  const folder=fs.mkdtempSync(path.join(__dirname,'.menu-pref-'));
  t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));
  const file=path.join(folder,'sharing.json');
  let setting;
  const app={getLoginItemSettings(opts) {
    assert.deepEqual(opts,{type:'mainAppService'});
    return setting;
  }};
  for (const status of ['not-registered','not-found']) {
    setting={status,openAtLogin:false};
    assert(safeToSwitch(app,folder));
    for (const raw of ['{"enabled":true}','{"enabled":true,"firstLogin":true}','{"enabled":false}']) {
      fs.writeFileSync(file,raw,{mode:0o600});
      assert.equal(safeToSwitch(app,folder),raw==='{"enabled":false}');
    }
    fs.unlinkSync(file);
  }
  for (setting of [{status:'enabled',openAtLogin:true},{status:'enabled',openAtLogin:false},
    {status:'requires-approval',openAtLogin:false},{status:'not-registered',openAtLogin:true},
    {status:'not-found'},{},null]) assert(!safeToSwitch(app,folder));
  assert(!safeToSwitch({getLoginItemSettings(){throw privateError();}},folder));
});

const recoveryError={message:'原主控资料不可用。请检查资料位置、权限和原配对。'};
test('recovery cannot remove a concurrently replaced selection or act on stale hosting consent',async()=>{
  for (const change of [{record:entry()},{record:{...entry(),id:alternate}},{record:null},{idle:false}]) {
    const f=fixture({initial:entry()});
    const gate=Promise.withResolvers();
    Object.assign(f.state,{corrupt:true,response:gate.promise});
    const opening=f.menu.start();
    assert.equal(f.calls.confirm.length,1);
    Object.assign(f.state,change);
    gate.resolve(1);
    await assert.rejects(opening,recoveryError);
    assert.equal(f.calls.ordinary.length,0);
    unchanged(f);
  }
});

test('dialog or storage failures during recovery report only the fixed safe message',async()=>{
  for (const stage of ['confirm','clear','guardSelection','present']) {
    const f=fixture({initial:entry()});
    f.state.corrupt=true;
    if (stage==='confirm') f.dialog.showMessageBox=async()=>{throw privateError();};
    else f.store[stage]=()=>{throw privateError();};
    await assert.rejects(f.menu.start(),recoveryError);
    assert.equal(f.calls.ordinary.length,0);
    unchanged(f);
  }
});

test('recovery after a system lock or lost focus does not clear a choice or open the default identity',async()=>{
  for (const change of [{local:false},{focused:false},{destroyed:true},{visible:false}]) {
    const f=fixture({initial:entry()});
    const gate=Promise.withResolvers();
    Object.assign(f.state,{corrupt:true,response:gate.promise});
    const opening=f.menu.start();
    assert.equal(f.calls.confirm.length,1);
    Object.assign(f.state,change);
    gate.resolve(1);
    assert.equal(await opening,null);
    unchanged(f);
    assert.equal(f.calls.ordinary.length,0);
  }
});

test('startup checks that a locator is still the same file after async identity validation',async()=>{
  const f=fixture({initial:entry()});
  f.state.check=async()=>{f.state.record=entry();};
  await assert.rejects(f.menu.start(),recoveryError);
  assert.equal(f.calls.ordinary.length,0);
  assert.equal(f.calls.confirm.length,0);
  unchanged(f);
});

test('a hosting conflict explicitly discloses the effect of returning before restoring default identity',async()=>{
  const f=fixture({initial:entry()});
  f.state.idle=false;
  const start=await f.menu.start();
  assert.equal(start.pairing.id,alternate);
  assert.equal(start.valid,undefined);
  assert.match(f.calls.confirm[0].opts.detail,/被控/);
  assert.equal(f.calls.selected.length,0);
  assert.equal(f.calls.clear,1);
  safePrompts(f);
});

test('a new default directory stores only the chosen path and public ID until the owner restores', {
  skip:process.platform==='win32'||process.getuid?.()===0
},async t=>{
  // Use the real file adapter, but mock identity validation, GUI and restart.
  const home=fs.mkdtempSync(path.join(fs.realpathSync.native(__dirname),'.menu-home-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const parent=path.join(home,'Library','Application Support');
  const defaultDir=path.join(parent,'Uni Remote'),selected=path.join(home,'独立主控');
  fs.mkdirSync(parent,{recursive:true,mode:0o700});
  fs.mkdirSync(selected,{mode:0o700});
  const contents={'identity.json':'{"key":"SENSITIVE"}','trusted.json':JSON.stringify({owner:original})};
  for (const [name,data] of Object.entries(contents)) fs.writeFileSync(path.join(selected,name),data,{mode:0o600});
  let ready=false,confirm=false;
  const app={getPath:name=>{assert.equal(name,'home');return home;},
    getLoginItemSettings:()=>({status:'not-registered',openAtLogin:false}),
    relaunch:args=>{assert.deepEqual(args,{args:[]});ready=true;},quit(){}};
  const win={isFocused:()=>true,isVisible:()=>true,isDestroyed:()=>false};
  const dialog={showMessageBox:async()=>({response:Number(confirm)})};
  const create=async options=>({id:options.viewerProfile || options.dir===selected?original:alternate,
    trusted:()=>[{id:alternate}]});
  const open=dir=>controllerMenu({app,win,dialog,defaultDir,dir,options:{dir},local:()=>true,create});
  const apply=(m,id)=>m.menu(id,assert.fail).submenu[0].click();
  const old=open(selected);
  await old.start();
  await apply(old,original);
  assert(!ready && !fs.existsSync(defaultDir));
  confirm=true;
  await apply(old,original);
  assert(ready);
  assert.deepEqual(fs.readdirSync(defaultDir),['controller-profile.json']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(defaultDir,'controller-profile.json'),'utf8')),
    {dir:selected,id:original});
  const normal=open(defaultDir);
  const viewer=await normal.start();
  assert.equal(viewer.pairing.id,original);
  assert(viewer.valid());
  await apply(normal,original);
  assert(!viewer.valid());
  assert.deepEqual(fs.readdirSync(defaultDir),[]);
  for (const [name,data] of Object.entries(contents))
    assert.equal(fs.readFileSync(path.join(selected,name),'utf8'),data);
  assert.equal((await open(defaultDir).start()).pairing.id,alternate);
});

test('a matching path and ID cannot authorize overwriting a newly replaced locator',async()=>{
  for (const custom of [false,true]) {
    const f=fixture({initial:entry(),custom});
    await f.menu.start();
    const gate=Promise.withResolvers();
    f.state.response=gate.promise;
    const action=f.click();
    assert.equal(f.calls.confirm.length,1);
    const replacement=entry();
    f.state.record=replacement;
    gate.resolve(1);
    await action;
    assert.equal(f.state.record,replacement);
    unchanged(f);
  }
});

test('a disappearing locator between present and read cannot fall through to ordinary pairing',async()=>{
  const f=fixture({initial:entry()});
  f.store.read=()=>{f.state.record=null;return null;};
  await assert.rejects(f.menu.start(),recoveryError);
  assert.equal(f.calls.ordinary.length,0);
  assert.equal(f.calls.selected.length,0);
  assert.equal(f.calls.confirm.length,0);
  unchanged(f);
});

test('media and control authorization latch a changed locator before a later UI check',async()=>{
  const before=entry(),f=fixture({initial:before});
  const selected=await f.menu.start();
  const authorize=f.calls.checked[0].viewerProfile.valid;
  assert(authorize());
  f.state.record=entry();
  assert(!authorize());
  f.state.record=before;
  assert(!authorize());
  assert(!selected.valid());
});

test('the selected controller is no longer usable if pairing reports no trusted peers',async()=>{
  const f=fixture({initial:entry()});
  const selected=await f.menu.start();
  assert(selected.valid());
  f.state.trusted=false;
  assert(!selected.valid());
  f.state.trusted=true;
  assert(!selected.valid());
});

test('a cold unlocked window can receive focus before recovery and cancellation leaves the choice intact',async()=>{
  const {EventEmitter}=require('node:events');
  const events=new EventEmitter(),before=entry();
  const f=fixture({initial:before});
  f.win.once=events.once.bind(events);
  f.win.off=events.off.bind(events);
  const gate=Promise.withResolvers();
  Object.assign(f.state,{corrupt:true,focused:false,local:true,response:gate.promise});
  const starting=f.menu.start();
  assert.equal(f.calls.confirm.length,0);
  assert.equal(events.listenerCount('focus'),1);
  assert.equal(events.listenerCount('closed'),1);
  f.state.focused=true;
  events.emit('focus');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.calls.confirm.length,1);
  assert.match(f.calls.confirm[0].opts.buttons[1],/返回默认资料/);
  assert.equal(events.listenerCount('focus'),0);
  assert.equal(events.listenerCount('closed'),0);
  gate.resolve(0);
  assert.equal(await starting,null);
  assert.equal(f.state.record,before);
  assert.equal(f.calls.ordinary.length,0);
  assert.equal(f.calls.selected.length,0);
  safePrompts(f);
  unchanged(f);
});
