import {mapPoint} from './pointer.mjs';

const $ = id => document.getElementById(id);
const osName = os => ({darwin: 'macOS', win32: 'Windows'})[os] || '电脑';
const osIcon = os => ({darwin: 'mac', win32: 'windows'})[os] || 'display';
const trustedMac = peer => peer?.platform==='darwin' && typeof peer.id==='string' && /^[0-9a-f]{64}$/.test(peer.id);
const validTheme = value => value === 'system' || value === 'dark' || value === 'light';
const normalizeTheme = value => validTheme(value) ? value : 'system';
const insideNode = (target, node, selector) => {
  if (!target || !node) return false;
  if (target === node) return true;
  if (typeof node.contains === 'function' && node.contains(target)) return true;
  if (selector && typeof target.closest === 'function' && target.closest(selector)) return true;
  return false;
};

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
  const latestFrame = $('latest-frame');
  const latestKey = 'uni-remote.latestFrame';
  let preferLatest = false;
  try { preferLatest = window.localStorage.getItem(latestKey) === '1'; }
  catch { /* Storage may be unavailable. Keep the default for this window. */ }
  const encoderSlots = $('encoder-slots');
  const slotsKey = 'uni-remote.encoderSlots';
  let preferSlots = '2';
  try { preferSlots = window.localStorage.getItem(slotsKey) === '1' ? '1' : '2'; }
  catch { /* Storage may be unavailable. Keep the default for this window. */ }
  const virtualExclusive = $('virtual-exclusive');
  const virtualExclusiveKey = 'uni-remote.virtualExclusive';
  let preferVirtualExclusive = true;
  try {
    const saved = window.localStorage.getItem(virtualExclusiveKey);
    if (saved === '0') preferVirtualExclusive = false;
    else if (saved === '1') preferVirtualExclusive = true;
  }
  catch { /* Storage may be unavailable. Keep the default for this window. */ }
  if (virtualExclusive) virtualExclusive.checked = preferVirtualExclusive;
  const audioStream = $('audio-stream');
  const audioKey = 'uni-remote.audio';
  let preferAudio = true;
  try {
    const saved = window.localStorage.getItem(audioKey);
    if (saved === '0') preferAudio = false;
    else if (saved === '1') preferAudio = true;
  }
  catch { /* Storage may be unavailable. Keep the default for this window. */ }
  if (audioStream) audioStream.checked = preferAudio;
  const hdrStream = $('hdr-stream');
  const hdrKey = 'uni-remote.hdr';
  let preferHdr = false;
  try { preferHdr = window.localStorage.getItem(hdrKey) === '1'; }
  catch { /* Storage may be unavailable. Keep the default for this window. */ }
  if (hdrStream) hdrStream.checked = preferHdr;
  const themeSelect = $('theme-mode');
  const themeKey = 'uni-remote.theme';
  let themeMode = 'system';
  try { themeMode = normalizeTheme(window.localStorage.getItem(themeKey)); }
  catch { /* Storage may be unavailable. Keep the default for this window. */ }
  let lastServerTheme;
  let permsPopoverOpen = false;
  let permsInlineMode = false;
  let advancedPopoverOpen = false;
  let state, toastTimer, hdrNoticeTimer, refreshTimer, loginTimer, pendingDial;
  let hdrNoticeKey = '', hdrNoticeDismissedKey = '', uacNoticeOpen = false;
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
  let videoRect=null, videoRectObserver=null;
  const invalidateVideoRect=()=>{videoRect=null;};
  if (typeof ResizeObserver==='function') {
    try {
      videoRectObserver=new ResizeObserver(invalidateVideoRect);
      videoRectObserver.observe(video);
    } catch {videoRectObserver=null;}
  }
  function getVideoRect() {
    if (!videoRectObserver) return video.getBoundingClientRect();
    if (videoRect) return videoRect;
    const rect=video.getBoundingClientRect();
    if (rect && rect.width>0 && rect.height>0) videoRect=rect;
    return rect;
  }
  const showCursor=()=>video.classList.remove('remote-pointer');
  function updateCursor(event) {
    if (!pointerImage) return;
    const inside=!document.hidden && document.hasFocus() && document.activeElement===video &&
      mapPoint(getVideoRect(),pointerImage.width,pointerImage.height,event.clientX,event.clientY);
    video.classList.toggle('remote-pointer',!!inside);
  }
  for (const type of ['pointerenter','pointermove','pointerdown']) video.addEventListener(type,updateCursor);
  for (const type of ['pointerleave','pointercancel','blur']) video.addEventListener(type,showCursor);
  for (const type of ['blur','resize','pagehide']) window.addEventListener(type,showCursor);
  for (const type of ['resize','scroll']) window.addEventListener(type,invalidateVideoRect,{passive:true});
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
        $('confirm-login-surface').disabled = true;
        $('login-display-choice').disabled = true;
        return;
      }
      const pad = value => String(value).padStart(2,'0');
      target.textContent = '登录剩余 ' + pad(Math.floor(seconds/60)) + ':' + pad(seconds%60);
      loginTimer = setTimeout(tick, remaining - (seconds-1)*1000 + 5);
    }
    tick();
  }

  const messageText=text=>String(text || '').replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 300);
  function notify(text) {
    clearTimeout(toastTimer);
    $('notice').textContent = messageText(text);
    $('toast').hidden = !text;
    if (text) toastTimer = setTimeout(() => notify(''), 6500);
  }

  function notifyNoticeToggle() {
    if (typeof actions?.onNoticeToggle === 'function') actions.onNoticeToggle();
    else actions?.onHdrNoticeToggle?.();
  }

  function setHdrNotice(text, key = '') {
    clearTimeout(hdrNoticeTimer);
    hdrNoticeTimer = undefined;
    const box = $('hdr-notice');
    const label = $('hdr-notice-text');
    const clean = messageText(text);
    if (!box || !label) return;
    const wasOpen = hdrNoticeKey !== '';
    if (!clean) {
      box.hidden = true;
      label.textContent = '';
      hdrNoticeKey = '';
      if (wasOpen) notifyNoticeToggle();
      return;
    }
    hdrNoticeKey = key;
    label.textContent = clean;
    box.hidden = false;
    if (!wasOpen) notifyNoticeToggle();
    hdrNoticeTimer = setTimeout(() => {
      if (hdrNoticeKey === key) {
        hdrNoticeDismissedKey = key;
        setHdrNotice('');
      }
    }, 7000);
  }

  function setUacNotice(open) {
    const box = $('uac-notice');
    const next = Boolean(open);
    if (!box) {
      uacNoticeOpen = false;
      return;
    }
    box.hidden = !next;
    if (uacNoticeOpen !== next) {
      uacNoticeOpen = next;
      notifyNoticeToggle();
    }
  }

  function applyTheme(mode, {persist = false, notifyMain = false, silentPersist = false} = {}) {
    const next = normalizeTheme(mode);
    themeMode = next;
    if (themeSelect) themeSelect.value = next;
    const root = document.documentElement;
    if (next === 'dark' || next === 'light') root?.setAttribute?.('data-theme', next);
    else root?.removeAttribute?.('data-theme');
    if (persist) {
      try { window.localStorage.setItem(themeKey, next); }
      catch { if (!silentPersist) notify('无法保存外观主题，当前窗口内仍可使用。'); }
    }
    if (notifyMain) {
      try {
        const result = actions?.setTheme?.(next);
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } catch { /* Keep the local theme active even if main-process IPC fails. */ }
    }
  }

  function syncPermissionsPanel() {
    const panel = $('permissions');
    const trigger = $('permissions-trigger');
    if (!panel) return;
    if (permsInlineMode) {
      permsPopoverOpen = false;
      panel.setAttribute('data-mode', 'inline');
      panel.setAttribute('data-open', 'true');
      trigger?.setAttribute?.('aria-expanded', 'false');
    } else {
      panel.setAttribute('data-mode', 'popover');
      panel.setAttribute('data-open', String(permsPopoverOpen));
      trigger?.setAttribute?.('aria-expanded', String(permsPopoverOpen));
    }
  }

  function syncAdvancedPanel() {
    if (state && (state.nativeVideo !== true || state.session)) advancedPopoverOpen = false;
    $('advanced-panel')?.setAttribute?.('data-open', String(advancedPopoverOpen));
    $('advanced-trigger')?.setAttribute?.('aria-expanded', String(advancedPopoverOpen));
  }

  function closePopovers() {
    if (permsPopoverOpen) {
      permsPopoverOpen = false;
      syncPermissionsPanel();
    }
    if (advancedPopoverOpen) {
      advancedPopoverOpen = false;
      syncAdvancedPanel();
    }
  }

  function updateAdvancedSummary() {
    const summary = $('advanced-summary');
    if (!summary) return;
    const slots = encoderSlots && !encoderSlots.disabled && encoderSlots.value === '1' ? '1帧' : '2帧';
    const parts = [slots];
    if (!latestFrame.disabled && latestFrame.checked) parts.push('最新');
    if (state?.nativeAudio === true && audioStream && !audioStream.checked) parts.push('静音');
    if (state?.nativeHdr === true && hdrStream && !hdrStream.disabled && hdrStream.checked) parts.push('HDR');
    summary.textContent = parts.join(' · ');
  }

  // Keep connection failures by the field until the user edits or retries.
  // A network failure doesn't imply that the address is malformed.
  function connectionError(text='', invalid=false) {
    pendingDial=undefined;
    if (text) notify('');
    $('connect-error').textContent=messageText(text);
    $('host').setAttribute('aria-invalid',String(invalid));
    if (invalid) $('host').focus();
  }

  const MISSING_NATIVE_ERROR = '当前设备缺少原生视频组件，无法连接。';

  async function call(action, ...args) {
    if (viewerOnly() && !['connect','flash','refresh','stop','fullscreen','openLogin','confirmLoginSurface','setAudio'].includes(action)) return;
    // While a peer controls this machine, keep account, trust and access controls inert.
    if (state?.session && !['stop','approve','openLogin','confirmLoginSurface','fullscreen','setAudio'].includes(action)) return;
    if (action==='connect' && state?.nativeVideo!==true) {
      connectionError(MISSING_NATIVE_ERROR);
      return;
    }
    let attempt;
    if (action==='connect') {
      connectionError();
      pendingDial=attempt={};
    }
    try {
      await actions[action](...args);
    } catch (err) {
      if (attempt) {
        if (pendingDial===attempt) connectionError('未能发起连接，请重试或重新打开 Uni Remote。');
        return;
      }
      notify(err?.message || '操作失败，请重试');
    }
  }

  function updateFrameLimit() {
    const native = state?.nativeVideo === true;
    const large = $('res-near4k');
    large.hidden = false;
    large.disabled = false;
    $('res-4k').textContent = '3840 × 2160';
    $('fps-120').disabled = false;
    // A temporary switch to 30 FPS must not erase the user's preference.
    latestFrame.disabled = !native || !['60','120'].includes($('fps').value);
    latestFrame.checked = !latestFrame.disabled && preferLatest;
    if (encoderSlots) {
      encoderSlots.disabled = latestFrame.disabled;
      encoderSlots.value = encoderSlots.disabled ? '2' : preferSlots;
    }
    if (hdrStream) {
      hdrStream.disabled = !native || state?.nativeHdr !== true;
      hdrStream.checked = !hdrStream.disabled && preferHdr;
    }
    updateAdvancedSummary();
  }

  function quality() {
    const [width, height] = $('resolution').value.split('x').map(Number);
    const fps = Number($('fps').value);
    const opts = {width, height, fps, cursorMode: $('local-cursor').checked ? 'local' : 'remote'};
    if ($('display-virtual').checked) {
      opts.virtual = true;
      if (virtualExclusive?.checked === true) opts.virtualExclusive = true;
    }
    if (fps >= 60 && !latestFrame.disabled && latestFrame.checked) opts.latestFrame = true;
    if (fps >= 60 && encoderSlots && !encoderSlots.disabled && encoderSlots.value === '1') opts.encoderSlots = 1;
    if (audioStream && audioStream.checked === false) opts.audio = false;
    if (state?.nativeHdr === true && hdrStream && !hdrStream.disabled && hdrStream.checked === true) opts.hdr = true;
    return opts;
  }

  function manual(event) {
    event.preventDefault();
    if (state?.session) return;
    if (state?.nativeVideo !== true) return connectionError(MISSING_NATIVE_ERROR);
    const match = $('host').value.trim().match(/^(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{1,5}))?$/);
    const port = Number(match?.[2] || state?.port);
    if (!match || match[1].split('.').some(x => Number(x) > 255 || String(Number(x)) !== x) ||
        !Number.isInteger(port) || port < 1024 || port > 65535) {
      return connectionError('请填写目标电脑的局域网 IPv4 地址，端口可选，范围 1024–65535。',true);
    }
    if (state?.addresses?.includes(match[1])) {
      return connectionError('这是本机地址。请输入另一台电脑上 Uni Remote 显示的局域网地址。',true);
    }
    const blocked=connectionBlock(match[1],port);
    if (blocked) {
      return connectionError(blocked==='地址冲突' ? '多台设备使用了这个地址。请刷新列表后再连接。' :
        '此设备不在当前资料的信任列表中。请连接双方都已记住的设备。',true);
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
      btn.disabled = state?.nativeVideo !== true;
      btn.append(icon('right'));
      btn.onclick = () => {
        if (state?.nativeVideo !== true) return connectionError(MISSING_NATIVE_ERROR);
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

  function renderWinService(s, readonly) {
    const visible = !readonly && s.platform === 'win32';
    const notice = $('win-mode-notice');
    const row = $('win-service-row');
    const ws = visible && s.winService && typeof s.winService === 'object' ? s.winService : null;
    const inService = ws?.mode === 'service';
    const installed = ws?.installed === true;
    const running = ws?.running === true;
    const supported = ws ? ws.supported !== false : false;
    const busy = ws?.busy === true;
    const errText = messageText(ws?.error || '');

    if (notice) {
      notice.hidden = !visible;
      if (visible) {
        notice.classList?.toggle?.('is-service', inService);
        notice.classList?.toggle?.('is-user', !inService);
        const iconUse = $('win-mode-icon');
        if (iconUse) iconUse.setAttribute('href', inService ? '#i-shield' : '#i-alert');
        const text = $('win-mode-text');
        if (text) {
          text.textContent = inService
            ? '系统服务模式运行中 · 支持 UAC 安全桌面'
            : '当前为非系统服务模式：遇到 UAC 安全桌面弹窗时无法远程查看或点击，将自动暂停画面并提示控制端。';
        }
        const switchBtn = $('win-mode-switch');
        if (switchBtn) {
          switchBtn.hidden = inService;
          switchBtn.disabled = Boolean(s.session);
        }
      }
    }

    if (row) {
      row.hidden = !visible;
      row.classList?.toggle?.('is-busy', visible && busy);
      if (visible) {
        const modeEl = $('win-service-mode');
        if (modeEl) {
          modeEl.textContent = inService
            ? '当前模式：系统服务模式（SYSTEM，支持 UAC 安全桌面）'
            : '当前模式：普通/管理员模式（非系统服务，不支持 UAC 安全桌面）';
        }
        const statusEl = $('win-service-status');
        if (statusEl) {
          statusEl.textContent = busy ? '正在切换…'
            : !ws || !supported ? '不可用'
            : inService || running ? '服务运行中'
            : installed ? '已安装 · 未运行' : '未安装';
          statusEl.classList?.toggle?.('online', !busy && supported && (inService || running));
          statusEl.classList?.toggle?.('busy', busy);
        }
        const disabled = !supported || busy || Boolean(s.session);
        const enableBtn = $('win-service-enable');
        if (enableBtn) {
          enableBtn.hidden = inService;
          enableBtn.disabled = disabled;
          enableBtn.textContent = busy ? '正在切换…' : '切换为系统服务模式';
        }
        const stopBtn = $('win-service-stop');
        if (stopBtn) {
          stopBtn.hidden = !inService;
          stopBtn.disabled = disabled;
          stopBtn.textContent = busy ? '正在切换…' : '切回普通模式';
        }
        const uninstallBtn = $('win-service-uninstall');
        if (uninstallBtn) {
          uninstallBtn.hidden = !inService && !installed;
          uninstallBtn.disabled = disabled;
        }
        const refreshBtn = $('win-service-refresh');
        if (refreshBtn) refreshBtn.disabled = disabled;
        const stateEl = $('win-service-state');
        if (stateEl) {
          const statusMsg = busy ? '正在处理服务切换，请在系统管理员授权弹窗中确认…' : '';
          if (stateEl.textContent !== statusMsg) stateEl.textContent = statusMsg;
        }
        const errEl = $('win-service-error');
        if (errEl) {
          errEl.hidden = !errText;
          if (errEl.textContent !== errText) errEl.textContent = errText;
        }
      }
    }
    return visible;
  }

  const permissionHelp=$('permission-tip').textContent;
  function renderHome(s) {
    const nativeReady=s.nativeVideo===true;
    const lab=nativeReady && s.flashAvailable===true && !s.enabled && !!s.reviewTarget;
    $('flash-lab').hidden=!lab;
    $('flash-start').disabled=!lab || !!s.session;
    $('flash-peer').textContent=lab?s.reviewTarget:'';
    const fullscreen=s.fullscreen===true;
    document.body?.classList?.toggle?.('platform-darwin', s.platform === 'darwin');
    document.body?.classList?.toggle?.('is-fullscreen', fullscreen);
    $('home-exit-fullscreen').hidden=!fullscreen || !!s.session;
    $('fullscreen-icon').setAttribute('href',fullscreen?'#i-contract':'#i-expand');
    const label=fullscreen?'退出全屏':'进入全屏';
    $('fullscreen').title=label;
    $('fullscreen').setAttribute('aria-label',label);
    $('local-name').textContent = s.name;
    $('local-name').title = `${s.name} · ${osName(s.platform)}`;
    $('local-platform').textContent = s.version ? 'v' + s.version : osName(s.platform);
    $('local-os').setAttribute('href', '#i-' + osIcon(s.platform));
    const {addresses = [], trusted = []} = s;
    const restricted=s.localNetworkDenied===true;
    // Addresses only describe interfaces. A cached beacon can outlive a denial.
    const devices=restricted ? [] : s.devices || [];
    const readonly=viewerOnly();
    $('connect').disabled=!nativeReady || (readonly && !trusted.length);
    $('viewer-profile').hidden=!readonly;
    $('addresses').hidden=$('access').hidden=readonly;
    $('trust-hint').hidden=readonly;
    $('trust-readonly').hidden=!readonly;
    const hasAddress = addresses.length > 0;
    const status=restricted ? '本地网络访问受限' : hasAddress ? '已获取局域网地址' : '未连接局域网';
    if ($('lan-status').textContent!==status) $('lan-status').textContent=status;
    $('lan').classList.toggle('online', hasAddress && !restricted);
    $('lan').classList.toggle('restricted', restricted);
    const key = readonly ? 'hidden' : JSON.stringify([addresses, s.port]);
    if (addressesKey !== key) {
      addressesKey = key;
      $('addresses').replaceChildren(...(readonly ? [] : hasAddress ? addresses.map(ip => addressRow(ip, s.port)) :
        [el('p', '', '未找到局域网地址')]));
    }
    $('allow').disabled = readonly;
    $('allow').setAttribute('aria-checked', String(!readonly && Boolean(s.enabled)));
    const item = !readonly && s.platform==='darwin' && s.loginItem;
    const first=renderFirstLogin(s);
    const winServiceVisible = renderWinService(s, readonly);
    $('manage-label').textContent = $('trust-title').textContent = readonly ? '已记住的设备' :
      winServiceVisible ? '信任与服务' :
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
    const audioChoice = $('audio-stream-choice');
    if (audioChoice) audioChoice.hidden = s.nativeAudio !== true;
    const hdrChoice = $('hdr-stream-choice');
    if (hdrChoice) hdrChoice.hidden = s.nativeHdr !== true;
    syncAdvancedPanel();
    const postingDenied=s.platform==='darwin' && s.permissions?.input && s.canPost===false;
    const screenMissing=s.platform==='darwin' && !s.permissions?.screen;
    const inputMissing=s.platform==='darwin' && (!s.permissions?.input || postingDenied);
    const missingCount=(screenMissing ? 1 : 0) + (inputMissing ? 1 : 0);
    const missing=missingCount > 0;
    $('access-hint').textContent = !s.enabled ? '关闭时仍可连接其他电脑。' : missing
      ? '接入已开启，补全下方权限后才能共享。' : '已开启。新设备连接时需核对配对码。';
    $('permission-tip').hidden=readonly || !(s.enabled && missing);
    $('permission-tip').textContent=postingDenied
      ?'辅助功能已允许，系统仍拒绝键鼠投递。请核对授权的应用路径，退出后重开。':permissionHelp;
    const permsAvailable = !readonly && s.platform === 'darwin';
    permsInlineMode = permsAvailable && Boolean(s.enabled) && missingCount > 0;
    if (!permsAvailable || permsInlineMode) permsPopoverOpen = false;
    $('permissions').hidden = !permsAvailable;
    const permsTrigger = $('permissions-trigger');
    if (permsTrigger) {
      permsTrigger.hidden = !permsAvailable;
      permsTrigger.classList?.toggle?.('needs-grant', missingCount > 0);
    }
    const permsTriggerLabel = $('permissions-trigger-label');
    if (permsTriggerLabel) {
      permsTriggerLabel.textContent = missingCount > 0 ? `待授权 (${missingCount})` : '权限';
    }
    syncPermissionsPanel();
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
    $('empty').classList.toggle('restricted', restricted);
    $('empty-title').textContent = restricted ? '请允许 Uni Remote 访问本地网络' :
      hasAddress ? '正在寻找附近的设备' : '请先连接局域网';
    $('empty-desc').textContent = restricted ?
      '在这台电脑的「系统设置 → 隐私与安全性 → 本地网络」中打开 Uni Remote 的开关，然后返回此处点「刷新」或重新连接。' :
      hasAddress ? '在同一局域网的其他电脑上打开 Uni Remote 并开启「允许被控」。' :
        '接入 Wi-Fi 或网线后，设备列表会自动更新。';
    const newDevices = JSON.stringify([nativeReady, ...(readonly ? [devices,trusted.map(peer=>peer.id)] : [devices])]);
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

  function stats({width, height, presentFps, mbps, rtt, frameAgeMs, transport} = {}) {
    const format = (v, decimals = 0) => Number.isFinite(v) ? v.toFixed(decimals) : '—';
    const backend = transport === 'd3d11' ? 'D3D11'
      : transport === 'metal' ? 'Metal'
      : state?.platform === 'win32' ? 'D3D11' : 'Metal';
    $('size-stat').textContent = width && height ? width + ' × ' + height : '—';
    $('fps-stat').textContent = format(presentFps) + ' FPS';
    $('fps-stat').title = `${backend} 实际呈现帧率`;
    $('age-stat').textContent = Number.isFinite(frameAgeMs) ? '延迟 ≈ ' + format(frameAgeMs) + ' ms' : '延迟 —';
    $('age-stat').title = `最近 10 秒采集回调至 ${backend} 呈现的估算中位数`;
    $('rate-stat').textContent = format(mbps, 1) + ' Mbps';
    $('rtt-stat').textContent = 'RTT ' + format(rtt, rtt < 10 ? 1 : 0) + ' ms';
    $('loss-stat').textContent = backend;
    $('loss-stat').title = '原生视频通过 TLS 传输，无法从应用获取底层丢包率';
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
    if (changed || !image || image.width!==pointerImage?.width || image.height!==pointerImage?.height) {
      invalidateVideoRect();
      showCursor();
    }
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
    const loginStream = watching && authentication && !!known && state.nativeVideo===true;
    const control = loginStream && s.loginControl===true;
    const preview = loginStream && !control;
    $('login-input-hint').hidden = !preview;
    $('confirm-login-surface').hidden = !preview;
    $('confirm-login-surface').disabled = !preview;
    $('login-control-on').hidden = !control;
    // Keep pointer capture and held keys out of a view-only login stream.
    const trial=watching && !authentication && s.trial;
    const audioBtn=$('audio-toggle');
    const audioIcon=$('audio-icon');
    const hasAudio=watching && !authentication && !trial && s.video?.audio===true;
    const audioMuted=s?.audioMuted===true;
    if (audioBtn) {
      audioBtn.hidden=!hasAudio;
      audioBtn.disabled=!hasAudio;
      audioBtn.setAttribute('aria-pressed',String(audioMuted));
      audioBtn.classList?.toggle?.('muted',audioMuted);
      const audioLabel=audioMuted ? '取消静音' : '静音';
      audioBtn.title=audioLabel;
      audioBtn.setAttribute('aria-label',audioLabel);
    }
    if (audioIcon) audioIcon.setAttribute('href',audioMuted ? '#i-volume-off' : '#i-volume');
    $('flash-progress').hidden=!trial;
    $('flash-progress').textContent=!trial ? '' : trial.paused
      ? '已暂停 · 等待窗口可见'
      : [trial.trial+'/'+trial.total,['','文字','拖动','滚动','动态'][trial.phase],trial.fps+' FPS 档'].join(' · ');
    video.inert = !!trial || (watching && authentication && !control);
    $('viewer-virtual').hidden = !(watching && virtual);
    const viewerHdrBadge = $('viewer-hdr');
    if (viewerHdrBadge) viewerHdrBadge.hidden = !(watching && !authentication && !trial && s?.video?.hdr === true);
    const hdrNoticeText = watching && !authentication && !trial && typeof s?.hdrNotice === 'string'
      ? s.hdrNotice : '';
    if (!hdrNoticeText) {
      if (!s) hdrNoticeDismissedKey = '';
      if (hdrNoticeKey) setHdrNotice('');
      else if ($('hdr-notice')) $('hdr-notice').hidden = true;
    } else {
      const nextNoticeKey = s.id + ':' + hdrNoticeText;
      if (nextNoticeKey !== hdrNoticeDismissedKey && nextNoticeKey !== hdrNoticeKey) {
        setHdrNotice(hdrNoticeText, nextNoticeKey);
      }
    }
    const uacBlocked = watching && !authentication && !trial && s?.hostDesktopState === 'uacBlocked';
    setUacNotice(uacBlocked);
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
      $('viewer-name').textContent = trial?'':name;
      $('viewer-name').title = name;
      if (changed && !authentication && !trial) video.focus({preventScroll:true});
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
          (state.platform==='darwin' || state.platform==='win32' ? '最小化可移开窗口。关闭会断开本次连接。' : '') +
          (state.platform==='win32' && state.winService?.mode!=='service'
            ? '非系统服务模式遇到 UAC 安全桌面时画面将暂停，需在本机确认。' : '')]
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
    // Keep manual retries in the same mode as the reviewed connection.
    // Never replace edits on refresh, timeout or a later session.
    if (!state && next.nativeVideo && next.reviewTarget) {
      $('host').value=next.reviewTarget;
      $('resolution').value='3840x2160';
      $('fps').value='60';
      $('display-virtual').checked=true;
    }
    const previousError = state?.error;
    const wasViewer = state?.session?.role==='viewer';
    const switched = state && viewerOnly()!==(next.viewerProfile===true);
    if (switched && $('trust').open) $('trust').close();
    if (switched || next.session) closePopovers();
    const resetDenied=state?.localNetworkDenied===true && next.localNetworkDenied!==true && !pendingDial;
    const nativeRestored=state?.nativeVideo===false && next.nativeVideo===true && !pendingDial;
    if (switched || resetDenied || nativeRestored || (next.session && !state?.session)) connectionError();
    state = next;
    if (validTheme(next.theme) && next.theme !== lastServerTheme) {
      lastServerTheme = next.theme;
      applyTheme(next.theme, {persist: true, notifyMain: false, silentPersist: true});
    }
    updateFrameLimit();
    renderHome(next);
    renderSession(next.session);
    if (switched && !next.session) $('host').focus({preventScroll:true});
    if (next.error && (next.error !== previousError || pendingDial)) {
      const hint=next.localNetworkDenied!==true && next.error==='无法连接或安全连接已中断' ?
        '。请确认对方保持清醒且已开启「允许被控」。锁屏登录需双方已记住对方。':'';
      if (!next.session && !switched && (pendingDial || wasViewer)) connectionError(next.error+hint);
      else notify(next.error+hint);
    }
    if (previousError && !next.error) notify('');
  }

  $('resolution').onchange = $('fps').onchange = updateFrameLimit;
  latestFrame.onchange = () => {
    if (latestFrame.disabled || state?.session) return;
    preferLatest = latestFrame.checked;
    updateAdvancedSummary();
    try { window.localStorage.setItem(latestKey, preferLatest ? '1' : '0'); }
    catch { notify('无法保存最新帧策略，当前窗口内仍可使用。'); }
  };
  if (encoderSlots) {
    encoderSlots.onchange = () => {
      if (encoderSlots.disabled || state?.session) return;
      preferSlots = encoderSlots.value === '1' ? '1' : '2';
      encoderSlots.value = preferSlots;
      updateAdvancedSummary();
      try { window.localStorage.setItem(slotsKey, preferSlots); }
      catch { notify('无法保存编码流水模式，当前窗口内仍可使用。'); }
    };
  }
  if (virtualExclusive) {
    virtualExclusive.onchange = () => {
      if (virtualExclusive.disabled || state?.session) return;
      preferVirtualExclusive = virtualExclusive.checked;
      try { window.localStorage.setItem(virtualExclusiveKey, preferVirtualExclusive ? '1' : '0'); }
      catch { notify('无法保存独立主屏关闭物理屏设置，当前窗口内仍可使用。'); }
    };
  }
  if (audioStream) {
    audioStream.onchange = () => {
      if (audioStream.disabled || state?.session) return;
      preferAudio = audioStream.checked;
      updateAdvancedSummary();
      try { window.localStorage.setItem(audioKey, preferAudio ? '1' : '0'); }
      catch { notify('无法保存声音传输设置，当前窗口内仍可使用。'); }
    };
  }
  if (hdrStream) {
    hdrStream.onchange = () => {
      if (hdrStream.disabled || state?.session) return;
      preferHdr = hdrStream.checked;
      updateAdvancedSummary();
      try { window.localStorage.setItem(hdrKey, preferHdr ? '1' : '0'); }
      catch { notify('无法保存 HDR 设置，当前窗口内仍可使用。'); }
    };
  }
  applyTheme(themeMode);
  if (themeSelect) {
    themeSelect.onchange = () => {
      applyTheme(themeSelect.value, {persist: true, notifyMain: true});
    };
  }
  const permsTrigger = $('permissions-trigger');
  if (permsTrigger) {
    permsTrigger.onclick = () => {
      if (!state || state.session || viewerOnly() || state.platform !== 'darwin') return;
      if (advancedPopoverOpen) {
        advancedPopoverOpen = false;
        syncAdvancedPanel();
      }
      if (permsInlineMode) {
        const panel = $('permissions');
        panel?.scrollIntoView?.({block: 'nearest'});
        const target = !$('permit-screen').disabled ? $('permit-screen')
          : !$('permit-input').disabled ? $('permit-input') : panel;
        target?.focus?.({preventScroll: true});
        return;
      }
      permsPopoverOpen = !permsPopoverOpen;
      syncPermissionsPanel();
    };
  }
  const permsClose = $('permissions-close');
  if (permsClose) {
    permsClose.onclick = () => {
      if (!permsPopoverOpen) return;
      permsPopoverOpen = false;
      syncPermissionsPanel();
      permsTrigger?.focus?.({preventScroll: true});
    };
  }
  const advancedTrigger = $('advanced-trigger');
  if (advancedTrigger) {
    advancedTrigger.onclick = () => {
      if (state && (state.nativeVideo !== true || state.session)) return;
      if (permsPopoverOpen) {
        permsPopoverOpen = false;
        syncPermissionsPanel();
      }
      advancedPopoverOpen = !advancedPopoverOpen;
      syncAdvancedPanel();
    };
  }
  const advancedClose = $('advanced-close');
  if (advancedClose) {
    advancedClose.onclick = () => {
      if (!advancedPopoverOpen) return;
      advancedPopoverOpen = false;
      syncAdvancedPanel();
      advancedTrigger?.focus?.({preventScroll: true});
    };
  }
  document.addEventListener('click', event => {
    if (!permsPopoverOpen && !advancedPopoverOpen) return;
    const target = event?.target;
    if (permsPopoverOpen && !insideNode(target, $('permissions'), '#permissions') &&
        !insideNode(target, permsTrigger, '#permissions-trigger')) {
      permsPopoverOpen = false;
      syncPermissionsPanel();
    }
    if (advancedPopoverOpen && !insideNode(target, $('advanced-panel'), '#advanced-panel') &&
        !insideNode(target, advancedTrigger, '#advanced-trigger')) {
      advancedPopoverOpen = false;
      syncAdvancedPanel();
    }
  });
  for (const area of [$('session'), $('stage'), $('trust')]) {
    area.addEventListener('keydown', event => {
      if (event.repeat && event.target.closest?.('button') &&
          ['Enter','NumpadEnter','Space'].includes(event.code)) event.preventDefault();
    });
  }
  updateFrameLimit();
  $('manual').onsubmit = manual;
  $('flash-start').onclick=event=>{
    if (!event.isTrusted || !state?.flashAvailable || state.session || state.enabled ||
        $('flash-start').disabled || !document.hasFocus() || document.hidden || !navigator.userActivation?.isActive) return;
    call('flash',$('flash-plan').value);
  };
  $('host').addEventListener('input',()=>connectionError());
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
  function openTrustModal() {
    if (!state || state.session || $('trust').open) return;
    closePopovers();
    permissionsOpened=false;
    $('first-login-peer').value='';
    renderFirstLogin(state);
    $('trust').showModal();
  }
  $('manage').onclick = openTrustModal;
  const winModeSwitch = $('win-mode-switch');
  if (winModeSwitch) {
    winModeSwitch.onclick = () => {
      if (viewerOnly() || state?.platform !== 'win32') return;
      openTrustModal();
    };
  }
  const winServiceControl = event => event?.isTrusted === true && document.hasFocus() && $('trust').open &&
    !viewerOnly() && !state?.session && state?.platform === 'win32' &&
    state?.winService?.supported !== false && state?.winService?.busy !== true &&
    !event.currentTarget?.disabled;
  const winServiceEnable = $('win-service-enable');
  if (winServiceEnable) {
    winServiceEnable.onclick = event => {
      if (!winServiceControl(event) || state.winService?.mode === 'service') return;
      const action = state.winService?.installed === true ? 'start' : 'install';
      call('winServiceAction', {action});
    };
  }
  const winServiceStop = $('win-service-stop');
  if (winServiceStop) {
    winServiceStop.onclick = event => {
      if (!winServiceControl(event) || state.winService?.mode !== 'service') return;
      call('winServiceAction', {action: 'stop'});
    };
  }
  const winServiceUninstall = $('win-service-uninstall');
  if (winServiceUninstall) {
    winServiceUninstall.onclick = event => {
      if (!winServiceControl(event)) return;
      if (state.winService?.mode !== 'service' && state.winService?.installed !== true) return;
      call('winServiceAction', {action: 'uninstall'});
    };
  }
  const winServiceRefresh = $('win-service-refresh');
  if (winServiceRefresh) {
    winServiceRefresh.onclick = event => {
      if (!winServiceControl(event)) return;
      call('winServiceAction', {action: 'refresh'});
    };
  }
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
  $('confirm-login-surface').onclick = event => {
    const s = state.session;
    if (!event?.isTrusted || event.currentTarget!==$('confirm-login-surface') ||
        event.currentTarget.hidden || event.currentTarget.disabled || document.hidden ||
        !document.hasFocus() || !navigator.userActivation?.isActive) return;
    if (s?.role!=='viewer' || s.phase!=='streaming' || s.authentication!==true ||
        s.loginControl===true || !s.peer?.id || !state.trusted?.some(peer=>peer.id===s.peer.id) ||
        !Number.isSafeInteger(s.loginDeadlineMs) || Date.now()>=s.loginDeadlineMs) return;
    call('confirmLoginSurface',s.id);
  };
  const homeActive=()=>!!state && !state.session && !$('trust').open;
  $('home-exit-fullscreen').onclick=()=>{
    if (homeActive() && state.fullscreen) call('fullscreen',false);
  };
  document.addEventListener('keydown',event=>{
    if (!homeActive() || event.defaultPrevented || event.repeat || event.isComposing ||
        event.metaKey || event.shiftKey || event.ctrlKey || event.altKey) return;
    const escape=event.key==='Escape' || event.code==='Escape';
    if (escape && (permsPopoverOpen || advancedPopoverOpen)) {
      const returnFocus = permsPopoverOpen ? permsTrigger : advancedTrigger;
      closePopovers();
      returnFocus?.focus?.({preventScroll: true});
      event.preventDefault();
      return;
    }
    const f11=state.platform==='win32' && (event.key==='F11' || event.code==='F11');
    if (!(escape && state.fullscreen) && !f11) return;
    event.preventDefault();
    call('fullscreen',!state.fullscreen);
  });
  const audioToggle = $('audio-toggle');
  if (audioToggle) {
    audioToggle.addEventListener('mousedown', event => {
      event.preventDefault();
      event.stopPropagation();
    });
    audioToggle.addEventListener('pointerdown', event => {
      event.stopPropagation();
    });
    audioToggle.onclick = () => {
      const s = state?.session;
      if (s?.role !== 'viewer' || s.phase !== 'streaming' || s.authentication === true ||
          s.trial || s.video?.audio !== true) return;
      call('setAudio', s.audioMuted === true);
      if (!video.inert) video.focus({preventScroll: true});
    };
  }
  const hdrNoticeClose = $('hdr-notice-close');
  if (hdrNoticeClose) {
    hdrNoticeClose.addEventListener('mousedown', event => {
      event.preventDefault();
      event.stopPropagation();
    });
    hdrNoticeClose.addEventListener('pointerdown', event => {
      event.stopPropagation();
    });
    hdrNoticeClose.onclick = () => {
      if (hdrNoticeKey) hdrNoticeDismissedKey = hdrNoticeKey;
      setHdrNotice('');
      if (!video.inert) video.focus({preventScroll: true});
    };
  }
  $('fullscreen').onclick = () => {
    if (state?.session?.role!=='viewer' || state.session.phase!=='streaming') return;
    call('fullscreen',!state.fullscreen);
    if (!video.inert) video.focus({preventScroll:true});
  };
  $('dismiss').onclick = () => notify('');
  stats();
  return {render, stats, video, notify};
}
