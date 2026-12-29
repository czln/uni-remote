'use strict';

// Embedded by build.cjs. No network access, storage, dynamic markup or external assets.
(() => {
  const $ = id => document.getElementById(id);
  const {schema, runs, session, samples, comparisons, combined=[], repeatHigh=[], swept=[], paired=[]} = JSON.parse($('data').textContent);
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
  const duration = v => format(finite(v) ? v / 1000 : null, 's', 3);
  const options = $('dataset');
  const scrub = $('sample');
  const native = new Map(runs.map(r => [r.run, r]));
  let imported = null, run, rows, selected, charts, hasCoverage, activeLoad = 0;
  const stages = [metric('编码', 'encodeMs'), metric('中转', 'relayMs'),
    metric('解码', 'decodeMs'), metric('解码至呈现', 'renderMs')];
  const rates = [['采集', 'captureFps'], ['编码', 'encodeFps'], ['发送', 'sendFps'],
    ['接收', 'receiveFps'], ['解码', 'fps'], ['呈现', 'presentFps']].map(([n, k]) => metric(n, k, 'FPS', 1));
  const submissionRates = rates.map(field => field[1]==='presentFps' ? metric('提交','presentFps','FPS',1) : field);
  const backend = row => row.transport==='d3d11' ? 'D3D11' : row.transport==='metal' ? 'Metal' : '';
  const ages = [metric('画面 P50', 'frameAgeMs'), metric('画面 P95', 'frameAgeP95Ms'),
    metric('媒体 RTT', 'rtt'), metric('控制 RTT', 'controlRtt')];
  const coverage = [metric('近 10 秒匹配','inputMatched10s','次',0),
    metric('近 10 秒被取代','inputSuperseded10s','次',0), metric('近 10 秒过期','inputExpired10s','次',0),
    metric('当前等待','inputPending','个',0)];
  const timing = [metric('采集回调至呈现', 'captureCallbackToPresentMs'), metric('源显示至呈现', 'sourceToPresentMs')];
  const ink = ['--blue', '--b2', '--b3', '--b4', '--b5', '--b6', '--b7', '--b8'];
  function selectOption(key, name, parent = options) {
    const item = element('option', name);
    item.value = key;
    parent.append(item);
  }
  const cases = Object.keys(samples);
  const marker = () => /^(?:final|capture|sustain|retina|replay|near)/.test(options.value);
  // Capture mode comes from the recorded experiment, never from the filename's
  // target rate or measured FPS. A new round stays unclassified until verified.
  const policies4K = {
    '原间隔 0.95 / FPS': [1,2,3,6],
    '取消间隔（仅测试）': [4,5,7],
    '产品自适应': [8,9]
  };
  const policies1600 = {
    '初版自适应 · 常规更新': [10,11],
    '初版自适应 · 双倍更新压力': [12],
    '原间隔 0.95 / FPS': [13],
    '采集后节流 · 常规更新': [14],
    '采集后节流 · 双倍更新压力': [15]
  };
  // Profiles describe received pixels. In particular, 1440p60 was scaled from
  // the 4K primary and 1600p60 was rate-limited on the 120 Hz primary.
  function pairedEcho(mode,a,b) {
    const test={rate:'固定',service:'响应式视频',mode:'0.4.5 · 大窗口 · '+mode,echo:true,clock:mode};
    return [{...test,ids:a},{...test,ids:b,reference:true}];
  }
  const loops={rate:'自适应',service:'响应式视频',mode:'0.4.6 · 大窗口 · 事件循环实测',
    clock:'系统连续动画',echo:true,loop:true};
  const tests4K = [
    {...loops,ids:[92,95]},
    ...pairedEcho('显示回调',[66,69],[67,68]),
    ...pairedEcho('定时器',[79,80],[78,81]),
    {ids:[16], rate:'固定', service:'普通等级', mode:'自动节奏合并'},
    {ids:[20], rate:'自适应', service:'响应式视频'},
    {ids:[21], rate:'自适应', service:'默认等级'},
    {ids:[22,25], rate:'固定', service:'响应式视频'},
    {ids:[23,24], rate:'固定', service:'响应式视频', reference:true},
    {ids:[34,37], rate:'固定', service:'响应式视频', mode:'0.4.2 · 节奏校正'},
    {ids:[35,36], rate:'固定', service:'响应式视频', mode:'0.4.2 · 节奏校正', reference:true},
    {ids:[42,43], rate:'自适应', service:'响应式视频', mode:'0.4.2 · 显示回调更新'},
    {ids:[48,49], rate:'自适应', service:'响应式视频', mode:'0.4.3 · 旧版采样'},
    {ids:[52,53], rate:'自适应', service:'响应式视频', mode:'0.4.3 · 独立采样计时'},
    {ids:[54,57], rate:'固定', service:'响应式视频', mode:'0.4.4 · 工作区大窗口'},
    {ids:[55,56], rate:'固定', service:'响应式视频', mode:'0.4.4 · 工作区大窗口',reference:true},
    {ids:[62,65], rate:'自适应', service:'响应式视频', mode:'0.4.4 · 大窗口及独立回显',echo:true}
  ];
  const tests1600 = [
    {...loops,ids:[93,94]},
    ...pairedEcho('系统连续动画',[82,85,87,88],[83,84,86,89]),
    {ids:[90,91],rate:'自适应',service:'响应式视频',mode:'0.4.5 · 大窗口 · 系统连续动画',clock:'系统连续动画',echo:true},
    ...pairedEcho('显示回调',[70,73],[71,72]),
    ...pairedEcho('定时器',[75,76],[74,77]),
    {ids:[17,18], rate:'固定', service:'普通等级', mode:'自动节奏合并'},
    {ids:[19], rate:'自适应', service:'默认等级', mode:'初测'},
    {ids:[26,29], rate:'固定', service:'响应式视频'},
    {ids:[27,28], rate:'固定', service:'响应式视频', reference:true},
    {ids:[30,33], rate:'自适应', service:'响应式视频'},
    {ids:[31,32], rate:'自适应', service:'默认等级'},
    {ids:[38,41], rate:'固定', service:'响应式视频', mode:'0.4.2 · 节奏校正'},
    {ids:[39,40], rate:'固定', service:'响应式视频', mode:'0.4.2 · 节奏校正', reference:true},
    {ids:[44,45], rate:'自适应', service:'响应式视频', mode:'0.4.2 · 显示回调更新'},
    {ids:[46,47], rate:'自适应', service:'响应式视频', mode:'0.4.2 · 双倍更新压力'},
    {ids:[50,51], rate:'自适应', service:'响应式视频', mode:'0.4.3 · 独立采样计时'},
    {ids:[58,61], rate:'固定', service:'响应式视频', mode:'0.4.4 · 工作区大窗口'},
    {ids:[59,60], rate:'固定', service:'响应式视频', mode:'0.4.4 · 工作区大窗口',reference:true},
    {ids:[63,64], rate:'自适应', service:'响应式视频', mode:'0.4.4 · 大窗口及独立回显',echo:true}
  ];
  function describe(key) {
    const profile = key.split('-').at(-1);
    const tall = profile.startsWith('1600p');
    const size = profile === 'desktop' ? '普通桌面' :
      profile.replace('1440p','1440p · ').replace('1600p','2560 × 1600 · ')
        .replace('1964p','3024 × 1964 · ').replace('1980p','3520 × 1980 · ').replace('4k','4K · ') + ' FPS';
    const capture = key.match(/^capture(\d+)-window-/);
    const fixture = key.match(/^(?:final|retina|near)(\d+)-(motion|text)-/);
    const retina = key.startsWith('retina');
    const kind = fixture?.[2] === 'motion' ? '合成高动态' : '合成滚动文字';
    const shortTarget = profile.replace('4k','4K').replace('p','p/');
    if (key.startsWith('replay')) {
      const [id, scenario, , variant] = key.split('-');
      const controlled = scenario === 'controlled';
      const reference = variant === 'sunshine';
      const rate = variant === 'adaptive' ? '自适应' : '固定';
      const label = '第 ' + id.slice(6) + ' 轮';
      const group = '本机 TLS 回放 · ' + (controlled ? '受控时延' : '无额外排队') + '　' + size;
      const candidate=variant==='adaptive' && controlled && ['3','4'].includes(id.slice(6));
      const policy = (reference ? 'Sunshine' : 'Uni Remote') + ' · ' + rate + '码率目标'+
        (candidate?' · 0.4.3':'');
      const compact = shortTarget + ' · ' + label + ' · ' + (controlled ? '受控' : '常规') + ' · ' +
        (reference ? 'Sunshine' : 'Uni') + ' ' + rate + (candidate?' 0.4.3':'');
      return {group, policy, label, compact, controlled, reference, replay:true,
        name:group + ' · ' + policy + ' · ' + label};
    }
    let title, round, policy, display, experiment, encoder;
    if (capture) {
      title = '独立屏 · 自有滚动窗口';
      round = Number(capture[1]);
      display = tall ? '独立 2560 × 1600 虚拟屏（120 Hz，可能为副屏）' : '独立 4K 主屏（60 Hz）';
      if (tall || ['1440p60','4k60'].includes(profile)) {
        policy = Object.entries(tall ? policies1600 : policies4K).find(([,ids]) => ids.includes(round))?.[0];
        experiment = (tall ? tests1600 : tests4K).find(test => test.ids.includes(round));
      }
      if (experiment) {
        if (tall) display = '独立 2560 × 1600 虚拟主屏（120 Hz，已核验）';
        encoder = experiment.reference ? 'Sunshine' : 'Uni Remote';
        policy = [experiment.mode, encoder, experiment.rate + '码率目标', experiment.service].filter(Boolean).join(' · ');
      } else if (!policy && !tall) display = '显示模式未记录';
    } else if (key.startsWith('near')) {
      round=Number(fixture[1]);
      title='0.4.6 · 16∶9 高刷 · '+kind;
      display='实收 '+size;
      policy=round<=4?'固定码率目标':'自适应码率目标';
    } else if (retina) {
      round = Number(fixture[1]);
      const trial=fixture[2]==='motion' && [3,4,5,6].includes(round);
      title = (trial ? '0.4.4 · 合成输入与主屏模式 · ' : '0.4.2 · MacBook 尺寸 · ') + kind;
      if (trial) display = [3,6].includes(round) ? '4K · 60 Hz 主屏' : '2560 × 1600 · 120 Hz 主屏';
      policy = display ? display+' · 固定码率目标' : '直接生成 NV12 帧';
    } else if (fixture) {
      const n = Number(fixture[1]);
      title = (n < 5 ? '早期试跑 · ' : '0.4.0 · ') + kind;
      round = n < 5 ? n : n - 4;
      policy = '直接生成视频帧';
    } else {
      title = key.startsWith('real') ? '0.3.0 · 主屏与系统共享并行' : '合成持续测试 · ' + key.slice(8, -(profile.length + 1));
    }
    if (/^0\.4\.[23456] · /.test(experiment?.mode)) title=experiment.mode.split(' · ')[0]+' · '+title;
    if (experiment?.clock) title+=' · '+experiment.clock;
    if (experiment?.echo) title+=' · 同步回显';
    const group = title + '　' + size;
    const label = round ? '第 ' + round + ' 轮' : '';
    const shortPolicy = experiment ? (experiment.reference ? 'Sunshine' : 'Uni') + ' ' + experiment.rate +
      '／' + experiment.service.slice(0,2) + (experiment.mode === '初测' ? ' 初测' : '') : policy || '未记录';
    const compact = key.startsWith('near') ? shortTarget+' · '+label+' · '+policy : retina ? shortTarget + ' · ' + label + ' · ' + (display || kind) :
      capture ? shortTarget + ' · ' + label + ' · ' + shortPolicy : null;
    return {group, label, policy, display, size, compact, experiment, encoder, name:group + (label ? '　·　' + label : '')};
  }
  const descriptions = new Map(cases.map(key => [key, describe(key)]));
  // Keep the requested target and round at the start of each compact option.
  // Native pickers often elide the tail on narrow displays.
  const groups = new Map();
  for (const [key, info] of descriptions) {
    if (info.compact && cases.length > 12) {
      if (!groups.has(info.group)) {
        const group = element('optgroup');
        group.label = info.group;
        options.append(group);
        groups.set(info.group, group);
      }
      selectOption(key, info.compact, groups.get(info.group));
    } else selectOption(key, info.name);
  }
  options.style.minWidth = '0';
  for (const r of runs) selectOption(r.run, r.run + '　旧原生实验 · ' +
    r.width + ' × ' + r.height + ' · 请求 ' + r.requestedFps + ' FPS');
  selectOption('session', '普通桌面 · 旧版被控端 · 10 次采样');

  function summary(label, value, unit, extra, digits = 2) {
    const stat = element('div', null, 'stat');
    const number = element('strong', format(value, '', digits));
    if (finite(value)) number.append(element('small', unit));
    stat.append(element('h3', label), number, element('small', extra));
    $('summary').append(stat);
  }
  function steady(data, trim = 2) {
    const measured = data.slice(trim);
    const weighted = key => {
      const valid = measured.filter(r => finite(r[key]) && r.intervalMs > 0);
      const host = key==='captureFps' || key==='encodeFps' || key==='sendFps';
      const interval = host && valid.some(r=>r.hostIntervalMs>0) ? 'hostIntervalMs' : 'intervalMs';
      if (valid.some(r=>!(r[interval]>0))) return null;
      const total = valid.reduce((s, r) => s + r[interval], 0);
      return total ? valid.reduce((s, r) => s + r[key] * r[interval], 0) / total : null;
    };
    const valid = measured.filter(r => r.intervalMs > 0);
    // Match lan-results.py for complete bundled runs. An imported CSV can
    // start mid-session, so its first cumulative frame count is not a delta.
    const from = data[trim - 1]?.frames;
    const to = data.at(-1).frames;
    const complete = trim > 0 && measured.length > 0 && valid.length === measured.length &&
      finite(from) && measured.every((r, i) => finite(r.frames) && r.frames >= data[trim+i-1].frames);
    const timed = complete ? valid : valid.filter(r => finite(r.presentFps));
    const total = timed.reduce((s, r) => s + r.intervalMs, 0);
    const fps = complete ? (to - from) * 1000 / total : weighted('presentFps');
    const drops = measured.length && measured.every(r => finite(r.dropped))
      ? measured.reduce((s, r) => s + r.dropped, 0) : null;
    return {fps, total:total || null, capture:weighted('captureFps'), encode:weighted('encodeFps'), drops};
  }
  function median(values) {
    const sorted = values.filter(finite).sort((a,b) => a-b);
    if (!sorted.length) return null;
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid-1] + sorted[mid]) / 2;
  }
  function policyCell(policy) {
    const cell = element('td', policy || '未记录');
    cell.style.whiteSpace = 'normal';
    cell.style.minWidth = '10em';
    cell.style.maxWidth = '15em';
    return cell;
  }
  function showRounds() {
    const current = descriptions.get(options.value);
    const entries = current?.label ? [...descriptions].filter(([,info]) => info.group === current.group) : [];
    $('rounds').hidden = entries.length < 2;
    $('round-body').replaceChildren();
    $('round-medians').replaceChildren();
    if ($('rounds').hidden) return;
    $('round-title').textContent = '同档记录 · ' + current.group + '　共 ' + entries.length +
      (current.replay ? ' 份记录' : ' 轮');
    const byPolicy = new Map();
    for (const [key, info] of entries) {
      const tr = element('tr');
      const cell = element('td');
      const button = element('button', info.label);
      button.setAttribute('aria-pressed', String(key === options.value));
      button.setAttribute('aria-label', info.replay ? info.name : info.name + ' · ' + (info.policy || '未记录'));
      button.onclick = () => {
        options.value = key;
        options.onchange();
        options.focus();
      };
      cell.append(button);
      tr.append(cell, policyCell(info.policy));
      const stats = steady(samples[key]);
      const last = samples[key].at(-1);
      const values = [stats.capture, stats.encode, stats.fps, last.frameAgeMs, last.frameAgeP95Ms,
        last.inputFrameMs, last.inputFrameP95Ms];
      for (const n of values) tr.append(element('td', format(n)));
      tr.append(element('td', format(stats.drops, '', 0)));
      $('round-body').append(tr);
      if (info.policy) {
        if (!byPolicy.has(info.policy)) byPolicy.set(info.policy, []);
        byPolicy.get(info.policy).push([...values, stats.drops]);
      }
    }
    for (const [policy, sets] of byPolicy) {
      if (sets.length < 2) continue;
      const tr = element('tr');
      tr.append(element('td', sets.length + ' 轮中位数'), policyCell(policy));
      for (let col = 0; col < sets[0].length; col++) {
        const values = sets.map(set => set[col]).filter(finite);
        const cell = element('td', format(median(values)));
        if (values.length && values.length < sets.length) cell.append(element('small', ' (' + values.length + ' 轮)'));
        tr.append(cell);
      }
      $('round-medians').append(tr);
    }
  }
  function overview() {
    $('summary').replaceChildren();
    $('source').textContent='';
    showRounds();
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
    if (backend(last)) {
      const dxgi=last.transport==='d3d11';
      const key=options.value;
      const capture=key.startsWith('capture');
      const trim=Object.hasOwn(samples,key) ? 2 : 0;
      const {fps,total}=steady(rows,trim);
      summary(dxgi?'平均提交帧率':'平均呈现帧率',fps,'FPS',duration(total)+(trim?' · 略去前两次采样':' · 有效区间'));
      summary('画面延迟 P50',last.frameAgeMs,'ms','P95  '+ms(last.frameAgeP95Ms)+' · 最近 10 秒');
      summary(marker()?'标记至新帧 P50':'输入后首帧 P50',last.inputFrameMs,'ms','P95  '+ms(last.inputFrameP95Ms)+' · 最近 10 秒');
      summary('视频 RTT',last.rtt,'ms','时钟误差估计  '+ms(last.clockBoundMs));
      if (dxgi) {
        $('source').textContent='Windows 主控 · D3D11。按实际采样间隔加权，零帧区间计入均值。';
      } else if (capture) {
        const info = descriptions.get(key);
        const exp = info.experiment;
        let description = info.policy ? '采集策略为「' + info.policy + '」。' : '采集策略未记录。';
        if (exp) {
          const targets = rows.map(r => r.targetKbps).filter(v => finite(v) && v > 0);
          const low = Math.min(...targets) / 1000, high = Math.max(...targets) / 1000;
          const range = targets.length ? '（采样上限 ' + low + (low === high ? '' : '–' + high) + ' Mbps）' : '';
          description = (exp.mode ? exp.mode + '，' : '') + info.encoder + ' 编码器，' + exp.rate +
            '码率目标' + range + '，网络服务等级设为' + exp.service + '。' +
            (exp.reference ? '仅替换编码器，其余链路使用 Uni Remote。' : '');
        }
        if (last.drawableWidth && last.drawableHeight) {
          description+='末帧由 Metal 按 '+last.drawableWidth+' × '+last.drawableHeight+' 像素绘制，显示器仍可能缩放。';
        }
        if (exp?.echo) {
          const windows=rows.slice(trim).filter(r=>r.echoSamples>0);
          const low=windows.filter(r=>finite(r.presentFps) && r.presentFps<.95*(key.endsWith('120')?120:60));
          const slow=low.filter(r=>r.echoOver20Ms>0);
          description+='独立回显只用于本轮实验，按收到回复的时刻近似对齐。';
          if (windows.length) description+='有效区间 '+windows.length+' 个，呈现低于目标 95% 的有 '+low.length+
            ' 个，其中 '+slow.length+' 个同时出现回显超过 20 ms。';
        }
        if (exp?.loop) description+='事件循环探针含 1 ms 标称采样间隔，双方用本地时钟分别测量。';
        $('source').textContent='Mac mini ' + info.display + '，请求 ' + info.size + '。' + description +
          'ScreenCaptureKit 只采集测试进程自己的合成滚动窗口。仅发送计时标记，未投递系统键鼠。完整桌面、解锁和登录后性能仍需单独验收。';
      } else if (key.startsWith('replay')) {
        const info = descriptions.get(key);
        const timing = info.controlled
          ? '视频通道双向各增加至少 2 ms。仅发送方向每 250 ms 暂停最后 65 ms，并在每个 12 秒周期的第 6040 至 6360 ms 暂停，重叠时段只计一次。'
          : '视频通道不额外排队。';
        $('source').textContent = info.name + '。M5 Pro 单机运行两端，经本机回环 TLS 传输，接收窗口为 920 × 650 点。' +
          timing + (info.reference ? '仅将编码器替换为 Sunshine，其余链路使用 Uni Remote。' : '') +
          '高动态 NV12 合成源跳过桌面采集，采集 FPS 表示合成供帧速率。仅发送计时标记，未投递系统键鼠。';
      } else if (key.startsWith('near')) {
        const info=descriptions.get(key);
        $('source').textContent=info.name+'。'+info.policy+'。Mac mini 以合成 NV12 帧直接供给编码器，经实际局域网传输。'+
          '末帧由本机 Metal 按 '+pixelSize(last.drawableWidth,last.drawableHeight)+' 绘制。没有采集主屏、创建虚拟屏或发送系统键鼠。';
      } else if (key.startsWith('retina')) {
        const info=descriptions.get(key);
        const output = info.display ? info.display+'，接收窗口为当前工作区，末帧由 Metal 按 '+
          (last.drawableWidth && last.drawableHeight ? last.drawableWidth+' × '+last.drawableHeight+' 像素' : '未知尺寸')+'绘制。' :
          'MacBook 的接收窗口为 920 × 650 点，未测物理显示器全屏呈现。';
        $('source').textContent=info.name + '。Mac mini 直接生成 NV12 帧，跳过桌面采集，采集 FPS 表示合成供帧速率。' +
          output + '仅发送计时标记，未投递系统键鼠。';
      } else if (marker()) {
        $('source').textContent='Mac mini 合成画面经应用的加密连接传至 MacBook。没有采集主屏，输入使用计时标记。';
      } else if (key.startsWith('real')) {
        $('source').textContent='历史主屏记录，系统「屏幕共享」也在运行，主屏为 60 Hz。测试未发送键鼠，独立运行及登录后性能仍需单独验收。';
      } else {
        $('source').textContent='按实际采样间隔加权，零帧区间计入均值。';
      }
      $('meaning').textContent='传输含编码后排队及组帧，' + (dxgi ?
        '解码至提交含渲染至提交。提交以 DXGI Present 成功返回为准。画面延迟和输入后首帧计时均截止于此，未测显示器扫描时间。' :
        '解码至呈现含提交至呈现。') + 'TCP 重传为连接累计计数。缺测显示为「—」。' +
        (rows.some(r=>r.hostSampleAgeMs!=null) ? '主机与主控分别计时，同一份主机统计最多使用一次。' :
         '历史记录可能重复显示最近一次的主机采样，主机跳帧不宜逐行相加。');
      if (rows.some(r=>finite(r.mediaAckMs) || finite(r.mediaAckP95Ms) || finite(r.targetKbps))) {
        $('meaning').textContent+=' 帧确认由发送端计时，从编码完成到收到对端整帧确认，含 TLS 排队和对端等待。编码目标为采样时设置的上限。';
      }
      if (rows.some(r=>finite(r.rttSamples))) {
        $('meaning').textContent+=' 视频 RTT 为最近一次心跳往返时间，已扣除对端处理时间。分布覆盖最近 10 秒，连续 2.5 秒无有效回复时清空。';
      }
      if (hasCoverage) {
        $('meaning').textContent+=' 每 100 ms 最多记录一个计时标记。近 10 秒按标记匹配、被新标记取代或等待 2 秒过期的时刻统计。'+
          '当前等待单独列出。延迟只采用有效匹配样本，缺样无法说明操作是否生效。';
      }
      if (rows.some(r=>r.drawableWidth>0 && r.drawableHeight>0)) {
        $('meaning').textContent+=dxgi ?
          ' 输出尺寸取上次成功提交的 D3D11 交换链缓冲区，受窗口缩放影响，无法据此判断物理屏幕的分辨率。' :
          ' 呈现尺寸取上次实际显示的 Metal 纹理，受窗口缩放影响，无法据此判断物理屏幕的分辨率。';
      }
      return;
    }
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
  function detailValue(row, key, unit, digits) {
    if (Array.isArray(key)) return pixelSize(row[key[0]],row[key[1]]);
    const v=row[key];
    if (key==='displaySync' || key==='audioActive') return v===true ? '开' : v===false ? '关' : '—';
    if (key==='powerEfficientDecoder') return v===true ? '硬件解码' : v===false ? '软件解码' : '—';
    // Match the live HUD. Never round a measured duration away or turn
    // a nonzero tail into zero or a partial tail into the entire window.
    if (key==='visibleAgeOver50Pct' || key==='visibleAgeOver100Pct') {
      if (v>0 && v<0.01) return '<0.01 %';
      if (v>99.99 && v<100) return '>99.99 %';
    }
    if (key==='visibleAgeDurationMs' && v>0 && v<0.1) return '<0.1 ms';
    return format(v,unit,digits);
  }
  function showGroup(title, fields, note) {
    const group = element('div', null, 'group');
    const list = element('dl');
    for (const [name, key, unit, digits] of fields) {
      const line = element('div');
      const value=detailValue(rows[selected],key,unit,digits);
      line.append(element('dt', name), element('dd', value));
      list.append(line);
    }
    group.append(element('h3', title), list);
    if (note) group.append(element('p', note, 'note'));
    $('detail').append(group);
  }
  function pixelSize(w,h) {
    return w>0 && h>0 && Number.isInteger(w) && Number.isInteger(h) ? w+' × '+h+' px' : '—';
  }
  // A healthy final ten-second window can hide an earlier stall. Point to
  // the original interval. Never compute a session P95 from interval P95s.
  const jumpTargets=new Map();
  function jumps() {
    const host=$('jump');
    host.replaceChildren();jumpTargets.clear();
    if (run || rows.length<2) return;
    const start=Object.hasOwn(samples,options.value)?2:0;
    function add(label,get,unit,minimum=false,positive=false) {
      let value=null, index=-1;
      for(let i=start;i<rows.length;i++) {
        const v=get(rows[i],i);
        if (!finite(v) || v<0 || (positive && v===0)) continue;
        if (value==null || (minimum?v<value:v>value)) {value=v;index=i;}
      }
      if (index<0) return;
      const button=element('button',label+' '+format(value,unit,unit==='包'?0:1));
      button.title='跳到 '+duration(rows[index].elapsedMs)+' 的采样。'+
        (minimum?'静态画面的低帧率不代表卡顿。':'分位数按当时的统计窗口读取。');
      button.setAttribute('aria-controls','sample detail');
      button.onclick=()=>{choose(index);scrub.focus();};
      if (!jumpTargets.size) host.append(element('span','跳到'));
      jumpTargets.set(button,index);
      host.append(button);
    }
    const dxgi = rows.at(-1).transport==='d3d11';
    add(dxgi?'最低提交':'最低呈现',r=>r.presentFps,'FPS',true);
    add('最高画面 P95',r=>r.frameAgeP95Ms,'ms');
    add(dxgi?'最高加权帧龄 P95':'最高可见帧龄 P95',r=>r.visibleAgeP95Ms,'ms');
    if(rows.some(r=>finite(r.rttMaxMs))) add('最高视频 RTT',r=>r.rttMaxMs,'ms');
    else add('最高视频 RTT',r=>r.rtt,'ms');
    add('最高独立回显',r=>r.echoMaxMs,'ms');
    if (rows.some(r=>finite(r.viewerLoopMaxMs))) {
      add('主控最长间隔',r=>r.viewerLoopMaxMs,'ms');
      add('被控最长间隔',r=>r.hostLoopMaxMs,'ms');
    }
    add('最多重传',(r,i)=>{
      const previous=rows[i-1]?.tcpRetransmits;
      if (!finite(previous) || !finite(r.tcpRetransmits)) return null;
      return r.tcpRetransmits-previous;
    },'包',false,true);
  }
  function choose(i) {
    selected = i;
    for (const [button, index] of jumpTargets) button.setAttribute('aria-pressed',String(index===i));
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
      const renderer=backend(row), dxgi=row.transport==='d3d11';
      const prefix = renderer ? '各阶段帧率' : row.width && row.height ? row.width + ' × ' + row.height : '尺寸未知';
      showGroup(prefix + '　·　' + (row.codec || '编码未知') + (renderer ? ' · '+renderer : ''), dxgi ? submissionRates : rates);
      if (renderer) showGroup('画面尺寸与同步',[
        ['接收视频',['width','height']],[dxgi?'输出缓冲区':'呈现纹理',['drawableWidth','drawableHeight']],
        ['垂直同步','displaySync']],
        row.displaySync==null ? null :
          '垂直同步为采样时读取的 '+renderer+' 状态。近 10 秒的统计可能包含切换前的画面。');
      if (dxgi) {
        showGroup('Windows 主控', [
          ['解码方式','powerEfficientDecoder'], metric('进程 CPU','viewerCpuPct','%'),
          metric('提交间隔 P99','intervalP99Ms'), metric('最长停顿','freezeMaxMs'),
          metric('加权帧龄 P50','visibleAgeP50Ms'), metric('加权帧龄 P99','visibleAgeP99Ms'),
          metric('输入后首帧 P99','inputFrameP99Ms'), metric('主控调度延误','viewerLoopLagMaxMs')
        ]);
        if (rows.some(r=>r.audioActive!=null || finite(r.audioRcvPps))) showGroup('主控音频', [
          ['播放','audioActive'], metric('接收包率','audioRcvPps','包/秒',1), metric('缓冲','audioBufMs'),
          metric('缓冲不足','audioUnderruns','次',0), metric('缓冲溢出','audioOverruns','次',0)
        ]);
      }
      showGroup('画面与网络', [...ages, metric('丢包', 'loss', '%'), metric('丢帧', 'dropped', '帧', 0),
        metric('发出码率', 'sendMbps', 'Mbps'), metric('接收码率', 'mbps', 'Mbps')]);
      showGroup('阶段读数', [metric('编码', 'encodeMs'), metric('组帧', 'assemblyMs'), metric('抖动缓冲', 'bufferMs'),
        metric('解码', 'decodeMs'), metric('接收至解码', 'processingMs'), metric('距上帧', 'lastFrameAgoMs'),
        metric('统计间隔', 'intervalMs'), metric('延迟样本', 'ageSamples', '帧', 0)]);
      if (renderer && rows.some(r=>finite(r.visibleAgeDurationMs))) {
        showGroup(dxgi?'估算帧龄 · 按提交间隔加权':'可见帧龄 · 按停留时间加权',[
          metric('帧龄 P95','visibleAgeP95Ms'),metric('有效时长','visibleAgeDurationMs','ms',1),
          metric('超过 50 ms','visibleAgeOver50Pct','%'),metric('超过 100 ms','visibleAgeOver100Pct','%')],
          dxgi?'近 10 秒内按两次 DXGI Present 成功返回的间隔加权。只计校时有效的完整区间，间隔超过 500 ms 后重新起算。' :
            '按画面从采集到被替换的时间估算。近 10 秒只计校时有效的完整显示区间，间隔超过 500 ms 后重新起算。');
      }
      if (row.echoSamples!=null) showGroup('独立回显 · 本区间',[
        metric('收到回复','echoSamples','次',0), metric('超过 20 ms','echoOver20Ms','次',0),
        metric('最长往返','echoMaxMs')]);
      if (row.viewerLoopMaxMs!=null) showGroup('事件循环间隔 · 本区间',[
        metric('主控 P95','viewerLoopP95Ms'),metric('主控最大值','viewerLoopMaxMs'),
        metric('被控 P95','hostLoopP95Ms'),metric('被控最大值','hostLoopMaxMs')]);
      if (row.hostSampleAgeMs!=null || row.hostSampleId!=null) {
        const fields=[metric('会话内序号','hostSampleId','',0), metric('主机统计间隔','hostIntervalMs'),
          metric('收到后等待记录','hostSampleAgeMs')];
        let note;
        if (row.hostLateMs!=null) {
          fields.push(metric('晚于本行结算','hostLateMs','ms',0));
          note='主控收到迟到的主机统计后，已回填本行原先空缺的数据。';
        } else if (row.hostSampleAgeMs>500) {
          note='该主机统计可能与本行错位。';
        }
        showGroup('主机采样',fields,note);
      }
      if (hasCoverage) showGroup('计时标记',coverage);
      if (renderer) showGroup('原生计时',[
        metric('视频 RTT P50','rttP50Ms'),metric('视频 RTT P95','rttP95Ms'),
        metric('视频 RTT 最大值','rttMaxMs'),metric('RTT 样本','rttSamples','次',0),
        metric('源帧至采集回调', 'captureMs'),metric('编码前排队','captureQueueMs'),metric('传输 P95','transitP95Ms'),metric('编码后排队', 'packetQueueMs'),
        metric('帧确认均值','mediaAckMs'),metric('帧确认 P95','mediaAckP95Ms'),metric('编码目标上限','targetKbps','kbps',0),
        metric('传输估算', 'transitMs'),metric(dxgi?'解码至提交':'解码至呈现','presentWaitMs'),
        metric(dxgi?'渲染至提交':'提交至呈现','renderMs'),metric('时钟误差估计','clockBoundMs'),
        metric('源帧跳过','captureDropped','帧',0),metric('限速合并','captureCoalesced','帧',0),metric(marker()?'标记至新帧 P50':'输入后首帧 P50','inputFrameMs'),
        metric(marker()?'标记至新帧 P95':'输入后首帧 P95','inputFrameP95Ms'),metric(marker()?'计时标记样本':'输入样本','inputSamples','次',0),
        metric('帧间隔 P50','presentIntervalMs'),metric('帧间隔 P95','presentIntervalP95Ms'),
        metric('最长连续帧间隔','presentIntervalMaxMs'),metric('间隔样本','presentIntervalSamples','次',0),
        metric('TCP 累计发包','tcpPackets','包',0),metric('TCP 累计重传','tcpRetransmits','包',0),
        metric('累计重传字节','tcpRetransmitBytes','B',0),metric('发送缓冲含在途','tcpBufferedBytes','B',0)]);
    }
    draw();
  }

  // Jump to actual records, never to a fabricated mix across separate runs.
  const examples=new Map();
  for (const [key,label,field] of [
    ['capture66-window-4k60','4K60 · 显示回调'],
    ['near6-text-1980p120','3520 × 1980 · 自适应文字'],
    ['near8-motion-1980p120','3520 × 1980 · 自适应高动态','frameAgeP95Ms'],
    ['near1-motion-1980p120','3520 × 1980 · 固定码率波动','rttMaxMs'],
    ['capture73-window-1600p120','120 FPS · 快速更新'],
    ['capture75-window-1600p120','120 FPS · 采集偏慢','captureFps'],
    ['capture93-window-1600p120','120 FPS · 网络与事件循环','echoMaxMs'],
    ['capture95-window-4k60','4K60 · 网络与事件循环','echoMaxMs'],
    ['capture63-window-1600p120','历史 · 约 303 ms 突发','echoMaxMs']
  ]) {
    if (!samples[key]) continue;
    const button=element('button',label);
    button.setAttribute('aria-controls','dataset summary detail');
    button.title=descriptions.get(key).name;
    button.onclick=()=>{
      options.value=key;
      options.onchange();
      if (field) {
        let best, index;
        rows.forEach((row,i)=>{
          if (i<2 || !finite(row[field])) return;
          if (best==null || (field==='captureFps' ? row[field]<best : row[field]>best)) {
            best=row[field]; index=i;
          }
        });
        if(index!=null) choose(index);
      }
    };
    $('examples').append(button);
    examples.set(key,button);
  }
  function load() {
    for(const [key,button] of examples)
      button.setAttribute('aria-pressed',String(key===options.value));
    run = native.get(options.value);
    rows = run ? run.frames : options.value === 'custom' ? imported : samples[options.value] || session;
    const dxgi=rows.at(-1).transport==='d3d11';
    hasCoverage = !run && rows.some(r=>backend(r) && coverage.some(([,key])=>finite(r[key])));
    scrub.max = String(rows.length - 1);
    scrub.disabled = rows.length < 2;
    overview();
    const hasInput = rows.some(r => finite(r.inputFrameMs) || finite(r.inputFrameP95Ms));
    const input = marker() ? '标记' : '输入';
    const delays = hasInput ? [...ages, metric(input + ' P50', 'inputFrameMs'), metric(input + ' P95', 'inputFrameP95Ms')] : [...ages];
    if (rows.some(r=>finite(r.visibleAgeP95Ms))) delays.push(metric(dxgi?'加权帧龄 P95':'可见帧龄 P95','visibleAgeP95Ms'));
    if (rows.some(r=>finite(r.echoMaxMs))) delays.push(metric('独立回显最大值','echoMaxMs'));
    charts = run
      ? [panel('a', '画面延迟', 'ms', timing), panel('b', '分段耗时', 'ms', stages)]
      : [panel('a', '各阶段帧率', 'FPS', dxgi ? submissionRates : rates), panel('b', hasInput ? '画面、' + input + '与往返时间' : '画面延迟与往返时间', 'ms', delays)];
    jumps();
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
  function compare() {
    const filtered=comparisons.filter(c=>c.workload+'-'+c.codec===$('condition').value);
    if (!filtered.length) {
      $('compare-head').replaceChildren();
      $('compare-body').replaceChildren();
      $('compare-type').textContent='该条件还没有分项对照记录。';
      return;
    }
    const enc=filtered[0].stage==='encode';
    const ref=enc?'Sunshine':'Moonlight';
    const names=['输入档位','Uni FPS',ref+' FPS','Uni P50',ref+' P50','Uni P95',ref+' P95'];
    if (enc) names.push('Uni PSNR',ref+' PSNR');
    names.push('分项判据');
    const header=element('tr');
    for (const n of names) header.append(element('th',n));
    $('compare-head').replaceChildren(header);
    $('compare-body').replaceChildren();
    $('compare-type').textContent=(enc?'Mac mini M4 · 提交编码至压缩回调，单位 ms。PSNR 仅计算亮度，单位 dB。':
      'MacBook M5 Pro · 递交已解码缓冲至 Metal 报告呈现，单位 ms。')+'每组 '+filtered[0].rounds+' 轮。';
    if (filtered[0].workload==='retina-presentation')
      $('compare-type').textContent+='输入 2560 × 1600 原尺寸绘制，3024 × 1964 绘制为 2560 × 1662。已核对两套渲染器的实际纹理。';
    for (const c of filtered) {
      const tr=element('tr');
      const shape=c.workload.startsWith('retina-')?(c.width===3024?'3024 × 1964':'2560 × 1600'):(c.width===3840?'4K':'1440p');
      tr.append(element('td',shape+' · '+c.target));
      const keys=['uniFps','refFps','uniP50','refP50','uniP95','refP95'];
      if (enc) keys.push('uniPsnr','refPsnr');
      for (const k of keys) tr.append(element('td',format(c[k])));
      const ok=c.verdict==='pass';
      tr.append(element('td',ok?'通过':c.verdict,ok?'good':'issue'));
      $('compare-body').append(tr);
    }
  }
  function showPair() {
    const profile=$('pair-profile').value || '4k60';
    const batch=paired.filter(r=>r.profile===profile);
    const body=$('pair-rows'),trials=$('pair-trials'),context=$('pair-context');
    body.replaceChildren();
    trials.replaceChildren();
    if (batch.length!==8) {
      context.textContent='该档位暂无完整对照记录。';
      return;
    }
    const first=batch[0];
    const scene=first.source==='window'?'测试程序自己的连续动画窗口':'合成高动态画面，跳过桌面采集';
    context.textContent='Mac mini M4 → MacBook Pro M5 Pro · '+scene+'。实收 '+first.width+' × '+first.height+
      '，实际绘制 '+first.drawableWidth+' × '+first.drawableHeight+'。';
    const fields=['presentFps','frameAgeP95Ms','visibleAgeP95Ms','inputFrameP95Ms','echoP95Ms','mbps'];
    const names={A:'Uni Remote / Uni Remote',B:'Sunshine / Moonlight'};
    const rowLabel=text=>{
      const header=element('th',text);
      header.setAttribute('scope','row');
      return header;
    };
    for (const group of ['A','B']) {
      const set=batch.filter(r=>r.group===group);
      const tr=element('tr');
      tr.append(rowLabel(group+' · '+names[group]));
      for (const key of fields) {
        const values=set.map(r=>r[key]).filter(finite);
        const value=format(median(values));
        const cell=element('td',value);
        if (values.length) {
          const range=format(Math.min(...values))+'–'+format(Math.max(...values));
          const count=values.length<set.length?' · '+values.length+' 场':'';
          cell.append(element('small',range+count));
          cell.setAttribute('aria-label','中位数 '+value+'，范围 '+range+'，共 '+values.length+' 场');
        }
        tr.append(cell);
      }
      body.append(tr);
    }
    for (const [index,r] of batch.entries()) {
      const tr=element('tr');
      tr.append(rowLabel(String(index+1)+' · '+r.group));
      for (const key of fields) tr.append(element('td',format(r[key])));
      trials.append(tr);
    }
  }
  $('pair-profile').onchange=showPair;
  showPair();
  function showCombination() {
    const profile=$('combo-profile').value || '1600-120';
    const canRepeat=profile==='1600-120';
    $('combo-repeat').disabled=!canRepeat;
    if(!canRepeat && $('combo-delay').value==='repeat') $('combo-delay').value='controlled';
    const delay=$('combo-delay').value || 'normal';
    const repeat=delay==='repeat';
    const shifted=delay==='swept';
    $('combo-held').hidden=$('combo-extra').hidden=!shifted;
    const entries=repeat?repeatHigh.slice():(shifted?swept:combined).filter(r=>r.profile+'-'+r.fps===profile && r.scenario===delay);
    const body=$('combo-rows');
    body.replaceChildren();
    const names={uni:'Uni Remote',sunshine:'Sunshine',moonlight:'Moonlight',burst:'试验 · 等待 2 ms'};
    const order=r=>r.renderer==='burst'?4:2*Number(r.encoder!=='uni')+Number(r.renderer!=='uni');
    for(const row of entries.sort((a,b)=>order(a)-order(b))) {
      const tr=element('tr');
      tr.append(element('td',names[row.encoder]),element('td',names[row.renderer]));
      for(const field of ['presentFps','ageP50','ageP95',...(shifted?['heldP95Ms']:[]),'intervalP95','freshP95','freshAfterLong'])
        tr.append(element('td',format(row[field])));
      body.append(tr);
    }
    const r=entries[0];
    $('combo-context').textContent=r ? (shifted?'错开停顿，每组 '+r.repeats+' 轮。':repeat?'四轮复测。':'两轮初测。')+'实际绘制 '+r.drawableWidth+' × '+r.drawableHeight+
      '。双向各至少等待 2 ms。'+(delay!=='normal'?
      '视频每 '+(shifted?251:250)+' ms 暂停 65 ms，另有一次 320 ms 的长停顿。':'无额外停顿，恢复时间显示为「—」。') : '暂无可用记录。';
  }
  $('combo-profile').onchange=showCombination;
  $('combo-delay').onchange=showCombination;
  showCombination();
  $('condition').onchange=compare;
  compare();
  options.value = ['capture66-window-4k60','capture54-window-4k60','capture52-window-4k60','capture48-window-4k60','final5-motion-4k60']
    .find(key=>cases.includes(key)) || cases[0] || 'D';
  load();
  new ResizeObserver(draw).observe($('a'));
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', draw);
})();
