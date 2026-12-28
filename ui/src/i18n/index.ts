/**
 * Lightweight, zero-dependency external-JSON i18n runtime for the React wallet.
 *
 * English (`en.json`) is canonical and eagerly imported so the first paint has
 * zero flicker and full TypeScript key inference. All 9 other locales load
 * lazily via static-keyed dynamic imports, producing separate hashed chunks
 * that `ui/tools/offline-copy.ts` automatically caches for offline use.
 */
import en from './locales/en.json';

export const DEFAULT_LOCALE = 'en' as const;

export const SUPPORTED_LOCALES = [
  'en',
  'ru',
  'zh',
  'ja',
  'ko',
  'es',
  'fr',
  'de',
  'pt',
  'tr',
] as const;

export type Locale = (typeof SUPPORTED_LOCALES)[number];

export const LOCALE_LABELS: Readonly<Record<Locale, string>> = {
  en: 'English',
  ru: 'Русский',
  zh: '中文',
  ja: '日本語',
  ko: '한국어',
  es: 'Español',
  fr: 'Français',
  de: 'Deutsch',
  pt: 'Português',
  tr: 'Türkçe',
};

type Dict = Readonly<Record<string, Readonly<Record<string, string>>>>;

type LeafKey<T> = {
  [NS in keyof T & string]: `${NS}.${keyof T[NS] & string}`;
}[keyof T & string];

export type TranslationKey = LeafKey<typeof en>;

export type TranslationVars = Readonly<Record<string, string | number>>;

const STORAGE_KEY = 'xln-locale';

const LOADERS: Readonly<Record<Exclude<Locale, 'en'>, () => Promise<{ default: Dict }>>> = {
  ru: () => import('./locales/ru.json'),
  zh: () => import('./locales/zh.json'),
  ja: () => import('./locales/ja.json'),
  ko: () => import('./locales/ko.json'),
  es: () => import('./locales/es.json'),
  fr: () => import('./locales/fr.json'),
  de: () => import('./locales/de.json'),
  pt: () => import('./locales/pt.json'),
  tr: () => import('./locales/tr.json'),
};

const cache = new Map<Locale, Dict>([['en', en as Dict]]);
const listeners = new Set<() => void>();
const warnedMissing = new Set<string>();

const isLocale = (value: string | null): value is Locale =>
  value !== null && (SUPPORTED_LOCALES as readonly string[]).includes(value);

const detectInitialLocale = (): Locale => {
  if (typeof window === 'undefined') return DEFAULT_LOCALE;
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (isLocale(saved)) return saved;
  } catch {
    // Ignore storage access errors in restricted webviews.
  }
  return DEFAULT_LOCALE;
};

let currentLocale: Locale = DEFAULT_LOCALE;
let currentDict: Dict = en as Dict;
let version = 0;
let initialized = false;

const notify = (): void => {
  version += 1;
  for (const listener of listeners) listener();
};

const applyDocumentLang = (locale: Locale): void => {
  if (typeof document !== 'undefined') document.documentElement.lang = locale;
};

const lookup = (dict: Dict, key: string): string | undefined => {
  const dot = key.indexOf('.');
  if (dot <= 0) return undefined;
  const ns = key.slice(0, dot);
  const name = key.slice(dot + 1);
  return dict[ns]?.[name];
};

const interpolate = (template: string, vars?: TranslationVars): string => {
  if (!vars) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) =>
    Object.hasOwn(vars, name) ? String(vars[name]) : match,
  );
};

export const initI18n = (): void => {
  if (initialized) return;
  initialized = true;
  const initial = detectInitialLocale();
  applyDocumentLang(initial);
  if (initial !== DEFAULT_LOCALE) void setLocale(initial);
};

export const getLocale = (): Locale => currentLocale;

export const getI18nVersion = (): number => version;

export const subscribeI18n = (listener: () => void): (() => void) => {
  initI18n();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

let requestedLocale: Locale = DEFAULT_LOCALE;

export const setLocale = async (next: Locale): Promise<void> => {
  requestedLocale = next;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // Ignore storage quota / privacy mode failures.
    }
  }
  const cached = cache.get(next);
  if (cached) {
    currentLocale = next;
    currentDict = cached;
    applyDocumentLang(next);
    notify();
    return;
  }
  if (next === 'en') {
    currentLocale = 'en';
    currentDict = en as Dict;
    applyDocumentLang('en');
    notify();
    return;
  }
  try {
    const loader = LOADERS[next];
    const mod = await loader();
    const loaded = mod.default;
    cache.set(next, loaded);
    // Guard against a rapid second switch resolving out of order.
    if (requestedLocale === next) {
      currentLocale = next;
      currentDict = loaded;
      applyDocumentLang(next);
      notify();
    }
  } catch (error) {
    console.warn(`[i18n] failed to load locale "${next}"`, error);
  }
};

export const t = (key: TranslationKey | (string & {}), vars?: TranslationVars): string => {
  const value = lookup(currentDict, key) ?? lookup(en as Dict, key);
  if (value === undefined) {
    if (!warnedMissing.has(key)) {
      warnedMissing.add(key);
      console.warn(`[i18n] missing key: ${key}`);
    }
    return key;
  }
  return interpolate(value, vars);
};
