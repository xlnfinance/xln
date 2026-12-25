/**
 * Validates every external locale JSON file under `ui/src/i18n/locales/`:
 * 1. Valid JSON object of `{ namespace: { key: string } }`.
 * 2. Exact key parity with canonical `en.json` (no missing or stale keys).
 * 3. Non-empty, non-whitespace-only values.
 * 4. Exact `{{var}}` placeholder parity per key.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const LOCALES = ['en', 'ru', 'zh', 'ja', 'ko', 'es', 'fr', 'de', 'pt', 'tr'] as const;
const LOCALES_DIR = join(import.meta.dir, '../src/i18n/locales');

type Dict = Record<string, Record<string, string>>;

const readLocale = (locale: string): Dict => {
  const path = join(LOCALES_DIR, `${locale}.json`);
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`I18N_LOCALE_NOT_OBJECT:${locale}`);
  }
  return parsed as Dict;
};

const flatten = (dict: Dict, locale: string): Map<string, string> => {
  const out = new Map<string, string>();
  for (const [ns, entries] of Object.entries(dict)) {
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
      throw new Error(`I18N_NAMESPACE_NOT_OBJECT:${locale}.${ns}`);
    }
    for (const [key, value] of Object.entries(entries)) {
      if (typeof value !== 'string') {
        throw new Error(`I18N_VALUE_NOT_STRING:${locale}.${ns}.${key}`);
      }
      if (value.trim().length === 0) {
        throw new Error(`I18N_EMPTY_VALUE:${locale}.${ns}.${key}`);
      }
      out.set(`${ns}.${key}`, value);
    }
  }
  return out;
};

const placeholdersOf = (text: string): string => {
  const found = new Set<string>();
  for (const match of text.matchAll(/\{\{(\w+)\}\}/g)) {
    if (match[1]) found.add(match[1]);
  }
  return [...found].sort().join(',');
};

const canonical = flatten(readLocale('en'), 'en');
const errors: string[] = [];

for (const locale of LOCALES) {
  if (locale === 'en') continue;
  const entries = flatten(readLocale(locale), locale);
  for (const [key, enValue] of canonical) {
    const localized = entries.get(key);
    if (localized === undefined) {
      errors.push(`${locale}: missing key ${key}`);
      continue;
    }
    const enVars = placeholdersOf(enValue);
    const locVars = placeholdersOf(localized);
    if (enVars !== locVars) {
      errors.push(`${locale}: placeholder mismatch at ${key} (expected "${enVars}", got "${locVars}")`);
    }
  }
  for (const key of entries.keys()) {
    if (!canonical.has(key)) {
      errors.push(`${locale}: extra stale key ${key}`);
    }
  }
}

if (errors.length > 0) {
  console.error(`check-i18n failed (${errors.length} issues):\n${errors.join('\n')}`);
  process.exit(1);
}

console.log(`check-i18n OK: ${LOCALES.length} locales × ${canonical.size} keys (${LOCALES.length * canonical.size} strings)`);
