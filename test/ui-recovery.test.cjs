'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {inspect}=require('node:util');
const {installUIRecovery}=require('../src/main/ui-recovery.cjs');

const secret='SYNTHETIC_PRIVATE_WINDOW_METADATA';
function fixture(t) {
  t.mock.timers.enable({apis:['setTimeout','setImmediate']});
  const app=new EventEmitter(),powerMonitor=new EventEmitter();
  const win=new EventEmitter(),wc=new EventEmitter();
  const actions=[],traces=[];
  win.webContents=wc;
  win.isDestroyed=wc.isDestroyed=()=>false;
  win.close=()=>actions.push('close');
  win.destroy=()=>actions.push('destroy');
  wc.forcefullyCrashRenderer=()=>actions.push('crash');
  const guard=installUIRecovery({
    app,win,powerMonitor,
    stop:()=>{actions.push('stop');},
    reload:()=>{actions.push('reload');return Promise.resolve();},
    trace:(...args)=>traces.push(args)
  });
  const gone=()=>wc.emit('render-process-gone',{metadata:secret},
    {reason:'crashed',exitCode:1,context:secret});
  const advance=async ms=>{
    await Promise.resolve();
    t.mock.timers.tick(ms);
    await Promise.resolve();
    await Promise.resolve();
  };
  assert.equal(guard.ready(),true);
  t.after(()=>{
    guard.dispose();
    assert.doesNotMatch(inspect(traces,{depth:null}),new RegExp(secret));
  });
  return {app,win,wc,powerMonitor,guard,actions,gone,advance};
}

test('a transient unresponsive window stops the session but recovers without killing the renderer',async t=>{
  const {win,guard,actions,advance}=fixture(t);
  win.emit('unresponsive',{metadata:secret});
  assert.equal(guard.ready(),false);
  assert.deepEqual(actions,['stop']);
  await advance(40);
  win.emit('responsive',{metadata:secret});
  assert.equal(guard.ready(),true);
  await advance(1000);
  assert.deepEqual(actions,['stop']);
});

test('renderer loss stops immediately and coalesces duplicate notifications into one deferred reload',async t=>{
  const {wc,gone,guard,actions,advance}=fixture(t);
  gone();
  assert.equal(guard.ready(),false);
  assert.deepEqual(actions,['stop']);
  gone();
  assert(!actions.includes('reload'));
  await advance(1000);
  assert.equal(actions.filter(a=>a==='reload').length,1);
  assert.equal(guard.ready(),false);
  wc.emit('did-finish-load',{metadata:secret});
  assert.equal(guard.ready(),true);
  await advance(1000);
  assert.deepEqual(actions.filter(a=>a!=='stop'),['reload']);
});

for (const [owner,event] of [['app','before-quit'],['powerMonitor','shutdown'],['win','closed']]) {
  test(event+' cancels deferred recovery and ignores subsequent renderer loss',async t=>{
    const f=fixture(t);
    f.gone();
    assert.equal(f.guard.ready(),false);
    f[owner].emit(event);
    f.gone();
    await f.advance(1000);
    assert(!f.actions.includes('reload'));
  });
}

test('disposing recovery detaches all four emitters and cancels any scheduled reload',async t=>{
  const f=fixture(t);
  f.gone();
  f.guard.dispose();
  for (const emitter of [f.app,f.win,f.wc,f.powerMonitor]) assert.deepEqual(emitter.eventNames(),[]);
  const snapshot=f.actions.slice();
  f.win.emit('unresponsive');
  f.gone();
  await f.advance(1000);
  assert.deepEqual(f.actions,snapshot);
});
