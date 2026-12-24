'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {readFileSync} = require('node:fs');
const {runInNewContext} = require('node:vm');
const {build, sampleArchive, attachEchoes, combinationTable, sweptTable} = require('../scripts/diagnostics/build.cjs');
const schema = require('../src/main/report.cjs');
const {parseSession} = require('../scripts/diagnostics/parse.cjs');
const parse = csv => parseSession(csv, schema);
const csv = schema.serializeCsv([
  {elapsedMs: 0, frames: 1, codec: 'H264', powerEfficientEncoder: false},
  {elapsedMs: 1234, fps: 0, loss: 0, rtt: 1e-7, limitation: 'none', powerEfficientDecoder: true},
]);

test('offline reader matches the app exporter and distinguishes zero and missing', () => {
  const rows = parse(csv);
  assert.equal(rows[0].fps, null);
  assert.equal(rows[1].fps, 0);
  assert.equal(rows[1].loss, 0);
  assert.equal(rows[0].powerEfficientEncoder, false);
  assert.equal(rows[1].powerEfficientDecoder, true);
  assert.equal(rows[1].rtt, 1e-7);
  assert.equal(schema.serializeCsv(rows), csv);
  assert.deepEqual(parse('\uFEFF' + csv.trimEnd().replaceAll('\r\n', '\n')), rows);
});

test('a beta desktop session can be inspected without inventing missing fields', () => {
  const legacy = readFileSync(path.resolve(__dirname, '../docs/mac-session.csv'), 'utf8');
  const rows = parse(legacy);
  assert.equal(rows.length, 10);
  assert.equal(rows[4].fps, 0);
  assert.equal(rows[4].frameAgeMs, null);
  assert.equal(rows[1].powerEfficientEncoder, null);
  assert.equal(rows[1].ageSamples, null);
  assert.equal(rows[1].intervalMs, null);
  assert.equal(rows[1].captureFps, null);
});

test('pre-interval host snapshots retain their RTT measurements without inventing identity or arrival time', () => {
  const csv = readFileSync(path.resolve(__dirname, '../docs/mac-sessions/replay4-controlled-tall-adaptive-1600p120.csv'), 'utf8');
  const legacy = parse(csv);
  assert(legacy.length > 1 && legacy.some(s => s.rttSamples > 0));
  for (const row of legacy) {
    assert.equal(row.hostIntervalMs, null);
    assert.equal(row.hostSampleAgeMs, null);
    assert.equal(row.hostSampleId, null);
  }
  assert.deepEqual(parse(schema.serializeCsv(legacy)), legacy);
});

test('0.4.3 host intervals retain their sequence checks and leave later input counts unknown',()=>{
  const original=readFileSync(path.resolve(__dirname,'../docs/mac-sessions/capture52-window-4k60.csv'),'utf8');
  const rows=parse(original);
  assert(rows.length>1 && rows.some(r=>r.hostSampleId!=null && r.hostIntervalMs>0));
  for (const r of rows) {
    for (const key of ['inputMatched10s','inputSuperseded10s','inputExpired10s','inputPending']) {
      assert.equal(r[key],null);
    }
  }
  assert.deepEqual(parse(schema.serializeCsv(rows)),rows);
  const lines=original.trimEnd().split(/\r?\n/);
  const first=lines[1].split(',').at(-1);
  assert(first);
  lines[2]=lines[2].replace(/,[^,]*$/,','+first);
  assert.throws(()=>parse(lines.join('\n')));
});

test('0.4.4 records preserve all 71 columns and leave late backfills unknown',()=>{
  const original=readFileSync(path.resolve(__dirname,'../docs/mac-sessions/capture59-window-1600p60.csv'),'utf8');
  const lines=original.trimEnd().split(/\r?\n/);
  assert.equal(lines[0].split(',').length,71);
  assert.match(lines[0],/,drawableWidth,drawableHeight$/);
  const rows=parse(original);
  assert(rows.some(r=>r.drawableWidth>0 && r.hostSampleAgeMs>500));
  assert(rows.every(r=>r.hostLateMs===null));
  const restored=schema.serializeCsv(rows).trimEnd().split(/\r?\n/);
  assert.equal(restored[0],lines[0]+',hostLateMs');
  assert.deepEqual(restored.slice(1),lines.slice(1).map(line=>line+','));
});

test('late samples require precise whole milliseconds and a complete native host observation',()=>{
  const source={transport:'metal',hostIntervalMs:999.9,hostSampleAgeMs:0};
  const encoded=schema.serializeCsv([
    {...source,elapsedMs:1000,hostSampleId:1,hostLateMs:1},
    {...source,elapsedMs:2000,hostSampleId:2,hostLateMs:500},
    {...source,elapsedMs:3000,hostSampleId:3}
  ]);
  assert.deepEqual(parse(encoded).map(r=>r.hostLateMs),[1,500,null]);
  const [header,line]=encoded.split('\r\n');
  assert.equal(header.split(',').length,72);
  const edit=(key,value)=>{
    const cells=line.split(',');
    cells[header.split(',').indexOf(key)]=value;
    return header+'\n'+cells.join(',');
  };
  for (const v of ['0','-1','01','1.5','501','999','Infinity','1e2','true',' 2','2 ']) {
    assert.throws(()=>parse(edit('hostLateMs',v)),/采样格式无效/);
  }
  for (const key of ['hostIntervalMs','hostSampleAgeMs','hostSampleId','transport']) {
    assert.throws(()=>parse(edit(key,'')),/采样格式无效/);
  }
  assert.throws(()=>parse(edit('transport','webrtc')),/采样格式无效/);
  assert.throws(()=>parse(encoded.replace('drawableHeight,hostLateMs','hostLateMs,drawableHeight')),/列名不匹配/);
  assert.throws(()=>parse(encoded.replace('drawableWidth,drawableHeight,hostLateMs','hostLateMs')),/列名不匹配/);
});

test('drawable dimensions are per sample, and old profiles never imply a display size',()=>{
  const legacy=readFileSync(path.resolve(__dirname,'../docs/mac-sessions/capture52-window-4k60.csv'),'utf8');
  assert(parse(legacy).every(r=>r.drawableWidth===null && r.drawableHeight===null));
  const base={width:3840,height:2160,transport:'metal'};
  const encoded=schema.serializeCsv([
    {...base,elapsedMs:1000,drawableWidth:1280,drawableHeight:720},
    {...base,elapsedMs:2000},
    {...base,elapsedMs:3000,drawableWidth:3840,drawableHeight:2160},
  ]);
  const rows=parse(encoded);
  assert.deepEqual(rows.map(r=>[r.drawableWidth,r.drawableHeight]),[[1280,720],[null,null],[3840,2160]]);
  assert.equal(schema.serializeCsv(rows),encoded);
  assert.throws(()=>parse(encoded.replace('drawableWidth,drawableHeight','drawableHeight,drawableWidth')));
});

test('incomplete input timing leaves only the unavailable counters blank',()=>{
  const encoded=schema.serializeCsv([{elapsedMs:2000,hostSampleId:42,inputMatched10s:0,inputExpired10s:3}]);
  const [row]=parse(encoded);
  assert.deepEqual([row.inputMatched10s,row.inputSuperseded10s,row.inputExpired10s,row.inputPending],
    [0,null,3,null]);
  assert.throws(()=>parse(encoded.replace('inputMatched10s,inputSuperseded10s','inputSuperseded10s,inputMatched10s')));
});

test('host timing columns preserve sparse observations and reject duplicate reports without accepting strings or reordered fields', () => {
  const encoded = schema.serializeCsv([
    {elapsedMs:1000, hostSampleId:1, hostSampleAgeMs:0, hostIntervalMs:999.5},
    {elapsedMs:2000, hostSampleId:4, hostSampleAgeMs:1000.5, hostIntervalMs:999.5},
    {elapsedMs:3000, hostSampleAgeMs:5.25},
    {elapsedMs:4000}
  ]);
  const rows = parse(encoded);
  assert.deepEqual(rows.map(r=>r.hostSampleId),[1,4,null,null]);
  assert.throws(()=>parse(encoded.replace(',999.5,1000.5,4',',999.5,1000.5,1')));
  assert.deepEqual(rows.map(r=>r.hostSampleAgeMs),[0,1000.5,5.25,null]);
  assert.deepEqual(rows.map(r=>r.hostIntervalMs),[999.5,999.5,null,null]);
  assert.equal(schema.serializeCsv(rows),encoded);
  assert.throws(()=>parse(encoded.replace('hostSampleAgeMs,hostSampleId','hostSampleId,hostSampleAgeMs')));
  for (const marker of ['=1','01','true','Infinity','-0','10000']) {
    assert.throws(()=>parse(encoded.replace(',999.5,0,1',',999.5,'+marker+',1')));
  }
});

test('the offline reader refuses injected strings, modified headers and malformed metrics', () => {
  for (const illegal of ['NaN', 'Infinity', '1e100', '-0', '-1', '0xFF', '1,0', ' 100', '=SUM(A1)', '1\r']) {
    assert.throws(() => parse(csv.replace('1234', illegal)));
  }
  for (const bad of [csv.replace('elapsedMs', '__proto__'), csv.replace('fps,', 'rtt,'),
    csv.replace('H264', '<img>'), csv.replace('false', '1'), csv.replace('none', 'unknown'),
    csv.replace('1234', ''), csv.replace('1234', '500,'),
    schema.serializeCsv([{elapsedMs: 9}, {elapsedMs: 1}]),
    schema.serializeCsv([{elapsedMs: 0, loss: 10}]).replace(',10,', ',101,')]) {
    assert.throws(() => parse(bad));
  }
});

test('oversize, excessive rows, blank or incomplete CSV are rejected', () => {
  const [head, first] = csv.split('\r\n');
  assert.equal(parse(head + '\n' + (first + '\n').repeat(1800)).length, 1800);
  for (const bad of [head, head + '\n', head + '\n0', csv + '\n', '',
    head + '\n' + (first + '\n').repeat(1801), 'x'.repeat(2*1024*1024 + 1)]) {
    assert.throws(() => parse(bad));
  }
});

test('the standalone report bundles the same native frame counts and no external requests', () => {
  const html = build();
  const data = JSON.parse(html.match(/<script id="data" type="application\/json">(.*?)<\/script>/s)[1]);
  assert.equal(data.session.length, 10);
  assert.deepEqual(data.runs.map(r => r.frames.length), [400, 549, 360, 492, 331]);
  for (const r of data.runs) {
    assert.equal(r.decoded, r.presented + r.stale + r.notDisplayed);
    for (const key of ['encodeMs', 'relayMs', 'decodeMs', 'renderMs', 'captureCallbackToPresentMs',
                      'sourceToPresentMs', 'presentIntervalMs']) {
      const valid = r.frames.map(f => f[key]).filter(Number.isFinite).sort((a, b) => a - b);
      for (const p of [50, 95, 99]) {
        assert.equal(valid[Math.ceil(p/100 * valid.length) - 1] ?? null, r[key + 'P' + p]);
      }
    }
  }
  assert.match(html, /connect-src 'none'/);
  assert.doesNotMatch(html, /https?:\/\/|\bfetch\s*\(|localStorage|indexedDB|<script[^>]+\bsrc=/i);
});

function fixtureRows() {
  const common = {transport:'metal', width:3840, height:2160, intervalMs:1000};
  return schema.serializeCsv([
    {...common, elapsedMs:1000, frames:10, presentFps:10, dropped:2},
    {...common, elapsedMs:2000, frames:30, presentFps:20, dropped:3},
    {...common, elapsedMs:3000, frames:30, captureFps:0, presentFps:0, dropped:0},
    {...common, elapsedMs:5000, frames:144, intervalMs:2000, captureFps:60,
      presentFps:57, frameAgeMs:25, frameAgeP95Ms:37, inputFrameMs:31, inputFrameP95Ms:50, dropped:1}
  ]);
}

test('capture archives use numeric rounds and reject unrecognized names, dimensions and transports', () => {
  const files = ['capture10-window-4k60.csv', 'capture2-window-4k60.csv', 'capture0-window-4k60.csv',
    'capture01-window-4k60.csv', 'capture1-window-desktop.csv', 'capture-1-window-4k60.csv',
    '../capture1-window-4k60.csv', 'capture1-window-4k60.csv.exe'];
  const seen = [];
  const archive = sampleArchive(files, file => { seen.push(file); return fixtureRows(); });
  assert.deepEqual(Object.keys(archive), ['capture2-window-4k60', 'capture10-window-4k60']);
  assert.deepEqual(seen, [files[1], files[0]]);
  assert.throws(() => sampleArchive(['capture2-window-1440p60.csv'], fixtureRows));
  assert.throws(() => sampleArchive([files[0]], () => fixtureRows().replace('metal','webrtc')));
  const small = schema.serializeCsv([{transport:'metal',width:2560,height:1440,elapsedMs:1}]);
  assert.equal(sampleArchive(['capture1-window-1440p60.csv'], () => small)['capture1-window-1440p60'][0].height, 1440);
  const tall = schema.serializeCsv([{transport:'metal',width:2560,height:1600,elapsedMs:1}]);
  const names = ['capture10-window-1600p60.csv','capture10-window-1600p120.csv'];
  assert.deepEqual(Object.keys(sampleArchive([...names,'capture10-window-1600p90.csv','final5-text-1600p60.csv'],
    () => tall)), names.map(n => n.slice(0,-4)));
  assert.throws(() => sampleArchive(names, () => small));
  assert.throws(() => sampleArchive(['capture10-window-1440p60.csv'], () => tall));
});

// Execute the same inlined viewer that users open offline. The optional drawing
// surface checks chart coordinates at the mobile CSS content width without a GUI.
function loadReport(samples, viewport = 0) {
  const html = build();
  const data = JSON.parse(html.match(/<script id="data" type="application\/json">(.*?)<\/script>/s)[1]);
  data.samples = samples;
  class Element {
    children = [];
    style = {setProperty() {}};
    textContent = '';
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    setAttribute(key, value) { this[key] = value; }
    focus() {}
  }
  const ids = Object.fromEntries(Array.from(html.matchAll(/ id="([^"]+)"/g), m => [m[1], new Element()]));
  if (viewport) {
    for (const canvas of [ids.a, ids.b]) {
      // 14px page + 13px panel padding and a 1px border on each side.
      canvas.clientWidth = viewport - 56;
      canvas.clientHeight = 140;
      canvas.labels = [];
      canvas.getContext = () => ({
        setTransform() {}, clearRect() { canvas.labels = []; }, beginPath() {}, moveTo() {}, lineTo() {},
        stroke() {}, setLineDash() {}, fillRect() {}, arc() {}, fill() {},
        fillText(text, x, y) { canvas.labels.push({text, x, y}); }
      });
    }
  }
  ids.data.textContent = JSON.stringify(data);
  ids.condition.value = 'motion-hevc';
  runInNewContext(html.match(/<script>\s*([\s\S]*?)<\/script>/)[1], {
    document:{getElementById:id => ids[id], createElement:() => new Element()},
    window:{devicePixelRatio:2}, getComputedStyle:() => ({getPropertyValue:() => '#111'}),
    ResizeObserver:class { observe() {} },
    matchMedia:() => ({addEventListener() {}})
  });
  return ids;
}

test('the host timing note follows only the selected row without realigning historical values',()=>{
  const old=parse(readFileSync(path.resolve(__dirname,'../docs/mac-sessions/capture59-window-1600p60.csv'),'utf8'));
  const stale=old.findIndex(row=>row.hostSampleAgeMs>500);
  assert(stale>=0);
  const latest=parse(fixtureRows());
  const host={hostSampleId:1,hostIntervalMs:998.5,hostSampleAgeMs:500};
  Object.assign(latest[0],host);
  Object.assign(latest[1],host,{hostSampleId:2,hostSampleAgeMs:500.25});
  Object.assign(latest[2],host,{hostSampleId:3,hostSampleAgeMs:0,hostLateMs:19});
  Object.assign(latest[3],host,{hostSampleId:4,hostSampleAgeMs:720,hostLateMs:500});
  const dom=loadReport({'capture59-window-1600p60':old,'capture1-window-4k60':latest});
  dom.dataset.value='capture1-window-4k60';
  dom.dataset.onchange();
  const select=i=>{
    dom.sample.valueAsNumber=i;
    dom.sample.oninput();
    const group=dom.detail.children.find(g=>g.children[0].textContent==='主机采样');
    return {fields:Object.fromEntries(group.children[1].children.map(line=>line.children.map(el=>el.textContent))),
      note:group.children[2]?.textContent};
  };
  const late=select(2);
  assert.equal(late.fields['晚于本行结算'],'19 ms');
  assert.equal(late.fields['收到后等待记录'],'0.00 ms');
  assert.match(late.note,/已回填/);
  assert.match(select(3).note,/已回填/);
  assert.equal(select(1).note,'该主机统计可能与本行错位。');
  assert.equal(select(0).note,undefined);
  dom.dataset.value='capture59-window-1600p60';
  dom.dataset.onchange();
  const history=select(stale);
  assert.equal(history.fields['晚于本行结算'],undefined);
  assert.equal(history.fields['收到后等待记录'],old[stale].hostSampleAgeMs.toFixed(2)+' ms');
  assert.equal(history.fields['会话内序号'],String(old[stale].hostSampleId));
  assert.equal(history.note,'该主机统计可能与本行错位。');
});

test('sender feedback and target appear separately from RTT and measured send bitrate', () => {
  const rows=parse(fixtureRows());
  Object.assign(rows.at(-1),{rtt:3.75,mediaAckMs:8.125,mediaAckP95Ms:12.75,targetKbps:28500,sendMbps:22.5});
  const dom=loadReport({'capture8-window-4k60':rows});
  const current=()=>Object.fromEntries(dom.detail.children.flatMap(group=>
    group.children[1].children.map(line=>line.children.map(el=>el.textContent))));
  const active=current();
  assert.equal(active['媒体 RTT'],'3.75 ms');
  assert.match(active['帧确认均值'],/^8\.1[23] ms$/);
  assert.equal(active['帧确认 P95'],'12.75 ms');
  assert.equal(active['编码目标上限'],'28500 kbps');
  assert.equal(active['发出码率'],'22.50 Mbps');
  assert.match(dom.meaning.textContent,/发送端计时.*TLS 排队.*对端等待/);
  dom.sample.valueAsNumber=1;
  dom.sample.oninput();
  for (const name of ['帧确认均值','帧确认 P95','编码目标上限']) assert.equal(current()[name],'—');
});

test('static sessions retain heartbeat distribution, while stale snapshots clear it independently of frame acknowledgements', () => {
  const rows=parse(fixtureRows());
  Object.assign(rows.at(-1),{frames:30,presentFps:0,rtt:3.75,rttP50Ms:4.125,rttP95Ms:12.75,
    rttMaxMs:74.25,rttSamples:47,mediaAckMs:null,mediaAckP95Ms:null});
  Object.assign(rows[1],{rttSamples:0});
  const dom=loadReport({'capture8-window-4k60':rows});
  const current=()=>Object.fromEntries(dom.detail.children.flatMap(group=>
    group.children[1].children.map(line=>line.children.map(el=>el.textContent))));
  const active=current();
  assert.equal(active['媒体 RTT'],'3.75 ms');
  assert.match(active['视频 RTT P50'],/^4\.1[23] ms$/);
  assert.equal(active['视频 RTT P95'],'12.75 ms');
  assert.equal(active['视频 RTT 最大值'],'74.25 ms');
  assert.equal(active['RTT 样本'],'47 次');
  assert.equal(active['帧确认均值'],'—');
  assert.match(dom.meaning.textContent,/心跳.*10 秒.*2\.5 秒/);
  dom.sample.valueAsNumber=1;
  dom.sample.oninput();
  assert.equal(current()['RTT 样本'],'0 次');
  for (const key of ['媒体 RTT','视频 RTT P50','视频 RTT P95','视频 RTT 最大值']) assert.equal(current()[key],'—');
  dom.sample.valueAsNumber=0;
  dom.sample.oninput();
  assert.equal(current()['RTT 样本'],'—');
});

test('window report keeps real desktop and synthetic marker semantics separate and preserves missing values', () => {
  const active = parse(fixtureRows());
  const idle = active.map(r => ({...r,frames:8,presentFps:0,frameAgeMs:null,frameAgeP95Ms:null,
    inputFrameMs:null,inputFrameP95Ms:null,dropped:null}));
  const dom = loadReport({'capture2-window-4k60':active, 'capture10-window-4k60':idle,
    'capture2-window-1440p60':idle, 'final5-text-4k60':active, 'real-one-4k60':idle});
  const card = (n, field) => dom.summary.children[n].children[field].textContent;
  assert.match(dom.dataset.children[0].textContent, /独立屏.*4K.*第 2 轮/);
  assert.match(dom.source.textContent, /ScreenCaptureKit.*合成滚动窗口.*未投递系统键鼠/);
  assert.equal(card(0,1), '38.00');
  assert.match(card(0,2), /3.000 s/);
  assert.equal(card(2,0), '标记至新帧 P50');
  assert.equal(dom.rounds.hidden, false);
  const rounds = dom['round-body'].children;
  assert.equal(rounds.length, 2);
  assert.equal(rounds[0].children[1].textContent, '原间隔 0.95 / FPS');
  assert.deepEqual(rounds[0].children.slice(2).map(c => c.textContent),
    ['40.00','—','38.00','25.00','37.00','31.00','50.00','1']);
  assert.equal(rounds[1].children.at(-1).textContent, '—');
  rounds[1].children[0].children[0].onclick();
  assert.equal(dom.dataset.value, 'capture10-window-4k60');
  assert.equal(card(0,1), '0.00');
  assert.equal(card(1,1), '—');
  assert.equal(card(2,1), '—');
  assert.equal(dom['b-legend'].children.length, 0);
  dom.dataset.value = 'real-one-4k60';
  dom.dataset.onchange();
  assert.equal(dom.rounds.hidden, true);
  assert.match(dom.source.textContent, /屏幕共享/);
  assert.equal(card(2,0), '输入后首帧 P50');
  dom.dataset.value = 'D';
  dom.dataset.onchange();
  assert.equal(dom.source.textContent, '');
  assert.equal(card(0,0), '呈现速率');
});

test('1600p requests retain virtual secondary-screen context without mixing source settings or target rates', () => {
  const tall = parse(fixtureRows()).map(r => ({...r, width:2560, height:1600}));
  const dom = loadReport({'capture9876-window-1600p60':tall,'capture9877-window-1600p60':tall,
    'capture9876-window-1600p120':tall,'capture8-window-4k60':parse(fixtureRows())});
  assert.match(dom.dataset.children[0].textContent, /2560 × 1600 · 60 FPS/);
  assert.match(dom.source.textContent, /2560 × 1600 虚拟屏.*120 Hz.*副屏.*策略未记录/);
  assert.doesNotMatch(dom.source.textContent, /4K|主屏/);
  assert.equal(dom['round-body'].children.length, 2);
  assert.equal(dom['round-medians'].children.length, 0);
  dom.dataset.value = 'capture9876-window-1600p120';
  dom.dataset.onchange();
  assert.match(dom.dataset.children[2].textContent, /2560 × 1600 · 120 FPS/);
  assert.equal(dom.rounds.hidden, true);
  dom.dataset.value = 'capture8-window-4k60';
  dom.dataset.onchange();
  assert.match(dom.source.textContent, /4K 主屏.*60 Hz.*产品自适应/);
});

test('policy medians use unrounded values, count zero, skip missing metrics and never combine distinct strategies', () => {
  const records = {};
  function add(round, fps, age) {
    const rows = parse(fixtureRows());
    Object.assign(rows.at(-1), {frames:30 + 3 * fps, presentFps:fps * 1.5, frameAgeMs:age,
      frameAgeP95Ms:null, inputFrameMs:null, inputFrameP95Ms:null});
    records['capture' + round + '-window-4k60'] = rows;
  }
  add(1, 0, 40);
  add(2, 60, null);
  add(3, 37, 1);
  add(4, 30, 20.009);
  add(5, 20, 20.008);
  add(6, 10, 3);
  add(7, 40, 20.005);
  add(8, 10, 7.005);
  add(9, 20, 7.004);
  const dom = loadReport(records);
  const medians = dom['round-medians'].children.map(tr => tr.children);
  assert.deepEqual(medians.map(c => c[1].textContent), ['原间隔 0.95 / FPS','取消间隔（仅测试）','产品自适应']);
  assert.deepEqual(medians.map(c => c[4].textContent), ['23.50','30.00','15.00']);
  assert.deepEqual(medians.map(c => c[5].textContent), ['3.00','20.01','7.00']);
  assert.equal(medians[0][5].children[0].textContent, ' (3 轮)');
  assert(medians.every(c => c[6].textContent === '—'));
  dom.dataset.value = 'capture4-window-4k60';
  dom.dataset.onchange();
  assert.match(dom.source.textContent, /取消间隔（仅测试）/);
});

test('empty intervals remain unavailable while a cumulative frame delta can measure an otherwise missing rate', () => {
  const empty = [{transport:'metal', elapsedMs:1000, width:3840, height:2160}];
  const counters = parse(fixtureRows()).map(r => ({...r,presentFps:null}));
  const dom = loadReport({'capture1-window-4k60':empty, 'capture2-window-4k60':counters});
  assert(dom.summary.children.every(stat => stat.children[1].textContent === '—'));
  assert.doesNotMatch(dom.summary.children[0].children[2].textContent, /0\.000 s/);
  assert.equal(dom['round-body'].children[1].children[4].textContent, '38.00');
  dom.condition.value = 'unavailable';
  dom.condition.onchange();
  assert.equal(dom['compare-body'].children.length, 0);
  assert.match(dom['compare-type'].textContent, /没有分项对照记录/);
});

function primaryTrials() {
  const records = {};
  for (let n = 16; n <= 33; n++) {
    const tall = [17,18,19].includes(n) || n >= 26;
    for (const target of tall ? ['1600p60','1600p120'] : ['1440p60','4k60']) {
      const rows = parse(fixtureRows());
      if (tall || target === '1440p60') {
        for (const row of rows) Object.assign(row, {width:2560, height:tall ? 1600 : 1440});
      }
      rows.at(-1).frameAgeMs = n*n/10;
      if (n >= 19) {
        rows[1].targetKbps = [19,20,21,30,31,32,33].includes(n) ? 32000 : 60000;
        rows.at(-1).targetKbps = 60000;
      }
      records['capture' + n + '-window-' + target] = rows;
    }
  }
  return records;
}

test('verified primary trials retain encoder, target, network class and distinct pilot results in matched medians', () => {
  const records = primaryTrials();
  records['capture99-window-1600p120'] = records['capture17-window-1600p120'];
  records['capture23-window-1600p120'] = records['capture17-window-1600p120'];
  records['capture8-window-4k120'] = records['capture23-window-4k60'];
  const dom = loadReport(records);
  function select(n, profile) {
    dom.dataset.value = 'capture' + n + '-window-' + profile;
    dom.dataset.onchange();
    return dom.source.textContent;
  }
  const summaries = () => dom['round-medians'].children.map(tr => [tr.children[1].textContent, tr.children[5].textContent]);
  assert.match(select(8,'4k120'), /显示模式未记录.*策略未记录/);
  assert.match(select(16,'1440p60'), /4K 主屏.*60 Hz.*请求 1440p · 60 FPS.*自动节奏合并.*固定码率目标.*普通等级/);
  assert.match(select(20,'4k60'), /Uni Remote 编码器.*自适应码率目标.*32–60 Mbps.*响应式视频/);
  assert.match(select(21,'4k60'), /自适应码率目标.*默认等级/);
  assert.match(select(23,'4k60'), /Sunshine 编码器.*固定码率目标.*60 Mbps.*响应式视频.*仅替换编码器/);
  assert.deepEqual(summaries(), [
    ['Uni Remote · 固定码率目标 · 响应式视频', '55.45'],
    ['Sunshine · 固定码率目标 · 响应式视频', '55.25']
  ]);
  assert.match(select(17,'1600p60'), /2560 × 1600 虚拟主屏.*120 Hz.*已核验.*请求 2560 × 1600 · 60 FPS.*自动节奏合并/);
  assert.match(select(19,'1600p120'), /初测.*自适应码率目标.*默认等级/);
  assert.match(select(27,'1600p120'), /120 Hz.*120 FPS.*Sunshine.*固定码率目标.*响应式视频/);
  assert.match(select(30,'1600p120'), /Uni Remote.*自适应码率目标.*响应式视频/);
  assert.match(select(31,'1600p120'), /Uni Remote.*自适应码率目标.*默认等级/);
  for (const n of [23,99]) assert.match(select(n,'1600p120'), /可能为副屏.*策略未记录/);
  assert.deepEqual(summaries(), [
    ['自动节奏合并 · Uni Remote · 固定码率目标 · 普通等级', '30.65'],
    ['Uni Remote · 固定码率目标 · 响应式视频', '75.85'],
    ['Sunshine · 固定码率目标 · 响应式视频', '75.65'],
    ['Uni Remote · 自适应码率目标 · 响应式视频', '99.45'],
    ['Uni Remote · 自适应码率目标 · 默认等级', '99.25']
  ]);
});

test('compact picker keeps each target and round visible first and chart ticks inside mobile drawing bounds', () => {
  const records = primaryTrials();
  for (const width of [320,390,600]) {
    const dom = loadReport(records, width);
    const groups = dom.dataset.children.filter(c => c.label);
    assert.equal(groups.length, 4);
    assert.equal(dom.dataset.style.minWidth, '0');
    assert.equal(dom['round-body'].children[0].children[1].style.whiteSpace, 'normal');
    const entries = groups.flatMap(group => group.children);
    assert.deepEqual(entries.map(option => option.value).sort(), Object.keys(records).sort());
    for (const entry of entries) {
      assert.match(entry.textContent, /^(?:4K60|1440p\/60|1600p\/(?:60|120)) · 第 \d+ 轮 · /);
    }
    for (const canvas of [dom.a,dom.b]) {
      assert.equal(canvas.width, 2 * (width - 56));
      assert(canvas.labels.length > 3);
      assert(canvas.labels.every(({x,y}) => x >= 0 && x <= canvas.clientWidth && y >= 0 && y <= canvas.clientHeight));
      const ticks = canvas.labels.filter(({text}) => text.endsWith(' s'));
      for (let i=1; i<ticks.length; i++) assert(ticks[i].x - ticks[i-1].x >= 90);
    }
  }
});

test('the revised pacer has independent matched rounds for each source and reference',()=>{
  const samples=primaryTrials();
  for (let n=34;n<=47;n++) {
    const target=(n<=37 || n===42 || n===43)?'4k60':'1600p120';
    samples['capture'+n+'-window-'+target]=samples['capture'+(target==='4k60'?22:26)+'-window-'+target];
  }
  const dom=loadReport(samples);
  function load(n,target='1600p120') {
    dom.dataset.value='capture'+n+'-window-'+target;
    dom.dataset.onchange();
    return dom.source.textContent;
  }
  assert.match(load(35,'4k60'),/0\.4\.2.*节奏校正.*Sunshine/);
  assert.equal(dom['round-body'].children.length,6);
  assert.equal(dom['round-medians'].children.length,3);
  assert.match(load(38),/0\.4\.2.*节奏校正.*Uni Remote/);
  assert.match(load(40),/节奏校正.*Sunshine/);
  assert.match(load(44),/显示回调更新.*自适应/);
  assert.match(load(47),/双倍更新压力/);
  assert.equal(dom['round-body'].children.length,8);
  assert.equal(dom['round-medians'].children.length,4);
});

test('jump links find earlier stalls and ignore warmup, missing counts and retransmit resets',()=>{
  const rows=parse(fixtureRows());
  for(const [i,r] of rows.entries()) Object.assign(r,{
    frameAgeP95Ms:[999,998,148.5,28][i],
    rttMaxMs:[999,998,61.8,12.5][i],
    tcpRetransmits:[1,70,85,0][i]});
  const dom=loadReport({'capture34-window-4k60':rows,'capture37-window-4k60':parse(fixtureRows())});
  const buttons=dom.jump.children.slice(1);
  assert.deepEqual(buttons.map(b=>b.textContent),[
    '最低呈现 0.0 FPS','最高画面 P95 148.5 ms','最高视频 RTT 61.8 ms','最多重传 15 包'
  ]);
  buttons[1].onclick();
  assert.equal(dom.sample.value,'2');
  assert.equal(dom.index.textContent,'采样 3 / 4');
  assert(buttons.every(b=>b['aria-pressed']==='true'));
  dom.dataset.value='capture37-window-4k60';dom.dataset.onchange();
  assert.equal(dom.jump.children.length,3);
  assert(!dom.jump.children.some(n=>n.textContent.includes('重传')));
});

function retinaTrials() {
  const files = {};
  for (const round of [2,1]) for (const kind of ['motion','text']) {
    for (const [height, width] of [[1600,2560],[1964,3024]]) for (const fps of [60,120]) {
      const rows = parse(fixtureRows()).map(r => ({...r, width, height}));
      rows.at(-1).frameAgeMs = round + (kind === 'text' ? 10 : 0) + (fps === 120 ? 20 : 0);
      files['retina' + round + '-' + kind + '-' + height + 'p' + fps + '.csv'] = schema.serializeCsv(rows);
    }
  }
  return files;
}

test('MacBook synthetic archive checks every row against all four profiles and only accepts supported sessions', () => {
  const files = retinaTrials();
  const extras = ['retina01-text-1600p60.csv','retina0-motion-1964p120.csv','retina2-text-1964p90.csv',
    'retina2-motion-1440p60.csv','retina2-text-4k60.csv','retina2-window-1964p60.csv','retina2-text-desktop.csv',
    'retina1-text-1600p60.csv.tmp','../retina1-text-1600p60.csv','capture2-window-1964p60.csv','final5-text-1964p60.csv'];
  const archive = sampleArchive([...Object.keys(files), ...extras], file => files[file]);
  assert.equal(Object.keys(archive).length, 16);
  for (const [name, csv] of Object.entries(files)) {
    const rows = parse(csv);
    assert.deepEqual(archive[name.slice(0,-4)], rows);
    for (const [index, field] of [[0,'width'],[2,'height'],[3,'width']]) {
      const mismatch = rows.map((r,i) => i === index ? {...r,[field]:r[field] + 2} : r);
      assert.throws(() => sampleArchive([name], () => schema.serializeCsv(mismatch)), {message:name});
    }
  }
  const key = 'retina1-text-1964p120.csv';
  assert.throws(() => sampleArchive([key], () => files[key].replace('metal','webrtc')), {message:key});
});

test('MacBook synthetic groups isolate source, workload, size and target, preserve marker labels and jump links', () => {
  const files = retinaTrials();
  const archive = sampleArchive(Object.keys(files), file => files[file]);
  archive['capture38-window-1600p120'] = archive['retina1-motion-1600p120'];
  archive['capture41-window-1600p120'] = archive['retina2-motion-1600p120'];
  archive['final5-motion-4k60'] = parse(fixtureRows());
  const dom = loadReport(archive, 320);
  const groups = dom.dataset.children.filter(group => group.label?.includes('MacBook'));
  assert.equal(groups.length, 8);
  assert.equal(new Set(groups.map(group => group.label)).size, 8);
  for (const group of groups) {
    assert.match(group.label, /0\.4\.2 · MacBook 尺寸 · 合成(?:滚动文字|高动态).*(?:3024 × 1964|2560 × 1600) · (?:60|120) FPS/);
    assert.equal(group.children.length, 2);
    const [first, second] = group.children;
    assert.match(first.textContent, /第 1 轮/);
    assert.equal(first.value.replace(/^retina1/, 'retina2'), second.value);
    dom.dataset.value = first.value;
    dom.dataset.onchange();
    assert.match(dom.source.textContent, /直接生成 NV12 帧.*跳过桌面采集.*920 × 650 点.*未测物理显示器全屏.*计时标记.*未投递系统键鼠/);
    assert.match(dom['round-title'].textContent, /MacBook 尺寸.*共 2 轮/);
    assert.equal(dom['round-medians'].children.length, 1);
    const median = dom['round-medians'].children[0].children;
    assert.equal(median[1].textContent, '直接生成 NV12 帧');
    assert.equal(median[5].textContent, (archive[first.value].at(-1).frameAgeMs + 0.5).toFixed(2));
    assert.equal(dom.summary.children[2].children[0].textContent, '标记至新帧 P50');
    assert.match(dom['b-title'].textContent, /标记/);
    dom.jump.children[1].onclick();
    assert.equal(dom.sample.value, '2');
    dom['round-body'].children[1].children[0].children[0].onclick();
    assert.equal(dom.dataset.value, second.value);
    assert.match(dom.source.textContent, /第 2 轮/);
  }
  dom.dataset.value = 'capture38-window-1600p120';
  dom.dataset.onchange();
  assert.match(dom.source.textContent, /0\.4\.2.*节奏校正.*ScreenCaptureKit/);
  assert.equal(dom['round-body'].children.length, 2);
  dom.dataset.value = 'final5-motion-4k60';
  dom.dataset.onchange();
  assert.doesNotMatch(dom.source.textContent, /920 × 650|0\.4\.2/);
});

test('replay archive allows only the declared scenario, geometry, encoder and profile combinations', () => {
  const yes = ['replay1-controlled-tall-uni-1600p60.csv','replay99-normal-tall-adaptive-1600p120.csv',
    'replay9-normal-wide-sunshine-1440p60.csv','replay10-controlled-wide-uni-4k60.csv'];
  const no = ['replay0-controlled-tall-uni-1600p60.csv','replay01-controlled-tall-uni-1600p60.csv',
    'replay100-normal-tall-adaptive-1600p120.csv','replay1-normal-wide-adaptive-1600p120.csv',
    'replay2-controlled-tall-uni-1440p60.csv','replay1-normal-tall-uni-4k60.csv',
    'replay1-normal-wide-uni-4k120.csv','replay1-normal-tall-sunshine-1964p120.csv',
    'replay1-controlled-wide-other-4k60.csv','replay1-custom-wide-uni-4k60.csv',
    'replay1-normal-short-uni-4k60.csv','../replay1-normal-wide-uni-4k60.csv',yes[0] + '.tmp'];
  const seen = [];
  const valid = name => parse(fixtureRows()).map(r => {
    if (name.includes('-tall-')) return {...r,width:2560,height:1600};
    if (name.endsWith('-1440p60.csv')) return {...r,width:2560,height:1440};
    return r;
  });
  const archive = sampleArchive([...no,...yes], name => {
    seen.push(name);
    return schema.serializeCsv(valid(name));
  });
  assert.deepEqual(seen, [yes[0],yes[2],yes[3],yes[1]]);
  for (const name of yes) {
    assert.deepEqual(archive[name.slice(0,-4)], valid(name));
    for (const [field, index] of [['height',0],['width',2],['transport',3]]) {
      const rows = valid(name);
      rows[index][field] = field === 'transport' ? 'webrtc' : null;
      assert.throws(() => sampleArchive([name], () => schema.serializeCsv(rows)), {message:name});
    }
  }
});

test('loopback TLS replays separate delay scenarios, rate and encoder in per-profile medians with marker-only timing', () => {
  const samples = {};
  const profiles = ['1600p60','1600p120','1440p60','4k60'];
  const variants = ['uni','sunshine','adaptive'];
  for (const scenario of ['normal','controlled']) for (const [target, profile] of profiles.entries()) {
    const geometry = profile.startsWith('1600p') ? 'tall' : 'wide';
    for (const round of [1,2]) for (const [index,variant] of variants.entries()) {
      const rows = parse(fixtureRows());
      const base = target * 50 + (scenario === 'controlled' ? 25 : 0);
      rows.at(-1).frameAgeMs = base + 5*index + round;
      if (profile !== '4k60') for (const r of rows) Object.assign(r, {width:2560,height:geometry === 'tall' ? 1600 : 1440});
      samples[['replay'+round,scenario,geometry,variant,profile].join('-')] = rows;
    }
  }
  samples['retina1-motion-1600p60'] = samples['replay1-normal-tall-uni-1600p60'];
  samples['capture17-window-1600p60'] = samples['replay1-normal-tall-uni-1600p60'];
  const dom = loadReport(samples,320);
  const groups = dom.dataset.children.filter(el => el.label?.startsWith('本机 TLS 回放'));
  assert.equal(groups.length, 8);
  assert.equal(new Set(groups.map(g => g.label)).size, 8);
  for (const group of groups) {
    assert.equal(group.children.length,6);
    assert.equal(new Set(group.children.map(el => el.textContent)).size, 6);
    for (const option of group.children) {
      dom.dataset.value = option.value;
      dom.dataset.onchange();
      const [, scenario, , variant, profile] = option.value.split('-');
      const source = dom.source.textContent;
      assert.match(source, /M5 Pro 单机.*回环 TLS.*920 × 650 点.*高动态 NV12.*跳过桌面采集.*计时标记.*未投递系统键鼠/);
      assert.doesNotMatch(source, /Mac mini/);
      if (scenario === 'controlled') assert.match(source, /双向.*2 ms.*仅发送方向.*250 ms.*65 ms.*12 秒.*6040 至 6360 ms.*重叠/);
      else assert.match(source, /无额外排队.*不额外排队/);
      assert.equal(source.includes('仅将编码器替换为 Sunshine'), variant === 'sunshine');
      assert.equal(source.includes('自适应码率目标'), variant === 'adaptive');
      assert.equal(dom.summary.children[2].children[0].textContent, '标记至新帧 P50');
      assert.equal(dom['round-body'].children.length,6);
      const medians = Object.fromEntries(dom['round-medians'].children.map(tr =>
        [tr.children[1].textContent, Number(tr.children[5].textContent)]));
      const base = profiles.indexOf(profile)*50 + (scenario === 'controlled' ? 25 : 0);
      assert.deepEqual(medians, {'Uni Remote · 固定码率目标':base+1.5, 'Sunshine · 固定码率目标':base+6.5,
        'Uni Remote · 自适应码率目标':base+11.5});
      dom.jump.children[1].onclick();
      assert.equal(dom.sample.value,'2');
    }
  }
});

test('candidate recovery policy is not pooled with earlier adaptive replay samples',()=>{
  const samples={};
  for (const i of [1,2,3,4]) {
    const rows = parse(fixtureRows());
    rows.at(-1).frameAgeMs = i*10;
    samples['replay'+i+'-controlled-wide-adaptive-4k60']=rows;
  }
  const dom=loadReport(samples);
  dom.dataset.value='replay3-controlled-wide-adaptive-4k60';dom.dataset.onchange();
  const values=dom['round-medians'].children.map(tr=>[tr.children[1].textContent,Number(tr.children[5].textContent)]);
  assert.deepEqual(values,[['Uni Remote · 自适应码率目标',15],['Uni Remote · 自适应码率目标 · 0.4.3',35]]);
  assert.match(dom.source.textContent,/0\.4\.3/);
});

test('MacBook-size component comparisons are kept distinct from 16 by 9 HEVC',()=>{
  const dom=loadReport({'capture8-window-4k60':parse(fixtureRows())});
  for(const kind of ['motion','text']) {
    dom.condition.value='retina-'+kind+'-hevc';dom.condition.onchange();
    assert.deepEqual(dom['compare-body'].children.map(r=>r.children[0].textContent),
      ['2560 × 1600 · 60','2560 × 1600 · 120','3024 × 1964 · 60','3024 × 1964 · 120']);
    dom.condition.value=kind+'-hevc';dom.condition.onchange();
    assert.equal(dom['compare-body'].children.at(-1).children[0].textContent,'4K · 120');
  }
});

test('new workspace-sized runs keep their own ABBA comparison and actual Metal size',()=>{
  const samples={};
  for (const i of [34,37,52,53,54,55,56,57]) {
    const rows=parse(fixtureRows());
    if (i>=54) Object.assign(rows.at(-1),{drawableWidth:2582,drawableHeight:1453});
    samples['capture'+i+'-window-4k60']=rows;
  }
  const ui=loadReport(samples);
  assert.equal(ui.dataset.value,'capture54-window-4k60');
  assert.equal(ui['round-body'].children.length,4);
  assert.equal(ui['round-medians'].children.length,2);
  assert.match(ui.source.textContent,/0\.4\.4.*2582 × 1453/);
  ui.dataset.value='capture55-window-4k60';ui.dataset.onchange();
  assert.match(ui.source.textContent,/Sunshine/);
  ui.dataset.value='capture52-window-4k60';ui.dataset.onchange();
  assert.equal(ui['round-body'].children.length,2);
  assert.doesNotMatch(ui.source.textContent,/2582/);
});

test('synthetic display checks compare both refresh modes while preserving the earlier baseline',()=>{
  const samples={};
  for (let i=1;i<=6;i++) {
    const rows=parse(fixtureRows()).map(r=>({...r,width:2560,height:1600}));
    if (i>=3) Object.assign(rows.at(-1),{drawableWidth:2560,drawableHeight:1600});
    samples['retina'+i+'-motion-1600p120']=rows;
  }
  const ui=loadReport(samples);
  ui.dataset.value='retina3-motion-1600p120';ui.dataset.onchange();
  assert.match(ui.source.textContent,/0\.4\.4.*4K · 60 Hz 主屏.*2560 × 1600 像素/);
  assert.equal(ui['round-body'].children.length,4);
  assert.equal(ui['round-medians'].children.length,2);
  ui.dataset.value='retina5-motion-1600p120';ui.dataset.onchange();
  assert.match(ui.source.textContent,/120 Hz 主屏/);
  ui.dataset.value='retina2-motion-1600p120';ui.dataset.onchange();
  assert.match(ui.source.textContent,/920 × 650/);
  assert.equal(ui['round-body'].children.length,2);
});

test('large Metal presentation comparisons show both input and actual drawable sizes',()=>{
  const dom=loadReport({'capture54-window-4k60':parse(fixtureRows())});
  dom.condition.value='retina-presentation-NV12';dom.condition.onchange();
  assert.deepEqual(dom['compare-body'].children.map(r=>r.children[0].textContent),
    ['2560 × 1600 · 60','2560 × 1600 · 120','3024 × 1964 · 60','3024 × 1964 · 120']);
  assert.match(dom['compare-type'].textContent,/2560 × 1662/);
  const header=dom['compare-head'].children[0].children.map(c=>c.textContent).join(' ');
  assert.match(header,/Moonlight/);
  assert.doesNotMatch(header,/Sunshine/);
});

test('echo reference accepts only corresponding rows and distinguishes missing data from zero slow replies',()=>{
  const key='capture62-window-4k60',data={ [key]:[
    {elapsedMs:1000},{elapsedMs:2000},
    {elapsedMs:3000,presentFps:59.98723,transitP95Ms:7},
    {elapsedMs:4000,presentFps:56.12341,transitP95Ms:null}
  ]};
  const head='group,profile,startMs,endMs,presentFps,transitP95Ms,echoSamples,echoOver20Ms,echoMaxMs';
  const good='capture62-window,4k60,1920,2920,59.987,7,8,0,6.7';
  const empty='capture62-window,4k60,2920,3920,56.123,,0,,';
  for(const text of [good,empty,empty+'\n'+good,good+'\n'+good,good+'\n'+empty+'\n'+empty,
    good+'\n'+empty.replace('0,,','0,0,0'),good+'\n'+empty.replace('2920','2921'),
    good+'\n'+empty.replace('56.123','56.124'),good+'\n'+empty.replace(',,0,,',',7,0,,'),
    good+'\n'+empty.replace('62','63'),good.replace('8,0','8,1')+'\n'+empty,
    good.replace('6.7','20.1')+'\n'+empty,good.replace('6.7','NaN')+'\n'+empty,
    good.replace('8,0,6.7','8,9,25')+'\n'+empty,good.replace('8,0,6.7','451,0,2')+'\n'+empty]) {
    assert.throws(()=>attachEchoes(head+'\n'+text,data));
    assert.equal(data[key][2].echoSamples,undefined);
  }
  attachEchoes([head,good,empty].join('\n'),data);
  assert.deepEqual(data[key].map(r=>r.echoOver20Ms),[undefined,undefined,0,null]);
  assert.deepEqual(data[key].map(r=>r.echoMaxMs),[undefined,undefined,6.7,null]);
});

test('the independent echo experiment is kept separate and allows locating a coincident stall',()=>{
  const html=build();
  const {samples}=JSON.parse(html.match(/<script id="data" type="application\/json">(.*?)<\/script>/s)[1]);
  const echo=Object.values(samples).filter(rows=>rows.some(r=>r.echoSamples!=null));
  assert.equal(echo.length,60);
  assert.equal(echo.flat().filter(r=>r.echoSamples!=null).length,288+32*22+16*22+4*38);
  const ca=Object.fromEntries(Object.entries(samples).filter(([k])=>/^capture(8[2-9]|9[01])-/.test(k)));
  assert.equal(Object.keys(ca).length,20);
  const windowReport=loadReport(ca,320);
  for(const [id,strategy] of [[82,'Uni Remote 编码器，固定'],[86,'Sunshine 编码器，固定'],[90,'Uni Remote 编码器，自适应']]) {
    windowReport.dataset.value='capture'+id+'-window-1600p120';
    windowReport.dataset.onchange();
    assert(windowReport.source.textContent.includes(strategy));
    assert.match(windowReport.source.textContent,/系统连续动画.*独立回显/);
    assert.equal(windowReport['round-body'].children.length,10);
    assert.equal(windowReport['round-medians'].children.length,3);
  }
  const latest=Object.fromEntries(Object.entries(samples).filter(([k])=>/^capture(6[6-9]|7[0-9]|8[01])-/.test(k)));
  const report=loadReport(latest,320);
  assert.equal(report.dataset.value,'capture66-window-4k60');
  for (const [key,source,codec] of [
    ['capture66-window-4k60','显示回调','Uni Remote'],
    ['capture78-window-4k60','定时器','Sunshine'],
    ['capture71-window-1600p120','显示回调','Sunshine'],
    ['capture75-window-1600p120','定时器','Uni Remote']
  ]) {
    report.dataset.value=key;report.dataset.onchange();
    assert(report.source.textContent.includes(source) && report.source.textContent.includes(codec+' 编码器'));
    assert.match(report['round-title'].textContent,/0\.4\.5.*同步回显.*共 4 轮/);
    assert.equal(report['round-medians'].children.length,2);
    assert(report.jump.children.some(n=>n.textContent.startsWith('最高独立回显')));
  }
  const selected={};
  for(const k of ['capture58-window-1600p120','capture61-window-1600p120','capture63-window-1600p120',
    'capture64-window-1600p120','capture62-window-4k60','capture65-window-4k60']) selected[k]=samples[k];
  const ui=loadReport(selected,320);
  const change=value=>{ui.dataset.value=value;ui.dataset.onchange();};
  change('capture63-window-1600p120');
  assert.match(ui.source.textContent,/自适应.*独立回显.*低于目标 95% 的有 14 个，其中 14 个/);
  assert.equal(ui['round-body'].children.length,2);
  const jump=()=>ui.jump.children.find(b=>b.textContent.startsWith('最高独立回显'));
  assert.match(jump().textContent,/303\.8 ms/);
  jump().onclick();
  const entries=()=>Object.fromEntries(ui.detail.children.flatMap(group=>
    group.children[1].children.map(line=>line.children.map(el=>el.textContent))));
  assert.equal(entries()['最长往返'],'303.78 ms');
  change('capture62-window-4k60');
  assert.match(ui.source.textContent,/低于目标 95% 的有 0 个/);
  change('capture58-window-1600p120');
  assert.equal(entries()['最长往返'],undefined);
  assert.equal(jump(),undefined);
  assert.doesNotMatch(ui.source.textContent,/独立回显/);
});

test('combined summary admits only verified cases, timings, geometry and distinct arms',()=>{
  const raw=readFileSync(path.resolve(__dirname,'../docs/mac-combined.csv'),'utf8');
  const repeat=readFileSync(path.resolve(__dirname,'../docs/mac-combined-repeat.csv'),'utf8');
  const table=combinationTable(raw);
  assert.equal(table.length,20);
  assert.equal(table.filter(r=>r.freshP95===null).length,10);
  assert.equal(combinationTable(repeat,true).length,2);
  assert.throws(()=>combinationTable(raw,true));
  assert.throws(()=>combinationTable(repeat));
  const lines=raw.trim().split('\n');
  const change=(key,v,index=1)=>{
    const copy=lines.slice(), row=copy[index].split(',');
    row[copy[0].split(',').indexOf(key)]=v;
    copy[index]=row.join(',');
    return copy.join('\n');
  };
  const normal=lines.findIndex(r=>r.includes(',normal,'));
  const held=lines.findIndex(r=>r.includes(',controlled,'));
  for(const bad of [raw.replace('encoder','code'),raw.trim().split('\n').slice(0,-1).join('\n'),
      raw.replace(lines[1],lines[2]),change('encoder','=uni'),change('renderer','<script>'),
      change('fps','90'),change('profile','4k',normal),change('drawableHeight','-1'),
      change('freshP50','0',normal),change('freshP95','',held),change('ageP95','0'),
      change('ageP50','2e1'),change('presentFps','0'),change('presentFps','121.1'),
      change('decodeP95','NaN'),change('presentWaitP95','30000.01')]) {
    assert.throws(()=>combinationTable(bad));
  }
  assert.throws(()=>combinationTable(repeat.replace('controlled','normal'),true));
});

test('the reader keeps initial, single-component and four-trial results separate',()=>{
  const d=loadReport({'capture1-window-4k60':parse(fixtureRows())});
  const profile=d['combo-profile'],delay=d['combo-delay'],rows=d['combo-rows'];
  const values=i=>rows.children[i].children.map(e=>e.textContent);
  assert.equal(rows.children.length,4);
  assert.deepEqual(values(0).slice(0,2),['Uni Remote','Uni Remote']);
  assert.deepEqual(values(3).slice(0,2),['Sunshine','Moonlight']);
  assert.equal(values(0)[6],'—');
  delay.value='controlled';delay.onchange();
  assert.notEqual(values(0)[6],'—');
  assert.match(d['combo-context'].textContent,/两轮初测.*65 ms.*320 ms/);
  delay.value='repeat';delay.onchange();
  assert.equal(rows.children.length,2);
  assert.match(d['combo-context'].textContent,/四轮复测/);
  assert.equal(d['combo-repeat'].disabled,false);
  profile.value='4k-120';profile.onchange();
  assert.equal(delay.value,'controlled');
  assert.equal(d['combo-repeat'].disabled,true);
  assert.match(d['combo-context'].textContent,/两轮初测.*2560 × 1440/);
  assert.equal(rows.children.length,2);
  delay.value='normal';delay.onchange();
  assert.equal(values(0)[7],'—');
  profile.value='none';profile.onchange();
  assert.equal(rows.children.length,0);
});

test('the 251 ms experiment validates all arms and reports the time-weighted metric separately',()=>{
  const csv=readFileSync(path.resolve(__dirname,'../docs/mac-swept.csv'),'utf8');
  const table=sweptTable(csv);
  assert.equal(table.length,14);
  assert.equal(table.reduce((n,r)=>n+r.repeats,0),60);
  const lines=csv.trim().split('\n');
  const bad=(field,value,index=3)=>{
    const copy=lines.slice(), cells=copy[index].split(',');
    cells[lines[0].split(',').indexOf(field)]=value;
    copy[index]=cells.join(',');
    return copy.join('\n');
  };
  for(const invalid of [lines.slice(0,-1).join('\n'),csv.replace(lines[1],lines[2]),bad('heldP95Ms',''),
      bad('repeats','4'),bad('heldP99Ms','0.001'),bad('heldOver50Pct','101'),bad('heldOver100Pct','60'),
      bad('freshP95','2.0',1),bad('holds','14'),bad('encoder','unknown'),bad('ageP50','=1+1')])
    assert.throws(()=>sweptTable(invalid));
  const d=loadReport({'capture1-window-4k60':parse(fixtureRows())});
  const delay=d['combo-delay'],profile=d['combo-profile'],rows=d['combo-rows'];
  delay.value='swept';delay.onchange();
  assert.match(d['combo-context'].textContent,/6 轮.*251 ms/);
  assert(!d['combo-held'].hidden && !d['combo-extra'].hidden);
  assert.equal(rows.children.length,3);
  const values=rows.children[2].children.map(c=>c.textContent);
  assert.deepEqual(values.slice(0,2),['Uni Remote','试验 · 等待 2 ms']);
  assert.equal(values.length,9);
  assert(+values[5]>+values[4]);
  profile.value='4k-60';profile.onchange();
  assert.equal(rows.children.length,2);
  assert.match(d['combo-context'].textContent,/4 轮.*2560 × 1440/);
  delay.value='normal';delay.onchange();
  assert(d['combo-held'].hidden && d['combo-extra'].hidden);
  assert.equal(rows.children[0].children.length,8);
});

test('near-4K fixtures use 16:9 profile validation and preserve the marker boundary',()=>{
  const raw=readFileSync(path.resolve(__dirname,'../docs/mac-sessions/near2-text-1980p120.csv'),'utf8');
  const key='near2-text-1980p120';
  const items=sampleArchive([key+'.csv','near0-text-1980p120.csv','near2-motion-1980p60.csv'],()=>raw);
  assert.deepEqual(Object.keys(items),[key]);
  const edited=items[key].map((r,i)=>i===0?{...r,width:3518}:r);
  assert.throws(()=>sampleArchive([key+'.csv'],()=>schema.serializeCsv(edited)));
  const d=loadReport(items);
  d.dataset.value=key;d.dataset.onchange();
  assert.match(d.source.textContent,/3520 × 1980.*合成.*2582 × 1453.*没有采集主屏/);
  assert.match(d.meaning.textContent,/计时标记/);
});
