'use strict';
const {readFileSync}=require('node:fs');
const path=require('node:path');

// Render the actual preferences, device buttons and session transitions with
// inert controls. No native input adapter or live peer is loaded here.
class Element extends EventTarget {
  children=[];
  parentElement={};
  classList=Object.assign(new Set(),{
    remove(name){this.delete(name);},
    toggle(name,on){if(on)this.add(name);else this.delete(name);}
  });
  append(...items){this.children.push(...items);}
  replaceChildren(...items){this.children=items;}
  focus(){document.activeElement=this;}
  setAttribute(){}
  querySelector(){return new Element();}
  getBoundingClientRect(){return {left:50,top:100,width:800,height:600};}
}
const peer={host:'192.0.2.2',port:49762,id:'a'.repeat(64),name:'测试 Mac',platform:'darwin'};
const desktop={role:'viewer',id:'A',phase:'streaming',peer,video:{width:1920,height:1080,cursorMode:'remote'}};
async function setup(t) {
  const {createUI}=await import('../src/renderer/ui.mjs');
  const html=readFileSync(path.join(__dirname,'../src/renderer/index.html'),'utf8');
  const controls=Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map(m=>[m[1],new Element()]));
  const get=id=>controls[id];
  const saved={document:global.document,window:global.window,Option:global.Option};
  t.after(()=>{for(const [k,v] of Object.entries(saved)) if(v===undefined) delete global[k]; else global[k]=v;});
  global.document=Object.assign(new EventTarget(),{hasFocus:()=>true,getElementById:get,
    createElement:()=>new Element(),createElementNS:()=>new Element()});
  global.window=Object.assign(new EventTarget(),{localStorage:{getItem:()=>null,setItem(){}}});
  global.Option=Element;
  get('host').value=peer.host;
  get('local-cursor').checked=/<input [^>]*id="local-cursor"[^>]*\bchecked\b/.test(html);
  const calls=[];
  const bar=new Element();
  get('stage').querySelector=()=>bar;
  const {render,video,setCursor}=createUI({connect:(...args)=>calls.push(args)});
  const state=(session,nativeVideo=true)=>render({platform:nativeVideo?'darwin':'win32',
    name:'测试主控',devices:[peer],session,nativeVideo,port:peer.port});
  const move=(x=450,y=400)=>video.dispatchEvent(Object.assign(new Event('pointermove'),{clientX:x,clientY:y}));
  const style=new Map();
  video.style={setProperty:(k,v)=>style.set(k,v),removeProperty:k=>style.delete(k)};
  return {state,move,video,get,calls,setCursor,bar,css:()=>style.get('--remote-cursor'),hidden:()=>video.classList.has('remote-pointer')};
}

module.exports={setup,desktop,peer};
