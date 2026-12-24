'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const path=require('node:path');

// Test the production form against inert DOM controls and a local action sink.
class Control extends EventTarget {
  children=[];
  parentElement={};
  classList=Object.assign(new Set(),{
    remove(name){this.delete(name);},
    toggle(name,on){if(on)this.add(name);else this.delete(name);}
  });
  constructor(text='',value='') {super();this.textContent=text;this.value=value;}
  append(...items){this.children.push(...items);}
  replaceChildren(...items){this.children=items;this.value=items[0]?.value??'';}
  focus(){document.activeElement=this;}
  setAttribute(){}
  querySelector(){return new Control();}
}

const peer={id:'a'.repeat(64),name:'测试 Mac',platform:'darwin'};
const requested={width:3520,height:1980,fps:120};
const fast={code:4,width:2560,height:1600,fps:120};
const large={code:7,width:3840,height:2160,fps:60};
const displayOptions={requested,alternatives:[fast,large]};
const login={id:'A',role:'viewer',phase:'login',peer,authentication:true,displayOptions};

async function form(t) {
  const {createUI}=await import('../src/renderer/ui.mjs');
  const html=readFileSync(path.join(__dirname,'../src/renderer/index.html'),'utf8');
  const controls=Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map(m=>[m[1],new Control()]));
  const get=id=>controls[id];
  const saved={document:global.document,window:global.window,Option:global.Option};
  t.after(()=>{
    render(null); // clear the original deadline timer
    for (const [k,v] of Object.entries(saved)) if(v===undefined) delete global[k]; else global[k]=v;
  });
  global.document=Object.assign(new EventTarget(),{getElementById:get,createElement:()=>new Control(),
    createElementNS:()=>new Control()});
  global.window=new EventTarget();
  global.Option=Control;
  const sent=[];
  const ui=createUI({openLogin:(...args)=>sent.push(args)});
  const render=(session,trusted=[peer])=>ui.render({platform:'darwin',name:'本机',nativeVideo:true,trusted,session});
  return {get,render,sent,select:get('login-display-choice'),box:get('login-display-options'),
    open:()=>get('open-login').onclick()};
}

test('late lock-screen alternatives preserve focus, the original mode and an explicit selection',async t=>{
  const {get,render,sent,select,box,open}=await form(t);
  render({...login,displayOptions:null});
  assert(box.hidden && select.disabled);
  get('cancel').focus();
  render(login);
  assert(!box.hidden && !select.disabled);
  assert.equal(document.activeElement,get('cancel'));
  assert.equal(select.value,'');
  assert.deepEqual(select.children.map(o=>o.value),['','4','7']);
  assert.match(select.children[0].textContent,/保留原设置.*3520 × 1980.*120 FPS/);
  select.focus();
  select.value='4';
  const before=select.children;
  render(structuredClone(login));
  assert.equal(before,select.children);
  assert.equal(document.activeElement,select);
  window.dispatchEvent(new Event('blur'));
  assert.equal(sent.length,0);
  render({...login,displayOptions:{requested,alternatives:[large,fast]}});
  assert.equal(select.value,'4');
  open();
  render(login);
  open();
  assert.deepEqual(sent,[['A',4]]);
  assert(select.disabled);
});

test('an expired, revoked, host, first-login or non-login state cannot reuse a stored option',async t=>{
  const {render,select,box,open,sent}=await form(t);
  render(login);select.value='4';
  render({...login,loginDeadlineMs:Date.now()-1});
  open();
  assert(select.disabled);
  render(login,[]);
  assert(box.hidden && select.disabled && !select.children.length);
  open();
  assert.deepEqual(sent,[]);
  for(const changes of [{role:'host'},{firstLogin:true},{authentication:false},
      {phase:'negotiating'},{phase:'streaming'},{phase:'handoff'},{displayOptions:undefined}]) {
    render(login);select.value='7';
    render({...login,...changes});
    assert(box.hidden && select.disabled && !select.children.length);
    render(login);
    assert.equal(select.value,'');
  }
  select.value='4';
  render({...login,id:'B'});
  assert.equal(select.value,'');
  open();
  assert.deepEqual(sent,[['B',null]]);
});

test('stale, missing and invalid alternatives cannot silently change resolution or raise FPS',async t=>{
  const {render,select,box,open,sent}=await form(t);
  render(login);select.value='7';
  render({...login,displayOptions:{requested,alternatives:[fast]}});
  assert.equal(select.value,'');
  for(const alternatives of [[],[null],[large,large],[{...fast,code:0}],[{...fast,code:11}],
      [{...fast,code:'4'}],[{...fast,width:0}],[{...fast,height:Infinity}],[{...fast,fps:90}],false]) {
    render({...login,displayOptions:{requested,alternatives}});
    assert(box.hidden && select.disabled);
  }
  const capped={...requested,fps:30};
  render({...login,displayOptions:{requested:capped,alternatives:[fast]}});
  assert(box.hidden && select.disabled);
  render({...login,displayOptions:{requested:capped,alternatives:[{...fast,fps:30}]}});
  assert(!box.hidden && !select.disabled);
  assert.match(select.children[1].textContent,/30 FPS$/);
  select.value='04';
  open();
  assert.deepEqual(sent,[['A',null]]);
});
