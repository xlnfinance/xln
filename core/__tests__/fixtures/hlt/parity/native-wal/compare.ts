import { isDeepStrictEqual } from 'node:util';
import { safeStringify } from '../../../../../protocol/serialization';
import { requireBoundaryInteger, requireBoundaryRecord } from '../../../../../protocol/boundary-validation';
import { assertRustSameProbe } from '../../../../../node/orchestrator/process/hlt-same-probe';
import type { NativeWalMode } from './evidence';

const workers = [1, 4, 8] as const;
const commitments = [
  'runtimeFrameHash', 'accountsRoot', 'frameSequenceDigest', 'metadataDigest', 'entityEventDigest', 'entityEffectDigest',
] as const;
type Report = Readonly<Record<string, unknown>>;

function digest(row: Report, field: string): string {
  const value = row[field];
  if (typeof value !== 'string' || !/^0x[0-9a-f]{64}$/.test(value) || /^0x0+$/.test(value)) {
    throw new Error(`NATIVE_WAL_DIGEST:${field}`);
  }
  return value;
}

function positive(row: Report, field: string): number {
  return requireBoundaryInteger(row[field], `NATIVE_WAL_COUNT:${field}`, 1);
}

function trials(rows: readonly unknown[]) {
  if (rows.length !== workers.length) throw new Error('NATIVE_WAL_TRIAL_COUNT');
  return workers.map((count, i) => {
    const row = requireBoundaryRecord(rows[i], 'NATIVE_WAL_TRIAL');
    if (row['workers'] !== count) throw new Error(`NATIVE_WAL_WORKERS:${count}`);
    return row;
  });
}

function verifyOracle(row: Report, mode: NativeWalMode) {
  if (row['ok'] !== true || row['verify'] !== true) {
    throw new Error('NATIVE_WAL_ORACLE');
  }
  const height = positive(row, 'height');
  if (row['verified'] !== height || row['metadataFrames'] !== height ||
      positive(row, 'storageHeight') !== height) throw new Error('NATIVE_WAL_RANGE');
  const submitted = positive(row, 'submitted');
  const users = positive(row, 'users');
  if (mode === 'probe') {
    if (row['proof'] !== 'ts-probe-transitions' || row['diagnosticOnly'] !== true || row['releaseEvidence'] !== false ||
        'restartHeight' in row || 'afterRestartFrames' in row || 'reconnectedWalTreeHash' in row ||
        'offeredOrderRate' in row || 'matchedTps' in row || 'fullySettledTps' in row) {
      throw new Error('NATIVE_WAL_PROBE');
    }
    const seconds = positive(row, 'offeredWindowMs') / 1_000;
    assertRustSameProbe({}, 'same', users, submitted / users / seconds, seconds);
  } else {
    if (row['proof'] !== 'ts-transitions' || row['diagnosticOnly'] === true ||
        row['releaseEvidence'] === false || 'probe' in row) throw new Error('NATIVE_WAL_ORACLE');
    if (positive(row, 'restartHeight') + positive(row, 'afterRestartFrames') !== height) {
      throw new Error('NATIVE_WAL_RANGE');
    }
    digest(row, 'reconnectedWalTreeHash');
  }
  if (positive(row, 'matched') * 2 !== submitted || row['executedOffers'] !== submitted ||
      row['bilateralHeadsVerified'] !== users || row['duplicateDeliveries'] !== 0) {
    throw new Error('NATIVE_WAL_SETTLEMENT');
  }
  for (const field of ['workerOps', 'inputs', 'entityFrames', 'eventCount', 'effectCount']) positive(row, field);
  for (const field of ['headsHash', 'entityHead', 'walTreeHash']) digest(row, field);
}

function verifyWorkerActivity(row: Report) {
  const phases = row['accountPhaseMetrics'];
  const count = positive(row, 'workers');
  function busy(values: unknown) {
    return Array.isArray(values) && values.length === count &&
      Array.from(values).every(value => Number.isSafeInteger(value) && value > 0);
  }
  if (!Array.isArray(phases)) throw new Error('NATIVE_WAL_PHASES');
  const inbound = phases.filter(value => {
    const phase = requireBoundaryRecord(value, 'NATIVE_WAL_PHASE');
    return phase['kind'] === 'inbound';
  });
  if (inbound.length !== 1) throw new Error('NATIVE_WAL_INBOUND');
  const active = requireBoundaryRecord(inbound[0], 'NATIVE_WAL_PHASE');
  if (!busy(active['workerRows']) || !busy(active['workerWorkNanos'])) throw new Error('NATIVE_WAL_IDLE_WORKER');
}

// Native publication counts can exclude held rows. The per-height outbox
// digest covers every WAL row for both replay modes.
function compareReports(tsReports: readonly unknown[], rustReports: readonly unknown[], mode: NativeWalMode) {
  const ts = trials(tsReports);
  const rust = trials(rustReports);
  const oracle = ts[0]!;
  verifyOracle(oracle, mode);
  for (const trial of ts.slice(1)) {
    if (!isDeepStrictEqual(trial, { ...oracle, workers: trial['workers'] })) {
      throw new Error(`NATIVE_WAL_TS_DIVERGENCE:${trial['workers']}`);
    }
  }
  const transcript = digest(rust[0]!, 'transcriptDigest');
  for (const trial of rust) {
    if (trial['benchmark'] !== 'xlnrs-native-replay-v1' || trial['frames'] !== oracle['height'] ||
        trial['entityInputs'] !== oracle['inputs'] || digest(trial, 'transcriptDigest') !== transcript) {
      throw new Error(`NATIVE_WAL_RUST_DIVERGENCE:${trial['workers']}`);
    }
    verifyWorkerActivity(trial);
    for (const field of commitments) {
      if (digest(trial, field) !== digest(oracle, field)) {
        throw new Error(`NATIVE_WAL_MISMATCH:${trial['workers']}:${field}`);
      }
    }
  }
  const result = {
    workers, verified: positive(oracle, 'verified'),
    matched: positive(oracle, 'matched'), transcriptDigest: transcript,
    ...Object.fromEntries(commitments.map(field => [field, digest(oracle, field)])),
  };
  return { oracle, result };
}

export function assertNativeWalParity(tsReports: readonly unknown[], rustReports: readonly unknown[]) {
  const { oracle, result } = compareReports(tsReports, rustReports, 'restart');
  return { ...result, afterRestartFrames: positive(oracle, 'afterRestartFrames') };
}

export function assertNativeProbeParity(tsReports: readonly unknown[], rustReports: readonly unknown[]) {
  const { oracle, result } = compareReports(tsReports, rustReports, 'probe');
  return {
    ...result, diagnosticOnly: true, releaseEvidence: false, offeredWindowMs: positive(oracle, 'offeredWindowMs'),
    bilateralHeadsVerified: positive(oracle, 'bilateralHeadsVerified'), headsHash: digest(oracle, 'headsHash'),
    walTreeHash: digest(oracle, 'walTreeHash'),
  };
}

// Arguments are TS W1/W4/W8 followed by Rust W1/W4/W8 on the same complete WAL.
if (import.meta.main) {
  const paths = Bun.argv.slice(2);
  const probe = paths[0] === '--probe';
  if (probe) paths.shift();
  if (paths.length !== 6) throw new Error('NATIVE_WAL_TRIAL_COUNT');
  const rows: unknown[] = await Promise.all(paths.map(path => Bun.file(path).json()));
  const compare = probe ? assertNativeProbeParity : assertNativeWalParity;
  const result = compare(rows.slice(0, 3), rows.slice(3));
  process.stdout.write(safeStringify(result, 2) + '\n');
}
