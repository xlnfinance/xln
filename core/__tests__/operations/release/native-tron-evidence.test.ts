import { safeStringify } from '../../../protocol/serialization';
import { afterEach, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { inspectLaunchEvidence } from '../../../../scripts/verification/launch-evidence';
import { cleanupTestArtifactsBeforeRun } from '../../../scripts/e2e/harness/test-artifact-cleanup';
import { MAINNET_GATE } from '../../../scripts/release/mainnet-gate-constants';
import {
  buildMainnetPreflightSteps, layerBudgetsMs, nativeTronManifestPath, parseMainnetPreflightArgs,
} from '../../../scripts/release/run-mainnet-preflight-gate';
import { buildWatchtowerEvidence, NATIVE_WATCHTOWER_FILES } from '../../../scripts/release/native-watchtower-evidence';
import {
  assertNativeTronSource, nativeTronArtifacts, reserveNativeTronStand, sealNativeTronEvidence, verifyNativeTronEvidence,
} from '../../../scripts/release/native-tron-evidence';

const source = { head: 'ab'.repeat(20), tree: 'cd'.repeat(20), dirty: '' };
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), 'native-evidence-test-'));
  roots.push(root);
  const stand = reserveNativeTronStand(root);
  for (const name of nativeTronArtifacts) {
    const file = join(stand, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, safeStringify({ fixture: name }));
  }
  for (const phase of ['drill', 'restore'] as const) {
    writeFileSync(join(stand, NATIVE_WATCHTOWER_FILES[phase]), safeStringify(buildWatchtowerEvidence({
      phase, gitHead: source.head, chainId: 2414086651, accountKey: `0x${'ab'.repeat(64)}`, lookupKey: `0x${'77'.repeat(32)}`,
      receipts: [{ txid: 'aa'.repeat(32), blockNumber: 40, energyUsageTotal: 1 }, { txid: 'bb'.repeat(32), blockNumber: 44, energyUsageTotal: 1 }],
      state: { nonce: 1n << 40n, disputeHash: `0x${'0'.repeat(64)}`, watchedReserve: 1000n, counterpartyReserve: 0n, collateral: 0n },
    })));
  }
  return { root, stand, output: join(root, 'manifest.json') };
};

test('native evidence pins eleven allowlisted artifacts to a fresh stand and a specific Git tree', () => {
  const { root, stand, output } = fixture();
  expect(reserveNativeTronStand(root)).not.toBe(stand);
  writeFileSync(join(stand, 'node.stdout.log'), 'private diagnostic');
  const evidence = sealNativeTronEvidence(stand, output, source);
  const bytes = readFileSync(output);
  expect(evidence.sha256).toBe(new Bun.CryptoHasher('sha256').update(bytes).digest('hex'));
  const manifest = JSON.parse(bytes.toString());
  expect(manifest).toMatchObject({ gitHead: source.head, gitTree: source.tree, releasePathsDirty: false });
  expect(manifest.artifacts.map((a: { path: string }) => a.path)).toEqual([...nativeTronArtifacts]);
  expect(manifest.artifacts).toHaveLength(11);
  expect(nativeTronArtifacts).not.toContain('reveal-port.json');
  expect(bytes.toString()).not.toContain('node.stdout.log');
  expect(bytes.toString()).not.toContain('private diagnostic');
  expect(() => verifyNativeTronEvidence(stand, evidence, source)).not.toThrow();
  expect(() => sealNativeTronEvidence(stand, output, source)).toThrow('EEXIST');
});

test('default preflight report and sealed native manifest survive watchtower and soak cleanup', () => {
  const { root, stand } = fixture();
  const report = join(root, parseMainnetPreflightArgs([]).outPath);
  mkdirSync(dirname(report), { recursive: true });
  const evidence = sealNativeTronEvidence(stand, nativeTronManifestPath(report, stand), source);
  writeFileSync(report, safeStringify({ nativeEvidence: evidence }));
  const env = {};
  for (const reason of ['watchtower-smoke', 'release-gate:ci']) {
    mkdirSync(join(root, '.logs/gates'), { recursive: true });
    const cleanup = cleanupTestArtifactsBeforeRun({ cwd: root, env, reason, argv: [] });
    expect(cleanup.removed).toContain('.logs/gates');
    verifyNativeTronEvidence(stand, evidence, source);
    expect(readFileSync(report, 'utf8')).toBe(safeStringify({ nativeEvidence: evidence }));
  }
});

test('changed source, artifact, manifest or stand cannot satisfy the pinned evidence', () => {
  const { stand, output } = fixture();
  const evidence = sealNativeTronEvidence(stand, output, source);
  for (const current of [{ ...source, head: 'ef'.repeat(20) }, { ...source, tree: 'ef'.repeat(20) }, { ...source, dirty: ' M core/foo.ts' }]) {
    expect(() => assertNativeTronSource(source, current)).toThrow('NATIVE_TRON_EVIDENCE_SOURCE_CHANGED');
    expect(() => verifyNativeTronEvidence(stand, evidence, current)).toThrow('NATIVE_TRON_EVIDENCE_MISMATCH');
  }
  expect(() => verifyNativeTronEvidence(fixture().stand, evidence, source)).toThrow('NATIVE_TRON_EVIDENCE_MISMATCH');
  const file = join(stand, 'economic.json');
  const original = readFileSync(file);
  writeFileSync(file, '{"stage":"changed"}');
  expect(() => verifyNativeTronEvidence(stand, evidence, source)).toThrow('NATIVE_TRON_EVIDENCE_MISMATCH');
  writeFileSync(file, original);
  chmodSync(output, 0o600);
  writeFileSync(output, '{}');
  expect(() => verifyNativeTronEvidence(stand, evidence, source)).toThrow('NATIVE_TRON_EVIDENCE_MISMATCH');
});

test('a missing result or linked directory cannot add external files to native evidence', () => {
  const { root, stand, output } = fixture();
  const subdir = join(stand, 'same-j');
  rmSync(subdir, { recursive: true });
  expect(() => sealNativeTronEvidence(stand, output, source)).toThrow();
  const external = join(root, 'external');
  mkdirSync(join(external, 'preflight'), { recursive: true });
  writeFileSync(join(external, 'preflight/same-j.json'), '{}');
  symlinkSync(external, subdir, 'dir');
  expect(() => sealNativeTronEvidence(stand, output, source)).toThrow('NATIVE_TRON_EVIDENCE_INVALID_FILE');
});

test('the manifest refuses watchtower evidence of another SHA or with extra fields', () => {
  const { stand, output } = fixture();
  const file = join(stand, NATIVE_WATCHTOWER_FILES.restore);
  const original = readFileSync(file, 'utf8');
  writeFileSync(file, safeStringify({ ...JSON.parse(original), gitHead: 'ef'.repeat(20) }));
  expect(() => sealNativeTronEvidence(stand, output, source)).toThrow('NATIVE_WATCHTOWER_EVIDENCE_SHA:restore');
  writeFileSync(file, safeStringify({ ...JSON.parse(original), privateKey: 'x' }));
  expect(() => sealNativeTronEvidence(stand, output, source)).toThrow('NATIVE_WATCHTOWER_EVIDENCE_KEYS');
  writeFileSync(file, original);
  expect(() => sealNativeTronEvidence(stand, output, source)).not.toThrow();
});

function launchFixture() {
  const { root, stand } = fixture();
  const files = { db: root, report: join(root, 'preflight.json'), tip: join(root, 'tip.json'), runs: join(root, 'runs.json') };
  const startedAt = '2026-12-01T10:00:00.000Z';
  const finishedAt = '2026-12-01T11:00:00.000Z';
  const steps = buildMainnetPreflightSteps({ layer: null, gitHead: source.head });
  const report = {
    verdict: 'MAINNET_PREFLIGHT_PASS', startedAt, finishedAt, gitHead: source.head, gitTree: source.tree,
    dirty: false, gitStatus: '', args: parseMainnetPreflightArgs(['--out', files.report]),
    thresholds: { ...MAINNET_GATE, minDiskFreeBytes: 1 }, layerBudgetsMs: layerBudgetsMs(steps), steps,
    results: steps.map(step => ({ ...step, status: 'pass', code: 0, durationMs: 1 })),
    nativeEvidence: sealNativeTronEvidence(stand, nativeTronManifestPath(files.report, stand), source),
  };
  const repository = { full_name: 'xlnfinance/xln' };
  const run = {
    repository, head_repository: repository, path: '.github/workflows/build-and-test.yml', event: 'push',
    head_sha: source.head, head_branch: 'main', run_number: 40, run_attempt: 1, status: 'completed',
    conclusion: 'success', updated_at: '2026-12-01T10:00:00Z',
  };
  const saveReport = (patch: object = {}) => writeFileSync(files.report, safeStringify({ ...report, ...patch }));
  const saveRuns = (...rows: unknown[]) => writeFileSync(files.runs, safeStringify({ total_count: rows.length, workflow_runs: rows }));
  saveReport();
  saveRuns(run);
  writeFileSync(files.tip, safeStringify({ sha: source.head }));
  const statuses = (since?: string, current = source) => Object.fromEntries(
    inspectLaunchEvidence(current, { ...files, since }, Date.parse(finishedAt)).map(row => [row.name, row.status]),
  );
  return { stand, files, report, run, saveReport, saveRuns, statuses };
}

test('offline inventory checks one sealed run, clean source, exact tree and the operator cutoff', () => {
  const { statuses, report, saveReport, stand } = launchFixture();
  expect(statuses(report.startedAt)).toEqual({
    checkout: 'MATCH', 'main tip': 'MATCH', 'main push': 'MATCH', 'report source': 'MATCH',
    'full preflight': 'MATCH', core: 'MATCH', paths: 'MATCH', endurance: 'MATCH', 'native TRON and watchtower': 'MATCH',
  });
  expect(statuses(report.finishedAt)).toMatchObject({ 'main push': 'STALE', 'full preflight': 'STALE' });
  expect(statuses(undefined, { ...source, dirty: ' M core/a.ts' })['checkout']).toBe('DIRTY_RELEASE_PATHS');
  saveReport({ gitTree: 'ab'.repeat(20) });
  expect(statuses()['report source']).toBe('WRONG_TREE');
  saveReport({ gitHead: source.head.slice(0, 9) });
  expect(statuses()['report source']).toBe('WRONG_REVISION');
  saveReport({ dirty: true });
  expect(statuses()['report source']).toBe('UNCLEAN_REPORT');
  saveReport();
  writeFileSync(join(stand, NATIVE_WATCHTOWER_FILES.restore), '{}');
  expect(statuses()['native TRON and watchtower']).toBe('NATIVE_TRON_EVIDENCE_MISMATCH');
});

test('a green label cannot replace a complete current preflight with candidate-bound health', () => {
  const { statuses, report, saveReport } = launchFixture();
  for (const [args, status] of [[{ tsFirst: true }, 'TS_FIRST'], [{ layer: 'core' }, 'PARTIAL'], [{ dryRun: true }, 'DRY_RUN']] as const) {
    saveReport({ args: { ...report.args, ...args } });
    expect(statuses()['full preflight']).toBe(status);
  }
  saveReport({ steps: report.steps.slice(1) });
  expect(statuses()['full preflight']).toBe('STALE_PLAN');
  saveReport({ verdict: 'MAINNET_PREFLIGHT_FAIL' });
  expect(statuses()['full preflight']).toBe('FAILED_OR_INCOMPLETE');
  saveReport({ finishedAt: '2026-12-02T10:00:00Z' });
  expect(statuses()['full preflight']).toBe('FUTURE_TIME');
  saveReport({ results: report.results.map(step => step.category === 'health' ? { ...step, command: 'bun run prod:health:capped-testnet' } : step) });
  expect(statuses()).toMatchObject({
    'full preflight': 'MAINNET_PREFLIGHT_STEP_EVIDENCE_INVALID', paths: 'MAINNET_PREFLIGHT_STEP_EVIDENCE_INVALID',
    core: 'MATCH', endurance: 'MATCH',
  });
});

test('offline inventory uses the latest main attempt and reports independent failures together', () => {
  const { files, statuses, run, saveRuns } = launchFixture();
  saveRuns({ ...run, run_attempt: 2, conclusion: 'failure' }, run);
  expect(statuses()['main push']).toBe('DEPLOY_CI_NOT_GREEN');
  saveRuns({ ...run, run_attempt: 2, updated_at: '2026-12-01T10:30:00Z' }, run);
  expect(statuses('2026-12-01T10:15:00Z')['main push']).toBe('MATCH');
  saveRuns({ ...run, head_sha: 'ff'.repeat(20) });
  expect(statuses()['main push']).toBe('DEPLOY_CI_IDENTITY_MISMATCH');
  writeFileSync(files.tip, `{"sha":"old","sha":"${source.head}"}`);
  expect(statuses()['main tip']).toBe('INVALID_JSON');
  writeFileSync(files.tip, safeStringify({ sha: 'ff'.repeat(20) }));
  rmSync(files.runs);
  writeFileSync(files.report, '{');
  expect(statuses()).toMatchObject({ 'main tip': 'WRONG_REVISION', 'main push': 'MISSING', 'report source': 'INVALID_JSON' });
});
