'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const path=require('node:path');

// DOM and command sink only. Discovery, profiles, IPC and input are never opened.
class Control extends EventTarget {
  children=[];
  parentElement={};
  attributes={};
  classList=Object.assign(new Set(),{
    remove(name){this.delete(name);},
    toggle(name,on){if(on)this.add(name);else this.delete(name);}
  });
  constructor(text='',value='') {super();this.textContent=text;this.value=value;}
  append(...items){this.children.push(...items);}
  replaceChildren(...items){this.children=items;this.value=items[0]?.value??'';}
  focus(){document.activeElement=this;}
  setAttribute(name,value){this.attributes[name]=value;}
  querySelector(){return new Control();}
  showModal(){this.open=true;}
  close(){this.open=false;}
}
const peer={id:'a'.repeat(64),name:'测试设备',platform:'darwin',host:'192.0.2.1',port:49762};
const other={...peer,id:'b'.repeat(64),host:'192.0.2.2'};

async function setup(t) {
  const {createUI}=await import('../src/renderer/ui.mjs');
  const html=readFileSync(path.resolve(__dirname,'../src/renderer/index.html'),'utf8');
  const nodes=Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map(m=>[m[1],new Control()]));
  const get=id=>nodes[id];
  const saved={document:global.document,window:global.window,Option:global.Option};
  t.after(()=>{
    for (const [k,v] of Object.entries(saved)) if(v===undefined) delete global[k]; else global[k]=v;
  });
  global.document=Object.assign(new EventTarget(),{
    getElementById:get,hasFocus:()=>true,createElement:()=>new Control(),createElementNS:()=>new Control()});
  global.window=new EventTarget();
  global.Option=Control;
  get('resolution').value='3840x2160';
  get('fps').value='60';
  get('display-virtual').checked=true;
  get('local-cursor').checked=true;
  const calls=[];
  const ui=createUI(new Proxy({},{get:(_,key)=>(...args)=>calls.push([key,...args])}));
  // Include stale startup and hosting fields even in restricted mode to
  // ensure the UI cannot depend on the main process omitting them.
  const render=(changes={})=>ui.render({
    viewerProfile:true,platform:'darwin',nativeVideo:true,name:'测试主控',
    enabled:true,addresses:['192.0.2.10'],port:peer.port,trusted:[peer],devices:[peer,other],
    permissions:{screen:false,input:false},loginItem:{available:true,enabled:true},
    firstLogin:{installed:true,eligible:true,enabledPeer:null},session:null,...changes
  });
  const click=id=>get(id).onclick({isTrusted:true,currentTarget:get(id)});
  const manual=host=>{get('host').value=host;get('manual').onsubmit({preventDefault(){}});};
  const device=i=>get('devices').children[i].children.at(-1);
  const trusted=()=>get('trusted').children[0].children.at(-1);
  return {html,get,render,calls,click,manual,device,trusted};
}

test('viewer-only mode hides and disables every host setting, including stale permission controls',async t=>{
  const {html,get,render,calls,click,trusted}=await setup(t);
  render();
  assert.match(html,/id="viewer-profile"[\s\S]*仅作主控[\s\S]*「连接」→「返回默认资料」/);
  assert.equal(get('viewer-profile').hidden,false);
  click('manage');
  assert(get('trust').open && !get('trust-readonly').hidden);
  assert.equal(get('trust-title').textContent,'已记住的设备');
  assert.equal(get('trust-count').textContent,1);
  assert.equal(get('addresses').children.length,0);
  assert.equal(get('allow').attributes['aria-checked'],'false');
  assert.equal(trusted().onclick,undefined);
  assert.equal(trusted().children[0].textContent,peer.name);
  for (const id of ['addresses','access','permissions','permission-tip','login-item-row','first-login-row',
    'startup-probe','first-login-missing','trust-hint']) assert(get(id).hidden,id);
  get('first-login-peer').value=peer.id;
  get('first-login-peer').onchange();
  assert(get('first-login-peer').disabled);
  for (const id of ['allow','permit-input','permit-screen','login-item','first-permissions',
    'first-login-revoke','first-login-grant']) {
    assert(get(id).disabled,id);
    click(id);
  }
  render({firstLogin:{installed:true,enabledPeer:peer.id}});
  click('first-login-revoke');
  assert(get('first-login-row').hidden && get('first-login-revoke').disabled);
  click('trust-close');
  assert(!get('trust').open);
  assert.deepEqual(calls,[]);
});

test('remembered discovery entries and manual IP keep quality controls, known unpaired hosts have no action',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {get,render,calls,click,manual,device}=await setup(t);
  render();
  assert.equal(get('display-mode-row').hidden,false);
  assert.equal(device(1).textContent,'未记住');
  assert.equal(device(1).onclick,undefined);
  manual(other.host+':'+other.port);
  assert.deepEqual(calls,[]);
  assert.match(get('notice').textContent,/不在当前资料的信任列表中/);
  click('dismiss');
  device(0).onclick();
  manual(peer.host);
  manual('192.0.2.3:5555'); // No beacon. TLS must check the pin.
  const quality={width:3840,height:2160,fps:60,virtual:true,cursorMode:'local'};
  assert.deepEqual(calls,[
    ['connect',peer.host,peer.port,quality],['connect',peer.host,peer.port,quality],
    ['connect','192.0.2.3',5555,quality]
  ]);
  click('refresh');
  assert.deepEqual(calls.at(-1),['refresh']);
  t.mock.timers.tick(700);
  assert(!get('refresh').classList.has('busy'));
});

test('a changed trust list invalidates device actions already detached from the DOM',async t=>{
  const {render,calls,device}=await setup(t);
  render();
  const stale=device(0);
  render({trusted:[other]});
  assert.equal(device(0).onclick,undefined);
  stale.onclick();
  const oldAddress=device(1);
  render({trusted:[other],devices:[{...other,host:'192.0.2.9'}]});
  oldAddress.onclick();
  assert.deepEqual(calls,[]);
  device(0).onclick();
  assert.equal(calls[0][1],'192.0.2.9');
});

test('a conflicting discovery address or empty trust list cannot be used to initiate pairing',async t=>{
  const {render,get,manual,calls,device,click}=await setup(t);
  render({devices:[peer,{...other,host:peer.host}],trusted:[peer,other]});
  assert.equal(device(0).textContent,'地址冲突');
  assert.equal(device(1).onclick,undefined);
  manual(peer.host);
  assert.match(get('notice').textContent,/多台设备/);
  click('dismiss');
  render({trusted:[]});
  assert(get('connect').disabled);
  manual('192.0.2.5');
  click('dismiss');
  assert.deepEqual(calls,[]);
  render({viewerProfile:false,trusted:[]});
  assert(!get('connect').disabled);
});

test('switching profiles clears a settings dialog and stale controls, normal access returns on the default',async t=>{
  const {get,render,calls,click,device,trusted}=await setup(t);
  render({viewerProfile:'true'});
  assert(get('viewer-profile').hidden);
  click('manage');
  get('login-item').focus();
  const oldForget=trusted(),oldButton=device(1);
  render();
  assert.equal(get('trust').open,false);
  assert.equal(document.activeElement,get('host'));
  oldForget.onclick();oldButton.onclick();
  assert.deepEqual(calls,[]);
  render({viewerProfile:undefined});
  assert(get('viewer-profile').hidden && get('trust-readonly').hidden);
  for (const id of ['access','permissions','addresses','trust-hint','login-item-row','first-login-row'])
    assert.equal(get(id).hidden,false,id);
  assert.equal(get('addresses').children.length,1);
  assert.equal(get('manage-label').textContent,'信任与启动');
  click('manage');
  click('login-item');trusted().onclick();
  assert.deepEqual(calls,[['setLoginItem',false],['forget',peer.id]]);
  assert.equal(typeof device(1).onclick,'function');
});

test('restricted state never offers a new pairing or code, but keeps login consent and disconnect',async t=>{
  const {get,render,calls,click}=await setup(t);
  const session={role:'viewer',id:'test',peer,host:peer.host};
  for (const phase of ['pairing','waiting']) {
    render({session:{...session,phase,code:'12345678'}});
    assert(get('verify').hidden && get('approve').hidden && get('approve').disabled && get('remember').disabled);
    assert.equal(get('code').textContent,'');
    click('approve');
  }
  assert.deepEqual(calls,[]);
  render({session:{...session,phase:'login',authentication:true}});
  assert(!get('open-login').hidden);
  click('open-login');
  render({session:{...session,phase:'streaming',authentication:true}});
  assert(get('session-metrics').hidden && get('perf-toggle').disabled);
  click('end');
  assert.deepEqual(calls,[['openLogin',session.id,null],['stop']]);
  render({viewerProfile:false,session:{...session,phase:'pairing',code:'12345678'}});
  assert(!get('verify').hidden && !get('remember').disabled && !get('approve').disabled);
  click('approve');
  assert.deepEqual(calls.at(-1),['approve',false]);
});
