'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const os=require('node:os');
const fs=require('node:fs');
const {firstLoginSettings}=require('../src/main/first-login.cjs');

const peer='a'.repeat(64);
function setup(t) {
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'ur-first-settings-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.writeFileSync(path.join(dir,'sharing.json'),'{"enabled":true}',{mode:0o600});
  const state={enabled:true,approved:true,ready:true,installed:true,foreground:true,yes:true,
      checks:0,access:{screen:true,input:true},
      trusted:[{id:peer,name:'测试机',platform:'darwin'}],dialogs:[],opens:[]};
  const settings=firstLoginSettings({dir,pairing:{id:'b'.repeat(64),trusted:()=>state.trusted},
    enabled:()=>state.enabled,approved:()=>state.approved,ready:()=>state.ready,
    installed:()=>state.installed,foreground:()=>state.foreground,
    checkAccess:async ()=>{state.checks++;return state.access;},
    confirm:async options=>{state.dialogs.push(options);return state.yes;},
    open:async target=>{state.opens.push(target);return '';}});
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
    if (field==='installed') assert.equal(settings.read(),null);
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
  assert.equal(settings.read(),null);
});

test('revocation, a changed device, an incoming session or lost permissions beat a pending local approval',async t=>{
  for (const field of ['installed','enabled','approved','ready','foreground','trusted','revoke']) {
    const {settings,state}=setup(t);
    let resolve;
    state.yes=new Promise(r=>resolve=r);
    const first=settings.change(peer);
    assert(settings.busy);
    await settings.change(peer);
    await settings.permissions();
    assert.equal(state.dialogs.length,1);
    assert.deepEqual(state.opens,[]);
    if (field==='revoke') settings.revoke(peer);
    else state[field]=field==='trusted'?[]:false;
    resolve(true);
    await first.catch(e=>{if(field!=='trusted') throw e;});
    assert.equal(settings.busy,false);
    assert.equal(settings.active(),false);
    assert.equal(settings.read()?.enabledPeer??null,null);
  }
});

test('the component permission UI accepts no user-selected program or argument and requires a local foreground action',async t=>{
  const {settings,state}=setup(t);
  state.foreground=false;
  await settings.permissions();
  state.foreground=true;
  state.installed=false;
  await settings.permissions();
  assert.deepEqual(state.opens,[]);
  state.installed=true;
  await settings.permissions('unexpected');
  assert.deepEqual(state.opens,['/Library/PrivilegedHelperTools/local.uniremote.firstlogin/UniLoginAgent.app']);
  assert.equal(settings.active(),false);
});

test('a broken consent file cannot leave the independent sharing marker enabled on revocation',async t=>{
  const {settings,dir}=setup(t);
  await settings.change(peer);
  fs.writeFileSync(path.join(dir,'first-login.json'),'bad');
  assert.throws(()=>settings.revoke(peer));
  assert.equal(fs.readFileSync(path.join(dir,'sharing.json'),'utf8'),'{"enabled":true}');
  assert(!settings.active());
});

test('independent component access is verified after consent and cannot be inferred from the desktop app',async t=>{
  for(const result of [null,undefined,{},false,{input:true,screen:false},{input:false,screen:true},{screen:1,input:1}]){
    const {settings,state,dir}=setup(t);
    state.access=result;
    await settings.change(peer);
    assert.equal(state.checks,1);
    assert(!settings.active());
    assert(!fs.existsSync(path.join(dir,'first-login.json')));
    assert.match(settings.read().message,/登录组件/);
    assert(settings.read().eligible);
    state.access={screen:true,input:true};
    await settings.change(peer);
    assert(settings.active());
    assert.equal(state.checks,2);
  }
});

test('changing eligibility during component access verification cannot publish a stale grant',async t=>{
  for(const field of ['enabled','approved','ready','installed','foreground','trusted','revoke']){
    const {settings,state}=setup(t);
    let release;
    state.access=new Promise(resolve=>{release=resolve;});
    const pending=settings.change(peer);
    await new Promise(resolve=>setImmediate(resolve));
    assert(settings.busy);
    assert.equal(state.checks,1);
    if (field==='revoke') settings.revoke(peer);
    else state[field]=field==='trusted'?[]:false;
    release({screen:true,input:true});
    if(field==='trusted') await assert.rejects(pending);
    else await pending;
    assert(!settings.active());
    assert(!settings.busy);
  }
});

test('external login item revocation warns that prior host consent is still recorded',async t=>{
  const {settings,state}=setup(t);
  await settings.change(peer);
  state.approved=false;
  assert.match(settings.read().message,/授权仍保留.*无法自动接管/);
  assert.equal(settings.read().enabledPeer,peer);
  assert.equal(settings.read().eligible,false);
  await settings.change(null);
  assert.equal(settings.read().enabledPeer,null);
});

test('declining the dialog does not run a component check or save permission',async t=>{
  const {settings,state}=setup(t);
  state.yes=false;
  await settings.change(peer);
  assert.equal(state.checks,0);
  assert(!settings.active());
});
