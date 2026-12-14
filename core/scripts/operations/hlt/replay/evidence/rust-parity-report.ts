import {
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireExactBoundaryKeys,
} from '../../../../../protocol/boundary-validation';

type AccountsRoots = Readonly<Record<string, string>>;

const decodeAccountsRoots = (value: unknown): AccountsRoots => {
  const code = 'HLT_MIXED_PARITY_RUST_REPORT_ACCOUNTS_ROOTS';
  const roots = requireBoundaryRecord(value, code);
  const entries = Object.entries(roots);
  if (entries.length === 0) throw new Error(`${code}_EMPTY`);
  return Object.fromEntries(
    entries.map(([key, root]) => {
      if (!/^0x[0-9a-f]{64}:0x[0-9a-f]{40}$/.test(key)) throw new Error(`${code}_KEY:${key}`);
      if (typeof root !== 'string' || !/^0x[0-9a-f]{64}$/.test(root)) throw new Error(`${code}_VALUE:${key}`);
      return [key, root] as const;
    }),
  );
};

/** Every replica owns a root: a second owner or signer cannot disappear behind the first. */
export const assertRustParityAccountsRootsEqual = (
  expected: AccountsRoots,
  actual: AccountsRoots,
  code: string,
): void => {
  requireExactBoundaryKeys(actual, Object.keys(expected), [], `${code}_KEYS`);
  for (const [key, root] of Object.entries(expected)) {
    if (actual[key] !== root) throw new Error(`${code}_VALUE:${key}:${root}:${actual[key]}`);
  }
};

type RuntimeHashes = Readonly<{
  height: number;
  frameHash: string;
  canonicalStateHash: string;
  postStateHash: string;
}>;

const hash32 = (value: unknown, code: string): string => {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{64}$/.test(value)) throw new Error(code);
  return value;
};

const decodeHashes = (frame: unknown, code: string, frameHash: unknown): RuntimeHashes => {
  const row = requireBoundaryRecord(frame, code);
  return {
    height: requireBoundaryInteger(row['height'], code + '_HEIGHT', 1),
    frameHash: hash32(frameHash, code + '_FRAME'),
    canonicalStateHash: hash32(row['canonicalStateHash'], code + '_CANONICAL'),
    postStateHash: hash32(row['postStateHash'], code + '_POST'),
  };
};

export const decodeTsRuntimeHashes = (
  rows: readonly unknown[], hashes: unknown,
): readonly RuntimeHashes[] => {
  if (!Array.isArray(hashes) || hashes.length !== rows.length || !rows.length) {
    throw new Error('HLT_MIXED_PARITY_TS_FRAME_HASH_COUNT');
  }
  return rows.map((row, index) => decodeHashes(row, 'HLT_MIXED_PARITY_TS_HASH_' + index, hashes[index]));
};

const decodeRustRuntimeHashes = (rows: unknown, frames: number): readonly RuntimeHashes[] => {
  const code = 'HLT_MIXED_PARITY_RUST_HASH';
  if (!Array.isArray(rows) || rows.length !== frames || !frames) throw new Error(code + '_COUNT');
  return rows.map((row, index) => {
    const record = requireBoundaryRecord(row, code);
    return decodeHashes(record, code + '_' + index, record['frameHash']);
  });
};

export const assertMixedReplayWork = (work: Readonly<{
  deliveredPayments: number;
  matchedEconomicSwaps: number;
}>): void => {
  for (const key of ['deliveredPayments', 'matchedEconomicSwaps'] as const) {
    requireBoundaryInteger(work[key], 'HLT_MIXED_PARITY_NO_WORK:' + key, 1);
  }
};

export const assertRuntimeHashesEqual = (
  expected: readonly RuntimeHashes[],
  actual: readonly RuntimeHashes[],
  engine: string,
): void => {
  const code = 'HLT_MIXED_PARITY_FRAME:' + engine;
  if (expected.length !== actual.length || !expected.length) throw new Error(code + ':COUNT');
  for (const [index, row] of expected.entries()) {
    const other = actual[index];
    if (!other) throw new Error(code + ':MISSING:' + index);
    for (const key of ['height', 'frameHash', 'canonicalStateHash', 'postStateHash'] as const) {
      if (row[key] !== other[key]) {
        throw new Error(`${code}:height=${row.height}:${key}:expected=${row[key]}:actual=${other[key]}`);
      }
    }
  }
};

export type RustParityReport = Readonly<{
  frames: number;
  verifiedFrames: readonly RuntimeHashes[];
  matchedEconomicSwaps: number;
  deliveredPayments: number;
  ingress: number;
  egress: number;
  directPayments: number;
  effectDigestsCompared: number;
  eventDigestsCompared: number;
  localContinuationsCompared: number;
  outboxDigestsCompared: number;
  postStateHashesCompared: number;
  runtimeRootsCompared: number;
  accountsRoots: AccountsRoots;
}>;

export const decodeRustParityReport = (value: unknown, workers: number): RustParityReport => {
  const report = requireBoundaryRecord(value, 'HLT_MIXED_PARITY_RUST_REPORT_INVALID');
  if (report['benchmark'] !== 'xlnrs-runtime-replay') throw new Error('HLT_MIXED_PARITY_RUST_BENCHMARK');
  if (requireBoundaryInteger(report['workers'], 'HLT_MIXED_PARITY_RUST_WORKERS', 1) !== workers) {
    throw new Error(`HLT_MIXED_PARITY_RUST_WORKERS:expected=${workers}:actual=${String(report['workers'])}`);
  }
  const count = (field: keyof Omit<RustParityReport, 'accountsRoots' | 'verifiedFrames'>): number =>
    requireBoundaryInteger(report[field], `HLT_MIXED_PARITY_RUST_REPORT_${field}`);
  if (Object.hasOwn(report, 'accountsRoot')) throw new Error('HLT_MIXED_PARITY_RUST_REPORT_RETIRED_ACCOUNTS_ROOT');
  return {
    frames: count('frames'),
    verifiedFrames: decodeRustRuntimeHashes(report['verifiedFrames'], count('frames')),
    matchedEconomicSwaps: count('matchedEconomicSwaps'),
    deliveredPayments: count('deliveredPayments'),
    ingress: count('ingress'),
    egress: count('egress'),
    directPayments: count('directPayments'),
    effectDigestsCompared: count('effectDigestsCompared'),
    eventDigestsCompared: count('eventDigestsCompared'),
    localContinuationsCompared: count('localContinuationsCompared'),
    outboxDigestsCompared: count('outboxDigestsCompared'),
    postStateHashesCompared: count('postStateHashesCompared'),
    runtimeRootsCompared: count('runtimeRootsCompared'),
    accountsRoots: decodeAccountsRoots(report['accountsRoots']),
  };
};
