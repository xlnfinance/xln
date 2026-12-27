#!/usr/bin/env bun

import { appendFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runGateSteps, type GateStepResult } from './gate-child-process';
import { gateDurationTable, gateFailureAnnotation, parseGateShard, shardGateUnits, type GateShard } from './gate-ci';

import { assertMinDiskFree, getMinDiskFreeBytes } from '../../support/storage-monitor';
import {
  cleanupTestArtifactsBeforeRun,
  TEST_ARTIFACT_CLEANUP_DONE_ENV,
  withoutTestArtifactCleanupDoneEnv,
} from '../e2e/harness/test-artifact-cleanup';
import { XLN_RELEASE_PATHS } from '../../../tools/release-snapshot/scope.ts';

type GateProfile = 'quick' | 'ci' | 'release';

type GateStep = {
  name: string;
  command: string;
  timeoutMs: number;
};

type StepResult = GateStepResult<GateStep>;

// A failing test prints its location and assertion at the end of the step's output.
const FAILURE_OUTPUT_CHARS = 200_000;

// The soak and the launch gates import this plan's budget from any working directory.
const REPO_ROOT = join(import.meta.dir, '..', '..', '..');

// Cross-j and hash-ladder tests are a release family, not a hand-maintained
// sample. Discovering the family makes every new edge-case suite enter the
// release gate automatically; a static list previously left nine financial
// suites green locally but invisible to CI/release.
const isCrossJRuntimeCoreTest = (name: string): boolean =>
  name.endsWith('.test.ts') &&
  (name.includes('cross-j') ||
    name.includes('cross-jurisdiction') ||
    name.includes('hash-ladder') ||
    name.includes('pull-registry'));

const collectCrossJRuntimeCoreTests = (directory: string): string[] =>
  readdirSync(join(REPO_ROOT, directory), { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name))
    .flatMap(entry => {
      const path = `${directory}/${entry.name}`;
      // This family executes the TS engine. Required Rust production and
      // semantic checks run through their own owning gates.
      if (entry.isDirectory()) return entry.name === 'rscore' ? [] : collectCrossJRuntimeCoreTests(path);
      return entry.isFile() && isCrossJRuntimeCoreTest(entry.name) ? [path] : [];
    });

const CROSS_J_RUNTIME_CORE_TESTS = collectCrossJRuntimeCoreTests('core/__tests__').sort();

if (CROSS_J_RUNTIME_CORE_TESTS.length === 0) {
  throw new Error('RELEASE_GATE_CROSS_J_TEST_FAMILY_EMPTY');
}

const RUNTIME_CORE_TESTS = [
  'core/__tests__/testing/audit/audit-failfast-regressions-part-1.test.ts',
  'core/__tests__/testing/audit/audit-failfast-regressions-part-2.test.ts',
  'core/__tests__/testing/audit/audit-failfast-regressions-part-3.test.ts',
  'core/__tests__/testing/audit/audit-failfast-regressions-part-4.test.ts',
  'core/__tests__/testing/audit/audit-failfast-regressions-part-5.test.ts',
  'core/__tests__/testing/audit/audit-failfast-regressions-part-6.test.ts',
  // Current lending admission must preserve signed-command authority and exact
  // rejection behavior while admitting the existing production product.
  'core/__tests__/proofs/fx-admission.test.ts',
  'core/__tests__/runtime/ingress/recovery/lending-production-admission.test.ts',
  'core/__tests__/finance/lending/rejected-draw.test.ts',
  'core/__tests__/finance/lending/stale-repayment.test.ts',
  'core/__tests__/finance/lending/loan-covenant.test.ts',
  'core/__tests__/finance/state/lending.test.ts',
  'core/__tests__/finance/state/lending-funding.test.ts',
  'core/__tests__/storage/durability/lending-real-crash-recovery.test.ts',
  'core/__tests__/storage/runtime/storage-canonical-hash.test.ts',
  'core/__tests__/storage/recovery/storage-crash-recovery.test.ts',
  'core/__tests__/storage/recovery/portable/local-commit-outbox-replay.test.ts',
  'core/__tests__/storage/history/storage-frame-journal-retention.test.ts',
  'core/__tests__/jurisdiction/submission/recovery/j-submit-crash-recovery.test.ts',
  'core/__tests__/jurisdiction/submission/recovery/j-submit-real-rpc-crash-recovery.test.ts',
  'core/__tests__/jurisdiction/submission/recovery/j-submit-durability.test.ts',
  'core/__tests__/jurisdiction/submission/tron-signed-transaction.test.ts',
  'core/__tests__/jurisdiction/adapter/tron/tron-broadcast.test.ts',
  'core/__tests__/jurisdiction/adapter/tron/tron-finality.test.ts',
  'core/__tests__/registration/numbered/tron-registration-finality.test.ts',
  'core/__tests__/registration/numbered/tron-registration-replacement.test.ts',
  'core/__tests__/registration/numbered/numbered-registration-intent.test.ts',
  'core/__tests__/registration/numbered/numbered-registration-rpc.test.ts',
  'core/__tests__/operations/health/native-server-jurisdiction.test.ts',
  'tests/frontend/move/external-recipient.test.ts',
  ...CROSS_J_RUNTIME_CORE_TESTS,
  'core/__tests__/entity/boundaries/entity-frame-j-broadcast-continuation.test.ts',
  'core/__tests__/storage/recovery/runtime-recovery-timestamp.test.ts',
  'core/__tests__/network/relay/relay-router.test.ts',
  'core/__tests__/network/pathfinding/direct-runtime-bun.test.ts',
  'core/__tests__/network/p2p/p2p-connect-idempotent.test.ts',
  'core/__tests__/network/p2p/p2p-direct-policy.test.ts',
  'core/__tests__/security/dispute/evidence/proof-builder.test.ts',
  'core/__tests__/security/dispute/dispute-hanko-monotonicity.test.ts',
  'core/__tests__/security/authority/transformer-ordering.test.ts',
  'core/__tests__/orchestrator/health/orchestrator-health-model.test.ts',
  'core/__tests__/orchestrator/recovery/orchestrator-reset-guard.test.ts',
  'core/__tests__/jurisdiction/history/jreplica-state-root.test.ts',
  'core/__tests__/storage/recovery/persistence-inspect.test.ts',
  'core/__tests__/security/watchtower/watchtower-rpc-last-resort.test.ts',
  'core/__tests__/security/watchtower/watchtower-restart-resilience.test.ts',
  'core/__tests__/security/watchtower/watchtower-tron-submission.test.ts',
  'core/__tests__/security/policy/terminal-resource-bounds.test.ts',
  'native/__tests__/desktop-security.test.ts',
  'native/__tests__/extension.test.ts',
  'native/__tests__/capacitor-config.test.ts',
  'native/__tests__/native-build-options.test.ts',
  'native/__tests__/native-deeplink.test.ts',
  'native/__tests__/lazy-entity-id.test.ts',
  'native/__tests__/watchtower-recovery-flow.test.ts',
]
  .map(path => {
    if (!existsSync(join(REPO_ROOT, path))) throw new Error(`RELEASE_GATE_TEST_MISSING:${path}`);
    return path;
  })
  .join(' ');

const RELEASE_PATHS = XLN_RELEASE_PATHS.join(' ');

const quickSteps: GateStep[] = [
  { name: 'frontend generated aliases', command: 'cd frontend && bunx svelte-kit sync', timeoutMs: 60_000 },
  { name: 'source checks', command: 'bun run check:src', timeoutMs: 600_000 },
  // GitHub needed 29.2s for the unit portion alone, then the contract proof was
  // killed by the old 30s watchdog. Keep both portions and allow cold CI setup.
  { name: 'release integrity tests', command: 'bun run test:release-integrity', timeoutMs: 120_000 },
  // The complete family takes ~160s locally, including its real-clock tower.
  // CI needs headroom for slower execution without dropping any assertions.
  { name: 'runtime core unit tests', command: `bun test ${RUNTIME_CORE_TESTS}`, timeoutMs: 420_000 },
  {
    name: 'bilateral same-height collision',
    command: 'bun run test:consensus:collision',
    timeoutMs: 120_000,
  },
  {
    name: 'diff whitespace check',
    command: `git diff --check -- ${RELEASE_PATHS}`,
    timeoutMs: 30_000,
  },
];

const ciPreE2eSteps: GateStep[] = [
  ...quickSteps,
  { name: 'flow E2E coverage contract', command: 'bun run test:e2e:coverage', timeoutMs: 30_000 },
  { name: 'frontend check', command: 'bun run check:frontend', timeoutMs: 180_000 },
  { name: 'contract full suite', command: 'bun run test:contracts:full', timeoutMs: 240_000 },
  {
    name: 'signed exit gas budget',
    command:
      "bun run stand:run --reason signed-exit-gas --timeout-ms 180000 -- forge test --root jurisdictions --match-contract 'Dispute(GasAdmission|IngressGas|CounterGas)Test|FundingExitTest' --fuzz-seed 0x20261012 -vv && bun core/scripts/checks/contracts/check-exit-gas-bytecode.ts",
    timeoutMs: 190_000,
  },
  { name: 'RPC settlement parity', command: 'bun run test:rpc-settlement', timeoutMs: 240_000 },
  { name: 'security audit pack', command: 'bun run security:audit-pack', timeoutMs: 30_000 },
  { name: 'storage WAL smoke', command: 'bun run test:persistence:cli', timeoutMs: 120_000 },
  { name: 'watchtower smoke', command: 'bun run test:watchtower:smoke', timeoutMs: 120_000 },
  { name: 'bootstrap soundcheck', command: 'bun run prod:bootstrap:soundcheck', timeoutMs: 1_200_000 },
];

// Only the React wallet at /ui/ gates a release. Each group uses the existing
// production stand, its real contracts and an isolated state directory retained as
// CI evidence. A unit is what one CI shard must run together: a stand alone, or a
// build followed by the stand that serves it.
const reactWalletE2eUnits: GateStep[][] = (
  [
    [
      'React payment and admission E2E',
      'e2e-payment.spec.ts,e2e-lending-availability.spec.ts,e2e-reserve-funding.spec.ts',
      'payment',
    ],
    [
      'React credit limits and payment notices E2E',
      'e2e-direct-credit.spec.ts,e2e-account-credit.spec.ts,e2e-notifications.spec.ts',
      'direct-credit',
    ],
    ['React collateral and signed credit request E2E', 'e2e-collateral.spec.ts', 'credit-request'],
    ['React ordinary swap E2E', 'e2e-swap.spec.ts', 'swap'],
    ['React swap cancellation E2E', 'e2e-swap-cancel.spec.ts', 'swap-cancel'],
    ['React cross swap E2E', 'e2e-cross-swap.spec.ts,e2e-cross-swap-weth.spec.ts', 'cross-swap'],
    ['React partial cross swap E2E', 'e2e-cross-swap-partial.spec.ts', 'cross-swap-partial'],
    ['React live walk E2E', 'e2e-live-walk.spec.ts', 'live-walk'],
    ['React dispute E2E', 'e2e-dispute-finality.spec.ts', 'dispute'],
    [
      'React offline protection E2E',
      'e2e-dispute-protection.spec.ts',
      'protection',
    ],
    // Separate real fresh-device restores keep each stand inside its existing
    // budget; the combined four-test group measured 242.5s against 240s.
    ['React file recovery E2E', 'e2e-file-restore.spec.ts', 'file-recovery'],
    [
      'React wallet setup and tower recovery E2E',
      'e2e-tower-restore.spec.ts,e2e-sovereignty.spec.ts,e2e-wallet-setup.spec.ts,e2e-recovery-words.spec.ts',
      'recovery',
    ],
    [
      'React lending E2E',
      'e2e-lending.spec.ts,lending/e2e-bank-policy.spec.ts,lending/e2e-demand.spec.ts,lending/e2e-principal.spec.ts,lending/e2e-unfunded.spec.ts',
      'lending',
    ],
    [
      'React onboarding and ownership E2E',
      'e2e-wallet-entry.spec.ts,e2e-demo-sync.spec.ts,e2e-tutorial-company.spec.ts,e2e-company-shares.spec.ts',
      'ownership',
    ],
    // Two of these move the clock of their stand by days, and one sets the terms of its bank, so each has a stand of its own.
    ['React basic tutorial E2E', 'e2e-tutorial-basic.spec.ts', 'tutorial-basic'],
    ['React advanced tutorial E2E', 'e2e-tutorial-advanced.spec.ts', 'tutorial-advanced'],
    ['React board replacement E2E', 'e2e-board-replacement.spec.ts', 'board-replacement'],
    ['React 2-of-2 shared Entity E2E', 'e2e-two-of-two-wallet.spec.ts', 'two-of-two'],
    [
      'React home faucet and move E2E',
      'e2e-home-faucet.spec.ts,e2e-repeat-faucet.spec.ts,e2e-move.spec.ts',
      'faucet-move',
    ],
    // The exchange and its shop need the custody process, which only this stand starts.
    [
      'React exchange sign-in, shop and reload E2E',
      'e2e-bridge-login.spec.ts,e2e-bridge-shop.spec.ts,e2e-recovery.spec.ts',
      'bridge',
    ],
    // Builds the package and starts Chrome with it twice.
    ['Chrome extension E2E', 'e2e-extension.spec.ts', 'extension'],
    ['React network switch E2E', 'e2e-network-switch.spec.ts', 'network-switch'],
    ['React appearance and skins E2E', 'e2e-appearance.spec.ts,e2e-wallet-skins.spec.ts', 'appearance'],
    ['React journal and every screen E2E', 'e2e-ledger-home.spec.ts,e2e-visual-pipeline.spec.ts', 'screens'],
  ] as const
)
  .map<GateStep[]>(([name, tests, directory]) => [
    {
      name,
      command:
        `XLN_LOCAL_PROD_SMOKE_DIR=.logs/gates/react-${directory} ` +
        `XLN_LOCAL_PROD_SMOKE_WALLET_TESTS=${tests} ` +
        `bun run stand:run --reason react-${directory} --timeout-ms 240000 -- bun run prod:smoke:local`,
      timeoutMs: 300_000,
    },
  ])
  .concat([
    [
      {
        name: 'React production build',
        command:
          'NODE_ENV=production XLN_UI_BASE=/ XLN_UI_STACK_ORIGIN= ' +
          'bun run stand:run --reason react-production-build --timeout-ms 240000 -- bun run --cwd "$PWD/ui" build',
        timeoutMs: 300_000,
      },
      {
        name: 'React production artifact E2E',
        command:
          'XLN_LOCAL_PROD_SMOKE_WALLET_ARTIFACT_DIR="$PWD/ui/dist" ' +
          'XLN_LOCAL_PROD_SMOKE_DIR=.logs/gates/react-production ' +
          'XLN_LOCAL_PROD_SMOKE_WALLET_TESTS=e2e-production-wallet.spec.ts ' +
          'bun run stand:run --reason react-production --timeout-ms 240000 -- bun run prod:smoke:local',
        timeoutMs: 300_000,
      },
    ],
    [
      {
        name: 'React outage build',
        command:
          'NODE_ENV=production XLN_UI_BASE=/ XLN_UI_STACK_ORIGIN= XLN_UI_DIAGNOSTICS=1 XLN_UI_BUILD_DIR="$PWD/.logs/outage-ui" ' +
          'bun run stand:run --reason react-outage-build --timeout-ms 240000 -- bun run --cwd "$PWD/ui" build',
        timeoutMs: 300_000,
      },
      {
        // The owner must still exit while the Hub, its server and the tower are all down.
        name: 'React Hub outage exit E2E',
        command:
          'XLN_LOCAL_PROD_SMOKE_WALLET_ARTIFACT_DIR="$PWD/.logs/outage-ui" ' +
          'XLN_LOCAL_PROD_SMOKE_DIR=.logs/gates/react-hub-outage ' +
          'XLN_LOCAL_PROD_SMOKE_WALLET_TESTS=e2e-hub-outage-exit.spec.ts ' +
          'bun run stand:run --reason react-hub-outage --timeout-ms 240000 -- bun run prod:smoke:local',
        timeoutMs: 300_000,
      },
    ],
  ]);

const ledgerArchiveSteps: GateStep[] = [
  {
    name: 'Ledger release archive E2E',
    command: 'bun run stand:run --reason ledger-release-archive --timeout-ms 240000 -- bash scripts/verification/test-ledger-archive.sh',
    timeoutMs: 300_000,
  },
];

const walletE2eUnits: GateStep[][] = [
  [{
    name: 'React discovery recovery',
    command: 'bun run stand:run --reason wallet-discovery --timeout-ms 120000 -- bun test ./ui/browser-tests/screens/gate-discovery.test.ts',
    timeoutMs: 130_000,
  }],
  ...reactWalletE2eUnits,
];

const releasePreE2eSteps: GateStep[] = [
  ...ciPreE2eSteps,
  { name: 'bootstrap epoch rotation', command: 'bun run prod:bootstrap:rotation', timeoutMs: 1_200_000 },
  // Live recording, verified export and W1/W4 replay require one complete WAL per
  // scenario. The 600s budget interrupted the final 39-frame replay (11s alone).
  { name: 'deterministic replay oracle', command: 'bun run check:determinism', timeoutMs: 720_000 },
  { name: 'real WebSocket P2P relay', command: 'bun run test:p2p:relay', timeoutMs: 240_000 },
  // Keep the full deterministic scenario catalog in the release contract.
  // The isolated RPC runner below intentionally exercises only its expensive
  // core subset; without this step multi-sig/rapid-fire and other pure flows
  // could regress while every documented release command stayed green.
  { name: 'all deterministic scenarios', command: 'bun core/scenarios/run.ts --set=all', timeoutMs: 1_200_000 },
  { name: 'RPC system scenarios', command: 'bun run test:system:parallel', timeoutMs: 1_200_000 },
  // Tokens, a company and a hub registered on a running stack that listed only
  // the production genesis token. Before it, no gate moved value in a token id
  // outside the built-in catalog.
  {
    name: 'live registration system scenario',
    command: 'bun core/scenarios/run.ts live-registration --mode=rpc --single',
    timeoutMs: 600_000,
  },
  {
    name: 'cross-j system scenario',
    command: 'bun core/scenarios/run.ts cross-j --mode=rpc --single',
    timeoutMs: 600_000,
  },
  {
    name: 'MM mesh system scenario',
    command: 'bun core/scenarios/run.ts mm-mesh --mode=rpc --single',
    timeoutMs: 600_000,
  },
  { name: 'hub 10k storage benchmark', command: 'bun run bench:radapter:hub10k', timeoutMs: 1_200_000 },
  // Two command line wallets on the whole server: accounts, payments and a restore on a new device.
  {
    name: 'command line wallet on the whole stack',
    command: 'XLN_HLT_ENGINE=ts bun run stand:run --reason cli-orchestration --timeout-ms 600000 -- bun run test:cli:orchestration',
    timeoutMs: 660_000,
  },
  // Takes every spec of frontend/tests except the Svelte wallet's own. One of them starts a real flow from the QA page.
  {
    name: 'public pages E2E',
    command:
      'bun run build && XLN_VITE_FORCE_HTTP=1 bun run stand:run --reason public-pages --timeout-ms 600000 -- ' +
      'bun run --cwd frontend test --reporter=list',
    timeoutMs: 720_000,
  },
  { name: 'Foundation Hanko of the last signed release', command: 'bun run foundation-release:verify', timeoutMs: 30_000 },
];

// A release candidate has not been deployed yet, so querying the current production
// endpoint cannot validate this SHA. Deployment topology health stays mandatory in
// the mainnet/capped-testnet preflight and the post-deploy operations gate.

// The checks before the browser stands are one unit: they keep their declared
// order, generated aliases first.
const profileUnits: Record<GateProfile, GateStep[][]> = {
  quick: [quickSteps],
  ci: [ciPreE2eSteps, ...walletE2eUnits, ledgerArchiveSteps],
  // The last step installs the two web builds that the Ledger step has just made.
  release: [releasePreE2eSteps, ...walletE2eUnits, [
    ...ledgerArchiveSteps,
    { name: 'web archive install', command: 'bun test ./scripts/deployment/web-artifacts.test.ts', timeoutMs: 180_000 },
  ]],
};

/** The longest a profile may run before one of its own step watchdogs has fired. */
export const gateBudgetMs = (profile: GateProfile): number =>
  profileUnits[profile].flat().reduce((sum, step) => sum + step.timeoutMs, 0);

function parseProfile(): GateProfile {
  const args = process.argv.slice(2);
  const explicit =
    args.find(arg => arg.startsWith('--profile='))?.split('=')[1] ||
    args.find(arg => arg === '--quick' || arg === '--ci' || arg === '--release')?.slice(2);
  if (explicit === 'quick' || explicit === 'ci' || explicit === 'release') return explicit;
  if (process.env['CI'] === 'true') return 'ci';
  return 'quick';
}

function parseShard(): GateShard {
  const raw = process.argv.slice(2).find(arg => arg.startsWith('--shard='))?.slice('--shard='.length);
  return raw === undefined ? { index: 1, total: 1 } : parseGateShard(raw);
}

const gateTitle = (profile: GateProfile, shard: GateShard): string =>
  shard.total === 1 ? profile : `${profile} shard ${shard.index}/${shard.total}`;

function parseFromStep(totalSteps: number): number {
  const raw = process.argv.slice(2).find(arg => arg.startsWith('--from='))?.slice('--from='.length);
  if (!raw) return 1;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > totalSteps) {
    throw new Error(`RELEASE_GATE_FROM_STEP_INVALID:${raw}:range=1..${totalSteps}`);
  }
  return parsed;
}

function printPlan(profile: GateProfile, title: string, steps: GateStep[], fromStep: number): void {
  console.log('');
  console.log('='.repeat(76));
  console.log(
    fromStep > 1
      ? `XLN release gate: ${title} [DEBUG_PARTIAL_NOT_RELEASE from=${fromStep}/${steps.length}]`
      : `XLN release gate: ${title}`,
  );
  console.log('='.repeat(76));
  if (profile !== 'quick') {
    console.log(`Disk guard: minFreeBytes=${getMinDiskFreeBytes()}`);
  }
  steps.forEach((step, index) => {
    const stepNo = index + 1;
    if (stepNo < fromStep) return;
    console.log(`${stepNo}. ${step.name}`);
    console.log(`   ${step.command}`);
    console.log(`   timeoutMs=${step.timeoutMs}`);
  });
  console.log('='.repeat(76));
  console.log('');
}

function printSummary(title: string, results: StepResult[], fromStep: number): void {
  console.log('');
  console.log('='.repeat(76));
  console.log(
    fromStep > 1
      ? `XLN release gate summary: ${title} [DEBUG_PARTIAL_NOT_RELEASE from=${fromStep}]`
      : `XLN release gate summary: ${title}`,
  );
  console.log('='.repeat(76));
  for (const result of results) {
    const seconds = (result.durationMs / 1000).toFixed(1);
    const status = result.code === 0 ? 'pass' : `fail(${result.code ?? 'signal'})`;
    console.log(`${status.padEnd(12)} ${seconds.padStart(8)}s  ${result.name}`);
  }
  console.log('='.repeat(76));
}

async function main(): Promise<void> {
  const profile = parseProfile();
  const shard = parseShard();
  const title = gateTitle(profile, shard);
  const allSteps = shardGateUnits(profileUnits[profile], shard);
  if (allSteps.length === 0) throw new Error(`RELEASE_GATE_SHARD_EMPTY:${title}`);
  const fromStep = parseFromStep(allSteps.length);
  if (fromStep > 1 && process.env['CI'] === 'true') {
    throw new Error('RELEASE_GATE_PARTIAL_FORBIDDEN_IN_CI');
  }
  const steps = allSteps.slice(fromStep - 1);
  if (process.argv.includes('--plan')) {
    printPlan(profile, title, allSteps, fromStep);
    return;
  }
  cleanupTestArtifactsBeforeRun({ reason: `release-gate:${profile}` });
  process.env[TEST_ARTIFACT_CLEANUP_DONE_ENV] = '1';
  if (profile !== 'quick') assertMinDiskFree();
  printPlan(profile, title, allSteps, fromStep);

  let output = '';
  const { results, firstRed } = await runGateSteps(steps, {
    label: step => step.name,
    env: withoutTestArtifactCleanupDoneEnv,
    beforeStep: () => {
      output = '';
    },
    onOutput: text => {
      output = (output + text).slice(-FAILURE_OUTPUT_CHARS);
    },
  });
  printSummary(title, results, fromStep);
  const summaryPath = process.env['GITHUB_STEP_SUMMARY'];
  if (summaryPath) appendFileSync(summaryPath, gateDurationTable(`Release gate: ${title}`, results));
  if (firstRed) {
    console.log(gateFailureAnnotation(firstRed.name, output));
    console.error(`Release gate failed at step: ${firstRed.name}`);
    process.exit(firstRed.code ?? 1);
  }
}

if (import.meta.main) main().catch(error => {
  console.error('Release gate runner failed:', error instanceof Error ? error.stack || error.message : String(error));
  process.exit(1);
});
