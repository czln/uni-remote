'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');

// Drive the production HUD without Electron, a screen or an input device.
class Element {
  children=[];
  dataset={};
  classList={toggle(){}};
  handlers={};
  writes=0;
  setAttribute(key,value) { this[key]=value; this.writes++; }
  append(...items) {this.children.push(...items);}
  replaceChildren(...items) {this.children=items;}
  addEventListener(type,fn) {this.handlers[type]=fn;}
  get textContent() {return this.text??this.children.map(c=>c.textContent).join('');}
  set textContent(value) {this.text=value;}
  find(id) {
    if (this.id===id) return this;
    for (const node of this.children) {
      const match=node.find(id);
      if (match) return match;
    }
  }
}

const resolution={width:2560,height:1600,fps:120};
const frame={...resolution,intervalMs:1000,transport:'metal',presentFps:119};
async function prepare(t) {
  const {createPerformancePanel}=await import('../src/renderer/performance.mjs');
  const hud=new Element(),saved=global.document;
  t.after(()=>{if (saved===undefined) delete global.document; else global.document=saved;});
  global.document={getElementById:key=>key==='perf-hud'?hud:null,
    createElement:()=>new Element(),createElementNS:()=>new Element()};
  const commands=[];
  const video={closest:()=>null,focus:opts=>{assert.equal(opts.preventScroll,true);commands.push('focus');}};
  const panel=createPerformancePanel({video,onSync:value=>commands.push(value),onResetInput:()=>commands.push('reset')});
  const button=hud.find('perf-vsync');
  const click=()=>button.handlers.click({stopPropagation(){}});
  const state=()=>button.dataset.displaySync;
  let n=0;
  const push=(displaySync,patch={},correction)=>panel.push(
    {...frame,elapsedMs:++n*1000,frames:n*119,displaySync,...patch},correction);
  assert.equal(button.hidden,true);
  panel.setTarget(resolution,true);
  panel.toggle(true);
  commands.length=0;
  return {hud,panel,button,commands,click,state,push};
}

test('the sync indicator reads the local Metal sample, keeps missing values unknown and skips identical DOM updates',async t=>{
  const {button,state,push}=await prepare(t);
  assert.equal(button.hidden,false);
  assert.equal(state(),'unknown');
  assert.match(button.textContent,/同步—$/);
  assert.match(button.title,/未提供/);
  push(false);
  assert.equal(state(),'off');
  assert.equal(button['aria-pressed'],'false');
  assert.match(button.textContent,/同步关$/);
  push(true);
  assert.equal(state(),'on');
  assert.equal(button['aria-pressed'],'true');
  assert.equal(button['aria-busy'],'false');
  assert.equal(button['aria-description'],button.title);
  assert.match(button.title,/采样.*开启.*本次会话.*近 10 秒/);
  const writes=button.writes;
  push(true);
  assert.equal(button.writes,writes);
  for (const missing of [undefined,null,0,1,'false','true',{},NaN]) {
    push(missing);
    assert.equal(state(),'unknown');
    assert.equal(button['aria-busy'],'false');
    assert.match(button.textContent,/同步—$/);
  }
});

test('a delayed in-flight sample cannot acknowledge or undo a request before the following sample',async t=>{
  const {panel,button,commands,click,state,push}=await prepare(t);
  push(false);
  click();
  assert.deepEqual(commands,['reset',true,'focus']);
  assert.equal(button['aria-pressed'],'true');
  assert.equal(button['aria-busy'],'true');
  assert.equal(state(),'pending');
  assert.match(button.textContent,/同步…$/);
  assert.match(button.title,/已请求开启.*等待/);
  push(false,{}, {...frame,displaySync:true,hostSampleId:1,elapsedMs:1000});
  panel.setFormat(resolution);
  assert.equal(state(),'pending');
  assert.equal(button['aria-pressed'],'true');
  push(true);
  assert.equal(state(),'on');
  assert.match(button.textContent,/同步开$/);
  assert.equal(button['aria-busy'],'false');
  click();
  assert.equal(state(),'pending');
  push(true);
  push(true); // the attempted change was not applied
  assert.equal(state(),'on');
  assert.equal(button['aria-pressed'],'true');
  click();
  assert.deepEqual(commands.slice(-3),['reset',false,'focus']);
});

test('rapid toggles alternate intent and do not consume an old matching sample as confirmation',async t=>{
  const {panel,button,commands,click,state,push}=await prepare(t);
  push(false);
  click();click();
  assert.deepEqual(commands,['reset',true,'focus','reset',false,'focus']);
  assert.match(button.title,/已请求关闭/);
  push(false);
  assert.equal(state(),'pending');
  click();
  push(false);
  panel.hide();
  click();
  assert.deepEqual(commands.slice(-3),['reset',true,'focus']);
  push(true);
  panel.toggle(true);
  assert.equal(state(),'on');
  assert.equal(button['aria-pressed'],'true');
  assert.equal(commands.filter(c=>typeof c==='boolean').length,3);
});

test('missing readback is not confirmation and does not disable the legacy toggle',async t=>{
  const {commands,click,state,push}=await prepare(t);
  click();
  push();
  push();
  assert.equal(state(),'unknown');
  click();
  assert.deepEqual(commands,['reset',true,'focus','reset',false,'focus']);
  push();
  push(false);
  assert.equal(state(),'off');
});

test('disconnect, authentication and compatible sessions clear or hide readback and block hidden commands',async t=>{
  const {hud,panel,button,commands,click,state,push}=await prepare(t);
  push(true);
  click();
  panel.reset();
  assert.equal(button.hidden,true);
  assert.equal(button['aria-busy'],'false');
  assert.equal(button['aria-pressed'],'false');
  assert.equal(state(),'unknown');
  panel.toggle(true);
  push(true);
  click();
  assert.equal(button.hidden,true);
  hud.inert=true;
  panel.setTarget(resolution,true);
  push(true);
  click();
  assert.equal(button.hidden,true);
  hud.inert=false;
  panel.setTarget(resolution,true);
  assert.equal(state(),'unknown');
  push(true,{authentication:true});
  assert.equal(button.hidden,true);
  click();
  push(true,{transport:'webrtc'});
  assert.equal(button.hidden,true);
  click();
  panel.setTarget(resolution,false);
  push(true);
  click();
  assert.equal(button.hidden,true);
  assert.equal(state(),'unknown');
  assert.deepEqual(commands.filter(c=>typeof c==='boolean'),[false]);
  panel.reset();
  panel.setTarget(resolution,true);
  panel.toggle(true);
  push(true); // a fresh session has no pending request
  assert.equal(state(),'on');
});
