const $ = id => document.getElementById(id);
const osName = os => ({darwin: 'macOS', win32: 'Windows'})[os] || '电脑';
const osIcon = os => ({darwin: 'mac', win32: 'windows'})[os] || 'display';

function el(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  svg.classList.add('icon');
  svg.setAttribute('aria-hidden', 'true');
  return svg;
}

export function createUI(actions) {
  const video = $('remote-video');
  let state, toastTimer, refreshTimer;
  let addressesKey, devicesKey, trustKey, sessionKey;

  function notify(text) {
    clearTimeout(toastTimer);
    $('notice').textContent = String(text || '').replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 300);
    $('toast').hidden = !text;
    if (text) toastTimer = setTimeout(() => notify(''), 6500);
  }

  async function call(action, ...args) {
    // While a peer controls this machine, keep account, trust and access controls inert.
    if (state?.session && !['stop','approve','fullscreen'].includes(action)) return;
    try {
      await actions[action](...args);
    } catch (err) {
      notify(err?.message || '操作失败，请重试');
    }
  }

  function updateFrameLimit() {
    const is4K = $('resolution').value === '3840x2160';
    $('fps-120').disabled = is4K;
    if (is4K) $('fps').value = '60';
  }

  function quality() {
    const [width, height] = $('resolution').value.split('x').map(Number);
    const fps = Number($('fps').value);
    return {width, height, fps: width === 3840 ? Math.min(fps, 60) : fps};
  }

  function manual(event) {
    event.preventDefault();
    const match = $('host').value.trim().match(/^(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{1,5}))?$/);
    const port = Number(match?.[2] || state?.port);
    if (!match || match[1].split('.').some(x => Number(x) > 255 || String(Number(x)) !== x) ||
        !Number.isInteger(port) || port < 1024 || port > 65535) {
      notify('请填写局域网 IPv4 地址，端口可选，范围 1024–65535。');
      $('host').focus();
      return;
    }
    call('connect', match[1], port, quality());
  }

  function addressRow(ip, port) {
    const address = ip + ':' + port;
    const btn = el('button', 'address');
    btn.type = 'button';
    btn.title = '复制 ' + address;
    btn.setAttribute('aria-label', btn.title);
    btn.append(el('span', 'truncate', address), icon('copy'));
    btn.onclick = async () => {
      if (state.session) return;
      try {
        await navigator.clipboard.writeText(address);
        notify('已复制本机地址');
      } catch {
        notify('复制不可用，本机地址为 ' + address);
      }
    };
    return btn;
  }

  function row(device, trustedList) {
    const wrap = el('article', 'device');
    const glyph = el('div', 'device-icon');
    glyph.append(icon(osIcon(device.platform)));
    const desc = el('div', 'flexible');
    const name = el('strong', 'truncate', device.name);
    name.title = device.name;
    const detail = el('p', 'truncate', osName(device.platform) + '  ·  ' +
      (trustedList ? '身份 ' + device.id.slice(0, 12) : device.host));
    if (trustedList) detail.title = device.id;
    desc.append(name, detail);
    const btn = el('button', '', trustedList ? '撤销信任' : '连接');
    btn.type = 'button';
    if (trustedList) {
      btn.onclick = () => call('forget', device.id);
    } else {
      btn.append(icon('right'));
      btn.onclick = () => call('connect', device.host, device.port, quality());
    }
    wrap.append(glyph, desc, btn);
    return wrap;
  }

  function renderHome(s) {
    $('local-name').textContent = s.name;
    $('local-name').title = s.name;
    $('local-platform').textContent = osName(s.platform);
    $('local-os').setAttribute('href', '#i-' + osIcon(s.platform));
    const {addresses = [], devices = [], trusted = []} = s;
    const online = addresses.length > 0;
    $('lan-status').textContent = online ? '局域网可用' : '未连接局域网';
    $('lan').classList.toggle('online', online);
    const key = JSON.stringify([addresses, s.port]);
    if (addressesKey !== key) {
      addressesKey = key;
      $('addresses').replaceChildren(...(online ? addresses.map(ip => addressRow(ip, s.port)) :
        [el('p', '', '未找到局域网地址')]));
    }
    $('allow').disabled = false;
    $('allow').setAttribute('aria-checked', String(Boolean(s.enabled)));
    $('access-hint').textContent = s.enabled ? '已开启。新设备连接时需核对配对码。' : '关闭时仍可连接其他电脑。';
    $('permissions').hidden = s.platform !== 'darwin';
    for (const kind of ['screen', 'input']) {
      const btn = $('permit-' + kind);
      const granted = !!s.permissions?.[kind];
      btn.disabled = granted;
      btn.querySelector('.grant span').textContent = granted ? '已授权' : '去授权';
      btn.querySelector('.grant use').setAttribute('href', granted ? '#i-check' : '#i-north');
    }
    $('device-count').textContent = devices.length;
    $('empty').hidden = devices.length > 0;
    $('devices').hidden = !devices.length;
    $('empty-title').textContent = online ? '正在寻找附近的设备' : '请先连接局域网';
    $('empty-desc').textContent = online ?
      '在同一局域网的其他电脑上打开 Uni Remote 并开启「允许被控」。' :
      '接入 Wi-Fi 或网线后，设备列表会自动更新。';
    const newDevices = JSON.stringify(devices);
    if (devicesKey !== newDevices) {
      devicesKey = newDevices;
      $('devices').replaceChildren(...devices.map(device => row(device, false)));
    }
    const newTrust = JSON.stringify(trusted);
    if (trustKey !== newTrust) {
      trustKey = newTrust;
      $('trust-count').textContent = trusted.length;
      $('trusted').replaceChildren(...(trusted.length ? trusted.map(device => row(device, true)) :
        [el('p', '', '还没有信任的设备。配对时可勾选「记住此设备」。')]));
    }
  }

  function stats({width, height, fps, mbps, rtt, loss, frameAgeMs} = {}) {
    const format = (v, decimals = 0) => Number.isFinite(v) ? v.toFixed(decimals) : '—';
    $('size-stat').textContent = width && height ? width + ' × ' + height : '—';
    $('fps-stat').textContent = format(fps) + ' FPS';
    $('age-stat').textContent = Number.isFinite(frameAgeMs) ? '延迟 ≈ ' + format(frameAgeMs) + ' ms' : '延迟 —';
    $('rate-stat').textContent = format(mbps, 1) + ' Mbps';
    $('rtt-stat').textContent = 'RTT ' + format(rtt) + ' ms';
    $('loss-stat').textContent = '丢包 ' + format(loss, 1) + '%';
  }

  function renderSession(s) {
    const viewer = s?.role === 'viewer';
    const streaming = s?.phase === 'streaming';
    const watching = viewer && streaming;
    const pairing = s?.phase === 'pairing';
    const key = s ? s.id + ':' + s.phase : '';
    const changed = key !== sessionKey;
    sessionKey = key;
    if (s && $('trust').open) $('trust').close();
    $('home').inert = !!s;
    $('overlay').hidden = !s || watching;
    $('stage').hidden = !watching;
    if (!s) {
      if (changed) {
        $('code').textContent = '';
        $('remember').checked = false;
        stats();
      }
      return;
    }
    const name = s.peer?.name || s.host;
    if (watching) {
      $('viewer-name').textContent = name;
      $('viewer-name').title = name;
      if (changed) video.focus({preventScroll:true});
      return;
    }
    const labels = {
      connecting: ['正在连接', '正在建立加密连接…'],
      pairing: [viewer ? '核对配对码' : '有设备请求控制这台电脑',
        '请核对两台电脑显示的配对码。仅在一致且确认设备可信时继续，60 秒内有效。'],
      waiting: ['等待对方确认', '请在另一台电脑上核对配对码并确认。配对请求有效期为 60 秒。'],
      negotiating: ['正在准备桌面', viewer ? '等待对方共享主屏幕…' : '正在获取本机主屏幕…'],
      streaming: ['这台电脑正在被控制', '对方可以看到主屏幕并操作键盘和鼠标。' +
        (s.shortcut ? '可按 ' + (state.platform === 'darwin' ? '⌘ + ⌥ + ⇧ + Esc' : 'Ctrl + Alt + Shift + Esc') + ' 停止共享。' : '可随时点击下方按钮停止共享。')]
    };
    const [title, hint] = labels[s.phase] || labels.connecting;
    $('session').classList.toggle('sharing', streaming);
    $('phase-icon').setAttribute('href', streaming ? '#i-display' : '#i-shield');
    $('phase').textContent = title;
    $('instruction').textContent = hint;
    $('peer-name').textContent = name;
    $('peer-name').title = name;
    $('peer-ip').textContent = s.peer?.platform ? osName(s.peer.platform) + '  ·  ' + s.host : '';
    const code = String(s.code || '');
    $('verify').hidden = !pairing && !(s.phase === 'waiting' && code);
    $('remember').parentElement.hidden = !pairing;
    $('code').textContent = code.length === 8 ? code.slice(0,4) + ' ' + code.slice(4) : code;
    $('approve').hidden = !pairing;
    $('approve').disabled = !code;
    $('approve').textContent = viewer ? '一致，连接' : '一致，允许控制';
    $('cancel').textContent = streaming ? '停止共享' : pairing ? '拒绝' : '取消连接';
    $('cancel').className = streaming ? 'danger' : 'secondary';
    if (changed) {
      $('remember').checked = false;
      // Remote Enter/Space must not trigger the focused Stop button on the host.
      $(streaming ? 'phase' : 'cancel').focus({preventScroll:true});
    }
  }

  function render(next) {
    const previousError = state?.error;
    state = next;
    renderHome(next);
    renderSession(next.session);
    if (next.error && next.error !== previousError) {
      const hint=next.error==='无法连接或安全连接已中断' ?
        '。请确认对方已解锁、保持清醒且已开启「允许被控」。':'';
      notify(next.error+hint);
    }
    if (previousError && !next.error) notify('');
  }

  $('resolution').onchange = updateFrameLimit;
  updateFrameLimit();
  $('manual').onsubmit = manual;
  $('allow').onclick = () => call('setEnabled', !state.enabled);
  $('refresh').onclick = () => {
    clearTimeout(refreshTimer);
    $('refresh').classList.add('busy');
    refreshTimer = setTimeout(() => $('refresh').classList.remove('busy'), 680);
    call('refresh');
  };
  $('manage').onclick = () => { if (!state.session) $('trust').showModal(); };
  $('trust-close').onclick = () => $('trust').close();
  $('permit-screen').onclick = () => call('permission', 'screen');
  $('permit-input').onclick = () => call('permission', 'input');
  $('cancel').onclick = $('end').onclick = () => call('stop');
  $('approve').onclick = () => {
    if (state.session?.phase === 'pairing') call('approve', $('remember').checked);
  };
  $('fullscreen').onclick = () => {
    call('fullscreen');
    video.focus({preventScroll:true});
  };
  $('dismiss').onclick = () => notify('');
  stats();
  return {render, stats, video, notify};
}
