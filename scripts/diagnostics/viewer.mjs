'use strict';

// Embedded by build.cjs. No network access, storage, dynamic markup or external assets.
(() => {
  const $ = id => document.getElementById(id);
  const {schema, runs, session} = JSON.parse($('data').textContent);
  const element = (tag, content, className) => {
    const e = document.createElement(tag);
    if (content != null) e.textContent = content;
    if (className) e.className = className;
    return e;
  };
  const finite = Number.isFinite;
  const digits = [0,1,2,3].map(n => new Intl.NumberFormat('en-US', {
    minimumFractionDigits:n, maximumFractionDigits:n, useGrouping:false
  }));
  const format = (v, unit = '', decimals = 2) => finite(v) ?
    (v > 1e7 ? v.toExponential(2) : digits[decimals].format(v)) + (unit ? ' ' + unit : '') : '—';
  const ms = v => format(v, 'ms');
  const metric = (label, key, unit = 'ms', decimals = 2) => [label, key, unit, decimals];
  const duration = v => format(v / 1000, 's', 3);
  const options = $('dataset');
  const scrub = $('sample');
  const native = new Map(runs.map(r => [r.run, r]));
  let imported = null, run, rows, selected, charts, activeLoad = 0;
  const stages = [metric('编码', 'encodeMs'), metric('中转', 'relayMs'),
    metric('解码', 'decodeMs'), metric('解码至呈现', 'renderMs')];
  const rates = [['采集', 'captureFps'], ['编码', 'encodeFps'], ['发送', 'sendFps'],
    ['接收', 'receiveFps'], ['解码', 'fps'], ['呈现', 'presentFps']].map(([n, k]) => metric(n, k, 'FPS', 1));
  const ages = [metric('画面 P50', 'frameAgeMs'), metric('画面 P95', 'frameAgeP95Ms'),
    metric('媒体 RTT', 'rtt'), metric('控制 RTT', 'controlRtt')];
  const timing = [metric('采集回调至呈现', 'captureCallbackToPresentMs'), metric('源显示至呈现', 'sourceToPresentMs')];
  const ink = ['--blue', '--b2', '--b3', '--b4', '--b5', '--b6'];
  function selectOption(key, name) {
    const item = element('option', name);
    item.value = key;
    options.append(item);
  }
  for (const r of runs) selectOption(r.run, r.run + '　原生窗口 · ' +
    r.width + ' × ' + r.height + ' · 请求 ' + r.requestedFps + ' FPS');
  selectOption('session', '普通桌面 · 旧版被控端 · 10 次采样');

  function summary(label, value, unit, extra, digits = 2) {
    const stat = element('div', null, 'stat');
    const number = element('strong', format(value, '', digits));
    if (finite(value)) number.append(element('small', unit));
    stat.append(element('h3', label), number, element('small', extra));
    $('summary').append(stat);
  }
  function overview() {
    $('summary').replaceChildren();
    if (run) {
      $('status').textContent = 'M4 → M5 Pro　·　源屏 60 Hz　·　' + run.steadyFrames + ' 个稳态帧';
      summary('呈现速率', run.estimatedFps, 'FPS', '稳态 ' + format(run.sampleSeconds, 's', 3));
      summary('回调至呈现 P50', run.captureCallbackToPresentMsP50, 'ms', 'P95  ' + ms(run.captureCallbackToPresentMsP95));
      summary('编码 P50', run.encodeMsP50, 'ms', 'P95  ' + ms(run.encodeMsP95));
      summary('解码至呈现 P50', run.renderMsP50, 'ms', 'P95  ' + ms(run.renderMsP95));
      $('meaning').textContent = '整轮含预热，收到 ' + run.received + ' 帧，呈现 ' + run.presented + ' 帧。' +
        (run.validDisplayCount === rows.length ? '源显示时间戳完整。' : '源显示时间戳时序不完整，整组留空。');
      return;
    }
    const last = rows.at(-1);
    const valid = rows.filter(r => r.fps != null);
    const fresh = rows.filter(r => r.frameAgeMs != null);
    const inactive = valid.filter(r => r.fps === 0).length;
    const peaks = fresh.map(r => r.frameAgeP95Ms).filter(finite);
    const dropped = rows.map(r => r.dropped).filter(finite);
    $('status').textContent = rows.length + ' 次会话采样　·　' + duration(rows[0].elapsedMs) + ' – ' + duration(last.elapsedMs);
    summary('有效帧率记录', valid.length, '条', '无新帧 ' + inactive + ' 次', 0);
    summary('有效延迟记录', fresh.length, '条', '来自画面时间戳', 0);
    summary('最高滚动 P95', peaks.length ? Math.max(...peaks) : null, 'ms', '各采样点中的最高值');
    summary('已记录丢帧', dropped.length ? dropped.reduce((a, b) => a + b, 0) : null, '帧',
      dropped.length + ' 个有效区间', 0);
    $('meaning').textContent = '数据空缺时图线中断。显示的是各端最近一次采样，短区间内的速率差不等同于丢帧。';
  }

  function panel(id, title, unit, fields) {
    $(id + '-title').textContent = title;
    $(id + '-unit').textContent = unit;
    const legend = $(id + '-legend');
    legend.replaceChildren();
    const series = fields.map(([name, key], i) => ({name, key, i, visible:true}))
      .filter(s => rows.some(r => finite(r[s.key])));
    for (const s of series) {
      const button = element('button', null, 'series');
      const mark = element('span', null, 'mark');
      mark.style.setProperty('--ink', 'var(' + ink[s.i] + ')');
      if (s.i % 2) mark.style.borderTopStyle = 'dashed';
      button.append(mark, s.name);
      button.setAttribute('aria-pressed', 'true');
      button.onclick = () => {
        if (s.visible && series.filter(k => k.visible).length === 1) return;
        s.visible = !s.visible;
        button.setAttribute('aria-pressed', String(s.visible));
        draw();
      };
      legend.append(button);
    }
    return {canvas:$(id), series};
  }

  function drawChart({canvas, series}) {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 3);
    const px = Math.round(w * ratio), py = Math.round(h * ratio);
    if (canvas.width !== px || canvas.height !== py) { canvas.width = px; canvas.height = py; }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const style = getComputedStyle(document.documentElement);
    const color = key => style.getPropertyValue(key).trim();
    ctx.font = '11px system-ui';
    ctx.fillStyle = color('--muted');
    const lines = series.filter(s => s.visible);
    if (!lines.length) { canvas.bounds = null; ctx.fillText('这段记录没有可用数据', 6, h/2); return; }
    const max = Math.max(1, ...lines.map(s => Math.max(...rows.map(r => r[s.key] ?? 0))));
    const scale = 10 ** Math.floor(Math.log10(max));
    const ceiling = Math.ceil(max / scale * 2) * scale / 2;
    const ticks = [0, ceiling / 2, ceiling];
    const labels = ticks.map(t => t >= 1e4 ? t.toExponential(0) : String(Number(t.toPrecision(4))));
    const left = 43; // Align both tracks even when their y labels differ in length.
    const right = w - 9, top = 11, bottom = h - 23;
    const y = v => bottom - v / ceiling * (bottom - top);
    const start = rows[0].elapsedMs, span = rows.at(-1).elapsedMs - start;
    const x = i => left + (right - left) * (span ? (rows[i].elapsedMs - start) / span : i / Math.max(rows.length - 1, 1));
    canvas.bounds = {left, right};
    ctx.lineWidth = 1;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'right';
    for (const [i, value] of ticks.entries()) {
      ctx.fillText(labels[i], left - 7, y(value));
      ctx.beginPath();
      ctx.strokeStyle = color('--border');
      ctx.moveTo(left, y(value)); ctx.lineTo(right, y(value)); ctx.stroke();
    }
    const count = span ? Math.max(1, Math.min(6, Math.floor((right - left) / 90))) : 0;
    for (let i = 0; i <= count; i++) {
      ctx.textAlign = i === 0 ? 'left' : i === count ? 'right' : 'center';
      const f = i / Math.max(count, 1);
      ctx.fillText(format((start + span * f) / 1000, 's', span > 100000 ? 0 : 2), left + (right - left) * f, h - 7);
    }
    ctx.strokeStyle = color('--muted');
    ctx.beginPath(); ctx.moveTo(x(selected), top); ctx.lineTo(x(selected), bottom); ctx.stroke();
    for (const s of lines) {
      const c = color(ink[s.i]);
      ctx.setLineDash(s.i % 2 ? [5, 3] : []);
      ctx.lineWidth = 1.5; ctx.strokeStyle = c; ctx.fillStyle = c;
      ctx.beginPath();
      let moving = false;
      for (let i = 0; i < rows.length; i++) {
        const v = rows[i][s.key];
        if (!finite(v)) { moving = false; continue; }
        if (moving) ctx.lineTo(x(i), y(v));
        else {
          ctx.moveTo(x(i), y(v));
          if (!finite(rows[i+1]?.[s.key])) ctx.fillRect(x(i)-1.5, y(v)-1.5, 3, 3);
        }
        moving = true;
      }
      ctx.stroke(); ctx.setLineDash([]);
      if (finite(rows[selected][s.key])) {
        ctx.beginPath(); ctx.arc(x(selected), y(rows[selected][s.key]), 3.4, 0, Math.PI * 2); ctx.fill();
      }
    }
  }

  function draw() { for (const graph of charts) drawChart(graph); }
  function showGroup(title, fields) {
    const group = element('div', null, 'group');
    const list = element('dl');
    for (const [name, key, unit, digits] of fields) {
      const line = element('div');
      line.append(element('dt', name), element('dd', format(rows[selected][key], unit, digits)));
      list.append(line);
    }
    group.append(element('h3', title), list);
    $('detail').append(group);
  }
  function choose(i) {
    selected = i;
    scrub.value = String(i);
    const row = rows[i];
    $('index').textContent = (run ? '稳态帧 ' : '采样 ') + (i + 1) + ' / ' + rows.length;
    $('time').textContent = duration(row.elapsedMs);
    scrub.setAttribute('aria-valuetext', $('index').textContent + '　' + $('time').textContent);
    $('detail').replaceChildren();
    if (run) {
      showGroup('画面时间', [...timing, metric('相邻帧间隔', 'presentIntervalMs')]);
      showGroup('各段耗时', stages);
    } else {
      const size = row.width && row.height ? row.width + ' × ' + row.height : '尺寸未知';
      showGroup(size + '　·　' + (row.codec || '编码未知'), rates);
      showGroup('画面与网络', [...ages, metric('丢包', 'loss', '%'), metric('丢帧', 'dropped', '帧', 0),
        metric('发出码率', 'sendMbps', 'Mbps'), metric('接收码率', 'mbps', 'Mbps')]);
      showGroup('阶段读数', [metric('编码', 'encodeMs'), metric('组帧', 'assemblyMs'), metric('抖动缓冲', 'bufferMs'),
        metric('解码', 'decodeMs'), metric('接收至解码', 'processingMs'), metric('距上帧', 'lastFrameAgoMs'),
        metric('统计间隔', 'intervalMs'), metric('延迟样本', 'ageSamples', '帧', 0)]);
    }
    draw();
  }

  function load() {
    run = native.get(options.value);
    rows = run ? run.frames : options.value === 'custom' ? imported : session;
    scrub.max = String(rows.length - 1);
    scrub.disabled = rows.length < 2;
    overview();
    charts = run
      ? [panel('a', '画面延迟', 'ms', timing), panel('b', '分段耗时', 'ms', stages)]
      : [panel('a', '各阶段帧率', 'FPS', rates), panel('b', '画面延迟与往返时间', 'ms', ages)];
    choose(rows.length - 1);
  }
  for (const canvas of [$('a'), $('b')]) {
    const inspect = event => {
      if (!canvas.bounds) return;
      const {left, right} = canvas.bounds;
      const fraction = Math.max(0, Math.min(1, (event.clientX - canvas.getBoundingClientRect().left - left) / (right - left)));
      const start = rows[0].elapsedMs;
      const target = start + fraction * (rows.at(-1).elapsedMs - start);
      let closest = 0;
      for (let i = 1; i < rows.length; i++) {
        if (Math.abs(rows[i].elapsedMs - target) < Math.abs(rows[closest].elapsedMs - target)) closest = i;
      }
      choose(closest);
    };
    canvas.onpointerdown = e => { canvas.setPointerCapture(e.pointerId); inspect(e); };
    canvas.onpointermove = e => { if (canvas.hasPointerCapture(e.pointerId)) inspect(e); };
  }
  scrub.oninput = () => choose(scrub.valueAsNumber);
  $('load').onclick = () => $('file').click();
  $('file').onchange = async () => {
    const file = $('file').files[0];
    if (!file) return;
    $('file').value = '';
    const batch = ++activeLoad;
    $('err').hidden = true;
    try {
      if (file.size > 2 * 1024 * 1024) throw Error('请选择不超过 2 MB 的会话 CSV。');
      const text = await file.text().catch(() => { throw Error('无法读取这个文件。'); });
      if (batch !== activeLoad) return;
      imported = parseSession(text, schema);
      if (!options.querySelector('option[value="custom"]')) selectOption('custom', '本次导入 · 普通会话');
      options.value = 'custom';
      load();
    } catch (error) {
      if (batch !== activeLoad) return;
      $('err').textContent = error.message;
      $('err').hidden = false;
    }
  };
  options.onchange = () => { ++activeLoad; $('err').hidden = true; load(); };
  options.value = 'D';
  load();
  new ResizeObserver(draw).observe($('a'));
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', draw);
})();
