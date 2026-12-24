import {mapPoint} from './pointer.mjs';

const $ = id => document.getElementById(id);
const osName = os => ({darwin: 'macOS', win32: 'Windows'})[os] || '电脑';
const osIcon = os => ({darwin: 'mac', win32: 'windows'})[os] || 'display';
const trustedMac = peer => peer?.platform==='darwin' && typeof peer.id==='string' && /^[0-9a-f]{64}$/.test(peer.id);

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
  let state, toastTimer, refreshTimer, loginTimer;
  let addressesKey, devicesKey, trustKey, sessionKey;
  let firstOptionsKey, permissionsOpened=false;
  let pointerImage;
  let displayOwner, displayKey, displayChoices=[];
  const viewerOnly=()=>state?.viewerProfile===true;

  // A beacon is only a hint. The main process checks both trust records
  // against the actual TLS connection, including for manually typed IPs.
  function connectionBlock(host,port,source) {
    if (!viewerOnly()) return '';
    const matches=(state.devices || []).filter(d=>d.host===host && d.port===port);
    if (matches.length>1) return '地址冲突';
    if (!state.trusted?.length) return '未记住';
    if (!matches.length) return source ? '设备已离线' : '';
    const id=matches[0].id;
    if (source && source.id!==id) return '设备已更换';
    return typeof id==='string' && /^[0-9a-f]{64}$/.test(id) &&
      state.trusted.some(peer=>peer.id===id) ? '' : '未记住';
  }

  // Only the negotiated desktop stream can supply the cursor. Use the
  // same unclamped image bounds as input, including during a captured drag.
  const showCursor=()=>video.classList.remove('remote-pointer');
  function updateCursor(event) {
    if (!pointerImage) return;
    const inside=!document.hidden && document.hasFocus() && document.activeElement===video &&
      mapPoint(video.getBoundingClientRect(),pointerImage.width,pointerImage.height,event.clientX,event.clientY);
    video.classList.toggle('remote-pointer',!!inside);
  }
  for (const type of ['pointerenter','pointermove','pointerdown']) video.addEventListener(type,updateCursor);
  for (const type of ['pointerleave','pointercancel','blur']) video.addEventListener(type,showCursor);
  for (const type of ['blur','resize','pagehide']) window.addEventListener(type,showCursor);
  document.addEventListener('visibilitychange',showCursor);

  // Suggestions arrive asynchronously on a trusted lock-screen connection.
  // Never replace the home-page preferences or send a choice on change.
  function selectedDisplay() {
    const select=$('login-display-choice');
    return !select.disabled && displayChoices.find(m=>String(m.code)===select.value);
  }

  function renderDisplayOptions(s,login) {
    const group=$('login-display-options'), select=$('login-display-choice');
    const options=login && !s.firstLogin && s.displayOptions;
    const request=options?.requested, choices=options?.alternatives;
    const valid=m=>Number.isInteger(m?.width) && m.width>0 && m.width<=3840 &&
      Number.isInteger(m.height) && m.height>0 && m.height<=2160 && [30,60,120].includes(m.fps);
    const available=valid(request) && Array.isArray(choices) && choices.length>0 && choices.length<=5 &&
      choices.every(m=>valid(m) && m.fps<=request.fps && Number.isInteger(m.code) && m.code>=1 && m.code<=10) &&
      new Set(choices.map(m=>m.code)).size===choices.length;
    group.hidden=!available;
    if (!available) {
      const focused=document.activeElement===select;
      if (displayKey) select.replaceChildren();
      select.disabled=true;
      displayOwner=displayKey=undefined;
      displayChoices=[];
      if (login && focused) $('phase').focus({preventScroll:true});
      return;
    }
    const label=m=>m.width+' × '+m.height+' · '+m.fps+' FPS';
    const owner=JSON.stringify([s.id,s.peer.id,label(request)]);
    const key=JSON.stringify([owner,choices.map(m=>[m.code,label(m)])]);
    if (key!==displayKey) {
      const prior=owner===displayOwner && selectedDisplay();
      select.replaceChildren(new Option('保留原设置 · '+label(request),''),
        ...choices.map(m=>new Option('尝试复用 · '+label(m),String(m.code))));
      select.value=prior && choices.some(m=>m.code===prior.code && label(m)===label(prior)) ? String(prior.code) : '';
      displayOwner=owner;
      displayKey=key;
      displayChoices=choices;
    }
    select.disabled=$('open-login').disabled;
  }

  // The main process owns the timeout. Keep its original deadline across
  // confirmation, negotiation and playback, even after a delayed UI tick.
  function loginCountdown(session, enabled) {
    clearTimeout(loginTimer);
    const target = !enabled ? null : session.phase==='streaming' ? $('stream-timer') : $('login-timer');
    for (const el of [$('login-timer'), $('stream-timer')]) {
      el.hidden = el!==target;
      if (el.hidden) el.textContent = '';
    }
    if (!target) return;
    const deadline = session.loginDeadlineMs;
    function tick() {
      if (session!==state.session) return;
      const remaining = Number.isSafeInteger(deadline) ? deadline - Date.now() : NaN;
      if (!Number.isFinite(remaining) || deadline<=0 || remaining>120000) {
        target.classList.remove('urgent');
        target.textContent = '登录剩余时间暂不可用';
        return;
      }
      const seconds = Math.max(0, Math.ceil(remaining/1000));
      target.classList.toggle('urgent', seconds<=15);
      if (!seconds) {
        target.textContent = '登录已超时，请重新连接';
        $('open-login').disabled = true;
        $('login-display-choice').disabled = true;
        return;
      }
      const pad = value => String(value).padStart(2,'0');
      target.textContent = '登录剩余 ' + pad(Math.floor(seconds/60)) + ':' + pad(seconds%60);
      loginTimer = setTimeout(tick, remaining - (seconds-1)*1000 + 5);
    }
    tick();
  }

  function notify(text) {
    clearTimeout(toastTimer);
    $('notice').textContent = String(text || '').replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 300);
    $('toast').hidden = !text;
    if (text) toastTimer = setTimeout(() => notify(''), 6500);
  }

  async function call(action, ...args) {
    if (viewerOnly() && !['connect','refresh','stop','fullscreen','openLogin'].includes(action)) return;
    // While a peer controls this machine, keep account, trust and access controls inert.
    if (state?.session && !['stop','approve','openLogin','fullscreen'].includes(action)) return;
    try {
      await actions[action](...args);
    } catch (err) {
      notify(err?.message || '操作失败，请重试');
    }
  }

  function updateFrameLimit() {
    const native = state?.nativeVideo === true;
    const large = $('res-near4k');
    large.hidden = large.disabled = !native;
    if (!native && $('resolution').value === '3520x1980') $('resolution').value = '2560x1600';
    $('res-4k').textContent = native ? '3840 × 2160' : '3840 × 2160 · 最高 60 FPS';
    const is4K = !native && $('resolution').value === '3840x2160';
    $('fps-120').disabled = is4K;
    if (is4K && $('fps').value==='120') $('fps').value = '60';
  }

  function quality() {
    const [width, height] = $('resolution').value.split('x').map(Number);
    const fps = Number($('fps').value);
    const native = state?.nativeVideo === true;
    const opts = {width, height, fps: !native && width === 3840 ? Math.min(fps, 60) : fps};
    if (native && $('display-virtual').checked) opts.virtual = true;
    if (native) opts.cursorMode = $('local-cursor').checked ? 'local' : 'remote';
    return opts;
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
    const blocked=connectionBlock(match[1],port);
    if (blocked) {
      notify(blocked==='地址冲突' ? '多台设备使用了这个地址。请刷新列表后再连接。' :
        '此设备不在当前资料的信任列表中。请连接双方都已记住的设备。');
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
      if (state.session || viewerOnly()) return;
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
    wrap.append(glyph, desc);
    if (trustedList && viewerOnly()) return wrap;
    const blocked=!trustedList && connectionBlock(device.host,device.port,device);
    if (blocked) {
      wrap.append(el('span', 'unpaired', blocked));
      return wrap;
    }
    const btn = el('button', '', trustedList ? '撤销信任' : '连接');
    btn.type = 'button';
    if (trustedList) {
      btn.onclick = () => call('forget', device.id);
    } else {
      btn.append(icon('right'));
      btn.onclick = () => {
        if (!connectionBlock(device.host,device.port,device)) call('connect', device.host, device.port, quality());
      };
    }
    wrap.append(btn);
    return wrap;
  }

  function describePreLogin(probe) {
    if (!probe || probe.status==='missing') return '';
    if (probe.status==='stale') return '开机预检记录来自上次启动，现已过期。';
    if (probe.status!=='current') return '开机预检结果无法核实。';
    if (!probe.available || !probe.console || probe.loginDone)
      return '开机预检没有确认首次登录窗口。';
    const items=[['显示器','display'],['录屏','screen'],['辅助功能','accessibility'],['输入投递','canPost']];
    const missing=items.filter(([,key])=>probe[key]!==true).map(([label])=>label);
    return (missing.length?'开机预检未就绪的项目有'+missing.join('、')+'。':'开机预检已通过权限检查。')+
      '实际登录和控制仍需验证。';
  }

  function selectedMac() {
    const entry=state?.firstLogin;
    if (viewerOnly() || state?.platform!=='darwin' || state.session || entry?.installed!==true ||
        entry.eligible!==true || entry.enabledPeer!==null) return;
    return state.trusted?.find(peer=>trustedMac(peer) && peer.id===$('first-login-peer').value);
  }

  function renderFirstLogin(s) {
    const entry=!viewerOnly() && s.platform==='darwin' && s.firstLogin;
    const installed=entry?.installed===true;
    const assigned=typeof entry?.enabledPeer==='string' && entry.enabledPeer.length>0;
    const visible=installed || assigned;
    $('first-login-row').hidden=!visible;
    $('first-permissions').hidden=!installed;
    $('first-permissions').disabled=!installed || !!s.session || permissionsOpened;
    $('first-permissions').textContent=permissionsOpened ? '已请求授权窗口' : '打开组件授权窗口';
    const peers=visible ? (s.trusted || []).filter(trustedMac) : [];
    const owner=assigned && peers.find(peer=>peer.id===entry.enabledPeer);
    const name=owner ? owner.name+' · '+owner.id.slice(0,12) : '原授权设备已不在信任列表中';
    $('first-login-name').hidden=!assigned;
    $('first-login-name').textContent=$('first-login-name').title=assigned ? name : '';
    $('first-login-revoke').hidden=!assigned;
    $('first-login-revoke').disabled=!assigned || !!s.session;
    $('first-login-choice').hidden=$('first-login-grant').hidden=assigned;
    const select=$('first-login-peer');
    const choices=assigned ? [] : peers;
    const key=JSON.stringify(choices.map(peer=>[peer.id,peer.name]));
    if (key!==firstOptionsKey) {
      firstOptionsKey=key;
      select.replaceChildren(new Option(choices.length?'选择已信任的 Mac':'请先配对并记住一台 Mac',''),
        ...choices.map(peer=>new Option(peer.name+' · '+peer.id.slice(0,12),peer.id)));
    }
    select.disabled=!choices.length || entry?.eligible!==true || !!s.session;
    if (select.disabled) select.value='';
    $('first-login-grant').disabled=!selectedMac();
    const message=visible ? entry.message || '' : '';
    if ($('first-login-state').textContent!==message) $('first-login-state').textContent=message;
    return visible;
  }

  const permissionHelp=$('permission-tip').textContent;
  function renderHome(s) {
    $('local-name').textContent = s.name;
    $('local-name').title = s.name;
    $('local-platform').textContent = osName(s.platform) + (s.version ? '  ·  v' + s.version : '');
    $('local-os').setAttribute('href', '#i-' + osIcon(s.platform));
    const {addresses = [], devices = [], trusted = []} = s;
    const readonly=viewerOnly();
    $('connect').disabled=readonly && !trusted.length;
    $('viewer-profile').hidden=!readonly;
    $('addresses').hidden=$('access').hidden=readonly;
    $('trust-hint').hidden=readonly;
    $('trust-readonly').hidden=!readonly;
    const online = addresses.length > 0;
    $('lan-status').textContent = online ? '局域网可用' : '未连接局域网';
    $('lan').classList.toggle('online', online);
    const key = readonly ? 'hidden' : JSON.stringify([addresses, s.port]);
    if (addressesKey !== key) {
      addressesKey = key;
      $('addresses').replaceChildren(...(readonly ? [] : online ? addresses.map(ip => addressRow(ip, s.port)) :
        [el('p', '', '未找到局域网地址')]));
    }
    $('allow').disabled = readonly;
    $('allow').setAttribute('aria-checked', String(!readonly && Boolean(s.enabled)));
    const item = !readonly && s.platform==='darwin' && s.loginItem;
    const first=renderFirstLogin(s);
    $('manage-label').textContent = $('trust-title').textContent = readonly ? '已记住的设备' :
      item || first ? '信任与启动' : '信任管理';
    $('login-item-row').hidden = !item;
    const missingStartup=!!item && !first && s.firstLogin===null && s.standardProfile===true && s.enabled===true;
    $('first-login-missing').hidden=!missingStartup;
    $('login-item').setAttribute('aria-describedby','login-item-hint login-item-state'+(missingStartup?' first-login-missing':''));
    $('login-item').disabled = !!s.session || item?.available!==true;
    $('login-item').setAttribute('aria-checked', String(item?.enabled===true));
    const message = item?.message || '';
    if ($('login-item-state').textContent!==message) $('login-item-state').textContent = message;
    const readiness=item ? describePreLogin(s.preLogin) : '';
    $('startup-probe').hidden=!readiness;
    $('startup-probe').textContent=readiness;
    $('display-mode-row').hidden = s.nativeVideo !== true;
    const postingDenied=s.platform==='darwin' && s.permissions?.input && s.canPost===false;
    const missing=s.platform==='darwin' && (!s.permissions?.screen || !s.permissions?.input || postingDenied);
    $('access-hint').textContent = !s.enabled ? '关闭时仍可连接其他电脑。' : missing
      ? '接入已开启，补全下方权限后才能共享。' : '已开启。新设备连接时需核对配对码。';
    $('permission-tip').hidden=readonly || !(s.enabled && missing);
    $('permission-tip').textContent=postingDenied
      ?'辅助功能已允许，系统仍拒绝键鼠投递。请核对授权的应用路径，退出后重开。':permissionHelp;
    $('permissions').hidden = readonly || s.platform !== 'darwin';
    for (const kind of ['screen', 'input']) {
      const btn = $('permit-' + kind);
      const blocked = kind==='input' && postingDenied;
      const granted = !!s.permissions?.[kind] && !blocked;
      btn.disabled = readonly || granted;
      btn.querySelector('.grant span').textContent = granted ? '已授权' : blocked ? '待核对' : '去授权';
      btn.querySelector('.grant use').setAttribute('href', granted ? '#i-check' : '#i-north');
    }
    $('device-count').textContent = devices.length;
    $('empty').hidden = devices.length > 0;
    $('devices').hidden = !devices.length;
    $('empty-title').textContent = online ? '正在寻找附近的设备' : '请先连接局域网';
    $('empty-desc').textContent = online ?
      '在同一局域网的其他电脑上打开 Uni Remote 并开启「允许被控」。' :
      '接入 Wi-Fi 或网线后，设备列表会自动更新。';
    const newDevices = JSON.stringify(readonly ? [devices,trusted.map(peer=>peer.id)] : devices);
    if (devicesKey !== newDevices) {
      devicesKey = newDevices;
      $('devices').replaceChildren(...devices.map(device => row(device, false)));
    }
    const newTrust = JSON.stringify([readonly,trusted]);
    if (trustKey !== newTrust) {
      trustKey = newTrust;
      $('trust-count').textContent = trusted.length;
      $('trusted').replaceChildren(...(trusted.length ? trusted.map(device => row(device, true)) :
        [el('p', '', readonly ? '此资料没有已记住的设备。' : '还没有信任的设备。配对时可勾选「记住此设备」。')]));
    }
  }

  function stats({width, height, fps, presentFps, transport, mbps, rtt, loss, frameAgeMs} = {}) {
    const format = (v, decimals = 0) => Number.isFinite(v) ? v.toFixed(decimals) : '—';
    $('size-stat').textContent = width && height ? width + ' × ' + height : '—';
    const native=transport==='metal';
    $('fps-stat').textContent = format(native ? presentFps : fps) + ' FPS';
    $('fps-stat').title = native ? 'Metal 实际呈现帧率' : '视频解码帧率';
    $('age-stat').textContent = Number.isFinite(frameAgeMs) ? '延迟 ≈ ' + format(frameAgeMs) + ' ms' : '延迟 —';
    $('age-stat').title=native?'最近 10 秒采集回调至 Metal 呈现的估算中位数':'采集至预计显示的估算中位数';
    $('rate-stat').textContent = format(mbps, 1) + ' Mbps';
    $('rtt-stat').textContent = 'RTT ' + format(rtt,rtt<10?1:0) + ' ms';
    $('loss-stat').textContent = native ? 'Metal' : '丢包 ' + format(loss, 1) + '%';
    $('loss-stat').title = native ? '原生视频通过 TLS 传输，无法从应用获取底层丢包率' : 'WebRTC 丢包率';
  }

  function renderSession(s) {
    const viewer = s?.role === 'viewer';
    const streaming = s?.phase === 'streaming';
    const watching = viewer && streaming;
    const authentication = s?.authentication === true;
    const first = authentication && s.firstLogin===true;
    const known = authentication && s.peer?.id && state.trusted?.find(device => device.id === s.peer.id);
    const login = viewer && authentication && s.phase === 'login' && !!known;
    const blocked=viewerOnly() && !authentication && (s?.phase==='pairing' || s?.phase==='waiting');
    const pairing = !authentication && !blocked && s?.phase === 'pairing';
    const virtual = !authentication && Boolean(s?.video?.virtual);
    const key = s ? [s.id, s.phase, authentication, login, first, blocked].join(':') : '';
    const changed = key !== sessionKey;
    sessionKey = key;
    const image=watching && !authentication && state.nativeVideo===true && s.video?.cursorMode==='remote'
      ? s.video : null;
    if (changed || !image || image.width!==pointerImage?.width || image.height!==pointerImage?.height) showCursor();
    pointerImage=image;
    if (s && $('trust').open) $('trust').close();
    $('home').inert = !!s;
    $('overlay').hidden = !s || watching || (authentication && !viewer);
    $('stage').hidden = !watching;
    $('stage').classList.toggle('authentication', authentication);
    const loginKind = first ? 'macOS 首次登录' : 'macOS 系统登录';
    $('login-kind').textContent = loginKind;
    $('stage').setAttribute('aria-label', authentication ? loginKind : '远程桌面');
    video.setAttribute('aria-label', authentication ? '远程 Mac 的系统登录窗口，仅显示本机指针' : '远程桌面，点按以输入');
    $('session-metrics').hidden = authentication;
    $('perf-toggle').hidden = authentication;
    $('perf-toggle').disabled = authentication;
    $('perf-hud').inert = authentication;
    $('viewer-login').hidden = !(watching && authentication);
    $('viewer-virtual').hidden = !(watching && virtual);
    $('host-virtual').hidden = !(!viewer && streaming && virtual);
    $('open-login').hidden = !login;
    $('remember').disabled=viewerOnly();
    if (changed) {
      $('open-login').disabled = !login;
      $('code').textContent = '';
      $('remember').checked = false;
      if (!s || authentication) stats();
    }
    renderDisplayOptions(s, login);
    loginCountdown(s, viewer && known && ['login','negotiating','streaming'].includes(s.phase));
    const titleBar = authentication && viewer ? loginKind+' · Uni Remote' : 'Uni Remote';
    if (document.title !== titleBar) document.title = titleBar;
    if (!watching) $('viewer-name').textContent = $('viewer-name').title = '';
    if (!s) return;
    const name = known?.name || s.peer?.name || s.host;
    if (watching) {
      $('viewer-name').textContent = name;
      $('viewer-name').title = name;
      if (changed) video.focus({preventScroll:true});
      return;
    }
    const shortcutHint = s.shortcut
      ? '可按 ' + (state.platform === 'darwin' ? '⌘ + ⌥ + ⇧ + Esc' : 'Ctrl + Alt + Shift + Esc') + ' 停止共享。'
      : '可随时点击下方按钮停止共享。';
    const labels = authentication ? {
      handoff: ['正在确认系统状态', '已停止登录画面和输入，等待系统确认。'],
      login: !known ? ['设备信任未确认', '系统登录已停用，请重新核对设备。']
        : first ? ['Mac 等待首次登录', '请核对设备名称和地址，再在 Apple 系统登录窗口中亲自认证。若系统未接收输入，请停止并断开连接。']
        : ['Mac 已锁定', '请核对已信任的设备名称和地址。确认后只显示这台 Mac 的系统登录窗口，请在该窗口中完成认证。'],
      negotiating: ['正在连接系统登录窗口', '正在核对 Apple 系统登录窗口。认证前不会显示远程桌面。'],
      connecting: ['正在核对设备', '正在建立加密连接…']
    } : {
      connecting: ['正在连接', '正在建立加密连接…'],
      pairing: [viewer ? '核对配对码' : '有设备请求控制这台电脑',
        '请核对两台电脑显示的配对码。仅在一致且确认设备可信时继续，60 秒内有效。'],
      waiting: ['等待对方确认', '请在另一台电脑上核对配对码并确认。配对请求有效期为 60 秒。'],
      negotiating: ['正在准备桌面', viewer ? '等待对方共享主屏幕…' : '正在获取本机主屏幕…'],
      streaming: ['这台电脑正在被控制', (virtual
        ? '对方可以查看并操作独立主屏。断开后会请求系统恢复原布局。'
        : '对方可以看到主屏幕并操作键盘和鼠标。') + shortcutHint +
          (state.platform==='darwin' ? '最小化可移开窗口。关闭会断开本次连接。' : '')]
    };
    const [title, hint] = blocked ? ['无法建立新配对','当前资料只读。请取消连接，选择双方都已记住的设备。']
      : labels[s.phase] || labels.connecting;
    $('session').classList.toggle('sharing', streaming);
    $('phase-icon').setAttribute('href', streaming ? '#i-display' : '#i-shield');
    $('phase').textContent = title;
    $('instruction').textContent = hint;
    $('peer-name').textContent = name;
    $('peer-name').title = name;
    $('peer-ip').textContent = s.peer?.platform ? osName(s.peer.platform) + '  ·  ' + s.host : '';
    const code = authentication || blocked ? '' : String(s.code || '');
    $('verify').hidden = !pairing && !(s.phase === 'waiting' && code);
    $('remember').parentElement.hidden = !pairing;
    $('code').textContent = code.length === 8 ? code.slice(0,4) + ' ' + code.slice(4) : code;
    $('approve').hidden = !pairing;
    $('approve').disabled = !pairing || !code;
    $('approve').textContent = viewer ? '一致，连接' : '一致，允许控制';
    $('cancel').textContent = streaming ? '停止共享' : pairing ? '拒绝' : '取消连接';
    $('cancel').className = streaming ? 'danger' : 'secondary';
    // Focus the heading first. A held Return or Space from the preceding
    // screen must never activate Cancel when the session changes phase.
    if (changed && !$('overlay').hidden) $('phase').focus({preventScroll:true});
  }

  function render(next) {
    const previousError = state?.error;
    const switched = state && viewerOnly()!==(next.viewerProfile===true);
    if (switched && $('trust').open) $('trust').close();
    state = next;
    updateFrameLimit();
    renderHome(next);
    renderSession(next.session);
    if (switched && !next.session) $('host').focus({preventScroll:true});
    if (next.error && next.error !== previousError) {
      const hint=next.error==='无法连接或安全连接已中断' ?
        '。请确认对方保持清醒且已开启「允许被控」。锁屏登录需双方已记住对方。':'';
      notify(next.error+hint);
    }
    if (previousError && !next.error) notify('');
  }

  $('resolution').onchange = updateFrameLimit;
  for (const area of [$('session'), $('stage'), $('trust')]) {
    area.addEventListener('keydown', event => {
      if (event.repeat && event.target.closest?.('button') &&
          ['Enter','NumpadEnter','Space'].includes(event.code)) event.preventDefault();
    });
  }
  updateFrameLimit();
  $('manual').onsubmit = manual;
  $('allow').onclick = () => call('setEnabled', !state.enabled);
  const localSetting = event => event.isTrusted && document.hasFocus() && $('trust').open &&
    !viewerOnly() && !state?.session && state?.platform==='darwin' && !event.currentTarget.disabled;
  $('login-item').onclick = event => {
    if (!localSetting(event) || !state.loginItem?.available) return;
    call('setLoginItem', !state.loginItem.enabled);
  };
  $('first-login-peer').onchange = () => {$('first-login-grant').disabled=!selectedMac();};
  $('first-login-grant').onclick = event => {
    if (!localSetting(event)) return;
    const peer=selectedMac();
    if (peer) call('firstLogin',peer.id);
  };
  $('first-login-revoke').onclick = event => {
    if (localSetting(event) && state.firstLogin?.enabledPeer) call('firstLogin',null);
  };
  $('first-permissions').onclick = event => {
    if (!localSetting(event) || state.firstLogin?.installed!==true || permissionsOpened) return;
    permissionsOpened=true;
    renderFirstLogin(state);
    call('firstPermissions');
  };
  $('refresh').onclick = () => {
    clearTimeout(refreshTimer);
    $('refresh').classList.add('busy');
    refreshTimer = setTimeout(() => $('refresh').classList.remove('busy'), 680);
    call('refresh');
  };
  $('manage').onclick = () => {
    if (!state || state.session || $('trust').open) return;
    permissionsOpened=false;
    $('first-login-peer').value='';
    renderFirstLogin(state);
    $('trust').showModal();
  };
  $('trust-close').onclick = () => $('trust').close();
  $('permit-screen').onclick = () => call('permission', 'screen');
  $('permit-input').onclick = () => call('permission', 'input');
  $('cancel').onclick = $('end').onclick = () => call('stop');
  $('approve').onclick = () => {
    if (state.session?.phase === 'pairing' && !state.session.authentication) call('approve', $('remember').checked);
  };
  $('open-login').onclick = () => {
    const s = state.session;
    if (s?.role !== 'viewer' || s.phase !== 'login' || s.authentication !== true || $('open-login').disabled) return;
    if (!s.peer?.id || !state.trusted?.some(device=>device.id===s.peer.id)) return;
    if (Number.isSafeInteger(s.loginDeadlineMs) && Date.now()>=s.loginDeadlineMs) {
      loginCountdown(s,true);
      return;
    }
    const code=selectedDisplay()?.code ?? null;
    $('open-login').disabled = true;
    $('login-display-choice').disabled = true;
    call('openLogin', s.id, code);
  };
  $('fullscreen').onclick = () => {
    call('fullscreen');
    video.focus({preventScroll:true});
  };
  $('dismiss').onclick = () => notify('');
  stats();
  return {render, stats, video, notify};
}
