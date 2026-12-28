#!/usr/bin/env bun

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { readGateSource, runGateSteps, type GateStepResult } from './gate-child-process';
import {
  assertNativeTronSource, reserveNativeTronStand, sealNativeTronEvidence, verifyNativeTronEvidence,
  type NativeTronEvidence,
} from './native-tron-evidence';

import { assertMinDiskFree, getMinDiskFreeBytes } from '../../support/storage-monitor';
import { MAINNET_GATE } from './mainnet-gate-constants';
import { bindHealthToCandidate } from './candidate-health-binding';
import {
  cleanupTestArtifactsBeforeRun,
  keepLastPassedRuns,
  TEST_ARTIFACT_CLEANUP_DONE_ENV,
  withoutTestArtifactCleanupDoneEnv,
} from '../e2e/harness/test-artifact-cleanup';

/**
 * Release invariant: a release needs all three layers green on one clean SHA. `gate:mainnet`
 * runs them in this order and takes no flag that skips one; a single-layer run (`--layer`)
 * can only end `MAINNET_PREFLIGHT_PARTIAL`.
 * core: before every push. predeploy: paths before rollout. paths: includes live candidate health. endurance: before a release candidate.
 */
export const GATE_LAYERS = ['core', 'paths', 'endurance'] as const;
export type GateLayer = typeof GATE_LAYERS[number];

export type MainnetPreflightArgs = {
  dryRun: boolean;
  allowDirty: boolean;
  /** One layer to run; null runs all three. */
  layer: GateLayer | 'predeploy' | null;
  /** Owner ruling (2026-12-25): TS-first pass defers Rust binaries and parity and emits `TS_FIRST_PREFLIGHT_PASS`. */
  tsFirst: boolean;
  keepTestArtifacts: boolean;
  outPath: string;
};

export type MainnetPreflightStep = {
  name: string;
  layer: GateLayer;
  category: 'source' | 'unit' | 'invariant' | 'security' | 'release' | 'e2e' | 'native' | 'recovery' | 'health' | 'parity' | 'scale';
  command: string;
  timeoutMs: number;
};

const timestampForPath = (): string =>
  new Date().toISOString().replace(/[:.]/g, '-');

export const nativeTronManifestPath = (report: string, stand: string): string =>
  join(dirname(report), basename(stand) + '.manifest.json');

const readFlagValue = (args: string[], index: number, flag: string): string => {
  const next = args[index + 1];
  if (!next || next.startsWith('--')) throw new Error(`Missing value for ${flag}`);
  return next;
};

export const parseMainnetPreflightArgs = (argv = process.argv.slice(2)): MainnetPreflightArgs => {
  let dryRun = false;
  let allowDirty = false;
  let layer: MainnetPreflightArgs['layer'] = null;
  let tsFirst = false;
  let keepTestArtifacts = false;
  // The watchtower stage cleans .logs/gates before the final native manifest verification.
  let outPath = join('.logs', `mainnet-preflight-${timestampForPath()}.json`);

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg) continue;
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (arg === '--allow-dirty') {
      allowDirty = true;
      continue;
    }
    if (arg.startsWith('--layer=')) {
      const name = arg.slice('--layer='.length);
      const known = name === 'predeploy' ? name : GATE_LAYERS.find(candidate => candidate === name);
      if (!known) throw new Error(`Unknown mainnet gate layer: ${name}`);
      layer = known;
      continue;
    }
    if (arg === '--ts-first') {
      tsFirst = true;
      continue;
    }
    if (arg === '--keep-test-artifacts' || arg === '--no-cleanup') {
      keepTestArtifacts = true;
      continue;
    }
    if (arg.startsWith('--out=')) {
      outPath = arg.slice('--out='.length);
      continue;
    }
    if (arg === '--out') {
      outPath = readFlagValue(argv, index, arg);
      index += 1;
      continue;
    }
    throw new Error(`Unknown mainnet preflight argument: ${arg}`);
  }

  return { dryRun, allowDirty, layer, tsFirst, keepTestArtifacts, outPath };
};

// Pay, same-J Swap, Lending and automatic Collateral (--same-j) plus Cross-swap on genuine TVM. Each phase
// consumes the ledger the previous one left, so the run needs a never-used stand path.
const NATIVE_TRON_PHASES = ['deploy-graph', 'economic', 'runtime-import', 'cross-network', 'cross-swap', 'same-j', 'same-j-restore', 'watchtower', 'watchtower-restore', 'wallet-exit', 'cross-exit'];
const NATIVE_TRON_FOUR_FLOWS = [
  // The native runner otherwise falls back to its historical financial stand.
  'test -d "$XLN_TRON_STAND_PATH" && test ! -e "$XLN_TRON_STAND_PATH/config.conf"',
  // Same-J replay evidence requires inline Account execution (scripts/tron/flows/same-j-steps.ts)
  // and an explicit case name (scripts/tron/native-stand.ts).
  ...NATIVE_TRON_PHASES.map(
    phase =>
      `${phase.startsWith('same-j') ? 'XLN_TS_ACCOUNT_WORKERS=0 XLN_TRON_SAME_J_CASE=preflight ' : ''}` +
      `bun run stand:run --reason preflight-native-${phase} --timeout-ms 600000 -- bun scripts/tron/native-stand.ts --${phase}`,
  ),
].join(' && ');

type MainnetPreflightPlanOptions = Pick<MainnetPreflightArgs, 'layer'> & { gitHead: string; tsFirst?: boolean };

/** The one stage table: every stage, its layer and its budget, in release order. */
export const buildMainnetPreflightSteps = (
  options: MainnetPreflightPlanOptions,
): MainnetPreflightStep[] => {
  const steps: MainnetPreflightStep[] = [
    { name: 'source and frontend checks', layer: 'core', category: 'source', command: 'bun run check', timeoutMs: 1_200_000 },
    // Measured ~19 min under load (AGENTS.md, Budgets).
    { name: 'unit tests', layer: 'core', category: 'unit', command: options.tsFirst ? 'bun run test:unit --ts-first' : 'bun run test:unit', timeoutMs: 1_800_000 },
    // A cold checkout compiles the workspace three times: lints, tests and the release binary.
    { name: 'Rust engine parity', layer: 'core', category: 'parity', command: 'bun run rscore:check', timeoutMs: 1_200_000 },
    {
      name: 'deterministic money invariants',
      layer: 'core',
      category: 'invariant',
      command: [
        'bun test',
        'core/__tests__/finance/state/derive-delta-property.test.ts',
        'core/__tests__/proofs/fx-admission.test.ts',
        'core/__tests__/runtime/observability/env-events-audit-commit.test.ts',
        'core/__tests__/operations/release/capped-testnet-gate.test.ts',
        'core/__tests__/operations/health/prod-health-smoke.test.ts',
      ].join(' '),
      timeoutMs: 240_000,
    },
    { name: 'security audit pack', layer: 'core', category: 'security', command: 'bun run security:audit-pack', timeoutMs: 120_000 },
    { name: 'release integration gate', layer: 'paths', category: 'release', command: 'bun run gate:release', timeoutMs: 7_200_000 },
    { name: 'full browser e2e evidence', layer: 'paths', category: 'e2e', command: 'bun run test:e2e:full', timeoutMs: 7_200_000 },
    { name: 'native TRON four flows', layer: 'paths', category: 'native', command: NATIVE_TRON_FOUR_FLOWS, timeoutMs: NATIVE_TRON_PHASES.length * 600_000 },
    { name: 'watchtower recovery smoke', layer: 'paths', category: 'recovery', command: 'bun run test:watchtower:smoke', timeoutMs: 240_000 },
    {
      name: 'one tower / three hub health',
      layer: 'paths',
      category: 'health',
      command: bindHealthToCandidate('bun run prod:health:capped-testnet', options.gitHead),
      timeoutMs: 180_000,
    },
    {
      name: 'radapter 100k bounded snapshot benchmark',
      layer: 'endurance',
      category: 'scale',
      command: 'bun run bench:radapter:hub100k:hot10k',
      timeoutMs: 2_400_000,
    },
  ];
  const filtered = options.tsFirst ? steps.filter(step => step.category !== 'parity') : steps;
  if (options.layer === 'predeploy') return filtered.filter(step => step.layer === 'paths' && step.category !== 'health');
  return options.layer ? filtered.filter(step => step.layer === options.layer) : filtered;
};

/** A layer's budget is the sum of its stage budgets. */
export const layerBudgetsMs = (steps: readonly MainnetPreflightStep[]): Partial<Record<GateLayer, number>> => {
  const budgets: Partial<Record<GateLayer, number>> = {};
  for (const step of steps) budgets[step.layer] = (budgets[step.layer] ?? 0) + step.timeoutMs;
  return budgets;
};

// A clean single-layer run succeeds without certifying the release.
// Keep the full-gate marker exclusive to complete, clean runs of all three layers.
export const completedMainnetPreflightVerdict = (
  releasePathsDirty: boolean,
  options: MainnetPreflightPlanOptions,
  results: readonly Omit<GateStepResult<MainnetPreflightStep>, 'durationMs'>[],
) => {
  const plan = buildMainnetPreflightSteps(options);
  if (results.length !== plan.length || plan.some((step, index) => {
    const result = results[index];
    return !result || result.layer !== step.layer || result.category !== step.category || result.name !== step.name ||
      result.command !== step.command || result.timeoutMs !== step.timeoutMs ||
      result.status !== 'pass' || result.code !== 0;
  })) throw new Error('MAINNET_PREFLIGHT_STEP_EVIDENCE_INVALID');
  if (releasePathsDirty) return 'MAINNET_PREFLIGHT_DIAGNOSTIC_ONLY';
  if (options.tsFirst) return options.layer === null ? 'TS_FIRST_PREFLIGHT_PASS' : 'TS_FIRST_PREFLIGHT_PARTIAL';
  return options.layer === null ? 'MAINNET_PREFLIGHT_PASS' : 'MAINNET_PREFLIGHT_PARTIAL';
};

const writeReport = (path: string, payload: unknown): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`);
};

const printPlan = (steps: MainnetPreflightStep[]): void => {
  console.log('');
  console.log('='.repeat(80));
  console.log('XLN mainnet preflight gate');
  console.log('='.repeat(80));
  steps.forEach((step, index) => {
    console.log(`${index + 1}. [${step.layer}/${step.category}] ${step.name}`);
    console.log(`   ${step.command}`);
  });
  for (const [layer, budgetMs] of Object.entries(layerBudgetsMs(steps))) {
    console.log(`layer ${layer}: budget ${Math.ceil(budgetMs / 60_000)} min`);
  }
  console.log('='.repeat(80));
};

const main = async (): Promise<void> => {
  const args = parseMainnetPreflightArgs();
  const source = readGateSource();
  const { head: gitHead, tree: gitTree, dirty } = source;
  const generatedOutputs: string[] = existsSync(args.outPath) ? [] : [args.outPath];
  const checkSource = () => assertNativeTronSource(source, readGateSource(generatedOutputs));
  if (dirty && !args.allowDirty) throw new Error(`MAINNET_PREFLIGHT_DIRTY_WORKTREE:\n${dirty}`);

  if (!args.dryRun) {
    cleanupTestArtifactsBeforeRun({
      reason: 'mainnet-preflight',
      argv: args.keepTestArtifacts ? ['--keep-test-artifacts'] : process.argv.slice(2),
    });
    process.env[TEST_ARTIFACT_CLEANUP_DONE_ENV] = '1';
    assertMinDiskFree();
  }

  const planOptions = { layer: args.layer, gitHead, tsFirst: args.tsFirst };
  const steps = buildMainnetPreflightSteps(planOptions);
  const report = {
    verdict: args.dryRun ? 'DRY_RUN' : 'RUNNING',
    startedAt: new Date().toISOString(),
    gitHead,
    gitTree,
    dirty: Boolean(dirty),
    gitStatus: dirty,
    thresholds: {
      regressionThresholdPct: MAINNET_GATE.regressionThresholdPct,
      expectedHubs: MAINNET_GATE.expectedHubs,
      expectedTowers: MAINNET_GATE.expectedTowers,
      minDiskFreeBytes: getMinDiskFreeBytes(),
    },
    args,
    layerBudgetsMs: layerBudgetsMs(steps),
    steps,
  };

  writeReport(args.outPath, report);
  printPlan(steps);
  console.log(`gitHead=${gitHead.slice(0, 12)}${dirty ? ' dirty' : ''}`);
  console.log(`minDiskFreeBytes=${getMinDiskFreeBytes()}`);
  console.log(`report=${args.outPath}`);
  if (args.dryRun) return;

  let stand = '';
  let evidence: NativeTronEvidence | undefined;
  let results: readonly GateStepResult<MainnetPreflightStep>[] = [];
  let childEnv: NodeJS.ProcessEnv;
  let verdict: ReturnType<typeof completedMainnetPreflightVerdict>;
  try {
    const { firstRed } = await runGateSteps(steps, {
      label: step => `mainnet:${step.category}:${step.name}`,
      group: step => step.layer,
      beforeStep: step => {
        childEnv = withoutTestArtifactCleanupDoneEnv();
        if (step.category === 'native') {
          checkSource();
          stand = reserveNativeTronStand('db');
          childEnv['XLN_TRON_STAND_PATH'] = stand;
        }
      },
      env: () => childEnv,
      afterStep: done => {
        results = done;
        const step = done.at(-1);
        if (step?.category === 'native' && step.status === 'pass') {
          checkSource();
          const output = nativeTronManifestPath(args.outPath, stand);
          evidence = sealNativeTronEvidence(stand, output, source);
          generatedOutputs.push(output);
        }
        writeReport(args.outPath, { ...report, results, nativeEvidence: evidence });
      },
    });
    if (firstRed) {
      for (const red of results.filter(result => result.code !== 0)) {
        console.error(`RED [${red.layer}/${red.category}] ${red.name} code=${String(red.code)}`);
      }
      writeReport(args.outPath, { ...report, verdict: 'MAINNET_PREFLIGHT_FAIL', results, nativeEvidence: evidence, finishedAt: new Date().toISOString() });
      process.exit(firstRed.code ?? 1);
    }
    checkSource();
    if (steps.some(step => step.category === 'native')) {
      if (!evidence) throw new Error('NATIVE_TRON_EVIDENCE_MISSING');
      verifyNativeTronEvidence(stand, evidence, source);
    }
    verdict = completedMainnetPreflightVerdict(report.dirty, planOptions, results);
  } catch (error) {
    writeReport(args.outPath, {
      ...report, verdict: 'MAINNET_PREFLIGHT_FAIL', results, nativeEvidence: evidence,
      error: error instanceof Error ? error.message : String(error), finishedAt: new Date().toISOString(),
    });
    throw error;
  }
  writeReport(args.outPath, {
    ...report, verdict, results, nativeEvidence: evidence, finishedAt: new Date().toISOString(),
  });
  // The stands of two releases stay: the sealed manifest of each can be checked against its files.
  if (stand) keepLastPassedRuns(stand, 2, { release: gitHead });
  console.log(verdict);
};

if (import.meta.main) {
  main().catch((error) => {
    console.error('MAINNET_PREFLIGHT_FAIL');
    console.error(error instanceof Error ? error.stack || error.message : String(error));
    process.exit(1);
  });
}
