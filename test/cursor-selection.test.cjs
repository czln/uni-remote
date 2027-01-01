'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {setup,desktop,peer}=require('./cursor-ui-fixture.cjs');

test('native cursor preference defaults to local for both connection methods and non-native UI blocks connection',async t=>{
  const {state,get,calls}=await setup(t);
  state(null);
  get('resolution').value='3840x2160';
  get('fps').value='120';
  assert.equal(get('display-mode-row').hidden,false);
  get('devices').children[0].children.at(-1).onclick();
  assert.deepEqual(calls[0],[peer.host,peer.port,{width:3840,height:2160,fps:120,cursorMode:'local'}]);
  get('local-cursor').checked=false;
  get('display-virtual').checked=true;
  get('manual').onsubmit({preventDefault(){}});
  assert.deepEqual(calls[1][2],{width:3840,height:2160,fps:120,cursorMode:'remote',virtual:true,virtualExclusive:true});
  state(null,false);
  assert(get('display-mode-row').hidden);
  assert.equal(get('connect').disabled,true);
  assert.equal(get('devices').children[0].children.at(-1).disabled,true);
  get('manual').onsubmit({preventDefault(){}});
  get('devices').children[0].children.at(-1).onclick();
  assert.equal(calls.length,2);
  assert.match(get('connect-error').textContent,/缺少原生视频组件/);
  state(null,true);
  assert.equal(get('connect-error').textContent,'');
  assert.equal(get('connect').disabled,false);
});

test('local cursor is only hidden inside the focused video image and never over letterbox bars',async t=>{
  const {state,move,video,hidden}=await setup(t);
  state(desktop);
  assert(!hidden());
  move();assert(hidden());
  state({...desktop});assert(hidden());
  for(const [x,y] of [[450,140],[450,680],[45,410],[852,460],[NaN,380]]) {
    move(x,y);assert(!hidden());
    move();assert(hidden());
  }
  for(const [target,name] of [[video,'pointerleave'],[video,'pointercancel'],[video,'blur'],
    [window,'blur'],[window,'resize'],[window,'pagehide'],[document,'visibilitychange']]) {
    target.dispatchEvent(new Event(name));
    assert(!hidden(),name);
    move();assert(hidden());
  }
  state({...desktop,video:{...desktop.video,width:900,height:1600}});
  assert(!hidden());
  move(96,400);assert(!hidden());
  move();assert(hidden());
  document.activeElement=null;move();assert(!hidden());
  video.focus();document.hidden=true;move();assert(!hidden());
  document.hidden=false;document.hasFocus=()=>false;move();assert(!hidden());
});

test('the negotiated mode never leaks to a login, non-viewer, legacy or subsequent connection',async t=>{
  const {state,move,hidden,get,video}=await setup(t);
  for (const override of [{authentication:true},{phase:'handoff'},{phase:'negotiating'},
    {role:'host'},{video:null},{video:{width:1920,height:1080}},
    {video:{...desktop.video,cursorMode:'local'}},{video:{...desktop.video,cursorMode:'other'}}]) {
    state(null);
    state(desktop);move();assert(hidden());
    state({...desktop,...override});
    assert(!hidden());
    video.focus();move();assert(!hidden());
  }
  get('local-cursor').checked=false;
  state(desktop);move();assert(hidden());
  state({...desktop,id:'B'});assert(!hidden());
  state(desktop,false);move();assert(!hidden());
  state(null);move();assert(!hidden());
});

test('3520 × 1980 is explicit, native-only, and preserved in a virtual desktop request',async t=>{
  const {state,get,calls}=await setup(t);
  state(null);
  const near=get('res-near4k');
  assert(!near.hidden && !near.disabled);
  get('resolution').value='3520x1980';
  get('fps').value='120';
  get('resolution').onchange();
  get('display-virtual').checked=true;
  get('manual').onsubmit({preventDefault(){}});
  assert.deepEqual(calls[0][2],{width:3520,height:1980,fps:120,virtual:true,virtualExclusive:true,cursorMode:'local'});
  state(null,false);
  assert(!near.hidden && !near.disabled);
  assert.equal(get('resolution').value,'3520x1980');
  assert.equal(get('connect').disabled,true);
  get('manual').onsubmit({preventDefault(){}});
  assert.equal(calls.length,1);
  assert.match(get('connect-error').textContent,/缺少原生视频组件/);
  state(null);
  assert(!near.hidden && !near.disabled);
  assert.equal(get('resolution').value,'3520x1980');
  assert.equal(get('connect').disabled,false);
  assert.equal(get('connect-error').textContent,'');
});

test('remote pointer hit-testing caches video rect via ResizeObserver and invalidates on resize',async t=>{
  const observers=[];
  const savedRO=Object.getOwnPropertyDescriptor(global,'ResizeObserver');
  Object.defineProperty(global,'ResizeObserver',{configurable:true,value:class {
    constructor(cb){this.cb=cb;observers.push(this);}
    observe(){}
    disconnect(){}
  }});
  t.after(()=>{
    if (savedRO) Object.defineProperty(global,'ResizeObserver',savedRO);
    else delete global.ResizeObserver;
  });
  const {state,move,video,hidden}=await setup(t);
  let reads=0;
  let rect={left:50,top:100,width:800,height:600};
  video.getBoundingClientRect=()=>{reads++;return rect;};
  state(desktop);
  move(450,400);assert(hidden());
  move(460,400);assert(hidden());
  move(470,400);assert(hidden());
  assert.equal(reads,1);
  rect={left:500,top:100,width:800,height:600};
  observers.at(-1).cb();
  move(450,400);assert(!hidden());
  assert.equal(reads,2);
  window.dispatchEvent(new Event('resize'));
  move(900,400);assert(hidden());
  assert.equal(reads,3);
});
