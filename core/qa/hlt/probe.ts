import { requireBoundaryInteger, requireBoundaryRecord, requireExactBoundaryKeys } from '../../protocol/boundary-validation';

export const PROBE_USERS_PER_PROCESS = 200;
const MAX_PROBE_USERS = 32_768;
export const PROBE_ORDERS_PER_SECOND = 10;
export const PROBE_FILE_BYTES = 32_768;

export type HltProbeSample = Readonly<{ ms: number; matched: number; resolving: number }>;
export type HltProbe = Readonly<{
  version: 1;
  startedAt: number;
  revision: string;
  users: number;
  seconds: 2 | 4;
  workers: number;
  batchMs: number;
  samples: readonly HltProbeSample[];
  result:
    | Readonly<{ kind: 'completed'; settled: number; matchedMs: number; settledMs: number; accounts: number }>
    | Readonly<{ kind: 'failed'; reason: 'window-full' | 'incomplete' | 'invalid-receipt' }>;
}>;

const fields = (value: unknown, keys: string[]) => {
  const row = requireBoundaryRecord(value, 'QA_PROBE_OBJECT');
  requireExactBoundaryKeys(row, keys, [], 'QA_PROBE_FIELDS');
  return row;
};

function count(value: unknown, max: number, min = 0): number {
  const n = requireBoundaryInteger(value, 'QA_PROBE_COUNT', min);
  if (n > max) throw new Error('QA_PROBE_RANGE');
  return n;
}

/** Only the terminal receipt can attest completion. Samples describe hub matches. */
export function decodeHltProbe(value: unknown): HltProbe {
  const row = fields(value, ['version', 'startedAt', 'revision', 'users', 'seconds', 'workers', 'batchMs', 'samples', 'result']);
  const revision = row['revision'];
  const seconds = row['seconds'];
  const users = count(row['users'], MAX_PROBE_USERS, 1_000);
  const raw = row['samples'];
  if (row['version'] !== 1 || typeof revision !== 'string' || !/^(?:[a-f0-9]{40}|unknown)$/.test(revision) ||
      (seconds !== 2 && seconds !== 4) || users % PROBE_USERS_PER_PROCESS !== 0 ||
      !Array.isArray(raw) || raw.length > 128) throw new Error('QA_PROBE_HEADER');
  const target = users * PROBE_ORDERS_PER_SECOND * seconds / 2;
  const samples: HltProbeSample[] = [];
  for (const entry of raw) {
    const sample = fields(entry, ['ms', 'matched', 'resolving']);
    const last = samples.at(-1);
    samples.push({
      ms: count(sample['ms'], 180_000, last ? last.ms + 1 : 0),
      matched: count(sample['matched'], target, last?.matched ?? 0),
      resolving: count(sample['resolving'], target * 2),
    });
  }
  const header = {
    startedAt: count(row['startedAt'], 8_640_000_000_000_000, 1),
    revision, users, samples,
    workers: count(row['workers'], 1_024, 1),
    batchMs: count(row['batchMs'], 1_000),
  };
  const result = requireBoundaryRecord(row['result'], 'QA_PROBE_RESULT');
  if (result['kind'] === 'failed') {
    requireExactBoundaryKeys(result, ['kind', 'reason'], [], 'QA_PROBE_FAILURE_FIELDS');
    const reason = result['reason'];
    if (reason !== 'window-full' && reason !== 'incomplete' && reason !== 'invalid-receipt') {
      throw new Error('QA_PROBE_REASON');
    }
    return { version: 1, ...header, seconds, result: { kind: 'failed', reason } };
  }
  requireExactBoundaryKeys(result, ['kind', 'settled', 'accounts', 'matchedMs', 'settledMs'], [], 'QA_PROBE_RECEIPT_FIELDS');
  if (result['kind'] !== 'completed' || result['settled'] !== target || result['accounts'] !== users) {
    throw new Error('QA_PROBE_INCOMPLETE');
  }
  const matchedMs = count(result['matchedMs'], 180_000, 1);
  const settledMs = count(result['settledMs'], 180_000, matchedMs);
  return { version: 1, ...header, seconds,
    result: { kind: 'completed', settled: target, accounts: users, matchedMs, settledMs } };
}

/** Probe the actual bounded workload without entering the release or restart paths. */
export function assertRustSameProbe(
  env: Readonly<Record<string, string | undefined>>, workload: string,
  users: number, rate: number, seconds: number,
): void {
  if (workload !== 'same' || !Number.isSafeInteger(users) ||
      users < 1_000 || users > MAX_PROBE_USERS || users % PROBE_USERS_PER_PROCESS !== 0 ||
      rate !== PROBE_ORDERS_PER_SECOND || (seconds !== 2 && seconds !== 4)) {
    throw new Error('HLT_RUST_SAME_PROBE_INVALID');
  }
  const authority = [env['XLN_LOCAL_PROD_SMOKE_AUTHORITY_RESTART'], env['XLN_HLT_AUTHORITY_EVIDENCE']];
  if (env['XLN_HLT_MIN_SETTLED_SWAP_TPS'] !== undefined || authority.some(flag => flag && flag !== '0') ||
      env['XLN_HLT_ECONOMIC_GATE_DIR'] || env['XLN_HLT_PARITY_RECORDING']) {
    throw new Error('HLT_RUST_SAME_PROBE_DIAGNOSTIC_ONLY');
  }
}
