'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {runInNewContext} = require('node:vm');
const {HOST_STATS_KEYS, METRIC_KEYS, sanitizeMetrics} = require('../src/main/metrics.cjs');
const report = require('../src/main/report.cjs');
const {parseSession} = require('../scripts/diagnostics/parse.cjs');

const format = {width:1920, height:1080, fps:60};
const sample = {
  ...format, transport:'d3d11', codec:'H265', intervalMs:1000, elapsedMs:1000,
  drawableWidth:3840, drawableHeight:2160, displaySync:false, powerEfficientDecoder:false,
  frames:60, presentFps:60, presentWaitMs:3.1, renderMs:2.3, ageSamples:60,
  frameAgeMs:12.3, frameAgeP95Ms:14.2, clockBoundMs:1.2, presentIntervalSamples:59,
  visibleAgeP95Ms:28, visibleAgeOver50Pct:0, visibleAgeOver100Pct:0, visibleAgeDurationMs:980,
  inputMatched10s:0, inputPending:1, viewerCpuPct:13, intervalP99Ms:17,
  audioActive:false, audioRcvPps:0, audioBufMs:0, audioUnderruns:0, audioOverruns:0
};

test('D3D11 swap-chain dimensions survive chunked CSV export with separate Metal bounds', async () => {
  const csv = await report.serializeCsvChunks([[sample], [{
    ...format, transport:'d3d11', elapsedMs:2000, presentFps:0, drawableWidth:16384, drawableHeight:1
  }]]);
  const rows = parseSession(csv, report);
  assert.equal(report.serializeCsv(rows), csv);
  for (const [key,value] of Object.entries(sample)) assert.equal(rows[0][key], value, key);
  assert.equal(rows[1].presentFps, 0);
  for (const key of ['displaySync','frameAgeMs','powerEfficientDecoder','inputMatched10s','audioActive']) {
    assert.equal(rows[1][key], null, key);
  }
  for (const bad of [{drawableWidth:0}, {drawableHeight:16385}, {drawableWidth:1.5},
    {drawableHeight:null}, {width:null}, {height:0}, {transport:'metal',drawableWidth:8193}]) {
    assert.equal(sanitizeMetrics({...sample,...bad}), null);
    const [header,first] = csv.split('\r\n');
    const values = first.split(',');
    for (const [key,value] of Object.entries(bad)) values[report.CSV_COLUMNS.indexOf(key)] = value;
    assert.throws(() => parseSession([header,values.join(',')].join('\r\n'), report));
  }
});

test('host data can never overwrite local viewer fields, even on a late backfill', async () => {
  const {createHistory} = await import('../src/renderer/history.mjs');
  let at=0;
  const history=createHistory(()=>at);
  function host(time,id) {
    at=time;
    const data=Object.fromEntries(HOST_STATS_KEYS.map(key=>[key,1]));
    data.hostSampleId=id;
    data.hostIntervalMs=1000;
    for (const key of METRIC_KEYS.filter(k=>!HOST_STATS_KEYS.includes(k))) {
      Object.defineProperty(data,key,{enumerable:true,get() { assert.fail('read viewer field '+key); }});
    }
    history.host(data);
    return data;
  }
  const first=host(950,1);
  at=1000;
  const row=history.push(sample);
  for (const key of HOST_STATS_KEYS) assert.equal(row[key],first[key],key);
  at=2000;
  history.push({...sample,displaySync:true,drawableWidth:3200});
  host(2050,2);
  host(2950,3);
  at=3000;
  history.push(sample);
  const late=history.correction();
  assert.equal(late.transport,'d3d11');
  assert.equal(late.drawableWidth,3200);
  assert.equal(late.displaySync,true);
  assert.equal(late.hostLateMs,50);
  assert.equal(late.hostSampleId,2);
  assert.equal(late.inputPending,1);
  assert.equal(late.audioActive,false);
});

// In-memory test doubles only. Nothing is drawn in a native window.
class Element {
  children=[];
  dataset={};
  classList={toggle(){}};
  style={setProperty(){}};
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children=children; }
  setAttribute(k,v) { this[k]=v; }
  addEventListener() {}
  get textContent() { return this.text ?? this.children.map(c=>c.textContent).join(''); }
  set textContent(v) { this.text=v; }
  get titles() { return [this.title, ...this.children.map(c=>c.titles)].join('\n'); }
}

test('Windows HUD uses successful submissions in both locales and clears unavailable readings', async t => {
  const {createPerformancePanel}=await import('../src/renderer/performance.mjs');
  const {getLocale,setLocale}=await import('../src/shared/i18n.mjs');
  const initialLocale=getLocale(), previous=global.document;
  t.after(()=>{
    setLocale(initialLocale);
    if (previous===undefined) delete global.document;
    else global.document=previous;
  });
  setLocale('zh-CN');
  const hud=new Element(), toggle=new Element();
  global.document={getElementById:id=>id==='perf-hud'?hud:id==='perf-toggle'?toggle:null,
    createElement:()=>new Element(), createElementNS:()=>new Element()};
  const panel=createPerformancePanel();
  panel.setPlatform('win32');
  panel.setTarget(format,true);
  panel.setFormat(format);
  panel.toggle(true);
  assert.match(toggle.title,/Ctrl\+Shift\+S/);
  assert.doesNotMatch(hud.titles,/实际呈现|可见帧龄|Metal/);
  panel.push(sample);
  let snapshot=panel.getCanvasSnapshot();
  assert.equal(snapshot.meta.limit.text,'D3D11');
  assert.equal(snapshot.meta.decEff.text,'软件解码');
  assert.equal(snapshot.controls.sync.state,'off');
  assert.match(snapshot.pipeline.targetText,/接收 1920×1080 · 输出 3840×2160/);
  assert.equal(snapshot.pipeline.stages.at(-1).label,'提交');
  assert.equal(snapshot.charts.fps.series[1].label,'提交');
  assert.match(snapshot.visibleAge.title,/提交间隔/);
  assert.match(snapshot.kpis[3].title,/DXGI Present 成功返回.*\n.*匹配 0 个/);
  assert.match(hud.titles,/DXGI Present 成功返回/);
  assert.doesNotMatch(hud.titles,/实际呈现|可见帧龄|Metal/);
  setLocale('en');
  panel.refreshLocale();
  assert.match(hud.titles,/successful DXGI Present return/);
  assert.doesNotMatch(hud.titles,/actual present|visible age|Metal/i);
  assert.equal(panel.getCanvasSnapshot().pipeline.stages.at(-1).label,'Submit');
  panel.push({...format,transport:'d3d11',elapsedMs:2000,frames:60,fps:0,presentFps:0});
  snapshot=panel.getCanvasSnapshot();
  assert.equal(snapshot.meta.decEff.missing,true);
  assert.equal(snapshot.controls.sync.state,'unknown');
  assert.equal(snapshot.kpis[1].missing,true);
  assert.ok(snapshot.visibleAge.cells.every(c=>c.missing && c.val==='—'));
  assert.match(snapshot.pipeline.targetText,/Out —$/);
  panel.reset();
  panel.setPlatform('darwin');
  panel.setTarget(format,true);
  panel.toggle(true);
  panel.push({...sample,transport:'metal',drawableWidth:1280,drawableHeight:720});
  assert.match(hud.titles,/actual present/);
  assert.doesNotMatch(hud.titles,/DXGI|D3D11/);
  // A sample is also authoritative when no platform event has arrived.
  panel.reset();
  panel.setPlatform(null);
  panel.setTarget(format,true);
  panel.toggle(true);
  panel.push(sample);
  assert.match(hud.titles,/DXGI Present/);
  assert.doesNotMatch(hud.titles,/actual present|Metal/);
});

test('D3D11 pressure hints reflect submissions and skip missing counters', async () => {
  const {pressureHint}=await import('../src/renderer/pressure.mjs');
  const row={transport:'d3d11',fps:60,presentFps:0};
  assert.match(pressureHint([row,row,row]),/提交/);
  assert.equal(pressureHint([row,row,{...row,presentFps:null}]),'');
  assert.equal(pressureHint([{...row,transport:'metal'},row,row]),'');
});

test('offline diagnostics preserve Windows timing, mark gaps, and switch back to Metal', async () => {
  const ids={};
  const get=id=>ids[id]??=new Element();
  const metal={...sample,transport:'metal',drawableWidth:1280,drawableHeight:720};
  get('data').textContent=JSON.stringify({schema:report,comparisons:[],runs:[],session:[],samples:{
    'capture1-window-4k60':[metal]
  }});
  runInNewContext(readFileSync(require.resolve('../scripts/diagnostics/viewer.mjs'),'utf8'),{
    parseSession,document:{getElementById:get,createElement:()=>new Element()},window:{},
    getComputedStyle:()=>({getPropertyValue:()=>''}),ResizeObserver:class {observe(){}},
    matchMedia:()=>({addEventListener(){}})
  });
  ids.dataset.querySelector=()=>null;
  const csv=report.serializeCsv([{...format,transport:'d3d11',elapsedMs:0},sample]);
  ids.file.files=[{size:csv.length,text:async()=>csv}];
  await ids.file.onchange();
  assert.equal(ids.err.hidden,true);
  assert.match(ids.summary.textContent,/平均提交帧率60\.00/);
  assert.match(ids.source.textContent,/Windows 主控 · D3D11/);
  assert.match(ids.meaning.textContent,/DXGI Present 成功返回.*显示器扫描/);
  assert.match(ids.detail.textContent,/输出缓冲区3840 × 2160 px垂直同步关/);
  assert.match(ids.detail.textContent,/解码方式软件解码进程 CPU13\.00 %提交间隔 P9917\.00 ms/);
  assert.match(ids.detail.textContent,/主控音频播放关接收包率0\.0 包\/秒/);
  assert.match(ids.detail.textContent,/计时标记近 10 秒匹配0 次/);
  assert.match(ids.detail.textContent,/解码至提交3\.10 ms渲染至提交2\.30 ms/);
  assert.doesNotMatch(ids.detail.textContent+ids.meaning.textContent,/Metal|可见帧龄|实际呈现/);
  ids.sample.valueAsNumber=0;
  ids.sample.oninput();
  assert.match(ids.detail.textContent,/输出缓冲区—垂直同步—/);
  assert.match(ids.detail.textContent,/解码方式—进程 CPU—提交间隔 P99—/);
  assert.match(ids.detail.textContent,/主控音频播放—接收包率—/);
  ids.dataset.value='capture1-window-4k60';
  ids.dataset.onchange();
  assert.match(ids.detail.textContent,/呈现纹理1280 × 720 px/);
  assert.doesNotMatch(ids.detail.textContent+ids.meaning.textContent,/D3D11|DXGI/);
});
