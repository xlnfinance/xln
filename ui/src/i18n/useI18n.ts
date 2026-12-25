import { useSyncExternalStore } from 'react';
import {
  getI18nVersion,
  getLocale,
  setLocale,
  subscribeI18n,
  t,
  type Locale,
  type TranslationKey,
  type TranslationVars,
} from './index';

export type UseI18nResult = Readonly<{
  locale: Locale;
  setLocale: (next: Locale) => Promise<void>;
  t: (key: TranslationKey | (string & {}), vars?: TranslationVars) => string;
}>;

export function useI18n(): UseI18nResult {
  // Reading the snapshot subscribes the component to locale switches.
  useSyncExternalStore(subscribeI18n, getI18nVersion, getI18nVersion);
  return {
    locale: getLocale(),
    setLocale,
    t,
  };
}
