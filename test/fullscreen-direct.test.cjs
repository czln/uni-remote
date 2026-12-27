'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const path=require('node:path');

class MockClassList {
  #set=new Set();
  add(name){this.#set.add(name);}
  remove(name){this.#set.delete(name);}
  contains(name){return this.#set.has(name);}
  has(name){return this.#set.has(name);}
  toggle(name,force){
    if (force===undefined) {
      if (this.#set.has(name)) {this.#set.delete(name);return false;}
      this.#set.add(name);return true;
    }
    if (force) this.#set.add(name);
    else this.#set.delete(name);
    return Boolean(force);
  }
}

class MockNode extends EventTarget {
  children=[];
  parentElement={};
  attributes={};
  dataset={};
  classList=new MockClassList();
  constructor(text='',value='') {
    super();
    this.textContent=text;
    this.value=value;
  }
  append(...items){this.children.push(...items);}
  replaceChildren(...items){this.children=items;this.value=items[0]?.value??'';}
  contains(node){return node===this || this.children.some(c=>c===node || c.contains?.(node));}
  focus(){if (global.document) global.document.activeElement=this;}
  setAttribute(name,value){this.attributes[name]=value;}
  getAttribute(name){return this.attributes[name];}
  querySelector(){return new MockNode();}
  closest(){return null;}
  showModal(){this.open=true;}
  close(){this.open=false;}
  getBoundingClientRect(){return {x:0,y:0,left:0,top:0,width:0,height:0};}
}

function pointerEvent(type,{clientY,buttons=0}={}) {
  const ev=new Event(type);
  ev.clientY=clientY;
  ev.buttons=buttons;
  return ev;
}

function focusEvent(type,relatedTarget=null) {
  const ev=new Event(type);
  ev.relatedTarget=relatedTarget;
  return ev;
}

// Mirrors native/mac/Viewer.mm draw: viewport math exactly.
function computeMetalFullscreenViewport(outputWidth,outputHeight,formatWidth,formatHeight) {
  const ow=Number(outputWidth);
  const oh=Number(outputHeight);
  const k=Math.min(ow/formatWidth,oh/formatHeight);
  const vw=Math.min(ow,formatWidth*k);
  const vh=Math.min(oh,formatHeight*k);
  const vx=Math.max(0,(ow-vw)*0.5);
  const vy=Math.max(0,(oh-vh)*0.5);
  const letterbox=vw<ow-0.5 || vh<oh-0.5;
  return {letterbox,vx,vy,vw,vh};
}

test('style.css hides .bar only for non-authentication unrevealed fullscreen-immersive stage',()=>{
  const css=readFileSync(path.resolve(__dirname,'../src/renderer/style.css'),'utf8');
  assert.match(css,/#stage\.fullscreen-immersive:not\(\.authentication\):not\(\.bar-revealed\)\s+\.bar\s*\{\s*display\s*:\s*none\s*;?\s*\}/);
  assert.match(css,/(?:^|\n)\.bar\s*\{[^}]*flex:\s*none;/);
  assert.match(css,/body\.platform-darwin\.is-fullscreen\s+\.bar\s*\{[^}]*-webkit-app-region:\s*no-drag/);
  assert.match(css,/body\.platform-darwin\.is-fullscreen\s+\.topbar\s*\{[^}]*-webkit-app-region:\s*no-drag/);
});

test('desktop fullscreen hides .bar immediately and login authentication NEVER hides .bar',async()=>{
  const {createFullscreenBar}=await import('../src/renderer/app.mjs');
  const win=new EventTarget();
  const doc={activeElement:null};
  const stage=new MockNode();
  const bar=new MockNode();
  let changes=0;
  const ctrl=createFullscreenBar({stage,bar,win,doc,onChange:()=>{changes++;}});

  // Entering desktop fullscreen immediately hides .bar for Direct-to-Display scanout.
  assert.equal(ctrl.setActive(true),true);
  assert.equal(ctrl.isActive(),true);
  assert.equal(ctrl.isRevealed(),false);
  assert.equal(stage.classList.contains('fullscreen-immersive'),true);
  assert.equal(stage.classList.contains('bar-revealed'),false);
  assert.equal(changes,1);

  // Repeated setActive(true) is a no-op and preserves current state.
  assert.equal(ctrl.setActive(true),false);
  assert.equal(changes,1);

  // Switching to authentication/login immediately exits immersive mode and restores .bar.
  stage.classList.add('authentication');
  assert.equal(ctrl.setActive(true),true);
  assert.equal(ctrl.isActive(),false);
  assert.equal(ctrl.isRevealed(),false);
  assert.equal(stage.classList.contains('fullscreen-immersive'),false);
  assert.equal(stage.classList.contains('bar-revealed'),false);
  assert.equal(changes,2);

  // While authentication is set, setActive(true) can never hide .bar.
  assert.equal(ctrl.setActive(true),false);
  assert.equal(stage.classList.contains('fullscreen-immersive'),false);
  assert.equal(changes,2);

  // Even a stray class on an authentication stage is stripped on setActive(true).
  stage.classList.add('fullscreen-immersive');
  stage.classList.add('bar-revealed');
  assert.equal(ctrl.setActive(true),false);
  assert.equal(stage.classList.contains('fullscreen-immersive'),false);
  assert.equal(stage.classList.contains('bar-revealed'),false);
  ctrl.destroy();
});

test('top-edge hover reveals .bar only when no buttons are held, and moving below hides it',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {createFullscreenBar}=await import('../src/renderer/app.mjs');
  const win=new EventTarget();
  const doc={activeElement:null};
  const stage=new MockNode();
  const bar=new MockNode();
  const btn=new MockNode();
  bar.append(btn);
  let changes=0;
  const ctrl=createFullscreenBar({stage,bar,win,doc,onChange:()=>{changes++;}});

  ctrl.setActive(true);
  assert.equal(changes,1);

  // Dragging to top edge with a mouse button held must NOT reveal .bar.
  win.dispatchEvent(pointerEvent('pointermove',{clientY:0,buttons:1}));
  win.dispatchEvent(pointerEvent('pointermove',{clientY:2,buttons:2}));
  win.dispatchEvent(pointerEvent('pointermove',{clientY:3,buttons:4}));
  t.mock.timers.tick(500);
  assert.equal(ctrl.isRevealed(),false);
  assert.equal(stage.classList.contains('bar-revealed'),false);
  assert.equal(changes,1);

  // Negative clientY does not trigger reveal.
  win.dispatchEvent(pointerEvent('pointermove',{clientY:-2,buttons:0}));
  t.mock.timers.tick(500);
  assert.equal(ctrl.isRevealed(),false);

  // Brief brush at y = 3 cancelled before 120 ms dwell does not reveal .bar.
  win.dispatchEvent(pointerEvent('pointermove',{clientY:3,buttons:0}));
  t.mock.timers.tick(60);
  assert.equal(ctrl.isRevealed(),false);
  win.dispatchEvent(pointerEvent('pointermove',{clientY:20,buttons:0}));
  t.mock.timers.tick(200);
  assert.equal(ctrl.isRevealed(),false);
  assert.equal(changes,1);

  // Dwelling at y = 3 for 120 ms reveals .bar.
  win.dispatchEvent(pointerEvent('pointermove',{clientY:3,buttons:0}));
  t.mock.timers.tick(119);
  assert.equal(ctrl.isRevealed(),false);
  t.mock.timers.tick(1);
  assert.equal(ctrl.isRevealed(),true);
  assert.equal(stage.classList.contains('bar-revealed'),true);
  assert.equal(changes,2);

  // Moving within the toolbar zone (<= 72 px) keeps .bar revealed.
  win.dispatchEvent(pointerEvent('pointermove',{clientY:40,buttons:0}));
  win.dispatchEvent(pointerEvent('pointermove',{clientY:72,buttons:0}));
  t.mock.timers.tick(2000);
  assert.equal(ctrl.isRevealed(),true);

  // Moving below 72 px starts 500 ms auto-hide; returning to <= 72 px cancels it.
  win.dispatchEvent(pointerEvent('pointermove',{clientY:120,buttons:0}));
  t.mock.timers.tick(300);
  assert.equal(ctrl.isRevealed(),true);
  win.dispatchEvent(pointerEvent('pointermove',{clientY:50,buttons:0}));
  t.mock.timers.tick(1000);
  assert.equal(ctrl.isRevealed(),true);

  // Moving below 72 px for 500 ms hides .bar again.
  win.dispatchEvent(pointerEvent('pointermove',{clientY:150,buttons:0}));
  t.mock.timers.tick(499);
  assert.equal(ctrl.isRevealed(),true);
  t.mock.timers.tick(1);
  assert.equal(ctrl.isRevealed(),false);
  assert.equal(stage.classList.contains('bar-revealed'),false);
  assert.equal(changes,3);

  // Hitting the very top pixels (clientY <= 2) reveals immediately.
  win.dispatchEvent(pointerEvent('pointermove',{clientY:1,buttons:0}));
  assert.equal(ctrl.isRevealed(),true);
  assert.equal(stage.classList.contains('bar-revealed'),true);
  assert.equal(changes,4);

  // Focus inside .bar prevents auto-hide even when pointer is well below 72 px.
  doc.activeElement=btn;
  bar.dispatchEvent(focusEvent('focusin'));
  win.dispatchEvent(pointerEvent('pointermove',{clientY:400,buttons:0}));
  t.mock.timers.tick(2000);
  assert.equal(ctrl.isRevealed(),true);

  // Moving focus to another button inside .bar keeps it revealed.
  const btn2=new MockNode();
  bar.append(btn2);
  doc.activeElement=btn2;
  bar.dispatchEvent(focusEvent('focusout',btn2));
  t.mock.timers.tick(2000);
  assert.equal(ctrl.isRevealed(),true);

  // Moving focus out of .bar while pointer is below 72 px auto-hides after 500 ms.
  const video=new MockNode();
  doc.activeElement=video;
  bar.dispatchEvent(focusEvent('focusout',video));
  t.mock.timers.tick(500);
  assert.equal(ctrl.isRevealed(),false);
  assert.equal(changes,5);

  // Exiting fullscreen while a dwell timer is pending cleans up classes, timers, and listeners.
  win.dispatchEvent(pointerEvent('pointermove',{clientY:3,buttons:0}));
  assert.equal(ctrl.setActive(false),true);
  assert.equal(stage.classList.contains('fullscreen-immersive'),false);
  assert.equal(stage.classList.contains('bar-revealed'),false);
  assert.equal(changes,6);
  t.mock.timers.tick(1000);
  win.dispatchEvent(pointerEvent('pointermove',{clientY:0,buttons:0}));
  bar.dispatchEvent(focusEvent('focusin'));
  assert.equal(ctrl.isActive(),false);
  assert.equal(ctrl.isRevealed(),false);
  assert.equal(stage.classList.contains('bar-revealed'),false);
  assert.equal(changes,6);
});

test('bootApp wires fullscreen-immersive layout (y=0 vs y=51) and keeps login bar visible',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {bootApp}=await import('../src/renderer/app.mjs');
  const html=readFileSync(path.resolve(__dirname,'../src/renderer/index.html'),'utf8');
  const nodes=Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map(m=>[m[1],new MockNode()]));
  const bar=new MockNode();
  const stage=nodes.stage;
  stage.querySelector=selector=>selector==='.bar'?bar:new MockNode();
  const video=nodes['remote-video'];
  const hud=nodes['perf-hud'];
  hud.hidden=true;
  const fullW=1512, fullH=982, barH=51;
  video.getBoundingClientRect=()=>{
    const barHidden=stage.classList.contains('fullscreen-immersive') &&
      !stage.classList.contains('authentication') &&
      !stage.classList.contains('bar-revealed');
    const y=barHidden?0:barH;
    return {x:0,y,left:0,top:y,width:fullW,height:fullH-y};
  };
  hud.getBoundingClientRect=()=>hud.hidden
    ? {x:0,y:0,left:0,top:0,width:0,height:0}
    : {x:fullW-452,y:60,left:fullW-452,top:60,width:440,height:500};

  let app;
  const saved={
    document:global.document,window:global.window,Option:global.Option,
    ResizeObserver:global.ResizeObserver
  };
  const savedNavigator=Object.getOwnPropertyDescriptor(global,'navigator');
  t.after(()=>{
    app?.clearSession();
    for (const [k,v] of Object.entries(saved)) {
      if (v===undefined) delete global[k];
      else global[k]=v;
    }
    if (savedNavigator) Object.defineProperty(global,'navigator',savedNavigator);
    else delete global.navigator;
  });

  const commands=[];
  let listener;
  const win=Object.assign(new EventTarget(),{
    localStorage:{getItem:()=>null,setItem(){}},
    uni:{
      command:(action,payload,id)=>commands.push([action,payload,id]),
      listen:fn=>{listener=fn;}
    }
  });
  global.window=win;
  global.document=Object.assign(new EventTarget(),{
    hidden:false,
    activeElement:null,
    title:'Uni Remote',
    hasFocus:()=>true,
    getElementById:id=>nodes[id]??null,
    createElement:()=>new MockNode(),
    createElementNS:()=>new MockNode()
  });
  global.Option=MockNode;
  global.ResizeObserver=class {observe(){} disconnect(){}};
  Object.defineProperty(global,'navigator',{value:{userActivation:{isActive:true}},configurable:true});
  nodes.resolution.value='3840x2160';
  nodes.fps.value='120';
  nodes['display-virtual'].checked=true;
  nodes['local-cursor'].checked=true;

  app=bootApp();
  const peer={id:'a'.repeat(64),name:'Mac mini',platform:'darwin',host:'192.0.2.1',port:49762};
  const baseState={
    viewerProfile:false,platform:'darwin',nativeVideo:true,name:'MacBook',
    enabled:false,addresses:['192.0.2.10'],port:peer.port,trusted:[peer],devices:[peer],
    permissions:{screen:true,input:true},fullscreen:false,session:null
  };
  const desktopSession={
    id:'desk-1',role:'viewer',phase:'streaming',host:peer.host,peer,
    video:{width:3840,height:2160,fps:120,cursorMode:'local'}
  };
  const layouts=()=>commands.filter(([a])=>a==='layout').map(([,rect])=>rect);

  // Start native desktop viewer in windowed mode.
  listener('state',{...baseState,session:{...desktopSession,phase:'negotiating'}});
  listener('begin',{id:'desk-1',role:'viewer',native:true,settings:{width:3840,height:2160,fps:120}});
  listener('state',{...baseState,session:desktopSession,fullscreen:false});
  assert.equal(stage.classList.contains('fullscreen-immersive'),false);
  assert.deepEqual(layouts().at(-1),[0,barH,fullW,fullH-barH,0,0,0,0]);

  // Enter fullscreen: .bar hides and layout expands to [0, 0, fullW, fullH, 0, 0, 0, 0].
  listener('state',{...baseState,session:desktopSession,fullscreen:true});
  assert.equal(stage.classList.contains('fullscreen-immersive'),true);
  assert.equal(stage.classList.contains('bar-revealed'),false);
  assert.deepEqual(layouts().at(-1),[0,0,fullW,fullH,0,0,0,0]);

  // Hover top edge: .bar reveals and layout pushes video back to y = 51.
  win.dispatchEvent(pointerEvent('pointermove',{clientY:0,buttons:0}));
  assert.equal(stage.classList.contains('bar-revealed'),true);
  assert.deepEqual(layouts().at(-1),[0,barH,fullW,fullH-barH,0,0,0,0]);

  // Periodic state updates while revealed must NOT prematurely hide .bar.
  listener('state',{...baseState,session:desktopSession,fullscreen:true});
  assert.equal(stage.classList.contains('bar-revealed'),true);

  // Move below hide zone: after 500 ms .bar hides and returns to y = 0 full-screen layout.
  win.dispatchEvent(pointerEvent('pointermove',{clientY:250,buttons:0}));
  t.mock.timers.tick(500);
  assert.equal(stage.classList.contains('bar-revealed'),false);
  assert.deepEqual(layouts().at(-1),[0,0,fullW,fullH,0,0,0,0]);

  // Exit fullscreen: classes cleared and windowed y = 51 layout sent.
  listener('state',{...baseState,session:desktopSession,fullscreen:false});
  assert.equal(stage.classList.contains('fullscreen-immersive'),false);
  assert.equal(stage.classList.contains('bar-revealed'),false);
  assert.deepEqual(layouts().at(-1),[0,barH,fullW,fullH-barH,0,0,0,0]);

  // System login session in fullscreen MUST NEVER hide .bar.
  const loginSession={
    id:'login-1',role:'viewer',phase:'streaming',authentication:true,host:peer.host,peer,
    loginDeadlineMs:Date.now()+60000,video:{width:1920,height:1080,fps:30}
  };
  listener('state',{...baseState,session:loginSession,fullscreen:true});
  assert.equal(stage.classList.contains('authentication'),true);
  assert.equal(stage.classList.contains('fullscreen-immersive'),false);
  assert.equal(stage.classList.contains('bar-revealed'),false);
});

test('Metal fullscreen viewport math matches pointer.mjs mapPoint() with 0.00px error',async()=>{
  const {mapPoint}=await import('../src/renderer/pointer.mjs');

  const cases=[
    // 14" MacBook Pro (3024x1964 @ 2x) with 4K 16:9 remote desktop (top/bottom letterbox)
    {name:'3024x1964 display + 3840x2160 video',dispW:3024,dispH:1964,scale:2,fw:3840,fh:2160,expectLetterbox:true},
    // Exact native aspect match (zero letterbox, MTLLoadActionDontCare)
    {name:'3024x1964 display + 3024x1964 video',dispW:3024,dispH:1964,scale:2,fw:3024,fh:1964,expectLetterbox:false},
    // 16:10 video on 3024x1964 display (small top/bottom letterbox)
    {name:'3024x1964 display + 2560x1600 video',dispW:3024,dispH:1964,scale:2,fw:2560,fh:1600,expectLetterbox:true},
    // Near-4K 16:9 on 3024x1964 display
    {name:'3024x1964 display + 3520x1980 video',dispW:3024,dispH:1964,scale:2,fw:3520,fh:1980,expectLetterbox:true},
    // 4:3 video on 3024x1964 display (left/right pillarbox)
    {name:'3024x1964 display + 1600x1200 video',dispW:3024,dispH:1964,scale:2,fw:1600,fh:1200,expectLetterbox:true},
    // 4K external monitor @ 2x with 4K 16:9 video (exact match)
    {name:'3840x2160 display + 3840x2160 video',dispW:3840,dispH:2160,scale:2,fw:3840,fh:2160,expectLetterbox:false}
  ];

  for (const c of cases) {
    const vp=computeMetalFullscreenViewport(c.dispW,c.dispH,c.fw,c.fh);
    assert.equal(vp.letterbox,c.expectLetterbox,c.name);
    assert(vp.vx>=0 && vp.vy>=0,c.name);
    assert(vp.vx+vp.vw<=c.dispW+1e-9 && vp.vy+vp.vh<=c.dispH+1e-9,c.name);

    const rect={left:0,top:0,width:c.dispW/c.scale,height:c.dispH/c.scale};
    const interiorU=[0.5/c.fw,0.125,0.25,0.5,0.75,0.875,(c.fw-0.5)/c.fw];
    const interiorV=[0.5/c.fh,0.125,0.25,0.5,0.75,0.875,(c.fh-0.5)/c.fh];
    for (const u of interiorU) {
      for (const v of interiorV) {
        // Rendered pixel coordinate in Metal's drawable texture -> CSS points.
        const xPt=(vp.vx+u*vp.vw)/c.scale;
        const yPt=(vp.vy+v*vp.vh)/c.scale;
        const mapped=mapPoint(rect,c.fw,c.fh,xPt,yPt,false);
        assert.ok(mapped,`${c.name} (${u},${v}) must map inside video`);
        const errX=Math.abs(mapped.x-u)*c.fw;
        const errY=Math.abs(mapped.y-v)*c.fh;
        assert(errX<1e-9,`${c.name} X error ${errX}px`);
        assert(errY<1e-9,`${c.name} Y error ${errY}px`);
      }
    }
    for (const u of [0,1]) {
      for (const v of [0,1]) {
        const xPt=(vp.vx+u*vp.vw)/c.scale;
        const yPt=(vp.vy+v*vp.vh)/c.scale;
        const mapped=mapPoint(rect,c.fw,c.fh,xPt,yPt,true);
        assert.ok(mapped,`${c.name} corner (${u},${v}) must map`);
        const errX=Math.abs(mapped.x-u)*c.fw;
        const errY=Math.abs(mapped.y-v)*c.fh;
        assert(errX<1e-9,`${c.name} corner X error ${errX}px`);
        assert(errY<1e-9,`${c.name} corner Y error ${errY}px`);
      }
    }

    // Verify exact 3024x1964 + 3840x2160 geometry and letterbox hit-testing.
    if (c.dispW===3024 && c.dispH===1964 && c.fw===3840 && c.fh===2160) {
      assert.equal(vp.vx,0);
      assert.equal(vp.vy,131.5);
      assert.equal(vp.vw,3024);
      assert.equal(vp.vh,1701);
      // Inside top/bottom black bars: unclamped returns null, clamped snaps to edge.
      assert.equal(mapPoint(rect,c.fw,c.fh,756,20,false),null);
      assert.equal(mapPoint(rect,c.fw,c.fh,756,960,false),null);
      assert.deepEqual(mapPoint(rect,c.fw,c.fh,756,20,true),{x:0.5,y:0});
      assert.deepEqual(mapPoint(rect,c.fw,c.fh,756,960,true),{x:0.5,y:1});
    }
    if (vp.vx>1) {
      // Pillarbox left/right bars return null unclamped.
      assert.equal(mapPoint(rect,c.fw,c.fh,(vp.vx*0.5)/c.scale,rect.height*0.5,false),null);
      assert.equal(mapPoint(rect,c.fw,c.fh,(c.dispW-vp.vx*0.5)/c.scale,rect.height*0.5,false),null);
    }
  }
});

test('macOS fullscreen revealed .bar clears native sliding titlebar/menubar and extends hide zone',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {computeFullscreenTopInset,createFullscreenBar}=await import('../src/renderer/app.mjs');
  const css=readFileSync(path.resolve(__dirname,'../src/renderer/style.css'),'utf8');
  const perfCss=readFileSync(path.resolve(__dirname,'../src/renderer/performance.css'),'utf8');
  assert.match(css,/#stage\.fullscreen-immersive:not\(\.authentication\)\.bar-revealed\s+\.bar\s*\{[^}]*margin-top\s*:\s*var\(--fullscreen-bar-inset,\s*0px\)/);
  assert.match(perfCss,/#stage\.fullscreen-immersive:not\(\.authentication\)\.bar-revealed\s+\.perf-hud\s*\{[^}]*top\s*:\s*calc\(60px\s*\+\s*var\(--fullscreen-bar-inset,\s*0px\)\)/);

  // Notch MacBook Pro (menu bar sits in notch strip above contentView -> 38px titlebar inset).
  assert.equal(computeFullscreenTopInset({screen:{height:982},innerHeight:949},'darwin'),38);
  // Non-notch / external macOS display (menu bar + titlebar slide inside contentView -> 60px inset).
  assert.equal(computeFullscreenTopInset({screen:{height:1440},innerHeight:1440},'darwin'),60);
  // Non-macOS platforms need no top inset.
  assert.equal(computeFullscreenTopInset({screen:{height:1080},innerHeight:1080},'win32'),0);

  const props=new Map();
  const stage=new MockNode();
  stage.style={
    setProperty:(k,v)=>props.set(k,v),
    removeProperty:k=>props.delete(k)
  };
  const win=Object.assign(new EventTarget(),{screen:{height:982},innerHeight:949});
  const docEl=new EventTarget();
  const doc={activeElement:null,documentElement:docEl};
  const bar=new MockNode();
  const barTop=()=>Number.parseInt(props.get('--fullscreen-bar-inset')||'0',10);
  bar.getBoundingClientRect=()=>({x:0,y:barTop(),left:0,top:barTop(),width:1512,height:51,bottom:barTop()+51});
  let changes=0;
  const ctrl=createFullscreenBar({stage,bar,win,doc,onChange:()=>{changes++;}});

  // Enter macOS notch fullscreen: inset is 38px.
  assert.equal(ctrl.setActive(true,'darwin'),true);
  assert.equal(ctrl.topInset(),38);
  assert.equal(props.get('--fullscreen-bar-inset'),'38px');

  // Fast flick straight into macOS menu bar (documentElement mouseleave at clientY <= 0) reveals .bar.
  docEl.dispatchEvent(pointerEvent('mouseleave',{clientY:-1,buttons:1}));
  assert.equal(ctrl.isRevealed(),false,'dragging past top edge must not reveal');
  docEl.dispatchEvent(pointerEvent('mouseleave',{clientY:0,buttons:0}));
  assert.equal(ctrl.isRevealed(),true);

  // Hovering the offset buttons (y = 38..89px, well below legacy 72px) must NEVER auto-hide .bar.
  win.dispatchEvent(pointerEvent('pointermove',{clientY:88,buttons:0}));
  t.mock.timers.tick(2000);
  assert.equal(ctrl.isRevealed(),true);

  // Moving to an external non-notch display updates inset to 60px and notifies layout while revealed.
  const beforeResizeChanges=changes;
  win.screen={height:1440};
  win.innerHeight=1440;
  win.dispatchEvent(new Event('resize'));
  assert.equal(ctrl.topInset(),60);
  assert.equal(props.get('--fullscreen-bar-inset'),'60px');
  assert.equal(changes,beforeResizeChanges+1);

  // On non-notch display (.bar bottom = 111px), hovering y = 110px stays open; y = 160px hides after 500 ms.
  win.dispatchEvent(pointerEvent('pointermove',{clientY:110,buttons:0}));
  t.mock.timers.tick(2000);
  assert.equal(ctrl.isRevealed(),true);
  win.dispatchEvent(pointerEvent('pointermove',{clientY:160,buttons:0}));
  t.mock.timers.tick(500);
  assert.equal(ctrl.isRevealed(),false);

  // Leaving fullscreen removes the CSS custom property cleanly.
  ctrl.setActive(false,'darwin');
  assert.equal(ctrl.topInset(),0);
  assert.equal(props.has('--fullscreen-bar-inset'),false);
});

test('setExternalTopHover reveals .bar across native titlebar/blur and hides cleanly when cursor drops',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const {createFullscreenBar}=await import('../src/renderer/app.mjs');
  const stage=new MockNode();
  const props=new Map();
  stage.style={
    setProperty:(k,v)=>props.set(k,v),
    removeProperty:k=>props.delete(k)
  };
  const win=Object.assign(new EventTarget(),{screen:{height:982},innerHeight:945,innerWidth:1512});
  const docEl=new EventTarget();
  const doc={activeElement:null,documentElement:docEl};
  const bar=new MockNode();
  const btn=new MockNode();
  bar.append(btn);
  bar.getBoundingClientRect=()=>({x:0,y:38,left:0,top:38,width:1512,height:51,bottom:89});
  let changes=0;
  const ctrl=createFullscreenBar({stage,bar,win,doc,onChange:()=>{changes++;}});

  // Inactive controller ignores external top hover.
  assert.equal(ctrl.setExternalTopHover(true),false);
  assert.equal(ctrl.isRevealed(),false);

  ctrl.setActive(true,'darwin');
  assert.equal(changes,1);

  // Cursor previously inside remote desktop at y = 240; webview never sees y <= 3
  // because macOS notch / sliding NSTitlebarContainerView intercepts top events.
  win.dispatchEvent(pointerEvent('pointermove',{clientY:240,buttons:0}));
  assert.equal(ctrl.isRevealed(),false);

  // Main-process fullscreenTop { active: true } reveals .bar immediately.
  assert.equal(ctrl.setExternalTopHover(true),true);
  assert.equal(ctrl.isRevealed(),true);
  assert.equal(stage.classList.contains('bar-revealed'),true);
  assert.equal(changes,2);

  // Window blur while cursor is in macOS menu bar / native titlebar must NOT hide .bar.
  win.dispatchEvent(new Event('blur'));
  t.mock.timers.tick(2000);
  assert.equal(ctrl.isRevealed(),true);

  // Even a stray pointermove below effectiveHideZone while externalTopHover is true holds .bar open.
  win.dispatchEvent(pointerEvent('pointermove',{clientY:240,buttons:0}));
  t.mock.timers.tick(2000);
  assert.equal(ctrl.isRevealed(),true);

  // When OS cursor leaves keepalive zone, setExternalTopHover(false) schedules normal 500 ms hide.
  ctrl.setExternalTopHover(false);
  t.mock.timers.tick(499);
  assert.equal(ctrl.isRevealed(),true);
  t.mock.timers.tick(1);
  assert.equal(ctrl.isRevealed(),false);
  assert.equal(stage.classList.contains('bar-revealed'),false);
  assert.equal(changes,3);

  // If pointer is hovering inside .bar (clientY = 60 <= effectiveHideZone), setExternalTopHover(false)
  // keeps .bar open until pointer actually moves below effectiveHideZone.
  ctrl.setExternalTopHover(true);
  assert.equal(ctrl.isRevealed(),true);
  win.dispatchEvent(pointerEvent('pointermove',{clientY:60,buttons:0}));
  ctrl.setExternalTopHover(false);
  t.mock.timers.tick(2000);
  assert.equal(ctrl.isRevealed(),true);
  win.dispatchEvent(pointerEvent('pointermove',{clientY:200,buttons:0}));
  t.mock.timers.tick(500);
  assert.equal(ctrl.isRevealed(),false);

  // If pointer left via top edge (onTopLeave sets pointerY = 0) and then moved onto another monitor
  // without ever re-entering webview, setExternalTopHover(false) must still collapse .bar cleanly.
  docEl.dispatchEvent(pointerEvent('mouseleave',{clientY:0,buttons:0}));
  ctrl.setExternalTopHover(true);
  assert.equal(ctrl.isRevealed(),true);
  ctrl.setExternalTopHover(false);
  t.mock.timers.tick(500);
  assert.equal(ctrl.isRevealed(),false);

  // Active drag (buttons !== 0) suppresses external top reveal until mouse button is released.
  win.dispatchEvent(pointerEvent('pointerdown',{clientY:80,buttons:1}));
  win.dispatchEvent(pointerEvent('pointermove',{clientY:20,buttons:1}));
  assert.equal(ctrl.setExternalTopHover(true),false);
  assert.equal(ctrl.isRevealed(),false);
  win.dispatchEvent(pointerEvent('pointerup',{clientY:20,buttons:0}));
  assert.equal(ctrl.isRevealed(),true);
  ctrl.setExternalTopHover(false);
  win.dispatchEvent(pointerEvent('pointermove',{clientY:200,buttons:0}));
  t.mock.timers.tick(500);
  assert.equal(ctrl.isRevealed(),false);

  // Fast upward flick (clientY 48 -> 14 then mouseleave at clientY = 14) reveals immediately,
  // whereas downward or side-edge exits at clientY = 14 do NOT falsely reveal.
  win.dispatchEvent(pointerEvent('pointermove',{clientY:10,buttons:0}));
  win.dispatchEvent(pointerEvent('pointermove',{clientY:14,buttons:0}));
  docEl.dispatchEvent(pointerEvent('mouseleave',{clientY:14,buttons:0}));
  assert.equal(ctrl.isRevealed(),false,'downward motion leaving at y=14 must not reveal');

  win.dispatchEvent(pointerEvent('pointermove',{clientY:48,buttons:0}));
  win.dispatchEvent(pointerEvent('pointermove',{clientY:14,buttons:0}));
  const sideLeave=pointerEvent('mouseleave',{clientY:14,buttons:0});
  sideLeave.clientX=0;
  docEl.dispatchEvent(sideLeave);
  assert.equal(ctrl.isRevealed(),false,'left-edge side exit must not reveal');

  const topFlick=pointerEvent('mouseleave',{clientY:14,buttons:0});
  topFlick.clientX=700;
  docEl.dispatchEvent(topFlick);
  assert.equal(ctrl.isRevealed(),true,'fast upward flick leaving top edge at y=14 reveals immediately');
  ctrl.destroy();
});

test('bootApp wires fullscreenTop IPC events to reveal and auto-hide .bar and update layout',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const {bootApp}=await import('../src/renderer/app.mjs');
  const html=readFileSync(path.resolve(__dirname,'../src/renderer/index.html'),'utf8');
  const nodes=Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map(m=>[m[1],new MockNode()]));
  const bar=new MockNode();
  const stage=nodes.stage;
  stage.style={setProperty(){},removeProperty(){}};
  stage.querySelector=selector=>selector==='.bar'?bar:new MockNode();
  const video=nodes['remote-video'];
  const hud=nodes['perf-hud'];
  hud.hidden=true;
  const fullW=1512, fullH=945, barTop=38, barH=51;
  bar.getBoundingClientRect=()=>({x:0,y:barTop,left:0,top:barTop,width:fullW,height:barH,bottom:barTop+barH});
  video.getBoundingClientRect=()=>{
    const barHidden=stage.classList.contains('fullscreen-immersive') &&
      !stage.classList.contains('authentication') &&
      !stage.classList.contains('bar-revealed');
    const y=barHidden?0:barTop+barH;
    return {x:0,y,left:0,top:y,width:fullW,height:fullH-y};
  };
  hud.getBoundingClientRect=()=>({x:0,y:0,left:0,top:0,width:0,height:0});

  let app;
  const saved={
    document:global.document,window:global.window,Option:global.Option,
    ResizeObserver:global.ResizeObserver
  };
  const savedNavigator=Object.getOwnPropertyDescriptor(global,'navigator');
  t.after(()=>{
    app?.clearSession();
    for (const [k,v] of Object.entries(saved)) {
      if (v===undefined) delete global[k];
      else global[k]=v;
    }
    if (savedNavigator) Object.defineProperty(global,'navigator',savedNavigator);
    else delete global.navigator;
  });

  const commands=[];
  let listener;
  const win=Object.assign(new EventTarget(),{
    screen:{height:982},innerHeight:945,innerWidth:1512,
    localStorage:{getItem:()=>null,setItem(){}},
    uni:{
      command:(action,payload,id)=>commands.push([action,payload,id]),
      listen:fn=>{listener=fn;}
    }
  });
  global.window=win;
  global.document=Object.assign(new EventTarget(),{
    hidden:false,
    activeElement:null,
    title:'Uni Remote',
    hasFocus:()=>true,
    getElementById:id=>nodes[id]??null,
    createElement:()=>new MockNode(),
    createElementNS:()=>new MockNode()
  });
  global.Option=MockNode;
  global.ResizeObserver=class {observe(){} disconnect(){}};
  Object.defineProperty(global,'navigator',{value:{userActivation:{isActive:true}},configurable:true});
  nodes.resolution.value='3840x2160';
  nodes.fps.value='120';
  nodes['display-virtual'].checked=true;
  nodes['local-cursor'].checked=true;

  app=bootApp();
  const peer={id:'b'.repeat(64),name:'Win Host',platform:'win32',host:'192.0.2.2',port:49762};
  const baseState={
    viewerProfile:false,platform:'darwin',nativeVideo:true,name:'MacBook',
    enabled:false,addresses:['192.0.2.10'],port:peer.port,trusted:[peer],devices:[peer],
    permissions:{screen:true,input:true},fullscreen:true,session:null
  };
  const desktopSession={
    id:'desk-fs-top',role:'viewer',phase:'streaming',host:peer.host,peer,
    video:{width:3840,height:2160,fps:120,cursorMode:'local'}
  };
  const layouts=()=>commands.filter(([a])=>a==='layout').map(([,rect])=>rect);

  listener('state',{...baseState,session:{...desktopSession,phase:'negotiating'}});
  listener('begin',{id:'desk-fs-top',role:'viewer',native:true,settings:{width:3840,height:2160,fps:120}});
  listener('state',{...baseState,session:desktopSession,fullscreen:true});
  assert.equal(stage.classList.contains('fullscreen-immersive'),true);
  assert.equal(stage.classList.contains('bar-revealed'),false);
  assert.deepEqual(layouts().at(-1),[0,0,fullW,fullH,0,0,0,0]);

  // Main process reports cursor entered macOS notch / menu bar -> .bar reveals and video moves below .bar.
  listener('fullscreenTop',{active:true});
  assert.equal(stage.classList.contains('bar-revealed'),true);
  assert.deepEqual(layouts().at(-1),[0,barTop+barH,fullW,fullH-(barTop+barH),0,0,0,0]);

  // Main process reports cursor left keepalive zone -> after 500 ms .bar hides and Direct-to-Display returns.
  listener('fullscreenTop',{active:false});
  t.mock.timers.tick(500);
  assert.equal(stage.classList.contains('bar-revealed'),false);
  assert.deepEqual(layouts().at(-1),[0,0,fullW,fullH,0,0,0,0]);
});

test('main-process fullscreenTop cursor zone and monitor handle notch, non-notch, multi-display, and lifecycle cleanly',t=>{
  t.mock.timers.enable({apis:['setInterval']});
  const {classifyFullscreenTopCursor,createMacFullscreenTopMonitor}=require('../src/main/window-fullscreen.cjs');

  // 14" notch MacBook Pro: display y=0..982, fullscreen window y=37..982 (height 945).
  const notchDisplay={x:0,y:0,width:1512,height:982};
  const notchWin={x:0,y:37,width:1512,height:945};
  // Notch / macOS menu bar strip (y = 0..36) and top 4pt of webview (y = 37..41) reveal!
  for (const y of [0,10,36,37,41]) {
    assert.equal(classifyFullscreenTopCursor({cursor:{x:700,y},winBounds:notchWin,displayBounds:notchDisplay,active:false}),true,`notch y=${y} reveals`);
  }
  // Clicking remote Chrome tabs at webview clientY = 15..35 (screen y = 52..72) must NEVER falsely reveal!
  for (const y of [42,52,60,72,200]) {
    assert.equal(classifyFullscreenTopCursor({cursor:{x:700,y},winBounds:notchWin,displayBounds:notchDisplay,active:false}),false,`notch y=${y} does not false-trigger`);
  }
  // Once revealed (active=true), keepalive holds across white native titlebar (37..75) and .bar (75..126) up to win.y+115 (152).
  for (const y of [10,37,55,95,126,152]) {
    assert.equal(classifyFullscreenTopCursor({cursor:{x:700,y},winBounds:notchWin,displayBounds:notchDisplay,active:true}),true,`notch keepalive y=${y}`);
  }
  assert.equal(classifyFullscreenTopCursor({cursor:{x:700,y:153},winBounds:notchWin,displayBounds:notchDisplay,active:true}),false,'notch drops past win.y+115');

  // External / non-notch macOS display: display y=0..1440, win y=0..1440.
  const extDisplay={x:0,y:0,width:2560,height:1440};
  const extWin={x:0,y:0,width:2560,height:1440};
  assert.equal(classifyFullscreenTopCursor({cursor:{x:900,y:0},winBounds:extWin,displayBounds:extDisplay,active:false}),true);
  assert.equal(classifyFullscreenTopCursor({cursor:{x:900,y:4},winBounds:extWin,displayBounds:extDisplay,active:false}),true);
  assert.equal(classifyFullscreenTopCursor({cursor:{x:900,y:5},winBounds:extWin,displayBounds:extDisplay,active:false}),false);
  assert.equal(classifyFullscreenTopCursor({cursor:{x:900,y:15},winBounds:extWin,displayBounds:extDisplay,active:false}),false,'remote tab at y=15 must not false-trigger');
  assert.equal(classifyFullscreenTopCursor({cursor:{x:900,y:111},winBounds:extWin,displayBounds:extDisplay,active:true}),true,'non-notch keepalive covers .bar');
  assert.equal(classifyFullscreenTopCursor({cursor:{x:900,y:137},winBounds:extWin,displayBounds:extDisplay,active:true}),true);
  assert.equal(classifyFullscreenTopCursor({cursor:{x:900,y:138},winBounds:extWin,displayBounds:extDisplay,active:true}),false);

  // Multi-monitor isolation: cursor on monitor above (y < display.y) or to the right (x >= width) never triggers or keeps alive.
  assert.equal(classifyFullscreenTopCursor({cursor:{x:700,y:-10},winBounds:notchWin,displayBounds:notchDisplay,active:false}),false);
  assert.equal(classifyFullscreenTopCursor({cursor:{x:1512,y:10},winBounds:notchWin,displayBounds:notchDisplay,active:false}),false);
  assert.equal(classifyFullscreenTopCursor({cursor:{x:1512,y:10},winBounds:notchWin,displayBounds:notchDisplay,active:true}),false);
  assert.equal(classifyFullscreenTopCursor({cursor:{x:-1,y:10},winBounds:notchWin,displayBounds:notchDisplay,active:true}),false);

  // Lifecycle test for createMacFullscreenTopMonitor.
  let cursor={x:700,y:300};
  let focused=true;
  let destroyed=false;
  const events=[];
  const state={fullscreen:false,session:null};
  const win={
    isDestroyed:()=>destroyed,
    isMinimized:()=>false,
    isVisible:()=>true,
    isFocused:()=>focused,
    getBounds:()=>notchWin
  };
  const screen={
    getDisplayMatching:()=>({bounds:notchDisplay}),
    getCursorScreenPoint:()=>cursor
  };

  // Non-darwin monitor never starts.
  const win32Mon=createMacFullscreenTopMonitor({platform:'win32',win,screen,state:{fullscreen:true,session:{role:'viewer',phase:'streaming'}},onChange:v=>events.push(v)});
  assert.equal(win32Mon.sync(),false);
  assert.equal(win32Mon.isRunning(),false);

  const mon=createMacFullscreenTopMonitor({platform:'darwin',win,screen,state,onChange:v=>events.push(v),pollIntervalMs:80});
  assert.equal(mon.sync(),false);
  assert.equal(mon.isRunning(),false);

  // Login/authentication session in fullscreen must NOT run monitor.
  state.fullscreen=true;
  state.session={role:'viewer',phase:'streaming',authentication:true};
  assert.equal(mon.sync(),false);
  assert.equal(mon.isRunning(),false);

  // Desktop viewer fullscreen starts polling.
  state.session={role:'viewer',phase:'streaming'};
  assert.equal(mon.sync(),true);
  assert.equal(mon.isRunning(),true);

  // Cursor at remote tab (y=52) -> zero IPC events.
  cursor={x:700,y:52};
  t.mock.timers.tick(240);
  assert.deepEqual(events,[]);

  // Cursor enters notch (y=12) -> single edge-triggered true event.
  cursor={x:700,y:12};
  t.mock.timers.tick(240);
  assert.deepEqual(events,[true]);

  // Cursor moves down onto white native titlebar (y=60) and .bar (y=105) -> stays true without duplicate IPC.
  cursor={x:700,y:60};
  t.mock.timers.tick(80);
  cursor={x:700,y:105};
  t.mock.timers.tick(80);
  assert.deepEqual(events,[true]);

  // Cursor drops below keepalive (y=200) -> single false event.
  cursor={x:700,y:200};
  t.mock.timers.tick(160);
  assert.deepEqual(events,[true,false]);

  // Losing focus (e.g. switched Spaces) clears active cleanly and suppresses reveal while unfocused.
  cursor={x:700,y:10};
  t.mock.timers.tick(80);
  assert.deepEqual(events,[true,false,true]);
  focused=false;
  t.mock.timers.tick(80);
  assert.deepEqual(events,[true,false,true,false]);
  t.mock.timers.tick(160);
  assert.deepEqual(events,[true,false,true,false]);

  // Leaving fullscreen stops polling and clears active immediately.
  focused=true;
  t.mock.timers.tick(80);
  assert.deepEqual(events,[true,false,true,false,true]);
  state.fullscreen=false;
  assert.equal(mon.sync(),false);
  assert.equal(mon.isRunning(),false);
  assert.deepEqual(events,[true,false,true,false,true,false]);

  // Destroy cleans up silently without emitting after close.
  state.fullscreen=true;
  mon.sync();
  t.mock.timers.tick(80);
  const countBeforeDestroy=events.length;
  destroyed=true;
  mon.destroy();
  assert.equal(mon.isRunning(),false);
  assert.equal(events.length,countBeforeDestroy);
});

test('Control+Command+F fullscreen toggle shortcut is not blocked on macOS during desktop streaming',async t=>{
  const {attachInput}=await import('../src/renderer/pointer.mjs');
  const appSource=readFileSync(path.resolve(__dirname,'../src/main/app.cjs'),'utf8');
  assert.match(appSource,/before-input-event[\s\S]{0,400}key\.control\s*&&\s*!key\.alt\s*&&\s*!key\.shift\s*&&\s*key\.code===['"]KeyF['"]/);

  const savedWin=Object.getOwnPropertyDescriptor(globalThis,'window');
  const savedPerf=Object.getOwnPropertyDescriptor(globalThis,'performance');
  Object.defineProperty(globalThis,'window',{value:new EventTarget(),configurable:true});
  Object.defineProperty(globalThis,'performance',{value:{now:()=>100},configurable:true});
  t.after(()=>{
    if (savedWin) Object.defineProperty(globalThis,'window',savedWin);
    else delete globalThis.window;
    if (savedPerf) Object.defineProperty(globalThis,'performance',savedPerf);
    else delete globalThis.performance;
  });

  const makeHarness=platform=>{
    const video=Object.assign(new EventTarget(),{
      videoWidth:1920,videoHeight:1080,clientHeight:800,
      getBoundingClientRect:()=>({left:0,top:0,width:800,height:800}),
      focus(){},setPointerCapture(){},hasPointerCapture:()=>false,releasePointerCapture(){}
    });
    const sent=[];
    const reset=attachInput(video,d=>sent.push(d),{platform});
    t.after(()=>reset.stop());
    const fire=(type,init)=>{
      const ev=Object.assign(new Event(type,{cancelable:true}),init);
      video.dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    return {sent,fire};
  };

  // macOS: Control+Command+F is left local (not preventDefault'd, not sent to remote host),
  // releases any previously held modifiers via reset so they cannot stick during transition,
  // whereas Cmd+F and Ctrl+F still forward to the remote desktop.
  const mac=makeHarness('darwin');
  assert.equal(mac.fire('keydown',{code:'KeyF',metaKey:true,ctrlKey:true}),false);
  assert.equal(mac.fire('keyup',{code:'KeyF',metaKey:true,ctrlKey:true}),false);
  assert.deepEqual(mac.sent,[]);
  mac.fire('keydown',{code:'ControlLeft',ctrlKey:true});
  mac.fire('keydown',{code:'MetaLeft',ctrlKey:true,metaKey:true});
  assert.equal(mac.fire('keydown',{code:'KeyF',ctrlKey:true,metaKey:true}),false);
  assert.deepEqual(mac.sent,[
    {type:'key',code:'ControlLeft',down:true},
    {type:'key',code:'MetaLeft',down:true},
    {type:'reset'}
  ]);
  mac.sent.length=0;
  assert.equal(mac.fire('keydown',{code:'KeyF',metaKey:true,ctrlKey:false}),true);
  assert.equal(mac.fire('keydown',{code:'KeyF',metaKey:false,ctrlKey:true}),true);
  assert.deepEqual(mac.sent.map(e=>[e.code,e.down]),[['KeyF',true],['KeyF',true]]);

  // Windows: Ctrl+Win+F is forwarded normally (not hijacked as macOS fullscreen).
  const win32=makeHarness('win32');
  assert.equal(win32.fire('keydown',{code:'KeyF',metaKey:true,ctrlKey:true}),true);
  assert.deepEqual(win32.sent,[{type:'key',code:'KeyF',down:true}]);
});
