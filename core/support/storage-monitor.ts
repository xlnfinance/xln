import { existsSync, lstatSync, readdirSync, readFileSync, statfsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { safeStringify } from '../protocol/serialization';
import { errorMessage } from './boundary-guards';
import { writeDurableFileSync } from './durable-file-sync';

type StorageKind = 'db' | 'log' | 'temp';

type TrackedStoragePath = {
  name: string;
  kind: StorageKind;
  path: string;
};

type StorageHistoryEntry = {
  ts: number;
  freeBytes: number;
  tracked: Record<string, number>;
};

type StorageTrackedHealth = {
  name: string;
  kind: StorageKind;
  path: string;
  currentBytes: number;
  deltaBytes1h: number;
  bytesPerHour: number;
  sampleWindowMs: number;
  scanEntries: number;
  scanMs: number;
  scanTruncated: boolean;
  /** Files that LevelDB rotated after directory enumeration but before stat. */
  scanMissingEntries: number;
  scanMode: 'shallow' | 'deep';
};

export type StorageHealth = {
  ok: boolean;
  minFreeBytes: number;
  shortfallBytes: number;
  disk: {
    totalBytes: number;
    usedBytes: number;
    freeBytes: number;
  };
  tracked: StorageTrackedHealth[];
  sampledAt: number;
  historyPath: string;
  /** Why the history could not be read or written. The disk numbers above do not depend on it. */
  historyError: string | null;
};

export const parseStorageLimit = (
  value: string | undefined,
  defaultValue: number,
  name: string,
): number => {
  const parsed = value === undefined || value === '' ? defaultValue : Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`STORAGE_CONFIG_${name}_INVALID:${String(value)}`);
  }
  return parsed;
};

const MIN_DISK_FREE_BYTES = Math.max(
  1 * 1024 ** 3,
  parseStorageLimit(process.env['XLN_MIN_DISK_FREE_BYTES'], 5 * 1024 ** 3, 'MIN_DISK_FREE_BYTES'),
);
const STORAGE_HEALTH_CACHE_MS = Math.max(
  5_000,
  parseStorageLimit(process.env['XLN_STORAGE_HEALTH_CACHE_MS'], 60_000, 'HEALTH_CACHE_MS'),
);
const STORAGE_HEALTH_DEEP_SCAN = process.env['XLN_STORAGE_HEALTH_DEEP_SCAN'] === '1';
const STORAGE_HEALTH_SCAN_MAX_ENTRIES = Math.max(
  100,
  parseStorageLimit(process.env['XLN_STORAGE_HEALTH_SCAN_MAX_ENTRIES'], 2_000, 'SCAN_MAX_ENTRIES'),
);
const STORAGE_HEALTH_SCAN_MAX_DIR_ENTRIES = Math.max(
  50,
  parseStorageLimit(process.env['XLN_STORAGE_HEALTH_SCAN_MAX_DIR_ENTRIES'], 500, 'SCAN_MAX_DIR_ENTRIES'),
);
const STORAGE_HEALTH_SCAN_MAX_MS = Math.max(
  5,
  parseStorageLimit(process.env['XLN_STORAGE_HEALTH_SCAN_MAX_MS'], 25, 'SCAN_MAX_MS'),
);
const STORAGE_HISTORY_WINDOW_MS = 26 * 60 * 60 * 1000;
const STORAGE_HISTORY_STEP_MS = 10 * 60 * 1000;
const STORAGE_ONE_HOUR_MS = 60 * 60 * 1000;
const RDB_ROOT = process.env['XLN_RDB_ROOT'] || join(process.cwd(), 'db');
const JDB_ROOT = process.env['XLN_JDB_ROOT'] || join(process.cwd(), 'data');
const STORAGE_HISTORY_PATH = process.env['XLN_STORAGE_HISTORY_PATH'] || join(RDB_ROOT, 'storage-health-history.json');
const FOUNDRY_ANVIL_TMP_PATH = process.env['ANVIL_TMPDIR'] || join(homedir(), '.foundry', 'anvil', 'tmp');
const TRACKED_STORAGE_PATHS: TrackedStoragePath[] = [
  { name: 'pm2Logs', kind: 'log', path: '/root/.pm2/logs' },
  { name: 'runtimeLogs', kind: 'log', path: join(process.cwd(), 'logs') },
  { name: 'runtimeArtifacts', kind: 'log', path: join(process.cwd(), '.logs') },
  { name: 'playwrightReport', kind: 'log', path: join(process.cwd(), 'playwright-report') },
  { name: 'testResults', kind: 'log', path: join(process.cwd(), 'test-results') },
  { name: 'runtimeDb', kind: 'db', path: RDB_ROOT },
  { name: 'jurisdictionDb', kind: 'db', path: JDB_ROOT },
  { name: 'foundryAnvilTmp', kind: 'temp', path: FOUNDRY_ANVIL_TMP_PATH },
];

let cachedStorageHealth: StorageHealth | null = null;
let cachedStorageHealthAt = 0;
let inFlightStorageHealth: Promise<StorageHealth> | null = null;

export const statDiskBytes = (roots: readonly string[] = [RDB_ROOT, JDB_ROOT]): StorageHealth['disk'] => {
  const disks = roots.map(root => {
    let path = resolve(root);
    for (;;) {
      try {
        const stat = statfsSync(path);
        const totalBytes = Number(stat.blocks) * Number(stat.bsize);
        const freeBytes = Number(stat.bavail) * Number(stat.bsize);
        return { totalBytes, freeBytes, usedBytes: Math.max(0, totalBytes - freeBytes) };
      } catch (error) {
        // Before first boot, measure the filesystem that will contain the root.
        if (!isStoragePathMissingError(error) || dirname(path) === path) throw error;
        path = dirname(path);
      }
    }
  });
  const limiting = disks.sort((left, right) => left.freeBytes - right.freeBytes)[0];
  if (!limiting) throw new Error('STORAGE_DATA_ROOTS_REQUIRED');
  return limiting;
};

export const assertDiskFreeAtLeast = (freeBytes: number, requiredBytes = MIN_DISK_FREE_BYTES): void => {
  if (!Number.isFinite(freeBytes) || freeBytes < 0) {
    throw new Error(`DISK_FREE_BYTES_INVALID:${String(freeBytes)}`);
  }
  if (!Number.isFinite(requiredBytes) || requiredBytes < 0) {
    throw new Error(`DISK_REQUIRED_BYTES_INVALID:${String(requiredBytes)}`);
  }
  if (freeBytes < requiredBytes) {
    throw new Error(
      `INSUFFICIENT_DISK_FREE: free=${String(freeBytes)} required=${String(requiredBytes)} shortfall=${String(requiredBytes - freeBytes)}`,
    );
  }
};

export const getMinDiskFreeBytes = (): number => MIN_DISK_FREE_BYTES;

export const getDiskFreeShortfallBytes = (freeBytes: number, requiredBytes = MIN_DISK_FREE_BYTES): number =>
  Math.max(0, requiredBytes - freeBytes);

type PathByteScan = {
  bytes: number;
  entries: number;
  ms: number;
  truncated: boolean;
  missingEntries: number;
  mode: 'shallow' | 'deep';
};

export const isStoragePathMissingError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  (error as { code?: unknown }).code === 'ENOENT';

const scanPathBytes = (targetPath: string): PathByteScan => {
  const startedAt = Date.now();
  const mode = STORAGE_HEALTH_DEEP_SCAN ? 'deep' : 'shallow';
  let bytes = 0;
  let entries = 0;
  let truncated = false;
  let missingEntries = 0;

  // LevelDB compaction atomically replaces .log/.sst files and writer locks.
  // A child returned by readdir may therefore be gone by the following lstat.
  // That is an expected observation race, not storage corruption. Expose it
  // numerically and mark the sample partial; all other filesystem errors stay
  // loud with their original stack.
  const recordScanFailure = (path: string, phase: string, error: unknown): void => {
    truncated = true;
    if (isStoragePathMissingError(error)) {
      missingEntries += 1;
      return;
    }
    throw new Error(
      `STORAGE_SCAN_FAILED:path=${path}:phase=${phase}`,
      error instanceof Error ? { cause: error } : undefined,
    );
  };

  const deadlineReached = (): boolean => Date.now() - startedAt >= STORAGE_HEALTH_SCAN_MAX_MS;
  const canScanMore = (): boolean => entries < STORAGE_HEALTH_SCAN_MAX_ENTRIES && !deadlineReached();

  const addFileIfPresent = (path: string): void => {
    if (!canScanMore()) {
      truncated = true;
      return;
    }
    entries += 1;
    try {
      const stats = lstatSync(path);
      if (stats.isSymbolicLink()) return;
      if (stats.isFile()) {
        bytes += stats.size;
        return;
      }
      if (stats.isDirectory()) truncated = true;
    } catch (error) {
      recordScanFailure(path, 'path', error);
    }
  };

  if (!existsSync(targetPath)) {
    return { bytes: 0, entries: 0, ms: Date.now() - startedAt, truncated: false, missingEntries, mode };
  }

  if (!STORAGE_HEALTH_DEEP_SCAN) {
    try {
      const stats = lstatSync(targetPath);
      entries += 1;
      if (stats.isSymbolicLink()) return { bytes: 0, entries, ms: Date.now() - startedAt, truncated: false, missingEntries, mode };
      if (stats.isFile()) return { bytes: stats.size, entries, ms: Date.now() - startedAt, truncated: false, missingEntries, mode };
      if (!stats.isDirectory()) return { bytes: 0, entries, ms: Date.now() - startedAt, truncated: false, missingEntries, mode };
      const names = readdirSync(targetPath);
      if (names.length > STORAGE_HEALTH_SCAN_MAX_DIR_ENTRIES) truncated = true;
      for (const name of names.slice(0, STORAGE_HEALTH_SCAN_MAX_DIR_ENTRIES)) {
        addFileIfPresent(join(targetPath, name));
      }
    } catch (error) {
      recordScanFailure(targetPath, 'shallow', error);
      return { bytes, entries, ms: Date.now() - startedAt, truncated, missingEntries, mode };
    }
    return { bytes, entries, ms: Date.now() - startedAt, truncated, missingEntries, mode };
  }

  const stack = [targetPath];
  while (stack.length > 0 && canScanMore()) {
    const current = stack.pop();
    if (current === undefined) break;
    entries += 1;
    try {
      const stats = lstatSync(current);
      if (stats.isSymbolicLink()) continue;
      if (stats.isFile()) {
        bytes += stats.size;
        continue;
      }
      if (!stats.isDirectory()) continue;
      const names = readdirSync(current);
      if (names.length > STORAGE_HEALTH_SCAN_MAX_DIR_ENTRIES) truncated = true;
      for (const name of names.slice(0, STORAGE_HEALTH_SCAN_MAX_DIR_ENTRIES)) {
        stack.push(join(current, name));
      }
    } catch (error) {
      recordScanFailure(current, 'deep', error);
    }
  }
  if (stack.length > 0 || !canScanMore()) truncated = true;
  return { bytes, entries, ms: Date.now() - startedAt, truncated, missingEntries, mode };
};

export const parseStorageHistory = (
  text: string,
  source = STORAGE_HISTORY_PATH,
): StorageHistoryEntry[] => {
  try {
    const raw = JSON.parse(text) as unknown;
    if (!Array.isArray(raw)) throw new Error('expected an array');
    for (const [index, entry] of raw.entries()) {
      const valid = typeof entry === 'object'
        && entry !== null
        && typeof (entry as StorageHistoryEntry).ts === 'number'
        && Number.isFinite((entry as StorageHistoryEntry).ts)
        && typeof (entry as StorageHistoryEntry).freeBytes === 'number'
        && Number.isFinite((entry as StorageHistoryEntry).freeBytes)
        && typeof (entry as StorageHistoryEntry).tracked === 'object'
        && (entry as StorageHistoryEntry).tracked !== null;
      if (!valid) throw new Error(`invalid entry at index ${index}`);
    }
    return raw as StorageHistoryEntry[];
  } catch (error) {
    throw new Error(
      `STORAGE_HISTORY_INVALID:path=${source}:` +
      `${error instanceof Error ? error.message : String(error)}`,
      error instanceof Error ? { cause: error } : undefined,
    );
  }
};

const readStorageHistory = (): StorageHistoryEntry[] => {
  if (!existsSync(STORAGE_HISTORY_PATH)) return [];
  return parseStorageHistory(readFileSync(STORAGE_HISTORY_PATH, 'utf8'));
};

const writeStorageHistory = (entries: StorageHistoryEntry[]): void => {
  try {
    writeDurableFileSync(STORAGE_HISTORY_PATH, safeStringify(entries));
  } catch (error) {
    throw new Error(`STORAGE_HISTORY_WRITE_FAILED:path=${STORAGE_HISTORY_PATH}:${errorMessage(error)}`, { cause: error });
  }
};

const buildStorageHealth = (options: { writeHistory: boolean } = { writeHistory: true }): StorageHealth => {
  const sampledAt = Date.now();
  const disk = statDiskBytes();
  const scans = Object.fromEntries(
    TRACKED_STORAGE_PATHS.map((entry) => [entry.name, scanPathBytes(entry.path)] as const),
  );
  const currentTracked = Object.fromEntries(
    Object.entries(scans).map(([name, scan]) => [name, scan.bytes] as const),
  );

  const nextHistory: StorageHistoryEntry[] = [{ ts: sampledAt, freeBytes: disk.freeBytes, tracked: currentTracked }];
  let historyError: string | null = null;
  try {
    // A point from the future, after the clock was set back, must not hold up the next one.
    nextHistory.unshift(...readStorageHistory().filter(({ ts }) =>
      ts <= sampledAt && sampledAt - ts <= STORAGE_HISTORY_WINDOW_MS));
    const previous = nextHistory.at(-2);
    if (options.writeHistory && (!previous || sampledAt - previous.ts >= STORAGE_HISTORY_STEP_MS)) {
      writeStorageHistory(nextHistory);
    }
  } catch (error) {
    historyError = errorMessage(error);
  }

  const tracked = TRACKED_STORAGE_PATHS.map((entry): StorageTrackedHealth => {
    const scan = scans[entry.name] ?? {
      bytes: 0,
      entries: 0,
      ms: 0,
      truncated: true,
      missingEntries: 0,
      mode: STORAGE_HEALTH_DEEP_SCAN ? 'deep' as const : 'shallow' as const,
    };
    const currentBytes = currentTracked[entry.name] ?? 0;
    const baseline =
      nextHistory.find((sample) => sampledAt - sample.ts <= STORAGE_ONE_HOUR_MS && typeof sample.tracked[entry.name] === 'number')
      ?? nextHistory[0]
      ?? null;
    const baselineBytes = baseline ? baseline.tracked[entry.name] ?? currentBytes : currentBytes;
    const sampleWindowMs = baseline ? Math.max(0, sampledAt - baseline.ts) : 0;
    const deltaBytes1h = currentBytes - baselineBytes;
    const bytesPerHour = sampleWindowMs > 0
      ? Math.round((deltaBytes1h * STORAGE_ONE_HOUR_MS) / sampleWindowMs)
      : 0;
    return {
      name: entry.name,
      kind: entry.kind,
      path: entry.path,
      currentBytes,
      deltaBytes1h,
      bytesPerHour,
      sampleWindowMs,
      scanEntries: scan.entries,
      scanMs: scan.ms,
      scanTruncated: scan.truncated,
      scanMissingEntries: scan.missingEntries,
      scanMode: scan.mode,
    };
  });

  return {
    ok: disk.freeBytes >= MIN_DISK_FREE_BYTES,
    minFreeBytes: MIN_DISK_FREE_BYTES,
    shortfallBytes: getDiskFreeShortfallBytes(disk.freeBytes),
    disk,
    tracked,
    sampledAt,
    historyPath: STORAGE_HISTORY_PATH,
    historyError,
  };
};

export const getStorageHealth = async (): Promise<StorageHealth> => {
  const now = Date.now();
  if (cachedStorageHealth && now - cachedStorageHealthAt < STORAGE_HEALTH_CACHE_MS) {
    return cachedStorageHealth;
  }
  if (inFlightStorageHealth) {
    return inFlightStorageHealth;
  }
  inFlightStorageHealth = Promise.resolve().then(() => {
    const next = buildStorageHealth();
    cachedStorageHealth = next;
    cachedStorageHealthAt = Date.now();
    return next;
  }).finally(() => {
    inFlightStorageHealth = null;
  });
  return inFlightStorageHealth;
};

export const getStorageHealthSnapshotSync = (): StorageHealth => {
  const now = Date.now();
  if (cachedStorageHealth && now - cachedStorageHealthAt < STORAGE_HEALTH_CACHE_MS) {
    return cachedStorageHealth;
  }
  const next = buildStorageHealth();
  cachedStorageHealth = next;
  cachedStorageHealthAt = now;
  return next;
};

export const getStorageHealthSnapshotReadOnlySync = (): StorageHealth =>
  buildStorageHealth({ writeHistory: false });

export const assertMinDiskFree = (): void => {
  const disk = statDiskBytes();
  assertDiskFreeAtLeast(disk.freeBytes);
};

const toGiB = (bytes: number): number => Math.round((bytes / 1024 ** 3) * 100) / 100;

/** Converts the storage gate's byte-accurate result into public health units. */
export const buildDiskSummary = (storage: StorageHealth) => {
  const totalBytes = Number(storage.disk.totalBytes || 0);
  const usedBytes = Number(storage.disk.usedBytes || 0);
  const freeBytes = Number(storage.disk.freeBytes || 0);
  const shortfallBytes = Number(storage.shortfallBytes || 0);
  return {
    ok: storage.ok,
    minFreeBytes: storage.minFreeBytes,
    shortfallBytes,
    freeBytes,
    usedBytes,
    totalBytes,
    shortfallGiB: toGiB(shortfallBytes),
    freeGiB: toGiB(freeBytes),
    usedGiB: toGiB(usedBytes),
    totalGiB: toGiB(totalBytes),
    usedPct: totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 10_000) / 100 : 0,
  };
};
