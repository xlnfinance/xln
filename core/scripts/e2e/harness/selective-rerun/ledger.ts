/**
 * Durable local gate that forces every observed scenario/E2E failure through
 * one exact green rerun before another broad run may start. The ledger is QA
 * local evidence only; it never enters Runtime, Entity, Account, or protocol state.
 */

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';

import { safeStringify } from '../../../../protocol/serialization';
import { SVELTE_SPECS } from '../../../../qa/flow/catalog';
import { record } from '../../../../support/boundary-guards';
import { shellQuote } from '../e2e-failure-capsule';

const LEDGER_VERSION = 1;
/** A run started from the QA page neither blocks nor clears the ledger of the release checks. */
const DEFAULT_LEDGER_PATH = process.env['XLN_FLOW_RERUN_LEDGER']
  || resolve(process.cwd(), '.logs', 'qa', 'selective-reruns.json');
const CODE_HASH_PATTERN = /^[0-9a-f]{64}$/;
const LOCK_RETRY_COUNT = 100;
const LOCK_RETRY_MS = 10;
const INCOMPLETE_LOCK_STALE_MS = 30_000;

export type SelectiveRerunKind = 'scenario' | 'e2e';

export type SelectiveRerunEntry = Readonly<{
  kind: SelectiveRerunKind;
  target: string;
  failedCodeHash: string;
  failedAt: string;
  reason: string;
}>;

type SelectiveRerunLedger = Readonly<{
  version: typeof LEDGER_VERSION;
  unresolved: readonly SelectiveRerunEntry[];
}>;

const requireExactKeys = (
  record: Readonly<Record<string, unknown>>,
  expected: readonly string[],
  label: string,
): void => {
  const actual = Object.keys(record).sort();
  const canonical = [...expected].sort();
  if (actual.length !== canonical.length || actual.some((key, index) => key !== canonical[index])) {
    throw new Error(`${label}_FIELDS_INVALID:${actual.join(',')}`);
  }
};

const requireText = (value: unknown, label: string, maxLength: number): string => {
  if (typeof value !== 'string' || value.length < 1 || value.length > maxLength || /[\r\n]/.test(value)) {
    throw new Error(`${label}_INVALID`);
  }
  return value;
};

const decodeEntry = (value: unknown, index: number): SelectiveRerunEntry => {
  const label = `SELECTIVE_RERUN_ENTRY_${index}`;
  const entry = record(value, `${label}_RECORD_REQUIRED`);
  requireExactKeys(entry, ['kind', 'target', 'failedCodeHash', 'failedAt', 'reason'], label);
  const kind = entry['kind'];
  if (kind !== 'scenario' && kind !== 'e2e') throw new Error(`${label}_KIND_INVALID`);
  const target = requireText(entry['target'], `${label}_TARGET`, 1000);
  const failedCodeHash = requireText(entry['failedCodeHash'], `${label}_CODE_HASH`, 64);
  if (!CODE_HASH_PATTERN.test(failedCodeHash)) throw new Error(`${label}_CODE_HASH_INVALID`);
  return {
    kind,
    target,
    failedCodeHash,
    failedAt: requireText(entry['failedAt'], `${label}_FAILED_AT`, 64),
    reason: requireText(entry['reason'], `${label}_REASON`, 500),
  };
};

const decodeLedger = (value: unknown): SelectiveRerunLedger => {
  const ledger = record(value, 'SELECTIVE_RERUN_LEDGER_RECORD_REQUIRED');
  requireExactKeys(ledger, ['version', 'unresolved'], 'SELECTIVE_RERUN_LEDGER');
  if (ledger['version'] !== LEDGER_VERSION) throw new Error('SELECTIVE_RERUN_LEDGER_VERSION_INVALID');
  if (!Array.isArray(ledger['unresolved'])) throw new Error('SELECTIVE_RERUN_LEDGER_UNRESOLVED_INVALID');
  const unresolved = ledger['unresolved'].map(decodeEntry);
  const keys = new Set<string>();
  for (const entry of unresolved) {
    const key = `${entry.kind}\0${entry.target}`;
    if (keys.has(key)) throw new Error(`SELECTIVE_RERUN_LEDGER_DUPLICATE:${entry.kind}:${entry.target}`);
    keys.add(key);
  }
  return { version: LEDGER_VERSION, unresolved };
};

export const readSelectiveRerunLedger = (path = DEFAULT_LEDGER_PATH): SelectiveRerunLedger => {
  try {
    return decodeLedger(JSON.parse(readFileSync(path, 'utf8')) as unknown);
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String((error as NodeJS.ErrnoException).code ?? '') : '';
    if (code === 'ENOENT') return { version: LEDGER_VERSION, unresolved: [] };
    throw new Error(`SELECTIVE_RERUN_LEDGER_INVALID:${path}`, { cause: error });
  }
};

const writeLedger = (ledger: SelectiveRerunLedger, path: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${String(process.pid)}.tmp`;
  try {
    writeFileSync(temporary, `${safeStringify(ledger, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
};

const waitForLedgerLock = (): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_RETRY_MS);
};

const processIsAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String((error as NodeJS.ErrnoException).code ?? '') : '';
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    throw error;
  }
};

const removeStaleLedgerLock = (lockPath: string): boolean => {
  try {
    const raw = readFileSync(lockPath, 'utf8').trim();
    if (!raw) {
      if (Date.now() - statSync(lockPath).mtimeMs < INCOMPLETE_LOCK_STALE_MS) return false;
    } else {
      if (!/^[1-9][0-9]*$/.test(raw)) {
        throw new Error(`SELECTIVE_RERUN_LEDGER_LOCK_INVALID:${lockPath}`);
      }
      if (processIsAlive(Number(raw))) return false;
    }
    unlinkSync(lockPath);
    return true;
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String((error as NodeJS.ErrnoException).code ?? '') : '';
    if (code === 'ENOENT') return true;
    throw error;
  }
};

const withLedgerLock = <T>(path: string, action: () => T): T => {
  mkdirSync(dirname(path), { recursive: true });
  const lockPath = `${path}.lock`;
  for (let attempt = 0; attempt < LOCK_RETRY_COUNT; attempt += 1) {
    try {
      const descriptor = openSync(lockPath, 'wx', 0o600);
      writeFileSync(descriptor, `${String(process.pid)}\n`);
      closeSync(descriptor);
      try {
        return action();
      } finally {
        unlinkSync(lockPath);
      }
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? String((error as NodeJS.ErrnoException).code ?? '') : '';
      if (code !== 'EEXIST') throw error;
      if (removeStaleLedgerLock(lockPath)) continue;
      waitForLedgerLock();
    }
  }
  throw new Error(`SELECTIVE_RERUN_LEDGER_LOCK_TIMEOUT:${lockPath}`);
};

export const recordSelectiveRerunFailure = (entry: SelectiveRerunEntry, path = DEFAULT_LEDGER_PATH): void => {
  withLedgerLock(path, () => {
    const reason =
      entry.reason
        .replace(/[\r\n]+/g, ' ')
        .trim()
        .slice(0, 500) || 'unknown-failure';
    const canonicalEntry = decodeEntry(
      {
        ...entry,
        reason,
      },
      0,
    );
    const ledger = readSelectiveRerunLedger(path);
    const unresolved = ledger.unresolved.filter(
      current => current.kind !== canonicalEntry.kind || current.target !== canonicalEntry.target,
    );
    unresolved.push(canonicalEntry);
    unresolved.sort((left, right) => left.kind.localeCompare(right.kind) || left.target.localeCompare(right.target));
    writeLedger({ version: LEDGER_VERSION, unresolved }, path);
  });
};

export const recordSelectiveRerunPass = (
  kind: SelectiveRerunKind,
  target: string,
  path = DEFAULT_LEDGER_PATH,
): void => {
  withLedgerLock(path, () => {
    const ledger = readSelectiveRerunLedger(path);
    const unresolved = ledger.unresolved.filter(current => current.kind !== kind || current.target !== target);
    if (unresolved.length === ledger.unresolved.length) return;
    writeLedger({ version: LEDGER_VERSION, unresolved }, path);
  });
};

export type BroadRunLedgerFilter = Readonly<{
  kind?: SelectiveRerunKind;
  targets?: readonly string[];
}>;

// The root Playwright project cannot discover ui/tests. Both wallets use the private two-chain stand.
export function exactRerunCommand(kind: SelectiveRerunKind, target: string): string[] {
  if (kind === 'scenario') return ['bun', 'core/scenarios/run.ts', target, '--mode=rpc', '--single'];
  const wallet = /^ui\/tests\/((?:[a-z0-9-]+\/)*e2e-[a-z0-9-]+\.spec\.ts)::(.+)$/.exec(target);
  if (wallet) {
    const file = wallet[1]!;
    const ui = /(?:^|\/)e2e-svelte-/.test(file) ? 'svelte' : 'react';
    return [
      'bun', 'run', 'stand:run', '--reason', 'wallet-rerun', '--timeout-ms', '240000', '--', 'env',
      'XLN_LOCAL_PROD_SMOKE_WALLET_UI=' + ui,
      'XLN_LOCAL_PROD_SMOKE_WALLET_TESTS=' + file,
      'XLN_LOCAL_PROD_SMOKE_WALLET_EXACT=' + wallet[2],
      'bun', 'run', 'prod:smoke:local',
    ];
  }
  return [
    ...(SVELTE_SPECS.includes(target) ? ['env', 'VITE_SVELTE_WALLET=1'] : []),
    'bun', 'core/scripts/e2e/runners/run-e2e-parallel-isolated.ts', '--shards=1', '--workers-per-shard=1',
    '--pw-files=' + target, '--strict-browser-health', '--preserve-artifacts',
  ];
}

const assertNoUnresolvedReruns = (unresolved: readonly SelectiveRerunEntry[]): void => {
  if (unresolved.length === 0) return;
  const table = unresolved
    .map(entry => {
      const command = exactRerunCommand(entry.kind, entry.target);
      const rerun = command.map(shellQuote).join(' ');
      return `${entry.kind}\t${entry.target}\t${entry.failedCodeHash.slice(0, 12)}\t${entry.reason}\n  ${rerun}`;
    })
    .join('\n');
  throw new Error(
    `BROAD_RUN_BLOCKED_EXACT_RERUN_REQUIRED count=${unresolved.length}\n` +
      `kind\ttarget\tfailed-code\treason\n${table}`,
  );
};

export const assertBroadRunHasNoUnresolvedReruns = (
  path = DEFAULT_LEDGER_PATH,
  filter?: BroadRunLedgerFilter,
): void => {
  const targetSet = filter?.targets === undefined ? undefined : new Set(filter.targets);
  const unresolved = readSelectiveRerunLedger(path).unresolved.filter(entry => {
    if (filter?.kind !== undefined && entry.kind !== filter.kind) return false;
    if (targetSet !== undefined && !targetSet.has(entry.target)) return false;
    return true;
  });
  assertNoUnresolvedReruns(unresolved);
};

/** Removed UI contracts remain failed history, never an exact-rerun PASS.
 * Any extant source (including other packages or renamed cases) still blocks.
 * Only source deletion reviewed with the candidate changes the active scope.
 */
export const assertBroadE2ERunHasNoUnresolvedReruns = (
  path = DEFAULT_LEDGER_PATH,
  sourceRoot = process.cwd(),
): void => {
  const failures = readSelectiveRerunLedger(path).unresolved.filter(entry => entry.kind === 'e2e');
  const removed = failures.filter(entry => {
    const match = entry.target.match(/^((?:tests|ui\/tests|frontend\/tests)\/[^:]+\.spec\.ts)::.+$/);
    if (!match || match[1]!.split('/').includes('..')) return false;
    try {
      statSync(resolve(sourceRoot, match[1]!));
      return false;
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return true;
      throw error;
    }
  });
  if (removed.length > 0)
    console.warn(
      `E2E_REMOVED_SOURCE_FAILURE_RETAINED count=${removed.length}; not passed or rerun\n` +
        removed.map(entry => `${entry.target}\tfailed-code=${entry.failedCodeHash}`).join('\n'),
    );
  assertNoUnresolvedReruns(failures.filter(entry => !removed.includes(entry)));
};

export const selectiveE2ETarget = (file: string, title: string): string => `${file}::${title}`;

/** A named failure cohort is selective even when its stacks start together.
 * Admission never clears evidence; only each target's actual PASS can do that. */
export const assertE2ESelectionMayStart = (
  targets: readonly string[],
  path = DEFAULT_LEDGER_PATH,
  sourceRoot = process.cwd(),
): void => {
  if (targets.length > 0 && targets.every(target => /^.+\.spec\.ts::.+$/.test(target))) return;
  assertBroadE2ERunHasNoUnresolvedReruns(path, sourceRoot);
};
