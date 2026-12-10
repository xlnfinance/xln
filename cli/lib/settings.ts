import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type BarStyle = 'closed' | 'twin';

export type CliSettings = {
  barStyle: BarStyle;
  apiBase: string;
  dbPath: string;
  homeDir: string;
  socketPath: string;
  profileName: string;
};

const DEFAULT_API_BASE = process.env['XLN_API_BASE']?.trim() || 'https://xln.finance';

export const resolveCliHome = (): string =>
  process.env['XLN_HOME']?.trim() || join(homedir(), '.xln');

export const defaultSettings = (): CliSettings => {
  const homeDir = resolveCliHome();
  return {
    barStyle: 'closed',
    apiBase: DEFAULT_API_BASE,
    dbPath: process.env['XLN_DB_PATH']?.trim() || join(homeDir, 'db'),
    homeDir,
    socketPath: process.env['XLN_CLI_SOCKET']?.trim() || join(homeDir, 'daemon.sock'),
    profileName: 'wallet',
  };
};

const settingsPath = (homeDir: string): string => join(homeDir, 'settings.json');

const nonEmptyString = (value: unknown, fallback: string): string => {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : fallback;
};

const safeApiBase = (value: unknown, fallback: string): string => {
  const candidate = nonEmptyString(value, fallback).replace(/\/+$/, '');
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return fallback.replace(/\/+$/, '');
    return candidate;
  } catch {
    return fallback.replace(/\/+$/, '');
  }
};

export const loadSettings = async (): Promise<CliSettings> => {
  const defaults = defaultSettings();
  try {
    const raw = await readFile(settingsPath(defaults.homeDir), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return defaults;
    }
    const record = parsed as Record<string, unknown>;
    const barStyle: BarStyle = record['barStyle'] === 'twin' ? 'twin' : 'closed';
    return {
      barStyle,
      apiBase: safeApiBase(record['apiBase'], defaults.apiBase),
      dbPath: nonEmptyString(record['dbPath'], defaults.dbPath),
      homeDir: defaults.homeDir,
      socketPath: nonEmptyString(record['socketPath'], defaults.socketPath),
      profileName: nonEmptyString(record['profileName'], defaults.profileName),
    };
  } catch {
    return defaults;
  }
};

export const saveSettings = async (settings: CliSettings): Promise<void> => {
  await mkdir(settings.homeDir, { recursive: true });
  const payload = {
    barStyle: settings.barStyle,
    apiBase: settings.apiBase,
    dbPath: settings.dbPath,
    socketPath: settings.socketPath,
    profileName: settings.profileName,
  };
  await writeFile(settingsPath(settings.homeDir), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
};
