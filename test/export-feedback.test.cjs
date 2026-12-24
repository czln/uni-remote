'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');

// Drive the same HUD used above the Metal surface. No BrowserWindow or native events.
class Element {
  children=[];
  dataset={};
  classList={toggle(){}};
  handlers={};
  setAttribute(key,value) {this[key]=value;}
  append(...items) {this.children.push(...items);}
  replaceChildren(...items) {this.children=items;}
  addEventListener(name,handler) {this.handlers[name]=handler;}
  get textContent() {return this.text??this.children.map(item=>item.textContent).join('');}
  set textContent(text) {this.text=text;}
  find(key,value) {
    if (this[key]===value) return this;
    for (const node of this.children) {
      const match=node.find(key,value);
      if (match) return match;
    }
  }
}

const native={transport:'metal',width:2560,height:1600,presentFps:60,fps:60,intervalMs:1000};
async function fixture(t) {
  const {createPerformancePanel}=await import('../src/renderer/performance.mjs');
  const hud=new Element();
  const saved=global.document;
  t.after(()=>{if(saved===undefined) delete global.document;else global.document=saved;});
  global.document={getElementById:id=>id==='perf-hud'?hud:null,createElement:()=>new Element(),
    createElementNS:()=>new Element()};
  const calls=[];
  const panel=createPerformancePanel({onExport:()=>{calls.push('save');return true;}});
  const button=hud.find('id','perf-export');
  const result=hud.find('id','perf-export-feedback');
  panel.setTarget({width:2560,height:1600,fps:60},true);
  panel.toggle(true);
  return {panel,hud,button,result,calls,click:()=>button.handlers.click({stopPropagation(){}})};
}

test('feedback is inside the panel, survives live samples, and expires from the latest export only',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {panel,hud,button,result,calls,click}=await fixture(t);
  assert.equal(hud.find('className','perf-meta').find('id',result.id),result);
  assert.equal(result.role,'status');
  assert.equal(button['aria-describedby'],result.id);
  click();
  assert.match(result.textContent,/等待第一批/);
  assert.equal(calls.length,0);
  panel.push({...native,elapsedMs:1000,frames:60});
  click();click();
  assert.equal(calls.length,1);
  assert.equal(result.textContent,'');
  assert.equal(button.disabled,true);
  panel.exportResult('已导出本次会话的性能采样。');
  panel.push({...native,elapsedMs:2000,frames:120});
  assert.equal(button.disabled,false);
  assert.match(result.textContent,/已导出/);
  t.mock.timers.tick(6000);
  click();
  panel.exportResult('文件已存在，请改用新文件名导出。');
  t.mock.timers.tick(500);
  assert.match(result.textContent,/文件已存在/);
  t.mock.timers.tick(6000);
  assert.equal(result.textContent,'');
  click();panel.exportResult('');
  assert.equal(button.disabled,false);
  assert.equal(result.textContent,'');
});

test('the inactive HUD rejects export and discards feedback on login and reconnect',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {panel,hud,button,result,calls,click}=await fixture(t);
  panel.push(native);
  click();panel.exportResult('无法保存采样，请检查位置和写入权限。');
  assert.match(result.textContent,/无法保存/);
  panel.reset();
  assert.equal(result.textContent,'');
  click();
  hud.inert=true;
  panel.toggle(true);
  click();
  assert.equal(calls.length,1);
  assert.equal(result.textContent,'');
  assert.equal(button.disabled,false);
  hud.inert=false;
  panel.push({...native,transport:'webrtc'});
  click();
  assert.equal(button.disabled,true);
  panel.reset();
  panel.exportResult('已导出本次会话的性能采样。');
  assert.equal(result.textContent,'');
  assert.equal(button.disabled,false);
  assert.equal(hud.hidden,true);
});

test('late host data repairs the previous native graph and continuous hint, never other records',async t=>{
  const {panel,hud}=await fixture(t);
  const first={...native,elapsedMs:1000,frames:60,hostSampleId:1,captureFps:60,captureDropped:3};
  const missing={...native,elapsedMs:2000,frames:120};
  const last={...first,elapsedMs:3000,frames:180,hostSampleId:3};
  const fill={...missing,hostSampleId:2,captureFps:60,captureDropped:3};
  function draw(previous,correction) {
    panel.reset();
    panel.push(first);
    panel.push(previous);
    panel.push(last,correction);
    panel.toggle(true);
    return hud.find('class','perf-line perf-line-capture').d;
  }
  const current=draw(missing,{...fill,intervalMs:50000});
  assert.equal((current.match(/L/g)||[]).length,2);
  assert.match(hud.textContent,/采集到编码持续丢帧/);
  assert.match(hud.textContent,/最近 3 次 · 2.0 s/);
  for(const change of [{elapsedMs:1000},{transport:'webrtc'},{hostSampleId:0},
    {hostSampleId:1.5},{hostSampleId:2**53},{hostSampleId:null}]) {
    assert.equal(draw(missing,{...fill,...change}),'');
    assert.doesNotMatch(hud.textContent,/采集到编码持续丢帧/);
  }
  assert.equal(draw({...missing,hostSampleId:2},fill),'');
  assert.equal(draw({...missing,transport:'webrtc'},fill),'');
});

test('HUD drop and freeze rates count measured intervals, including the first and zero-delta intervals',async t=>{
  const {panel,hud}=await fixture(t);
  panel.setTarget({width:2560,height:1600,fps:60},false);
  const cells=hud.find('className','perf-health').children;
  const row=(elapsedMs,intervalMs,dropped,freezes)=>
    panel.push({transport:'webrtc',fps:60,elapsedMs,intervalMs,dropped,freezes});
  const labels=()=>cells.slice(0,2).map(cell=>cell.children[2].textContent);
  row(1400,1000,2,3);
  assert.deepEqual(labels(),['2.0/s','3.0/s']);
  row(2000,1000,0,0);
  assert.deepEqual(labels(),['窗口 2 · 1.0/s','窗口 3 · 1.5/s']);
  row(2150,500,2,1);
  assert.deepEqual(labels(),['4.0/s','2.0/s']);
  row(4000,1500,null,0);
  assert.deepEqual(labels(),['窗口 4 · 1.6/s','窗口 4 · 1.0/s']);
  row(5000,1000,0,null);
  assert.deepEqual(labels(),['窗口 4 · 1.1/s','窗口 4 · 1.0/s']);
});

test('untimed counters do not inflate window rates and older samples can fall back to elapsed time',async t=>{
  const {panel,hud}=await fixture(t);
  const cell=hud.find('className','perf-health').children[0];
  const row=(elapsedMs,intervalMs,dropped)=>panel.push({...native,elapsedMs,intervalMs,dropped});
  row(1500,null,17);
  assert.equal(cell.children[1].textContent,'17');
  assert.equal(cell.children[2].textContent,'—');
  row(2500,0,2);
  assert.equal(cell.children[2].textContent,'2.0/s');
  row(3000,NaN,0);
  assert.equal(cell.children[2].textContent,'窗口 2 · 1.3/s');
  row(4000,1000,null);
  assert.equal(cell.children[2].textContent,'窗口 2 · 1.3/s');
  for(let n=5;n<=64;n++) row(1000*n,1000,0);
  assert.equal(cell.children[2].textContent,'窗口 0');
});
