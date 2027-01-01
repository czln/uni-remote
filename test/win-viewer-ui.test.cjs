'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const path = require('node:path');

// Renderer integration only. A fake DOM, a Map and an in-memory IPC sink
// stand in for Electron, localStorage and the native viewer.
const html = readFileSync(path.resolve(__dirname, '../src/renderer/index.html'), 'utf8');
const mac = {id:'a'.repeat(64), name:'Mac', platform:'darwin', host:'192.0.2.2', port:49762};
const pc = {...mac, id:'b'.repeat(64), name:'PC', platform:'win32', host:'192.0.2.3'};
const videoFormat = {width:1920, height:1080, fps:60, cursorMode:'remote', audio:true};
const desktop = peer => ({id:'view-'+peer.name, role:'viewer', phase:'streaming', host:peer.host, peer, video:videoFormat});
const rect = (x=0,y=0,width=0,height=0) => ({x,y,width,height,left:x,top:y,bottom:y+height});
const fire = (node,type,fields={}) => node.dispatchEvent(Object.assign(new Event(type,{cancelable:true}),fields));

class Element extends EventTarget {
  children = [];
  parentElement = {};
  attributes = {};
  dataset = {};
  classList = Object.assign(new Set(),{
    contains(name){return this.has(name);},
    remove(name){this.delete(name);},
    toggle(name,on=!this.has(name)){if (on) this.add(name); else this.delete(name); return on;}
  });
  constructor(text='',value=''){super();this.textContent=text;this.value=value;}
  append(...items){
    for (const item of items) {
      if (item instanceof Element) {
        const parent=item.parentElement;
        if (parent?.children) parent.children=parent.children.filter(child=>child!==item);
        item.parentElement=this;
      }
      this.children.push(item);
    }
  }
  replaceChildren(...items){this.children=items;this.value=items[0]?.value??'';}
  contains(node){return node===this || this.children.some(child=>child.contains?.(node));}
  focus(){document.activeElement=this;}
  setAttribute(name,value){this.attributes[name]=value;}
  getAttribute(name){return this.attributes[name];}
  querySelector(){return new Element();}
  closest(){return null;}
  getBoundingClientRect(){return rect();}
  close(){this.open=false;}
}

async function fixture(t, initial={}) {
  t.mock.timers.enable({apis:['setTimeout']});
  const {bootApp} = await import('../src/renderer/app.mjs');
  const nodes = Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map(m=>[m[1],new Element()]));
  const get = id=>nodes[id];
  const stage = get('stage'), video = get('remote-video'), hud = get('perf-hud');
  const top = new Element(), bar = new Element(), styles = new Map();
  const immersive = ()=>stage.classList.contains('fullscreen-immersive');
  const barHeight = ()=>immersive() && !stage.classList.contains('bar-revealed') ? 0 : 51;
  const hdrHeight = ()=>get('hdr-notice').hidden ? 0 : 34;
  const uacHeight = ()=>get('uac-notice').hidden ? 0 : 45;
  const toast = get('toast');
  toast.hidden=true;
  const toastHeight = ()=>toast.hidden || toast.parentElement!==top ? 0 : 42;
  const topHeight = ()=>barHeight()+hdrHeight()+uacHeight()+toastHeight();
  stage.querySelector = selector=>selector==='.bar'?bar:selector==='.stage-top'?top:null;
  stage.style = {setProperty:(k,v)=>styles.set(k,v), removeProperty:k=>styles.delete(k)};
  bar.getBoundingClientRect = ()=>rect(0,0,1280,barHeight());
  top.getBoundingClientRect = ()=>rect(0,0,1280,topHeight());
  get('hdr-notice').getBoundingClientRect = ()=>rect(0,barHeight(),1280,hdrHeight());
  get('uac-notice').getBoundingClientRect = ()=>rect(0,barHeight()+hdrHeight(),1280,uacHeight());
  toast.getBoundingClientRect = ()=>toast.parentElement===top
    ? rect(0,barHeight()+hdrHeight()+uacHeight(),1280,toastHeight()) : rect(450,694,380,46);
  video.getBoundingClientRect = ()=>immersive()?rect(0,0,1280,800):rect(0,topHeight(),1280,800-topHeight());
  // A hidden HUD deliberately retains its last bounds in this fake DOM.
  hud.getBoundingClientRect = ()=>rect(828,parseInt(styles.get('--viewer-hud-top')||'60',10),440,500);
  hud.hidden=true;
  get('resolution').value='1920x1080';
  get('fps').value='60';
  get('local-cursor').checked=true;

  const commands=[], storage=new Map(Object.entries(initial)), observers=new Set();
  let listener, app, canvasAttempts=0;
  const saved = {document:global.document,window:global.window,Option:global.Option,ResizeObserver:global.ResizeObserver};
  t.after(()=>{
    app?.clearSession();
    for(const [key,value] of Object.entries(saved)) {
      if(value===undefined) delete global[key]; else global[key]=value;
    }
  });
  global.document=Object.assign(new EventTarget(),{
    hidden:false, activeElement:null, body:new Element(), hasFocus:()=>true,
    getElementById:get, createElementNS:()=>new Element(),
    createElement:tag=>{if(tag==='canvas') canvasAttempts++;return new Element();}
  });
  document.body.append(toast);
  global.window=Object.assign(new EventTarget(),{
    innerWidth:1280, innerHeight:800, screen:{height:800}, devicePixelRatio:1.5,
    localStorage:{getItem:key=>storage.get(key),setItem:(key,val)=>storage.set(key,val)},
    uni:{listen:fn=>{listener=fn;}, command:(action,payload,id)=>commands.push([action,payload,id])}
  });
  global.Option=Element;
  global.ResizeObserver=class {
    constructor(fn){this.fn=fn;}
    observe(){observers.add(this.fn);}
    disconnect(){observers.delete(this.fn);}
  };
  app=bootApp();
  const render=(changes={})=>listener('state',{
    platform:'win32', locale:'zh-CN', name:'Windows viewer', nativeVideo:true, nativeViewer:true,
    nativeAudio:true, nativeHdr:true, enabled:true, addresses:['192.0.2.1'], port:49762,
    devices:[mac,pc], trusted:[mac,pc], session:null, fullscreen:false, ...changes
  });
  const begin=session=>listener('begin',{id:session.id,role:'viewer',native:true,settings:session.video});
  const manual=host=>{get('host').value=host;get('manual').onsubmit({preventDefault(){}});};
  const device=i=>get('devices').children[i].children.at(-1);
  const calls=action=>commands.filter(([a])=>a===action);
  const layout=()=>calls('layout').at(-1)?.[1];
  const resize=()=>{for(const fn of observers) fn();};
  return {get,video,hud,top,storage,render,begin,manual,device,calls,layout,resize,listener,styles,canvasAttempts:()=>canvasAttempts};
}

test('Windows distinguishes a host-only DLL, service activity and unavailable service state on both dial paths',async t=>{
  const {get,render,device,manual,calls}=await fixture(t);
  render();
  const detached=device(0);
  const error=get('connect-error');
  render({nativeViewer:false});
  assert.equal(get('allow').disabled,false);
  assert.equal(get('win-mode-notice').hidden,false);
  assert.equal(get('display-mode-row').hidden,true);
  assert.match(error.textContent,/仅支持被控.*升级 Windows/);
  for (const btn of [get('connect'),device(0),device(1)]) assert.equal(btn.disabled,true);
  detached.onclick();
  manual(mac.host);
  render({nativeViewer:false,locale:'en'});
  assert.match(error.textContent,/only supports hosting/);
  render({nativeVideo:false,nativeViewer:false});
  assert.match(error.textContent,/缺少原生视频组件/);
  render({viewerBusy:true});
  assert.match(error.textContent,/另一场远程会话/);
  assert.equal(get('display-mode-row').hidden,false);
  assert.equal(device(1).disabled,true);
  detached.onclick();
  manual(pc.host);
  render({viewerBusy:true,viewerUnavailable:'正在同步服务状态'});
  assert.equal(error.textContent,'正在同步服务状态');
  render({viewerUnavailable:'请升级系统服务'});
  assert.equal(get('connect').disabled,true);
  assert.equal(device(0).disabled,true);
  for (const viewerBusy of [false,true]) {
    render({viewerPending:true,viewerBusy});
    assert.equal(get('connect').disabled,true);
    assert.equal(get('connect').getAttribute('aria-busy'),'true');
    assert.equal(device(0).disabled,true);
    assert.equal(error.textContent,'');
    detached.onclick();
    manual(pc.host);
  }
  assert.equal(calls('connect').length,0);
  render();
  assert.equal(get('connect').getAttribute('aria-busy'),'false');
  assert.equal(error.textContent,'');
  assert.equal(get('connect').disabled,false);
  assert.equal(device(0).disabled,false);
  assert.equal(get('host').value,pc.host);
  manual(pc.host);
  device(0).onclick();
  assert.deepEqual(calls('connect').map(([,payload])=>payload.host),[pc.host,mac.host]);
});

test('Windows drops address feedback on connect, including clipboard completion after viewing starts',async t=>{
  const {render,get,manual,begin,layout,top}=await fixture(t);
  const original=Object.getOwnPropertyDescriptor(global,'navigator');
  const clipboard={writeText:async()=>{}};
  Object.defineProperty(global,'navigator',{configurable:true,value:{clipboard}});
  t.after(()=>{
    if (original) Object.defineProperty(global,'navigator',original);
    else delete global.navigator;
  });
  render();
  const toast=get('toast'), session=desktop(mac);
  await get('addresses').children[0].onclick();
  assert.equal(toast.hidden,false);
  assert.equal(toast.parentElement,document.body);
  get('advanced-trigger').onclick();
  assert.equal(get('advanced-panel').getAttribute('data-open'),'true');
  manual(mac.host);
  render({session:{...session,phase:'connecting'}});
  assert.equal(toast.hidden,true);
  assert.equal(get('advanced-panel').getAttribute('data-open'),'false');
  render({session});
  begin(session);
  assert.equal(toast.parentElement,top);
  assert.equal(get('overlay').hidden,true);
  assert.deepEqual(layout(),[0,51,1280,749,0,0,0,0]);
  render();
  let finishCopy;
  clipboard.writeText=()=>new Promise(resolve=>{finishCopy=resolve;});
  const lateCopy=get('addresses').children[0].onclick();
  get('trust').open=true;
  render({session,error:'请检查音频设备'});
  begin(session);
  finishCopy();
  await lateCopy;
  assert.equal(get('trust').open,false);
  assert.equal(get('notice').textContent,'请检查音频设备');
  assert.equal(toast.hidden,false);
  assert.deepEqual(layout(),[0,93,1280,707,0,0,0,0]);
});

test('Windows keeps viewer errors visible and clickable through the toolbar hole, then restores the home toast',async t=>{
  const {render,get,begin,layout,video,top}=await fixture(t);
  const session=desktop(pc), toast=get('toast'), error='音频已暂停';
  render({session});
  begin(session);
  fire(get('perf-toggle'),'click');
  render({session,error});
  assert.equal(toast.parentElement,top);
  assert.equal(get('notice').textContent,error);
  assert.deepEqual(layout(),[0,93,1280,707,828,102,440,500]);
  render({session,fullscreen:true,error});
  assert.deepEqual(layout(),[0,0,1280,800,828,60,440,500,0,0,1280,42]);
  fire(window,'pointermove',{clientY:0,buttons:0});
  render({session:{...session,hostDesktopState:'uacBlocked'},fullscreen:true,error});
  assert.deepEqual(layout(),[0,0,1280,800,828,147,440,500,0,0,1280,138]);
  fire(window,'pointermove',{clientY:120,buttons:0});
  t.mock.timers.tick(501);
  assert.equal(get('stage').classList.has('bar-revealed'),true);
  assert.equal(fire(get('dismiss'),'mousedown'),false);
  get('dismiss').focus();
  get('dismiss').onclick();
  assert.equal(toast.hidden,true);
  assert.equal(document.activeElement,video);
  assert.deepEqual(layout(),[0,0,1280,800,828,105,440,500,0,0,1280,96]);
  render({session,fullscreen:true,error:'请检查音频设备'});
  fire(window,'pointermove',{clientY:220,buttons:0});
  t.mock.timers.tick(6499);
  assert.deepEqual(layout(),[0,0,1280,800,828,60,440,500,0,0,1280,42]);
  t.mock.timers.tick(1);
  assert.equal(toast.hidden,true);
  assert.deepEqual(layout(),[0,0,1280,800,828,60,440,500]);
  render();
  assert.equal(toast.parentElement,document.body);
  assert.equal(top.contains(toast),false);
  render({error:'服务切换失败'});
  assert.equal(toast.hidden,false);
  assert.equal(get('notice').textContent,'服务切换失败');
});

test('outbound-only records retain a revoke button and connection hints reflect the Windows login capability',async t=>{
  const {get,render,calls,manual}=await fixture(t);
  const trusted=[{...mac,viewerOnly:true},pc];
  render({trusted});
  const [outbound,normal]=get('trusted').children;
  assert.equal(outbound.children.at(-2).textContent,'仅用于主控');
  assert.equal(normal.children.length,3);
  outbound.children.at(-1).onclick();
  assert.deepEqual(calls('forget')[0].slice(0,2),['forget',mac.id]);
  render({trusted,locale:'en'});
  assert.equal(get('trusted').children[0].children.at(-2).textContent,'Controller only');
  manual(mac.host);
  render({error:'无法连接或安全连接已中断',errorCode:'CONNECT_INTERRUPTED'});
  assert.match(get('connect-error').textContent,/Mac.*登录并解锁/);
  assert.doesNotMatch(get('connect-error').textContent,/锁屏登录需/);
  render({trusted,canViewLogin:true});
  manual(mac.host);
  render({trusted,canViewLogin:true,error:'无法连接或安全连接已中断',errorCode:'CONNECT_INTERRUPTED'});
  assert.match(get('connect-error').textContent,/锁屏登录需/);
  assert.doesNotMatch(get('connect-error').textContent,/Mac.*登录并解锁/);
});

test('Ctrl and Win swap is local, opt-in, persistent and applied only on connections to Mac desktops',async t=>{
  const {get,render,manual,calls,storage,video}=await fixture(t);
  const choice=get('swap-ctrl-meta-choice'), box=get('swap-ctrl-meta');
  render({platform:'darwin'});
  assert.equal(choice.hidden,true);
  render();
  assert.equal(choice.hidden,false);
  assert.equal(box.checked,false);
  box.checked=true;
  box.onchange();
  assert.equal(storage.get('uni-remote.swapCtrlMeta'),'1');
  get('resolution').value='1920x1080';
  get('audio-stream').checked=false;
  get('audio-stream').onchange();
  get('hdr-stream').checked=true;
  get('hdr-stream').onchange();
  manual(mac.host);
  assert.deepEqual(calls('connect')[0][1].quality,{width:1920,height:1080,fps:60,cursorMode:'local',audio:false,hdr:true});
  for (const [peer,wire] of [[mac,'MetaLeft'],[pc,'ControlLeft']]) {
    render({session:desktop(peer)});
    assert.equal(box.disabled,true);
    fire(video,'keydown',{code:'ControlLeft',ctrlKey:true});
    fire(video,'keyup',{code:'ControlLeft'});
    assert.deepEqual(calls('input').slice(-2).map(([,e])=>e),[
      {type:'key',code:wire,down:true},{type:'key',code:wire,down:false}
    ]);
  }
  render();
  assert.equal(box.checked,true);
  box.checked=false;
  box.onchange();
  assert.equal(storage.get('uni-remote.swapCtrlMeta'),'0');
});

test('Windows restores saved key mapping and keeps it usable when storage fails',async t=>{
  const {get,render,video,calls}=await fixture(t,{'uni-remote.swapCtrlMeta':'1'});
  render();
  const box=get('swap-ctrl-meta');
  assert.equal(box.checked,true);
  window.localStorage.setItem=()=>{throw new Error('denied');};
  box.checked=false;
  box.onchange();
  assert.match(get('notice').textContent,/无法保存 Ctrl/);
  render({session:desktop(mac)});
  fire(video,'keydown',{code:'ControlLeft',ctrlKey:true});
  assert.equal(calls('input').at(-1)[1].code,'ControlLeft');
});

test('Windows D3D11 uses DIP video and two DOM holes under HDR, UAC and fullscreen changes',async t=>{
  const {get,render,begin,layout,video,hud,calls,styles,resize,canvasAttempts}=await fixture(t);
  const session=desktop(pc);
  const state={session,hudOverlay:true}; // Even a stale Metal capability must not enable canvas HUD.
  render(state);
  begin(session);
  assert.deepEqual(layout(),[0,51,1280,749,0,0,0,0]);
  assert.equal(get('loss-stat').textContent,'D3D11');
  assert.match(get('fps-stat').title,/D3D11 提交/);
  assert.equal(get('audio-toggle').hidden,false);
  get('audio-toggle').onclick();
  assert.deepEqual(calls('setAudio').at(-1),['setAudio',{enabled:false},session.id]);
  render({...state,session:{...session,audioMuted:true}});
  assert.equal(get('audio-toggle').getAttribute('aria-pressed'),'true');
  get('audio-toggle').onclick();
  assert.deepEqual(calls('setAudio').at(-1),['setAudio',{enabled:true},session.id]);
  fire(video,'pointermove',{clientX:640,clientY:52,buttons:0});
  assert.equal(video.classList.has('remote-pointer'),false);
  fire(video,'pointermove',{clientX:640,clientY:425.5,buttons:0});
  assert.equal(video.classList.has('remote-pointer'),true);
  assert.deepEqual(calls('input').at(-1)[1],{type:'move',x:0.5,y:0.5});
  fire(window,'keydown',{code:'KeyS',shiftKey:true,metaKey:true});
  assert.equal(hud.hidden,true);
  fire(window,'keydown',{code:'KeyS',shiftKey:true,ctrlKey:true});
  assert.equal(hud.hidden,false);
  assert.deepEqual(layout(),[0,51,1280,749,828,60,440,500]);
  const notices={...session,hostDesktopState:'uacBlocked',hdrNoticeCode:'host-sdr'};
  render({...state,session:notices});
  assert.deepEqual(layout(),[0,130,1280,670,828,139,440,500]);
  get('fullscreen').onclick();
  assert.deepEqual(calls('fullscreen').at(-1),['fullscreen',true,session.id]);
  render({...state,session:notices,fullscreen:true,fullscreenTopInset:50});
  assert.deepEqual(layout(),[0,0,1280,800,828,88,440,500,0,0,1280,79]);
  assert.equal(styles.has('--fullscreen-bar-inset'),false);
  fire(window,'pointermove',{clientY:0,buttons:0});
  assert.deepEqual(layout(),[0,0,1280,800,828,139,440,500,0,0,1280,130]);
  get('hdr-notice-close').onclick();
  assert.deepEqual(layout(),[0,0,1280,800,828,105,440,500,0,0,1280,96]);
  fire(window,'pointermove',{clientY:220,buttons:0});
  t.mock.timers.tick(500);
  render({...state,fullscreen:true});
  window.devicePixelRatio=2;
  resize();
  assert.deepEqual(layout(),[0,0,1280,800,828,60,440,500]);
  assert.equal(canvasAttempts(),0);
  assert.equal(calls('hudFrame').length,0);
  fire(get('perf-toggle'),'click');
  assert.deepEqual(layout(),[0,0,1280,800,0,0,0,0]);
  render();
  assert.equal(styles.has('--viewer-hud-top'),false);
  assert.equal(video.dataset.nativeWidth,undefined);
  assert.equal(get('stage').hidden,true);
});

test('Windows uses local D3D11 submission statistics for a Mac stream and refuses a stale login state',async t=>{
  const {get,render,begin,calls,listener,video}=await fixture(t);
  const session=desktop(mac), id=session.id;
  render({session,locale:'en'});
  begin(session);
  listener('hostStats',{id,sample:{transport:'metal',presentFps:120,frameAgeMs:500}});
  listener('nativeStats',{id,sample:{...videoFormat,transport:'d3d11',presentFps:59,frameAgeMs:17}});
  assert.equal(get('loss-stat').textContent,'D3D11');
  assert.equal(get('fps-stat').textContent,'59 FPS');
  assert.match(get('fps-stat').title,/submission rate/);
  assert.match(get('age-stat').title,/D3D11 submission/);
  assert.match(get('age-stat').textContent,/17 ms/);
  const login={...session,id:'auth',phase:'login',authentication:true,loginDeadlineMs:Date.now()+60000};
  render({session:login});
  assert.match(get('phase').textContent,/Windows.*不支持锁屏登录/);
  assert.deepEqual(calls('stop').at(-1),['stop',null,login.id]);
  assert.equal(get('open-login').hidden,true);
  get('open-login').onclick();
  assert.equal(calls('openLogin').length,0);
  render({session:{...login,phase:'streaming',loginControl:true},fullscreen:true});
  listener('begin',{id:login.id,role:'viewer',native:true,authentication:true});
  assert.equal(get('confirm-login-surface').hidden,true);
  assert.equal(get('stage').hidden,true);
  assert.equal(video.inert,true);
  assert.equal(calls('layout').some(([,value,target])=>target===login.id),false);
  fire(video,'keydown',{code:'KeyX'});
  assert.equal(calls('input').some(([,value,target])=>target===login.id),false);
});

async function loginFixture(t) {
  const fx=await fixture(t);
  const {render,get,listener}=fx;
  const original=Object.getOwnPropertyDescriptor(global,'navigator');
  const activation={isActive:true};
  Object.defineProperty(global,'navigator',{configurable:true,value:{userActivation:activation}});
  t.after(()=>{
    if (original) Object.defineProperty(global,'navigator',original);
    else delete global.navigator;
  });
  const id='locked-mac';
  const login={id,role:'viewer',phase:'login',host:mac.host,peer:mac,authentication:true,
    loginControl:false,loginDeadlineMs:Date.now()+60000};
  const settings={width:1920,height:1080,fps:30};
  const update=(fields={},options={})=>render({canViewLogin:true,trusted:[{...mac,viewerOnly:true}],
    fullscreen:true,session:{...login,...fields},...options});
  const click=(name,trusted=true)=>get(name).onclick({currentTarget:get(name),isTrusted:trusted});
  const start=()=>{
    click('open-login');
    update({phase:'negotiating'});
    listener('begin',{id,role:'viewer',authentication:true,native:true,settings});
  };
  const stream=(fields={},options)=>update({phase:'streaming',video:settings,...fields},options);
  return {...fx,id,activation,update,click,start,stream};
}

test('a notice leaves the visible login form interactive after confirmation',async t=>{
  const {get,video,update,click,start,stream,calls}=await loginFixture(t);
  const notice={firstLogin:true,systemNotice:true};
  update({firstLogin:true});
  start();
  stream(notice);
  assert.equal(get('login-kind').textContent,'macOS 首次登录');
  assert.match(get('login-input-hint').textContent,/系统提示/);
  assert.equal(get('confirm-login-surface').hidden,false);
  fire(video,'keydown',{code:'KeyZ'});
  assert.equal(calls('input').length,0);
  click('confirm-login-surface');
  stream({...notice,loginControl:true});
  assert.match(get('login-control-on').textContent,/键鼠已启用/);
  video.setPointerCapture=()=>{};
  const point={button:0,pointerId:1,clientX:640,clientY:713.5};
  fire(video,'pointerdown',{...point,buttons:1});
  fire(video,'pointerup',{...point,buttons:0});
  fire(video,'keydown',{code:'KeyZ'});
  fire(video,'keyup',{code:'KeyZ'});
  assert.deepEqual(calls('input').map(([,e])=>e),[
    {type:'button',button:0,down:true,x:.5,y:.9},
    {type:'button',button:0,down:false,x:.5,y:.9},
    {type:'key',code:'KeyZ',down:true},
    {type:'key',code:'KeyZ',down:false}
  ]);
  stream({firstLogin:true,loginControl:false});
  assert.equal(get('login-kind').textContent,'macOS 首次登录');
  assert.doesNotMatch(get('login-input-hint').textContent,/系统提示/);
});

for (const opts of [{platform:'win32'},{platform:'darwin'},{platform:'darwin',viewerProfile:true}]) {
  test('a live wake challenge requires a real click in '+JSON.stringify(opts),async t=>{
    const {update,click,calls,activation,get,id,start}=await loginFixture(t);
    update({},opts);
    start();
    update({phase:'wake'},opts);
    assert.equal(get('open-login').disabled,false);
    assert.equal(get('open-login').hidden,false);
    click('open-login',false);
    activation.isActive=false;
    click('open-login');
    assert.deepEqual(calls('wakeDisplay'),[]);
    activation.isActive=true;
    click('open-login');
    assert.deepEqual(calls('wakeDisplay'),[['wakeDisplay',null,id]]);
    assert.equal(calls('confirmLoginSurface').length,0);
    assert.equal(calls('input').length,0);
    update({phase:'negotiating'},opts);
    click('open-login');
    assert.equal(calls('wakeDisplay').length,1);
  });
}

for (const firstLogin of [false,true]) test('Mac keeps the remote stage inert until desktop video, firstLogin='+firstLogin,async t=>{
  const {get,render,begin,video,calls}=await fixture(t);
  const show=session=>render({platform:'darwin',canViewLogin:true,session,fullscreen:true});
  const locked={id:'login',role:'viewer',host:mac.host,peer:mac,phase:'handoff',
    authentication:true,firstLogin,desktopTransition:'verifying'};
  show(locked);
  const waiting=()=>{
    assert.equal(get('stage').hidden,false);
    assert.equal(get('overlay').hidden,true);
    assert.equal(get('viewer-name').textContent,mac.name);
    assert.equal(get('desktop-transition').hidden,false);
    assert.equal(get('confirm-login-surface').hidden,true);
    assert.equal(get('login-control-on').hidden,true);
    assert.equal(get('perf-toggle').hidden,true);
    assert.equal(video.inert,true);
    fire(video,'keydown',{code:'KeyA'});
    fire(video,'keyup',{code:'KeyA'});
    assert.equal(calls('input').length,0);
  };
  waiting();
  assert.match(get('desktop-transition').textContent,/确认登录/);
  if (firstLogin) {
    show({...locked,id:'next',desktopTransition:'opening'});
    waiting();
  }
  const active=desktop(mac);
  show({...active,phase:'negotiating',desktopTransition:'opening',video:undefined});
  begin(active);
  waiting();
  assert.match(get('desktop-transition').textContent,/进入桌面/);
  show(active);
  assert.equal(get('stage').hidden,false);
  assert.equal(get('overlay').hidden,true);
  assert.equal(get('desktop-transition').hidden,true);
  assert.equal(get('perf-toggle').hidden,false);
  assert.equal(video.inert,false);
  assert.equal(calls('stop').length,0);
  show(locked);
  get('end').onclick();
  assert.equal(calls('stop').at(-1)?.[2],locked.id);
});

test('in-place Mac unlock keeps the layer visible and the stage inert until the desktop is presented',async t=>{
  const {get,render,video,calls,begin}=await fixture(t);
  const show=session=>render({platform:'darwin',canViewLogin:true,session,fullscreen:true});
  const active=desktop(mac);
  for (const desktopTransition of ['verifying','opening']) {
    const verifying=desktopTransition==='verifying';
    show({...active,authentication:verifying,desktopTransition,keepPicture:true,video:undefined,
      id:verifying?'locked':active.id,phase:verifying?'handoff':'negotiating'});
    assert.equal(get('stage').hidden,false);
    assert.equal(get('overlay').hidden,true);
    assert.equal(get('desktop-transition').hidden,true);
    assert.equal(get('confirm-login-surface').hidden,true);
    assert.equal(get('login-control-on').hidden,false);
    assert.match(get('login-control-on').textContent,verifying?/确认登录/:/进入桌面/);
    assert.equal(get('perf-toggle').hidden,true);
    assert.equal(video.inert,true);
    fire(video,'keydown',{code:'KeyA'});
    fire(video,'keyup',{code:'KeyA'});
    assert.equal(calls('input').length,0);
  }
  begin(active);
  show(active);
  assert.equal(get('login-control-on').hidden,true);
  assert.equal(video.inert,false);
  assert.equal(calls('stop').length,0);
  show({...active,phase:'negotiating',desktopTransition:'opening',keepPicture:true});
  get('end').onclick();
  assert.equal(calls('stop').at(-1)?.[2],active.id);
});

test('Windows previews a remembered Mac, explicitly enables input and clears authentication on handoff',async t=>{
  const {id,activation,update,get,click,start,stream,calls,layout,video,hud,resize,listener,canvasAttempts,render,begin}=await loginFixture(t);
  update();
  assert.equal(get('phase').textContent,'Mac 已锁定');
  assert.equal(get('open-login').hidden,false);
  assert.equal(get('approve').hidden,true);
  assert.equal(get('verify').hidden,true);
  assert.equal(get('stage').hidden,true);
  click('open-login',false);
  document.hasFocus=()=>false;
  click('open-login');
  document.hasFocus=()=>true;
  activation.isActive=false;
  click('open-login');
  assert.equal(calls('openLogin').length,0);
  activation.isActive=true;
  start();
  assert.deepEqual(calls('openLogin'),[['openLogin',null,id]]);
  assert.equal(get('stage').hidden,true);
  assert.equal(calls('layout').length,0);
  stream();
  assert.equal(calls('stop').length,0);
  assert.equal(get('stage').hidden,false);
  assert.equal(get('stage').classList.contains('fullscreen-immersive'),false);
  assert.deepEqual(layout(),[0,51,1280,749,0,0,0,0]);
  assert.equal(get('confirm-login-surface').hidden,false);
  assert.equal(get('session-metrics').hidden,true);
  assert.equal(get('audio-toggle').hidden,true);
  assert.equal(get('perf-toggle').hidden,true);
  assert.equal(hud.inert,true);
  assert.equal(video.inert,true);
  fire(video,'keydown',{code:'KeyZ'});
  fire(video,'pointermove',{buttons:0,clientX:640,clientY:430});
  fire(window,'blur');
  assert.equal(calls('input').length,0);
  listener('nativeStats',{id,sample:{transport:'d3d11',presentFps:59}});
  listener('exportPull',{id,token:'ignored'});
  fire(window,'keydown',{code:'KeyS',ctrlKey:true,shiftKey:true});
  assert.equal(hud.hidden,true);
  assert.equal(get('fps-stat').textContent,'— FPS');
  assert.equal(canvasAttempts(),0);
  assert.equal(calls('hudFrame').length,0);
  assert.equal(calls('exportChunk').length,0);
  click('confirm-login-surface',false);
  document.hidden=true;
  click('confirm-login-surface');
  document.hidden=false;
  document.hasFocus=()=>false;
  click('confirm-login-surface');
  document.hasFocus=()=>true;
  assert.equal(calls('confirmLoginSurface').length,0);
  click('confirm-login-surface');
  assert.deepEqual(calls('confirmLoginSurface'),[['confirmLoginSurface',null,id]]);
  assert.equal(video.inert,true);
  fire(video,'keydown',{code:'KeyZ'});
  assert.equal(calls('input').length,0);
  stream({loginControl:true});
  assert.equal(video.inert,false);
  assert.equal(get('login-control-on').hidden,false);
  assert.equal(get('confirm-login-surface').hidden,true);
  fire(video,'keydown',{code:'ControlLeft',ctrlKey:true});
  fire(video,'keydown',{code:'KeyZ',ctrlKey:true});
  fire(video,'wheel',{deltaY:1,clientX:320,clientY:440});
  assert.equal(calls('input').length,0);
  fire(video,'keydown',{code:'KeyZ'});
  fire(window,'blur');
  assert.deepEqual(calls('input').map(([,v])=>v),[{type:'key',code:'KeyZ',down:true},{type:'reset'}]);
  update({phase:'handoff',loginDeadlineMs:undefined});
  assert.equal(get('stage').hidden,true);
  assert.equal(get('phase').textContent,'正在确认系统状态');
  assert.equal(video.dataset.nativeWidth,undefined);
  const n=calls('layout').length;
  resize();
  assert.equal(calls('layout').length,n);
  fire(video,'keydown',{code:'KeyX'});
  assert.equal(calls('input').length,2);
  update({id:'restored',phase:'handoff',loginDeadlineMs:undefined});
  const session={...desktop(mac),id:'restored'};
  render({session,canViewLogin:true});
  begin(session);
  assert.equal(get('stage').hidden,false);
  assert.equal(get('perf-toggle').disabled,false);
  assert.equal(get('viewer-login').hidden,true);
  assert.equal(calls('stop').length,0);
});

test('A Windows preview rejected during focus loss needs a fresh click on the same login',async t=>{
  const {id,update,get,click,calls,listener,start,stream}=await loginFixture(t);
  update();
  click('open-login');
  listener('loginOpenDeclined',{id:'stale'});
  assert.equal(get('open-login').disabled,true);
  listener('loginOpenDeclined',{id});
  assert.equal(get('open-login').disabled,false);
  assert.equal(calls('openLogin').length,1);
  start();
  listener('loginOpenDeclined',{id});
  stream();
  assert.equal(calls('openLogin').length,2);
  assert.equal(calls('stop').length,0);
  assert.equal(get('confirm-login-surface').hidden,false);
});

test('Windows sends the selected virtual mode once and does not carry it into a new session',async t=>{
  const {id,update,get,click,calls}=await loginFixture(t);
  const displayOptions={requested:{width:3840,height:2160,fps:120},
    alternatives:[{code:4,width:2560,height:1600,fps:120}]};
  update({displayOptions});
  const choice=get('login-display-choice');
  assert.equal(choice.disabled,false);
  choice.value='4';
  click('open-login');
  click('open-login');
  assert.equal(choice.disabled,true);
  assert.deepEqual(calls('openLogin'),[['openLogin',4,id]]);
  update({id:'another-mac-session'});
  assert.equal(get('login-display-options').hidden,true);
  click('open-login');
  assert.deepEqual(calls('openLogin').at(-1),['openLogin',null,'another-mac-session']);
});

test('Windows does not expose input after a trusted login is revoked midstream',async t=>{
  const {update,start,stream,click,calls,get,video}=await loginFixture(t);
  update();
  start();
  stream();
  click('confirm-login-surface');
  stream({loginControl:true});
  fire(video,'keydown',{code:'ShiftLeft',shiftKey:true});
  const sent=calls('input').length;
  assert.equal(sent,1);
  stream({loginControl:true},{trusted:[]});
  assert.equal(get('stage').hidden,true);
  assert.equal(calls('stop').length,1);
  assert.equal(video.dataset.nativeWidth,undefined);
  fire(video,'keyup',{code:'ShiftLeft'});
  fire(video,'keydown',{code:'KeyZ'});
  assert.equal(calls('input').length,sent);
});

test('Windows never accepts untrusted peers, mismatched hosts, or a Windows first sign-in claim',async t=>{
  const {update,get,click,calls}=await loginFixture(t);
  for (const [fields,state] of [
    [{},{trusted:[]}], [{},{trusted:[{...mac,platform:'win32'}]}],
    [{peer:pc},{trusted:[pc]}], [{peer:{...mac,id:'short'}},{trusted:[{...mac,id:'short'}]}],
    [{},{nativeViewer:false}], [{},{nativeVideo:false}], [{},{canViewLogin:false}],
    [{firstLogin:true,peer:pc,windowsLock:true},{trusted:[pc]}]
  ]) {
    const n=calls('stop').length;
    update(fields,state);
    assert.equal(calls('stop').length,n+1);
    assert.equal(get('open-login').hidden,true);
    assert.equal(get('stage').hidden,true);
    click('open-login');
    assert.equal(calls('openLogin').length,0);
  }
  assert.match(get('phase').textContent,/设备信任未确认/);
});

test('Windows offers first sign-in to a remembered Mac and supports a Windows service lock',async t=>{
  const {update,get,click,calls}=await loginFixture(t);
  update({firstLogin:true,loginDeadlineMs:undefined,loginStartedMs:Date.now()-360000});
  assert.match(get('phase').textContent,/首次登录/);
  assert.equal(get('open-login').hidden,false);
  assert.equal(get('open-login').disabled,false);
  click('open-login');
  assert.equal(calls('openLogin').length,1);
  update({id:'pc-locked',peer:pc,windowsLock:true},{trusted:[pc]});
  assert.match(get('phase').textContent,/Windows/);
  assert.equal(get('open-login').hidden,false);
});

test('Windows stops stale login control, revocation, peer replacement and changed preview deadline',async t=>{
  const {update,start,get,video,click,calls,stream,render}=await loginFixture(t);
  for (const [fields,state] of [
    [{loginControl:true},{}], [{},{trusted:[]}], [{},{canViewLogin:false}],
    [{peer:{...mac,id:pc.id}},{trusted:[{...mac,id:pc.id}]}],
    [{loginDeadlineMs:Date.now()+10000},{}]
  ]) {
    update();
    start();
    stream();
    const n=calls('stop').length;
    stream(fields,state);
    assert.equal(calls('stop').length,n+1);
    assert.equal(get('stage').hidden,true);
    assert.equal(video.inert,true);
    click('confirm-login-surface');
    fire(video,'keydown',{code:'KeyZ'});
    assert.equal(calls('confirmLoginSurface').length,0);
    assert.equal(calls('input').length,0);
    render();
  }
});

test('Windows keeps the login preview and confirmation unavailable at invalid or elapsed deadlines',async t=>{
  const {update,start,stream,click,get,calls,video}=await loginFixture(t);
  for (const deadline of [null,Date.now()-1000, Date.now()+190000]) {
    update({loginDeadlineMs:deadline});
    assert.equal(get('open-login').disabled,true);
    click('open-login');
    assert.equal(calls('openLogin').length,0);
  }
  update({id:'another',phase:'connecting',authentication:false});
  update();
  start();
  stream();
  assert.equal(get('confirm-login-surface').disabled,false);
  const original=Date.now();
  t.mock.method(Date,'now',()=>original+61000);
  t.mock.timers.tick(1100);
  assert.equal(get('confirm-login-surface').disabled,true);
  assert.equal(video.inert,true);
  click('confirm-login-surface');
  assert.equal(calls('confirmLoginSurface').length,0);
});

test('UAC releases held keys locally and keeps paused input out of the next desktop',async t=>{
  const {render,begin,calls,video}=await fixture(t);
  const session=desktop(pc);
  render({session});
  begin(session);
  fire(video,'pointermove',{clientX:640,clientY:425.5,buttons:0});
  fire(video,'keydown',{code:'ControlLeft',ctrlKey:true});
  const sent=calls('input').length;
  render({session:{...session,hostDesktopState:'uacBlocked'}});
  assert.equal(video.classList.has('remote-pointer'),false);
  fire(video,'keydown',{code:'KeyX'});
  fire(video,'pointermove',{clientX:640,clientY:450,buttons:0});
  render({session});
  fire(video,'keydown',{code:'ControlLeft',ctrlKey:true,repeat:true});
  fire(video,'keyup',{code:'ControlLeft'});
  fire(video,'keyup',{code:'KeyX'});
  assert.equal(calls('input').length,sent);
  fire(video,'keydown',{code:'KeyX'});
  assert.deepEqual(calls('input').at(-1)[1],{type:'key',code:'KeyX',down:true});
});

test('local cursor pauses for UAC without losing keyboard focus or requiring a click',async t=>{
  const {render,begin,listener,calls,video}=await fixture(t);
  const session={...desktop(pc),video:{...videoFormat,cursorMode:'local'}};
  const move=()=>fire(video,'pointermove',{clientX:640,clientY:425.5,buttons:0});
  render({session});
  begin(session);
  listener('cursor',{id:session.id,cursor:{visible:true,std:'text'}});
  move();
  assert.equal(document.activeElement,video);
  assert(video.classList.has('synced-pointer'));
  const sent=calls('input').length;
  render({session:{...session,hostDesktopState:'uacBlocked'}});
  assert.equal(video.inert,false);
  assert.equal(document.activeElement,video);
  assert(!video.classList.has('synced-pointer'));
  move();
  assert(!video.classList.has('synced-pointer'));
  fire(document.activeElement,'keydown',{code:'KeyX'});
  fire(document.activeElement,'keyup',{code:'KeyX'});
  assert.equal(calls('input').length,sent);
  render({session});
  assert.equal(video.inert,false);
  assert.equal(document.activeElement,video);
  fire(document.activeElement,'keydown',{code:'KeyZ'});
  assert.deepEqual(calls('input').at(-1)[1],{type:'key',code:'KeyZ',down:true});
  move();
  assert(video.classList.has('synced-pointer'));
});

test('cursor IPC only affects the current local desktop session',async t=>{
  const {render,begin,listener,video}=await fixture(t);
  const session={...desktop(pc),video:{...videoFormat,cursorMode:'local'}};
  const styles=new Map();
  video.style={setProperty:(k,v)=>styles.set(k,v),removeProperty:k=>styles.delete(k)};
  render({session});
  begin(session);
  fire(video,'pointermove',{clientX:640,clientY:425.5,buttons:0});
  listener('cursor',{id:session.id,cursor:{visible:true,std:'nesw-resize'}});
  assert.equal(styles.get('--remote-cursor'),'nesw-resize');
  listener('cursor',{id:'other',cursor:{visible:false}});
  assert.equal(styles.get('--remote-cursor'),'nesw-resize');
  render({session:desktop(pc)});
  listener('cursor',{id:session.id,cursor:{visible:false}});
  assert.equal(styles.has('--remote-cursor'),false);
});
