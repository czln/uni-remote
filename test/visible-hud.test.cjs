'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');

// Drive the real panel with synthetic reports, without a browser or a peer.
class Element {
  children=[];
  dataset={};
  classList={toggle(){}};
  setAttribute(key,value) {this[key]=value;}
  append(...items) {this.children.push(...items);}
  replaceChildren(...items) {this.children=items;}
  addEventListener() {}
}
const target={width:2560,height:1600,fps:120};
const native={...target,transport:'metal',ageSamples:1100,presentIntervalSamples:1099,
  clockBoundMs:1.3,presentFps:119.5,intervalMs:1000,lastFrameAgoMs:4.2,
  frameAgeMs:18.5,frameAgeP95Ms:38.2,
  visibleAgeP95Ms:57.3,visibleAgeOver50Pct:13.46,visibleAgeOver100Pct:0,visibleAgeDurationMs:9842};
const unavailable=['—','—','—','—'];
async function fixture(t) {
  const {createPerformancePanel}=await import('../src/renderer/performance.mjs');
  const hud=new Element();
  const previous=global.document;
  t.after(()=>{if (previous===undefined) delete global.document; else global.document=previous;});
  global.document={getElementById:id=>id==='perf-hud'?hud:null,
    createElement:()=>new Element(),createElementNS:()=>new Element()};
  const panel=createPerformancePanel();
  const section=hud.children.find(c=>c.className==='perf-visible-age');
  const cells=section.children[1].children;
  const values=()=>cells.map(c=>c.children[1].textContent);
  panel.setTarget(target,true);
  panel.toggle(true);
  return {hud,panel,section,cells,values};
}

test('time-weighted age has its own units and does not replace per-frame or input KPIs',async t=>{
  const {hud,panel,section,cells,values}=await fixture(t);
  assert.equal(section.hidden,false);
  assert.deepEqual(values(),unavailable);
  panel.push(native);
  assert.match(section.children[0].children[0].textContent,/按时间加权/);
  assert.deepEqual(cells.map(c=>c.children[0].textContent),['可见帧龄 P95','超过 50 ms','超过 100 ms','有效时长']);
  assert.match(cells[0].title,/95% 的有效时间.*未计入输入投递/);
  assert.match(cells[3].title,/近 10 秒.*下一帧.*超过 500 ms/);
  assert.deepEqual(values(),['57.3 ms','13.46%','0.00%','9.84 s']);
  assert.equal(cells[3].dataset.tone,undefined);
  const top=hud.children.find(c=>c.className==='perf-kpis').children;
  assert.equal(top.length,4);
  assert.equal(top[1].children[2].textContent,'P95 38.2 ms');
  assert.match(top[3].children[0].textContent,/输入后首帧/);
  panel.push({...native,visibleAgeP95Ms:10500,visibleAgeOver50Pct:100,
    visibleAgeOver100Pct:99.999,visibleAgeDurationMs:10000,lastFrameAgoMs:500});
  assert.deepEqual(values(),['10500 ms','100.00%','>99.99%','10.00 s']);
  panel.push({...native,visibleAgeOver50Pct:0.001,visibleAgeDurationMs:0.01});
  assert.deepEqual(values(),['57.3 ms','<0.01%','0.00%','<0.1 ms']);
});

test('missing or stale frame-age data clears the entire group, including after a hidden sample',async t=>{
  const {panel,values}=await fixture(t);
  for (const patch of [{visibleAgeP95Ms:null},{visibleAgeOver50Pct:undefined},{visibleAgeOver100Pct:NaN},
    {visibleAgeDurationMs:0},{visibleAgeDurationMs:10001},{visibleAgeP95Ms:-1},{visibleAgeP95Ms:10501},
    {visibleAgeOver50Pct:101},{visibleAgeOver100Pct:14},{visibleAgeOver100Pct:-1},
    {ageSamples:0},{clockBoundMs:null},{presentIntervalSamples:0},{presentFps:0},{lastFrameAgoMs:501}]) {
    panel.push(native);
    assert.equal(values()[0],'57.3 ms');
    panel.push({...native,...patch});
    assert.deepEqual(values(),unavailable);
  }
  panel.push({...native,frames:120});
  panel.hide();
  panel.push({...native,frames:120});
  panel.toggle(true);
  assert.deepEqual(values(),unavailable);
  panel.push({...native,frames:240,clockBoundMs:0,visibleAgeDurationMs:833});
  assert.equal(values()[3],'833 ms');
});

test('login, compatible video, and reconnects cannot reuse visible-age readings',async t=>{
  const {hud,panel,section,values}=await fixture(t);
  panel.push(native);
  panel.reset();
  assert.deepEqual(values(),unavailable);
  assert.equal(section.hidden,true);
  hud.inert=true;
  panel.toggle(true);
  panel.push(native);
  assert.equal(section.hidden,true);
  hud.inert=false;
  panel.setTarget(target,true);
  panel.toggle(true);
  panel.push({...native,authentication:true});
  assert.deepEqual(values(),unavailable);
  panel.push(native);
  assert.equal(section.hidden,false);
  panel.push({...native,transport:'webrtc'});
  assert.equal(section.hidden,true);
  assert.deepEqual(values(),unavailable);
  panel.reset();
  panel.setTarget(target,false);
  panel.toggle(true);
  panel.push(native);
  assert.equal(section.hidden,true);
  assert.deepEqual(values(),unavailable);
});
