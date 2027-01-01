'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const {
  LOCALES,
  SUPPORTED,
  DEFAULT_LOCALE,
  normalizePreference,
  normalizeLanguage,
  resolveLocale,
  getLocale,
  setLocale,
  onLocaleChange,
  t,
  translateKnownMessage,
  getCatalogs
} = require('../src/shared/i18n.mjs');
const { catalog: coreCatalog } = require('../src/shared/i18n-core.mjs');
const { catalog: mainCatalog } = require('../src/shared/i18n-main.mjs');
const { catalog: uiCatalog } = require('../src/shared/i18n-ui.mjs');
const { catalog: perfCatalog } = require('../src/shared/i18n-perf.mjs');
const { localePreference, normalizeLocale } = require('../src/main/locale-preference.cjs');
const { fullscreenMenu } = require('../src/main/window-fullscreen.cjs');
const { controllerMenu } = require('../src/main/controller-menu.cjs');

const ROOT = path.resolve(__dirname, '..');
const CJK_RE = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const ALLOWED_EN_CJK_VALUES = new Set(['简体中文']);

function placeholdersOf(template) {
  const names = new Set();
  for (const m of String(template).matchAll(/\{([a-zA-Z0-9_]+)\}/g)) {
    names.add(m[1]);
  }
  return [...names].sort();
}

function withLocaleReset(tCtx) {
  const prev = getLocale();
  tCtx.after(() => setLocale(prev));
}

function tempLocalePref(tCtx) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ur-locale-'));
  tCtx.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'locale.json');
  const pref = localePreference(dir);
  return { dir, file, pref };
}

// ============================================================================
// 1. Catalog Parity Across All 4 Domain Catalogs
// ============================================================================

test('all 4 domain catalogs have exact zh-CN/en key parity, matching placeholders, non-empty strings, and zero CJK leaks in en', () => {
  const named = [
    ['i18n-core', coreCatalog],
    ['i18n-main', mainCatalog],
    ['i18n-ui', uiCatalog],
    ['i18n-perf', perfCatalog]
  ];
  const seenKeys = new Map();

  for (const [name, cat] of named) {
    assert.ok(cat && typeof cat === 'object', `${name} must export catalog object`);
    const zh = cat['zh-CN'];
    const en = cat.en;
    assert.ok(zh && typeof zh === 'object', `${name} missing zh-CN map`);
    assert.ok(en && typeof en === 'object', `${name} missing en map`);

    const zhKeys = Object.keys(zh).sort();
    const enKeys = Object.keys(en).sort();
    assert.ok(zhKeys.length > 0, `${name} zh-CN map must be non-empty`);
    assert.deepEqual(enKeys, zhKeys, `${name} zh-CN and en key sets must match identically`);

    for (const key of zhKeys) {
      assert.equal(seenKeys.has(key), false, `duplicate key "${key}" in ${name} and ${seenKeys.get(key)}`);
      seenKeys.set(key, name);

      const zhVal = zh[key];
      const enVal = en[key];
      assert.equal(typeof zhVal, 'string', `${name}[zh-CN][${key}] must be string`);
      assert.equal(typeof enVal, 'string', `${name}[en][${key}] must be string`);
      assert.ok(zhVal.trim().length > 0, `${name}[zh-CN][${key}] must be non-empty`);
      assert.ok(enVal.trim().length > 0, `${name}[en][${key}] must be non-empty`);

      assert.deepEqual(
        placeholdersOf(enVal),
        placeholdersOf(zhVal),
        `${name}[${key}] placeholders must match between zh-CN and en`
      );

      if (!ALLOWED_EN_CJK_VALUES.has(enVal)) {
        assert.equal(
          CJK_RE.test(enVal),
          false,
          `${name}[en][${key}] must not contain untranslated CJK: ${JSON.stringify(enVal)}`
        );
      }
    }
  }

  // Every data-i18n* attribute key in index.html must exist in registered catalogs.
  const html = fs.readFileSync(path.join(ROOT, 'src/renderer/index.html'), 'utf8');
  const registered = getCatalogs();
  const attrRe = /\bdata-i18n(?:-[a-z-]+)?="([^"]+)"/g;
  const htmlKeys = [...html.matchAll(attrRe)].map(m => m[1]);
  assert.ok(htmlKeys.length >= 40, 'index.html should declare data-i18n* attributes');
  for (const key of htmlKeys) {
    assert.equal(typeof registered['zh-CN'][key], 'string', `missing zh-CN key for HTML attr "${key}"`);
    assert.equal(typeof registered.en[key], 'string', `missing en key for HTML attr "${key}"`);
  }
});

// ============================================================================
// 2. Runtime Resolution, Listeners & Reverse Message Translation
// ============================================================================

test('i18n runtime defaults safely to zh-CN, resolves locales deterministically, and notifies listeners', tCtx => {
  withLocaleReset(tCtx);
  assert.deepEqual(LOCALES, ['system', 'zh-CN', 'en']);
  assert.deepEqual(SUPPORTED, ['zh-CN', 'en']);
  assert.equal(DEFAULT_LOCALE, 'zh-CN');
  assert.equal(getLocale(), 'zh-CN');

  assert.equal(normalizePreference('system'), 'system');
  assert.equal(normalizePreference('zh-CN'), 'zh-CN');
  assert.equal(normalizePreference('en'), 'en');
  for (const bad of ['', 'auto', 'EN', 'zh', 'zh-TW', null, undefined, 0, true, {}, ['en']]) {
    assert.equal(normalizePreference(bad), 'system');
  }

  for (const zhTag of ['zh', 'zh-CN', 'zh_CN', 'zh-Hans', 'zh-Hans-CN', 'zh-TW', 'ZH-HK']) {
    assert.equal(normalizeLanguage(zhTag), 'zh-CN', zhTag);
  }
  for (const enTag of ['en', 'en-US', 'en_GB', 'ja-JP', 'de-DE', 'fr']) {
    assert.equal(normalizeLanguage(enTag), 'en', enTag);
  }
  assert.equal(normalizeLanguage('', 'zh-CN'), 'zh-CN');
  assert.equal(normalizeLanguage('', 'en'), 'en');
  assert.equal(normalizeLanguage(null, 'zh-CN'), 'zh-CN');

  assert.equal(resolveLocale('en', 'zh-CN'), 'en');
  assert.equal(resolveLocale('zh-CN', 'en-US'), 'zh-CN');
  assert.equal(resolveLocale('system', 'en-US'), 'en');
  assert.equal(resolveLocale('system', 'zh-Hans-CN'), 'zh-CN');
  assert.equal(resolveLocale('system', '', 'zh-CN'), 'zh-CN');
  assert.equal(resolveLocale('invalid', 'en-GB'), 'en');

  const events = [];
  const off = onLocaleChange(loc => events.push(loc));
  assert.equal(setLocale('en'), 'en');
  assert.equal(setLocale('en'), 'en'); // no-op when unchanged
  assert.equal(setLocale('invalid'), 'en');
  assert.equal(setLocale('zh-CN'), 'zh-CN');
  off();
  setLocale('en');
  assert.deepEqual(events, ['en', 'zh-CN']);
});

test('translateKnownMessage handles exact reverse lookup, peer error prefix, and parameterized patterns', tCtx => {
  withLocaleReset(tCtx);

  // Passthrough when active locale is zh-CN
  setLocale('zh-CN');
  assert.equal(translateKnownMessage('无法连接或安全连接已中断'), '无法连接或安全连接已中断');
  assert.equal(
    translateKnownMessage('对方提示：无法连接或安全连接已中断'),
    '对方提示：无法连接或安全连接已中断'
  );

  // Explicit en translation: exact lookup + peer error prefix + legacy ZH host errors on EN viewer
  setLocale('en');
  assert.equal(
    translateKnownMessage('无法连接或安全连接已中断'),
    'Unable to connect or secure connection was interrupted'
  );
  assert.equal(
    translateKnownMessage('对方提示：无法连接或安全连接已中断'),
    'Peer message: Unable to connect or secure connection was interrupted'
  );
  assert.equal(
    translateKnownMessage('Peer message: 等待第一批采样后即可导出。'),
    'Peer message: Wait for the first batch of samples before exporting.'
  );
  assert.equal(
    translateKnownMessage('无法开启接入，请检查防火墙与端口 49762 是否被占用。'),
    'Unable to start incoming access. Check firewall settings and whether port 49762 is in use.'
  );
  assert.equal(
    translateKnownMessage('对方提示：系统锁定或睡眠，共享已停止。'),
    'Peer message: System locked or went to sleep; sharing stopped.'
  );

  // Unknown strings and non-strings pass through safely
  assert.equal(translateKnownMessage('Custom unknown diagnostic 123'), 'Custom unknown diagnostic 123');
  assert.equal(translateKnownMessage(''), '');
  assert.equal(translateKnownMessage(null), null);
});

test('connection messages, codes and display hints translate in both directions without rewriting unknown details', () => {
  const message = (key, vars) => locale => t(key, vars, locale);
  const formatters = [
    message('main.pairing.dialRefused'),
    message('main.pairing.dialUnreachableMac', { code: 'EHOSTUNREACH' }),
    message('main.pairing.dialUnreachableOther', { code: 'ENETUNREACH' }),
    message('core.app.listenerStartFailed', { port: 49762 }),
    message('main.winServiceClient.stopFailedCode', { code: -1 }),
    locale => t('main.virtualDisplay.stillKeeping', {
      detail: t('main.virtualDisplay.layoutChanged', null, locale)
    }, locale),
    locale => t('main.virtualDisplay.retiringHints', {
      hints: [60, 120].map(hz => t('main.virtualDisplay.modeHintItem',
        { width: 1920, height: 1080, hz }, locale)).join(t('main.virtualDisplay.hintSep', null, locale))
    }, locale)
  ];
  for (const [source, target] of [['zh-CN', 'en'], ['en', 'zh-CN']]) {
    for (const format of formatters) {
      const raw = t('session.peerErrorPrefix', null, source) + format(source);
      const expected = t('session.peerErrorPrefix', null, target) + format(target);
      assert.equal(translateKnownMessage(raw, target), expected);
      assert.equal(translateKnownMessage(expected, target), expected);
    }
    const malformed = t('main.pairing.dialUnreachableMac', { code: 'other code' }, source);
    assert.equal(translateKnownMessage(malformed, target), malformed);
    const unknown = 'diagnostic text 123';
    assert.equal(translateKnownMessage(unknown, target), unknown);
  }
});

// ============================================================================
// 3. locale-preference.cjs Persistence & Security
// ============================================================================

test('localePreference defaults to system, persists atomically with 0o600, and rejects invalid values', tCtx => {
  withLocaleReset(tCtx);
  assert.equal(normalizeLocale('system'), 'system');
  assert.equal(normalizeLocale('zh-CN'), 'zh-CN');
  assert.equal(normalizeLocale('en'), 'en');
  assert.equal(normalizeLocale('zh'), 'system');

  const { dir, file, pref } = tempLocalePref(tCtx);
  assert.equal(pref.read(), 'system');

  for (const mode of ['en', 'zh-CN', 'system']) {
    pref.save(mode);
    assert.equal(pref.read(), mode);
    assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify({ locale: mode }));
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(dir), ['locale.json']);
  }

  pref.save('en');
  for (const invalid of ['', 'auto', 'EN', 'zh', 'fr-FR', null, undefined, 1, true, {}, ['en']]) {
    assert.throws(() => pref.save(invalid), /语言设置无效/);
  }
  setLocale('en');
  assert.throws(() => pref.save('invalid'), /Invalid language setting/);
  assert.equal(pref.read(), 'en');
  assert.deepEqual(fs.readdirSync(dir), ['locale.json']);
});

test('localePreference rejects corrupt JSON, >64B files, loose permissions, symlinks, hardlinks, and cleans temps', tCtx => {
  const { file, pref } = tempLocalePref(tCtx);

  const exact64 = '{"locale":"en","p":"' + 'x'.repeat(64 - '{"locale":"en","p":""}'.length) + '"}';
  assert.equal(exact64.length, 64);
  fs.writeFileSync(file, exact64, { mode: 0o600 });
  assert.equal(pref.read(), 'en');

  const over64 = '{"locale":"en","p":"' + 'x'.repeat(65 - '{"locale":"en","p":""}'.length) + '"}';
  assert.equal(over64.length, 65);
  for (const raw of ['', '{', 'not-json', 'null', '[]', '"en"', '{}', '{"locale":"fr"}', '{"locale":1}', over64]) {
    fs.writeFileSync(file, raw, { mode: 0o600 });
    assert.equal(pref.read(), 'system', raw.slice(0, 32));
  }

  if (process.platform !== 'win32') {
    for (const mode of [0o644, 0o640, 0o604, 0o620]) {
      pref.save('en');
      fs.chmodSync(file, mode);
      assert.equal(pref.read(), 'system', mode.toString(8));
    }

    for (const link of [fs.symlinkSync, fs.linkSync]) {
      const fx = tempLocalePref(tCtx);
      const other = path.join(fx.dir, 'other');
      fs.writeFileSync(other, '{"locale":"en"}', { mode: 0o600 });
      link(other, fx.file);
      assert.equal(fx.pref.read(), 'system');
      fx.pref.save('zh-CN');
      assert.equal(fx.pref.read(), 'zh-CN');
      assert.equal(fs.readFileSync(other, 'utf8'), '{"locale":"en"}');
      assert(fs.lstatSync(fx.file).isFile() && !fs.lstatSync(fx.file).isSymbolicLink());
      assert.equal(fs.lstatSync(fx.file).nlink, 1);
      assert.deepEqual(fs.readdirSync(fx.dir).sort(), ['locale.json', 'other']);
    }
  }

  const blocked = tempLocalePref(tCtx);
  fs.mkdirSync(blocked.file);
  assert.throws(() => blocked.pref.save('en'));
  assert.deepEqual(fs.readdirSync(blocked.dir), ['locale.json']);
  assert.equal(blocked.pref.read(), 'system');
});

// ============================================================================
// 4. Preload IPC `locale` Action & Native Menus (zh-CN + en)
// ============================================================================

test('preload.cjs allowlists locale action without userActivation gate and rejects invalid payloads or ids', () => {
  const calls = [];
  const context = {
    document: { hasFocus: () => false, hidden: true },
    navigator: { userActivation: { isActive: false } },
    require(name) {
      assert.equal(name, 'electron');
      return {
        contextBridge: { exposeInMainWorld(key, api) { context[key] = api; } },
        ipcRenderer: { send(...args) { calls.push(args); } }
      };
    }
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../src/main/preload.cjs'), 'utf8'), context);
  const { command } = context.uni;

  // Invalid payloads or non-undefined id must be blocked
  for (const [payload, id] of [
    ['auto', undefined],
    ['EN', undefined],
    ['zh', undefined],
    ['', undefined],
    [null, undefined],
    [123, undefined],
    ['en', 'sess-1'],
    ['zh-CN', null]
  ]) {
    command('locale', payload, id);
  }
  assert.deepEqual(calls, []);

  // Valid modes pass without userActivation
  for (const mode of ['system', 'zh-CN', 'en']) {
    command('locale', mode);
  }
  assert.deepEqual(calls, [
    ['uni:cmd', 'locale', 'system', undefined],
    ['uni:cmd', 'locale', 'zh-CN', undefined],
    ['uni:cmd', 'locale', 'en', undefined]
  ]);
});

test('fullscreenMenu and controllerMenu localize labels cleanly in both zh-CN and en while preserving submenu contract', tCtx => {
  withLocaleReset(tCtx);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ur-menu-'));
  tCtx.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const makeCtrlMenu = () => controllerMenu({
    app: { getPath: () => dir, getLoginItemSettings: () => ({ openAtLogin: false, status: 'not-registered' }), relaunch() {}, quit() {} },
    win: { isDestroyed: () => false, isVisible: () => true, isFocused: () => true },
    dialog: { showMessageBox: async () => ({ response: 0 }), showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    dir,
    defaultDir: dir,
    options: {},
    local: () => true,
    store: { present: () => false },
    idle: () => true
  });

  setLocale('zh-CN');
  const fsZh = fullscreenMenu();
  assert.equal(fsZh.label, '显示');
  assert.deepEqual(fsZh.submenu, [{ role: 'togglefullscreen', accelerator: 'Control+Command+F' }]);
  const cmZh = makeCtrlMenu().menu('id', () => {});
  assert.equal(cmZh.label, '连接');
  assert.equal(cmZh.submenu[0].label, '选择已有主控资料…');

  setLocale('en');
  const fsEn = fullscreenMenu();
  assert.equal(fsEn.label, 'View');
  assert.deepEqual(fsEn.submenu, [{ role: 'togglefullscreen', accelerator: 'Control+Command+F' }]);
  const cmEn = makeCtrlMenu().menu('id', () => {});
  assert.equal(cmEn.label, 'Connect');
  assert.equal(cmEn.submenu[0].label, 'Select Existing Controller Profile…');
});

// ============================================================================
// 5. End-to-End Renderer UI Localization (zh-CN + en + System + Echo Guard)
// ============================================================================

class UiNode extends EventTarget {
  children = [];
  parentElement = {};
  attributes = {};
  dataset = {};
  classList = Object.assign(new Set(), {
    remove(name) { this.delete(name); },
    contains(name) { return this.has(name); },
    toggle(name, on) {
      const next = on === undefined ? !this.has(name) : Boolean(on);
      if (next) this.add(name);
      else this.delete(name);
      return next;
    }
  });
  constructor(text = '', value = '') {
    super();
    this.textContent = text;
    this.value = value;
  }
  append(...items) {
    for (const item of items) {
      if (item instanceof UiNode) item.parentElement = this;
      this.children.push(item);
    }
  }
  replaceChildren(...items) {
    this.children = [];
    this.append(...items);
    this.value = items[0]?.value ?? '';
  }
  focus() { if (global.document) global.document.activeElement = this; }
  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  removeAttribute(name) { delete this.attributes[name]; }
  hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name); }
  contains(node) {
    for (let cur = node; cur instanceof UiNode; cur = cur.parentElement) if (cur === this) return true;
    return false;
  }
  closest() { return null; }
  querySelector() { return new UiNode(); }
  showModal() { this.open = true; }
  close() { this.open = false; }
}

async function setupLocalizedUi(tCtx) {
  tCtx.mock.timers.enable({ apis: ['setTimeout'] });
  withLocaleReset(tCtx);
  setLocale('zh-CN');

  const { createUI } = await import('../src/renderer/ui.mjs');
  const html = fs.readFileSync(path.join(ROOT, 'src/renderer/index.html'), 'utf8');
  const nodes = {};
  for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
    const n = new UiNode();
    n.id = m[1];
    nodes[m[1]] = n;
  }

  // Track representative data-i18n* nodes from index.html for applyTranslations()
  const i18nNodes = {
    '[data-i18n]': [],
    '[data-i18n-placeholder]': [],
    '[data-i18n-title]': [],
    '[data-i18n-aria]': [],
    '[data-i18n-aria-desc]': [],
    '[data-i18n-span]': []
  };
  const addTagged = (selector, attr, key, existing) => {
    const n = existing || new UiNode();
    n.setAttribute(attr, key);
    if (attr === 'data-i18n-placeholder') n.placeholder = '';
    i18nNodes[selector].push(n);
    return n;
  };
  const connectBtnText = addTagged('[data-i18n]', 'data-i18n', 'ui.action.connect', nodes.connect);
  const hostInput = addTagged('[data-i18n-placeholder]', 'data-i18n-placeholder', 'ui.manual.hostPlaceholder', nodes.host);
  const langSelect = addTagged('[data-i18n-aria]', 'data-i18n-aria', 'ui.lang.label', nodes['lang-mode']);
  const perfToggle = addTagged('[data-i18n-title]', 'data-i18n-title', 'ui.stage.perfToggleTitle', nodes['perf-toggle']);
  addTagged('[data-i18n-title]', 'data-i18n-title', 'ui.stage.viewerHdrTitle', nodes['viewer-hdr']);

  const root = new UiNode();
  const body = new UiNode();
  const saved = { document: global.document, window: global.window, Option: global.Option };
  tCtx.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete global[k];
      else global[k] = v;
    }
  });
  const storageData = new Map();
  global.document = Object.assign(new EventTarget(), {
    documentElement: root,
    body,
    getElementById: id => nodes[id] ?? null,
    querySelectorAll: sel => i18nNodes[sel] || [],
    hasFocus: () => true,
    createElement: tag => Object.assign(new UiNode(), { tagName: String(tag || '').toUpperCase() }),
    createElementNS: () => new UiNode()
  });
  global.window = Object.assign(new EventTarget(), {
    localStorage: {
      getItem: k => storageData.get(k) ?? null,
      setItem: (k, v) => storageData.set(k, v)
    },
    navigator: { language: 'en-US', userAgent: 'Node.js/24' }
  });
  global.Option = UiNode;

  nodes['theme-mode'].value = 'system';
  nodes['lang-mode'].value = 'system';
  nodes.resolution.value = '3840x2160';
  nodes.fps.value = '120';
  nodes['encoder-slots'].value = '2';
  nodes['latest-frame'].checked = true;
  nodes['local-cursor'].checked = true;
  nodes['audio-stream'].checked = true;
  nodes['hdr-stream'].checked = true;

  const calls = [];
  const localeHooks = [];
  const ui = createUI({
    connect: (host, port) => calls.push(['connect', host, port]),
    setLocale: mode => calls.push(['setLocale', mode]),
    onLocaleChange: loc => localeHooks.push(loc)
  });
  const peer = { id: 'b'.repeat(64), name: 'Studio Mac', platform: 'darwin', host: '192.0.2.5', port: 49762 };
  const baseState = {
    viewerProfile: false,
    platform: 'darwin',
    nativeVideo: true,
    nativeAudio: true,
    nativeHdr: true,
    name: 'Viewer Mac',
    version: '0.7.0',
    enabled: false,
    fullscreen: false,
    locale: 'system',
    systemLocale: 'zh-CN',
    addresses: ['192.0.2.10'],
    port: peer.port,
    trusted: [peer],
    devices: [peer],
    permissions: { screen: true, input: true },
    canPost: true,
    session: null
  };

  return { nodes, ui, baseState, peer, langSelect, hostInput, calls, localeHooks, root, connectBtnText, perfToggle, storageData };
}

test('UI language switcher flips static data-i18n DOM, dynamic copy, HDR notice, and notifies onLocaleChange in zh-CN and en', async tCtx => {
  const { nodes, ui, baseState, peer, langSelect, hostInput, calls, localeHooks, root, connectBtnText, perfToggle, storageData } =
    await setupLocalizedUi(tCtx);
  const { detectRendererSystemLocale, applyTranslations } = await import('../src/renderer/ui.mjs');

  // Verify detectRendererSystemLocale ignores Node.js UA navigator and respects state.systemLocale / real browser navigator
  assert.equal(detectRendererSystemLocale({}), 'zh-CN');
  assert.equal(detectRendererSystemLocale({ systemLocale: 'en' }), 'en');
  global.window.navigator = { language: 'en-US', userAgent: 'Mozilla/5.0 Electron/45' };
  assert.equal(detectRendererSystemLocale({}), 'en-US');
  global.window.navigator = { language: '', userAgent: '' };

  // Start in zh-CN and enable Latest-Frame + HDR to verify #advanced-summary localization
  ui.render(baseState);
  nodes['latest-frame'].checked = true;
  nodes['latest-frame'].onchange();
  nodes['hdr-stream'].checked = true;
  nodes['hdr-stream'].onchange();
  assert.equal(getLocale(), 'zh-CN');
  assert.equal(root.lang, 'zh-CN');
  assert.equal(connectBtnText.textContent, '连接');
  assert.equal(nodes['advanced-summary'].textContent, '2帧 · 最新 · HDR');

  // Switch live to en via topbar selector -> sends IPC, persists localStorage, updates DOM & invokes hook
  langSelect.value = 'en';
  langSelect.onchange();
  assert.equal(getLocale(), 'en');
  assert.equal(root.lang, 'en');
  assert.equal(storageData.get('uni-remote.locale'), 'en');
  assert.deepEqual(calls, [['setLocale', 'en']]);
  assert.deepEqual(localeHooks, ['en']);
  assert.equal(connectBtnText.textContent, 'Connect');
  assert.equal(hostInput.getAttribute('placeholder'), uiCatalog.en['ui.manual.hostPlaceholder']);
  assert.equal(perfToggle.title, uiCatalog.en['ui.stage.perfToggleTitle']);
  assert.equal(nodes['advanced-summary'].textContent, '2-frame · Latest · HDR');

  // Echo guard: stale server state with previous locale ('system') must not clobber local user choice ('en')
  ui.render({ ...baseState, locale: 'system', systemLocale: 'zh-CN' });
  assert.equal(getLocale(), 'en');
  assert.equal(langSelect.value, 'en');

  // Render active streaming session with HDR fallback code -> localized in EN, then flips live to ZH on switch!
  const sessionState = {
    ...baseState,
    locale: 'en',
    session: {
      id: 'sess-hdr-1',
      role: 'viewer',
      phase: 'streaming',
      host: peer.host,
      peer,
      hdrNoticeCode: 'mac-virtual',
      hdrNotice: 'macOS 独立主屏不支持 HDR，已自动回退为 SDR',
      video: { width: 3840, height: 2160, fps: 120, cursorMode: 'local' }
    }
  };
  ui.render(sessionState);
  assert.equal(nodes['hdr-notice'].hidden, false);
  assert.equal(
    nodes['hdr-notice-text'].textContent,
    'macOS Virtual Primary does not support HDR; automatically fell back to SDR'
  );

  // Switch back to zh-CN mid-session -> HDR notice & static DOM flip back live without reconnecting
  langSelect.value = 'zh-CN';
  langSelect.onchange();
  assert.equal(getLocale(), 'zh-CN');
  assert.equal(root.lang, 'zh-CN');
  assert.equal(nodes['hdr-notice-text'].textContent, 'macOS 独立主屏不支持 HDR，已自动回退为 SDR');
  assert.equal(connectBtnText.textContent, '连接');

  // Direct applyTranslations helper check
  applyTranslations(global.document, 'en');
  assert.equal(root.lang, 'en');
  assert.equal(connectBtnText.textContent, 'Connect');
});

test('changing language redraws the IP validation error without moving focus, clearing edits or retrying', async tCtx => {
  const { nodes, ui, baseState, langSelect, hostInput, calls } = await setupLocalizedUi(tCtx);
  const feedback = nodes['connect-error'];
  ui.render(baseState);
  hostInput.value = '192.168.444.2';
  nodes.manual.onsubmit({ preventDefault() {} });
  assert.equal(feedback.textContent, uiCatalog['zh-CN']['ui.error.invalidIpv4']);
  langSelect.focus();
  for (const locale of ['en', 'zh-CN']) {
    langSelect.value = locale;
    langSelect.onchange();
    assert.equal(feedback.textContent, uiCatalog[locale]['ui.error.invalidIpv4']);
    ui.render({ ...baseState, locale });
    assert.equal(feedback.textContent, uiCatalog[locale]['ui.error.invalidIpv4']);
    assert.equal(hostInput.getAttribute('aria-invalid'), 'true');
    assert.equal(hostInput.value, '192.168.444.2');
    assert.equal(document.activeElement, langSelect);
  }
  hostInput.dispatchEvent(new Event('input'));
  ui.render({ ...baseState, locale: 'en' });
  assert.equal(feedback.textContent, '');
  assert.equal(hostInput.getAttribute('aria-invalid'), 'false');
  assert.deepEqual(calls, [['setLocale', 'en'], ['setLocale', 'zh-CN']]);
});

test('connection errors and their hints stay inline when the main process echoes a locale change', async tCtx => {
  const { nodes, ui, baseState, peer, langSelect, hostInput, calls } = await setupLocalizedUi(tCtx);
  const feedback = nodes['connect-error'];
  ui.render(baseState);
  hostInput.value = peer.host;
  nodes.manual.onsubmit({ preventDefault() {} });
  ui.render({ ...baseState, error: uiCatalog['zh-CN']['ui.error.connectInterrupted'] });
  assert.match(feedback.textContent, /保持清醒/);
  langSelect.focus();
  for (const locale of ['en', 'zh-CN']) {
    langSelect.value = locale;
    langSelect.onchange();
    const error = uiCatalog[locale]['ui.error.connectInterrupted'];
    const hint = uiCatalog[locale]['ui.error.connectAwakeHint'];
    const expected = error + (locale === 'en' ? '. ' : '') + hint;
    assert.equal(feedback.textContent, expected);
    ui.render({ ...baseState, locale, error });
    assert.equal(feedback.textContent, expected);
    assert.equal(nodes.toast.hidden, true, `unexpected ${locale} toast: ${nodes.notice.textContent}`);
    assert.equal(hostInput.getAttribute('aria-invalid'), 'false');
    assert.equal(document.activeElement, langSelect);
  }
  assert.deepEqual(calls, [['connect', peer.host, peer.port], ['setLocale', 'en'], ['setLocale', 'zh-CN']]);
});

test('system locale changes preserve an in-flight dial and translate the resulting inline error', async tCtx => {
  const { nodes, ui, baseState, peer, hostInput, calls } = await setupLocalizedUi(tCtx);
  ui.render(baseState);
  hostInput.value = peer.host;
  nodes.manual.onsubmit({ preventDefault() {} });
  ui.render({ ...baseState, systemLocale: 'en' });
  const error = mainCatalog.en['main.pairing.dialRefused'];
  ui.render({ ...baseState, systemLocale: 'en', error });
  assert.equal(nodes['connect-error'].textContent, error);
  ui.render({ ...baseState, systemLocale: 'zh-CN', error });
  assert.equal(nodes['connect-error'].textContent, mainCatalog['zh-CN']['main.pairing.dialRefused']);
  assert.equal(nodes.toast.hidden, true);
  assert.deepEqual(calls, [['connect', peer.host, peer.port]]);
});

test('Windows service action errors take precedence over host errors and both localize live', async tCtx => {
  const { nodes, ui, baseState, langSelect } = await setupLocalizedUi(tCtx);
  const status = nodes['win-service-error'];
  const actionKey = 'core.app.winServiceSetEnabledFailed';
  const hostKey = 'core.app.serviceSharingSaveFailedDisabled';
  const render = (error, hostError) => ui.render({
    ...baseState, platform: 'win32',
    winService: { installed: true, running: true, mode: 'service', error, hostError }
  });
  render(coreCatalog['zh-CN'][actionKey], coreCatalog.en[hostKey]);
  assert.equal(status.hidden, false);
  assert.equal(status.textContent, coreCatalog['zh-CN'][actionKey]);
  langSelect.value = 'en';
  langSelect.onchange();
  assert.equal(status.textContent, coreCatalog.en[actionKey]);
  render('', coreCatalog.en[hostKey]);
  assert.equal(status.hidden, false);
  assert.equal(status.textContent, coreCatalog.en[hostKey]);
  langSelect.value = 'zh-CN';
  langSelect.onchange();
  assert.equal(status.textContent, coreCatalog['zh-CN'][hostKey]);
  render('', '');
  assert.equal(status.hidden, true);
  assert.equal(status.textContent, '');
});

test('HDR10 badge distinguishes an SDR viewer display from the stream and restores on a move back to HDR', async tCtx => {
  const { nodes, ui, baseState, peer, langSelect } = await setupLocalizedUi(tCtx);
  const badge = nodes['viewer-hdr'];
  const session = { id: 'hdr', role: 'viewer', phase: 'streaming', host: peer.host, peer, video: { hdr: true } };
  ui.render({ ...baseState, session });
  assert.equal(badge.hidden, false);
  assert.equal(badge.textContent, 'HDR10');
  ui.render({ ...baseState, session, nativeHdr: false });
  assert.equal(badge.textContent, 'HDR10 → SDR');
  assert.match(badge.title, /SDR/);
  assert.match(badge.title, CJK_RE);
  langSelect.value = 'en';
  langSelect.onchange();
  assert.equal(badge.textContent, 'HDR10 → SDR');
  assert.match(badge.title, /SDR/);
  assert.doesNotMatch(badge.title, CJK_RE);
  ui.render({ ...baseState, session, locale: 'en', nativeHdr: true });
  assert.equal(badge.textContent, 'HDR10');
  assert.equal(badge.title, uiCatalog.en['ui.stage.viewerHdrTitle']);
  ui.render({ ...baseState, session: { ...session, video: {} }, nativeHdr: false });
  assert.equal(badge.hidden, true);
});

// ============================================================================
// 6. Performance HUD, Canvas HUD, Pressure Hints & Wi-Fi Diagnostics (en + zh-CN)
// ============================================================================

test('performance panel, Canvas HUD, pressure hints, and Wi-Fi diagnostics localize live via refreshLocale() with zero EN truncation', async tCtx => {
  withLocaleReset(tCtx);
  setLocale('zh-CN');

  const { createPerformancePanel } = await import('../src/renderer/performance.mjs');
  const { createHudCanvasRenderer } = await import('../src/renderer/hud-canvas.mjs');
  const { pressureHint } = await import('../src/renderer/pressure.mjs');
  const { evaluateWifiDiagnostics } = await import('../src/renderer/wifi-diagnostics.mjs');

  class PerfNode extends EventTarget {
    children = [];
    dataset = {};
    attributes = {};
    classList = { toggle() {} };
    setAttribute(k, v) { this.attributes[k] = String(v); }
    getAttribute(k) { return this.attributes[k] ?? null; }
    append(...items) { this.children.push(...items); }
    replaceChildren(...items) { this.children = items; }
    get textContent() { return this.text ?? this.children.map(c => c.textContent).join(''); }
    set textContent(v) { this.text = v; }
    find(id) {
      if (this.id === id) return this;
      for (const n of this.children) {
        const hit = n.find?.(id);
        if (hit) return hit;
      }
      return null;
    }
  }

  const hud = new PerfNode();
  hud.id = 'perf-hud';
  const toggleBtn = new PerfNode();
  toggleBtn.id = 'perf-toggle';
  const savedDoc = global.document;
  tCtx.after(() => {
    if (savedDoc === undefined) delete global.document;
    else global.document = savedDoc;
  });
  global.document = {
    getElementById: id => id === 'perf-hud' ? hud : id === 'perf-toggle' ? toggleBtn : null,
    createElement: () => new PerfNode(),
    createElementNS: () => new PerfNode()
  };

  const dirtyEvents = [];
  const panel = createPerformancePanel({
    video: { closest: () => null, focus() {} },
    onHudDirty: meta => dirtyEvents.push(meta || {})
  });
  assert.equal(typeof panel.refreshLocale, 'function');

  const wifiCh36 = {
    connected: true, status: 'off_channel', channel: 36, band: '5GHz', widthMHz: 160,
    countryCode: 'CN', recommendedChannel: 149, recommendedWidthMHz: 80, region: 'CN', awdlActive: true
  };
  panel.setPlatform('darwin');
  panel.setTarget({ width: 3840, height: 2160, fps: 120 }, true);
  panel.setFormat({ width: 3840, height: 2160, fps: 120 });
  panel.setLatestFrame(true, true);
  panel.setEncoderSlots(1, 1);
  panel.setWifiInfo(wifiCh36);
  panel.toggle(true);

  const sampleOf = i => ({
    transport: 'metal', codec: 'H265', width: 3840, height: 2160, drawableWidth: 3024, drawableHeight: 1898,
    elapsedMs: i * 1000, intervalMs: 1000, frames: i * 120, fps: 119.8, presentFps: 119.8,
    captureFps: 120, encodeFps: 120, sendFps: 120, receiveFps: 119.9,
    mbps: 48.2, sendMbps: 48.3, rtt: 3.1, controlRtt: 3.4, rttP50Ms: 3.1, rttP95Ms: 4.5, rttMaxMs: 9.2, rttSamples: 10,
    frameAgeMs: 14.2, frameAgeP95Ms: 16.5, ageSamples: 120, decodeMs: 2.1, encodeMs: 5.4, captureMs: 0.4,
    captureQueueMs: 0.3, packetQueueMs: 0.2, assemblyMs: 0.5, processingMs: 2.6, presentWaitMs: 2.8,
    renderMs: 2.5, transitMs: 3.2, transitP95Ms: 45, mediaAckMs: 5.1, mediaAckP95Ms: 68, freezeMaxMs: 85,
    targetKbps: 100000, clockBoundMs: 1.5, presentIntervalMs: 8.33, presentIntervalP95Ms: 8.6,
    presentIntervalMaxMs: 9.1, presentIntervalSamples: 120,
    visibleAgeP95Ms: 21.4, visibleAgeOver50Pct: 0.5, visibleAgeOver100Pct: 0, visibleAgeDurationMs: 9800,
    inputFrameMs: 18.4, inputFrameP95Ms: 22.1, inputSamples: 15,
    dropped: 0, captureDropped: 6, skipCredit: 4, skipEncoder: 2, tcpRetransmits: i,
    hostSampleId: i, hostSampleAgeMs: 50, hostIntervalMs: 1000,
    lastFrameAgoMs: 4, displaySync: false, powerEfficientEncoder: true, powerEfficientDecoder: true,
    audioRcvPps: 100, audioBufMs: 18.5, audioUnderruns: 0, audioOverruns: 0,
    hostCpuPct: 12.4, viewerCpuPct: 15.8, controlRttMaxMs: 4.2, videoRttMaxMs: 8.1, controlRttCount: 10,
    packetQueueP95Ms: 0.4, ackWaitP95Ms: 1.1, relayBlockedMs: 0, tcpPeakBufferedBytes: 2048,
    encodeP95Ms: 6.2, hostLoopLagMaxMs: 0.7, viewerLoopLagMaxMs: 0.9, intervalP99Ms: 9.2
  });
  const series = [1, 2, 3, 4].map(sampleOf);
  for (const s of series) panel.push(s);

  // Verify zh-CN defaults first
  assert.match(hud.textContent, /性能调试/);
  assert.match(hud.textContent, /垂直同步关/);
  assert.match(hud.textContent, /导出 CSV/);
  assert.match(toggleBtn.title, /显示或隐藏性能面板.*AWDL 离信道卡顿/);
  assert.equal(pressureHint(series), '多数跳帧发生在等待整帧确认时');
  assert.match(evaluateWifiDiagnostics(series, wifiCh36, { platform: 'darwin' }).title, /AWDL 离信道卡顿/);

  // Flip live to English and call refreshLocale()
  dirtyEvents.length = 0;
  setLocale('en');
  panel.refreshLocale();
  assert.equal(dirtyEvents.length, 1);
  assert.equal(dirtyEvents[0].structural, true, 'refreshLocale while open triggers structural Canvas HUD redraw');

  // DOM HUD and toolbar tooltip must be 100% English with zero CJK
  assert.equal(CJK_RE.test(hud.textContent), false, `EN DOM HUD contains CJK: ${hud.textContent}`);
  assert.equal(CJK_RE.test(toggleBtn.title), false, `EN toggleBtn.title contains CJK: ${toggleBtn.title}`);
  assert.match(hud.textContent, /Performance/);
  assert.match(hud.textContent, /VSyncOff/);
  assert.match(hud.textContent, /Export CSV/);
  assert.match(hud.textContent, /Decode FPS/);
  assert.match(hud.textContent, /AWDL Off-Channel Stutter \(Ch 36\)/);
  assert.equal(pressureHint(series), 'Most skips waiting for frame ACK');
  assert.equal(
    evaluateWifiDiagnostics(series, wifiCh36, { platform: 'darwin' }).title,
    'AWDL Off-Channel Stutter (Ch 36)'
  );

  // Canvas HUD rendering in English at BOTH 440x720 (normal) and 412x580 (compact): ZERO CJK, ZERO truncation!
  const snap = { ...panel.getCanvasSnapshot(), flow: { ...panel.getCanvasSnapshot().flow, open: true } };
  for (const [dipW, dipH] of [[440, 720], [412, 580]]) {
    const drawn = [];
    const ctx = {
      font: '400 11px sans-serif', fillStyle: '', strokeStyle: '', lineWidth: 1,
      textAlign: 'left', textBaseline: 'top', globalAlpha: 1,
      save() {}, restore() {}, setTransform() {}, translate() {}, beginPath() {}, closePath() {},
      rect() {}, clip() {}, moveTo() {}, lineTo() {}, arcTo() {}, arc() {}, fill() {}, stroke() {},
      setLineDash() {}, fillRect() {}, createLinearGradient: () => ({ addColorStop() {} }),
      measureText(s) {
        const m = this.font.match(/(\d+(?:\.\d+)?)px/);
        const px = m ? Number(m[1]) : 11;
        return { width: String(s).length * px * 0.56 };
      },
      fillText(text) { drawn.push(String(text)); },
      getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h })
    };
    const renderer = createHudCanvasRenderer({
      createCanvas: () => ({ width: 0, height: 0, getContext: () => ctx })
    });
    const frame = renderer.render(snap, { rect: [0, 0, dipW, dipH], dpr: 2 });
    assert.ok(frame && frame.bitmap.byteLength === dipW * 2 * dipH * 2 * 4);
    assert.ok(drawn.includes('Performance'));
    assert.ok(drawn.includes('VSync Off'));
    assert.ok(drawn.includes('Export CSV'));
    assert.ok(drawn.includes('Stage FPS'));
    assert.ok(drawn.includes('Visible Frame Age · Time-Weighted'));
    const cjkHits = drawn.filter(s => CJK_RE.test(s));
    assert.deepEqual(cjkHits, [], `EN Canvas HUD (${dipW}x${dipH}) must contain zero CJK`);
    const truncated = drawn.filter(s => s.includes('…'));
    assert.deepEqual(truncated, [], `EN Canvas HUD (${dipW}x${dipH}) must not truncate labels`);
  }

  // Flip live back to zh-CN and verify full restoration
  setLocale('zh-CN');
  panel.refreshLocale();
  assert.match(hud.textContent, /性能调试/);
  assert.match(hud.textContent, /垂直同步关/);
  assert.match(hud.textContent, /可见帧龄 · 按时间加权/);
});

// ============================================================================
// 7. README.md CJK Hygiene & Bilingual Switcher Documentation
// ============================================================================

test('README.md contains CJK ONLY in the top [简体中文](README.zh-CN.md) language switcher link and documents bilingual UI', () => {
  const readmeEn = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const readmeZh = fs.readFileSync(path.join(ROOT, 'README.zh-CN.md'), 'utf8');

  const cjkLines = readmeEn
    .split(/\r?\n/)
    .map((line, idx) => ({ lineNumber: idx + 1, line }))
    .filter(({ line }) => CJK_RE.test(line));

  assert.equal(cjkLines.length, 1, `Expected CJK only on language switcher line, found: ${JSON.stringify(cjkLines)}`);
  assert.equal(cjkLines[0].line.trim(), '**English** · [简体中文](README.zh-CN.md)');

  // Verify the HDR fallback notice in README.md matches src/shared/i18n-ui.mjs verbatim
  const expectedHdrEn = uiCatalog.en['ui.stage.hdrFallbackMacVirtual'];
  assert.equal(typeof expectedHdrEn, 'string');
  assert.ok(
    readmeEn.includes(expectedHdrEn),
    `README.md HDR fallback notice should match i18n-ui.mjs ("${expectedHdrEn}")`
  );

  // Verify both READMEs document the top-right bilingual UI switcher
  assert.match(readmeEn, /Bilingual UI \(Follow System \/ English \/ Simplified Chinese\)/);
  assert.match(readmeZh, /双语界面（跟随系统 \/ English \/ 简体中文）/);
});

test('localized native display options include both dimensions',()=>{
  for (const locale of ['zh-CN','en']) {
    for (const key of ['nativeLow','nativeHigh','nativeSingle']) {
      const label=t('ui.quality.'+key,{width:1512,height:948},locale);
      assert.match(label,/1512 × 948$/);
      assert.equal(CJK_RE.test(label),locale==='zh-CN');
    }
  }
});

test('local pointer descriptions explain latency and remote shape sync in both languages',()=>{
  for (const [locale,pattern] of [['zh-CN',/实时同步远端光标形状/],['en',/real-time remote cursor shapes/]]) {
    assert.match(uiCatalog[locale]['ui.advanced.localCursorDesc'],pattern);
    assert.match(uiCatalog[locale]['ui.advanced.localCursorTooltip'],/实时同步|real time/);
  }
});
