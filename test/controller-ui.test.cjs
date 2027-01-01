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

async function setup(t,actions={},localStorage) {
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
  global.window.localStorage=localStorage;
  global.Option=Control;
  get('resolution').value='2560x1600';
  get('fps').value='60';
  get('display-virtual').checked=true;
  get('local-cursor').checked=true;
  const calls=[];
  const ui=createUI(new Proxy(actions,{get:(target,key)=>target[key]??((...args)=>calls.push([key,...args]))}));
  // Include stale startup and hosting fields even in restricted mode to
  // ensure the UI cannot depend on the main process omitting them.
  const render=(changes={})=>ui.render({
    viewerProfile:true,platform:'darwin',nativeVideo:true,name:'测试主控',
    enabled:true,addresses:['192.0.2.10'],port:peer.port,trusted:[peer],devices:[peer,other],
    permissions:{screen:false,input:false},loginItem:{available:true,enabled:true},
    firstLogin:{installed:true,enabled:true,eligible:true,enabledPeer:null},session:null,...changes
  });
  const click=id=>get(id).onclick({isTrusted:true,currentTarget:get(id)});
  const manual=host=>{get('host').value=host;get('manual').onsubmit({preventDefault(){}});};
  const device=i=>get('devices').children[i].children.at(-1);
  const trusted=()=>get('trusted').children[0].children.at(-1);
  return {html,get,render,calls,click,manual,device,trusted};
}

test('remote sign-in starts off, only an intentional local action can request Installer',async t=>{
  const {get,render,calls,click}=await setup(t);
  const off={installed:false,enabled:false,canEnable:true,eligible:false,enabledPeers:[]};
  const host={viewerProfile:false,standardProfile:true,firstLogin:off};
  render(host);
  const mode=get('first-login-mode'),remove=get('first-login-remove');
  assert.equal(mode.attributes['aria-checked'],'false');
  assert(!mode.disabled && remove.hidden && get('first-login-choice').hidden);
  click('first-login-mode');
  click('manage');
  mode.onclick({isTrusted:false,currentTarget:mode});
  document.hasFocus=()=>false;
  click('first-login-mode');
  document.hasFocus=()=>true;
  assert.deepEqual(calls,[]);
  click('first-login-mode');
  assert.deepEqual(calls,[['firstLoginMode','enable']]);
  assert.equal(mode.attributes['aria-checked'],'false');
  render({...host,firstLogin:{...off,busy:true}});
  assert(mode.disabled && get('login-item').disabled);
  click('first-login-mode');
  assert.equal(calls.length,1);
  render({...host,firstLogin:{...off,enabled:true,installed:true,canEnable:false,eligible:true}});
  assert(!mode.disabled && !get('first-login-choice').hidden && get('first-login-grant').disabled);
  assert.equal(mode.attributes['aria-checked'],'true');
  click('first-login-mode');
  render({...host,firstLogin:{...off,installed:true,canRemove:true}});
  assert(!remove.hidden && !remove.disabled);
  assert.equal(mode.attributes['aria-checked'],'false');
  click('first-login-remove');
  assert.deepEqual(calls,[['firstLoginMode','enable'],['firstLoginMode','disable'],['firstLoginMode','remove']]);
  for(const changes of [{platform:'win32'},{standardProfile:false},{viewerProfile:true}]) {
    render({...host,...changes});
    assert(get('first-login-row').hidden && mode.disabled && remove.disabled);
    click('first-login-mode');click('first-login-remove');
    assert.equal(calls.length,3);
  }
});

test('one Mac permission panel keeps first sign-in grants explicit and independently revocable',async t=>{
  const {get,render,calls,click}=await setup(t);
  const host={viewerProfile:false,standardProfile:true,permissions:{screen:true,input:true}};
  render(host);
  click('manage');
  assert.equal(get('first-permissions'),undefined);
  assert(!get('permissions').hidden && !get('first-login-row').hidden);
  assert(get('first-login-grant').disabled);
  assert.deepEqual(calls,[]);
  const select=get('first-login-peer');
  select.value=peer.id;
  select.onchange();
  assert(!get('first-login-grant').disabled);
  click('first-login-grant');
  assert.deepEqual(calls,[['firstLogin',peer.id]]);
  // Losing access after a grant must disable new grants but allow removal.
  render({...host,permissions:{screen:false,input:false},trusted:[peer,other],
    firstLogin:{installed:true,enabled:true,eligible:false,enabledPeer:peer.id,enabledPeers:[peer.id]}});
  assert(select.disabled && get('first-login-grant').disabled);
  assert(!get('first-login-revoke').disabled);
  click('first-login-grant');
  click('first-login-revoke');
  assert.deepEqual(calls,[['firstLogin',peer.id],['revokeFirstLogin',peer.id]]);
  render({...host,firstLogin:null});
  assert(get('first-login-row').hidden);
});

test('latest frame persists across windows and applies to both connection paths at 60 and 120 FPS',async t=>{
  const data=new Map();
  const storage={getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v)};
  const {get,render,manual,calls,device}=await setup(t,{},storage);
  render();
  const box=get('latest-frame');
  assert.equal(box.checked,false);
  assert.equal(box.disabled,false);
  box.checked=true;
  box.onchange();
  render();
  manual(peer.host);
  assert.equal(calls[0][3].latestFrame,true);
  get('fps').value='30';get('fps').onchange();
  assert(box.disabled && !box.checked);
  manual(peer.host);
  assert(!('latestFrame' in calls[1][3]));
  get('fps').value='120';get('fps').onchange();
  assert(!box.disabled && box.checked);
  get('display-virtual').checked=false;
  device(0).onclick();
  assert.deepEqual(calls[2][3],{width:2560,height:1600,fps:120,cursorMode:'local',latestFrame:true});
  render({nativeVideo:false});
  assert.equal(box.disabled,true);
  assert.equal(get('connect').disabled,true);
  manual(peer.host);
  assert.equal(calls.length,3);
  assert.match(get('connect-error').textContent,/缺少原生视频组件/);
  render({nativeVideo:true});
  assert.equal(get('connect-error').textContent,'');
  assert.equal(box.checked,true);
  const next=await setup(t,{},storage);
  next.render();
  const restored=next.get('latest-frame');
  assert(restored.checked);
  restored.checked=false;
  restored.onchange();
  next.manual(peer.host);
  assert(!('latestFrame' in next.calls[0][3]));
  const last=await setup(t,{},storage);
  last.render();
  assert.equal(last.get('latest-frame').checked,false);
});

test('unavailable storage keeps the preference usable in memory with a visible warning',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const denied=()=>{throw Error('denied');};
  const {get,render,manual,calls}=await setup(t,{},{getItem:denied,setItem:denied});
  render();
  assert(!get('latest-frame').checked);
  get('latest-frame').checked=true;
  get('latest-frame').onchange();
  assert.match(get('notice').textContent,/无法保存最新帧策略/);
  render();
  manual(peer.host);
  assert.equal(calls[0][3].latestFrame,true);
});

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
    'startup-probe','trust-hint']) assert(get(id).hidden,id);
  get('first-login-peer').value=peer.id;
  get('first-login-peer').onchange();
  assert(get('first-login-peer').disabled);
  for (const id of ['allow','permit-input','permit-screen','login-item',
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
  assert.match(get('connect-error').textContent,/不在当前资料的信任列表中/);
  assert.equal(get('toast').hidden,true);
  device(0).onclick();
  manual(peer.host);
  manual('192.0.2.3:5555'); // No beacon. TLS must check the pin.
  const quality={width:2560,height:1600,fps:60,virtual:true,virtualExclusive:true,cursorMode:'local'};
  assert.deepEqual(calls,[
    ['connect',peer.host,peer.port,quality],['connect',peer.host,peer.port,quality],
    ['connect','192.0.2.3',5555,quality]
  ]);
  click('refresh');
  assert.deepEqual(calls.at(-1),['refresh']);
  t.mock.timers.tick(700);
  assert(!get('refresh').classList.has('busy'));
});

test('a manual retry after a headless review timeout keeps the requested desktop and subsequent edits',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {get,render,calls,manual}=await setup(t);
  get('display-virtual').checked=false;
  get('resolution').value='2560x1600';
  get('fps').value='30';
  const reviewTarget=peer.host+':'+peer.port;
  render({reviewTarget});
  assert.deepEqual(calls,[]);
  assert.equal(get('host').value,reviewTarget);
  render({reviewTarget,error:'登录确认已超时'});
  manual(get('host').value);
  assert.deepEqual(calls,[['connect',peer.host,peer.port,
    {width:3840,height:2160,fps:60,virtual:true,virtualExclusive:true,cursorMode:'local'}]]);
  get('host').value='192.0.2.9';
  get('resolution').value='1920x1080';
  get('display-virtual').checked=false;
  render({reviewTarget});
  assert.equal(get('host').value,'192.0.2.9');
  assert.equal(get('resolution').value,'1920x1080');
  assert.equal(get('display-virtual').checked,false);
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
  const {render,get,manual,calls,device}=await setup(t);
  render({devices:[peer,{...other,host:peer.host}],trusted:[peer,other]});
  assert.equal(device(0).textContent,'地址冲突');
  assert.equal(device(1).onclick,undefined);
  manual(peer.host);
  assert.match(get('connect-error').textContent,/多台设备/);
  render({trusted:[]});
  assert(get('connect').disabled);
  manual('192.0.2.5');
  assert.match(get('connect-error').textContent,/不在当前资料的信任列表中/);
  assert.deepEqual(calls,[]);
  render({viewerProfile:false,trusted:[]});
  assert(!get('connect').disabled);
});

test('local addresses on every interface are rejected before IPC regardless of port or profile',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {get,html,render,manual,calls}=await setup(t);
  const feedback=get('connect-error'),input=get('host');
  assert.match(html,/id="host"[^>]*aria-describedby="connect-error"/);
  assert.match(html,/id="connect-error" role="alert" aria-atomic="true"/);
  for(const viewerProfile of [false,true]) {
    render({viewerProfile,addresses:['192.0.2.10','192.0.2.11']});
    for(const target of ['192.0.2.10','192.0.2.10:49762',' 192.0.2.11:60000 ']) {
      manual(target);
      assert.equal(document.activeElement,input);
      assert.equal(input.attributes['aria-invalid'],'true');
      assert.equal(get('toast').hidden,true);
      t.mock.timers.tick(12000);
      assert.match(feedback.textContent,/本机地址.*另一台电脑/);
      assert(!feedback.textContent.includes(target.trim()));
      input.dispatchEvent(new Event('input'));
      assert.equal(feedback.textContent,'');
      assert.equal(input.attributes['aria-invalid'],'false');
    }
    for (const target of ['','  ','192.0.2.1:9','192.0.2.999']) {
      manual(target);
      assert.match(feedback.textContent,/IPv4/);
    }
  }
  assert.deepEqual(calls,[]);
  manual(peer.host);
  assert.equal(feedback.textContent,'');
  assert.deepEqual(calls[0].slice(0,3),['connect',peer.host,peer.port]);
});

test('dial errors persist for repeat submissions but clear on editing, switching profiles and starting a session',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {get,render,manual,device}=await setup(t);
  const feedback=get('connect-error'),input=get('host');
  const error='请检查本地网络权限。';
  render();
  for (const submit of [()=>manual(peer.host),()=>manual(peer.host),()=>device(0).onclick()]) {
    submit();
    assert.equal(feedback.textContent,'');
    render({error});
    t.mock.timers.tick(7000);
    assert.equal(feedback.textContent,error);
    assert.equal(input.attributes['aria-invalid'],'false');
    assert.equal(get('toast').hidden,true);
  }
  input.dispatchEvent(new Event('input'));
  render({error});
  assert.equal(feedback.textContent,'');
  manual(peer.host);
  const session={role:'viewer',id:'test',phase:'connecting',peer,host:peer.host};
  render({session});
  render({error:'无法连接或安全连接已中断'});
  assert.match(feedback.textContent,/保持清醒/);
  assert(get('toast').hidden);
  render({session});
  assert.equal(feedback.textContent,'');
  manual('192.0.2.10');
  assert.equal(feedback.textContent,'');
  render({error});
  assert.equal(feedback.textContent,error);
  render({viewerProfile:false});
  assert.equal(feedback.textContent,'');
  render({viewerProfile:false,error:'无法开启接入'});
  assert.equal(get('notice').textContent,'无法开启接入');
  assert.equal(get('toast').hidden,false);
  assert.equal(feedback.textContent,'');
});

test('an interface address never promises reachability, a confirmed denial replaces stale devices until reset',async t=>{
  const {get,render,manual,html}=await setup(t);
  assert.match(html,/id="lan" role="status"/);
  render({devices:[]});
  assert.equal(get('lan-status').textContent,'已获取局域网地址');
  assert.match(get('empty-title').textContent,/正在寻找/);
  manual(peer.host);
  render({localNetworkDenied:true,error:'无法连接或安全连接已中断'});
  assert.equal(get('lan-status').textContent,'本地网络访问受限');
  assert(get('lan').classList.has('restricted') && !get('lan').classList.has('online'));
  assert(get('empty').classList.has('restricted') && !get('empty').hidden);
  assert.match(get('empty-title').textContent,/允许 Uni Remote 访问本地网络/);
  assert.match(get('empty-desc').textContent,/这台电脑.*系统设置.*本地网络.*Uni Remote.*刷新/);
  assert.doesNotMatch(get('connect-error').textContent,/保持清醒|允许被控/);
  assert.equal(get('device-count').textContent,0);
  assert(get('devices').hidden && !get('devices').children.length);
  assert(!get('connect').disabled);
  render({localNetworkDenied:false});
  assert.equal(get('connect-error').textContent,'');
  assert(!get('lan').classList.has('restricted') && get('lan').classList.has('online'));
  assert(!get('empty').classList.has('restricted') && get('empty').hidden);
  assert.equal(get('devices').children.length,2);
  render({addresses:[],devices:[],localNetworkDenied:'true'});
  assert.equal(get('lan-status').textContent,'未连接局域网');
  assert.equal(get('empty-title').textContent,'请先连接局域网');
});

test('retry after a denial still gets inline feedback if the new connection fails',async t=>{
  const {get,render,manual}=await setup(t);
  render({viewerProfile:false,localNetworkDenied:true});
  assert.equal(get('addresses').children.length,1);
  manual(peer.host);
  render({viewerProfile:false,localNetworkDenied:false});
  render({viewerProfile:false,error:'请检查网络。'});
  assert.equal(get('connect-error').textContent,'请检查网络。');
  assert(get('toast').hidden);
});

test('a rejected command cannot expose internal errors or overwrite a newer attempt',async t=>{
  const failures=[];
  const {get,render,manual}=await setup(t,{connect:()=>new Promise((_,reject)=>failures.push(reject))});
  render();
  manual(peer.host);
  manual(peer.host);
  failures[0](Error('private'));
  await Promise.resolve();
  assert.equal(get('connect-error').textContent,'');
  failures[1](Error('private'));
  await Promise.resolve();
  assert.match(get('connect-error').textContent,/未能发起连接/);
  assert.doesNotMatch(get('connect-error').textContent,/private/);
  assert(get('toast').hidden);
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

test('the headless trial can pause without enabling input or changing login controls',async t=>{
  const {render,get}=await setup(t);
  const offered={enabled:false,flashAvailable:true,reviewTarget:peer.host+':'+peer.port};
  render(offered);
  assert.equal(get('flash-lab').hidden,false);
  assert.equal(get('flash-start').disabled,false);
  const session={role:'viewer',id:'v',phase:'streaming',peer,host:peer.host,
    video:{width:3840,height:2160,fps:120,virtual:true}};
  const trial={trial:4,total:24,phase:2,fps:120};
  render({...offered,session:{...session,trial}});
  assert.match(get('flash-progress').textContent,/4\/24.*拖动.*120/);
  assert.equal(get('flash-progress').hidden,false);
  assert.equal(get('remote-video').inert,true);
  render({...offered,session:{...session,trial:{...trial,paused:true}}});
  assert.match(get('flash-progress').textContent,/暂停/);
  assert.equal(get('remote-video').inert,true);
  render({...offered,session:{...session,trial,authentication:true}});
  assert.equal(get('flash-progress').hidden,true);
  assert.equal(get('remote-video').inert,true);
  render({...offered,session});
  assert.equal(get('flash-progress').hidden,true);
  assert.equal(get('remote-video').inert,false);
  render({enabled:false});
  assert.equal(get('flash-lab').hidden,true);
});

test('the home exit button follows actual fullscreen state in both controller profiles',async t=>{
  const {get,render,click,calls}=await setup(t);
  const exit='home-exit-fullscreen';
  for (const viewerProfile of [true,false]) {
    render({viewerProfile,fullscreen:false});
    assert.equal(get(exit).hidden,true);
    render({viewerProfile,fullscreen:true});
    assert.equal(get(exit).hidden,false);
    click(exit);
    render({viewerProfile,fullscreen:false});
    assert.equal(get(exit).hidden,true);
  }
  assert.deepEqual(calls,[['fullscreen',false],['fullscreen',false]]);
});

test('only an unmodified Escape on the fullscreen home page exits fullscreen',async t=>{
  const {get,render,click,calls}=await setup(t);
  function escape(modifiers={}) {
    const event=Object.assign(new Event('keydown',{cancelable:true}),
      {key:'Escape',code:'Escape',...modifiers});
    document.dispatchEvent(event);
    return event.defaultPrevented;
  }
  render({fullscreen:false});
  assert(!escape());
  render({fullscreen:true});
  for (const key of ['altKey','ctrlKey','metaKey','shiftKey','isComposing','repeat'])
    assert(!escape({[key]:true}),key);
  click('manage');
  assert(get('trust').open);
  assert(!escape());
  click('trust-close');
  for (const mode of [{phase:'connecting'},{phase:'streaming'},
    {phase:'login',authentication:true},{phase:'streaming',authentication:true,loginControl:true}]) {
    render({fullscreen:true,session:{role:'viewer',id:'remote',peer,host:peer.host,...mode}});
    assert.equal(get('home-exit-fullscreen').hidden,true);
    assert(!escape());
  }
  assert.deepEqual(calls,[]);
  render({fullscreen:true,session:null});
  assert.equal(get('home-exit-fullscreen').hidden,false);
  escape();
  assert.deepEqual(calls,[['fullscreen',false]]);
});

test('the viewer fullscreen action requests an explicit destination and updates its accessible name',async t=>{
  const {render,get,click,calls}=await setup(t);
  const session={role:'viewer',id:'remote',phase:'streaming',peer,host:peer.host};
  render({session,fullscreen:false});
  assert.equal(get('fullscreen').attributes['aria-label'],'进入全屏');
  click('fullscreen');
  render({session,fullscreen:true});
  assert.equal(get('fullscreen').attributes['aria-label'],'退出全屏');
  click('fullscreen');
  assert.deepEqual(calls,[['fullscreen',true],['fullscreen',false]]);
});

test('F11 toggles only the idle Windows home page, leaving remote function keys alone',async t=>{
  const {render,calls}=await setup(t);
  const f11=()=>document.dispatchEvent(Object.assign(new Event('keydown',{cancelable:true}),{key:'F11'}));
  render({fullscreen:false,platform:'darwin'});
  assert(f11());
  render({fullscreen:false,platform:'win32'});
  assert(!f11());
  render({fullscreen:true,platform:'win32'});
  assert(!f11());
  render({fullscreen:true,platform:'win32',session:{role:'viewer',id:'s',peer,phase:'streaming'}});
  assert(f11());
  assert.deepEqual(calls,[['fullscreen',true],['fullscreen',false]]);
});

test('resolution selector exposes only standard presets without device-specific 3024x1964',async t=>{
  const {html}=await setup(t);
  const select=html.match(/<select id="resolution"[\s\S]*?<\/select>/);
  assert(select);
  const values=[...select[0].matchAll(/<option[^>]*value="([^"]+)"/g)].map(m=>m[1]);
  assert.deepEqual(values,['1920x1080','2560x1600','3520x1980','3840x2160']);
});

const retina={low:{width:1512,height:948},high:{width:3024,height:1898}};
const hdMonitor={low:null,high:{width:1920,height:1080}};
const resKey='uni-remote.resolution';

test('native tiers track the monitor and locale without erasing a saved low preference',async t=>{
  const data=new Map([[resKey,'untrusted-value']]);
  const storage={getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v)};
  const {render,get,manual,calls}=await setup(t,{},storage);
  const select=get('resolution');
  render({controllerDisplay:retina,locale:'zh-CN'});
  assert.equal(select.value,'native-high');
  assert.deepEqual(select.children.map(g=>g.label),['本机匹配','标准预设']);
  assert.deepEqual(select.children[0].children.map(o=>[o.value,o.textContent]),[
    ['native-low','本机低档 · 1512 × 948'],['native-high','本机高档 · 3024 × 1898']]);
  assert.deepEqual(select.children[1].children.map(o=>o.value),['1920x1080','2560x1600','3520x1980','3840x2160']);
  assert.deepEqual(select.children[1].children.slice(2).map(o=>o.id),['res-near4k','res-4k']);
  const connect=(w,h)=>{
    manual(peer.host);
    const {width,height}=calls.filter(([name])=>name==='connect').at(-1)[3];
    assert.deepEqual([width,height],[w,h]);
  };
  connect(3024,1898);
  select.value='native-low';
  select.onchange();
  connect(1512,948);
  get('lang-mode').value='en';
  get('lang-mode').onchange();
  assert.deepEqual(select.children.map(g=>g.label),['This Display','Standard']);
  assert.equal(select.children[0].children[0].textContent,'Native Low · 1512 × 948');
  assert.equal(select.value,'native-low');
  render({controllerDisplay:hdMonitor,locale:'en'});
  assert.equal(select.value,'native-high');
  assert.equal(select.children[0].children.length,1);
  assert.equal(select.children[0].children[0].textContent,'Native · 1920 × 1080');
  connect(1920,1080);
  render({controllerDisplay:null});
  assert.equal(select.value,'2560x1600');
  connect(2560,1600);
  assert.equal(data.get(resKey),'native-low');
  render({controllerDisplay:retina});
  assert.equal(select.value,'native-low');
  const next=await setup(t,{},storage);
  next.render({controllerDisplay:retina});
  assert.equal(next.get('resolution').value,'native-low');
  next.get('resolution').value='native-high';
  next.get('resolution').onchange();
  assert.equal(data.get(resKey),'native-high');
  next.get('resolution').value='3520x1980';
  next.get('resolution').onchange();
  next.render({controllerDisplay:hdMonitor});
  assert.equal(next.get('resolution').value,'3520x1980');
  assert.equal(data.get(resKey),'3520x1980');
});

test('review selection is window-local and resolution storage failure retains the chosen tier',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {get,render,manual,calls}=await setup(t,{},{
    getItem:key=>key===resKey?'native-low':null,setItem(){throw Error('denied');}
  });
  render({controllerDisplay:retina,reviewTarget:peer.host,locale:'zh-CN'});
  assert.equal(get('resolution').value,'3840x2160');
  get('resolution').value='native-low';
  get('resolution').onchange();
  assert.match(get('notice').textContent,/无法保存分辨率/);
  render({controllerDisplay:hdMonitor});
  render({controllerDisplay:retina});
  manual(peer.host);
  assert.equal(calls.at(-1)[3].height,948);
});
