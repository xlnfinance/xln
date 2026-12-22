import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

type Action = 'drop' | 'defer' | 'debug-assert' | 'fatal' | 'drop/fatal' | 'defer/fatal' | 'debug-assert/fatal' | 'drop/defer';
type Site = Readonly<{ path: string; line: number; owner: string; expression: string; caught: boolean }>;
type Review = readonly [
  files: string, action: Action, evidence: string, signature: string, select?: (site: Site) => boolean,
];

// These are source reviews, never production dispatch rules. A path is only a
// candidate for a review. Its exact throw expressions and owning functions must
// still match. A new throw in a worker cannot inherit an earlier fatal decision.
const preparedTests = 'jurisdiction/submission/recovery/j-submit-prepared-reconciliation';
const importTests = 'orchestrator/recovery/runtime-import-external-side-effects';
const reviews: readonly Review[] = [
  ['workers/account/**/*.ts', 'fatal', 'rscore/ts-worker/ts-worker-parity', '179/b4937734e3adc302'],
  ['{frame/assertions,frame/lifecycle/start,observability/runtime-trace,observability/parity-evidence}.ts',
    'debug-assert', 'runtime/observability/parity-evidence', '10/19135c34181c397e'],
  ['frame/intake/discard.ts', 'debug-assert', 'runtime/commit/runtime-frame-atomicity', '1/09c76694103500b6'],
  ['swap-cmd/swap-command-plan.ts', 'drop', 'payments/swap/swap-command-plan', '16/33224176c56e5cf7',
    site => site.expression.startsWith('throw rejectFailure(')],
  ['swap-cmd/swap-command-plan.ts', 'defer', 'payments/swap/swap-command-plan', '1/29b292e876dd4176',
    site => site.expression.startsWith('throw retryFailure(')],
  ['swap-cmd/solvency.ts', 'fatal', 'testing/scenarios/solvency-check', '5/50732e6b68c486d2'],
  ['admit/entity-context-collection.ts', 'fatal', 'runtime/ingress/runtime-entity-context-collection', '2/5bcccfff33e41dd5'],
  ['{frame/cross-j/*,admit/entity-input-atomic,admit/entity-input-output}.ts',
    'fatal', 'cross-j/invariants/cross-j-boundary', '18/c6954dce39dcce32', site => site.expression.startsWith('throw new Error(')],
  ['admit/entity-input-atomic.ts', 'drop', 'testing/audit/audit-failfast-regressions-part-3', '1/e8a481b7e0ef07a4',
    site => site.owner === 'requiredAtomicAccountInputIndex'],
  ['{frame/process,frame/lifecycle/storage-failure,frame/lifecycle/writer-lock,frame/intake/reducer}.ts',
    'fatal', 'runtime/commit/runtime-frame-atomicity', '9/681c35e87fc3a705', site => site.expression.startsWith('throw new Error(')],
  ['{frame/dispatch,delivery/*}.ts', 'fatal', 'runtime/transport/runtime-output-routing', '48/2f4a524179c9916b'],
  ['delivery/topology/entity-routing.ts', 'drop', 'runtime/transport/runtime-output-routing', '17/12cea73559a51d00',
    site => /Inbound|Envelope/.test(site.owner)],
  ['admit/entity-input-envelope-auth.ts', 'drop', 'runtime/transport/runtime-output-routing', '4/1d75b132d80fe73a',
    site => site.owner === 'assertRuntimeEntityInputsEnvelopeSource'],
  ['mempool/input-queue.ts', 'defer', 'jurisdiction/adapter/jadapter-watcher-ingress', '1/ab5931e4a5b5774e',
    site => site.expression.includes('new RuntimeMempoolCapacityError(')],
  ['loop/loop-routing.ts', 'defer', 'runtime/ingress/runtime-admission', '1/51aec1db0dafd726',
    site => site.expression.includes('NETWORK_OUTBOX_BACKPRESSURE')],
  ['loop/loop-routing.ts', 'drop', 'runtime/ingress/runtime-j-ingress-admission', '3/c1a75b5fe2ce3b4b',
    site => site.owner === 'validateRuntimeInputAdmission' && !site.expression.includes('NETWORK_OUTBOX_BACKPRESSURE')],
  ['{command/frontier-auth,checkpoint/barrier,mempool/scheduled-wake,mempool/propose-accounts-now,registration/entity-registry-action-submit-auth,registration/numbered/numbered-registration-auth}.ts',
    'drop', 'runtime/checkpoint-barrier', '6/5f2c29e2f6b117f0'],
  ['{j-submit/j-submit-state,j-submit/jurisdiction-import,registration/governance-submit-state}.ts',
    'drop', 'registration/invariants/governance-submit-auth', '3/a4456a437c9407aa', site => site.owner.endsWith('RuntimeTxAuthorized')],
  ['command/frontier.ts', 'fatal', 'api/runtime-adapter/radapter-command-frontier', '2/8fdea8fa32357b9e',
    site => site.owner === 'applyRuntimeAdapterCommandMarker'],
  ['{config/*,composition,replica/bootstrap,replica/environment,mempool/work}.ts',
    'fatal', 'runtime/lifecycle/runtime-lifecycle', '15/fbda9187dd3b6566'],
  // Invalid local configuration must fail before the writer starts.
  ['loop/loop-lifecycle.ts', 'fatal', 'runtime/runtime-offer-batching', '1/f9bac554553a3983',
    site => site.owner === 'startRuntimeLoopWithDeps' && site.expression.includes('RUNTIME_OFFER_BATCH_MS_INVALID')],
  ['{loop/loop,loop/loop-watchers,loop/loop-lifecycle,loop/loop-envelope}.ts',
    'fatal', 'runtime/lifecycle/runtime-consensus-drain', '15/ccdb216462b87e83',
    site => !(site.owner === 'startRuntimeLoopWithDeps' && site.expression.includes('RUNTIME_OFFER_BATCH_MS_INVALID'))],
  ['{observability/env-events,observability/entity-metrics,observability/security-incidents}.ts',
    'fatal', 'runtime/observability/env-events-audit-commit', '8/2a038d532e793ad9'],
  ['{j-submit/api,tx/debt-enforcement-input}.ts', 'drop', 'cross-j/swap/cross-jurisdiction-swap-part-1b', '18/87b6cc41799edc7b'],
  ['{command/submit-result-journal,j-submit/j-submit-state,j-submit/j-submit-result,j-submit/prepared-transaction,j-submit/preparation-driver}.ts',
    'fatal', 'jurisdiction/submission/recovery/j-submit-durability', '72/b36c5000f1e7ec72', site => !site.owner.endsWith('RuntimeTxAuthorized')],
  ['j-submit/jurisdiction-import.ts', 'drop', importTests, '9/9de8537b56c0ee8d',
    site => site.expression.startsWith('throw new JurisdictionImportRejectedError(')],
  ['j-submit/jurisdiction-import.ts', 'fatal', importTests, '13/65f5e0226f228af9',
    site => ['validateImportResult', 'assertReplicaMatchesResult', 'assertWatcherIdentityAvailable',
      'applyCompleteImportJurisdiction'].includes(site.owner)],
  ['j-submit/evm/evm-fee-control.ts', 'drop', 'jurisdiction/submission/evm/evm-fee-replacement', '3/4527cc97cb47f1e6',
    site => ['decodeEvmFeeAuthorizationRequest', 'pendingWire'].includes(site.owner)],
  ['j-submit/evm/evm-replacement.ts', 'defer', 'jurisdiction/submission/evm/evm-fee-replacement', '1/f735a620e935baf0',
    site => site.expression.startsWith('throw new EvmFeeReadError(')],
  // A barrier precedes RPC. Conflicting submit evidence or a missing
  // committed barrier timestamp invalidates the attempt.
  ['{registration/entity-registry-action-submit-state,registration/entity-registry-action-submit-result}.ts',
    'fatal', 'registration/invariants/entity-registry-action-flow', '2/153a0a754bf4ad5a',
    site => site.expression.includes('ENTITY_REGISTRY_ACTION_BARRIER_')],
  ['{registration/entity-registry-action-submit-state,registration/entity-registry-action-submit-result}.ts',
    'fatal', 'registration/invariants/entity-registry-action-flow', '38/d549cb73669a3095',
    site => !site.expression.includes('ENTITY_REGISTRY_ACTION_BARRIER_')],
  ['registration/governance-submit-state.ts', 'fatal', 'registration/invariants/governance-submit-auth', '14/c4daad9f1e2fd799',
    site => !site.owner.endsWith('RuntimeTxAuthorized')],
  ['{recovery/j-adapter-restore,recovery/live-restore,recovery/restore-adapters}.ts',
    'fatal', importTests, '24/ac59ef21c5a9e2d4'],
  ['recovery/j-rpc-replace.ts', 'drop', 'runtime/lifecycle/j-rpc-replace', '12/e174a4105b84e52a'],
  ['tx/tx-handlers.ts', 'fatal', 'runtime/lifecycle/runtime-fatal-exit', '28/8ac9df25395f940b'],
  ['decode/runtime-tx.ts', 'drop/fatal', 'registration/invariants/entity-registry-action-flow', '1/e59b541e99bb84ba',
    site => site.expression.includes('BARRIER_SUBMIT_EVIDENCE')],
  ['{decode/*,mempool/input-validation,j-submit/jurisdiction-import-request}.ts', 'drop/fatal',
    'runtime/ingress/runtime-input-schema', '83/9c6f71aaf82a2550',
    site => !site.path.endsWith('/prepared-j-wire.ts') && !site.expression.includes('BARRIER_SUBMIT_EVIDENCE')],
  ['decode/prepared-j-wire.ts', 'drop/fatal', preparedTests, '6/adb737cdd8e2332b'],
  ['delivery/topology/routing-validation.ts', 'drop/fatal', 'runtime/ingress/runtime-input-schema', '5/0a38c3f9d6281bda',
    site => !['assertDeliverableRuntime', 'decodeEntityOutput'].includes(site.owner)],
  ['delivery/topology/routing-validation.ts', 'fatal', 'runtime/transport/runtime-output-routing', '3/0b73fa6395ba6182',
    site => ['assertDeliverableRuntime', 'decodeEntityOutput'].includes(site.owner)],
  ['delivery/topology/account-counterparty-route.ts', 'fatal', 'runtime/transport/runtime-output-routing', '3/493a40b35f2b8f99'],
  ['delivery/topology/entity-routing.ts', 'fatal', 'cross-j/invariants/cross-j-boundary', '1/afb44cd7aec828b0',
    site => site.owner === 'requireIndexedInput'],
  ['delivery/topology/cross-j-topology.ts', 'fatal', 'cross-j/invariants/cross-j-boundary', '2/2b1838f3cb9fe0b4',
    site => site.owner === 'assertCrossJLocalCohorts'],
  ['delivery/topology/cross-j-topology.ts', 'drop', 'cross-j/invariants/cross-j-boundary', '2/005f20b12b415b58',
    site => ['assertInboundCrossJRuntimeTopology', 'assertCrossJLocalOwnerCohort'].includes(site.owner)],
  ['command/api.ts', 'drop', 'cross-j/swap/cross-jurisdiction-swap-part-1b', '7/18c62231a1406a88',
    site => ['prepareCrossJurisdictionIntent', 'submitCrossJurisdictionIntents'].includes(site.owner)],
  ['command/api.ts', 'fatal', 'cross-j/swap/cross-jurisdiction-swap-part-1b', '2/df677e6ad2739256',
    site => ['entityInputs', 'submitCrossJurisdictionIntent'].includes(site.owner)],
  ['command/frontier.ts', 'drop/fatal', 'api/runtime-adapter/radapter-command-frontier', '6/6d989aecec72160d',
    site => site.owner !== 'applyRuntimeAdapterCommandMarker'],
  ['{replica/state-create,replica/lifecycle}.ts', 'fatal', 'runtime/lifecycle/runtime-lifecycle', '2/b1888c817f5fdf62',
    site => site.owner !== 'assertRuntimeCommandReady'],
  ['frame/lifecycle/writer-lock.ts', 'defer/fatal', 'runtime/commit/runtime-committed-read-barrier', '1/15fa2b9e30c3a7b8',
    site => site.owner === 'acquireRuntimeCommittedRead'],
  ['replica/lifecycle.ts', 'defer/fatal', 'runtime/lifecycle/runtime-lifecycle', '1/ecb82f87ca5bc095',
    site => site.owner === 'assertRuntimeCommandReady'],
  ['{envelope/gossip-store,envelope/gossip/profile,envelope/p2p-lifecycle}.ts', 'fatal',
    'runtime/observability/runtime-infra-gossip-store', '9/f6ebdc71ee34fd06'],
  ['clause-lab/*.ts', 'drop', 'finance/clause-lab-compiler', '16/41eef16becc1628f',
    site => !site.expression.includes('CLAUSE_COMPILER_VERSION_MISMATCH')],
  ['{admit/entity-input-envelope-auth,admit/entity-input-replica,admit/entity-input-staging}.ts',
    'fatal', 'runtime/commit/runtime-frame-atomicity', '4/d04e92fd0f40215a', site => [
      'assertOwnedSource', 'routeEntityOutputs', 'publishStagedEntityNodeChanges', 'didCommitEntityFrame',
    ].includes(site.owner)],
  ['{admit/entity-input-admission,admit/entity-input-staging,frame/intake/admission}.ts',
    'drop/fatal', 'runtime/commit/runtime-frame-atomicity', '3/10b494f984080a70',
    site => site.expression.startsWith('throw new RuntimeEntityInputApplyError(')],
  ['{frame/lifecycle/writer-lock,frame/process}.ts', 'fatal', 'runtime/commit/runtime-storage-failure', '4/80f3d26c17d6fedf',
    site => !site.expression.startsWith('throw new ') && [
      'acquireRuntimeFrameWriter', 'commitRuntimeFrame', 'haltStaleRuntimeWriter', 'applyAndCommitRuntimeFrame',
    ].includes(site.owner)],
  ['j-submit/j-submit.ts', 'defer', preparedTests, '1/43de477d58d4db03',
    site => site.owner === 'readPreparedWire'],
  ['j-submit/j-submit.ts', 'fatal', 'jurisdiction/submission/recovery/j-submit-durability', '9/51f49cd0e7dd1188', site => [
    'reconcileDurablyStaleEntityRegistryAction', 'reconcileDurablyAbortedBatch', 'queueUnavailableAdapterResults',
    'validateSubmitAttempt', 'resolveJSubmitAdapter', 'recordFailedSubmit', 'submitOneJTx',
  ].includes(site.owner)],
  ['j-submit/evm/evm-fee-control.ts', 'drop', 'jurisdiction/submission/evm/evm-fee-replacement', '2/ac979fdb4262c1c6',
    site => ['read', 'pending'].includes(site.owner)],
  ['j-submit/evm/{evm-fee-authorization,evm-fees}.ts', 'drop/fatal',
    'jurisdiction/submission/evm/evm-fee-replacement', '11/7d21649a856b857b'],
  ['j-submit/jurisdiction-import.ts', 'defer', importTests, '2/102645e7f0dbe1f2',
    site => ['resolveInitialBlockNumber', 'prepareJurisdictionImportResult'].includes(site.owner)
      && site.expression.startsWith('throw new Error(')],
  ['j-submit/jurisdiction-import.ts', 'drop/fatal', importTests, '7/a8b94e4157910c0c',
    site => ['assertReplicaMatchesRequest', 'applyImportJurisdictionIntent'].includes(site.owner)],
  ['j-submit/live-jadapters.ts', 'fatal', importTests, '3/01b3280792a39586',
    site => ['attachLiveJAdapter', 'detachLiveJAdapter', 'requireJurisdiction'].includes(site.owner)],
  ['mempool/input-queue.ts', 'fatal', 'runtime/ingress/runtime-input-queue', '1/1cede3276f1f74f9',
    site => site.owner === 'requireRuntimeMempool'],
  ['mempool/input-completion.ts', 'defer', 'runtime/ingress/recovery/runtime-input-recovery', '1/f5ee97dc5dcb09df',
    site => site.owner === 'waitForRuntimeInputCommitted'],
  // Invalid local key material, registry or organization name fail before intent construction.
  ['registration/entity-creation/{crypto,index,mnemonic-seed}.ts', 'drop', 'registration/invariants/entity-creation-boundary', '7/7e244c8f8a176ff3'],
  // A refused invitation changes nothing: every check runs before the join becomes a Runtime input.
  ['registration/entity-creation/board-invitation.ts', 'drop', 'registration/board-invitation', '18/d8a3df80e1f24f90'],
  // The order waits for its next attempt, and nothing else notices the failure.
  ['registration/reveal-carrier.ts', 'defer', 'cross-j/swap/lifecycle/cross-jurisdiction-reveal-carrier', '1/2ce4179c737e3cc3'],
  ['registration/numbered/numbered-registration-codec.ts', 'drop/fatal',
    'registration/numbered/numbered-registration-intent', '27/b006ed007209b38b'],
  ['registration/numbered/numbered-registration-replacement.ts', 'fatal',
    'registration/numbered/tron-registration-replacement', '7/2659e879ce6b769d'],
  ['registration/numbered/numbered-registration.ts', 'fatal', 'registration/numbered/numbered-registration-intent', '8/253fc844c83ec43b'],
  ['registration/numbered/numbered-registration-driver.ts', 'fatal', 'registration/numbered/numbered-registration-intent', '5/5df941ab753f815d',
    site => site.owner !== 'waitFor'],
  ['registration/numbered/numbered-registration-intent.ts', 'fatal', 'registration/numbered/numbered-registration-intent', '26/3eaa0dff1cf74e2a',
    site => ['applyNumberedRegistrationIntent', 'applyNumberedRegistrationResolution', 'quarantineNumberedRegistrationIntent',
      'requirePlannedEntity', 'requirePlannedJurisdiction', 'results', 'completedResults', 'submitNumberedRegistrationIntent',
      'buildNumberedRegistrationCompletionRuntimeTxs', 'registrationFinalityDepth', 'parseTronRegistrationBlockHeader',
      'readFinalizedPayerNonce'].includes(site.owner) || site.expression.includes('NOT_DURABLE')
      || site.expression.includes('COMPLETION_COMMIT_REJECTED')],
  ['registration/numbered/numbered-registration-intent.ts', 'drop', 'registration/numbered/numbered-registration-intent', '2/d65ef7dc3072d38d',
    site => site.owner === 'runNumberedRegistrationIntent' && !site.expression.includes('NOT_DURABLE')
      && !site.expression.includes('COMPLETION_COMMIT_REJECTED')],
  ['registration/numbered/numbered-registration-{intent,driver}.ts', 'defer',
    'registration/numbered/numbered-registration-intent', '4/b37fb686d1cbd3d7', site => site.expression.includes('_TIMEOUT')],
  ['{admit/entity-input-atomic,admit/entity-input-output}.ts',
    'fatal', 'entity/consensus/invariants/entity-failure-disposition', '2/96f70d15d67db74b',
    site => site.expression === 'throw error;'],
  ['mempool/entity-inputs.ts', 'drop/fatal', 'entity/consensus/invariants/entity-failure-disposition', '2/abbf0305e06972f0',
    site => site.expression === 'throw error;'],
  ['{admit/entity-input-admission,loop/loop-routing}.ts', 'drop/fatal', 'runtime/commit/runtime-frame-atomicity', '3/1ecaa67933b05165',
    site => ['assertRuntimeEntityIngress', 'assertExternalEntityInputAllowed', 'normalizeRuntimeEntityInput'].includes(site.owner)],
  ['admit/entity-input-envelope-auth.ts', 'fatal', 'runtime/transport/runtime-output-routing', '1/dfe46af29dd1ae63',
    site => site.owner === 'hashRuntimeEntityInputsEnvelope'],
  ['delivery/topology/cross-j-topology.ts', 'drop/fatal', 'cross-j/invariants/cross-j-boundary', '3/6edc71df06cf5523',
    site => ['ownerPair', 'requireCrossJRuntimeTopology'].includes(site.owner)],
  ['clause-lab/compiler.ts', 'fatal', 'finance/clause-lab-compiler', '1/cea205995da2e255',
    site => site.expression.includes('CLAUSE_COMPILER_VERSION_MISMATCH')],
  ['frame/intake/admission.ts', 'fatal', 'runtime/commit/runtime-frame-atomicity', '2/d84436cc84974c0c',
    site => !site.expression.startsWith('throw new RuntimeEntityInputApplyError(')],
  ['j-submit/evm/evm-fee-control.ts', 'fatal', preparedTests, '2/27a3b0094fb0f243',
    site => site.expression.startsWith('throw new Error(') && ['off', 'commitEvmFeeAuthorization'].includes(site.owner)],
  ['j-submit/evm/evm-fee-control.ts', 'defer', preparedTests, '1/743bc39a96ee46f9',
    site => site.owner === 'timer'],
  ['j-submit/evm/evm-replacement.ts', 'drop', preparedTests, '1/33c5d8d9e469e0b0',
    site => site.owner === 'quoteJReplacement'],
  ['j-submit/j-submit.ts', 'drop/fatal', 'jurisdiction/submission/recovery/j-submit-durability', '3/252aca763d3118ac',
    site => ['validateSealedBatchJTx', 'validateDurableEntityRegistryAction'].includes(site.owner)],
  ['j-submit/jurisdiction-import.ts', 'defer/fatal', importTests, '1/5e1e4a0eafa1066e',
    site => site.owner === 'requireNormalizedContracts'],
  ['j-submit/jurisdiction-import.ts', 'defer', importTests, '1/1f58141e0e423520',
    site => site.expression === 'throw closeError;'],
  ['loop/loop-drain.ts', 'fatal', 'runtime/lifecycle/runtime-lifecycle', '2/eeb390f96db20057',
    site => !site.expression.includes('PERSISTENCE_PAUSED')],
  ['{mempool/input-queue,loop/loop-drain}.ts', 'defer', 'runtime/ingress/runtime-input-queue', '2/a58c7006ee858fa0',
    site => site.expression.includes('PERSISTENCE_PAUSE')],
  ['mempool/input-completion.ts', 'drop', 'runtime/ingress/recovery/runtime-input-recovery', '3/3402b15640346bf5',
    site => site.owner !== 'waitForRuntimeInputCommitted'],
  ['registration/numbered/numbered-registration-intent.ts', 'fatal', 'registration/numbered/tron-registration-finality', '4/fc5d2db0dd95c315',
    site => site.owner === 'waitForCanonicalRegistrationReceipt' && !site.expression.includes('_TIMEOUT')],
  ['registration/numbered/numbered-registration-intent.ts', 'drop', 'registration/numbered/numbered-registration-intent', '1/6168528648c23b96',
    site => site.owner === 'prepareNumberedRegistrationIntent' && site.expression.includes('INTENT_PAYLOAD_CONFLICT')],
  ['registration/numbered/numbered-registration-intent.ts', 'defer', 'registration/numbered/numbered-registration-intent', '1/5ef590de750203cf',
    site => site.expression.includes('WATCHER_REQUIRED')],
  ['registration/numbered/numbered-registration-intent.ts', 'fatal', 'registration/numbered/numbered-registration-intent', '1/a44513393e04bafd',
    site => site.expression.includes('ADAPTER_IDENTITY_MISMATCH')],
  ['admit/entity-input-replica.ts', 'drop/fatal', 'runtime/ingress/recovery/runtime-input-recovery', '1/4a06437f88fbb89c',
    site => site.owner === 'executeNormalizedEntityInput'],
  ['envelope/gossip/layer.ts', 'drop/fatal', 'network/p2p/p2p-connect-idempotent', '1/abe8d660983ac131'],
  ['frame/intake/reducer.ts', 'fatal', 'runtime/commit/runtime-frame-atomicity', '2/3677f881ac803f20',
    site => site.expression === 'throw error;'],
  ['frame/process.ts', 'debug-assert/fatal', 'runtime/commit/runtime-frame-atomicity', '1/d47fec56bfb0bc62',
    site => site.owner === 'processRuntimeFrameOnce'],
  ['j-submit/evm/evm-fee-control.ts', 'drop/fatal', preparedTests, '1/d07da7b11aac1256',
    site => site.owner === 'off' && site.expression === 'reject(error)'],
  ['j-submit/evm/evm-fee-control.ts', 'defer/fatal', 'runtime/ingress/runtime-input-queue', '1/ea6d786f9aa69574',
    site => site.owner === 'commitEvmFeeAuthorization' && site.expression === 'reject(error)'],
  ['j-submit/evm/evm-replacement.ts', 'fatal', preparedTests, '1/8cbccbad87183a58',
    site => site.owner === 'prepareEvmFeeReplacement'],
  ['j-submit/evm/evm-replacement.ts', 'drop/fatal', preparedTests, '1/0a6a0708eb34d1aa', site => site.owner === 'evmPayerSigner'],
  ['j-submit/j-submit.ts', 'fatal', preparedTests, '1/f82ffae58606f957', site => site.owner === 'reconcileKnownBatchTransaction'],
  ['j-submit/jurisdiction-import.ts', 'drop/defer', importTests, '2/76b5973a63f58776',
    site => site.owner === 'closePreparedAdapter' && site.expression !== 'throw closeError;'],
  ['j-submit/live-jadapters.ts', 'defer', importTests, '1/91bc4312f464583c', site => site.owner === 'createJAdapterThroughPort'],
  ['j-submit/live-jadapters.ts', 'drop/fatal', 'jurisdiction/submission/recovery/j-submit-durability', '1/e41903f8e984a310',
    site => site.owner === 'ensureLiveJAdapterThroughPort'],
];

const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });

const callsReject = (node: ts.CallExpression): boolean => {
  const target = node.expression;
  if (ts.isIdentifier(target)) return target.text === 'reject';
  if (ts.isPropertyAccessExpression(target)) return target.name.text === 'reject';
  return ts.isElementAccessExpression(target) && ts.isStringLiteral(target.argumentExpression)
    && target.argumentExpression.text === 'reject';
};

/** Include explicit rejection callbacks, including the two ingress-limit validators. */
export const runtimeExceptionSites = (path: string, text: string): Site[] => {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const sites: Site[] = [];
  const visit = (node: ts.Node, enclosing: string, caught = false): void => {
    const owner = (ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node)) && node.name ? node.name.getText(source) : enclosing;
    if (ts.isThrowStatement(node) || (ts.isCallExpression(node) && callsReject(node))) {
      sites.push({
        path,
        line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
        owner, caught,
        expression: printer.printNode(ts.EmitHint.Unspecified, node, source),
      });
    }
    ts.forEachChild(node, child => {
      const protectedBlock = ts.isTryStatement(node) && node.tryBlock === child && !!node.catchClause;
      visit(child, owner, protectedBlock || (caught && !ts.isFunctionLike(node)));
    });
  };
  visit(source, '<module>');
  return sites;
};

const siteSignature = (sites: readonly Site[]): string => {
  const hash = createHash('sha256');
  for (const { path, owner, expression, caught } of sites) {
    hash.update(`${path}\0${owner}\0${expression}\0${caught ? 'caught' : 'escapes'}\0`);
  }
  return `${sites.length}/${hash.digest('hex').slice(0, 16)}`;
};

export const readRuntimeExceptionSites = (): Site[] => {
  const files = ['core/runtime.ts', ...Array.from(new Bun.Glob('core/runtime/**/*.ts').scanSync('.')).sort()];
  return files.flatMap(path => runtimeExceptionSites(path, readFileSync(path, 'utf8')));
};

export const scanRuntimeExceptionSites = (sites: readonly Site[]): void => {
  const groups = reviews.map(([files, action, evidence, signature, select]) => ({
    files, action, evidence: `core/__tests__/${evidence}.test.ts`, signature, select,
    match: new Bun.Glob(files), sites: [] as Site[],
  }));
  const open: Site[] = [];
  for (const site of sites) {
    const path = site.path.replace(/^core\/runtime\//, '');
    const matches = groups.filter(group => group.match.match(path) && (!group.select || group.select(site)));
    if (matches.length > 1) throw new Error(`Ambiguous Runtime review: ${site.path}:${site.line}`);
    const [group] = matches;
    if (group) group.sites.push(site);
    else open.push(site);
  }

  const counts: Record<Action, number> = {
    drop: 0, defer: 0, 'debug-assert': 0, fatal: 0, 'drop/fatal': 0, 'defer/fatal': 0, 'drop/defer': 0, 'debug-assert/fatal': 0,
  };
  const changed: string[] = [];
  for (const group of groups) {
    const { files, sites, signature, action, evidence } = group;
    const actual = siteSignature(sites);
    if (!sites.length || actual !== signature) changed.push(`${actual} ${action} ${files} (expected ${signature})`);
    if (!readFileSync(evidence, 'utf8').trim()) throw new Error(`Missing Runtime evidence: ${evidence}`);
    counts[action] += sites.length;
    if (process.argv.includes('--runtime-sites')) {
      for (const site of sites) console.log(`${site.path}:${site.line}\t${site.owner}\t${action}\t${evidence}`);
    }
  }
  if (process.argv.includes('--runtime-sites') || process.argv.includes('--unreviewed')) {
    for (const site of open) console.log(`${site.path}:${site.line}\t${site.owner}\topen`);
  }
  for (const site of open) changed.push(`Unreviewed: ${site.path}:${site.line} ${site.owner}`);
  if (changed.length) throw new Error(`Review changed Runtime exception sites:\n${changed.join('\n')}`);
  const summary = Object.entries(counts).map(([action, count]) => `${action}=${count}`).join(' ');
  console.log(`Runtime exception sites: total=${sites.length} ${summary} open=${open.length}`);
};
