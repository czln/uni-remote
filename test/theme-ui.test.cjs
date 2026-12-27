'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {themePreference,normalizeTheme,windowBackground}=require('../src/main/theme-preference.cjs');

const peer={id:'a'.repeat(64),name:'测试设备',platform:'darwin',host:'192.0.2.1',port:49762};
const indexPath=path.resolve(__dirname,'../src/renderer/index.html');
const stylePath=path.resolve(__dirname,'../src/renderer/style.css');

function tempPref(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ur-theme-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'theme.json');
  const pref=themePreference(dir);
  return {dir,file,pref};
}

class Control extends EventTarget {
  children=[];
  parentElement={};
  attributes={};
  dataset={};
  classList=Object.assign(new Set(),{
    remove(name){this.delete(name);},
    contains(name){return this.has(name);},
    toggle(name,on){
      const next=on===undefined ? !this.has(name) : Boolean(on);
      if (next) this.add(name);
      else this.delete(name);
      return next;
    }
  });
  constructor(text='',value='') {
    super();
    this.textContent=text;
    this.value=value;
  }
  append(...items){
    for (const item of items) {
      if (item instanceof Control) item.parentElement=this;
      this.children.push(item);
    }
  }
  replaceChildren(...items){
    this.children=[];
    this.append(...items);
    this.value=items[0]?.value??'';
  }
  focus(){document.activeElement=this;}
  getAttribute(name){return Object.prototype.hasOwnProperty.call(this.attributes,name) ? this.attributes[name] : null;}
  setAttribute(name,value){this.attributes[name]=String(value);}
  removeAttribute(name){delete this.attributes[name];}
  hasAttribute(name){return Object.prototype.hasOwnProperty.call(this.attributes,name);}
  contains(node){
    for (let cur=node; cur instanceof Control; cur=cur.parentElement) if (cur===this) return true;
    return false;
  }
  closest(selector){
    if (typeof selector!=='string') return null;
    const parts=selector.split(',').map(s=>s.trim());
    for (let cur=this; cur instanceof Control; cur=cur.parentElement) {
      for (const part of parts) {
        if (part.startsWith('#') && cur.id===part.slice(1)) return cur;
        if (part.startsWith('.') && cur.classList.has(part.slice(1))) return cur;
        if (part==='button' && cur.tagName==='BUTTON') return cur;
      }
    }
    return null;
  }
  querySelector(){return new Control();}
  showModal(){this.open=true;}
  close(){this.open=false;}
}

async function setupUI(t,actions={},localStorage) {
  const {createUI}=await import('../src/renderer/ui.mjs');
  const html=fs.readFileSync(indexPath,'utf8');
  const nodes={};
  for (const match of html.matchAll(/\bid="([^"]+)"/g)) {
    const node=new Control();
    node.id=match[1];
    nodes[match[1]]=node;
  }
  const get=id=>nodes[id];
  const root=new Control();
  root.id='html';
  const body=new Control();
  body.id='body';
  // Mirror key parent-child containment from index.html for outside-click checks.
  for (const id of ['permissions-close','permit-screen','permit-input','access-hint','permission-tip']) {
    if (get(id)) get(id).parentElement=get('permissions');
  }
  if (get('permissions-trigger-label')) get('permissions-trigger-label').parentElement=get('permissions-trigger');
  for (const id of ['advanced-close','latest-frame-choice','latest-frame','local-cursor',
    'encoder-slots-choice','encoder-slots','virtual-exclusive-choice','virtual-exclusive','display-mode-hint']) {
    if (get(id)) get(id).parentElement=get('advanced-panel');
  }
  if (get('advanced-summary')) get('advanced-summary').parentElement=get('advanced-trigger');

  const saved={document:global.document,window:global.window,Option:global.Option};
  t.after(()=>{
    for (const [k,v] of Object.entries(saved)) if (v===undefined) delete global[k]; else global[k]=v;
  });
  global.document=Object.assign(new EventTarget(),{
    documentElement:root,
    body,
    getElementById:get,
    hasFocus:()=>true,
    createElement:tag=>Object.assign(new Control(),{tagName:String(tag || '').toUpperCase()}),
    createElementNS:()=>new Control()
  });
  global.window=new EventTarget();
  global.window.localStorage=localStorage;
  global.Option=Control;

  get('theme-mode').value='system';
  get('resolution').value='2560x1600';
  get('fps').value='60';
  get('encoder-slots').value='2';
  get('display-virtual').checked=false;
  get('local-cursor').checked=true;
  get('latest-frame').checked=false;
  get('permissions').setAttribute('data-mode','popover');
  get('permissions').setAttribute('data-open','false');
  get('permissions-trigger').setAttribute('aria-expanded','false');
  get('advanced-panel').setAttribute('data-open','false');
  get('advanced-trigger').setAttribute('aria-expanded','false');
  get('advanced-summary').textContent='2帧';

  const calls=[];
  const ui=createUI(new Proxy(actions,{get:(target,key)=>target[key]??((...args)=>calls.push([key,...args]))}));
  const render=(changes={})=>ui.render({
    viewerProfile:false,
    platform:'darwin',
    nativeVideo:true,
    name:'测试主机',
    version:'0.4.31',
    enabled:false,
    fullscreen:false,
    addresses:['192.0.2.10'],
    port:peer.port,
    trusted:[peer],
    devices:[peer],
    permissions:{screen:true,input:true},
    canPost:true,
    loginItem:{available:true,enabled:false},
    firstLogin:{installed:false,eligible:false,enabledPeer:null},
    session:null,
    ...changes
  });
  const click=id=>{
    const node=get(id);
    if (typeof node.onclick==='function') {
      node.onclick({isTrusted:true,currentTarget:node,target:node,stopPropagation(){},preventDefault(){}});
    } else {
      node.dispatchEvent(new Event('click',{bubbles:true,cancelable:true}));
    }
  };
  const escape=(modifiers={})=>{
    const event=Object.assign(new Event('keydown',{cancelable:true}),{key:'Escape',code:'Escape',...modifiers});
    document.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const manual=(host=peer.host)=>{
    get('host').value=host;
    get('manual').onsubmit({preventDefault(){}});
  };
  const connectDevice=(index=0)=>get('devices').children[index].children.at(-1).onclick();
  return {ui,root,body,get,render,calls,click,escape,manual,connectDevice};
}

// ==================== Main Process Theme Preference ====================

test('normalizeTheme and windowBackground enforce valid modes and theme backgrounds',()=>{
  assert.equal(normalizeTheme('system'),'system');
  assert.equal(normalizeTheme('dark'),'dark');
  assert.equal(normalizeTheme('light'),'light');
  for (const invalid of ['','auto','DARK','Light',null,undefined,0,1,true,false,{},['dark']]) {
    assert.equal(normalizeTheme(invalid),'system');
  }
  assert.equal(windowBackground(true),'#0f1013');
  assert.equal(windowBackground(false),'#f5f6f8');
  assert.equal(windowBackground(undefined),'#f5f6f8');
});

test('themePreference defaults to system, persists dark/light/system atomically with 0o600, and rejects invalid names',t=>{
  const {dir,file,pref}=tempPref(t);
  assert.equal(pref.read(),'system');

  for (const mode of ['dark','light','system']) {
    pref.save(mode);
    assert.equal(pref.read(),mode);
    assert.equal(fs.readFileSync(file,'utf8'),JSON.stringify({theme:mode}));
    if (process.platform!=='win32') assert.equal(fs.statSync(file).mode&0o777,0o600);
    assert.deepEqual(fs.readdirSync(dir),['theme.json']);
  }

  pref.save('dark');
  for (const invalid of ['','auto','DARK','Light',null,undefined,1,true,{},['light']]) {
    assert.throws(()=>pref.save(invalid),/主题设置无效/);
  }
  assert.equal(pref.read(),'dark');
  assert.deepEqual(fs.readdirSync(dir),['theme.json']);
});

test('themePreference falls back to system for corrupt JSON, invalid payloads, oversized files, and loose permissions',t=>{
  const {file,pref}=tempPref(t);
  const exact64='{"theme":"dark","p":"'+'x'.repeat(64-'{"theme":"dark","p":""}'.length)+'"}';
  assert.equal(exact64.length,64);
  fs.writeFileSync(file,exact64,{mode:0o600});
  assert.equal(pref.read(),'dark');

  const over64='{"theme":"dark","p":"'+'x'.repeat(65-'{"theme":"dark","p":""}'.length)+'"}';
  assert.equal(over64.length,65);
  for (const raw of ['','{','not-json','null','[]','"dark"','{}','{"theme":"auto"}','{"theme":1}',over64,' '.repeat(256)]) {
    fs.writeFileSync(file,raw,{mode:0o600});
    assert.equal(pref.read(),'system',raw.slice(0,32));
  }

  if (process.platform!=='win32') {
    for (const mode of [0o644,0o640,0o604,0o620]) {
      pref.save('light');
      fs.chmodSync(file,mode);
      assert.equal(pref.read(),'system',mode.toString(8));
    }
  }
});

test('themePreference ignores symlinks and hardlinks, never writes through them, and cleans temp files on failure',t=>{
  if (process.platform!=='win32') {
    for (const link of [fs.symlinkSync,fs.linkSync]) {
      const {dir,file,pref}=tempPref(t);
      const other=path.join(dir,'other');
      fs.writeFileSync(other,'{"theme":"dark"}',{mode:0o600});
      link(other,file);
      assert.equal(pref.read(),'system');
      pref.save('light');
      assert.equal(pref.read(),'light');
      assert.equal(fs.readFileSync(other,'utf8'),'{"theme":"dark"}');
      assert(fs.lstatSync(file).isFile() && !fs.lstatSync(file).isSymbolicLink());
      assert.equal(fs.lstatSync(file).nlink,1);
      assert.deepEqual(fs.readdirSync(dir).sort(),['other','theme.json']);
    }
  }
  const {dir,file,pref}=tempPref(t);
  fs.mkdirSync(file);
  assert.throws(()=>pref.save('dark'));
  assert.deepEqual(fs.readdirSync(dir),['theme.json']);
  assert.equal(pref.read(),'system');
});

// ==================== HTML & CSS Invariants ====================

test('index.html exposes Scheme B theme, permissions, and advanced controls without legacy assets or inline code',()=>{
  const html=fs.readFileSync(indexPath,'utf8');
  assert.match(html,/http-equiv="Content-Security-Policy"[^>]*default-src 'none'/);
  assert.doesNotMatch(html,/<style\b/i);
  assert.doesNotMatch(html,/devices\.svg/i);
  for (const script of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
    assert.equal(script[1].trim(),'');
  }

  const themeSelect=html.match(/<select\b[^>]*\bid="theme-mode"[^>]*>([\s\S]*?)<\/select>/);
  assert(themeSelect,'missing #theme-mode select');
  assert.match(themeSelect[1],/<option\b[^>]*\bvalue="system"[^>]*\bselected\b/);
  assert.match(themeSelect[1],/<option\b[^>]*\bvalue="dark"[^>]*>/);
  assert.match(themeSelect[1],/<option\b[^>]*\bvalue="light"[^>]*>/);
  assert.equal([...themeSelect[1].matchAll(/<option\b/g)].length,3);

  for (const id of ['permissions-trigger','permissions-trigger-label','permissions-close','permissions',
    'advanced-trigger','advanced-panel','advanced-close','advanced-summary',
    'virtual-exclusive-choice','virtual-exclusive']) {
    assert.match(html,new RegExp(`\\bid="${id}"`),`missing #${id}`);
  }
  assert.match(html,/\bid="permissions"[^>]*data-mode="popover"[^>]*data-open="false"/);
  assert.match(html,/\bid="advanced-panel"[^>]*data-open="false"/);
  assert.doesNotMatch(html,/微调/);
  assert.match(html,/<button\b[^>]*\bid="advanced-trigger"[^>]*>[\s\S]*?<span>高级设置<\/span>/);
  const advPanel=html.match(/<div\b[^>]*\bid="advanced-panel"[^>]*>([\s\S]*?)<\/div>\s*<\/div>\s*<\/div>/);
  assert(advPanel,'missing #advanced-panel contents');
  assert.match(advPanel[1],/<div\b[^>]*class="popover-head"[^>]*>[\s\S]*?<span>高级设置<\/span>/);
  assert.match(advPanel[1],/\bid="advanced-close"[^>]*aria-label="关闭高级设置"/);
  assert.match(advPanel[1],/<input\b[^>]*type="checkbox"[^>]*\bid="virtual-exclusive"[^>]*\bchecked\b/);
  assert.match(advPanel[1],/使用独立主屏时关闭物理屏[\s\S]*仅对 Windows 有效/);
});

test('style.css defines explicit dark/light/system theme selectors, macOS chrome clearance, and fullscreen-immersive rules',()=>{
  const css=fs.readFileSync(stylePath,'utf8');
  assert.doesNotMatch(css,/devices\.svg/i);
  assert.match(css,/:root\[data-theme="dark"\]\s*\{/);
  assert.match(css,/:root\[data-theme="light"\]\s*\{/);
  assert.match(css,/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)/);
  assert.match(css,/body\.platform-darwin:not\(\.is-fullscreen\)\s+\.topbar\s*\{[^}]*padding-left:\s*84px/);
  assert.match(css,/body\.platform-darwin:not\(\.is-fullscreen\)\s+\.bar\s*\{[^}]*padding-left:\s*84px/);
  assert.match(css,/\.permissions-panel\[data-mode="popover"\]/);
  assert.match(css,/\.permissions-panel\[data-mode="inline"\]/);
  assert.match(css,/#stage\.fullscreen-immersive:not\(\.authentication\):not\(\.bar-revealed\)\s+\.bar\s*\{\s*display:\s*none;/);
  assert.match(css,/#stage\.fullscreen-immersive:not\(\.authentication\)\.bar-revealed\s+\.bar\s*\{[^}]*var\(--fullscreen-bar-inset,\s*0px\)/);
  assert.match(css,/\.bar\s*\{[^}]*min-height:\s*51px/);
});

// ==================== UI Theme Behavior ====================

test('theme switcher cycles system -> dark -> light -> system, updates data-theme, persists, and notifies main',async t=>{
  const data=new Map();
  const storage={getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v)};
  const {root,get,render,calls}=await setupUI(t,{},storage);
  render();
  const select=get('theme-mode');
  assert.equal(select.value,'system');
  assert.equal(root.getAttribute('data-theme'),null);

  select.value='dark';
  select.onchange();
  assert.equal(root.getAttribute('data-theme'),'dark');
  assert.equal(data.get('uni-remote.theme'),'dark');
  assert.deepEqual(calls,[['setTheme','dark']]);

  select.value='light';
  select.onchange();
  assert.equal(root.getAttribute('data-theme'),'light');
  assert.equal(data.get('uni-remote.theme'),'light');
  assert.deepEqual(calls,[['setTheme','dark'],['setTheme','light']]);

  // A new window restores the saved preference from localStorage immediately.
  const next=await setupUI(t,{},storage);
  assert.equal(next.get('theme-mode').value,'light');
  assert.equal(next.root.getAttribute('data-theme'),'light');

  next.get('theme-mode').value='system';
  next.get('theme-mode').onchange();
  assert.equal(next.root.hasAttribute('data-theme'),false);
  assert.equal(data.get('uni-remote.theme'),'system');
  assert.deepEqual(next.calls,[['setTheme','system']]);
});

test('theme switching works in viewerProfile mode even though host controls are blocked',async t=>{
  const data=new Map();
  const storage={getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v)};
  const {root,get,render,calls}=await setupUI(t,{},storage);
  render({viewerProfile:true});
  const select=get('theme-mode');
  select.value='dark';
  select.onchange();
  assert.equal(root.getAttribute('data-theme'),'dark');
  assert.equal(data.get('uni-remote.theme'),'dark');
  assert.deepEqual(calls,[['setTheme','dark']]);

  select.value='system';
  select.onchange();
  assert.equal(root.getAttribute('data-theme'),null);
  assert.deepEqual(calls,[['setTheme','dark'],['setTheme','system']]);
});

test('theme switcher survives unavailable localStorage with a warning toast and keeps working in memory',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const denied=()=>{throw Error('storage denied');};
  const {root,get,render,calls}=await setupUI(t,{},{getItem:denied,setItem:denied});
  render();
  assert.equal(get('theme-mode').value,'system');
  assert.equal(root.getAttribute('data-theme'),null);

  get('theme-mode').value='dark';
  get('theme-mode').onchange();
  assert.equal(root.getAttribute('data-theme'),'dark');
  assert.deepEqual(calls,[['setTheme','dark']]);
  assert.equal(get('toast').hidden,false);
  assert.match(get('notice').textContent,/无法保存.*主题|主题/);
});

test('theme syncs from state.theme updates without triggering redundant setTheme IPC calls',async t=>{
  const data=new Map();
  const storage={getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v)};
  const {root,get,render,calls}=await setupUI(t,{},storage);

  render({theme:'dark'});
  assert.equal(get('theme-mode').value,'dark');
  assert.equal(root.getAttribute('data-theme'),'dark');
  assert.equal(data.get('uni-remote.theme'),'dark');
  assert.deepEqual(calls,[]);

  render({theme:'light'});
  assert.equal(get('theme-mode').value,'light');
  assert.equal(root.getAttribute('data-theme'),'light');
  assert.equal(data.get('uni-remote.theme'),'light');
  assert.deepEqual(calls,[]);

  // Re-rendering with the same server theme does not clobber a subsequent local user selection.
  get('theme-mode').value='dark';
  get('theme-mode').onchange();
  assert.deepEqual(calls,[['setTheme','dark']]);
  render({theme:'light'});
  assert.equal(get('theme-mode').value,'dark');
  assert.equal(root.getAttribute('data-theme'),'dark');

  render({theme:'system'});
  assert.equal(get('theme-mode').value,'system');
  assert.equal(root.hasAttribute('data-theme'),false);
  assert.deepEqual(calls,[['setTheme','dark']]);

  // Invalid theme values from state are ignored safely.
  render({theme:'invalid-mode'});
  assert.equal(get('theme-mode').value,'system');
  assert.equal(root.hasAttribute('data-theme'),false);
});

// ==================== Permissions Dual-Mode Behavior ====================

test('macOS permissions panel switches cleanly between popover and automatic inline banner modes',async t=>{
  const {get,render,click}=await setupUI(t);
  const trigger=get('permissions-trigger');
  const triggerLabel=get('permissions-trigger-label');
  const panel=get('permissions');

  // 1. macOS disabled + missing permissions -> popover mode with needs-grant badge; trigger toggles data-open.
  render({platform:'darwin',viewerProfile:false,enabled:false,permissions:{screen:false,input:false}});
  assert.equal(trigger.hidden,false);
  assert.equal(panel.hidden,false);
  assert.equal(trigger.classList.has('needs-grant'),true);
  assert.match(triggerLabel.textContent,/2/);
  assert.equal(panel.getAttribute('data-mode'),'popover');
  assert.equal(panel.getAttribute('data-open'),'false');
  assert.equal(trigger.getAttribute('aria-expanded'),'false');
  assert.equal(get('permission-tip').hidden,true);

  click('permissions-trigger');
  assert.equal(panel.getAttribute('data-open'),'true');
  assert.equal(trigger.getAttribute('aria-expanded'),'true');

  click('permissions-close');
  assert.equal(panel.getAttribute('data-open'),'false');
  assert.equal(trigger.getAttribute('aria-expanded'),'false');

  click('permissions-trigger');
  assert.equal(panel.getAttribute('data-open'),'true');
  click('permissions-trigger');
  assert.equal(panel.getAttribute('data-open'),'false');

  // 2. macOS enabled + missing permissions -> automatic inline mode.
  render({platform:'darwin',viewerProfile:false,enabled:true,permissions:{screen:true,input:false}});
  assert.equal(trigger.hidden,false);
  assert.equal(panel.hidden,false);
  assert.equal(trigger.classList.has('needs-grant'),true);
  assert.match(triggerLabel.textContent,/1/);
  assert.equal(panel.getAttribute('data-mode'),'inline');
  assert.equal(panel.getAttribute('data-open'),'true');
  assert.equal(trigger.getAttribute('aria-expanded'),'false');
  assert.equal(get('permission-tip').hidden,false);

  // Posting denied on input also counts as missing and keeps inline mode.
  render({platform:'darwin',viewerProfile:false,enabled:true,permissions:{screen:true,input:true},canPost:false});
  assert.equal(trigger.classList.has('needs-grant'),true);
  assert.equal(panel.getAttribute('data-mode'),'inline');
  assert.equal(get('permission-tip').hidden,false);

  // 3. macOS enabled + all granted -> returns to popover mode without needs-grant badge.
  render({platform:'darwin',viewerProfile:false,enabled:true,permissions:{screen:true,input:true},canPost:true});
  assert.equal(trigger.hidden,false);
  assert.equal(panel.hidden,false);
  assert.equal(trigger.classList.has('needs-grant'),false);
  assert.equal(triggerLabel.textContent,'权限');
  assert.equal(panel.getAttribute('data-mode'),'popover');
  assert.equal(panel.getAttribute('data-open'),'false');
  assert.equal(get('permission-tip').hidden,true);
});

test('permissions trigger and panel stay hidden on win32 and in viewerProfile mode',async t=>{
  const {get,render}=await setupUI(t);

  render({platform:'win32',viewerProfile:false,enabled:true,permissions:{screen:false,input:false}});
  assert.equal(get('permissions-trigger').hidden,true);
  assert.equal(get('permissions').hidden,true);

  render({platform:'darwin',viewerProfile:true,enabled:true,permissions:{screen:false,input:false}});
  assert.equal(get('permissions-trigger').hidden,true);
  assert.equal(get('permissions').hidden,true);
});

// ==================== Advanced Popover & Body Chrome Classes ====================

test('advanced popover toggles data-open/aria-expanded, dismisses via close button or Escape, and reflects 2帧 vs 1帧 summary',async t=>{
  const data=new Map();
  const storage={getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v)};
  const {get,render,calls,click,escape}=await setupUI(t,{},storage);
  render({platform:'darwin',nativeVideo:true,fullscreen:true,enabled:false,permissions:{screen:false,input:true}});

  const trigger=get('advanced-trigger');
  const panel=get('advanced-panel');
  const summary=get('advanced-summary');

  assert.equal(panel.getAttribute('data-open'),'false');
  assert.equal(trigger.getAttribute('aria-expanded'),'false');
  assert.match(summary.textContent,/2帧/);

  // Toggle open and closed via trigger.
  click('advanced-trigger');
  assert.equal(panel.getAttribute('data-open'),'true');
  assert.equal(trigger.getAttribute('aria-expanded'),'true');

  click('advanced-trigger');
  assert.equal(panel.getAttribute('data-open'),'false');
  assert.equal(trigger.getAttribute('aria-expanded'),'false');

  // Dismiss via close button.
  click('advanced-trigger');
  assert.equal(panel.getAttribute('data-open'),'true');
  click('advanced-close');
  assert.equal(panel.getAttribute('data-open'),'false');
  assert.equal(trigger.getAttribute('aria-expanded'),'false');

  // Dismiss via Escape before triggering fullscreen exit.
  click('advanced-trigger');
  assert.equal(panel.getAttribute('data-open'),'true');
  escape();
  assert.equal(panel.getAttribute('data-open'),'false');
  assert.equal(trigger.getAttribute('aria-expanded'),'false');
  assert.deepEqual(calls,[]);

  // Mutual exclusion with permissions popover.
  click('permissions-trigger');
  assert.equal(get('permissions').getAttribute('data-open'),'true');
  click('advanced-trigger');
  assert.equal(panel.getAttribute('data-open'),'true');
  assert.equal(get('permissions').getAttribute('data-open'),'false');

  // Summary reflects 1帧 vs 2帧, optional latest-frame suffix, and falls back to 2帧 at 30 FPS.
  get('encoder-slots').value='1';
  get('encoder-slots').onchange();
  assert.equal(summary.textContent,'1帧');

  get('latest-frame').checked=true;
  get('latest-frame').onchange();
  assert.equal(summary.textContent,'1帧 · 最新');

  get('fps').value='30';
  get('fps').onchange();
  assert.equal(summary.textContent,'2帧');

  get('fps').value='60';
  get('fps').onchange();
  assert.equal(summary.textContent,'1帧 · 最新');

  get('latest-frame').checked=false;
  get('latest-frame').onchange();
  assert.equal(summary.textContent,'1帧');

  get('encoder-slots').value='2';
  get('encoder-slots').onchange();
  assert.equal(summary.textContent,'2帧');

  // Starting a session closes open popovers.
  assert.equal(panel.getAttribute('data-open'),'true');
  render({session:{role:'viewer',id:'s1',phase:'connecting',peer,host:peer.host}});
  assert.equal(panel.getAttribute('data-open'),'false');
  assert.equal(trigger.getAttribute('aria-expanded'),'false');
});

test('popovers dismiss on outside click, Escape, trust dialog open, and profile switch; inline trigger focuses ungranted item',async t=>{
  const {get,render,calls,click,escape}=await setupUI(t);
  const dispatchOutsideClick=node=>{
    const ev=new Event('click',{bubbles:true,cancelable:true});
    Object.defineProperty(ev,'target',{value:node});
    document.dispatchEvent(ev);
  };

  render({platform:'darwin',nativeVideo:true,fullscreen:true,enabled:false,permissions:{screen:false,input:true}});

  // Clicking inside permissions popover keeps it open; clicking outside dismisses it.
  click('permissions-trigger');
  assert.equal(get('permissions').getAttribute('data-open'),'true');
  dispatchOutsideClick(get('permit-screen'));
  assert.equal(get('permissions').getAttribute('data-open'),'true');
  dispatchOutsideClick(get('host'));
  assert.equal(get('permissions').getAttribute('data-open'),'false');
  assert.equal(get('permissions-trigger').getAttribute('aria-expanded'),'false');

  // Escape closes permissions popover and returns focus without exiting fullscreen.
  click('permissions-trigger');
  assert.equal(escape(),true);
  assert.equal(get('permissions').getAttribute('data-open'),'false');
  assert.equal(document.activeElement,get('permissions-trigger'));
  assert.deepEqual(calls,[]);

  // Clicking inside advanced panel keeps it open; clicking outside dismisses it.
  click('advanced-trigger');
  assert.equal(get('advanced-panel').getAttribute('data-open'),'true');
  dispatchOutsideClick(get('encoder-slots'));
  assert.equal(get('advanced-panel').getAttribute('data-open'),'true');
  dispatchOutsideClick(get('virtual-exclusive'));
  assert.equal(get('advanced-panel').getAttribute('data-open'),'true');
  dispatchOutsideClick(get('host'));
  assert.equal(get('advanced-panel').getAttribute('data-open'),'false');

  // Opening trust modal closes open popover.
  click('advanced-trigger');
  assert.equal(get('advanced-panel').getAttribute('data-open'),'true');
  click('manage');
  assert.equal(get('advanced-panel').getAttribute('data-open'),'false');
  click('trust-close');

  // Switching viewerProfile closes open popover.
  click('advanced-trigger');
  assert.equal(get('advanced-panel').getAttribute('data-open'),'true');
  render({viewerProfile:true});
  assert.equal(get('advanced-panel').getAttribute('data-open'),'false');

  // Inline permissions trigger focuses the first missing permission button.
  render({viewerProfile:false,enabled:true,permissions:{screen:true,input:false}});
  assert.equal(get('permissions').getAttribute('data-mode'),'inline');
  click('permissions-trigger');
  assert.equal(document.activeElement,get('permit-input'));
  assert.equal(get('permissions-trigger').getAttribute('aria-expanded'),'false');
});

test('document.body tracks platform-darwin and is-fullscreen classes accurately',async t=>{
  const {body,render}=await setupUI(t);

  render({platform:'darwin',fullscreen:false});
  assert.equal(body.classList.has('platform-darwin'),true);
  assert.equal(body.classList.has('is-fullscreen'),false);

  render({platform:'darwin',fullscreen:true});
  assert.equal(body.classList.has('platform-darwin'),true);
  assert.equal(body.classList.has('is-fullscreen'),true);

  render({platform:'win32',fullscreen:false});
  assert.equal(body.classList.has('platform-darwin'),false);
  assert.equal(body.classList.has('is-fullscreen'),false);

  render({platform:'win32',fullscreen:true});
  assert.equal(body.classList.has('platform-darwin'),false);
  assert.equal(body.classList.has('is-fullscreen'),true);
});

// ==================== Virtual Exclusive Display Option ====================

test('virtual-exclusive defaults to checked, persists in localStorage, and handles corrupt or unavailable storage',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const data=new Map();
  const storage={getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v)};

  // Unset storage defaults to checked=true even on a fresh DOM node.
  const first=await setupUI(t,{},storage);
  first.render();
  const box=first.get('virtual-exclusive');
  assert.equal(box.checked,true);

  // Unchecking persists '0' and restores checked=false in a new window.
  box.checked=false;
  box.onchange();
  assert.equal(data.get('uni-remote.virtualExclusive'),'0');

  const second=await setupUI(t,{},storage);
  second.render();
  assert.equal(second.get('virtual-exclusive').checked,false);

  // Re-checking persists '1' and restores checked=true in a new window.
  second.get('virtual-exclusive').checked=true;
  second.get('virtual-exclusive').onchange();
  assert.equal(data.get('uni-remote.virtualExclusive'),'1');

  const third=await setupUI(t,{},storage);
  third.render();
  assert.equal(third.get('virtual-exclusive').checked,true);

  // Corrupted storage value falls back safely to default true.
  data.set('uni-remote.virtualExclusive','corrupt');
  const fourth=await setupUI(t,{},storage);
  fourth.render();
  assert.equal(fourth.get('virtual-exclusive').checked,true);

  // Unavailable storage keeps default true, stays toggleable in memory, and surfaces a warning toast.
  const denied=()=>{throw Error('storage denied');};
  const noStore=await setupUI(t,{},{getItem:denied,setItem:denied});
  noStore.render();
  assert.equal(noStore.get('virtual-exclusive').checked,true);
  noStore.get('virtual-exclusive').checked=false;
  noStore.get('virtual-exclusive').onchange();
  assert.equal(noStore.get('toast').hidden,false);
  assert.match(noStore.get('notice').textContent,/无法保存.*物理屏/);
  noStore.get('display-virtual').checked=true;
  noStore.manual();
  assert.equal(noStore.calls[0][3].virtual,true);
  assert.equal('virtualExclusive' in noStore.calls[0][3],false);
});

test('quality() emits virtualExclusive: true only when virtual display mode is selected and virtual-exclusive is checked',async t=>{
  const data=new Map();
  const storage={getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v)};
  const {get,render,calls,manual,connectDevice}=await setupUI(t,{},storage);
  render();

  // Default state: original display + virtual-exclusive checked -> omit virtualExclusive.
  assert.equal(get('display-virtual').checked,false);
  assert.equal(get('virtual-exclusive').checked,true);
  manual();
  assert.equal('virtual' in calls[0][3],false);
  assert.equal('virtualExclusive' in calls[0][3],false);

  // Original display + virtual-exclusive unchecked -> omit virtualExclusive.
  get('virtual-exclusive').checked=false;
  get('virtual-exclusive').onchange();
  connectDevice();
  assert.equal('virtual' in calls[1][3],false);
  assert.equal('virtualExclusive' in calls[1][3],false);

  // Virtual display + virtual-exclusive unchecked -> virtual: true, omit virtualExclusive.
  get('display-virtual').checked=true;
  manual();
  assert.equal(calls[2][3].virtual,true);
  assert.equal('virtualExclusive' in calls[2][3],false);

  // Virtual display + virtual-exclusive checked -> virtual: true AND virtualExclusive: true (including at 30 FPS & via device card).
  get('virtual-exclusive').checked=true;
  get('virtual-exclusive').onchange();
  manual();
  assert.deepEqual(calls[3][3],{width:2560,height:1600,fps:60,cursorMode:'local',virtual:true,virtualExclusive:true});

  get('fps').value='30';
  get('fps').onchange();
  connectDevice();
  assert.deepEqual(calls[4][3],{width:2560,height:1600,fps:30,cursorMode:'local',virtual:true,virtualExclusive:true});
});
