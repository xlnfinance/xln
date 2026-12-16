#!/usr/bin/env bun

/** Prove one bound production TS transcript with isolated TS/Rust W1/W4/W8 replays. */

import { spawnSync } from 'node:child_process';
import { collectHltRunProvenance } from '../../boundary/environment-manifest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { safeParse, safeStringify } from '../../../../../protocol/serialization';
import { requireBoundaryInteger, requireBoundaryRecord, requireExactBoundaryKeys } from '../../../../../protocol/boundary-validation';
import { deriveMeshChildSeed } from '../../../../../node/orchestrator/mesh/mesh-seeds';
import { AUTHORITY_EVIDENCE_GATE_BUDGET_MS, authorityEvidenceBinary } from '../evidence/gate-support';
import { readHltHubRecordingManifest, resolveHltHubRecordingPath, writeHltHubRecording } from '../recording';
import { importOfflineCheckpointAccounts } from '../import/offline-account-import';
import { publishEvidenceBundleReplay } from '../evidence/bundle';
import {
  assertMixedReplayWork,
  assertRustParityAccountsRootsEqual,
  assertRuntimeHashesEqual,
  decodeTsRuntimeHashes,
  decodeRustParityReport,
  type RustParityReport,
} from '../evidence/rust-parity-report';
import {
  assertHltAuthoritySourceBinding,
  buildHltAuthoritySourceBinding,
  copyBoundAuthorityWal,
} from '../source-binding';

const parityDeadline = performance.now() + AUTHORITY_EVIDENCE_GATE_BUDGET_MS;
const parityStartedAt = performance.now();
const parityStage = (stage: string): void => {
  console.error(`HLT_MIXED_PARITY_STAGE stage=${stage} elapsedMs=${Math.ceil(performance.now() - parityStartedAt)}`);
};

const remainingParityBudget = (phase: string): number => {
  const remaining = Math.floor(parityDeadline - performance.now());
  if (remaining <= 0) throw new Error(`HLT_MIXED_PARITY_BUDGET_EXHAUSTED:${phase}`);
  return remaining;
};

const runCaptured = (
  command: string,
  args: readonly string[],
  timeoutMs: number,
  env = process.env,
): Readonly<{ stdout: string; stderr: string }> => {
  const result = spawnSync(command, [...args], {
    cwd: process.cwd(),
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`HLT_MIXED_PARITY_CHILD_FAILED:${command}:${String(result.status)}:${result.stderr.slice(-2_000)}`);
  }
  return { stdout: result.stdout, stderr: result.stderr };
};

const run = (command: string, args: readonly string[], timeoutMs: number, env = process.env): string =>
  runCaptured(command, args, timeoutMs, env).stdout;

/** Sum of the Runtime `apply.profile` frame timings the TS replay logs. */
const sumTsApplyMs = (stdout: string): number => {
  let total = 0;
  for (const match of stdout.matchAll(/apply\.profile \{"elapsedMs":(\d+)/g)) total += Number(match[1]);
  return total;
};

const recordingArgument = (): string => {
  const index = process.argv.indexOf('--recording');
  if (index < 0) throw new Error('HLT_MIXED_PARITY_RECORDING_ARGUMENT_REQUIRED');
  const path = String(process.argv[index + 1] ?? '').trim();
  if (!path) throw new Error('HLT_MIXED_PARITY_RECORDING_ARGUMENT_MISSING');
  return path;
};

const optionalArgument = (name: string): string | null => {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) return null;
  const value = String(process.argv[index + 1] ?? '').trim();
  if (!value) throw new Error(`HLT_MIXED_PARITY_ARGUMENT_MISSING:${name}`);
  return value;
};

const hasFlag = (name: string): boolean => process.argv.includes(`--${name}`);

// Recording and replay are separate bounded commands. Requiring the immutable
// artifact prevents a failed replay retry from silently producing a new WAL.
const recordingPath = resolve(recordingArgument());
const artifact = readHltHubRecordingManifest(recordingPath);
if (artifact.source.engine !== 'ts') throw new Error('HLT_MIXED_PARITY_SOURCE_NOT_TS');
if (!['mixed', 'cross'].includes(artifact.source.workload)) {
  throw new Error(`HLT_MIXED_PARITY_SOURCE_WORKLOAD:${artifact.source.workload}`);
}
const seedFile = resolveHltHubRecordingPath(recordingPath, artifact.source.meshSeedFile);
const meshRoot = readFileSync(seedFile, 'utf8').trim();
if (!meshRoot) throw new Error('HLT_MIXED_PARITY_MESH_SEED_MISSING');
const replayRoot = mkdtempSync(join(tmpdir(), 'xln-runtime-parity-'));
const resumedTsReportDir = optionalArgument('resume-ts-report-dir');
const configuredTsReportDir = optionalArgument('ts-report-dir');
const tsOnly = hasFlag('ts-only');
if (resumedTsReportDir !== null && configuredTsReportDir !== null) {
  throw new Error('HLT_MIXED_PARITY_TS_REPORT_DIR_CONFLICT');
}
if (tsOnly && resumedTsReportDir !== null) {
  throw new Error('HLT_MIXED_PARITY_TS_ONLY_RESUME_INVALID');
}
const tsReportDir = resumedTsReportDir ?? configuredTsReportDir;
if (tsReportDir !== null) mkdirSync(resolve(tsReportDir), { recursive: true, mode: 0o700 });
const runtimeSeedPath = join(replayRoot, 'h1-runtime.seed');
const runtimeSeed = deriveMeshChildSeed(meshRoot, 'runtime:h1');
writeFileSync(runtimeSeedPath, `${runtimeSeed}\n`, { mode: 0o600 });
const boundWal = resolveHltHubRecordingPath(recordingPath, artifact.source.hubWalDir);
const binary = authorityEvidenceBinary();

await assertHltAuthoritySourceBinding(artifact.source.binding, boundWal, runtimeSeed);

const replayEnvironment = (dbRoot: string): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    XLN_DB_PATH: dbRoot,
    XLN_RDB_ROOT: dbRoot,
    XLN_RUNTIME_OP_COUNTERS_DIR: join(dbRoot, 'op-counters'),
  };
  for (const key of [
    'XLN_RSCORE_AUTHORITY',
    'XLN_RSCORE_AUTHORITY_REPLAY',
    'XLN_RSCORE_AUTHORITY_IMPORT',
    'XLN_RSCORE_AUTHORITY_RECORD',
  ])
    delete env[key];
  return env;
};

const typescriptReportPath = (workers: number): string =>
  join(tsReportDir ? resolve(tsReportDir) : replayRoot, `ts-w${workers}.json`);

type EngineTiming = Readonly<{ engine: 'ts' | 'rust'; workers: number; wallMs: number; applyMs: number }>;
const engineTimings: EngineTiming[] = [];
const engineTiming = (engine: 'ts' | 'rust', workers: number, fields: Record<string, number | string>): void => {
  const rendered = Object.entries(fields)
    .map(([key, value]) => `${key}=${typeof value === 'number' ? value.toFixed(1) : value}`)
    .join(' ');
  console.error(`HLT_MIXED_PARITY_ENGINE engine=${engine} workers=${workers} ${rendered}`);
  const wallMs = Number(fields['wallMs']);
  const applyMs = Number(fields['applyMs']);
  if (Number.isFinite(wallMs) && Number.isFinite(applyMs)) engineTimings.push({ engine, workers, wallMs, applyMs });
};

/**
 * The gate's engine ladder is the hub-only replay throughput evidence; publish
 * it where /qa/hlt already renders replay trials (.logs/qa/hlt/replays), one
 * trial per engine x workers, so the page shows TS vs Rust on one recording.
 */
const publishQaReplayReport = (trial: TsParityReport['trial']): void => {
  const { accountInputs, accountTxs, deliveredPayments, matchedEconomicSwaps } = trial;
  // Each Rust replay independently checked the final output count and digest
  // against this same WAL row. A recording can end with an undelivered outbox.
  const lastEffect = artifact.authorityEvidence.expectations.effects.at(-1);
  if (!lastEffect || lastEffect.runtimeHeight !== artifact.tail.runtimeHeight ||
      lastEffect.outputCount !== trial.finalPendingOutbox) {
    throw new Error('HLT_MIXED_PARITY_TERMINAL_OUTBOX');
  }
  const verifiedRuntimeHashes = { ts: tsW1.verifiedFrames, rust: w1.verifiedFrames };
  const trials = engineTimings.map(timing => ({
    engine: timing.engine,
    workers: timing.workers,
    offeredTps: null,
    frames: artifact.totals.runtimeFrames,
    accountInputs,
    accountTxs,
    outboxEnvelopes: artifact.totals.outboxEnvelopes,
    elapsedMs: timing.wallMs,
    // QA uses cpuMs for elapsed engine time.
    applyMs: timing.applyMs,
    cpuMs: timing.applyMs,
    accountInputTps: timing.wallMs > 0 ? (accountInputs * 1_000) / timing.wallMs : 0,
    accountTxTps: timing.wallMs > 0 ? (accountTxs * 1_000) / timing.wallMs : 0,
    cpuAccountTxTps: timing.applyMs > 0 ? (accountTxs * 1_000) / timing.applyMs : 0,
    finalHeight: artifact.tail.runtimeHeight,
    finalPendingOutbox: lastEffect.outputCount,
    frameVerified: true,
    equivalent: true,
  }));
  const directory = join(process.cwd(), '.logs', 'qa', 'hlt', 'replays');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const createdAt = Date.now();
  const path = join(directory, `${createdAt}-parity.json`);
  writeFileSync(
    path,
    `${safeStringify(
      {
        schema: 'xln-hlt-hub-replay-report-v1',
        createdAt,
        recordingPath,
        recordingManifestHash: artifact.runtimeRecordingManifestHash,
        mode: 'max',
        accountAuthority: 'parity-gate',
        resumedTsReports: resumedTsReportDir !== null,
        verifiedRuntimeHashes,
        deliveredPayments,
        matchedEconomicSwaps,
        accountsRoots: w1.accountsRoots,
        trials,
      },
      2,
    )}\n`,
    { mode: 0o600 },
  );
  console.error(`HLT_MIXED_PARITY_QA_REPLAY_REPORT path=${path} trials=${trials.length}`);
  const bundled = publishEvidenceBundleReplay(recordingPath, `${createdAt}-parity.json`, {
    schema: 'xln-hlt-evidence-replay-v1',
    createdAt,
    gate: collectHltRunProvenance('rust'),
    recordingManifestHash: artifact.runtimeRecordingManifestHash,
    resumedTsReports: resumedTsReportDir !== null,
    verifiedRuntimeHashes,
    deliveredPayments,
    matchedEconomicSwaps,
    accountsRoots: w1.accountsRoots,
    trials,
  });
  if (bundled) console.error(`HLT_MIXED_PARITY_BUNDLE_REPLAY path=${bundled}`);
};

const replayTypescript = async (workers: number): Promise<void> => {
  parityStage(`ts-w${workers}:copy-start`);
  const dbRoot = join(replayRoot, `ts-w${workers}`);
  const wal = join(replayRoot, `ts-w${workers}-wal`);
  await copyBoundAuthorityWal(boundWal, wal, artifact.source.binding, runtimeSeed);
  parityStage(`ts-w${workers}:start`);
  // Every frame logs apply.profile so the engine time is a full sum, not the
  // slow-frame sample the default threshold keeps.
  const environment = { ...replayEnvironment(dbRoot), XLN_RUNTIME_APPLY_PROFILE: '1' };
  const startedAt = performance.now();
  const { stdout } = runCaptured(
    process.execPath,
    [
      'core/scripts/operations/hlt/replay/replay-hub-recording.ts',
      '--recording',
      recordingPath,
      '--wal',
      wal,
      '--output',
      typescriptReportPath(workers),
      '--runtime-seed-file',
      runtimeSeedPath,
      '--entity-signer-label',
      'h1-hub',
      '--mode',
      'max',
      '--ts-account-workers',
      String(workers),
      '--require-complete-authority-evidence',
      '--parity-evidence',
    ],
    remainingParityBudget(`ts-w${workers}`),
    environment,
  );
  parityStage(`ts-w${workers}:done`);
  engineTiming('ts', workers, { wallMs: performance.now() - startedAt, applyMs: sumTsApplyMs(stdout) });
};

const AUTHORITY_EXPECTATION_FIELDS = [
  'runtimeFrames',
  'effects',
  'entityEffects',
  'entityFrameEvents',
  'localContinuations',
] as const;

type TsParityReport = Readonly<{
  verifiedFrames: RustParityReport['verifiedFrames'];
  trial: Readonly<{
    accountInputs: number;
    accountTxs: number;
    matchedEconomicSwaps: number;
    deliveredPayments: number;
    finalPendingOutbox: number;
  }>;
  authorityExpectations: Record<(typeof AUTHORITY_EXPECTATION_FIELDS)[number], readonly unknown[]>;
  gate: Readonly<{ gitSha: string; gitDirtyFiles: number; standLockToken: string | null }>;
}>;

const decodeTsGate = (workers: number, value: unknown): TsParityReport['gate'] => {
  const gate = requireBoundaryRecord(value, `HLT_MIXED_PARITY_TS_W${workers}_GATE_INVALID`);
  requireExactBoundaryKeys(
    gate,
    ['gitSha', 'gitDirtyFiles', 'rustBinarySha256', 'parityRecordingSha256', 'standLockToken'],
    [],
    `HLT_MIXED_PARITY_TS_W${workers}_GATE_FIELDS`,
  );
  const gitSha = gate['gitSha'];
  const gitDirtyFiles = gate['gitDirtyFiles'];
  const standLockToken = gate['standLockToken'];
  if (typeof gitSha !== 'string' || !/^[0-9a-f]{40}$/.test(gitSha)) {
    throw new Error(`HLT_MIXED_PARITY_TS_W${workers}_GATE_SHA`);
  }
  if (typeof gitDirtyFiles !== 'number' || !Number.isSafeInteger(gitDirtyFiles) || gitDirtyFiles < 0) {
    throw new Error(`HLT_MIXED_PARITY_TS_W${workers}_GATE_DIRTY`);
  }
  if (standLockToken !== null && (typeof standLockToken !== 'string' || standLockToken === '')) {
    throw new Error(`HLT_MIXED_PARITY_TS_W${workers}_GATE_LOCK`);
  }
  return { gitSha, gitDirtyFiles, standLockToken };
};

const decodeAuthorityExpectations = (workers: number, value: unknown): TsParityReport['authorityExpectations'] => {
  const expectations = requireBoundaryRecord(value, `HLT_MIXED_PARITY_TS_W${workers}_EXPECTATIONS_INVALID`);
  requireExactBoundaryKeys(
    expectations,
    AUTHORITY_EXPECTATION_FIELDS,
    [],
    `HLT_MIXED_PARITY_TS_W${workers}_EXPECTATIONS`,
  );
  const field = (name: (typeof AUTHORITY_EXPECTATION_FIELDS)[number]): readonly unknown[] => {
    const entries = expectations[name];
    if (!Array.isArray(entries)) {
      throw new Error(`HLT_MIXED_PARITY_TS_W${workers}_EXPECTATIONS_${name}`);
    }
    if (entries.length !== artifact.totals.runtimeFrames) {
      throw new Error(
        `HLT_MIXED_PARITY_TS_W${workers}_EXPECTATIONS_${name}_COUNT:` +
          `${entries.length}:${artifact.totals.runtimeFrames}`,
      );
    }
    return entries;
  };
  return {
    runtimeFrames: field('runtimeFrames'),
    effects: field('effects'),
    entityEffects: field('entityEffects'),
    entityFrameEvents: field('entityFrameEvents'),
    localContinuations: field('localContinuations'),
  };
};

const decodeVerifiedTrial = (root: Record<string, unknown>, workers: number): TsParityReport['trial'] => {
  const code = `HLT_MIXED_PARITY_TS_W${workers}_TRIAL`;
  const trials = root['trials'];
  if (root['mode'] !== 'max' || !Array.isArray(trials) || trials.length !== 1) throw new Error(code);
  const row = requireBoundaryRecord(trials[0], code);
  const ingress = requireBoundaryRecord(root['replayIngress'], code + '_INGRESS');
  if (row['frameVerified'] !== true || row['equivalent'] !== true ||
      row['frames'] !== artifact.totals.runtimeFrames || row['finalHeight'] !== artifact.tail.runtimeHeight ||
      row['outboxEnvelopes'] !== artifact.totals.outboxEnvelopes ||
      row['runtimeEntityInputs'] !== artifact.totals.runtimeEntityInputs) throw new Error(code + '_UNVERIFIED');
  return {
    accountInputs: requireBoundaryInteger(ingress['accountInputs'], code + '_INPUTS', 1),
    accountTxs: requireBoundaryInteger(ingress['accountTxs'], code + '_TXS', 1),
    matchedEconomicSwaps: requireBoundaryInteger(row['matchedEconomicSwaps'], code + '_SWAPS'),
    deliveredPayments: requireBoundaryInteger(row['deliveredPayments'], code + '_PAYMENTS'),
    finalPendingOutbox: requireBoundaryInteger(row['finalPendingOutbox'], code + '_OUTBOX'),
  };
};

const decodeTsParityReport = (workers: number): TsParityReport => {
  const path = typescriptReportPath(workers);
  const root = requireBoundaryRecord(
    safeParse(readFileSync(path, 'utf8')),
    `HLT_MIXED_PARITY_TS_W${workers}_REPORT_INVALID`,
  );
  if (root['schema'] !== 'xln-hlt-hub-replay-report-v1') {
    throw new Error(`HLT_MIXED_PARITY_TS_W${workers}_REPORT_SCHEMA`);
  }
  if (root['recordingPath'] !== recordingPath) {
    throw new Error(`HLT_MIXED_PARITY_TS_W${workers}_REPORT_RECORDING`);
  }
  if (root['recordingManifestHash'] !== artifact.runtimeRecordingManifestHash) {
    throw new Error(`HLT_MIXED_PARITY_TS_W${workers}_REPORT_MANIFEST`);
  }
  if (safeStringify(root['recordingSourceBinding']) !== safeStringify(artifact.source.binding)) {
    throw new Error(`HLT_MIXED_PARITY_TS_W${workers}_REPORT_SOURCE_BINDING`);
  }
  if (root['accountAuthority'] !== `typescript-workers:${workers}`) {
    throw new Error(`HLT_MIXED_PARITY_TS_W${workers}_REPORT_AUTHORITY`);
  }
  const authorityExpectations = decodeAuthorityExpectations(workers, root['authorityExpectations']);
  const trial = decodeVerifiedTrial(root, workers);
  if (artifact.source.workload === 'mixed') assertMixedReplayWork(trial);
  return {
    authorityExpectations,
    verifiedFrames: decodeTsRuntimeHashes(authorityExpectations.runtimeFrames, root['runtimeFrameHashes']),
    trial,
    gate: decodeTsGate(workers, root['gate']),
  };
};

const assertTsParityReportsEqual = (w1: TsParityReport, other: TsParityReport, workers: number): void => {
  assertRuntimeHashesEqual(w1.verifiedFrames, other.verifiedFrames, `ts-w${workers}`);
  if (safeStringify(w1.trial) !== safeStringify(other.trial)) {
    throw new Error(`HLT_MIXED_PARITY_TS_W1_W${workers}_TRIAL`);
  }
  for (const field of AUTHORITY_EXPECTATION_FIELDS) {
    if (safeStringify(w1.authorityExpectations[field]) !== safeStringify(other.authorityExpectations[field])) {
      throw new Error(`HLT_MIXED_PARITY_TS_W1_W${workers}_AUTHORITY_EXPECTATIONS:${field}`);
    }
  }
  for (const field of ['runtimeFrames', 'effects'] as const) {
    if (
      safeStringify(w1.authorityExpectations[field]) !== safeStringify(artifact.authorityEvidence.expectations[field])
    ) {
      throw new Error(`HLT_MIXED_PARITY_TS_SOURCE_AUTHORITY_EXPECTATIONS:${field}`);
    }
  }
};

const assertResumedTsReportsMatchCurrentCode = (reports: readonly TsParityReport[]): void => {
  if (resumedTsReportDir === null) return;
  const current = collectHltRunProvenance('ts');
  if (current.gitSha === 'unknown' || current.gitDirtyFiles !== 0) {
    throw new Error(`HLT_MIXED_PARITY_RESUME_REQUIRES_CLEAN_TREE:${current.gitSha}:${current.gitDirtyFiles}`);
  }
  for (const [index, report] of reports.entries()) {
    if (report.gate.gitSha !== current.gitSha || report.gate.gitDirtyFiles !== 0) {
      throw new Error(
        `HLT_MIXED_PARITY_RESUME_CODE_MISMATCH:w${[1, 4, 8][index]}:` +
          `${report.gate.gitSha}:${report.gate.gitDirtyFiles}:${current.gitSha}`,
      );
    }
    if (report.gate.standLockToken === null) {
      throw new Error(`HLT_MIXED_PARITY_RESUME_TS_LOCK_MISSING:w${[1, 4, 8][index]}`);
    }
  }
};

const replayRust = async (workers: number, tsParityReport: string): Promise<RustParityReport> => {
  const wal = join(replayRoot, `rust-w${workers}-wal`);
  parityStage(`rust-w${workers}:copy-start`);
  await copyBoundAuthorityWal(nativeSourceWal, wal, artifact.source.binding, runtimeSeed);
  parityStage(`rust-w${workers}:run-start`);
  const runStartedAt = performance.now();
  const output = run(
    binary,
    [
      'runtime-replay',
      '--wal',
      wal,
      '--recording',
      nativeRecording,
      '--ts-parity-report',
      tsParityReport,
      '--recording-manifest-hash',
      artifact.runtimeRecordingManifestHash,
      '--runtime-seed-file',
      runtimeSeedPath,
      '--runtime-signer-label',
      '1',
      '--entity-signer-labels',
      safeStringify(['h1-hub']),
      '--native-db',
      join(replayRoot, `w${workers}`),
      '--workers',
      String(workers),
    ],
    remainingParityBudget(`rust-w${workers}`),
  );
  parityStage(`rust-w${workers}:done`);
  const line = output.trim().split('\n').at(-1);
  const raw = safeParse(line ?? '');
  const report = decodeRustParityReport(raw, workers);
  if (report.egress !== artifact.totals.outboxEnvelopes) {
    throw new Error(`HLT_MIXED_PARITY_EGRESS:w${workers}:ts=${artifact.totals.outboxEnvelopes}:rust=${report.egress}`);
  }
  assertRuntimeHashesEqual(tsW1.verifiedFrames, report.verifiedFrames, `rust-w${workers}`);
  for (const field of ['matchedEconomicSwaps', 'deliveredPayments'] as const) {
    if (report[field] !== tsW1.trial[field]) {
      throw new Error(`HLT_MIXED_PARITY_ECONOMIC:w${workers}:${field}:ts=${tsW1.trial[field]}:rust=${report[field]}`);
    }
  }
  if (report.ingress !== tsW1.trial.accountInputs) {
    throw new Error(`HLT_MIXED_PARITY_INGRESS:w${workers}:ts=${tsW1.trial.accountInputs}:rust=${report.ingress}`);
  }
  if (tsReportDir) {
    writeFileSync(join(resolve(tsReportDir), `rust-w${workers}.json`), line + '\n', { mode: 0o600 });
  }
  // Timing fields are diagnostics outside the typed parity report.
  const numeric = (key: string): number => {
    const value = typeof raw === 'object' && raw !== null ? Reflect.get(raw, key) : undefined;
    return typeof value === 'number' ? value : Number.NaN;
  };
  engineTiming('rust', workers, {
    wallMs: performance.now() - runStartedAt,
    elapsedMs: numeric('elapsedMs'),
    applyMs: numeric('applyMs'),
    storageMs: numeric('storageMs'),
    frames: numeric('frames'),
    ingress: numeric('ingress'),
  });
  return report;
};

if (resumedTsReportDir === null) {
  await replayTypescript(1);
  await replayTypescript(4);
  await replayTypescript(8);
} else {
  parityStage(`ts:resume dir=${resolve(resumedTsReportDir)}`);
}
const tsW1 = decodeTsParityReport(1);
const tsW4 = decodeTsParityReport(4);
const tsW8 = decodeTsParityReport(8);
assertTsParityReportsEqual(tsW1, tsW4, 4);
assertTsParityReportsEqual(tsW1, tsW8, 8);
assertResumedTsReportsMatchCurrentCode([tsW1, tsW4, tsW8]);
if (tsOnly) {
  if (configuredTsReportDir === null) throw new Error('HLT_MIXED_PARITY_TS_ONLY_REPORT_DIR_REQUIRED');
  console.log(
    `HLT_MIXED_TS_PARITY_STAGE_OK recording=${recordingPath} frames=${artifact.totals.runtimeFrames} ` +
      `engines=ts-w1,ts-w4,ts-w8 reportDir=${resolve(configuredTsReportDir)}`,
  );
  process.exit(0);
}
const tsW1ReportPath = typescriptReportPath(1);
parityStage('rust:offline-account-import');
const nativeCheckpoint = await importOfflineCheckpointAccounts(artifact.checkpoint, {
  binaryPath: binary,
  runtimeSeed,
  entitySignerLabel: 'h1-hub',
});
writeFileSync(join(replayRoot, 'mesh.seed'), `${meshRoot}\n`, { mode: 0o600 });
// LevelDB readers rewrite physical metadata. The portable imported manifest
// therefore owns a frozen source, never a worker's subsequently opened copy.
const nativeSourceWal = join(replayRoot, 'source-wal');
await copyBoundAuthorityWal(boundWal, nativeSourceWal, artifact.source.binding, runtimeSeed);
const nativeBinding = await buildHltAuthoritySourceBinding(nativeSourceWal, runtimeSeed);
if (safeStringify(nativeBinding) !== safeStringify(artifact.source.binding)) {
  throw new Error('HLT_MIXED_PARITY_IMPORTED_SOURCE_BINDING');
}
const nativeRecording = join(replayRoot, 'recording-native-import.json');
writeHltHubRecording(nativeRecording, {
  ...artifact,
  checkpoint: nativeCheckpoint,
  source: { ...artifact.source, hubWalDir: 'source-wal', meshSeedFile: 'mesh.seed' },
});
const w1 = await replayRust(1, tsW1ReportPath);
const w4 = await replayRust(4, tsW1ReportPath);
const w8 = await replayRust(8, tsW1ReportPath);
const frames = artifact.totals.runtimeFrames;
const frameCountFields = [
  'frames',
  'effectDigestsCompared',
  'eventDigestsCompared',
  'localContinuationsCompared',
  'outboxDigestsCompared',
  'postStateHashesCompared',
] as const;
for (const [label, report] of [
  ['w1', w1],
  ['w4', w4],
  ['w8', w8],
] as const) {
  for (const field of frameCountFields) {
    if (report[field] !== frames)
      throw new Error(`HLT_MIXED_PARITY_COUNTER:${label}:${field}:${String(report[field])}:${frames}`);
  }
  if (report['runtimeRootsCompared'] !== frames + 1) {
    throw new Error(`HLT_MIXED_PARITY_RUNTIME_ROOTS:${label}:${String(report['runtimeRootsCompared'])}:${frames + 1}`);
  }
}
for (const field of ['frames', 'ingress', 'egress', 'directPayments'] as const) {
  if (w1[field] !== w4[field] || w1[field] !== w8[field]) {
    throw new Error(
      `HLT_MIXED_PARITY_RUST_WORKERS:${field}:` + `${String(w1[field])}:${String(w4[field])}:${String(w8[field])}`,
    );
  }
}
for (const [workers, report] of [
  [4, w4],
  [8, w8],
] as const) {
  assertRustParityAccountsRootsEqual(
    w1.accountsRoots,
    report.accountsRoots,
    `HLT_MIXED_PARITY_RUST_WORKERS:accountsRoots:w${workers}`,
  );
}
// Optional throughput ladder on the same recording: XLN_HLT_REPLAY_BENCH_WORKERS="16"
// replays both engines after the mandatory exact W1/W4/W8 verdict.
// Every extra replay must still produce the same accountsRoots; its wall time
// (HLT_MIXED_PARITY_STAGE lines) is the hub-only throughput evidence.
const benchWorkers = String(process.env['XLN_HLT_REPLAY_BENCH_WORKERS'] ?? '')
  .split(',')
  .map(value => value.trim())
  .filter(value => value.length > 0)
  .map(Number);
for (const workers of benchWorkers) {
  if (!Number.isSafeInteger(workers) || workers < 1 || workers > 64) {
    throw new Error(`HLT_MIXED_PARITY_BENCH_WORKERS_INVALID:${workers}`);
  }
  if ([1, 4, 8].includes(workers)) continue;
  await replayTypescript(workers);
  assertTsParityReportsEqual(tsW1, decodeTsParityReport(workers), workers);
  const bench = await replayRust(workers, tsW1ReportPath);
  assertRustParityAccountsRootsEqual(w1.accountsRoots, bench.accountsRoots, `HLT_MIXED_PARITY_BENCH_ROOTS:w${workers}`);
}
publishQaReplayReport(tsW1.trial);
const provenance = collectHltRunProvenance('rust');
console.log(
  `HLT_MIXED_TS_RUST_PARITY_OK recording=${recordingPath} frames=${frames} ` +
    `engines=ts-w1,ts-w4,ts-w8,rust-w1,rust-w4,rust-w8 accountsRoots=${safeStringify(w1.accountsRoots)} ` +
    `gitSha=${provenance.gitSha} gitDirtyFiles=${provenance.gitDirtyFiles} ` +
    `rustBinarySha256=${String(provenance.rustBinarySha256)} standLockToken=${String(provenance.standLockToken)}`,
);
