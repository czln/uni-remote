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

test('outbound-only records retain a revoke button, and Windows connection hints do not suggest lock-screen login',async t=>{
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
  assert.match(get('phase').textContent,/Windows.*不支持 macOS 锁屏登录/);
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
