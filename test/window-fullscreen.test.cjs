'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {installFullscreen,fullscreenMenu}=require('../src/main/window-fullscreen.cjs');

function setup(initial=false) {
  const state={session:null}, emitted=[],requests=[];
  const win=Object.assign(new EventEmitter(),{
    current:initial,destroyed:false,
    isFullScreen(){return this.current;},
    setFullScreen(value){requests.push(value);},
    isDestroyed(){return this.destroyed;},
    commit(value){
      this.current=value;
      this.emit(value?'enter-full-screen':'leave-full-screen');
    }
  });
  const request=installFullscreen({win,state,changed:()=>emitted.push(state.fullscreen)});
  return {state,win,request,requests,emitted};
}

test('the green button and macOS menu update the home window without a connection',()=>{
  const {win,state,request,requests,emitted}=setup();
  assert.equal(state.fullscreen,false);
  win.commit(true);
  win.emit('focus');
  assert.equal(state.fullscreen,true);
  request(false);
  assert.deepEqual(requests,[false]);
  assert.equal(state.fullscreen,true,'the native transition has not finished yet');
  win.commit(false);
  request(false);
  assert.deepEqual(requests,[false],'a delayed exit never re-enters');
  assert.deepEqual(emitted,[true,false]);
  assert.equal(state.session,null);
});

test('restored windows and a missed native transition synchronize on focus',()=>{
  const {state,win,emitted}=setup(true);
  assert.equal(state.fullscreen,true);
  win.current=false;win.emit('focus');
  assert.equal(state.fullscreen,false);
  win.emit('focus');
  assert.deepEqual(emitted,[false]);
});

test('stale, malformed, pairing and host commands cannot change a window',()=>{
  const {state,request,requests}=setup(true);
  for (const value of [null,undefined,1,'false',{}]) request(value);
  request(false,'old');
  state.session={role:'host',phase:'streaming',id:'same'};
  request(false,'same');
  state.session={role:'viewer',phase:'pairing',id:'same'};
  request(false,'same');
  state.session.phase='streaming';
  request(false);
  request(false,'previous');
  assert.deepEqual(requests,[]);
  request(false,'same');
  assert.deepEqual(requests,[false]);
});

test('viewer transitions and login preview leave session ownership unchanged',()=>{
  const {state,request,win,requests}=setup();
  const session=Object.freeze({role:'viewer',phase:'streaming',authentication:true,id:'login'});
  state.session=session;
  request(true,session.id);
  win.commit(true);
  request(false,session.id);
  win.commit(false);
  assert.deepEqual(requests,[true,false]);
  assert.equal(state.session,session);
  win.destroyed=true;win.emit('closed');
  request(true,session.id);
  assert.deepEqual(win.eventNames(),[]);
  assert.deepEqual(requests,[true,false]);
});

test('macOS exposes only the native full screen action under Display',()=>{
  const menu=fullscreenMenu();
  assert.deepEqual(menu.submenu,[{role:'togglefullscreen',accelerator:'Control+Command+F'}]);
});
