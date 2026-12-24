#!/usr/bin/env bun

import { assertCheckEnvironment } from '../../../../tools/checks/check-environment';
import { spawn } from 'node:child_process';

import {
  cleanupTestArtifactsBeforeRun,
  TEST_ARTIFACT_CLEANUP_DONE_ENV,
} from '../harness/test-artifact-cleanup';
import { sanitizeChildProcessEnv } from '../../../node/api/server/child-process-env';
import { assertBroadE2ERunHasNoUnresolvedReruns } from '../harness/selective-rerun/ledger';

const FAST_E2E_TARGETS = [
  {
    file: 'tests/e2e/recovery/e2e-brainvault-parity.spec.ts',
    title: 'standalone BrainVault creates and starts the XLN wallet with deterministic seed material',
  },
  {
    file: 'tests/e2e/payments/e2e-payment-smoke.spec.ts',
    title: 'fresh runtimes can open accounts, faucet, pay, and reload persisted state',
  },
  {
    file: 'tests/e2e/runtime/e2e-radapter-remote-part-1.spec.ts',
    title: 'remote wallet opens an existing hub runtime through radapter',
  },
  {
    file: 'tests/e2e/runtime/e2e-radapter-remote-part-1.spec.ts',
    title: 'health admin keeps QA evidence link-only and runtime adapter local',
  },
  {
    file: 'tests/e2e/runtime/e2e-radapter-remote-part-2.spec.ts',
    title: 'admin remote runtime control advances live state and exposes past frames',
  },
  {
    file: 'tests/e2e/runtime/e2e-radapter-remote-part-1.spec.ts',
    title: 'context dropdown groups H1 H2 H3 remote runtimes',
  },
  {
    file: 'tests/e2e/runtime/e2e-radapter-remote-part-1.spec.ts',
    title: 'admin remote runtime keeps raw RuntimeInput send private and account projection readable',
  },
  {
    file: 'tests/e2e/runtime/e2e-radapter-remote-part-2.spec.ts',
    title: 'runtime dropdown switches app-imported remote runtimes without manager route',
  },
  {
    file: 'tests/e2e/runtime/e2e-radapter-remote-part-2.spec.ts',
    title: 'bulk remote runtime import link validates mesh, custody, and market maker runtimes in browser',
  },
  {
    file: 'tests/e2e/payments/e2e-pay-deeplink.spec.ts',
    title: 'restores runtime and opens the pay screen from hash params',
  },
  {
    file: 'tests/e2e/runtime/e2e-active-tab-lock.spec.ts',
    title: 'React wallet transfers ownership only after the previous Runtime drains',
  },
  {
    file: 'tests/e2e/runtime/e2e-active-tab-lock.spec.ts',
    title: 'projection route cannot evict an active embedded Runtime owner',
  },
  {
    file: 'tests/e2e/runtime/e2e-ahb-isolated.spec.ts',
    title: 'bidirectional payments survive across two isolated browser contexts',
  },
  {
    file: 'tests/e2e-custody.spec.ts',
    title: 'separate custody daemon credits deposits and withdraws only from credited offchain balance',
  },
  {
    file: 'tests/e2e/product/e2e-lending.spec.ts',
    title: 'lending entry rejects zero amounts and leaves the wallet able to pay',
  },
  {
    file: 'tests/e2e-dispute.spec.ts',
    title: 'entity workspace dispute lifecycle returns reserve',
  },
  {
    file: 'tests/e2e/recovery/e2e-watchtower-recovery.spec.ts',
    title: 'restores a wiped runtime from standalone tower backup',
  },
  {
    file: 'tests/e2e/swap/e2e-swap-isolated.spec.ts',
    title: 'two isolated users trade against each other through one hub orderbook without market maker liquidity',
  },
  {
    file: 'tests/e2e-cross-j-swap.spec.ts',
    title: 'two users can place full, partial, and disputed cross-j swaps through the shared swap builder',
  },
  {
    file: 'tests/e2e-cross-j-swap.spec.ts',
    title: 'cross swap one-click prepares missing target account and inbound credit',
  },
];

const fastTargets = FAST_E2E_TARGETS.map((target) => `${target.file}::${target.title}`);
assertCheckEnvironment();
const passthrough = process.argv.slice(2);
if (passthrough.some(argument => argument === '--help' || argument === '-h')) {
  console.log('Usage: bun core/scripts/e2e/runners/run-e2e-fast.ts [isolated-runner options]');
  process.exit(0);
}
assertBroadE2ERunHasNoUnresolvedReruns();
const isCi = process.env['CI'] === 'true';
// A GitHub four-core runner cannot bootstrap one five-runtime stack while
// Playwright reads another: the second bootstrap can starve the first
// runtime's WebSocket event loop past the adapter deadline. Keep the complete
// stack lifecycle serial in CI; local workstations retain bounded parallelism.
const stackConcurrency = isCi ? 1 : 8;
cleanupTestArtifactsBeforeRun({
  reason: 'e2e-fast',
  scope: 'e2e',
  argv: passthrough,
});
const args = [
  'core/scripts/e2e/runners/run-e2e-parallel-isolated.ts',
  ...passthrough,
  `--shards=${stackConcurrency}`,
  '--workers-per-shard=1',
  '--max-mm-concurrency=1',
  `--max-reset-concurrency=${isCi ? 1 : 4}`,
  '--stack-timeout-ms=300000',
  '--pw-project=chromium',
  `--pw-files=${JSON.stringify(fastTargets)}`,
  '--video=off',
  '--trace=off',
  '--screenshot=only-on-failure',
  '--max-failures=1',
];

const child = spawn('bun', args, {
  env: sanitizeChildProcessEnv({
    ...process.env,
    [TEST_ARTIFACT_CLEANUP_DONE_ENV]: '1',
  }),
  stdio: 'inherit',
});
child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
