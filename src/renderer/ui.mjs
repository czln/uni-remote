import {createCursorCache,isStandardCursor} from '../shared/cursor.mjs';
import {mapPoint} from './pointer.mjs';
import {
  getLocale,
  normalizePreference,
  resolveLocale,
  setLocale,
  t,
  translateKnownMessage
} from '../shared/i18n.mjs';
// Connection errors arrive from the local main process or a peer. Keep both
// catalogs available when the user switches languages after the dial ends.
import '../shared/i18n-main.mjs';
import '../shared/i18n-ui.mjs';

const $ = id => document.getElementById(id);
const osName = os => ({darwin: 'macOS', win32: 'Windows'})[os] || t('ui.os.unknown');
const osIcon = os => ({darwin: 'mac', win32: 'windows'})[os] || 'display';
const hasNativeViewer = s => s?.nativeVideo === true && s.nativeViewer !== false;

// Older Windows DLLs can host a desktop but cannot display one. A service
// session can also prevent a new dial without changing any native capability.
function viewerIssue(s) {
  if (s?.nativeVideo !== true) return t('ui.error.missingNative');
  if (typeof s.viewerUnavailable === 'string' && s.viewerUnavailable.trim()) {
    return translateKnownMessage(s.viewerUnavailable);
  }
  if (!hasNativeViewer(s)) return t('ui.error.hostOnly');
  if (s.viewerBusy === true && s.viewerPending !== true) {
    return t(s.winService?.busy ? 'ui.trust.winServiceBusyMsg' : 'ui.error.viewerBusy');
  }
  return '';
}
const canStartViewer = s => s?.viewerPending !== true && !viewerIssue(s);
const trustedController = peer => ['darwin','win32'].includes(peer?.platform) && typeof peer.id==='string' && /^[0-9a-f]{64}$/.test(peer.id);
// A Windows desktop decoder alone does not provide the isolated login
// stream. Recheck the current peer and its trust on every state update.
const windowsLoginAvailable = state => state?.canViewLogin===true &&
  state.nativeVideo===true && state.nativeViewer===true;
export function canViewLogin(state) {
  const s=state?.session;
  if (s?.role!=='viewer' || s.authentication!==true || !s.peer?.id) return false;
  const known=state.trusted?.find(device=>device.id===s.peer.id);
  if (state.platform==='darwin') return !!known;
  return state.platform==='win32' && windowsLoginAvailable(state) && !s.trial &&
    trustedController(s.peer) && trustedController(known) && known.platform===s.peer.platform &&
    (s.peer.platform==='darwin' || (s.windowsLock===true && !s.firstLogin));
}
const validTheme = value => value === 'system' || value === 'dark' || value === 'light';
const normalizeTheme = value => validTheme(value) ? value : 'system';
const validLocale = value => value === 'system' || value === 'zh-CN' || value === 'en';
const insideNode = (target, node, selector) => {
  if (!target || !node) return false;
  if (target === node) return true;
  if (typeof node.contains === 'function' && node.contains(target)) return true;
  if (selector && typeof target.closest === 'function' && target.closest(selector)) return true;
  return false;
};

// Resolve renderer system language strictly from state.systemLocale -> real browser/Electron
// window.navigator.language (excluding Node.js built-in navigator) -> fallback 'zh-CN'.
export function detectRendererSystemLocale(currentState) {
  if (typeof currentState?.systemLocale === 'string' && currentState.systemLocale.trim()) {
    return currentState.systemLocale;
  }
  const win = typeof window !== 'undefined' ? window : null;
  const nav = win?.navigator;
  if (nav && typeof nav.language === 'string' && nav.language.trim() &&
      !/^Node\.js\b/i.test(typeof nav.userAgent === 'string' ? nav.userAgent : '')) {
    return nav.language;
  }
  return 'zh-CN';
}

export function applyTranslations(root = typeof document !== 'undefined' ? document : null, localeOverride) {
  if (!root) return;
  const loc = localeOverride === 'en' || localeOverride === 'zh-CN' ? localeOverride : getLocale();
  const docEl = root === (typeof document !== 'undefined' ? document : null)
    ? root.documentElement
    : root.ownerDocument?.documentElement || (root.nodeType === 9 ? root.documentElement : null);
  if (docEl) {
    if (docEl.lang !== loc) docEl.lang = loc;
    if (typeof docEl.setAttribute === 'function' && docEl.getAttribute?.('lang') !== loc) {
      docEl.setAttribute('lang', loc);
    }
  }
  if (typeof root.querySelectorAll !== 'function') return;
  for (const node of root.querySelectorAll('[data-i18n]')) {
    const key = node.getAttribute?.('data-i18n');
    if (!key) continue;
    const next = t(key, undefined, loc);
    if (node.textContent !== next) node.textContent = next;
  }
  for (const node of root.querySelectorAll('[data-i18n-placeholder]')) {
    const key = node.getAttribute?.('data-i18n-placeholder');
    if (!key) continue;
    const next = t(key, undefined, loc);
    if (node.getAttribute?.('placeholder') !== next) node.setAttribute?.('placeholder', next);
    if ('placeholder' in node && node.placeholder !== next) node.placeholder = next;
  }
  for (const node of root.querySelectorAll('[data-i18n-title]')) {
    const key = node.getAttribute?.('data-i18n-title');
    if (!key) continue;
    const next = t(key, undefined, loc);
    if (node.title !== next) node.title = next;
    if (node.getAttribute?.('title') !== next) node.setAttribute?.('title', next);
  }
  for (const node of root.querySelectorAll('[data-i18n-aria]')) {
    const key = node.getAttribute?.('data-i18n-aria');
    if (!key) continue;
    const next = t(key, undefined, loc);
    if (node.getAttribute?.('aria-label') !== next) node.setAttribute?.('aria-label', next);
  }
  for (const node of root.querySelectorAll('[data-i18n-aria-desc]')) {
    const key = node.getAttribute?.('data-i18n-aria-desc');
    if (!key) continue;
    const next = t(key, undefined, loc);
    if (node.getAttribute?.('aria-description') !== next) node.setAttribute?.('aria-description', next);
  }
  for (const node of root.querySelectorAll('[data-i18n-span]')) {
    const key = node.getAttribute?.('data-i18n-span');
    const span = key ? node.querySelector?.('span:not([id])') : null;
    if (!span) continue;
    const next = t(key, undefined, loc);
    if (span.textContent !== next) span.textContent = next;
  }
}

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

function joinSentences(parts) {
  return parts.filter(Boolean).join(getLocale() === 'zh-CN' ? '' : ' ');
}

function isConnectInterruptedError(error, code) {
  if (code === 'CONNECT_INTERRUPTED' || code === 'PAIRING_DISCONNECTED') return true;
  return translateKnownMessage(error) === t('ui.error.connectInterrupted');
}

export function createUI(actions) {
  const video = $('remote-video');
  const resolution = $('resolution');
  const resKey = 'uni-remote.resolution';
  const presets = ['1920x1080', '2560x1600', '3520x1980', '3840x2160'];
  const resolutionValues = new Set(['native-high', 'native-low', ...presets]);
  let preferResolution = 'native-high', resolutionKey;
  try {
    const saved = window.localStorage.getItem(resKey);
    if (resolutionValues.has(saved)) preferResolution = saved;
  } catch { /* Keep the window default when storage is unavailable. */ }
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
  const swapCtrlMeta = $('swap-ctrl-meta');
  const swapCtrlMetaKey = 'uni-remote.swapCtrlMeta';
  let preferSwapCtrlMeta = false;
  try { preferSwapCtrlMeta = window.localStorage.getItem(swapCtrlMetaKey) === '1'; }
  catch { /* Storage may be unavailable. Keep the default for this window. */ }
  if (swapCtrlMeta) swapCtrlMeta.checked = preferSwapCtrlMeta;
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
  const langSelect = $('lang-mode');
  const localeKey = 'uni-remote.locale';
  let localeMode = 'system';
  try { localeMode = normalizePreference(window.localStorage.getItem(localeKey)); }
  catch { /* Storage may be unavailable. Keep the default for this window. */ }
  let lastServerLocale;
  let appliedDomLocale = null;
  let uiReady = false;
  let lastStats;
  let permsPopoverOpen = false;
  let permsInlineMode = false;
  let advancedPopoverOpen = false;
  let state, toastTimer, hdrNoticeTimer, refreshTimer, loginTimer, pendingDial;
  let inlineIssue = null;
  let toastInViewer = false, addressToast = false;
  let hdrNoticeKey = '', hdrNoticeDismissedKey = '', uacNoticeOpen = false;
  let addressesKey, devicesKey, trustKey, sessionKey;
  let firstOptionsKey, authorizedOptionsKey;
  let pointerImage;
  let displayOwner, displayKey, displayChoices=[];
  const viewerOnly=()=>state?.viewerProfile===true;

  // A beacon is only a hint. The main process checks both trust records
  // against the actual TLS connection, including for manually typed IPs.
  function connectionBlock(host,port,source) {
    if (!viewerOnly()) return '';
    const matches=(state.devices || []).filter(d=>d.host===host && d.port===port);
    if (matches.length>1) return 'conflict';
    if (!state.trusted?.length) return 'unpaired';
    if (!matches.length) return source ? 'offline' : '';
    const id=matches[0].id;
    if (source && source.id!==id) return 'changed';
    return typeof id==='string' && /^[0-9a-f]{64}$/.test(id) &&
      state.trusted.some(peer=>peer.id===id) ? '' : 'unpaired';
  }

  function blockLabel(code) {
    if (code === 'conflict') return t('ui.block.conflict');
    if (code === 'unpaired') return t('ui.block.unpaired');
    if (code === 'offline') return t('ui.block.offline');
    if (code === 'changed') return t('ui.block.changed');
    return '';
  }

  // Only the negotiated desktop stream can supply the cursor. Use the
  // same image bounds as input and preserve local drag feedback under capture.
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
  const cursorCache=createCursorCache();
  let cursorGen=0,cursorCss='default',lastPointerInImage=false,appliedCss;
  let uacPaused=false;
  const localPointer=()=>pointerImage?.cursorMode==='local';
  function applyCursor() {
    const active=localPointer() && !uacPaused && lastPointerInImage && !document.hidden && document.hasFocus() && !video.inert;
    const css=active ? cursorCss : undefined;
    if (css===appliedCss) return;
    appliedCss=css;
    video.classList.toggle('synced-pointer',active);
    if (active) video.style?.setProperty('--remote-cursor',css);
    else video.style?.removeProperty('--remote-cursor');
  }
  function setCursor(cursor) {
    if (!localPointer() || !cursor || typeof cursor.visible!=='boolean') return;
    if (!cursor.visible || isStandardCursor(cursor.std)) {
      ++cursorGen;
      cursorCss=cursor.visible ? cursor.std : 'none';
      applyCursor();
      return;
    }
    const {id,png,hx,hy,scale}=cursor;
    if (!id) return;
    if (!png) {
      const entry=cursorCache.get(id);
      if (!entry) return;
      entry.gen=++cursorGen;
      if (entry.ready) {
        cursorCss=entry.css;
        applyCursor();
      }
      return;
    }
    const url='data:image/png;base64,'+png;
    const source=scale===1 ? `url("${url}")` : `image-set(url("${url}") ${scale}x)`;
    const img=new Image();
    const entry={img,css:`${source} ${hx} ${hy}, default`,gen:++cursorGen,ready:false};
    // Insert in wire order, including pending images, to mirror the host LRU.
    cursorCache.set(id,entry);
    img.onload=()=>{
      entry.ready=true;
      if (entry.gen!==cursorGen) return;
      cursorCss=entry.css;
      applyCursor();
    };
    img.onerror=()=>{
      entry.ready=true;
      entry.css='default';
      if (entry.gen!==cursorGen) return;
      cursorCss='default';
      applyCursor();
    };
    img.src=url;
  }
  function showCursor() {
    lastPointerInImage=false;
    applyCursor();
    video.classList.remove('remote-pointer');
  }
  const captured=e=>localPointer() && video.hasPointerCapture?.(e.pointerId);
  function updateCursor(event) {
    if (!pointerImage) return;
    const inside=!uacPaused && !video.inert && !document.hidden && document.hasFocus() &&
      (localPointer() || document.activeElement===video) &&
      mapPoint(getVideoRect(),pointerImage.width,pointerImage.height,event.clientX,event.clientY,
        {fullscreen:state.fullscreen===true,dpr:window.devicePixelRatio,
          clamp:event.type!=='lostpointercapture' && captured(event)});
    if (localPointer()) {
      lastPointerInImage=!!inside;
      applyCursor();
    } else video.classList.toggle('remote-pointer',!!inside);
  }
  for (const type of ['pointerenter','pointermove','pointerdown']) video.addEventListener(type,updateCursor);
  video.addEventListener('pointerleave',e=>{if (!captured(e)) showCursor();});
  video.addEventListener('lostpointercapture',e=>{if (localPointer()) updateCursor(e);});
  video.addEventListener('pointercancel',showCursor);
  video.addEventListener('blur',()=>{if (!localPointer()) showCursor();});
  $('stage').querySelector?.('.bar')?.addEventListener('pointerenter',showCursor);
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
    const key=JSON.stringify([getLocale(),owner,choices.map(m=>[m.code,label(m)])]);
    if (key!==displayKey) {
      const prior=owner===displayOwner && selectedDisplay();
      select.replaceChildren(
        new Option(t('ui.session.loginDisplayKeep',{spec:label(request)}),''),
        ...choices.map(m=>new Option(t('ui.session.loginDisplayReuse',{spec:label(m)}),String(m.code)))
      );
      select.value=prior && choices.some(m=>m.code===prior.code && label(m)===label(prior)) ? String(prior.code) : '';
      displayOwner=owner;
      displayKey=key;
      displayChoices=choices;
    }
    select.disabled=$('open-login').disabled;
  }

  // The current host shows elapsed time. Continue honoring an explicit
  // deadline from a legacy session snapshot, but never generate one here.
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
      if (deadline===undefined && Number.isSafeInteger(session.loginStartedMs)) {
        const seconds=Math.max(0,Math.floor((Date.now()-session.loginStartedMs)/1000));
        target.classList.remove('urgent');
        target.textContent=t('ui.loginTimer.elapsed',{mm:String(Math.floor(seconds/60)).padStart(2,'0'),
          ss:String(seconds%60).padStart(2,'0')});
        loginTimer=setTimeout(tick,1000);
        return;
      }
      const remaining = Number.isSafeInteger(deadline) ? deadline - Date.now() : NaN;
      if (!Number.isFinite(remaining) || deadline<=0 || remaining>120000) {
        target.classList.remove('urgent');
        target.textContent = t('ui.loginTimer.unavailable');
        if (state.platform==='win32') disableLogin();
        return;
      }
      const seconds = Math.max(0, Math.ceil(remaining/1000));
      target.classList.toggle('urgent', seconds<=15);
      if (!seconds) {
        target.textContent = t('ui.loginTimer.expired');
        disableLogin();
        return;
      }
      const pad = value => String(value).padStart(2,'0');
      target.textContent = t('ui.loginTimer.remaining', {
        mm: pad(Math.floor(seconds/60)),
        ss: pad(seconds%60)
      });
      loginTimer = setTimeout(tick, remaining - (seconds-1)*1000 + 5);
    }
    function disableLogin() {
      $('open-login').disabled = true;
      $('confirm-login-surface').disabled = true;
      $('login-display-choice').disabled = true;
      if (state.platform==='win32') {
        video.inert=true;
        $('login-control-on').hidden=true;
      }
    }
    tick();
  }

  const messageText=text=>String(text || '').replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 300);
  function notify(text, {fromAddress=false}={}) {
    // Clipboard completion may arrive after the user has already connected.
    if (fromAddress && state?.platform === 'win32' && (state.session || viewerOnly())) return;
    clearTimeout(toastTimer);
    addressToast = fromAddress;
    const restoreFocus = !text && toastInViewer && document.activeElement === $('dismiss');
    $('notice').textContent = messageText(text);
    $('toast').hidden = !text;
    if (toastInViewer) notifyNoticeToggle();
    if (restoreFocus && !video.inert) video.focus({preventScroll:true});
    if (text) toastTimer = setTimeout(() => notify(''), 6500);
  }

  function placeToast(inViewer) {
    if (toastInViewer === inViewer) return;
    toastInViewer = inViewer;
    // A native child HWND paints above Chromium. Keep live errors in the
    // same visible, clickable area as the other top-of-video notices.
    const target = inViewer ? $('stage').querySelector?.('.stage-top') : document.body;
    target?.append?.($('toast'));
  }

  function notifyNoticeToggle() {
    if (typeof actions?.onNoticeToggle === 'function') actions.onNoticeToggle();
    else actions?.onHdrNoticeToggle?.();
  }

  function resolveHdrNotice(s) {
    if (!s) return { code: '', raw: '', text: '' };
    const code = typeof s.hdrNoticeCode === 'string' ? s.hdrNoticeCode : '';
    const raw = typeof s.hdrNotice === 'string' ? s.hdrNotice : '';
    if (code === 'mac-virtual') return { code, raw, text: t('ui.stage.hdrFallbackMacVirtual') };
    if (code === 'host-sdr') return { code, raw, text: t('ui.stage.hdrFallbackHostSdr') };
    if (!raw) return { code: '', raw: '', text: '' };
    return { code: '', raw, text: translateKnownMessage(raw) };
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
      catch { if (!silentPersist) notify(t('ui.storage.themeFailed')); }
    }
    if (notifyMain) {
      try {
        const result = actions?.setTheme?.(next);
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } catch { /* Keep the local theme active even if main-process IPC fails. */ }
    }
  }

  function applyLocale(mode, {persist = false, notifyMain = false, silentPersist = false, rerender = true} = {}) {
    const nextPref = normalizePreference(mode);
    localeMode = nextPref;
    if (langSelect) langSelect.value = nextPref;
    const resolved = resolveLocale(nextPref, detectRendererSystemLocale(state));
    const localeChanged = resolved !== getLocale();
    const domChanged = resolved !== appliedDomLocale;
    if (localeChanged) setLocale(resolved);
    if (localeChanged || domChanged) {
      appliedDomLocale = resolved;
      addressesKey = devicesKey = trustKey = firstOptionsKey = displayKey = resolutionKey = undefined;
      applyTranslations(document, resolved);
      if (inlineIssue) renderConnectionError();
      if (rerender) {
        renderResolutionOptions(state?.controllerDisplay);
        updateFrameLimit();
        if (state) {
          renderHome(state);
          renderSession(state.session);
        }
      }
      if (uiReady) stats(lastStats);
    }
    if (persist) {
      try { window.localStorage.setItem(localeKey, nextPref); }
      catch { if (!silentPersist) notify(t('ui.storage.localeFailed')); }
    }
    if (notifyMain) {
      try {
        const result = actions?.setLocale?.(nextPref);
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } catch { /* Keep the local locale active even if main-process IPC fails. */ }
    }
    if (localeChanged && uiReady) {
      try { actions?.onLocaleChange?.(resolved); }
      catch { /* Keep renderer responsive even if a listener fails. */ }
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
    if (state && (!hasNativeViewer(state) || state.session)) advancedPopoverOpen = false;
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
    const slots = encoderSlots && !encoderSlots.disabled && encoderSlots.value === '1'
      ? t('ui.advanced.slots1Short')
      : t('ui.advanced.slots2Short');
    const parts = [slots];
    if (!latestFrame.disabled && latestFrame.checked) parts.push(t('ui.advanced.latestShort'));
    if (state?.nativeAudio === true && audioStream && !audioStream.checked) parts.push(t('ui.advanced.mutedShort'));
    if (state?.nativeHdr === true && hdrStream && !hdrStream.disabled && hdrStream.checked) parts.push(t('ui.advanced.hdrShort'));
    summary.textContent = parts.join(' · ');
  }

  function issueText(issue) {
    if (!issue) return '';
    if (issue.key) return t(issue.key);
    const text = translateKnownMessage(issue.raw);
    if (!issue.awakeHint) return text;
    const sep = getLocale() === 'zh-CN' ? '' : /[.!?]$/.test(text) ? ' ' : '. ';
    const key = state?.platform!=='win32' ? 'ui.error.connectAwakeHint'
      : windowsLoginAvailable(state) ? 'ui.error.connectAwakeWinLoginHint' : 'ui.error.connectAwakeWinHint';
    return text + sep + t(key);
  }

  // Refresh the message alone on a locale change. Repeating validation here
  // would move focus away from the selector and cancel an in-flight dial.
  function renderConnectionError() {
    const text = messageText((state && viewerIssue(state)) || issueText(inlineIssue));
    const field = $('connect-error');
    if (field.textContent !== text) field.textContent = text;
  }

  function connectionError(issue = null) {
    pendingDial=undefined;
    inlineIssue = issue;
    if (issue) notify('');
    renderConnectionError();
    $('host').setAttribute('aria-invalid',String(issue?.invalid === true));
    if (issue?.invalid) $('host').focus();
  }

  async function call(action, ...args) {
    if (viewerOnly() && !['connect','flash','refresh','stop','fullscreen','openLogin','wakeDisplay','confirmLoginSurface','setAudio'].includes(action)) return;
    // While a peer controls this machine, keep account, trust and access controls inert.
    if (state?.session && !['stop','approve','openLogin','wakeDisplay','confirmLoginSurface','fullscreen','setAudio'].includes(action)) return;
    if ((action==='connect' || action==='flash') && !canStartViewer(state)) return connectionError();
    let attempt;
    if (action==='connect') {
      connectionError();
      pendingDial=attempt={};
    }
    try {
      await actions[action](...args);
    } catch (err) {
      if (attempt) {
        if (pendingDial===attempt) connectionError({key:'ui.error.connectFailed'});
        return;
      }
      notify(err?.message ? translateKnownMessage(err.message) : t('ui.error.actionFailed'));
    }
  }

  function updateFrameLimit() {
    const native = hasNativeViewer(state);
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

  function renderResolutionOptions(controllerDisplay) {
    const {low, high} = controllerDisplay || {};
    const key = JSON.stringify([low, high]);
    if (key === resolutionKey) return;
    resolutionKey = key;
    const groups = [];
    if (high) {
      const native = document.createElement('optgroup');
      native.label = t('ui.quality.nativeGroup');
      if (low) native.append(new Option(t('ui.quality.nativeLow', low), 'native-low'));
      native.append(new Option(t(low ? 'ui.quality.nativeHigh' : 'ui.quality.nativeSingle', high), 'native-high'));
      groups.push(native);
    }
    const standard = document.createElement('optgroup');
    standard.label = t('ui.quality.presetGroup');
    for (const value of presets) {
      const option = new Option(value.replace('x', ' × '), value);
      if (value === '3520x1980') option.id = 'res-near4k';
      if (value === '3840x2160') option.id = 'res-4k';
      standard.append(option);
    }
    resolution.replaceChildren(...groups, standard);
    // A temporary fallback must never overwrite the preferred tier.
    resolution.value = presets.includes(preferResolution) ? preferResolution :
      !high ? '2560x1600' : preferResolution === 'native-low' && low ? 'native-low' : 'native-high';
  }

  function quality() {
    const value = resolution.value;
    const display = state?.controllerDisplay;
    const size = value === 'native-low' ? display?.low || display?.high : display?.high;
    const [width, height] = presets.includes(value) ? value.split('x').map(Number) :
      size ? [size.width, size.height] : [2560, 1600];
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
    if (!canStartViewer(state)) return connectionError();
    const match = $('host').value.trim().match(/^(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{1,5}))?$/);
    const port = Number(match?.[2] || state?.port);
    if (!match || match[1].split('.').some(x => Number(x) > 255 || String(Number(x)) !== x) ||
        !Number.isInteger(port) || port < 1024 || port > 65535) {
      return connectionError({key:'ui.error.invalidIpv4',invalid:true});
    }
    if (state?.addresses?.includes(match[1])) {
      return connectionError({key:'ui.error.selfAddress',invalid:true});
    }
    const blocked=connectionBlock(match[1],port);
    if (blocked) {
      return connectionError({key:blocked==='conflict' ? 'ui.error.addressConflict' : 'ui.error.notInTrustList',invalid:true});
    }
    call('connect', match[1], port, quality());
  }

  function addressRow(ip, port) {
    const address = ip + ':' + port;
    const btn = el('button', 'address');
    btn.type = 'button';
    btn.title = t('ui.address.copyTitle', { address });
    btn.setAttribute('aria-label', btn.title);
    btn.append(el('span', 'truncate', address), icon('copy'));
    btn.onclick = async () => {
      if (state.session || viewerOnly()) return;
      try {
        await navigator.clipboard.writeText(address);
        notify(t('ui.address.copied'), {fromAddress:true});
      } catch {
        notify(t('ui.address.copyUnavailable', { address }), {fromAddress:true});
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
      (trustedList ? t('ui.device.identity', { id: device.id.slice(0, 12) }) : device.host));
    if (trustedList) detail.title = device.id;
    desc.append(name, detail);
    wrap.append(glyph, desc);
    if (trustedList && device.viewerOnly === true) {
      const badge = el('span', 'viewer-only', t('ui.device.viewerOnly'));
      badge.title = t('ui.device.viewerOnlyHint');
      wrap.append(badge);
    }
    if (trustedList && viewerOnly()) return wrap;
    const blocked=!trustedList && connectionBlock(device.host,device.port,device);
    if (blocked) {
      wrap.append(el('span', 'unpaired', blockLabel(blocked)));
      return wrap;
    }
    const btn = el('button', '', trustedList ? t('ui.device.revokeTrust') : t('ui.action.connect'));
    btn.type = 'button';
    if (trustedList) {
      btn.onclick = () => call('forget', device.id);
    } else {
      btn.disabled = !canStartViewer(state);
      if (btn.disabled) btn.setAttribute('aria-describedby', 'connect-error');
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
    if (probe.status==='stale') return t('ui.preLogin.stale');
    if (probe.status!=='current') return t('ui.preLogin.unverified');
    if (!probe.available || !probe.console || probe.loginDone)
      return t('ui.preLogin.noWindow');
    const items=[
      [t('ui.preLogin.itemDisplay'),'display'],
      [t('ui.preLogin.itemScreen'),'screen'],
      [t('ui.preLogin.itemAccessibility'),'accessibility'],
      [t('ui.preLogin.itemCanPost'),'canPost']
    ];
    const missing=items.filter(([,key])=>probe[key]!==true).map(([label])=>label);
    return missing.length
      ? t('ui.preLogin.missing', { items: missing.join(t('ui.preLogin.listSep')) })
      : t('ui.preLogin.passed');
  }

  function selectedController() {
    const entry=state?.firstLogin;
    if (viewerOnly() || state?.platform!=='darwin' || state.session || entry?.installed!==true ||
        entry.enabled!==true || entry.busy || entry.eligible!==true) return;
    const granted=entry.enabledPeers??[entry.enabledPeer];
    return state.trusted?.find(peer=>trustedController(peer) && !granted.includes(peer.id) && peer.id===$('first-login-peer').value);
  }

  function renderFirstLogin(s) {
    const entry=!viewerOnly() && s.platform==='darwin' && s.standardProfile!==false && s.firstLogin;
    const on=entry?.installed===true && entry.enabled===true;
    const assigned=typeof entry?.enabledPeer==='string' && entry.enabledPeer.length>0;
    const visible=!!entry && typeof entry==='object';
    const blocked=!visible || !!s.session || !!entry.busy;
    $('first-login-row').hidden=!visible;
    $('first-login-row').setAttribute('aria-busy',String(!!entry?.busy));
    $('first-login-mode').disabled=blocked || (!on && entry.canEnable!==true);
    $('first-login-mode').setAttribute('aria-checked',String(on));
    $('first-login-hint').textContent=t(on?'ui.trust.firstLoginOn':'ui.trust.firstLoginHint');
    $('first-login-remove').hidden=on || entry?.canRemove!==true;
    $('first-login-remove').disabled=blocked || $('first-login-remove').hidden;
    const peers=visible ? (s.trusted || []).filter(trustedController) : [];
    const granted=assigned ? (entry.enabledPeers??[entry.enabledPeer]) : [];
    const labels=granted.map(id=>{
      const owner=peers.find(peer=>peer.id===id);
      return (owner?.name || t('ui.trust.firstLoginOwnerMissing'))+' · '+id.slice(0,12);
    });
    const multiple=granted.length>1;
    $('first-login-assigned').hidden=!assigned;
    $('first-login-name').hidden=!assigned || multiple;
    $('first-login-name').textContent=$('first-login-name').title=assigned ? labels[0] : '';
    $('first-login-authorized-choice').hidden=!multiple;
    const authorized=$('first-login-authorized');
    const authorizedKey=JSON.stringify([getLocale(),granted,labels]);
    if (authorizedKey!==authorizedOptionsKey) {
      authorizedOptionsKey=authorizedKey;
      const prior=authorized.value;
      authorized.replaceChildren(...(multiple?granted.map((id,i)=>new Option(labels[i],id)):[]));
      if (multiple) authorized.value=granted.includes(prior) ? prior : granted[0];
    }
    authorized.disabled=!multiple || blocked;
    $('first-login-revoke').hidden=!assigned;
    $('first-login-revoke').disabled=!assigned || blocked;
    const choices=peers.filter(peer=>!granted.includes(peer.id));
    $('first-login-choice').hidden=$('first-login-grant').hidden=!on || (assigned && !choices.length);
    const select=$('first-login-peer');
    const key=JSON.stringify([getLocale(),choices.map(peer=>[peer.id,peer.name])]);
    if (key!==firstOptionsKey) {
      firstOptionsKey=key;
      select.replaceChildren(new Option(choices.length ? t('ui.trust.firstLoginSelectMac') : t('ui.trust.firstLoginNeedMac'),''),
        ...choices.map(peer=>new Option(peer.name+' · '+peer.id.slice(0,12),peer.id)));
    }
    select.disabled=!on || !choices.length || entry?.eligible!==true || blocked;
    if (select.disabled) select.value='';
    $('first-login-grant').disabled=!selectedController();
    const message=visible ? translateKnownMessage(entry.message || '') : '';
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
    const errText = messageText(translateKnownMessage(ws?.error || ws?.hostError || ''));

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
            ? t('ui.winMode.serviceNotice')
            : t('ui.winMode.userNotice');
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
            ? t('ui.trust.winServiceModeService')
            : t('ui.trust.winServiceModeUser');
        }
        const statusEl = $('win-service-status');
        if (statusEl) {
          statusEl.textContent = busy ? t('ui.trust.winServiceStatusBusy')
            : !ws || !supported ? t('ui.trust.winServiceStatusUnavailable')
            : inService || running ? t('ui.trust.winServiceStatusRunning')
            : installed ? t('ui.trust.winServiceStatusStopped') : t('ui.trust.winServiceStatusNotInstalled');
          statusEl.classList?.toggle?.('online', !busy && supported && (inService || running));
          statusEl.classList?.toggle?.('busy', busy);
        }
        const disabled = !supported || busy || Boolean(s.session);
        const enableBtn = $('win-service-enable');
        if (enableBtn) {
          enableBtn.hidden = inService;
          enableBtn.disabled = disabled;
          enableBtn.textContent = busy ? t('ui.trust.winServiceStatusBusy') : t('ui.trust.winServiceEnable');
        }
        const stopBtn = $('win-service-stop');
        if (stopBtn) {
          stopBtn.hidden = !inService;
          stopBtn.disabled = disabled;
          stopBtn.textContent = busy ? t('ui.trust.winServiceStatusBusy') : t('ui.trust.winServiceStop');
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
          const statusMsg = busy ? t('ui.trust.winServiceBusyMsg') : '';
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

  function renderHome(s) {
    const nativeReady=hasNativeViewer(s);
    const canDial=canStartViewer(s);
    const lab=nativeReady && s.flashAvailable===true && !s.enabled && !!s.reviewTarget;
    $('flash-lab').hidden=!lab;
    $('flash-start').disabled=!lab || !canDial || !!s.session;
    $('flash-peer').textContent=lab?s.reviewTarget:'';
    const fullscreen=s.fullscreen===true;
    document.body?.classList?.toggle?.('platform-darwin', s.platform === 'darwin');
    document.body?.classList?.toggle?.('platform-win32', s.platform === 'win32');
    document.body?.classList?.toggle?.('is-fullscreen', fullscreen);
    const perfToggle = $('perf-toggle');
    if (s.platform === 'win32' && (!perfToggle.title || perfToggle.title === t('ui.stage.perfToggleTitle'))) {
      perfToggle.title = t('ui.stage.winPerfToggleTitle');
    }
    $('home-exit-fullscreen').hidden=!fullscreen || !!s.session;
    $('fullscreen-icon').setAttribute('href',fullscreen?'#i-contract':'#i-expand');
    const label=fullscreen ? t('ui.topbar.exitFullscreen') : t('ui.topbar.enterFullscreen');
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
    $('connect').disabled=!canDial || (readonly && !trusted.length);
    $('connect').setAttribute('aria-busy',String(s.viewerPending===true));
    renderConnectionError();
    $('viewer-profile').hidden=!readonly;
    $('addresses').hidden=$('access').hidden=readonly;
    $('trust-hint').hidden=readonly;
    $('trust-readonly').hidden=!readonly;
    const hasAddress = addresses.length > 0;
    const status=restricted ? t('ui.lan.restricted') : hasAddress ? t('ui.lan.online') : t('ui.lan.offline');
    if ($('lan-status').textContent!==status) $('lan-status').textContent=status;
    $('lan').classList.toggle('online', hasAddress && !restricted);
    $('lan').classList.toggle('restricted', restricted);
    const key = readonly ? 'hidden' : JSON.stringify([getLocale(), addresses, s.port]);
    if (addressesKey !== key) {
      addressesKey = key;
      $('addresses').replaceChildren(...(readonly ? [] : hasAddress ? addresses.map(ip => addressRow(ip, s.port)) :
        [el('p', '', t('ui.address.none'))]));
    }
    $('allow').disabled = readonly;
    $('allow').setAttribute('aria-checked', String(!readonly && Boolean(s.enabled)));
    const item = !readonly && s.platform==='darwin' && s.loginItem;
    const first=renderFirstLogin(s);
    const winServiceVisible = renderWinService(s, readonly);
    $('manage-label').textContent = $('trust-title').textContent = readonly ? t('ui.topbar.rememberedDevices') :
      winServiceVisible ? t('ui.topbar.trustAndService') :
      item || first ? t('ui.topbar.trustAndStartup') : t('ui.topbar.trustManage');
    $('login-item-row').hidden = !item;
    $('login-item').disabled = !!s.session || !!s.firstLogin?.busy || item?.available!==true;
    $('login-item').setAttribute('aria-checked', String(item?.enabled===true));
    const message = translateKnownMessage(item?.message || '');
    if ($('login-item-state').textContent!==message) $('login-item-state').textContent = message;
    const readiness=item ? describePreLogin(s.preLogin) : '';
    $('startup-probe').hidden=!readiness;
    $('startup-probe').textContent=readiness;
    $('display-mode-row').hidden = !nativeReady;
    const swapChoice = $('swap-ctrl-meta-choice');
    if (swapChoice) swapChoice.hidden = !nativeReady || s.platform !== 'win32';
    if (swapCtrlMeta) {
      swapCtrlMeta.disabled = !nativeReady || s.platform !== 'win32' || !!s.session;
      swapCtrlMeta.checked = preferSwapCtrlMeta;
    }
    const audioChoice = $('audio-stream-choice');
    if (audioChoice) audioChoice.hidden = !nativeReady || s.nativeAudio !== true;
    const hdrChoice = $('hdr-stream-choice');
    if (hdrChoice) hdrChoice.hidden = !nativeReady || s.nativeHdr !== true;
    syncAdvancedPanel();
    const postingDenied=s.platform==='darwin' && s.permissions?.input && s.canPost===false;
    const screenMissing=s.platform==='darwin' && !s.permissions?.screen;
    const inputMissing=s.platform==='darwin' && (!s.permissions?.input || postingDenied);
    const missingCount=(screenMissing ? 1 : 0) + (inputMissing ? 1 : 0);
    const missing=missingCount > 0;
    $('access-hint').textContent = !s.enabled ? t('ui.permissions.hintOff') : missing
      ? t('ui.permissions.hintMissing') : t('ui.permissions.hintReady');
    $('permission-tip').hidden=readonly || !(s.enabled && missing);
    $('permission-tip').textContent=postingDenied
      ? t('ui.permissions.tipPostingDenied') : t('ui.permissions.tipDefault');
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
      permsTriggerLabel.textContent = missingCount > 0
        ? t('ui.topbar.permissionsNeeded', { count: missingCount })
        : t('ui.topbar.permissions');
    }
    syncPermissionsPanel();
    for (const kind of ['screen', 'input']) {
      const btn = $('permit-' + kind);
      const blocked = kind==='input' && postingDenied;
      const granted = !!s.permissions?.[kind] && !blocked;
      btn.disabled = readonly || granted;
      btn.querySelector('.grant span').textContent = granted ? t('ui.permissions.granted')
        : blocked ? t('ui.permissions.check') : t('ui.permissions.grant');
      btn.querySelector('.grant use').setAttribute('href', granted ? '#i-check' : '#i-north');
    }
    $('device-count').textContent = devices.length;
    $('empty').hidden = devices.length > 0;
    $('devices').hidden = !devices.length;
    $('empty').classList.toggle('restricted', restricted);
    $('empty-title').textContent = restricted ? t('ui.empty.restrictedTitle') :
      hasAddress ? t('ui.empty.searchingTitle') : t('ui.empty.offlineTitle');
    $('empty-desc').textContent = restricted ? t('ui.empty.restrictedDesc') :
      hasAddress ? t('ui.empty.searchingDesc') : t('ui.empty.offlineDesc');
    const newDevices = JSON.stringify([getLocale(), canDial, ...(readonly ? [devices,trusted.map(peer=>peer.id)] : [devices])]);
    if (devicesKey !== newDevices) {
      devicesKey = newDevices;
      $('devices').replaceChildren(...devices.map(device => row(device, false)));
    }
    const newTrust = JSON.stringify([getLocale(), readonly, trusted]);
    if (trustKey !== newTrust) {
      trustKey = newTrust;
      $('trust-count').textContent = trusted.length;
      $('trusted').replaceChildren(...(trusted.length ? trusted.map(device => row(device, true)) :
        [el('p', '', readonly ? t('ui.trust.emptyReadonly') : t('ui.trust.empty'))]));
    }
  }

  function stats(data = {}) {
    lastStats = data;
    const {width, height, presentFps, mbps, rtt, frameAgeMs, transport} = data || {};
    const format = (v, decimals = 0) => Number.isFinite(v) ? v.toFixed(decimals) : '—';
    const backend = transport === 'd3d11' ? 'D3D11'
      : transport === 'metal' ? 'Metal'
      : state?.platform === 'win32' ? 'D3D11' : 'Metal';
    $('size-stat').textContent = width && height ? width + ' × ' + height : '—';
    $('fps-stat').textContent = format(presentFps) + ' FPS';
    $('fps-stat').title = backend === 'D3D11' ? t('ui.stage.statD3dFpsTitle') : t('ui.stage.statFpsTitle', { backend });
    $('age-stat').textContent = Number.isFinite(frameAgeMs)
      ? t('ui.stage.statAgeValue', { ms: format(frameAgeMs) })
      : t('ui.stage.statAgeEmpty');
    $('age-stat').title = backend === 'D3D11' ? t('ui.stage.statD3dAgeTitle') : t('ui.stage.statAgeTitle', { backend });
    $('rate-stat').textContent = format(mbps, 1) + ' Mbps';
    $('rtt-stat').textContent = 'RTT ' + format(rtt, rtt < 10 ? 1 : 0) + ' ms';
    $('loss-stat').textContent = backend;
    $('loss-stat').title = t('ui.stage.statLossTitle');
  }

  function renderSession(s) {
    const viewer = s?.role === 'viewer';
    const authentication = s?.authentication === true;
    const unsupportedLogin = viewer && authentication && state.platform === 'win32' && !canViewLogin(state);
    const streaming = s?.phase === 'streaming' && !unsupportedLogin;
    const watching = viewer && streaming;
    // The native layer stays mounted during in-place unlock. A legacy
    // replacement or redial has no live layer and uses the waiting panel.
    const switching = viewer && state.platform==='darwin' && s.peer?.platform==='darwin' &&
      (s.phase==='handoff' || s.phase==='negotiating') &&
      (s.desktopTransition==='verifying' || s.desktopTransition==='opening');
    const inStage = watching || switching;
    const first = authentication && s.firstLogin===true;
    const known = authentication && s.peer?.id && state.trusted?.find(device => device.id === s.peer.id);
    const login = viewer && authentication && !unsupportedLogin && s.phase === 'login' && !!known;
    const blocked=viewerOnly() && !authentication && (s?.phase==='pairing' || s?.phase==='waiting');
    const pairing = !authentication && !blocked && s?.phase === 'pairing';
    const virtual = !authentication && Boolean(s?.video?.virtual);
    const key = s ? [s.id, s.phase, authentication, login, first, blocked].join(':') : '';
    const changed = key !== sessionKey;
    sessionKey = key;
    const uacBlocked = watching && !authentication && !s.trial && s.hostDesktopState === 'uacBlocked';
    // Pause cursor display without making the video inert and losing keyboard focus.
    uacPaused = uacBlocked;
    const image=watching && !authentication && !s.trial && state.nativeVideo===true &&
      (!uacBlocked || s.video?.cursorMode==='local') &&
      ['local','remote'].includes(s.video?.cursorMode) ? s.video : null;
    const resetCursor=changed || image?.cursorMode!==pointerImage?.cursorMode;
    if (resetCursor) {
      ++cursorGen;
      cursorCache.clear();
      cursorCss='default';
    }
    if (resetCursor || uacBlocked || !image || image.width!==pointerImage?.width || image.height!==pointerImage?.height) {
      invalidateVideoRect();
      showCursor();
    }
    pointerImage=image;
    if (s && $('trust').open) $('trust').close();
    if (s && state.platform === 'win32' && addressToast) notify('');
    placeToast(watching && state.platform === 'win32');
    $('home').inert = !!s;
    $('overlay').hidden = !s || inStage || (authentication && !viewer);
    $('stage').hidden = !inStage;
    $('stage').classList.toggle('authentication', authentication || switching);
    const transition=$('desktop-transition');
    const keepPicture=switching && s.keepPicture===true;
    transition.hidden=!switching || keepPicture;
    const nextLabel=switching ? t(s.desktopTransition==='opening' ? 'ui.stage.openingDesktop' : 'ui.stage.verifyingLogin') : '';
    if (transition.textContent!==nextLabel) transition.textContent=nextLabel;
    const windowsSource=authentication && s.peer?.platform==='win32' && s.windowsLock===true;
    const notice = first && viewer && s.systemNotice===true;
    const loginKind = first ? t('ui.stage.loginKindFirst') : t(windowsSource?'ui.stage.loginKindWindows':'ui.stage.loginKindSystem');
    $('login-kind').textContent = loginKind;
    $('stage').setAttribute('aria-label', authentication ? loginKind : t('ui.stage.remoteDesktop'));
    video.setAttribute('aria-label', authentication ? t('ui.stage.videoLoginAria') : t('ui.stage.videoAria'));
    $('session-metrics').hidden = authentication || switching;
    $('perf-toggle').hidden = authentication || switching;
    $('perf-toggle').disabled = authentication || switching;
    $('perf-hud').inert = authentication || switching;
    $('viewer-login').hidden = !(inStage && authentication);
    const loginStream = watching && authentication && !!known && state.nativeVideo===true;
    const control = loginStream && s.loginControl===true;
    const preview = loginStream && !control;
    $('login-input-hint').textContent=t(notice?'ui.stage.noticeHint':'ui.stage.loginInputHint');
    $('login-control-on').textContent=keepPicture?nextLabel:t(notice?'ui.stage.noticeControl':'ui.stage.loginControlOn');
    $('login-input-hint').hidden = !preview;
    $('confirm-login-surface').hidden = !preview;
    $('confirm-login-surface').disabled = !preview;
    $('login-control-on').hidden = !control && !keepPicture;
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
      const audioLabel=audioMuted ? t('ui.stage.unmute') : t('ui.stage.mute');
      audioBtn.title=audioLabel;
      audioBtn.setAttribute('aria-label',audioLabel);
    }
    if (audioIcon) audioIcon.setAttribute('href',audioMuted ? '#i-volume-off' : '#i-volume');
    $('flash-progress').hidden=!trial;
    $('flash-progress').textContent=!trial ? '' : trial.paused
      ? t('ui.flash.paused')
      : [
          trial.trial+'/'+trial.total,
          ['', t('ui.flash.phaseText'), t('ui.flash.phaseDrag'), t('ui.flash.phaseScroll'), t('ui.flash.phaseMotion')][trial.phase],
          t('ui.flash.fpsTier', { fps: trial.fps })
        ].join(' · ');
    video.inert = switching || unsupportedLogin || !!trial || (watching && authentication && !control);
    $('viewer-virtual').hidden = !(watching && virtual);
    const viewerHdrBadge = $('viewer-hdr');
    if (viewerHdrBadge) {
      viewerHdrBadge.hidden = !(watching && !authentication && !trial && s?.video?.hdr === true);
      const sdrOutput = !viewerHdrBadge.hidden && state.nativeHdr === false;
      viewerHdrBadge.textContent = sdrOutput ? 'HDR10 → SDR' : 'HDR10';
      viewerHdrBadge.title = t(sdrOutput ? 'ui.stage.viewerSdrTitle' : 'ui.stage.viewerHdrTitle');
    }
    const hdrNotice = watching && !authentication && !trial ? resolveHdrNotice(s) : { code: '', raw: '', text: '' };
    if (!hdrNotice.text) {
      if (!s) hdrNoticeDismissedKey = '';
      if (hdrNoticeKey) setHdrNotice('');
      else if ($('hdr-notice')) $('hdr-notice').hidden = true;
    } else {
      const nextNoticeKey = s.id + ':' + (hdrNotice.code || hdrNotice.raw);
      if (nextNoticeKey !== hdrNoticeDismissedKey) {
        if (nextNoticeKey !== hdrNoticeKey) {
          setHdrNotice(hdrNotice.text, nextNoticeKey);
        } else {
          const label = $('hdr-notice-text');
          const clean = messageText(hdrNotice.text);
          if (label && label.textContent !== clean) label.textContent = clean;
        }
      }
    }
    setUacNotice(uacBlocked);
    $('host-virtual').hidden = !(!viewer && streaming && virtual);
    const waking=viewer && s.phase==='wake' && s.peer?.platform==='darwin';
    $('open-login').hidden = !login && !waking;
    $('open-login').textContent=t(waking?'ui.session.wakeButton':'ui.session.openLogin');
    $('remember').disabled=viewerOnly();
    if (changed) {
      $('open-login').disabled = !login && !waking;
      $('code').textContent = '';
      $('remember').checked = false;
      if (!s || authentication) stats();
    }
    renderDisplayOptions(s, login);
    loginCountdown(s, viewer && !unsupportedLogin && known && ['login','negotiating','streaming'].includes(s.phase));
    const titleBar = authentication && viewer && !unsupportedLogin ? loginKind+' · Uni Remote' : 'Uni Remote';
    if (document.title !== titleBar) document.title = titleBar;
    if (!inStage) $('viewer-name').textContent = $('viewer-name').title = '';
    if (!s) return;
    const name = known?.name || s.peer?.name || s.host;
    if (inStage) {
      $('viewer-name').textContent = trial?'':name;
      $('viewer-name').title = name;
      if (watching && changed && !authentication && !trial) video.focus({preventScroll:true});
      return;
    }
    const shortcutHint = s.shortcut
      ? t('ui.session.shortcutHint', { keys: state.platform === 'darwin' ? '⌘ + ⌥ + ⇧ + Esc' : 'Ctrl + Alt + Shift + Esc' })
      : t('ui.session.buttonHint');
    const labels = authentication ? {
      handoff: [t('ui.session.authHandoffTitle'), t('ui.session.authHandoffHint')],
      login: !known ? [t('ui.session.authUntrustedTitle'), t('ui.session.authUntrustedHint')]
        : first ? [t('ui.session.authFirstTitle'), t('ui.session.authFirstHint')]
        : windowsSource ? [t('ui.session.winLockedTitle'),t('ui.session.winLockedHint')]
        : [t('ui.session.authLockedTitle'), t(state.platform==='win32' ? 'ui.session.authLockedWinHint' : 'ui.session.authLockedHint')],
      negotiating: [t('ui.session.authNegotiatingTitle'), t('ui.session.authNegotiatingHint')],
      connecting: [t('ui.session.authConnectingTitle'), t('ui.session.connectingHint')]
    } : {
      connecting: [t('ui.session.connectingTitle'), t('ui.session.connectingHint')],
      pairing: [viewer ? t('ui.session.pairingViewerTitle') : t('ui.session.pairingHostTitle'), t('ui.session.pairingHint')],
      waiting: [t('ui.session.waitingTitle'), t('ui.session.waitingHint')],
      negotiating: [t('ui.session.negotiatingTitle'), viewer ? t('ui.session.negotiatingViewerHint') : t('ui.session.negotiatingHostHint')],
      streaming: [t('ui.session.streamingHostTitle'), joinSentences([
        virtual ? t('ui.session.streamingHostVirtual') : t('ui.session.streamingHostPhysical'),
        shortcutHint,
        (state.platform==='darwin' || state.platform==='win32') ? t('ui.session.minimizeHint') : '',
        (state.platform==='win32' && state.winService?.mode!=='service') ? t('ui.session.winUacHint') : ''
      ])]
    };
    const [title, hint] = waking ? [t('ui.session.wakeTitle'),t('ui.session.wakeHint')]
      : s.phase==='reconfiguring' ? [t('ui.session.reconfiguring'),t('ui.session.reconfiguringHint')]
      : unsupportedLogin
      ? !windowsLoginAvailable(state) ? [t('ui.session.winLoginTitle'), t('ui.session.winLoginHint')]
        : [t('ui.session.authUntrustedTitle'), t('ui.session.authUntrustedHint')]
      : blocked ? [t('ui.session.blockedTitle'), t('ui.session.blockedHint')]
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
    $('approve').textContent = viewer ? t('ui.session.approveViewer') : t('ui.session.approveHost');
    $('cancel').textContent = streaming ? t('ui.session.stopSharing') : pairing ? t('ui.session.reject') : t('ui.session.cancelConnect');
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
      preferResolution='3840x2160';
      $('fps').value='60';
      $('display-virtual').checked=true;
    }
    const previousError = state?.error;
    const prevSystemLocale = state?.systemLocale;
    const prevPlatform = state?.platform;
    const wasViewer = state?.session?.role==='viewer';
    const switched = state && viewerOnly()!==(next.viewerProfile===true);
    if (switched && $('trust').open) $('trust').close();
    if (switched || next.session) closePopovers();
    const resetDenied=state?.localNetworkDenied===true && next.localNetworkDenied!==true && !pendingDial;
    const nativeRestored=state && !hasNativeViewer(state) && hasNativeViewer(next) && !pendingDial;
    if (switched || resetDenied || nativeRestored || (next.session && !state?.session)) connectionError();
    state = next;
    if (state.platform !== prevPlatform && !lastStats?.transport) stats(lastStats);
    if (validTheme(next.theme) && next.theme !== lastServerTheme) {
      lastServerTheme = next.theme;
      applyTheme(next.theme, {persist: true, notifyMain: false, silentPersist: true});
    }
    if (validLocale(next.locale) && next.locale !== lastServerLocale) {
      lastServerLocale = next.locale;
      applyLocale(next.locale, {persist: true, notifyMain: false, silentPersist: true, rerender: false});
    } else if (localeMode === 'system' && next.systemLocale !== prevSystemLocale) {
      applyLocale('system', {persist: false, notifyMain: false, rerender: false});
    }
    renderResolutionOptions(next.controllerDisplay);
    updateFrameLimit();
    renderHome(next);
    renderSession(next.session);
    if (switched && !next.session) $('host').focus({preventScroll:true});
    // A translated echo of the same error should not also appear as a toast.
    if (next.error && (pendingDial || (next.error !== previousError &&
        translateKnownMessage(next.error) !== translateKnownMessage(previousError)))) {
      const issue = {
        raw: next.error,
        awakeHint: next.localNetworkDenied !== true && isConnectInterruptedError(next.error, next.errorCode)
      };
      if (!next.session && !switched && (pendingDial || wasViewer)) connectionError(issue);
      else notify(issueText(issue));
    }
    if (previousError && !next.error) notify('');
  }

  $('fps').onchange = updateFrameLimit;
  resolution.onchange = () => {
    if (state?.session || !resolutionValues.has(resolution.value)) return;
    preferResolution = resolution.value;
    updateFrameLimit();
    try { window.localStorage.setItem(resKey, preferResolution); }
    catch { notify(t('ui.storage.resolutionFailed')); }
  };
  latestFrame.onchange = () => {
    if (latestFrame.disabled || state?.session) return;
    preferLatest = latestFrame.checked;
    updateAdvancedSummary();
    try { window.localStorage.setItem(latestKey, preferLatest ? '1' : '0'); }
    catch { notify(t('ui.storage.latestFrameFailed')); }
  };
  if (encoderSlots) {
    encoderSlots.onchange = () => {
      if (encoderSlots.disabled || state?.session) return;
      preferSlots = encoderSlots.value === '1' ? '1' : '2';
      encoderSlots.value = preferSlots;
      updateAdvancedSummary();
      try { window.localStorage.setItem(slotsKey, preferSlots); }
      catch { notify(t('ui.storage.encoderSlotsFailed')); }
    };
  }
  if (virtualExclusive) {
    virtualExclusive.onchange = () => {
      if (virtualExclusive.disabled || state?.session) return;
      preferVirtualExclusive = virtualExclusive.checked;
      try { window.localStorage.setItem(virtualExclusiveKey, preferVirtualExclusive ? '1' : '0'); }
      catch { notify(t('ui.storage.virtualExclusiveFailed')); }
    };
  }
  if (swapCtrlMeta) {
    swapCtrlMeta.onchange = () => {
      if (swapCtrlMeta.disabled || state?.platform !== 'win32' || state.session) return;
      preferSwapCtrlMeta = swapCtrlMeta.checked;
      try { window.localStorage.setItem(swapCtrlMetaKey, preferSwapCtrlMeta ? '1' : '0'); }
      catch { notify(t('ui.storage.swapCtrlMetaFailed')); }
    };
  }
  if (audioStream) {
    audioStream.onchange = () => {
      if (audioStream.disabled || state?.session) return;
      preferAudio = audioStream.checked;
      updateAdvancedSummary();
      try { window.localStorage.setItem(audioKey, preferAudio ? '1' : '0'); }
      catch { notify(t('ui.storage.audioFailed')); }
    };
  }
  if (hdrStream) {
    hdrStream.onchange = () => {
      if (hdrStream.disabled || state?.session) return;
      preferHdr = hdrStream.checked;
      updateAdvancedSummary();
      try { window.localStorage.setItem(hdrKey, preferHdr ? '1' : '0'); }
      catch { notify(t('ui.storage.hdrFailed')); }
    };
  }
  applyTheme(themeMode);
  if (themeSelect) {
    themeSelect.onchange = () => {
      applyTheme(themeSelect.value, {persist: true, notifyMain: true});
    };
  }
  applyLocale(localeMode, {rerender: false});
  if (langSelect) {
    langSelect.onchange = () => {
      applyLocale(langSelect.value, {persist: true, notifyMain: true, rerender: true});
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
      if (state && (!hasNativeViewer(state) || state.session)) return;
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
  $('first-login-mode').onclick = event => {
    if (!localSetting(event) || state.standardProfile!==true || !state.firstLogin || state.firstLogin.busy) return;
    if (state.firstLogin.enabled===true) call('firstLoginMode','disable');
    else if (state.firstLogin.canEnable===true) call('firstLoginMode','enable');
  };
  $('first-login-remove').onclick = event => {
    if (localSetting(event) && state.standardProfile===true && state.firstLogin?.canRemove===true &&
        !state.firstLogin.enabled && !state.firstLogin.busy) call('firstLoginMode','remove');
  };
  $('first-login-peer').onchange = () => {$('first-login-grant').disabled=!selectedController();};
  $('first-login-grant').onclick = event => {
    if (!localSetting(event)) return;
    const peer=selectedController();
    if (peer) call('firstLogin',peer.id);
  };
  $('first-login-revoke').onclick = event => {
    if (!localSetting(event) || !state.firstLogin?.enabledPeer) return;
    const granted=state.firstLogin.enabledPeers??[state.firstLogin.enabledPeer];
    const id=granted.length>1 ? $('first-login-authorized').value : granted[0];
    if (granted.includes(id)) call('revokeFirstLogin',id);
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
  function retryLogin(id) {
    const s=state.session;
    if (s?.id!==id || s.phase!=='login' || !canViewLogin(state)) return;
    $('open-login').disabled=false;
    renderDisplayOptions(s,true);
    loginCountdown(s,true);
  }
  $('open-login').onclick = event => {
    const s = state.session;
    if (s?.phase==='wake' && s.role==='viewer' && s.peer?.platform==='darwin') {
      if (event?.isTrusted && event.currentTarget===$('open-login') && !event.currentTarget.hidden &&
          !event.currentTarget.disabled && !document.hidden && document.hasFocus() && navigator.userActivation?.isActive)
        call('wakeDisplay',s.id);
      return;
    }
    if (!canViewLogin(state) || s.phase !== 'login' || $('open-login').disabled) return;
    if (state.platform === 'win32' && (!event?.isTrusted || event.currentTarget!==$('open-login') ||
        event.currentTarget.hidden || document.hidden || !document.hasFocus() || !navigator.userActivation?.isActive ||
        !(Number.isSafeInteger(s.loginStartedMs) && s.loginDeadlineMs===undefined || Number.isSafeInteger(s.loginDeadlineMs)))) return;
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
    if (!canViewLogin(state) || !event?.isTrusted || event.currentTarget!==$('confirm-login-surface') ||
        event.currentTarget.hidden || event.currentTarget.disabled || document.hidden ||
        !document.hasFocus() || !navigator.userActivation?.isActive) return;
    if (s.phase!=='streaming' || s.loginControl===true ||
        !(Number.isSafeInteger(s.loginStartedMs) && s.loginDeadlineMs===undefined ||
          Number.isSafeInteger(s.loginDeadlineMs) && Date.now()<s.loginDeadlineMs)) return;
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
  $('dismiss').addEventListener('mousedown', event => {
    if (toastInViewer) event.preventDefault();
  });
  $('dismiss').addEventListener('pointerdown', event => {
    if (toastInViewer) event.stopPropagation();
  });
  $('dismiss').onclick = () => notify('');
  stats();
  uiReady = true;
  return {render, stats, video, setCursor, notify, retryLogin, swapCtrlMeta: () => state?.platform === 'win32' && preferSwapCtrlMeta,
    applyTranslations: (root) => applyTranslations(root)};
}
