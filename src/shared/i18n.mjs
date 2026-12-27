import { catalog as coreCatalog, patterns as corePatterns } from './i18n-core.mjs';

export const LOCALES = Object.freeze(['system', 'zh-CN', 'en']);
export const SUPPORTED = Object.freeze(['zh-CN', 'en']);
export const DEFAULT_LOCALE = 'zh-CN';

const PREFERENCE_SET = new Set(LOCALES);
const SUPPORTED_SET = new Set(SUPPORTED);
const PEER_PREFIX_ZH = '对方提示：';
const PEER_PREFIX_EN = 'Peer message: ';
const MAX_PATTERN_INPUT = 2048;

// Never read globalThis.navigator, Intl, or process.env.LANG on module import.
// Default active locale stays 'zh-CN' until explicitly configured by Electron
// main or renderer runtime so Node tests remain deterministic across CI locales.
let activeLocale = DEFAULT_LOCALE;
const listeners = new Set();
const catalogs = {
  'zh-CN': Object.create(null),
  en: Object.create(null)
};
const zhToKey = new Map();
const knownPatterns = [];

export function normalizePreference(value) {
  return PREFERENCE_SET.has(value) ? value : 'system';
}

export function normalizeLanguage(tag, fallback = DEFAULT_LOCALE) {
  const safeFallback = SUPPORTED_SET.has(fallback) ? fallback : DEFAULT_LOCALE;
  if (typeof tag !== 'string') return safeFallback;
  const trimmed = tag.trim();
  if (!trimmed) return safeFallback;
  const normalized = trimmed.replace(/_/g, '-');
  if (/^zh\b/i.test(normalized)) return 'zh-CN';
  return 'en';
}

export function resolveLocale(pref, systemTag, fallback = DEFAULT_LOCALE) {
  const mode = normalizePreference(pref);
  if (mode === 'en') return 'en';
  if (mode === 'zh-CN') return 'zh-CN';
  return normalizeLanguage(systemTag, fallback);
}

export function getLocale() {
  return activeLocale;
}

export function setLocale(locale) {
  if (!SUPPORTED_SET.has(locale)) return activeLocale;
  if (locale === activeLocale) return activeLocale;
  activeLocale = locale;
  for (const fn of [...listeners]) {
    try { fn(activeLocale); } catch {}
  }
  return activeLocale;
}

export function onLocaleChange(fn) {
  if (typeof fn !== 'function') return () => {};
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function registerCatalog(catalog) {
  if (!catalog || typeof catalog !== 'object') return;
  for (const loc of SUPPORTED) {
    const entries = catalog[loc];
    if (!entries || typeof entries !== 'object') continue;
    for (const [key, value] of Object.entries(entries)) {
      if (typeof value === 'string') {
        catalogs[loc][key] = value;
      }
    }
  }
  const zhEntries = catalog['zh-CN'];
  if (zhEntries && typeof zhEntries === 'object') {
    for (const [key, zhStr] of Object.entries(zhEntries)) {
      if (typeof zhStr === 'string' && zhStr.length > 0 && !zhStr.includes('{')) {
        if (!zhToKey.has(zhStr) || (typeof catalogs.en[key] === 'string' && typeof catalogs.en[zhToKey.get(zhStr)] !== 'string')) {
          zhToKey.set(zhStr, key);
        }
      }
    }
  }
}

export function registerKnownPatterns(entries) {
  const list = Array.isArray(entries) ? entries : (entries ? [entries] : []);
  for (const entry of list) {
    if (!entry || !(entry.pattern instanceof RegExp)) continue;
    if (typeof entry.translate !== 'function' && typeof entry.key !== 'string') continue;
    const duplicate = knownPatterns.some(existing =>
      existing.pattern.source === entry.pattern.source &&
      existing.pattern.flags === entry.pattern.flags &&
      existing.key === entry.key
    );
    if (!duplicate) knownPatterns.push(entry);
  }
}

function interpolate(template, vars) {
  if (!vars || typeof template !== 'string' || !template.includes('{')) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (full, name) => {
    if (!Object.prototype.hasOwnProperty.call(vars, name)) return full;
    const value = vars[name];
    return value === undefined || value === null ? '' : String(value);
  });
}

export function t(key, vars, localeOverride) {
  const loc = SUPPORTED_SET.has(localeOverride) ? localeOverride : activeLocale;
  let template = catalogs[loc]?.[key];
  if (typeof template !== 'string') {
    const fallbackLoc = loc === 'en' ? 'zh-CN' : 'en';
    template = catalogs[fallbackLoc]?.[key];
  }
  if (typeof template !== 'string') return String(key);
  return interpolate(template, vars);
}

export function translateKnownMessage(text, localeOverride) {
  if (typeof text !== 'string' || !text) return text;
  const loc = SUPPORTED_SET.has(localeOverride) ? localeOverride : activeLocale;
  if (loc !== 'en') return text;

  if (text.startsWith(PEER_PREFIX_ZH)) {
    const inner = text.slice(PEER_PREFIX_ZH.length);
    const prefix = typeof catalogs.en['session.peerErrorPrefix'] === 'string'
      ? catalogs.en['session.peerErrorPrefix']
      : PEER_PREFIX_EN;
    return prefix + translateKnownMessage(inner, loc);
  }
  if (text.startsWith(PEER_PREFIX_EN)) {
    const inner = text.slice(PEER_PREFIX_EN.length);
    return PEER_PREFIX_EN + translateKnownMessage(inner, loc);
  }

  const exactKey = zhToKey.get(text);
  if (exactKey && typeof catalogs.en[exactKey] === 'string') {
    return catalogs.en[exactKey];
  }

  if (text.length <= MAX_PATTERN_INPUT) {
    for (const entry of knownPatterns) {
      const match = entry.pattern.exec(text);
      if (!match) continue;
      if (typeof entry.translate === 'function') {
        const out = entry.translate(match, loc);
        if (typeof out === 'string') return out;
      } else if (typeof entry.key === 'string') {
        const vars = typeof entry.map === 'function' ? entry.map(match) : (match.groups || {});
        return t(entry.key, vars, loc);
      }
    }
  }

  return text;
}

export function getCatalogs() {
  return {
    'zh-CN': { ...catalogs['zh-CN'] },
    en: { ...catalogs.en }
  };
}

registerCatalog(coreCatalog);
registerKnownPatterns(corePatterns);
