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
const messageKeys = { 'zh-CN': new Map(), en: new Map() };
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
  for (const loc of SUPPORTED) {
    const other = loc === 'en' ? 'zh-CN' : 'en';
    for (const [key, value] of Object.entries(catalog[loc] || {})) {
      if (typeof value !== 'string' || !value || value.includes('{')) continue;
      const existing = messageKeys[loc].get(value);
      if (!existing || (!catalogs[other][existing] && catalogs[other][key])) {
        messageKeys[loc].set(value, key);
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
    if (duplicate) continue;
    // Codes and port numbers use the same single parameter on both sides.
    // Validate reconstructed messages against the original narrow pattern.
    const parts = catalogs.en[entry.key]?.split(/\{(code|port)\}/);
    const reverse = parts?.length === 3
      ? { prefix: parts[0], name: parts[1], suffix: parts[2] } : null;
    knownPatterns.push({ ...entry, reverse });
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
  if (typeof text !== 'string' || !text || text.length > MAX_PATTERN_INPUT) return text;
  const loc = SUPPORTED_SET.has(localeOverride) ? localeOverride : activeLocale;
  const source = loc === 'en' ? 'zh-CN' : 'en';
  for (const prefix of [PEER_PREFIX_ZH, PEER_PREFIX_EN]) {
    if (!text.startsWith(prefix)) continue;
    const localizedPrefix = catalogs[loc]['session.peerErrorPrefix'] ||
      (loc === 'en' ? PEER_PREFIX_EN : PEER_PREFIX_ZH);
    return localizedPrefix + translateKnownMessage(text.slice(prefix.length), loc);
  }

  const exactKey = messageKeys[source].get(text);
  if (exactKey && catalogs[loc][exactKey]) return catalogs[loc][exactKey];

  for (const entry of knownPatterns) {
    if (source === 'en' && entry.reverse) {
      const { prefix, name, suffix } = entry.reverse;
      if (text.startsWith(prefix) && text.endsWith(suffix)) {
        const value = text.slice(prefix.length, text.length - suffix.length);
        const candidate = t(entry.key, { [name]: value }, loc);
        if (entry.pattern.test(candidate)) return candidate;
      }
      continue;
    }
    const match = (source === 'en' ? entry.patternEn : entry.pattern)?.exec(text);
    if (!match) continue;
    if (typeof entry.translate === 'function') {
      const out = entry.translate(match, loc);
      if (typeof out === 'string') return out;
    } else if (typeof entry.key === 'string') {
      const vars = typeof entry.map === 'function' ? entry.map(match) : (match.groups || {});
      return t(entry.key, vars, loc);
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
