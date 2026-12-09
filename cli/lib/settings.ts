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

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const readOwnNonEmptyString = (obj: Record<string, unknown>, key: string): string | undefined => {
  if (!Object.prototype.hasOwnProperty.call(obj, key)) return undefined;
  const value = obj[key];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const normalizeApiBase = (raw: string | undefined, fallback: string): string => {
  const candidate = raw ?? fallback;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return fallback.replace(/\/+$/, '');
    }
    return candidate.replace(/\/+$/, '');
  } catch {
    return fallback.replace(/\/+$/, '');
  }
};

const normalizeProfileName = (raw: string | undefined, fallback: string): string => {
  if (!raw || raw === '.' || raw === '..' || /[/\\\x00-\x1f]/.test(raw)) {
    return fallback;
  }
  return raw;
};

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

export const loadSettings = async (): Promise<CliSettings> => {
  const defaults = defaultSettings();
  try {
    const raw = await readFile(settingsPath(defaults.homeDir), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      return defaults;
    }
    const rawBarStyle = readOwnNonEmptyString(parsed, 'barStyle');
    const barStyle: BarStyle = rawBarStyle === 'twin' ? 'twin' : 'closed';
    return {
      barStyle,
      apiBase: normalizeApiBase(readOwnNonEmptyString(parsed, 'apiBase'), defaults.apiBase),
      dbPath: readOwnNonEmptyString(parsed, 'dbPath') ?? defaults.dbPath,
      homeDir: defaults.homeDir,
      socketPath: readOwnNonEmptyString(parsed, 'socketPath') ?? defaults.socketPath,
      profileName: normalizeProfileName(readOwnNonEmptyString(parsed, 'profileName'), defaults.profileName),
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
