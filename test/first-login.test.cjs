'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const os=require('node:os');
const fs=require('node:fs');
const {firstLoginSettings}=require('../src/main/first-login.cjs');

const peer='a'.repeat(64);
const original='1'.repeat(32),fresh='2'.repeat(32);
function setup(t,active=true,options={}) {
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ur-first-settings-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.writeFileSync(path.join(dir,'sharing.json'),JSON.stringify(active ? {enabled:true,firstLoginSetup:original}:{enabled:true}),{mode:0o600});
  const state={enabled:true,approved:true,ready:true,installed:true,foreground:true,yes:true,
      trusted:[{id:peer,name:'测试机',platform:'darwin'}],dialogs:[]};
  const settings=firstLoginSettings({dir,pairing:{id:'b'.repeat(64),trusted:()=>state.trusted},
    enabled:()=>state.enabled,approved:()=>state.approved,ready:()=>state.ready,
    installation:()=>state.installed?(state.token??original):null,foreground:()=>state.foreground,
    installer:{
      present:()=>state.installed,problem:()=>state.problem??'',
      open:async (action,allowed)=>{
        assert(allowed());
        state.action=action;
        if (state.open) return state.open(allowed);
        state.installed=action==='enable';
        state.token=fresh;
        return true;
      }
    },
    confirm:async options=>{state.dialogs.push(options);return state.yes;},...options});
  return {settings,state,dir};
}

test('one explicit confirmation for each trusted Mac or Windows controller',async t=>{
  const {settings,state}=setup(t);
  const second='c'.repeat(64);
  state.trusted.push({id:second,platform:'win32',name:'PC'});
  await settings.change(peer);
  await settings.change(second);
  assert.deepEqual(settings.read().enabledPeers,[peer,second]);
  assert.equal(state.dialogs.length,2);
  settings.revoke(peer);
  assert.equal(settings.read().enabledPeer,second);
  assert.ok(settings.active());
  settings.revoke(second);
  assert.equal(settings.active(),false);
});

test('enrollment requires the foreground, system readiness and a separate confirmation for a trusted Mac',async t=>{
  for (const field of ['installed','enabled','approved','ready','foreground','yes']) {
    const {settings,state}=setup(t);
    state[field]=false;
    if (field==='installed') assert.equal(settings.read().enabled,false);
    await settings.change(peer);
    assert.equal(settings.active(),false);
    assert.equal(state.dialogs.length,field==='yes'?1:0);
  }
  const {settings,state}=setup(t);
  for (const value of [1,{},'z'.repeat(64),'c'.repeat(64)]) await settings.change(value);
  state.trusted[0].platform='unsupported';
  await settings.change(peer);
  assert.equal(state.dialogs.length,0);
  state.trusted[0].platform='darwin';
  assert.equal(settings.read().eligible,true);
  assert.equal(settings.read().enabledPeer,null);
  await settings.change(peer);
  assert.equal(settings.active(),true);
  assert.equal(settings.read().enabledPeer,peer);
  assert.equal(state.dialogs[0].defaultId,0);
  assert.equal(state.dialogs[0].buttons[0],'取消');
  assert.match(state.dialogs[0].detail,/测试机/);
  await settings.change(peer);
  assert.equal(state.dialogs.length,1);
  settings.revoke('d'.repeat(64));
  assert.equal(settings.active(),true);
  state.trusted=[];
  assert(!settings.active());
  assert.equal(settings.read().enabledPeer,peer);
  state.installed=false;
  state.approved=false;
  await settings.change(null);
  assert.equal(settings.read().enabled,false);
});

test('revocation, a changed device, an incoming session or lost permissions beat a pending local approval',async t=>{
  for (const field of ['installed','enabled','approved','ready','foreground','trusted','revoke']) {
    const {settings,state}=setup(t);
    let resolve;
    state.yes=new Promise(r=>resolve=r);
    const first=settings.change(peer);
    assert(settings.busy);
    await settings.change(peer);
    assert.equal(state.dialogs.length,1);
    if (field==='revoke') settings.revoke(peer);
    else state[field]=field==='trusted'?[]:false;
    resolve(true);
    await first.catch(e=>{if(field!=='trusted') throw e;});
    assert.equal(settings.busy,false);
    assert.equal(settings.active(),false);
    assert.equal(settings.read()?.enabledPeer??null,null);
  }
});

test('a broken consent file cannot leave the independent sharing marker enabled on revocation',async t=>{
  const {settings,dir}=setup(t);
  await settings.change(peer);
  fs.writeFileSync(path.join(dir,'first-login.json'),'bad');
  assert.throws(()=>settings.revoke(peer));
  assert.equal(fs.readFileSync(path.join(dir,'sharing.json'),'utf8'),'{"enabled":true}');
  assert(!settings.active());
});

test('one app permission check gates enrollment without opening a separate helper',async t=>{
  const {settings,state,dir}=setup(t);
  assert.equal(settings.permissions,undefined);
  for (const value of [undefined,null,0,1,false,'true',{}]) {
    state.ready=value;
    assert.equal(settings.read().eligible,false);
    assert.match(settings.read().message,/Uni Remote/);
    await settings.change(peer);
    assert(!fs.existsSync(path.join(dir,'first-login.json')));
  }
  assert.equal(state.dialogs.length,0);
  state.ready=true;
  await settings.change(peer);
  assert.equal(state.dialogs.length,1);
  assert(settings.active());
  state.ready=false;
  assert(!settings.read().eligible);
  settings.revoke(peer);
  assert(!settings.active());
});

test('external login item revocation warns that prior host consent is still recorded',async t=>{
  const {settings,state}=setup(t);
  await settings.change(peer);
  state.approved=false;
  assert.match(settings.read().message,/授权仍保留.*未生效/);
  assert.equal(settings.read().enabledPeer,peer);
  assert.equal(settings.read().eligible,false);
  await settings.change(null);
  assert.equal(settings.read().enabledPeer,null);
});

test('declining the dialog does not save permission',async t=>{
  const {settings,state}=setup(t);
  state.yes=false;
  await settings.change(peer);
  assert(!settings.active());
});

test('standard mode never provisions or grants until confirmed, including an already installed host',async t=>{
  for(const installed of [false,true]) {
    const {settings,state,dir}=setup(t,false);
    state.installed=installed;
    settings.migrate();
    assert.equal(settings.read().enabled,false);
    assert.equal(settings.read().eligible,false);
    assert.equal(settings.read().canEnable,true);
    assert.equal(settings.read().canRemove,installed);
    await settings.change(peer);
    for(const op of [true,false,null,{},'','reinstall','Enable','../enable']) await settings.configure(op);
    assert.deepEqual(state.dialogs,[]);
    assert.equal(state.action,undefined);
    assert.equal(settings.active(),false);
    state.yes=false;
    await settings.configure('enable');
    assert.equal(state.dialogs[0].defaultId,0);
    assert.match(state.dialogs[0].detail,/安装器/);
    assert.equal(state.action,undefined);
    assert.equal(fs.readFileSync(path.join(dir,'sharing.json'),'utf8'),'{"enabled":true}');
    state.yes=true;
    await settings.configure('enable');
    assert.equal(state.action,'enable');
    assert.equal(settings.read().enabled,true);
    assert.equal(settings.read().canRemove,false);
    assert.equal(settings.read().eligible,true);
    assert.equal(settings.active(),false);
    assert.equal(settings.read().enabledPeer,null);
    assert(!fs.existsSync(path.join(dir,'first-login.json')));
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'sharing.json'))).firstLoginSetup,fresh);
    await settings.change(peer);
    assert(settings.active());
    const count=state.dialogs.length;
    await settings.configure('enable');
    await settings.configure('remove');
    assert.equal(state.dialogs.length,count);
    await settings.configure('disable');
    assert.equal(state.dialogs.length,count);
    assert.equal(settings.read().enabled,false);
    assert.equal(settings.read().canRemove,true);
    assert.equal(state.installed,true);
    assert.equal(settings.read().enabledPeer,null);
    assert.equal(fs.readFileSync(path.join(dir,'sharing.json'),'utf8'),'{"enabled":true}');
    assert.equal(state.trusted.length,1);
    assert(!fs.existsSync(path.join(dir,'first-login.json')));
    state.yes=false;
    await settings.configure('remove');
    assert.equal(state.installed,true);
    state.yes=true;
    await settings.configure('remove');
    assert.equal(state.action,'remove');
    assert(!state.installed);
    assert(!settings.read().canRemove);
    assert(!settings.active());
  }
});

test('a live broker without files offers cleanup without granting access and is rechecked after Installer',async t=>{
  for(const after of [false,true,null]) {
    let loaded=true,checks=0;
    const {settings,state}=setup(t,false,{installer:{
      present:()=>false,problem:()=>'',
      loaded:async()=>{checks++;return loaded;},
      open:async(action,allowed)=>{
        assert.equal(action,'remove');
        assert(allowed());
        loaded=after;
        return true;
      }
    }});
    const first=settings.refresh();
    assert.equal(first,settings.refresh());
    const status=await first;
    assert(status.canRemove && !status.installed && !status.eligible && !status.enabled);
    assert.equal(checks,1);
    await settings.configure('remove');
    assert.equal(checks,3);
    assert.equal(state.dialogs.length,1);
    const result=await settings.refresh();
    assert.equal(result.canRemove,after===true);
    assert.match(result.message,after===false?/已移除/:/移除已取消/);
  }
});

test('a stale or indeterminate broker probe cannot trigger a removal dialog',async t=>{
  for (const reason of ['unknown','absent','revoked','focus','files']) {
    const probe=Promise.withResolvers();
    let files=false;
    const {settings,state}=setup(t,false,{installer:{
      present:()=>files,problem:()=>'',loaded:()=>probe.promise,
      open:()=>assert.fail('unexpected installer invocation')
    }});
    const pending=settings.configure('remove');
    assert(settings.busy);
    if (reason==='revoked') settings.revoke();
    if (reason==='focus') state.foreground=false;
    if (reason==='files') files=true;
    probe.resolve(reason==='unknown'?null:reason!=='absent');
    await pending;
    assert(!settings.busy);
    assert.equal(state.dialogs.length,0);
  }
});

test('only an eligible local host can open setup and only a new verified generation enables it',async t=>{
  for(const key of ['enabled','approved','ready','foreground','problem']) {
    const {settings,state}=setup(t,false);
    state[key]=key==='problem'?'fixture':false;
    await settings.configure('enable');
    assert.equal(state.dialogs.length,0);
    assert.equal(state.action,undefined);
  }
  for(const scenario of ['no-change','missing','wrong-id','installer-error','disabled','permission','locked','stale','unverified']) {
    const {settings,state,dir}=setup(t,false);
    state.open=async()=>{
      if(scenario==='installer-error') throw Error('do not expose this text');
      if(scenario==='unverified') return false;
      if(scenario!=='no-change') state.token=fresh;
      if(scenario==='wrong-id') state.token='A'.repeat(32);
      if(scenario==='missing') state.installed=false;
      if(scenario==='disabled') state.enabled=false;
      if(scenario==='permission') state.ready=false;
      if(scenario==='locked') state.foreground=false;
      if(scenario==='stale') settings.revoke();
      return true;
    };
    await settings.configure('enable');
    assert.equal(state.action,'enable');
    assert.equal(settings.busy,false);
    assert.equal(settings.read().enabled,false,scenario);
    assert(!settings.active());
    assert.doesNotMatch(settings.read().message,/do not expose/);
    assert.equal(fs.readFileSync(path.join(dir,'sharing.json'),'utf8'),'{"enabled":true}');
  }
});

test('installer requests are serialized and never survive lost local focus before confirmation',async t=>{
  for(const key of ['foreground','ready','approved','enabled','revoke']) {
    const {settings,state}=setup(t,false);
    let resolve;
    state.yes=new Promise(r=>resolve=r);
    const first=settings.configure('enable');
    assert(settings.busy && !settings.read().canEnable);
    await settings.configure('enable');
    await settings.change(peer);
    assert.equal(state.dialogs.length,1);
    if (key==='revoke') settings.revoke(); else state[key]=false;
    resolve(true);
    await first;
    assert(!settings.busy && !settings.read().enabled);
    assert.equal(state.action,undefined);
  }
});

test('while Installer is open setup stays exclusive and a delayed completion cannot restore revoked access',async t=>{
  for (const result of ['canceled','revoked','installed']) {
    const {settings,state}=setup(t,false);
    const started=Promise.withResolvers(),closed=Promise.withResolvers();
    state.open=async()=>{
      started.resolve();
      await closed.promise;
      if (result!=='canceled') state.token=fresh;
      return true;
    };
    const pending=settings.configure('enable');
    await started.promise;
    assert(settings.busy);
    assert.equal((await settings.refresh()).eligible,false);
    await settings.configure('enable');
    await settings.configure('remove');
    await settings.change(peer);
    assert.equal(state.dialogs.length,1);
    if (result==='revoked') settings.revoke();
    closed.resolve();
    await pending;
    assert.equal(settings.busy,false);
    assert.equal(settings.read().enabled,result==='installed');
    assert.deepEqual(settings.read().enabledPeers,[]);
    assert.equal(settings.active(),false);
  }
});

test('after confirmation a focus change is harmless but locking or a new session still cancels setup',async t=>{
  for (const blocked of [false,true]) {
    let available=true,checks=0;
    const {settings,state}=setup(t,false,{available:()=>available,installation:()=>++checks===1?original:fresh});
    state.open=async allowed=>{
      state.foreground=false;
      available=!blocked;
      assert.equal(allowed(),!blocked);
      return !blocked;
    };
    await settings.configure('enable');
    assert.equal(state.action,'enable');
    assert.equal(checks,blocked?1:2);
    assert.equal(settings.read().enabled,!blocked);
  }
});

test('corrupt private enrollment can be cleaned by enabling or removing the service',async t=>{
  for (const action of ['enable','remove']) {
    const {settings,state,dir}=setup(t,false);
    const file=path.join(dir,'first-login.json');
    fs.writeFileSync(file,'{',{mode:0o600});
    await settings.configure(action);
    assert.equal(state.action,action);
    assert.equal(settings.read().enabled,action==='enable');
    assert(!settings.active() && !fs.existsSync(file));
  }
});

test('a synchronous-only installation reader gives the same verified state on refresh',async t=>{
  const {settings,state}=setup(t);
  assert.deepEqual(await settings.refresh(),settings.read());
  assert((await settings.refresh()).enabled);
  state.token='invalid';
  assert.deepEqual(await settings.refresh(),settings.read());
  assert(!(await settings.refresh()).enabled);
});

test('focus refreshes share only an in-flight background probe, never a grant or authorization',async t=>{
  let sync=0,asyncChecks=0;
  let result=Promise.withResolvers();
  const {settings,state}=setup(t,true,{
    installation:()=>{sync++;return fresh;},
    installationAsync:()=>{asyncChecks++;return result.promise;}
  });
  const first=settings.refresh();
  assert.equal(first,settings.refresh());
  result.resolve(original);
  assert((await first).eligible);
  assert.equal(sync,0);
  assert.equal(asyncChecks,1);
  await settings.change(peer);
  assert.equal(state.dialogs.length,0);
  assert.equal(sync,1);
  result=Promise.withResolvers();
  const stale=settings.refresh();
  settings.revoke();
  result.resolve(original);
  assert.equal(await stale,null);
  assert.equal(asyncChecks,2);
  result=Promise.withResolvers();
  const failed=settings.refresh();
  result.reject(Error('failed verification'));
  assert(!(await failed).installed);
  assert.equal(asyncChecks,3);
  state.installed=false;
  assert(!(await settings.refresh()).installed);
  assert.equal(asyncChecks,3);
  assert.equal(sync,1);
});

test('upgrade retires the boolean pre-login authorization while retaining ordinary access and pairing',async t=>{
  const {settings,state,dir}=setup(t,false);
  const file=path.join(dir,'first-login.json'),preference=path.join(dir,'sharing.json');
  const trust=path.join(dir,'trusted.json');
  fs.writeFileSync(preference,'{"enabled":true,"firstLogin":true}');
  fs.writeFileSync(file,JSON.stringify({version:1,owner:'b'.repeat(64),peer}),{mode:0o600});
  fs.writeFileSync(trust,'opaque-pairing-test',{mode:0o600});
  assert(!settings.active());
  settings.migrate();
  assert(!settings.read().enabled && settings.read().enabledPeers.length===0);
  assert.equal(fs.readFileSync(preference,'utf8'),'{"enabled":true}');
  assert.equal(fs.readFileSync(trust,'utf8'),'opaque-pairing-test');
  assert(!fs.existsSync(file));
  assert.equal(state.dialogs.length,0);
  await settings.configure('enable');
  assert(!settings.active());
  await settings.change(peer);
  assert(settings.active());
  settings.migrate();
  assert(settings.active());
  state.token='c'.repeat(32);
  assert(!settings.active() && !settings.read().enabled);
  await settings.change(peer);
  assert(!settings.active());
  await settings.configure('disable');
  assert.equal(fs.readFileSync(preference,'utf8'),'{"enabled":true}');
});
