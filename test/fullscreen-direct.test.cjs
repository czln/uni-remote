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
