'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {runInNewContext}=require('node:vm');

// Exercise the production HUD and timeline without a window, capture or input.
class Element {
  children=[];
  dataset={};
  classList={toggle(){}};
  style={setProperty(){}};
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children=items; }
  setAttribute(k,v){this[k]=v;}
  addEventListener(){}
  get textContent(){return this.text || this.children.map(c=>c.textContent).join('');}
  set textContent(v){this.text=v;}
}
const native={transport:'metal',width:3840,height:2160,elapsedMs:1000,intervalMs:1000,frames:60,presentFps:60,fps:60};
const counts={inputMatched10s:17,inputSuperseded10s:2,inputExpired10s:0,inputPending:1};

async function makePanel(t) {
  const {createPerformancePanel}=await import('../src/renderer/performance.mjs');
  const hud=new Element();
  const previous=global.document;
  t.after(()=>{if (previous===undefined) delete global.document; else global.document=previous;});
  global.document={getElementById:id=>id==='perf-hud'?hud:null,
    createElement:()=>new Element(),createElementNS:()=>new Element()};
  const panel=createPerformancePanel();
  return {hud,panel};
}

test('negotiated rate, received pixels and the last Metal drawable remain distinct across resizes',async t=>{
  const {hud,panel}=await makePanel(t);
  const bar=hud.children.find(c=>c.children[0]?.children[0]?.textContent==='各阶段帧率 · FPS').children[0];
  const target=bar.children[1];
  const format={width:3840,height:2160,fps:60};
  panel.setTarget({...format,fps:120},true);
  panel.setFormat(format);
  panel.toggle(true);
  panel.push({...native,drawableWidth:1500,drawableHeight:844});
  assert.equal(target.textContent,'协商 60 FPS · 接收 3840×2160 · 呈现 1500×844');
  assert.match(target.title,/请求 120.*刷新率.*Metal.*物理屏幕/);
  panel.setFormat(format);
  assert.match(target.textContent,/呈现 1500×844/);
  panel.push({...native,drawableWidth:2000,drawableHeight:1125});
  assert.match(target.textContent,/呈现 2000×1125/);
  panel.push({...native,drawableWidth:1500});
  assert.match(target.textContent,/接收 3840×2160 · 呈现 —$/);
  panel.reset();
  assert.equal(target.title,'');
  assert.doesNotMatch(target.textContent,/接收|呈现/);
  panel.setTarget(format,false);
  panel.toggle(true);
  panel.push({...native,transport:'webrtc',drawableWidth:2000,drawableHeight:1125});
  assert.match(target.textContent,/请求上限/);
  assert.doesNotMatch(target.textContent,/呈现/);
});

test('partial timing keeps measured percentiles and never reports input failure',async t=>{
  const {hud,panel}=await makePanel(t);
  panel.setTarget({width:2560,height:1600,fps:120},true);
  panel.toggle(true);
  const input=hud.children.find(c=>c.className==='perf-kpis').children.at(-1);
  const note=()=>input.children[2].textContent;
  panel.push({...native,...counts,inputFrameMs:27,inputFrameP95Ms:1999,inputSamples:13});
  assert.equal(input.dataset.tone,'warn');
  assert.equal(input.children[1].textContent,'27.0');
  assert.equal(note(),'缺样 P95 1999');
  assert.match(input.title,/13 个有效样本.*\n.*100 ms.*匹配 17 个.*取代 2 个.*过期 0 个.*等待 1 个/);
  assert.doesNotMatch(input.title,/输入失败|操作失败/);
  panel.push({...native,...counts,inputSuperseded10s:0,inputExpired10s:4,inputSamples:0});
  assert.equal(note(),'计时样本缺失');
  assert.match(input.title,/0 个有效样本.*\n.*匹配 17 个.*过期 4 个/);
  panel.push({...native,...counts,inputSuperseded10s:0});
  assert.equal(input.dataset.tone,undefined);
  assert.equal(note(),'等待新帧');
  panel.push({...native,inputFrameMs:20,inputFrameP95Ms:30});
  assert.equal(note(),'P95 30.0 ms');
  assert.doesNotMatch(input.title,/过期|取代/);
  panel.reset();
  assert.equal(input.title,'');
  assert.equal(note(),'—');
  panel.setTarget({width:1920,height:1080,fps:60},false);
  panel.toggle(true);
  panel.push({transport:'webrtc',loss:4,jitterMs:1});
  assert.equal(input.dataset.tone,'bad');
  assert.equal(note(),'抖动 1.0 ms');
  assert.doesNotMatch(input.title,/计时标记/);
});

test('offline coverage separates matched, superseded, expired and pending, including zeros and gaps',()=>{
  const ids={};
  const get=id=>ids[id]??=new Element();
  get('data').textContent=JSON.stringify({comparisons:[],runs:[],session:[],samples:{
    'capture1-window-4k60':[native,{...native,...counts,elapsedMs:2000,inputSamples:0,drawableWidth:1500,drawableHeight:844}],
    'capture2-window-4k60':[native]
  }});
  runInNewContext(readFileSync(require.resolve('../scripts/diagnostics/viewer.mjs'),'utf8'),{
    document:{getElementById:get,createElement:()=>new Element()},window:{},
    getComputedStyle:()=>({getPropertyValue:()=>''}),ResizeObserver:class { observe(){} },
    matchMedia:()=>({addEventListener(){}})
  });
  assert.match(ids.detail.textContent,/计时标记近 10 秒匹配17 次近 10 秒被取代2 次近 10 秒过期0 次当前等待1 个/);
  assert.match(ids.detail.textContent,/接收视频3840 × 2160 px呈现纹理1500 × 844 px/);
  assert.match(ids.meaning.textContent,/Metal 纹理.*物理屏幕/);
  assert.match(ids.meaning.textContent,/100 ms.*标记.*2 秒/);
  ids.sample.valueAsNumber=0;
  ids.sample.oninput();
  assert.match(ids.detail.textContent,/接收视频3840 × 2160 px呈现纹理—/);
  assert.match(ids.detail.textContent,/计时标记近 10 秒匹配—近 10 秒被取代—近 10 秒过期—当前等待—/);
  ids.dataset.value='capture2-window-4k60';
  ids.dataset.onchange();
  assert.doesNotMatch(ids.meaning.textContent,/呈现尺寸/);
  assert.doesNotMatch(ids.detail.textContent,/近 10 秒过期/);
  assert.doesNotMatch(ids.meaning.textContent,/计时标记/);
});
