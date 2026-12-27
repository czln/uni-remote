'use strict';
const {EventEmitter}=require('node:events');
const assert=require('node:assert/strict');
const test=require('node:test');
const {installHostWindow}=require('../src/main/host-window.cjs');

function fixture({platform='darwin',packaged=true,before,stopHosting}={}) {
  const calls=[],dialogs=[];
  const state={enabled:true,session:null};
  const env={available:true,busy:false,crashed:false,destroyed:false,minimized:false,visible:true,focused:true};
  const app=Object.assign(new EventEmitter(),{isPackaged:packaged});
  const powerMonitor=new EventEmitter();
  const wc=Object.assign(new EventEmitter(),{isCrashed:()=>env.crashed,isDestroyed:()=>env.destroyed});
  const win=Object.assign(new EventEmitter(),{
    webContents:wc,
    isDestroyed:()=>env.destroyed,
    isMinimized:()=>env.minimized,
    isVisible:()=>env.visible,
    isFocused:()=>env.focused,
    minimize(){ calls.push('minimize'); env.minimized=true;env.focused=false; },
    restore(){ calls.push('restore'); env.minimized=false; },
    show(){ calls.push('show'); env.visible=true; },
    focus(){ calls.push('focus'); env.focused=true; }
  });
  const dialog={showMessageBoxSync(owner,options) {
    dialogs.push({owner,options});
    return env.prompt?.();
  }};
  function close(choice,alreadyPrevented=false) {
    env.prompt=typeof choice==='function'?choice:()=>choice;
    const event={defaultPrevented:alreadyPrevented,preventDefault(){this.defaultPrevented=true;}};
    win.emit('close',event);
    return event.defaultPrevented;
  }
  before?.({win,wc,close});
  const dispose=installHostWindow({app,win,dialog,powerMonitor,platform,state,stopHosting,
    available:()=>env.available,busy:()=>env.busy});
  return {app,win,wc,powerMonitor,state,env,close,calls,dialogs,dispose};
}

test('idle packaged Mac asks once, cancellation is the safe default and exit allows the original close',()=>{
  const {state,win,close,dialogs,calls}=fixture();
  Object.freeze(state);
  assert(close(0));
  assert.equal(dialogs.length,1);
  const {owner,options}=dialogs[0];
  assert.equal(owner,win);
  assert.equal(options.defaultId,0);
  assert.equal(options.cancelId,0);
  assert.deepEqual(options.buttons,['取消','最小化并继续允许被控','退出应用']);
  assert.match(options.detail,/锁屏/);
  assert(!close(2));
  assert.equal(dialogs.length,2);
  assert.deepEqual(calls,[]);
});

test('invalid choices and native errors neither retain a hidden app nor quit it',()=>{
  const {close,dialogs,calls}=fixture();
  for (const choice of [undefined,-1,'1',true,()=>{throw Error('sheet failed');}]) assert(close(choice));
  assert.equal(dialogs.length,5);
  assert.deepEqual(calls,[]);
  assert(!close(2));
});

test('only an explicit minimize choice keeps an idle host in the Dock, and activation restores it',()=>{
  for (const event of ['activate','second-instance']) {
    const {app,close,env,dialogs,calls,state}=fixture();
    Object.freeze(state);
    assert(close(1));
    assert.equal(dialogs.length,1);
    assert.deepEqual(calls,['minimize']);
    assert(env.minimized);
    app.emit(event);
    assert(!env.minimized && env.visible && env.focused);
    app.emit(event);
    assert.deepEqual(calls,['minimize','restore','focus']);
  }
});

test('a hidden window returns on Dock activation and a second launch without triggering a dialog',()=>{
  for (const [platform,event] of [['darwin','activate'],['darwin','second-instance'],['win32','second-instance']]) {
    const {app,env,dialogs,calls}=fixture({platform});
    env.visible=env.focused=false;
    app.emit(event);
    assert.deepEqual(calls,['show','focus']);
    assert.equal(dialogs.length,0);
  }
});

test('no close prompt in development, on other platforms, when disabled, or while a session is active',()=>{
  for(const options of [{packaged:false},{platform:'win32',packaged:false},{platform:'linux'}]) {
    const f=fixture(options);
    assert(!f.close(1));
    assert.equal(f.dialogs.length,0);
  }
  const f=fixture();
  f.state.enabled=false;
  assert(!f.close(1));
  f.state.enabled=true;
  for(const role of ['host','viewer']) for(const phase of ['login','handoff','pairing','negotiating','streaming']) {
    f.state.session={role,phase};
    assert(!f.close(1));
  }
  assert.equal(f.dialogs.length,0);
  assert.deepEqual(f.calls,[]);
});

test('quit and system shutdown never wait for a host decision or reopen a window',()=>{
  for (const [owner,event] of [['app','before-quit'],['powerMonitor','shutdown']]) {
    const f=fixture();
    f.env.minimized=true;
    f[owner].emit(event);
    assert(!f.close(1));
    f.app.emit('activate');
    f.app.emit('second-instance');
    assert.equal(f.dialogs.length,0);
    assert.deepEqual(f.calls,[]);
    const nested=fixture();
    assert(!nested.close(()=>{nested[owner].emit(event);return 1;}));
    assert.deepEqual(nested.calls,[]);
  }
});

test('a recovered UI retains its Dock action and hosting safeguards',()=>{
  for (const [target,failed,restored] of [['wc','render-process-gone','did-finish-load'],['win','unresponsive','responsive']]) {
    const f=fixture();
    f.env.visible=f.env.focused=false;
    f[target].emit(failed);
    f.app.emit('activate');
    assert.deepEqual(f.calls,[]);
    f[target].emit(restored);
    f.app.emit('activate');
    assert.deepEqual(f.calls,['show','focus']);
    assert(f.close(0));
    assert.equal(f.dialogs.length,1);
  }
});

test('failure signals bypass confirmation while the page cannot answer',()=>{
  for (const [owner,event] of [['wc','render-process-gone'],['win','unresponsive']]) {
    let prevented;
    const f=fixture({before:parts=>parts[owner].on(event,()=>{prevented=parts.close(1);})});
    f[owner].emit(event);
    assert.equal(prevented,false);
    assert.equal(f.dialogs.length,0);
    assert.deepEqual(f.calls,[]);
  }
  for (const field of ['destroyed','crashed']) {
    const f=fixture();
    f.env[field]=true;
    assert(!f.close(1));
    assert.equal(f.dialogs.length,0);
  }
});

test('no nested sheet, no forced focus while unavailable, and no stale choice over a new session or approval',()=>{
  const f=fixture();
  f.env.visible=f.env.focused=false;
  f.env.busy=true;
  assert(f.close(1));
  f.app.emit('activate');
  f.env.busy=false;
  f.env.available=false;
  assert(!f.close(1));
  f.app.emit('second-instance');
  f.env.available=true;
  assert(f.close(1,true));
  assert.equal(f.dialogs.length,0);
  let nested;
  assert(f.close(()=>{
    nested=f.close(1);
    f.app.emit('activate');
    f.app.emit('second-instance');
    return 0;
  }));
  assert(nested);
  assert.equal(f.dialogs.length,1);
  assert.deepEqual(f.calls,[]);
  for (const change of [v=>v.state.session={role:'host'},v=>v.env.busy=true,
                        v=>v.state.enabled=false,v=>v.env.available=false]) {
    for (const choice of [1,2]) {
      const v=fixture();
      assert(v.close(()=>{change(v);return choice;}));
      assert.deepEqual(v.calls,[]);
    }
  }
});

test('both window closure and explicit disposal remove hooked events exactly once',()=>{
  for (const packaged of [true,false]) for (const manual of [true,false]) {
    const f=fixture({packaged});
    if (manual) f.dispose(); else f.win.emit('closed');
    f.dispose();
    for (const obj of [f.app,f.win,f.wc,f.powerMonitor]) assert.deepEqual(obj.eventNames(),[]);
  }
});

test('a packaged Mac host ends live desktop access on close without making the remote Mac unreachable',()=>{
  const connection={id:'A',role:'host',phase:'streaming'};
  const ended=[];
  const f=fixture({stopHosting(session){ended.push(session);f.state.session=null;}});
  f.state.session=connection;
  assert(f.close());
  assert.deepEqual(ended,[connection]);
  assert.equal(f.state.session,null);
  assert.equal(f.state.enabled,true);
  assert.equal(f.dialogs.length,0);
  assert.deepEqual(f.calls,[]);
  assert(!f.close(2));
  assert.equal(f.dialogs.length,1);
});

test('host close never waits on a partial teardown or intercepts login, cancellation, quit or another role',()=>{
  const ordinary={role:'host',phase:'streaming'};
  for (const change of [
    f=>f.app.emit('before-quit'), f=>f.win.emit('unresponsive'), f=>f.powerMonitor.emit('shutdown'),
    f=>f.state.session.authentication=true, f=>f.state.session.phase='handoff',
    f=>f.state.session.role='viewer', f=>f.state.enabled=false, f=>f.env.available=false,
    f=>f.state.session.phase='negotiating', f=>f.state.session.phase='pairing', f=>f.env.busy=true
  ]) {
    let stopped=false;
    const f=fixture({stopHosting(){stopped=true;}});
    f.state.session={...ordinary};
    change(f);
    assert(!f.close());
    assert(!stopped);
  }
  for (const stopHosting of [()=>{},()=>{throw Error('stop failed');}]) {
    const f=fixture({stopHosting});
    f.state.session={...ordinary};
    assert(!f.close());
  }
});
