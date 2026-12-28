#!/usr/bin/env bun

import { bindHealthToCandidate } from './candidate-health-binding';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { MAINNET_GATE, MAINNET_GATE_LABELS } from './mainnet-gate-constants';
import {
  cleanupTestArtifactsBeforeRun,
  TEST_ARTIFACT_CLEANUP_DONE_ENV,
} from '../e2e/harness/test-artifact-cleanup';
import { sanitizeChildProcessEnv } from '../../node/api/server/child-process-env';
import { readGateSource, runGateSteps } from './gate-child-process';
import { soakBudgetMs } from './run-soak-gate';

const DEFAULT_POLICY_PATH = 'ops/capped-testnet-policy.json';

type ExceptionPolicy = {
  p0?: string;
  p1?: string;
  p2?: string;
  p3?: string;
};

export type CappedTestnetPolicy = {
  $schema?: string;
  name?: string;
  scope?: unknown;
  riskCapUsd?: unknown;
  riskCapEnforcement?: unknown;
  expectedTowers?: unknown;
  expectedHubs?: unknown;
  recoverySlaSeconds?: unknown;
  exceptionPolicy?: ExceptionPolicy;
  externalAuditRequired?: unknown;
  soakMinutes?: unknown;
};

export type CappedGateArgs = {
  policyPath: string;
  skipSoak: boolean;
  dryRun: boolean;
  allowDirty: boolean;
  keepTestArtifacts: boolean;
  outPath: string;
};

export type GateStep = {
  name: string;
  command: string;
  timeoutMs: number;
};

const timestampForPath = (): string =>
  new Date().toISOString().replace(/[:.]/g, '-');

const readFlagValue = (args: string[], index: number, flag: string): string => {
  const next = args[index + 1];
  if (!next || next.startsWith('--')) throw new Error(`Missing value for ${flag}`);
  return next;
};

export const parseCappedGateArgs = (argv = process.argv.slice(2)): CappedGateArgs => {
  let policyPath = DEFAULT_POLICY_PATH;
  let outPath = join('.logs', 'gates', `capped-testnet-${timestampForPath()}.json`);
  let skipSoak = false;
  let dryRun = false;
  let allowDirty = false;
  let keepTestArtifacts = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg) continue;
    if (arg === '--skip-soak') {
      skipSoak = true;
      continue;
    }
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (arg === '--allow-dirty') {
      allowDirty = true;
      continue;
    }
    if (arg === '--keep-test-artifacts' || arg === '--no-cleanup') {
      keepTestArtifacts = true;
      continue;
    }
    if (arg.startsWith('--policy=')) {
      policyPath = arg.slice('--policy='.length);
      continue;
    }
    if (arg === '--policy') {
      policyPath = readFlagValue(argv, index, arg);
      index += 1;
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
    throw new Error(`Unknown capped-testnet gate argument: ${arg}`);
  }

  return { policyPath, skipSoak, dryRun, allowDirty, keepTestArtifacts, outPath };
};

const asFiniteNumber = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

export const validateCappedTestnetPolicy = (policy: CappedTestnetPolicy): string[] => {
  const errors: string[] = [];
  if (policy.$schema !== MAINNET_GATE_LABELS.cappedPolicySchema) {
    errors.push('POLICY_SCHEMA_INVALID');
  }
  // Owner decision 2026-10-11: open participation, no global financial ceiling.
  // Bilateral credit limits and financial/recovery gates still apply. Reject a
  // stale capped-policy claim instead of presenting unrestricted funds as capped.
  if (policy.riskCapUsd !== null) errors.push(`POLICY_GLOBAL_RISK_CAP_FORBIDDEN:${String(policy.riskCapUsd)}`);
  if (policy.riskCapEnforcement !== 'not_applicable') {
    errors.push(`POLICY_RISK_CAP_ENFORCEMENT_NOT_APPLICABLE:${String(policy.riskCapEnforcement)}`);
  }
  if (asFiniteNumber(policy.expectedTowers) !== MAINNET_GATE.expectedTowers) {
    errors.push(`POLICY_EXPECTED_TOWERS_INVALID:${String(policy.expectedTowers)}`);
  }
  if (asFiniteNumber(policy.expectedHubs) !== MAINNET_GATE.expectedHubs) {
    errors.push(`POLICY_EXPECTED_HUBS_INVALID:${String(policy.expectedHubs)}`);
  }
  const recoverySlaSeconds = asFiniteNumber(policy.recoverySlaSeconds);
  if (recoverySlaSeconds === null || recoverySlaSeconds <= 0 || recoverySlaSeconds > MAINNET_GATE.recoverySlaSeconds) {
    errors.push(`POLICY_RECOVERY_SLA_INVALID:${String(policy.recoverySlaSeconds)}`);
  }
  if (policy.exceptionPolicy?.p0 !== 'forbidden') errors.push('POLICY_P0_EXCEPTION_INVALID');
  if (policy.exceptionPolicy?.p1 !== 'forbidden') errors.push('POLICY_P1_EXCEPTION_INVALID');
  if (policy.exceptionPolicy?.p2 !== 'owner_signoff_required') errors.push('POLICY_P2_EXCEPTION_INVALID');
  if (policy.exceptionPolicy?.p3 !== 'issue_required') errors.push('POLICY_P3_EXCEPTION_INVALID');
  if (policy.externalAuditRequired !== false) {
    errors.push('POLICY_EXTERNAL_AUDIT_SHOULD_BE_FALSE_FOR_CAPPED_TESTNET');
  }
  if (asFiniteNumber(policy.soakMinutes) !== MAINNET_GATE.soakMinutes) {
    errors.push(`POLICY_SOAK_MINUTES_INVALID:${String(policy.soakMinutes)}`);
  }
  if (!Array.isArray(policy.scope) || policy.scope.length === 0) {
    errors.push('POLICY_SCOPE_EMPTY');
  }
  return errors;
};

const loadPolicy = (path: string): CappedTestnetPolicy => {
  if (!existsSync(path)) throw new Error(`CAPPED_TESTNET_POLICY_MISSING:${path}`);
  return JSON.parse(readFileSync(path, 'utf8')) as CappedTestnetPolicy;
};

export const buildCappedTestnetGateSteps = (
  policy: CappedTestnetPolicy,
  options: { skipSoak: boolean; gitHead?: string },
): GateStep[] => {
  const soakMinutes = Math.floor(asFiniteNumber(policy.soakMinutes) ?? MAINNET_GATE.soakMinutes);
  const healthCommand = options.gitHead
    ? bindHealthToCandidate('bun run prod:health:capped-testnet', options.gitHead)
    : 'bun run prod:health:capped-testnet';
  const steps: GateStep[] = [
    { name: 'source check', command: 'bun run check', timeoutMs: 1_200_000 },
    { name: 'security audit pack', command: 'bun run security:audit-pack', timeoutMs: 120_000 },
    { name: 'release gate', command: 'bun run gate:release', timeoutMs: 7_200_000 },
    { name: 'full e2e gate', command: 'bun run test:e2e:full', timeoutMs: 7_200_000 },
    { name: 'watchtower smoke', command: 'bun run test:watchtower:smoke', timeoutMs: 240_000 },
    { name: 'capped topology health', command: healthCommand, timeoutMs: 180_000 },
  ];
  if (!options.skipSoak) {
    steps.push({
      name: 'one-hour release soak',
      command: `bun core/scripts/release/run-soak-gate.ts --profile=release --minutes=${soakMinutes}`,
      timeoutMs: soakBudgetMs('release', soakMinutes),
    });
  }
  return steps;
};

/** Only a clean run with every stage earns the pass marker. */
export const cappedTestnetVerdict = (dirty: boolean, skipSoak: boolean) =>
  dirty ? 'CAPPED_TESTNET_DIAGNOSTIC_ONLY' : skipSoak ? 'CAPPED_TESTNET_PARTIAL' : 'CAPPED_TESTNET_PASS';

const writeReport = (path: string, payload: unknown): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`);
};

const main = async (): Promise<void> => {
  const args = parseCappedGateArgs();
  const policy = loadPolicy(args.policyPath);
  const policyErrors = validateCappedTestnetPolicy(policy);
  if (policyErrors.length > 0) {
    throw new Error(`CAPPED_TESTNET_POLICY_INVALID:${policyErrors.join(',')}`);
  }

  const source = readGateSource();
  if (source.dirty && !args.allowDirty) throw new Error(`CAPPED_TESTNET_DIRTY_WORKTREE:\n${source.dirty}`);

  if (!args.dryRun) {
    cleanupTestArtifactsBeforeRun({
      reason: 'capped-testnet',
      argv: args.keepTestArtifacts ? ['--keep-test-artifacts'] : process.argv.slice(2),
    });
    process.env[TEST_ARTIFACT_CLEANUP_DONE_ENV] = '1';
  }

  const steps = buildCappedTestnetGateSteps(policy, { skipSoak: args.skipSoak, gitHead: source.head });
  const generatedOutputs = existsSync(args.outPath) ? [] : [args.outPath];
  const baseReport = {
    verdict: args.dryRun ? 'DRY_RUN' : 'RUNNING',
    startedAt: new Date().toISOString(),
    commit: source.head,
    dirtyWorktree: source.dirty,
    policyPath: args.policyPath,
    policy,
    steps,
  };
  writeReport(args.outPath, baseReport);

  console.log('XLN capped-testnet gate');
  console.log(`commit=${source.head}`);
  console.log(`policy=${args.policyPath}`);
  console.log(`report=${args.outPath}`);
  steps.forEach((step, index) => console.log(`${index + 1}. ${step.name}: ${step.command}`));
  if (args.dryRun) return;

  const { results, firstRed } = await runGateSteps(steps, {
    label: step => `capped:${step.name}`,
    env: () => sanitizeChildProcessEnv(process.env),
    afterStep: done => writeReport(args.outPath, { ...baseReport, verdict: 'RUNNING', results: done }),
  });
  if (firstRed) {
    writeReport(args.outPath, { ...baseReport, verdict: 'CAPPED_TESTNET_FAIL', results });
    process.exit(firstRed.code ?? 1);
  }
  const finalSource = readGateSource(generatedOutputs);
  if (finalSource.head !== source.head || finalSource.dirty !== source.dirty) {
    const verdict = 'CAPPED_TESTNET_FAIL';
    writeReport(args.outPath, {
      ...baseReport,
      verdict,
      error: `SOURCE_DRIFT:${source.head}->${finalSource.head}`,
      finalDirtyWorktree: finalSource.dirty,
      finishedAt: new Date().toISOString(),
      results,
    });
    throw new Error(`CAPPED_TESTNET_SOURCE_DRIFT:${source.head}->${finalSource.head}`);
  }
  const verdict = cappedTestnetVerdict(Boolean(source.dirty), args.skipSoak);
  writeReport(args.outPath, { ...baseReport, verdict, finishedAt: new Date().toISOString(), results });
  console.log(verdict);
};

if (import.meta.main) {
  main().catch((error) => {
    console.error('CAPPED_TESTNET_FAIL');
    console.error(error instanceof Error ? error.stack || error.message : String(error));
    process.exit(1);
  });
}
