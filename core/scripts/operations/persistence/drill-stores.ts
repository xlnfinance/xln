#!/usr/bin/env bun
/**
 * Rehearses a restore. It copies the state folder of a stopped service, proves that the copy is equal, and opens only
 * the copy: every Runtime store must replay to its recorded hash, and an exchange ledger must fit its daemon's store.
 * With --older-release it also shows whether that release could take over the same stores.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

import { deriveSignerAddressSync } from '../../../account/crypto';
import type { PersistenceInspectionSummary } from '../../../node/storage/read/persistence-inspect';
import { safeStringify } from '../../../protocol/serialization';
import { errorMessage } from '../../../support/boundary-guards';
import { childSecretFdEnv, readInheritedChildSecrets } from '../../../support/process/child-secrets';

const RELEASE = resolve(import.meta.dir, '../../../..');
const INSPECTOR = 'core/scripts/operations/diagnostics/inspect-persistence.ts';
const STORE = /^(0x[0-9a-f]{40})-wal$/;

type Store = { folder: string; runtimeId: string };
type Tip = { height: number; stateHash: string };

const USAGE = `Usage:
  bun run drill:stores --state <folder of the stopped service> --scratch <new folder> [--older-release <folder>] < seeds

Private stdin (XLN_CHILD_SECRET_FD=0) holds one JSON object. Each value is the seed of one Runtime. The names are free.
The scratch folder then holds a copy of all state. Remove it when the drill is over.`;

const parseArgs = (argv: string[]) => {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const [name, value] = [argv[index], argv[index + 1]];
    if (!name || !['--state', '--scratch', '--older-release'].includes(name) || !value || value.startsWith('--')) {
      throw new Error(`STORE_DRILL_ARGUMENT_INVALID:${String(name)}\n${USAGE}`);
    }
    values.set(name, resolve(value));
  }
  const [state, scratch] = [values.get('--state'), values.get('--scratch')];
  if (!state || !scratch) throw new Error(USAGE);
  return {
    state: realpathSync(state),
    scratch: join(realpathSync(dirname(scratch)), basename(scratch)),
    olderRelease: values.get('--older-release'),
  };
};

const files = (folder: string): string[] =>
  readdirSync(folder, { withFileTypes: true, recursive: true })
    .filter(entry => !entry.isDirectory())
    .map(entry => join(entry.parentPath, entry.name))
    .sort();

const pidIsAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    throw error;
  }
};

/** A crash leaves the lock of a dead process behind. Its store is complete up to the last committed frame. */
const assertStopped = (state: string): void => {
  for (const path of files(state).filter(file => file.endsWith('-writer.lock'))) {
    const pid = Number((JSON.parse(readFileSync(path, 'utf8')) as { pid?: unknown }).pid);
    if (!Number.isSafeInteger(pid) || pid <= 0 || pidIsAlive(pid)) throw new Error(`STORE_DRILL_STATE_IN_USE:${path}`);
  }
};

const digest = (folder: string): string => {
  const hash = createHash('sha256');
  for (const path of files(folder)) {
    hash.update(`${relative(folder, path)}\0${createHash('sha256').update(readFileSync(path)).digest('hex')}\n`);
  }
  return hash.digest('hex');
};

const copyState = (state: string, scratch: string): string => {
  // A copy inside the source would copy itself, and one over an earlier copy would mix two moments.
  if (existsSync(scratch) || scratch.startsWith(`${state}${sep}`)) throw new Error(`STORE_DRILL_SCRATCH_NOT_NEW:${scratch}`);
  assertStopped(state);
  const before = digest(state);
  mkdirSync(scratch, { mode: 0o700 });
  cpSync(state, scratch, { recursive: true });
  if (digest(state) !== before) throw new Error('STORE_DRILL_STATE_CHANGED_DURING_COPY');
  if (digest(scratch) !== before) throw new Error('STORE_DRILL_COPY_DIFFERS');
  return before;
};

const findStores = (scratch: string): Store[] =>
  readdirSync(scratch, { withFileTypes: true, recursive: true }).flatMap(entry => {
    const runtimeId = entry.isDirectory() ? STORE.exec(entry.name)?.[1] : undefined;
    return runtimeId ? [{ folder: entry.parentPath, runtimeId }] : [];
  });

const run = (release: string, args: string[], dbPath: string, seed?: string) => {
  const env: NodeJS.ProcessEnv = { ...process.env, XLN_DB_PATH: dbPath };
  const result = spawnSync(process.execPath, args, {
    cwd: release,
    env: seed ? { ...env, ...childSecretFdEnv() } : env,
    input: seed ? safeStringify({ runtimeSeed: seed }) : '',
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return result;
};

/** What this release reads from the store, or the reason why it refuses. */
const replay = (release: string, { folder, runtimeId }: Store, seed: string): Tip | string => {
  const args = [INSPECTOR, '--runtime-id', runtimeId, '--verify', '--strict', '--json'];
  const { status, stdout, stderr } = run(release, args, folder, seed);
  if (status !== 0 && !stdout.trim()) {
    const reason = /inspect-persistence failed: (.*)/.exec(stderr)?.[1];
    // Anything else is a broken release folder and says nothing about the store.
    if (!reason) throw new Error(`STORE_DRILL_RELEASE_CANNOT_RUN:${release}:${stderr.trim().slice(-500)}`);
    return reason;
  }
  const report = JSON.parse(stdout) as PersistenceInspectionSummary;
  const { verification } = report;
  if (status !== 0 || !verification?.ok || verification.restoredHeight !== report.latestHeight) {
    return report.issues.filter(issue => issue.severity !== 'info').map(issue => issue.code).join(',') || 'NOT_VERIFIED';
  }
  return { height: report.latestHeight, stateHash: verification.actualStateHash };
};

const requireTip = (store: Store, result: Tip | string, code: string): Tip => {
  if (typeof result === 'string') throw new Error(`${code}:${store.runtimeId}:${result}`);
  return result;
};

const drillStore = (store: Store, seed: string, olderRelease: string | undefined) => {
  const tip = requireTip(store, replay(RELEASE, store, seed), 'STORE_DRILL_REPLAY_FAILED');
  if (!olderRelease) return tip;
  const older = replay(olderRelease, store, seed);
  if (typeof older !== 'string' && (older.height !== tip.height || older.stateHash !== tip.stateHash)) {
    throw new Error(`STORE_DRILL_OLDER_RELEASE_READS_OTHER_STATE:${store.runtimeId}`);
  }
  // Whatever the older release did to the copy, this one must still find the same state.
  const after = requireTip(store, replay(RELEASE, store, seed), 'STORE_DRILL_OLDER_RELEASE_DAMAGED_STORE');
  if (after.height !== tip.height || after.stateHash !== tip.stateHash) {
    throw new Error(`STORE_DRILL_OLDER_RELEASE_CHANGED_STORE:${store.runtimeId}`);
  }
  return { ...tip, olderRelease: typeof older === 'string' ? `refuses: ${older}` : 'works' };
};

const drillLedger = (ledger: string, stores: readonly Store[], seeds: ReadonlyMap<string, string>) => {
  const folder = join(dirname(ledger), 'daemon-db');
  const [daemon, second] = stores.filter(store => store.folder === folder);
  if (!daemon || second) throw new Error(`STORE_DRILL_LEDGER_WITHOUT_ITS_DAEMON:${ledger}`);
  const args = ['core/scripts/operations/persistence/check-custody-copy.ts', daemon.runtimeId, ledger];
  const { status, stdout, stderr } = run(RELEASE, args, folder, seeds.get(daemon.runtimeId));
  if (status !== 0) throw new Error(`STORE_DRILL_LEDGER_REFUSED:${stderr.trim().slice(-500)}`);
  return JSON.parse(stdout.trim().split('\n').at(-1) ?? '') as Record<string, unknown>;
};

const main = (): void => {
  const { state, scratch, olderRelease } = parseArgs(process.argv.slice(2));
  const seeds = new Map(Object.values(readInheritedChildSecrets())
    .map(seed => [deriveSignerAddressSync(seed.trim(), '1').toLowerCase(), seed.trim()]));
  const sha256 = copyState(state, scratch);
  const stores = findStores(scratch);
  if (stores.length === 0) throw new Error(`STORE_DRILL_NO_STORES:${state}`);
  const runtimes = stores.map(store => {
    const seed = seeds.get(store.runtimeId);
    if (!seed) throw new Error(`STORE_DRILL_SEED_MISSING:${store.runtimeId}`);
    return { store: relative(scratch, store.folder), runtimeId: store.runtimeId, ...drillStore(store, seed, olderRelease) };
  });
  const ledgers = files(scratch).filter(path => basename(path) === 'custody.sqlite')
    .map(path => ({ ledger: relative(scratch, path), ...drillLedger(path, stores, seeds) }));
  console.log(safeStringify({ sha256, runtimes, ledgers }, 2));
};

try {
  main();
} catch (error) {
  console.error(`drill-stores failed: ${errorMessage(error)}`);
  process.exit(1);
}
