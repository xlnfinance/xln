#!/usr/bin/env bun

import { readFileSync } from 'node:fs';

import { readRuntimeExceptionSites, scanRuntimeExceptionSites } from './runtime-exception-sites';

import { safeStringify } from '../../../protocol/serialization';
import { deliveryFailure, isDeliveryResult } from '../../../protocol/payments/delivery-result';
import {
  buildRuntimeFailureSignal,
  classifyRuntimeFaucetFailure,
  classifyRuntimeJBatchFailure,
  classifyRuntimeMarketMakerFailure,
  classifyRuntimeTransportFailure,
  isRuntimeFailureSignal,
  type RuntimeFailureSignal,
} from '../../../protocol/errors/failure-taxonomy';
import { publicAggregatedHealth } from '../../../node/api/server/health/redaction';
import { resolveRuntimeImportReadiness } from '../../../node/orchestrator/replica-import/runtime-import-readiness';

const readText = (path: string): string => {
  const splitSources: Record<string, string[]> = {
    'core/runtime.ts': [
      'core/runtime.ts',
      'core/runtime/composition.ts',
      'core/node/api/public/runtime-public.ts',
      'core/runtime/frame/apply.ts',
      'core/runtime/frame/dispatch.ts',
      'core/runtime/frame/intake/execution-state.ts',
      'core/runtime/frame/lifecycle/finish.ts',
      'core/runtime/frame/intake/admission.ts',
      'core/runtime/frame/intake/finalize.ts',
      'core/runtime/frame/intake/reducer.ts',
      'core/runtime/frame/plan.ts',
      'core/runtime/frame/lifecycle/post-commit.ts',
      'core/runtime/frame/lifecycle/prepare.ts',
      'core/runtime/frame/process-profile.ts',
      'core/runtime/frame/intake/recovery.ts',
      'core/runtime/frame/snapshot.ts',
      'core/runtime/frame/lifecycle/start.ts',
      'core/runtime/frame/transaction.ts',
      'core/runtime/frame/lifecycle/writer-lock.ts',
    ],
    'core/runtime/loop/loop.ts': [
      'core/runtime/loop/loop.ts',
      'core/runtime/frame/intake/discard.ts',
      'core/runtime/loop/loop-lifecycle.ts',
      'core/runtime/loop/loop-failure.ts',
    ],
    'core/runtime/mempool/entity-inputs.ts': [
      'core/runtime/mempool/entity-inputs.ts',
      'core/runtime/admit/entity-input-admission.ts',
      'core/runtime/admit/entity-input-atomic.ts',
      'core/runtime/admit/entity-input-contract.ts',
      'core/runtime/admit/entity-input-output.ts',
      'core/runtime/admit/entity-input-replica.ts',
      'core/runtime/admit/entity-input-staging.ts',
    ],
    'core/entity/tx/handlers/account/index.ts': [
      'core/entity/tx/handlers/account/index.ts',
      'core/entity/tx/handlers/account/input-phases.ts',
    ],
    'core/entity/tx/handlers/dispute/index.ts': [
      'core/entity/tx/handlers/dispute/index.ts',
      'core/entity/tx/handlers/dispute/shared.ts',
      'core/entity/tx/handlers/dispute/start.ts',
      'core/entity/tx/handlers/dispute/start-admission.ts',
      'core/entity/tx/handlers/dispute/start-evidence.ts',
      'core/entity/tx/handlers/dispute/start-hanko.ts',
      'core/entity/tx/handlers/dispute/finalize.ts',
      'core/entity/tx/handlers/dispute/finalize-admission.ts',
      'core/entity/tx/handlers/dispute/finalize-proof.ts',
    ],
    'core/account/consensus/proposal/propose.ts': [
      'core/account/consensus/proposal/propose.ts',
      'core/account/consensus/proposal/admission.ts',
      'core/account/consensus/proposal/frame.ts',
      'core/account/consensus/proposal/proof.ts',
      'core/account/consensus/proposal/finalize.ts',
      'core/account/consensus/proposal/transactions.ts',
    ],
    'core/account/consensus/index.ts': [
      'core/account/consensus/index.ts',
      'core/account/consensus/incoming/preflight.ts',
    ],
    'core/account/tx/apply.ts': ['core/account/tx/apply.ts', 'core/account/tx/mutation.ts'],
    'core/node/orchestrator/mm-node.ts': [
      'core/node/orchestrator/mm-node.ts',
      'core/node/orchestrator/market-maker/node/mm-node-core.ts',
      'core/node/orchestrator/market-maker/node/mm-node-health.ts',
      'core/node/orchestrator/market-maker/node/mm-node-run.ts',
    ],
    'core/node/api/public/external-wallet-api.ts': [
      'core/node/api/public/external-wallet-api.ts',
      'core/node/api/public/external-wallet/http.ts',
      'core/node/api/public/external-wallet/faucet-wallet.ts',
      'core/node/api/public/external-wallet/faucet-handlers.ts',
      'core/node/api/public/external-wallet/snapshot-handler.ts',
      'core/node/api/public/external-wallet/tokens-handler.ts',
    ],
    'core/node/orchestrator/bootstrap/bootstrap-timeline.ts': [
      'core/node/orchestrator/bootstrap/bootstrap-timeline.ts',
      'core/node/orchestrator/bootstrap/bootstrap-timeline-stages.ts',
    ],
    'core/node/orchestrator/orchestrator.ts': [
      'core/node/orchestrator/orchestrator.ts',
      'core/node/orchestrator/process/supervisor/child-failure-records.ts',
      'core/node/orchestrator/process/spawn/hub.ts',
      'core/node/orchestrator/process/spawn/market-maker.ts',
      'core/node/orchestrator/replica-import/runtime-import-controller.ts',
      'core/node/orchestrator/support/runtime-support.ts',
    ],
    'core/__tests__/audit-failfast-regressions.test.ts': [
      'core/__tests__/testing/audit/audit-failfast-regressions-part-1.test.ts',
      'core/__tests__/testing/audit/audit-failfast-regressions-part-2.test.ts',
      'core/__tests__/testing/audit/audit-failfast-regressions-part-3.test.ts',
      'core/__tests__/testing/audit/audit-failfast-regressions-part-4.test.ts',
      'core/__tests__/testing/audit/audit-failfast-regressions-part-5.test.ts',
      'core/__tests__/testing/audit/audit-failfast-regressions-part-6.test.ts',
    ],
  };
  return (splitSources[path] ?? [path]).map(file => readFileSync(file, 'utf8')).join('\n');
};

const assertIncludes = (text: string, needle: string, path: string): void => {
  if (!text.includes(needle)) throw new Error(`${path} is missing required text: ${needle}`);
};

const assertNotIncludes = (text: string, needle: string, path: string): void => {
  if (text.includes(needle)) throw new Error(`${path} contains forbidden text: ${needle}`);
};

function requireCondition(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const assertFailure = (
  failure: RuntimeFailureSignal,
  expected: Pick<RuntimeFailureSignal, 'category' | 'code' | 'retryable' | 'fatal'>,
): void => {
  requireCondition(isRuntimeFailureSignal(failure), `invalid failure signal: ${safeStringify(failure)}`);
  requireCondition(
    failure.category === expected.category,
    `category mismatch: ${failure.category} !== ${expected.category}`,
  );
  requireCondition(failure.code === expected.code, `code mismatch: ${failure.code} !== ${expected.code}`);
  requireCondition(failure.retryable === expected.retryable, `retryable mismatch for ${failure.code}`);
  requireCondition(failure.fatal === expected.fatal, `fatal mismatch for ${failure.code}`);
};

const fatalIncidentRoutes = [
  {
    name: 'browser',
    steps: [
      [
        'frontend/src/hooks.client.ts',
        [
          'installBrowserErrorTelemetry(() => get(operatorDiagnosticsAllowed));',
          "captureBrowserError('svelte_error', error);",
        ],
      ],
      ['ui/src/main.tsx', ["import { mountWallet } from './bootstrap';", 'mountWallet();']],
      ['ui/ui2/entry.tsx', ["import { mountWallet } from '../src/bootstrap';", "mountWallet('/ui2/');"]],
      [
        'ui/src/bootstrap.tsx',
        [
          'installBrowserErrorTelemetry(() => {',
          'const protocol = window.location.protocol;',
          "return protocol === 'http:' || protocol === 'https:';",
        ],
      ],
      [
        'frontend/src/lib/debug/browser-telemetry.ts',
        [
          'let canSendTelemetry = (): boolean => false;',
          'installBrowserErrorTelemetry = (canSend: () => boolean)',
          'canSendTelemetry = canSend;',
          'if (queue.length === 0 || !canSendTelemetry()) return;',
          "captureBrowserError('console_error'",
          "captureBrowserError('window_error'",
          "captureBrowserError('unhandled_rejection'",
          "fetch('/api/debug/events/ingest'",
        ],
      ],
      ['core/node/network/relay/debug-http.ts', ["event: 'browser_error'", "source: 'browser'"]],
      ['core/node/orchestrator/orchestrator.ts', ['incidentJournal: debugIncidentJournal,']],
    ],
  },
  {
    name: 'managed-runtime',
    steps: [
      ['core/runtime/loop/loop.ts', ['await config.onFatal({', 'haltRuntimeRequiresOperator(env, error);']],
      ['core/node/orchestrator/hub-node.ts', ['onFatal: async payload => {', 'await reportManagedChildFatal({']],
      ['core/node/orchestrator/mm-node.ts', ['onFatal: async payload => {', 'await reportManagedChildFatal({']],
      [
        'core/node/orchestrator/process/managed-child-fatal-ipc.ts',
        ["type: 'xln:managed-child-fatal'", "type: 'xln:managed-child-fatal-ack'", 'persisted: true'],
      ],
      [
        'core/node/orchestrator/orchestrator.ts',
        [
          'attachManagedChildFatalIpc(',
          'persistManagedChildFatalReport(',
          'incidentJournal: debugIncidentJournal,',
        ],
      ],
    ],
  },
  {
    name: 'standalone-runtime',
    steps: [
      [
        'core/node/api/server/index.ts',
        [
          "process.env['XLN_SERVER_DEBUG_INCIDENT_JOURNAL_PATH'] || `${dbRootPath}.debug-incidents.jsonl`",
          'const incidentJournal = openRelayIncidentJournal(incidentJournalPath);',
          '    incidentJournal,\n',
          'startRuntimeLoop(env, {',
          'onFatal: async payload => {',
          "serverLog.error('runtime.loop_fatal'",
        ],
      ],
    ],
  },
  {
    name: 'orchestrator',
    steps: [
      [
        'core/node/orchestrator/orchestrator.ts',
        [
          'pushManagedChildIncident(',
          'persistOrchestratorFailure(',
          'incidentJournal: debugIncidentJournal,',
        ],
      ],
    ],
  },
  {
    name: 'jurisdiction-submit',
    steps: [
      [
        'core/runtime/j-submit/j-submit.ts',
        [
          'J_SUBMIT_FATAL:',
          "failure.category === 'transient' ? 'transientFailure' : 'terminalFailure'",
          'queueBatchResult(env, deps, jurisdictionName, jTx, outcome, extra)',
        ],
      ],
      ['core/runtime/loop/loop.ts', ['await deps.processRuntime(env);', 'await config.onFatal({']],
    ],
  },
] as const;

for (const route of fatalIncidentRoutes) {
  for (const [path, markers] of route.steps) {
    const source = readText(path);
    for (const marker of markers) {
      assertIncludes(source, marker, `${route.name}:${path}`);
    }
  }
}

const expectedEmpty = classifyRuntimeFaucetFailure('FAUCET_ACCOUNT_NOT_OPEN', 'account has no open faucet line');
assertFailure(expectedEmpty, {
  category: 'ExpectedEmpty',
  code: 'FAUCET_ACCOUNT_NOT_OPEN',
  retryable: false,
  fatal: false,
});

const transient = classifyRuntimeJBatchFailure('J_SUBMIT_TRANSIENT', 'rpc ECONNRESET');
assertFailure(transient, {
  category: 'TransientRace',
  code: 'J_SUBMIT_TRANSIENT',
  retryable: true,
  fatal: false,
});

const contradiction = buildRuntimeFailureSignal({
  category: 'Contradiction',
  code: 'OPERATOR_CONFIG_INVALID',
  message: 'secret-token-must-not-be-public',
});
assertFailure(contradiction, {
  category: 'Contradiction',
  code: 'OPERATOR_CONFIG_INVALID',
  retryable: false,
  fatal: true,
});

const transportContradiction = classifyRuntimeTransportFailure('RPC_UPSTREAM_NOT_CONFIGURED');
assertFailure(transportContradiction, {
  category: 'Contradiction',
  code: 'RPC_UPSTREAM_NOT_CONFIGURED',
  retryable: false,
  fatal: true,
});

const marketMakerExpectedEmpty = classifyRuntimeMarketMakerFailure('MARKET_MAKER_DISABLED');
assertFailure(marketMakerExpectedEmpty, {
  category: 'ExpectedEmpty',
  code: 'MARKET_MAKER_DISABLED',
  retryable: false,
  fatal: false,
});

const delivery = deliveryFailure({
  category: 'Contradiction',
  code: 'RPC_UPSTREAM_NOT_CONFIGURED',
  message: 'secret delivery detail',
});
requireCondition(isDeliveryResult(delivery), `invalid typed delivery result: ${safeStringify(delivery)}`);
requireCondition(delivery.failure?.code === 'RPC_UPSTREAM_NOT_CONFIGURED', 'delivery failure code was not propagated');
requireCondition(delivery.terminal === true, 'contradiction delivery must be terminal');

const readinessHealth: Parameters<typeof resolveRuntimeImportReadiness>[0] = {
  systemOk: true,
  coreOk: true,
  degraded: [],
  failures: [contradiction],
  reset: {
    inProgress: false,
    lastError: null,
    startedAt: null,
    completedAt: null,
    failedAt: null,
  },
  hubMesh: {
    ok: true,
    hubIds: [],
    pairs: [],
    direct: { openLinkCount: 0, links: [] },
  },
  marketMaker: {
    enabled: false,
    ok: true,
    failure: null,
    entityId: null,
    startupPhase: null,
    quiescence: null,
    expectedOffersPerHub: 0,
    expectedOffersPerPair: 0,
    cross: {
      applicable: false,
      ok: true,
      expectedRoutes: 0,
      expectedOffersPerRoute: 0,
      expectedOffersPerPair: 0,
      routeCount: 0,
      routes: [],
    },
    hubs: [],
  },
  custody: {
    enabled: false,
    ok: true,
    entityId: null,
    daemonPort: null,
    servicePort: null,
  },
  bootstrapReserves: {
    ok: true,
    targetMet: true,
    requiredTokenCount: 0,
    entityCount: 0,
    entities: [],
  },
};
const readiness = resolveRuntimeImportReadiness(readinessHealth);
requireCondition(readiness.ok === false, 'runtime import readiness must fail on fatal typed failure');
requireCondition(
  readiness.code === 'OPERATOR_CONFIG_INVALID',
  `readiness code mismatch: ${readiness.ok ? 'ok' : readiness.code}`,
);
requireCondition(readiness.fatal === true, 'runtime import readiness fatal flag was not propagated');
requireCondition(
  readiness.failure.code === 'OPERATOR_CONFIG_INVALID',
  'runtime import readiness failure payload missing code',
);

const publicHealth = publicAggregatedHealth({
  coreOk: false,
  systemOk: false,
  degraded: ['marketMaker'],
  failures: [contradiction],
  marketMaker: { enabled: true, ok: false, failure: contradiction },
  bootstrapTimeline: {
    stages: [
      {
        key: 'ready-hash',
        label: 'Ready hash',
        status: 'blocked',
        reason: 'secret timeline reason',
        failure: transient,
      },
    ],
  },
});
const publicHealthText = safeStringify(publicHealth);
assertNotIncludes(publicHealthText, 'secret-token-must-not-be-public', 'publicAggregatedHealth');
assertNotIncludes(publicHealthText, 'secret timeline reason', 'publicAggregatedHealth');
assertIncludes(publicHealthText, '"code":"OPERATOR_CONFIG_INVALID"', 'publicAggregatedHealth');
assertIncludes(publicHealthText, '"fatal":true', 'publicAggregatedHealth');

const taxonomyPath = 'core/protocol/errors/failure-taxonomy.ts';
const taxonomy = readText(taxonomyPath);
for (const marker of [
  "export type RuntimeFailureCategory = 'ExpectedEmpty' | 'TransientRace' | 'Contradiction';",
  "(value as RuntimeFailureSignal).retryable === ((value as RuntimeFailureSignal).category === 'TransientRace')",
  "(value as RuntimeFailureSignal).fatal === ((value as RuntimeFailureSignal).category === 'Contradiction')",
  'classifyRuntimeImportReadinessReason',
  'classifyRuntimeTransportFailure',
  'classifyRuntimeFaucetFailure',
  'classifyRuntimeBootstrapStageFailure',
  'classifyRuntimeMarketMakerFailure',
  'classifyRuntimeJBatchFailure',
]) {
  assertIncludes(taxonomy, marker, taxonomyPath);
}

const runtimeImportReadinessPath = 'core/node/orchestrator/replica-import/runtime-import-readiness.ts';
const runtimeImportReadiness = readText(runtimeImportReadinessPath);
for (const marker of [
  "error: 'RUNTIME_IMPORT_NETWORK_NOT_READY'",
  'category: RuntimeFailureCategory;',
  'failure: RuntimeFailureSignal;',
  'const fatalFailure = typedFailures.find(failure => failure.fatal === true);',
  'return fail(`fatal:${fatalFailure.code}`, fatalFailure);',
]) {
  assertIncludes(runtimeImportReadiness, marker, runtimeImportReadinessPath);
}

const runtimeImportHttpPath = 'core/node/orchestrator/replica-import/runtime-import-http.ts';
const runtimeImportHttp = readText(runtimeImportHttpPath);
for (const marker of [
  'const readiness = resolveRuntimeImportReadiness(',
  'category: readiness.category',
  'code: readiness.code',
  'retryable: readiness.retryable',
  'fatal: readiness.fatal',
  'failure: readiness.failure',
]) {
  assertIncludes(runtimeImportHttp, marker, runtimeImportHttpPath);
}

const orchestratorPath = 'core/node/orchestrator/orchestrator.ts';
const orchestrator = readText(orchestratorPath);
for (const marker of [
  'const readiness = resolveRuntimeImportReadiness(health);',
  "meshLog.warn('runtime_import_manifest.refresh_failed'",
  "meshLog.warn('market_snapshot.enrichment_unavailable'",
  "meshLog.warn('child.stop_timeout_sigkill'",
  "meshLog.error('child.unexpected_exit'",
  "meshLog.error('child.unexpected_exit.stop_failed'",
  "meshLog.error('custody.bootstrap_failed'",
  "meshLog.warn('reset.signal_during_reset'",
  "meshLog.error('reset.initial_failed'",
]) {
  assertIncludes(orchestrator, marker, orchestratorPath);
}
assertNotIncludes(orchestrator, '[MESH] runtime import manifest refresh failed', orchestratorPath);
assertNotIncludes(orchestrator, '[MESH] market snapshot enrichment unavailable', orchestratorPath);
assertNotIncludes(orchestrator, '[MESH] child pid=', orchestratorPath);
assertNotIncludes(orchestrator, 'failed while stopping children after fatal exit', orchestratorPath);
assertNotIncludes(orchestrator, 'shutting down instead of restarting', orchestratorPath);
assertNotIncludes(orchestrator, '[MESH] custody bootstrap failed:', orchestratorPath);
assertNotIncludes(orchestrator, '[MESH] received SIGTERM from parent during reset', orchestratorPath);
assertNotIncludes(orchestrator, '[MESH] initial reset failed:', orchestratorPath);

const bootstrapTimelinePath = 'core/node/orchestrator/bootstrap/bootstrap-timeline.ts';
const bootstrapTimeline = readText(bootstrapTimelinePath);
assertIncludes(
  bootstrapTimeline,
  'classifyRuntimeBootstrapStageFailure(stage.key, stage.status, stage.reason)',
  bootstrapTimelinePath,
);

const hubNodePath = 'core/node/orchestrator/hub-node.ts';
const hubNode = readText(hubNodePath);
for (const marker of [
  "createStructuredLogger('mesh.hub'",
  "nodeLog.info('signer_keys.ready'",
  "nodeLog.info('faucet_provision.ready'",
  "nodeLog.info('runtime.ready'",
  "nodeLog.info('admin_url.ready'",
  "nodeLog.warn('admin_url.unavailable'",
]) {
  assertIncludes(hubNode, marker, hubNodePath);
}
assertNotIncludes(hubNode, "nodeLog.info('dev_bootstrap.storage_disabled'", hubNodePath);
assertNotIncludes(hubNode, "nodeLog.info('signer_keys.prewarmed'", hubNodePath);
assertNotIncludes(hubNode, '[MESH-HUB] SIGNER_KEYS_PREWARMED', hubNodePath);
assertNotIncludes(hubNode, '[MESH-HUB] DEV_BOOTSTRAP_STORAGE_DISABLED', hubNodePath);
assertNotIncludes(hubNode, '[MESH-HUB] FAUCET_PROVISION_READY', hubNodePath);
assertNotIncludes(hubNode, '[MESH-HUB] READY', hubNodePath);
assertNotIncludes(hubNode, '[MESH-HUB] INSPECT_URL', hubNodePath);
assertNotIncludes(hubNode, '[MESH-HUB] INSPECT_URL_UNAVAILABLE', hubNodePath);

const marketMakerNodePath = 'core/node/orchestrator/mm-node.ts';
const marketMakerNode = readText(marketMakerNodePath);
for (const marker of [
  "createStructuredLogger('mesh.marketMaker'",
  "nodeLog.info('signer_keys.ready'",
  "nodeLog.info('runtime.ready'",
  "nodeLog.info('offers.ready'",
]) {
  assertIncludes(marketMakerNode, marker, marketMakerNodePath);
}
assertNotIncludes(marketMakerNode, "nodeLog.info('dev_bootstrap.storage_disabled'", marketMakerNodePath);
assertNotIncludes(marketMakerNode, "nodeLog.info('signer_keys.prewarmed'", marketMakerNodePath);
assertNotIncludes(marketMakerNode, '[MESH-MM] SIGNER_KEYS_PREWARMED', marketMakerNodePath);
assertNotIncludes(marketMakerNode, 'Runtime storage disabled for rebuildable market-maker state', marketMakerNodePath);
assertNotIncludes(marketMakerNode, '[MESH-MM] RUNTIME_READY', marketMakerNodePath);
assertNotIncludes(marketMakerNode, '[MESH-MM] OFFERS_READY', marketMakerNodePath);

const healthRedactionPath = 'core/node/api/server/health/redaction.ts';
const healthRedaction = readText(healthRedactionPath);
for (const marker of [
  'const publicFailureSignal = (value: unknown): Record<string, unknown> | null => {',
  "category: valueOf(value, 'category')",
  "code: valueOf(value, 'code')",
  "retryable: valueOf(value, 'retryable') === true",
  "fatal: valueOf(value, 'fatal') === true",
  "failure: publicFailureSignal(valueOf(marketMaker, 'failure'))",
  "failure: publicFailureSignal(valueOf(stage, 'failure'))",
]) {
  assertIncludes(healthRedaction, marker, healthRedactionPath);
}

const publicFailureSignalSource = healthRedaction.slice(
  healthRedaction.indexOf('const publicFailureSignal ='),
  healthRedaction.indexOf('const publicFailureSignals ='),
);
assertNotIncludes(publicFailureSignalSource, 'message', healthRedactionPath);

const prodHealthPath = 'core/scripts/operations/production/prod-health-smoke.ts';
const prodHealth = readText(prodHealthPath);
for (const marker of [
  'export const getFatalHealthFailures',
  'publicHealthFailureSignals(failures).filter(failure => failure.fatal === true)',
  'fatalFailures.length === 0',
  'health.failures has fatal entries',
]) {
  assertIncludes(prodHealth, marker, prodHealthPath);
}

for (const [path, markers] of [
  ['core/node/api/server/faucet/failure.ts', ['classifyRuntimeFaucetFailure', 'failure,']],
  ['core/node/api/server/faucet/offchain.ts', ['faucetFailureBody']],
  ['core/node/api/server/faucet/reserve.ts', ['faucetFailureBody']],
  ['core/entity/tx/processing/invariant-errors.ts', ['FailureDispositionError', 'entityInputFailureDisposition']],
  [
    'core/entity/tx/handlers/payments/direct-payment.ts',
    ["createStructuredLogger('entity.payment')", 'DIRECT_PAYMENT_${code}:${detail}', "'NEXT_HOP_ACCOUNT_MISSING'"],
  ],
  [
    'core/protocol/payments/route.ts',
    ['requireCommittedDirectPaymentRoute', "'ROUTE_START_INVALID'", "'ROUTE_END_INVALID'"],
  ],
  ['core/account/utils.ts', ["logDebug('ACCOUNT_STATE'", 'deriveDelta.return']],
  ['core/runtime.ts', ["createStructuredLogger('runtime')", 'apply.profile', 'process.profile', 'joutbox.incoming']],
  ['core/node/orchestrator/proxy.ts', ['classifyRuntimeTransportFailure', 'failure,']],
  [
    'core/runtime/j-submit/j-submit-result.ts',
    ['classifyRuntimeJBatchFailure', 'J_SUBMIT_TRANSIENT', 'J_SUBMIT_FATAL'],
  ],
  [
    'core/node/orchestrator/market-maker/health/market-maker-aggregated-health.ts',
    ['classifyRuntimeMarketMakerFailure', 'failure,'],
  ],
  [
    'core/protocol/payments/delivery-result.ts',
    ['export type DeliveryResult', 'failure?: RuntimeFailureSignal', 'deliveryFailure'],
  ],
] as const) {
  const text = readText(path);
  for (const marker of markers) assertIncludes(text, marker, path);
}

const jBatchMachinePath = 'core/jurisdiction/machine/batch/index.ts';
const jBatchMachine = readText(jBatchMachinePath);
assertIncludes(jBatchMachine, "createStructuredLogger('j.batch')", jBatchMachinePath);
assertIncludes(jBatchMachine, 'jBatchLog.debug', jBatchMachinePath);
assertNotIncludes(jBatchMachine, 'console.log', jBatchMachinePath);

const directPaymentHandlerPath = 'core/entity/tx/handlers/payments/direct-payment.ts';
const directPaymentHandler = readText(directPaymentHandlerPath);
assertNotIncludes(directPaymentHandler, 'console.log', directPaymentHandlerPath);

const runtimeCorePath = 'core/runtime.ts';
const runtimeCore = readText(runtimeCorePath);
for (const legacyRuntimeLogMarker of [
  '[RUNTIME-PROCESS-PROFILE]',
  '[RUNTIME-PROFILE]',
  '[J-OUTBOX]',
  'SKIP-FRAME',
  'GOSSIP_PROFILE_FINGERPRINT_SKIP',
  'TICK:',
  'local outputs queued',
  '[SIDE-EFFECT]',
]) {
  assertNotIncludes(runtimeCore, legacyRuntimeLogMarker, runtimeCorePath);
}

/**
 * One row per module that reports only through the structured logger: text it must keep, then text it
 * must not bring back. No row's source may contain `console.`.
 */
const STRUCTURED_LOG_MODULES: ReadonlyArray<
  readonly [path: string, required?: readonly string[], forbidden?: readonly string[]]
> = [
  ['core/account/consensus/helpers.ts'],
  [
    'core/account/consensus/index.ts',
    [
      "createStructuredLogger('account')",
      "accountLog.debug('frame.commit.complete'",
      "preflightLog.warn('frame.prev_hash_mismatch'",
      "accountLog.warn('frame.state_root_mismatch'",
      "accountLog.debug('return.no_response'",
    ],
  ],
  [
    'core/account/consensus/proposal/propose.ts',
    [
      "createStructuredLogger('account')",
      "accountLog.debug('proof.header'",
      "accountLog.warn('frame.validation_failed'",
      "accountLog.info('proposal.profile'",
    ],
  ],
  ['core/account/tx/apply.ts'],
  ['core/account/validation/delta-validation.ts', ['ACCOUNT_DELTAS_MISSING', 'ACCOUNT_DELTAS_INVALID_TOKEN_ID']],
  ['core/account/validation/state-validation.ts'],
  ['core/entity/consensus/entity-log.ts', ["createStructuredLogger('entity')"]],
  [
    'core/entity/consensus/frame.ts',
    ["createStructuredLogger('entity.frame')", "entityFrameLog.debug('frame_hash.input'"],
  ],
  ['core/entity/consensus/frame/application.ts', ["entityLog.info('frame.profile'", "entityLog.debug('frame.apply'"]],
  ['core/entity/consensus/input/consensus.ts'],
  [
    'core/entity/consensus/input/merge.ts',
    ["createStructuredLogger('entity.input.merge')", "entityInputMergeLog.warn('frame.conflict'"],
  ],
  ['core/entity/consensus/j-prefix/prefix-round.ts'],
  ['core/entity/consensus/leader/certificates.ts'],
  ['core/entity/consensus/state-quota.ts'],
  ['core/entity/factory.ts', ["createStructuredLogger('entity.factory')", "factoryLog.debug('lazy.create'"]],
  ['core/entity/replica/replica-validation.ts'],
  ['core/entity/state/state-validation.ts'],
  [
    'core/entity/tx/handlers/account/committed-frame-followups.ts',
    [
      "createStructuredLogger('account.followup')",
      "accountFollowupLog.debug('frame.commit'",
      "accountFollowupLog.debug('frame.tx'",
    ],
  ],
  [
    'core/entity/tx/handlers/account/committed-htlc-followups.ts',
    ["createStructuredLogger('account.followup')", "accountFollowupLog.debug('htlc.secret_check'"],
  ],
  ['core/entity/tx/handlers/account/index.ts', ["createStructuredLogger('account.handler')", 'ACCOUNT_INPUT_EMPTY']],
  ['core/entity/tx/handlers/account/input-phases.ts', ["createStructuredLogger('account.handler')"]],
  ['core/entity/tx/handlers/account/lifecycle/open-account.ts', ["createStructuredLogger('account.open')"]],
  [
    'core/entity/tx/handlers/account/orderbook/index.ts',
    ["createStructuredLogger('orderbook.same')", 'orderbookSameLog.debug'],
  ],
  [
    'core/entity/tx/handlers/dispute/index.ts',
    [
      "export const disputeLog = createStructuredLogger('entity.dispute');",
      'disputeLog.debug',
      'disputeLog.error',
      'disputeLog.warn',
    ],
  ],
  ['core/entity/tx/handlers/htlc/payment.ts', ["createStructuredLogger('entity.htlc')", 'htlcLog.debug']],
  ['core/entity/tx/handlers/j-batch/j-abort-sent-batch.ts'],
  ['core/entity/tx/handlers/j-batch/j-broadcast.ts', ["createStructuredLogger('entity.jbatch')", 'jBatchActionLog.']],
  ['core/entity/tx/handlers/j-batch/j-clear-batch.ts', ["createStructuredLogger('entity.jbatch')", 'jBatchActionLog.']],
  ['core/entity/tx/handlers/j-batch/mint-reserves.ts', ["createStructuredLogger('entity.jbatch')", 'jBatchActionLog.']],
  ['core/entity/tx/handlers/j-batch/moves/r2c.ts', ["createStructuredLogger('entity.r2c')", 'r2cLog.debug']],
  ['core/entity/tx/handlers/j-batch/moves/r2r.ts', ["createStructuredLogger('entity.jbatch')", 'jBatchActionLog.']],
  [
    'core/entity/tx/handlers/payments/settle.ts',
    ["createStructuredLogger('entity.settle')", 'settleLog.debug', 'settleLog.warn'],
  ],
  ['core/entity/tx/handlers/system/basic.ts', ["createStructuredLogger('entity.basic')", 'basicLog.debug']],
  ['core/entity/tx/j-events-observations/debt.ts', ["createStructuredLogger('entity.debt')", 'ledger.divergence']],
  ['core/entity/tx/processing/proposals.ts', ["createStructuredLogger('entity.basic')", 'proposalLog.debug']],
  [
    'core/jurisdiction/adapter/events/event-observation.ts',
    ["createStructuredLogger('jadapter.event-observation')", "log.info('j_event.deliver_settled'"],
  ],
  [
    'core/jurisdiction/adapter/kernel/config.ts',
    ["createStructuredLogger('runtime.jurisdiction_config')", 'await loadJurisdictionsAsync()'],
    ['fetch('],
  ],
  [
    'core/jurisdiction/adapter/kernel/jurisdiction-loader.ts',
    [
      "createStructuredLogger('runtime.jurisdiction_loader')",
      "logJurisdictionLoaderDebug('config_loaded'",
      "logJurisdictionLoaderDebug('cache_cleared'",
      "jurisdictionLoaderLog.error('browser_config_invalid'",
      'JURISDICTIONS_CONFIG_MISSING',
      'decodeJurisdictionsData',
      'JURISDICTIONS_BROWSER_FETCH_FAILED',
      'JURISDICTIONS_BROWSER_CONFIG_INVALID',
    ],
    ['new Date()'],
  ],
  [
    'core/node/api/public/external-wallet-api.ts',
    [
      "createStructuredLogger('server.external_wallet')",
      "externalWalletLog.debug('faucet.provision.token_balance'",
      "externalWalletLog.error('faucet.erc20.failed'",
      "externalWalletLog.error('snapshot.failed'",
      "externalWalletLog.error('faucet.gas.failed'",
    ],
    ['[EXT-FAUCET/', '[EXT-WALLET/'],
  ],
  ['core/node/api/runtime-adapter/server.ts', [], ['[RADAPTER] RESPONSE_TOO_LARGE']],
  ['core/node/api/runtime-adapter/session/auth.ts', [], ['[RADAPTER] RESPONSE_TOO_LARGE']],
  ['core/node/api/runtime-adapter/session/command-lane.ts', [], ['[RADAPTER] RESPONSE_TOO_LARGE']],
  [
    'core/node/api/runtime-adapter/session/context.ts',
    ["createStructuredLogger('runtime.radapter')", 'response_too_large'],
    ['[RADAPTER] RESPONSE_TOO_LARGE'],
  ],
  ['core/node/api/runtime-adapter/session/read.ts', [], ['[RADAPTER] RESPONSE_TOO_LARGE']],
  ['core/node/network/relay/router.ts'],
  [
    'core/node/network/relay/standalone-server.ts',
    ["createStructuredLogger('relay.standalone')", "relayStandaloneLog.info('service.listen'"],
    ['[WS] Runtime relay'],
  ],
  [
    'core/node/orchestrator/graceful-server.ts',
    ["createStructuredLogger('orchestrator.lifecycle')", 'http.shutdown_timeout'],
  ],
  [
    'core/node/orchestrator/process/managed-runtime-leases.ts',
    ["createStructuredLogger('orchestrator.managed_leases')", 'stale_processes.kill', 'MANAGED_RUNTIME_LEASE_INVALID'],
  ],
  [
    'core/node/storage/index.ts',
    ["createStructuredLogger('runtime.storage')", "storageLog.info('persist.frame'"],
    ['[PERSIST]'],
  ],
  [
    'core/node/storage/runtime-dbs.ts',
    [
      "createStructuredLogger('runtime.storage')",
      "storageLog.warn('storage_db.blocked'",
      "storageLog.error('storage_db.open_failed'",
      "storageLog.warn('storage_epoch.recover_complete_wal'",
      "storageLog.warn('storage_epoch.recover_complete_current'",
    ],
    ['[storage-epoch]'],
  ],
  [
    'core/node/watchtower/dispute-watch.ts',
    ["createStructuredLogger('watchtower.dispute_watch')", "disputeWatchLog.error('target.failed'"],
    ['[PUSH-WATCH] target'],
  ],
  [
    'core/node/watchtower/standalone-server.ts',
    [
      "createStructuredLogger('watchtower.standalone')",
      "watchtowerLog.info('service.listen'",
      "failed: 'sweep.failed'",
      "failed: 'push_sweep.failed'",
    ],
    ['[WATCHTOWER] sweep', '[PUSH-WATCH] sweep'],
  ],
  [
    'core/pathfinding/graph.ts',
    ["createStructuredLogger('routing.graph')", "routingGraphLog.error('drop_hub_profile_missing_metadata'"],
  ],
  ['core/protocol/settlement/operations.ts', ['SETTLEMENT_UNKNOWN_OP_TYPE']],
  ['core/runtime/delivery/topology/routing-validation.ts'],
  [
    'core/runtime/envelope/gossip-store.ts',
    ["createStructuredLogger('runtime.envelope_gossip')", "infraGossipLog.warn('profile.restore_failed'"],
    ['[infra-db]'],
  ],
  [
    'core/runtime/envelope/p2p-lifecycle.ts',
    ["createStructuredLogger('p2p.lifecycle')", "p2pLifecycleLog.info('gossip.accepted'"],
  ],
  [
    'core/runtime/j-submit/j-submit.ts',
    [
      "createStructuredLogger('runtime.jsubmit')",
      "jSubmitLog.debug('outbox.submit_start'",
      "jSubmitLog.debug('tx.submit_start'",
      "jSubmitLog.debug('tx.submit_ok'",
      "jSubmitLog.error('tx.submit_failed'",
      "jSubmitLog.warn('sealed_batch.non_local_skipped'",
      'J_SUBMIT_TRANSIENT',
      'J_SUBMIT_FATAL',
    ],
    ['[J-SUBMIT]', '[SIDE-EFFECT]'],
  ],
  [
    'core/runtime/j-submit/jurisdiction-import.ts',
    [
      "createStructuredLogger('runtime.jurisdiction_import')",
      "jurisdictionImportLog.info('jurisdiction.import_start'",
      "jurisdictionImportLog.warn('jurisdiction.import_retry'",
      "jurisdictionImportLog.info('jurisdiction.ready'",
      "jurisdictionImportLog.error('jurisdiction.import_failed'",
    ],
  ],
  [
    'core/runtime/mempool/entity-inputs.ts',
    [
      "createStructuredLogger('runtime.entity_inputs')",
      "entityInputLog.debug('j_outputs.collected'",
      "entityInputLog.debug('replay.merged_input'",
      "entityInputLog.info('inputs.profile'",
      "entityInputLog.debug('input.processing'",
    ],
  ],
  [
    'core/runtime/mempool/input-queue.ts',
    ["createStructuredLogger('runtime.input_queue')", "runtimeInputQueueLog.info('interesting_entity_inputs'"],
    ['[enqueueRuntimeInput]'],
  ],
  [
    'core/runtime/recovery/j-adapter-restore.ts',
    [
      "createStructuredLogger('runtime.restore')",
      "infraLog.info('jadapter.restore_retry'",
      "infraLog.debug('jadapter.derived'",
      "infraLog.debug('browservm.restored'",
      "infraLog.error('jadapter.restore_failed'",
    ],
  ],
  ['core/runtime/recovery/restore-adapters.ts', ["runtimeLog.debug('browservm.wallet_bind_deferred'"]],
  ['core/runtime/swap-cmd/solvency.ts'],
  [
    'core/runtime/tx/tx-handlers.ts',
    [
      "createStructuredLogger('runtime.tx')",
      "runtimeTxLog.debug('replica.import_start'",
      'ENTITY_CREATION_INVALID_J_HEIGHT',
    ],
  ],
  [
    'core/support/process/parent-watch.ts',
    ["createStructuredLogger('orchestrator.parent_watch')", 'missing_parent_pid', 'parent_pid_missing'],
  ],
];

for (const [path, required = [], forbidden = []] of STRUCTURED_LOG_MODULES) {
  const text = readText(path);
  for (const marker of required) assertIncludes(text, marker, path);
  for (const marker of ['console.', ...forbidden]) assertNotIncludes(text, marker, path);
}

const runtimeEntityInputsPath = 'core/runtime/mempool/entity-inputs.ts';
const runtimeEntityInputs = readText(runtimeEntityInputsPath);
for (const marker of [
  'failureKind: EntityInputApplyFailureKind',
  'classifyEntityInputApplyFailure(cause)',
  "this.failureKind === 'malformed-ingress'",
]) {
  assertIncludes(runtimeEntityInputs, marker, runtimeEntityInputsPath);
}

const runtimeSourcePath = 'core/runtime/frame/intake/discard.ts';
const runtimeSource = readText(runtimeSourcePath);
assertIncludes(runtimeSource, 'error.isDiscardableIngress', runtimeSourcePath);
assertNotIncludes(
  runtimeSource,
  'error instanceof RuntimeEntityInputApplyError && error.isRemoteIngress',
  runtimeSourcePath,
);

for (const [path, markers] of [
  ['core/__tests__/security/policy/failure-taxonomy.test.ts', ['runtime failure taxonomy', 'J_BATCH_LIMIT_EXCEEDED']],
  [
    'core/__tests__/audit-failfast-regressions.test.ts',
    [
      'direct payment rejects invalid route topology without an invariant halt',
      'DIRECT_PAYMENT_ROUTE_START_INVALID',
      'DIRECT_PAYMENT_ROUTE_END_INVALID',
      'DIRECT_PAYMENT_NEXT_HOP_ACCOUNT_MISSING',
      'remote-business-rejection-discard',
      'remote-storage-failure-fatal',
      'remote-local-bug-fatal',
      "expect(storage.failureKind).toBe('storage')",
      "expect(localBug.failureKind).toBe('local-bug')",
    ],
  ],
  [
    'core/__tests__/runtime/lifecycle/runtime-import-readiness.test.ts',
    ['runtime import readiness gate', 'fatal: true'],
  ],
  [
    'core/__tests__/operations/health/health-redaction.test.ts',
    ['public aggregated health strips child process ids', 'Latest /api/health child refresh window'],
  ],
  ['core/__tests__/operations/health/prod-health-smoke.test.ts', ['getFatalHealthFailures']],
  [
    'core/__tests__/payments/settlement/settlement-ops.test.ts',
    ['SETTLEMENT_UNKNOWN_OP_TYPE', 'without console substitution'],
  ],
  [
    'core/__tests__/finance/state/debt-ledger.test.ts',
    ['debt ledger divergence without direct console warning', 'DEBT_LEDGER_DIVERGENCE'],
  ],
  [
    'core/__tests__/architecture/state/validation-utils.test.ts',
    ['validateAccountDeltas fails loud', 'ACCOUNT_DELTAS_MISSING'],
  ],
  [
    'core/__tests__/network/relay/relay-router.test.ts',
    [
      'relay diagnostics use structured logging without decrypting envelopes or forwarding peer errors',
      'authenticated relay forwards sealed user envelopes only to the bound live recipient',
      'rejects every routable message before authenticated hello',
      'relay_never_forwards_error_frames',
      'relay.router',
    ],
  ],
] as const) {
  const text = readText(path);
  for (const marker of markers) assertIncludes(text, marker, path);
}

const auditDocPath = 'docs/security/failure-taxonomy-scan.md';
const auditDoc = readText(auditDocPath);
for (const marker of [
  '# Runtime Failure Taxonomy Scan',
  'Last refreshed 2026-12-14',
  'bun run security:failure-taxonomy',
  '`Contradiction` is fatal',
  '`TransientRace` is retryable',
  '`ExpectedEmpty` is non-fatal',
  'Public health redaction exposes code/category/retryability/fatality',
  'External wallet/faucet diagnostics use the structured',
  'Runtime adapter oversized-response diagnostics use the structured',
  'Runtime-import manifest refresh failures use structured',
  'Market snapshot enrichment failures use structured',
  'Orchestrator child stop timeout and unexpected child exit diagnostics use',
  'Orchestrator custody bootstrap, SIGTERM-during-reset, and initial reset',
  'Hub admin URL diagnostics use structured',
  'Hub/MM normal startup diagnostics use structured',
]) {
  assertIncludes(auditDoc, marker, auditDocPath);
}

scanRuntimeExceptionSites(readRuntimeExceptionSites());
console.log('runtime failure taxonomy scan check passed');
