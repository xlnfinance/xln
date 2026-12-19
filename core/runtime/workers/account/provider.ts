import { normalizeEntityRef } from '../../../support/boundary-guards';
import { assertTypeScriptAccountExecution } from '../../config/account-execution';
import type { HandleAccountInputResult, ProposeAccountFrameResult } from '../../../account/consensus/types';
import { replaceAccountReplica } from '../../../account/state/candidate-overlay';
import { rememberEngineAccountLeaf } from '../../../entity/state/engine-leaf/leaf-registry';

import {
  hydrateAccountDocFromStorage,
  projectPortableAccountDoc,
} from '../../../node/storage/read/projections';
import {
  assertStorageAccountDocBinding,
} from '../../../node/storage/schema/schema-state-docs';
import type { RuntimeReplica } from '../../types';
import type { StorageAccountDoc } from '../../../node/storage/types';
import type { AccountInput, AccountTxBatch } from '../../../types/account';
import { decodeHankoEnvelope } from '../../../hanko/codec';
import type { HankoString } from '../../../types/hanko';
import type { AccountJClaimNode } from '../../../types/finance/account-j-claims';
import { collectReachableAccountJClaimNodes } from '../../../account/j-claims/j-claim-accumulator';
import { getAccountJClaimNodeStore } from '../../../entity/account/account-j-claim-node-store';
import type {
  AccountAuthorityEntityBatchInbound,
  AccountAuthorityEntityBatchOutbound,
  AccountAuthorityEntityOccurrence,
  AccountAuthorityEntityStageProvider,
} from '../../../entity/consensus/account/execution-stage';
import type { AccountAuthorityInputRequest } from '../../../account/consensus/context';
import { safeStringify } from '../../../protocol/serialization';
import { getPerfMs } from '../../../support/time';
import {
  countOp,
  OP_COUNTERS_ENABLED,
  type OpCounterSnapshot,
} from '../../../support/performance/op-counters';
import { failedProposalHtlcFollowup } from '../../../entity/consensus/account/failed-proposal-followups';
import { createCanonicalAccountWorklist } from '../../../entity/consensus/account/canonical-worklist';
import { selectCrossJOpeningAccountProposalTxs } from '../../../entity/transition/cross-j-proposer-materialization';
import { accountHankoWitnessRequirements } from '../../../entity/consensus/input/hanko-witness';
import { TsAccountWorkerCoordinator } from './coordinator';
import { assertAccountRootMatch } from './root-divergence';
import { startTsAccountWorkerPool, tsAccountWorkerPoolSize } from './coordinator/pool';
import type {
  TsAccountWorkerBatchResult,
  TsAccountWorkerEffect,
  TsAccountWorkerPostAccount,
  TsAccountWorkerCertifiedBoard,
} from './protocol';
import {
  getCertifiedBoardNodeStore,
  resolveObserverCertifiedBoardRecord,
} from '../../../jurisdiction/machine/board-registry';

type WorkerTotals = {
  operations: number;
  workMs: number;
  transitionMs: number;
  proposalMs: number;
  rootMs: number;
  materializeMs: number;
  encodeMs: number;
  decodeMs: number;
  workerEncodeMs: number;
  threadCpuUserMs: number;
  threadCpuSystemMs: number;
  requestBytes: number;
  responseBytes: number;
};

type PhaseTotals = WorkerTotals & {
  calls: number;
  waveWallMs: number;
  dispatchMs: number;
  joinMs: number;
  foldMs: number;
};

export type TsAccountWorkerTelemetry = Readonly<{
  workers: number;
  initializedAccounts: number;
  logicalShards: number;
  initializationRequestBytes: number;
  initializationResponseBytes: number;
  phases: Readonly<Record<'inbound' | 'proposal', Readonly<PhaseTotals>>>;
  perWorker: readonly Readonly<WorkerTotals & {
    workerIndex: number;
    utilization: number;
  }>[];
  rowsPerShard: readonly (readonly [shardId: number, rows: number])[];
  touchedShards: number;
  utilization: number;
  workerOperations: OpCounterSnapshot;
}>;

const emptyWorkerTotals = (): WorkerTotals => ({
  operations: 0,
  workMs: 0,
  transitionMs: 0,
  proposalMs: 0,
  rootMs: 0,
  materializeMs: 0,
  encodeMs: 0,
  decodeMs: 0,
  workerEncodeMs: 0,
  threadCpuUserMs: 0,
  threadCpuSystemMs: 0,
  requestBytes: 0,
  responseBytes: 0,
});

const emptyPhaseTotals = (): PhaseTotals => ({
  ...emptyWorkerTotals(), calls: 0, waveWallMs: 0, dispatchMs: 0, joinMs: 0, foldMs: 0,
});

const WORKER_TOTAL_KEYS: readonly (keyof WorkerTotals)[] = [
  'operations', 'workMs', 'transitionMs', 'proposalMs', 'rootMs', 'materializeMs',
  'encodeMs', 'decodeMs', 'workerEncodeMs', 'threadCpuUserMs', 'threadCpuSystemMs',
  'requestBytes', 'responseBytes',
];

const addWorkerTotals = (target: WorkerTotals, source: WorkerTotals): void => {
  for (const key of WORKER_TOTAL_KEYS) target[key] += source[key];
};

const certifiedBoardFor = (
  env: RuntimeReplica,
  state: AccountAuthorityEntityBatchInbound['entityState'],
  entityIdInput: string,
): TsAccountWorkerCertifiedBoard | undefined => {
  const entityId = normalizeEntityRef(entityIdInput);
  const record = resolveObserverCertifiedBoardRecord(
    state,
    getCertifiedBoardNodeStore(env),
    entityId,
  );
  if (!record) return undefined;
  return {
    entityId,
    boardHash: record.boardHash,
    previousBoardHash: record.previousBoardHash,
    previousBoardValidUntil: record.previousBoardValidUntil,
    previousBoardHash2: record.previousBoardHash2,
    previousBoardValidUntil2: record.previousBoardValidUntil2,
    boardEpoch: record.boardEpoch,
  };
};

const collectExtraCertifiedBoards = (
  env: RuntimeReplica,
  state: AccountAuthorityEntityBatchInbound['entityState'],
  roots: readonly unknown[],
): readonly TsAccountWorkerCertifiedBoard[] => {
  const seen = new Set<unknown>();
  const claimEntityIds = new Set<string>();
  const stack: unknown[] = [...roots];
  while (stack.length > 0) {
    const value = stack.pop();
    if (value === null || value === undefined) continue;
    if (typeof value === 'string') {
      if (value.length <= 200 || (!value.startsWith('0x') && !value.startsWith('0X'))) continue;
      try {
        const envelope = decodeHankoEnvelope(value as HankoString);
        if (envelope.claims.length > 1) {
          for (const claim of envelope.claims) claimEntityIds.add(claim.entityId.toLowerCase());
        }
      } catch {
        // Malformed Hanko bytes still reach worker verification and its typed rejection.
      }
      continue;
    }
    if (typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    if (value instanceof Uint8Array || value instanceof Set) continue;
    if (Array.isArray(value)) {
      for (const entry of value) stack.push(entry);
    } else if (value instanceof Map) {
      for (const entry of value.values()) stack.push(entry);
    } else {
      for (const entry of Object.values(value)) stack.push(entry);
    }
  }
  const boards: TsAccountWorkerCertifiedBoard[] = [];
  for (const entityId of claimEntityIds) {
    const board = certifiedBoardFor(env, state, entityId);
    if (board) boards.push(board);
  }
  return boards;
};

const reachableJClaimNodes = (
  env: RuntimeReplica,
  accounts: AccountAuthorityEntityBatchInbound['entityState']['accounts'],
): ReadonlyMap<string, AccountJClaimNode> => collectReachableAccountJClaimNodes(
  getAccountJClaimNodeStore(env),
  [...accounts.values()].flatMap(account => [
    account.state.leftPendingJClaims,
    account.state.rightPendingJClaims,
  ]),
);

const accountInput = (request: AccountAuthorityInputRequest): AccountInput => {
  const input = request.input;
  if (input.kind === 'enqueue') {
    throw new Error(`TS_ACCOUNT_WORKER_PROVIDER_INBOUND_KIND:${input.kind}`);
  }
  return input;
};

const occurrenceFrameId = (
  ownerEntityId: string,
  ownerSignerId: string,
  occurrence: AccountAuthorityEntityOccurrence,
): string => occurrence.kind === 'runtime-input'
  ? `${ownerEntityId}:${ownerSignerId}:runtime-input:${occurrence.inputIndex}`
  : `${ownerEntityId}:${ownerSignerId}:local-event:${occurrence.ordinal}`;

const entityReplicaKey = (ownerEntityId: string, ownerSignerId: string): string =>
  `${normalizeEntityRef(ownerEntityId)}:${normalizeEntityRef(ownerSignerId)}`;

const inboundEffect = (
  effect: TsAccountWorkerEffect | undefined,
  accountId: string,
  order: number,
): HandleAccountInputResult => {
  if (effect?.phase !== 'inbound' || effect.order !== order || effect.accountId !== accountId) {
    throw new Error(`TS_ACCOUNT_WORKER_PROVIDER_INBOUND_ORDER:${order}:${accountId}`);
  }
  return effect.result;
};

const isWorkerPostDocShape = (value: unknown): value is StorageAccountDoc =>
  typeof value === 'object' && value !== null && 'proofHeader' in value && 'state' in value;

/** Own-process worker rows are trusted like Rust resident rows; only the shape gate stays. */
const trustedWorkerPostDoc = (value: unknown): StorageAccountDoc => {
  if (!isWorkerPostDocShape(value)) throw new Error('TS_ACCOUNT_WORKER_POST_DOC_SHAPE');
  return value;
};

const replacePostAccount = (
  ownerEntityId: string,
  account: AccountAuthorityInputRequest['account'],
  row: TsAccountWorkerPostAccount,
): void => {
  const accountId = normalizeEntityRef(row.accountId);
  const validateStartedAt = getPerfMs();
  // The document comes from this process's own Account worker over a private
  // channel, exactly like a Rust resident row crossing a lane; Rust never
  // re-validates its own rows. Only structural shape and endpoint binding
  // are asserted here.
  const validated = assertStorageAccountDocBinding(
    trustedWorkerPostDoc(row.account),
    ownerEntityId,
    accountId,
    'ts-account-worker-post',
  );
  const hydrateStartedAt = getPerfMs();
  // Reuse the coordinator's own committed mirror: only leaves the worker
  // actually changed are re-sealed (Rust never re-hashes resident rows).
  const prepared = hydrateAccountDocFromStorage(validated, account);
  const replaceStartedAt = getPerfMs();
  if (normalizeEntityRef(account.proofHeader.toEntity) !== accountId) {
    throw new Error(`TS_ACCOUNT_WORKER_PROVIDER_POST_ACCOUNT_MISSING:${accountId}`);
  }
  replaceAccountReplica(account, prepared);
  rememberEngineAccountLeaf(ownerEntityId, accountId, row.entityAccountLeaf);
  const doneAt = getPerfMs();
  countOp('tsWorker.post.validate', 0, Math.round((hydrateStartedAt - validateStartedAt) * 1_000));
  countOp('tsWorker.post.hydrate', 0, Math.round((replaceStartedAt - hydrateStartedAt) * 1_000));
  countOp('tsWorker.post.replace', 0, Math.round((doneAt - replaceStartedAt) * 1_000));
  countOp('tsWorker.post.rows', 1);
};

const materializeOutboundAccounts = (
  batch: AccountAuthorityEntityBatchOutbound,
  rows: readonly TsAccountWorkerPostAccount[],
): void => {
  for (const row of rows) {
    const account = batch.accountForWrite(row.accountId);
    if (account === undefined) throw new Error(`TS_ACCOUNT_WORKER_PROVIDER_POST_ACCOUNT_MISSING:${row.accountId}`);
    replacePostAccount(batch.ownerEntityId, account, row);
  }
};

const selectWorkerProposals = (
  env: RuntimeReplica,
  batch: AccountAuthorityEntityBatchOutbound,
  accountIds: readonly string[],
) => accountIds.flatMap(accountId => {
  const account = batch.entityState.accounts.get(accountId);
  if (account === undefined) throw new Error(`TS_ACCOUNT_WORKER_PROVIDER_POST_ACCOUNT_MISSING:${accountId}`);
  const selectedMempoolTxs = selectCrossJOpeningAccountProposalTxs(env, batch.entityState, account);
  if (selectedMempoolTxs === null) return [];
  const selectedMempoolPositions = selectedMempoolTxs?.map(tx => {
    const position = account.mempool.indexOf(tx);
    if (position < 0) throw new Error(`TS_ACCOUNT_WORKER_PROVIDER_SELECTION_NOT_IN_MEMPOOL:${accountId}`);
    return position;
  });
  const counterpartyBoardAuthority = certifiedBoardFor(env, batch.entityState, accountId);
  return [{ accountId,
    ...(selectedMempoolTxs === undefined ? {} : { selectedMempoolTxs }),
    ...(selectedMempoolPositions === undefined ? {} : { selectedMempoolPositions }),
    ...(counterpartyBoardAuthority ? { counterpartyBoardAuthority } : {}),
  }];
});

const batchNeedsCrossJOpeningSelection = (
  batch: AccountAuthorityEntityBatchOutbound,
  txs: ReturnType<typeof outboundAdmissions>,
): boolean =>
  [...txs, ...batch.proposals.map(request => ({ txs: request.account.mempool }))].some(row =>
    row.txs.some(tx => tx.type === 'cross_pull_lock' || tx.type === 'cross_pull_close'));

const verifyOutboundAdmissionEffects = (
  batch: AccountAuthorityEntityBatchOutbound,
  effects: readonly TsAccountWorkerEffect[],
): void => {
  const preparedAdmissions = effects.map((effect, order) => {
    const request = batch.admissions[order];
    if (request === undefined || effect.phase !== 'outbound-enqueue'
      || effect.order !== order || effect.accountId !== normalizeEntityRef(request.account.proofHeader.toEntity)) {
      throw new Error(`TS_ACCOUNT_WORKER_PROVIDER_ADMISSION_ORDER:${order}`);
    }
    return effect.result;
  });
  if (preparedAdmissions.length !== batch.admissions.length
    || preparedAdmissions.some(result => !result.ok)) {
    throw new Error(`TS_ACCOUNT_WORKER_PROVIDER_ADMISSION_REJECTED:${safeStringify(preparedAdmissions)}`);
  }
};

const selectPlainWorkerProposals = (
  env: RuntimeReplica,
  batch: AccountAuthorityEntityBatchOutbound,
) => batch.proposals.map(request => {
  const accountId = normalizeEntityRef(request.account.proofHeader.toEntity);
  const counterpartyBoardAuthority = certifiedBoardFor(env, batch.entityState, accountId);
  return {
    accountId,
    ...(counterpartyBoardAuthority ? { counterpartyBoardAuthority } : {}),
  };
});

/**
 * Compensation the Entity owes upstream when a proposed Account frame could not
 * carry an HTLC lock forward. Each row becomes one continuation admission.
 */
export const mergeOutboundProposalWaves = <T extends Readonly<{ accountId: string }>>(
  preparedProposals: readonly T[],
  continuationProposals: readonly T[],
): T[] => {
  const byAccountId = new Map<string, T>();
  for (const entry of preparedProposals) byAccountId.set(normalizeEntityRef(entry.accountId), entry);
  for (const entry of continuationProposals) byAccountId.set(normalizeEntityRef(entry.accountId), entry);
  const merged: T[] = [];
  const seen = new Set<string>();
  for (const entry of [...preparedProposals, ...continuationProposals]) {
    const key = normalizeEntityRef(entry.accountId);
    if (seen.has(key)) continue;
    seen.add(key);
    const resolved = byAccountId.get(key);
    if (resolved !== undefined) merged.push(resolved);
  }
  return merged;
};

const failedProposalContinuationRows = (
  entityState: AccountAuthorityEntityBatchOutbound['entityState'],
  preparedProposals: readonly Readonly<{ accountId: string; result: ProposeAccountFrameResult }>[],
): readonly Readonly<{ sourceAccountId: string; accountId: string; input: AccountTxBatch }>[] =>
  preparedProposals.flatMap(proposal => {
    const failures = 'failedHtlcLocks' in proposal.result
      ? proposal.result.failedHtlcLocks ?? []
      : [];
    const sourceAccountId = normalizeEntityRef(proposal.accountId);
    return failures.flatMap(({ hashlock, reason }) => {
      const followup = failedProposalHtlcFollowup(entityState, { hashlock, reason });
      return followup.kind === 'forwarded'
        ? [{ sourceAccountId, accountId: normalizeEntityRef(followup.accountId), input: followup.input }]
        : [];
    });
  });

const outboundFrameClock = (batch: AccountAuthorityEntityBatchOutbound) => ({
  timestamp: batch.proposals[0]?.timestamp
    ?? batch.admissions[0]?.entityTimestamp
    ?? batch.entityState.timestamp,
  jHeight: batch.proposals[0]?.jHeight
    ?? batch.admissions[0]?.finalizedJHeight
    ?? batch.entityState.lastFinalizedJHeight,
});

const selectWave1Meta = (
  env: RuntimeReplica,
  batch: AccountAuthorityEntityBatchOutbound,
) => new Map(
  batch.proposals.map((row, index) => [
    normalizeEntityRef(row.account.proofHeader.toEntity),
    {
      index,
      force: Boolean(row.force),
      waitingCohort:
        !row.force && selectCrossJOpeningAccountProposalTxs(env, batch.entityState, row.account) === null,
    },
  ]),
);

const selectContinuationProposalIds = (
  wave1ById: ReturnType<typeof selectWave1Meta>,
  preparedProposals: readonly Readonly<{ accountId: string; result: ProposeAccountFrameResult }>[],
  generated: readonly Readonly<{ sourceAccountId: string; accountId: string; input: AccountTxBatch }>[],
): {
  continuationProposalIds: string[];
  deferredWave1AccountIds: string[];
} => {
  // Fast path only runs when there is no forward causal edge (srcIdx < target.index).
  const attemptedInWave1 = new Set(preparedProposals.map(row => normalizeEntityRef(row.accountId)));
  const deferredWave1AccountIds: string[] = [];
  for (const [id, info] of wave1ById) {
    if (info.waitingCohort) deferredWave1AccountIds.push(id);
  }
  const continuationProposalIds = [...new Set(generated.map(row => row.accountId))].filter(accountId => {
    const normalized = normalizeEntityRef(accountId);
    if (attemptedInWave1.has(normalized)) return false;
    const wave1 = wave1ById.get(normalized);
    return !wave1 || wave1.waitingCohort;
  });
  return { continuationProposalIds, deferredWave1AccountIds };
};

const hasForwardWave1Edge = (
  wave1ById: ReturnType<typeof selectWave1Meta>,
  generated: readonly Readonly<{ sourceAccountId: string; accountId: string }>[],
): boolean => generated.some(row => {
  const srcIdx = wave1ById.get(row.sourceAccountId)?.index ?? -1;
  const target = wave1ById.get(row.accountId);
  return target !== undefined && srcIdx >= 0 && srcIdx < target.index;
});

const outboundAdmissions = (
  env: RuntimeReplica,
  batch: AccountAuthorityEntityBatchOutbound,
) => batch.admissions.map(request => {
  if (request.input.kind !== 'enqueue') {
    throw new Error(`TS_ACCOUNT_WORKER_PROVIDER_ADMISSION_KIND:${request.input.kind}`);
  }
  const accountId = normalizeEntityRef(request.account.proofHeader.toEntity);
  // H=0 is an unsealed local genesis shell. Fitting/retry may revisit it
  // after the Entity map already contains it but before this worker has
  // published it. Carry that exact canonical shell until the first signed
  // AccountFrame; an existing resident value always wins in the worker.
  const initialAccount = request.account.currentHeight === 0
    && request.account.currentFrame.height === 0
    ? projectPortableAccountDoc(request.account)
    : undefined;
  const counterpartyBoardAuthority = certifiedBoardFor(env, batch.entityState, accountId);
  return {
    accountId,
    txs: request.input.txs,
    ...(initialAccount === undefined ? {} : { initialAccount }),
    ...(counterpartyBoardAuthority ? { counterpartyBoardAuthority } : {}),
  };
});

export class TsAccountWorkerAuthority {
  readonly #env: RuntimeReplica;
  readonly #workerCount: number;
  readonly #coordinators = new Map<string, Promise<TsAccountWorkerCoordinator>>();
  readonly #phases: Record<'inbound' | 'proposal', PhaseTotals> = {
    inbound: emptyPhaseTotals(), proposal: emptyPhaseTotals(),
  };
  readonly #workers = new Map<number, WorkerTotals>();
  readonly #rowsPerShard = new Map<number, number>();
  readonly #workerOperations: Record<string, { calls: number; bytes: number; durationUs: number }> = {};
  readonly provider: AccountAuthorityEntityStageProvider;

  constructor(env: RuntimeReplica, workerCount: number) {
    if (!Number.isSafeInteger(workerCount) || workerCount < 1 || workerCount > 64) {
      throw new Error(`TS_ACCOUNT_WORKER_PROVIDER_COUNT:${workerCount}`);
    }
    this.#env = env;
    this.#workerCount = workerCount;
    for (let workerIndex = 0; workerIndex < workerCount; workerIndex += 1) {
      this.#workers.set(workerIndex, emptyWorkerTotals());
    }
    this.provider = {
      close: () => this.close(),
      executeAccountInboundBatch: batch => this.#executeInbound(batch),
      discardEntityFrameAttempt: input => this.#discardFrameAttempt(input),
      executeEntityBooksBatch: input => this.#executeBooks(input),
      executeAccountOutboundBatch: batch => this.#executeOutbound(batch),
      installCommittedAccountHankos: request => this.#installCommittedAccountHankos(request),
      hasMatchingAccountsRoot: (ownerEntityId, ownerSignerId, expectedAccountsRoot) =>
        this.#hasMatchingAccountsRoot(ownerEntityId, ownerSignerId, expectedAccountsRoot),
    };
  }

  async #discardFrameAttempt(input: Readonly<{
    ownerEntityId: string;
    ownerSignerId: string;
    occurrence: AccountAuthorityEntityOccurrence;
  }>): Promise<void> {
    const ownerReplicaKey = entityReplicaKey(input.ownerEntityId, input.ownerSignerId);
    const coordinator = await this.#coordinators.get(ownerReplicaKey);
    if (coordinator === undefined) return;
    await coordinator.discardAccountFrame(
      occurrenceFrameId(input.ownerEntityId, input.ownerSignerId, input.occurrence),
    );
  }

  async #executeBooks(input: Readonly<{
    ownerEntityId: string;
    ownerSignerId: string;
    request: import('../../../entity/runtime-context').AccountAuthorityFrameBooksRequest;
  }>): Promise<void> {
    const ownerReplicaKey = entityReplicaKey(input.ownerEntityId, input.ownerSignerId);
    const coordinator = await this.#coordinators.get(ownerReplicaKey);
    if (coordinator === undefined) {
      throw new Error(`TS_ACCOUNT_WORKER_PROVIDER_BOOK_COORDINATOR_MISSING:${ownerReplicaKey}`);
    }
    await coordinator.applyBookIntents(input.request.entityState, input.request.slots);
  }

  async #hasMatchingAccountsRoot(
    ownerEntityId: string,
    ownerSignerId: string,
    expectedAccountsRoot: string,
  ): Promise<boolean> {
    const ownerReplicaKey = entityReplicaKey(ownerEntityId, ownerSignerId);
    const coordinatorPromise = this.#coordinators.get(ownerReplicaKey);
    if (coordinatorPromise === undefined) return false;
    const coordinator = await coordinatorPromise;
    return coordinator.accountsRoot === expectedAccountsRoot.trim().toLowerCase();
  }

  async #installCommittedAccountHankos(
    request: import('../../../entity/runtime-context').AccountAuthorityCommittedHankosRequest
      & Readonly<{ ownerSignerId: string }>,
  ): Promise<void> {
    const ownerReplicaKey = entityReplicaKey(request.ownerEntityId, request.ownerSignerId);
    const coordinator = await this.#coordinators.get(ownerReplicaKey);
    if (coordinator === undefined) {
      throw new Error(`TS_ACCOUNT_WORKER_PROVIDER_HANKO_COORDINATOR_MISSING:${ownerReplicaKey}`);
    }
    const rows = [...new Set(request.touchedAccountIds.map(normalizeEntityRef))].sort().flatMap(accountId => {
      const account = request.entityState.accounts.get(accountId);
      if (!account) throw new Error(`TS_ACCOUNT_WORKER_PROVIDER_HANKO_ACCOUNT_MISSING:${accountId}`);
      const hankos = accountHankoWitnessRequirements(account).flatMap(requirement => {
        const witness = request.hankos.get(requirement.hash);
        if (!witness) return [];
        if (witness.type !== requirement.type) {
          throw new Error(
            `TS_ACCOUNT_WORKER_PROVIDER_HANKO_TYPE:${requirement.hash}:${requirement.type}:${witness.type}`,
          );
        }
        return [witness];
      });
      return hankos.length === 0 ? [] : [{ accountId, hankos }];
    });
    await coordinator.installCommittedAccountHankos({
      entityHeight: request.entityHeight,
      expectedAccountsRoot: request.entityState.accounts.rootHash(),
      rows,
    });
  }

  #recordPhase(phase: 'inbound' | 'proposal', result: TsAccountWorkerBatchResult): void {
    const totals = this.#phases[phase];
    totals.calls += 1;
    totals.dispatchMs += result.timings.dispatchMs;
    totals.joinMs += result.timings.joinMs;
    totals.foldMs += result.timings.foldMs;
    totals.waveWallMs += result.timings.dispatchMs + result.timings.joinMs + result.timings.foldMs;
    if (OP_COUNTERS_ENABLED) {
      const prefix = `entity.phase.frameApply.accountWorker.${phase}`;
      // dispatch/join/fold are exclusive coordinator wall phases. The four
      // *Sum counters below are worker CPU/data-movement attribution and may
      // overlap that wall time; keeping the names explicit prevents adding
      // them as if they were another sequential phase.
      countOp(`${prefix}.dispatch`, 0, Math.round(result.timings.dispatchMs * 1_000));
      countOp(`${prefix}.join`, 0, Math.round(result.timings.joinMs * 1_000));
      countOp(`${prefix}.fold`, 0, Math.round(result.timings.foldMs * 1_000));
      countOp(`${prefix}.encodeSum`, 0, Math.round(result.timings.encodeMs * 1_000));
      countOp(`${prefix}.ipcRequestBytes`, result.ipc.requestBytes);
      countOp(`${prefix}.ipcResponseBytes`, result.ipc.responseBytes);
      countOp(`${prefix}.decodeSum`, 0, Math.round(result.timings.decodeMs * 1_000));
      countOp(`${prefix}.workerEncodeSum`, 0, Math.round(result.workers
        .reduce((sum, metric) => sum + metric.workerEncodeMs, 0) * 1_000));
      countOp(`${prefix}.workerWorkSum`, 0, Math.round(result.workers
        .reduce((sum, metric) => sum + metric.workMs, 0) * 1_000));
      // These are sums across workers, not sequential coordinator wall time.
      // Preserve the existing worker timings in live HLT reports as well as
      // replay telemetry so a slow join can be attributed before tuning it.
      for (const stage of ['transition', 'proposal', 'root', 'materialize', 'threadCpuUser', 'threadCpuSystem'] as const) {
        countOp(`${prefix}.${stage}Sum`, 0, Math.round(result.workers
          .reduce((sum, metric) => sum + metric[`${stage}Ms`], 0) * 1_000));
      }
    }
    for (const metric of result.workers) {
      const worker = this.#workers.get(metric.workerIndex) ?? emptyWorkerTotals();
      const current: WorkerTotals = {
        operations: metric.operations,
        workMs: metric.workMs,
        transitionMs: metric.transitionMs,
        proposalMs: metric.proposalMs,
        rootMs: metric.rootMs,
        materializeMs: metric.materializeMs,
        encodeMs: metric.encodeMs,
        decodeMs: metric.decodeMs,
        workerEncodeMs: metric.workerEncodeMs,
        threadCpuUserMs: metric.threadCpuUserMs,
        threadCpuSystemMs: metric.threadCpuSystemMs,
        requestBytes: metric.requestBytes,
        responseBytes: metric.responseBytes,
      };
      addWorkerTotals(worker, current);
      addWorkerTotals(totals, current);
      this.#workers.set(metric.workerIndex, worker);
      for (const [shardId, rows] of metric.shardRows) {
        this.#rowsPerShard.set(shardId, (this.#rowsPerShard.get(shardId) ?? 0) + rows);
      }
      for (const [name, counter] of Object.entries(metric.operationsProfile)) {
        const aggregate = this.#workerOperations[name] ?? { calls: 0, bytes: 0, durationUs: 0 };
        aggregate.calls += counter.calls;
        aggregate.bytes += counter.bytes;
        aggregate.durationUs += counter.durationUs;
        this.#workerOperations[name] = aggregate;
      }
    }
  }

  async #coordinator(batch: AccountAuthorityEntityBatchInbound): Promise<TsAccountWorkerCoordinator> {
    const ownerEntityId = normalizeEntityRef(batch.ownerEntityId);
    const ownerReplicaKey = entityReplicaKey(ownerEntityId, batch.ownerSignerId);
    let pending = this.#coordinators.get(ownerReplicaKey);
    if (pending === undefined) {
      const jClaimNodes = reachableJClaimNodes(this.#env, batch.entityState.accounts);
      pending = TsAccountWorkerCoordinator.create({
        ownerEntityId,
        workerCount: this.#workerCount,
        accounts: batch.entityState.accounts,
        jReplicas: this.#env.state.jReplicas,
        jClaimNodes,
      });
      this.#coordinators.set(ownerReplicaKey, pending);
    }
    return pending;
  }

  async #executeInbound(
    batch: AccountAuthorityEntityBatchInbound,
  ): Promise<readonly ((request: AccountAuthorityInputRequest) => HandleAccountInputResult)[]> {
    const coordinator = await this.#coordinator(batch);
    const frameId = occurrenceFrameId(batch.ownerEntityId, batch.ownerSignerId, batch.occurrence);
    const localBoardAuthority = certifiedBoardFor(this.#env, batch.entityState, batch.ownerEntityId);
    const extraCertifiedBoards = collectExtraCertifiedBoards(
      this.#env,
      batch.entityState,
      batch.requests.map(request => ({
        input: request.input,
        currentFrame: request.account.currentFrame,
        pendingFrame: request.account.pendingFrame,
      })),
    );
    const result = await coordinator.applyAccountInputs({
      frameId,
      expectedAccountsRoot: batch.expectedAccountsRoot,
      entityTimestamp: batch.requests[0]?.entityTimestamp ?? batch.entityState.timestamp,
      finalizedJHeight: batch.requests[0]?.finalizedJHeight ?? batch.entityState.lastFinalizedJHeight,
      owningEntityIsHub: Boolean(batch.entityState.hubRebalanceConfig),
      ...(batch.entityState.config.jurisdiction?.chainId !== undefined
        ? { chainId: batch.entityState.config.jurisdiction.chainId }
        : {}),
      ...(localBoardAuthority ? { localBoardAuthority } : {}),
      ...(extraCertifiedBoards.length > 0 ? { extraCertifiedBoards } : {}),
      inputs: batch.requests.map(request => {
        const counterpartyBoardAuthority = certifiedBoardFor(this.#env, batch.entityState, request.accountId);
        return {
          accountId: request.accountId,
          input: accountInput(request),
          ...(counterpartyBoardAuthority ? { counterpartyBoardAuthority } : {}),
          ...(request.genesisPolicy === undefined
            ? {}
            : { initialAccount: projectPortableAccountDoc(request.account) }),
        };
      }),
    });
    this.#recordPhase('inbound', result);
    if (result.accountsRoot !== undefined) {
      throw new Error('TS_ACCOUNT_WORKER_PROVIDER_INBOUND_ROOT_WAS_NOT_REQUESTED');
    }
    const accountById = new Map<string, AccountAuthorityInputRequest['account']>();
    for (const request of batch.requests) {
      const accountId = normalizeEntityRef(request.accountId);
      const prior = accountById.get(accountId);
      if (prior !== undefined && prior !== request.account) {
        throw new Error(`TS_ACCOUNT_WORKER_PROVIDER_INBOUND_ACCOUNT_ALIAS:${accountId}`);
      }
      accountById.set(accountId, request.account);
    }
    for (const row of result.postAccounts ?? []) {
      const accountId = normalizeEntityRef(row.accountId);
      const account = accountById.get(accountId);
      if (account === undefined) {
        throw new Error(`TS_ACCOUNT_WORKER_PROVIDER_POST_ACCOUNT_MISSING:${accountId}`);
      }
      replacePostAccount(batch.ownerEntityId, account, row);
    }
    return batch.requests.map((request, order) => {
      const accountId = normalizeEntityRef(request.accountId);
      const prepared = inboundEffect(result.effects[order], accountId, order);
      return actual => {
        if (normalizeEntityRef(actual.account.proofHeader.toEntity) !== accountId
          || safeStringify(actual.input) !== safeStringify(request.input)) {
          throw new Error(`TS_ACCOUNT_WORKER_PROVIDER_INBOUND_BINDING:${order}:${accountId}`);
        }
        return prepared;
      };
    });
  }

  async #continueFailedProposals(
    batch: AccountAuthorityEntityBatchOutbound,
    coordinator: TsAccountWorkerCoordinator,
    frameId: string,
    localBoardAuthority: TsAccountWorkerCertifiedBoard | undefined,
    wave1ById: ReturnType<typeof selectWave1Meta>,
    preparedProposals: readonly Readonly<{ accountId: string; result: ProposeAccountFrameResult }>[],
    generated: readonly Readonly<{ sourceAccountId: string; accountId: string; input: AccountTxBatch }>[],
  ) {
    const {
      continuationProposalIds,
      deferredWave1AccountIds,
    } = selectContinuationProposalIds(wave1ById, preparedProposals, generated);
    const continuationAdmitted = generated.length === 0 ? undefined : await coordinator.prepareAccountFrames({
      frameId,
      ...outboundFrameClock(batch),
      ...(localBoardAuthority ? { localBoardAuthority } : {}),
      envelopeUpdates: [],
      txs: generated.map(row => {
        const counterpartyBoardAuthority = certifiedBoardFor(this.#env, batch.entityState, row.accountId);
        return {
          accountId: row.accountId,
          txs: row.input.txs,
          ...(counterpartyBoardAuthority ? { counterpartyBoardAuthority } : {}),
        };
      }),
      proposals: [],
    });
    if (continuationAdmitted) this.#recordPhase('proposal', continuationAdmitted);
    materializeOutboundAccounts(batch, continuationAdmitted?.postAccounts ?? []);
    const continuationAdmissions = continuationAdmitted?.effects ?? [];
    const generatedAdmissions = generated.map((row, order) => {
      const effect = continuationAdmissions[order];
      if (
        effect?.phase !== 'outbound-enqueue'
        || effect.accountId !== row.accountId
        || !effect.result.ok
        || effect.result.admittedAccountTxCount !== 1
      ) {
        throw new Error(`TS_ACCOUNT_WORKER_PROVIDER_GENERATED_ADMISSION:${order}:${row.accountId}`);
      }
      return { ...row, result: effect.result };
    });
    const continuationRequests = selectWorkerProposals(this.#env, batch, continuationProposalIds);
    const continuation = await coordinator.finishAccountFrames({
      frameId, ...outboundFrameClock(batch),
      ...(localBoardAuthority ? { localBoardAuthority } : {}),
      envelopeUpdates: [], txs: [], proposals: continuationRequests,
    });
    if (continuation) this.#recordPhase('proposal', continuation);
    materializeOutboundAccounts(batch, continuation?.postAccounts ?? []);
    const continuationProposals = continuation?.effects.map(effect => {
      const order = effect.order;
      const request = continuationRequests[order];
      const accountId = request?.accountId;
      if (!request || effect.phase !== 'outbound-proposal' || effect.accountId !== accountId) {
        throw new Error(`TS_ACCOUNT_WORKER_PROVIDER_CONTINUATION_PROPOSAL:${order}:${accountId ?? 'missing'}`);
      }
      const failures = 'failedHtlcLocks' in effect.result ? effect.result.failedHtlcLocks ?? [] : [];
      if (failures.length > 0) {
        const firstFailure = failures[0];
        if (!firstFailure) throw new Error('TS_ACCOUNT_WORKER_PROVIDER_HTLC_FOLLOWUP_FAILURE_MISSING');
        throw new Error(`TS_ACCOUNT_WORKER_PROVIDER_HTLC_FOLLOWUP_CASCADE:${accountId}:${firstFailure.hashlock}`);
      }
      return { accountId: request.accountId, result: effect.result,
        ...(request.selectedMempoolTxs === undefined ? {} : { selectedMempoolTxs: request.selectedMempoolTxs }) };
    }) ?? [];
    return {
      generated,
      continuationProposalIds,
      deferredWave1AccountIds,
      continuationAdmitted,
      generatedAdmissions,
      continuation,
      continuationProposals,
    };
  }

  async #admitAndFollowUpFailures(
    batch: AccountAuthorityEntityBatchOutbound,
    coordinator: TsAccountWorkerCoordinator,
    frameId: string,
    localBoardAuthority: TsAccountWorkerCertifiedBoard | undefined,
    effect: Readonly<{ accountId: string; result: ProposeAccountFrameResult }>,
    terminatedHashlocks: Set<string>,
    scheduleAccount: (accountId: string) => void,
    postAccounts: Map<string, TsAccountWorkerPostAccount>,
  ) {
    const failures = 'failedHtlcLocks' in effect.result ? effect.result.failedHtlcLocks ?? [] : [];
    const admittedRows: Array<{ accountId: string; input: AccountTxBatch; result: HandleAccountInputResult }> = [];
    for (const { hashlock, reason } of failures) {
      if (terminatedHashlocks.has(hashlock)) continue;
      const followup = failedProposalHtlcFollowup(batch.entityState, { hashlock, reason });
      if (followup.kind !== 'forwarded') continue;
      const targetId = normalizeEntityRef(followup.accountId);
      const cpBoard = certifiedBoardFor(this.#env, batch.entityState, targetId);
      const admitted = await coordinator.prepareAccountFrames({
        frameId, ...outboundFrameClock(batch),
        ...(localBoardAuthority ? { localBoardAuthority } : {}),
        envelopeUpdates: [],
        txs: [{ accountId: targetId, txs: followup.input.txs, ...(cpBoard ? { counterpartyBoardAuthority: cpBoard } : {}) }],
        proposals: [],
      });
      this.#recordPhase('proposal', admitted);
      materializeOutboundAccounts(batch, admitted.postAccounts ?? []);
      for (const row of admitted.postAccounts ?? []) postAccounts.set(row.accountId, row);
      const admEffect = admitted.effects[0];
      if (admEffect?.phase !== 'outbound-enqueue' || admEffect.accountId !== targetId
        || !admEffect.result.ok || admEffect.result.admittedAccountTxCount !== 1) {
        throw new Error(`TS_ACCOUNT_WORKER_PROVIDER_GENERATED_ADMISSION:seq:${targetId}`);
      }
      admittedRows.push({ accountId: targetId, input: followup.input, result: admEffect.result });
      scheduleAccount(targetId);
      terminatedHashlocks.add(hashlock);
    }
    return admittedRows;
  }

  async #executeSequentialCanonicalOutbound(
    batch: AccountAuthorityEntityBatchOutbound,
    coordinator: TsAccountWorkerCoordinator,
    frameId: string,
    localBoardAuthority: TsAccountWorkerCertifiedBoard | undefined,
    txs: ReturnType<typeof outboundAdmissions>,
    extraCertifiedBoards: readonly TsAccountWorkerCertifiedBoard[],
    baseRoot: string,
  ) {
    await coordinator.rollbackOutboundToPostStage2(frameId);
    const postAccounts = new Map<string, TsAccountWorkerPostAccount>();
    let lastResult: TsAccountWorkerBatchResult | undefined;
    if (txs.length > 0 || batch.envelopeUpdates.length > 0) {
      const admitted = await coordinator.prepareAccountFrames({
        frameId, ...outboundFrameClock(batch),
        ...(localBoardAuthority ? { localBoardAuthority } : {}),
        ...(extraCertifiedBoards.length > 0 ? { extraCertifiedBoards } : {}),
        envelopeUpdates: batch.envelopeUpdates, txs, proposals: [],
      });
      this.#recordPhase('proposal', admitted);
      verifyOutboundAdmissionEffects(batch, admitted.effects);
      materializeOutboundAccounts(batch, admitted.postAccounts ?? []);
      for (const row of admitted.postAccounts ?? []) postAccounts.set(row.accountId, row);
      lastResult = admitted;
    }
    const worklist = createCanonicalAccountWorklist(new Map(
      batch.proposals.map(row => [normalizeEntityRef(row.account.proofHeader.toEntity), Boolean(row.force)] as const),
    ));
    const proposals: Array<{ accountId: string; result: ProposeAccountFrameResult; selectedMempoolTxs?: readonly AccountTx[] }> = [];
    const generatedAdmissions: Array<{ accountId: string; input: AccountTxBatch; result: HandleAccountInputResult }> = [];
    const deferredWave1AccountIds: string[] = [];
    const terminatedHashlocks = new Set<string>();
    while (true) {
      const work = worklist.take();
      if (!work) break;
      const requests = selectWorkerProposals(this.#env, batch, [work.accountId]);
      if (requests.length === 0) {
        if (!work.force) {
          worklist.unschedule(work.accountId);
          deferredWave1AccountIds.push(work.accountId);
        }
        continue;
      }
      const step = await coordinator.prepareAccountFrames({
        frameId, ...outboundFrameClock(batch),
        ...(localBoardAuthority ? { localBoardAuthority } : {}),
        ...(extraCertifiedBoards.length > 0 ? { extraCertifiedBoards } : {}),
        envelopeUpdates: [], txs: [], proposals: requests,
      });
      this.#recordPhase('proposal', step);
      materializeOutboundAccounts(batch, step.postAccounts ?? []);
      for (const row of step.postAccounts ?? []) postAccounts.set(row.accountId, row);
      lastResult = step;
      const effect = step.effects[0];
      if (!effect) continue;
      if (effect.phase !== 'outbound-proposal' || effect.accountId !== work.accountId) {
        throw new Error(`TS_ACCOUNT_WORKER_PROVIDER_SEQ_PROPOSAL_ORDER:${work.accountId}`);
      }
      const request = requests[0]!;
      proposals.push({ accountId: effect.accountId, result: effect.result,
        ...(request.selectedMempoolTxs === undefined ? {} : { selectedMempoolTxs: request.selectedMempoolTxs }) });
      generatedAdmissions.push(...await this.#admitAndFollowUpFailures(
        batch, coordinator, frameId, localBoardAuthority, effect, terminatedHashlocks,
        accountId => { worklist.add(accountId); }, postAccounts,
      ));
    }
    await coordinator.finishAccountFrames({
      frameId, ...outboundFrameClock(batch),
      ...(localBoardAuthority ? { localBoardAuthority } : {}),
      envelopeUpdates: [], txs: [], proposals: [],
    });
    const finalRoot = coordinator.accountsRoot;
    assertAccountRootMatch({
      frameId, workers: this.#workerCount, entityTxTypes: batch.unsupportedEntityTxTypes,
      baseRoot, prepare: lastResult ?? { accountsRoot: finalRoot, effects: [], skippedProposals: [], changedSubroots: [], workers: [], ipc: { requestBytes: 0, responseBytes: 0 }, timings: { encodeMs: 0, decodeMs: 0, foldMs: 0, dispatchMs: 0, joinMs: 0 } },
      continuation: undefined, continuationTxAccountIds: generatedAdmissions.map(row => row.accountId),
      continuationProposalAccountIds: [], applied: postAccounts, accounts: batch.entityState.accounts,
      finalRoot, entityRoot: batch.entityState.accounts.rootHash(),
    });
    return {
      proposals,
      generatedAdmissions,
      ...(deferredWave1AccountIds.length > 0 ? { deferredWave1AccountIds } : {}),
    };
  }

  async #prepareOutboundProposals(
    batch: AccountAuthorityEntityBatchOutbound,
    coordinator: TsAccountWorkerCoordinator,
    frameId: string,
    localBoardAuthority: TsAccountWorkerCertifiedBoard | undefined,
    txs: ReturnType<typeof outboundAdmissions>,
    extraCertifiedBoards: readonly TsAccountWorkerCertifiedBoard[] = [],
  ) {
    const crossJSelection = batchNeedsCrossJOpeningSelection(batch, txs);
    // Without any cross-market leg in the batch or proposal mempools,
    // `selectCrossJOpeningAccountProposalTxs` is guaranteed to return undefined,
    // so outbound enqueue and proposal run in one canonical worker pass.
    let admitted: TsAccountWorkerBatchResult | undefined;
    let proposalRequests: ReturnType<typeof selectWorkerProposals>;
    let result: TsAccountWorkerBatchResult;
    if (crossJSelection) {
      admitted = txs.length > 0 || batch.envelopeUpdates.length > 0
        ? await coordinator.prepareAccountFrames({
            frameId,
            ...outboundFrameClock(batch),
            ...(localBoardAuthority ? { localBoardAuthority } : {}),
            ...(extraCertifiedBoards.length > 0 ? { extraCertifiedBoards } : {}),
            envelopeUpdates: batch.envelopeUpdates,
            txs,
            proposals: [],
          })
        : undefined;
      if (admitted) this.#recordPhase('proposal', admitted);
      verifyOutboundAdmissionEffects(batch, admitted?.effects ?? []);
      materializeOutboundAccounts(batch, admitted?.postAccounts ?? []);
      proposalRequests = selectWorkerProposals(this.#env, batch,
        batch.proposals.map(request => normalizeEntityRef(request.account.proofHeader.toEntity)));
      result = await coordinator.prepareAccountFrames({
        frameId,
        ...outboundFrameClock(batch),
        ...(localBoardAuthority ? { localBoardAuthority } : {}),
        ...(extraCertifiedBoards.length > 0 ? { extraCertifiedBoards } : {}),
        envelopeUpdates: [],
        txs: [],
        proposals: proposalRequests,
      });
    } else {
      proposalRequests = selectPlainWorkerProposals(this.#env, batch);
      result = await coordinator.prepareAccountFrames({
        frameId,
        ...outboundFrameClock(batch),
        ...(localBoardAuthority ? { localBoardAuthority } : {}),
        ...(extraCertifiedBoards.length > 0 ? { extraCertifiedBoards } : {}),
        envelopeUpdates: batch.envelopeUpdates,
        txs,
        proposals: proposalRequests,
      });
      verifyOutboundAdmissionEffects(
        batch,
        result.effects.filter(effect => effect.phase === 'outbound-enqueue'),
      );
    }
    // Capture waiting-cohort metadata after outbound admissions materialize (for
    // crossJSelection) and before Wave 1 proposals mutate batch.entityState.accounts.
    const wave1ById = selectWave1Meta(this.#env, batch);
    this.#recordPhase('proposal', result);
    const proposalOrderOffset = crossJSelection ? 0 : txs.length;
    const proposalEffects = crossJSelection
      ? result.effects
      : result.effects.filter(effect => effect.phase === 'outbound-proposal');
    const preparedProposals = proposalEffects.map(effect => {
      const request = proposalRequests[effect.order - proposalOrderOffset];
      const accountId = request?.accountId;
      if (request === undefined || accountId === undefined
        || effect.phase !== 'outbound-proposal' || effect.accountId !== accountId) {
        throw new Error(`TS_ACCOUNT_WORKER_PROVIDER_PROPOSAL_ORDER:${effect.order}:${accountId ?? 'missing'}`);
      }
      return { accountId, result: effect.result,
        ...(request.selectedMempoolTxs === undefined ? {} : { selectedMempoolTxs: request.selectedMempoolTxs }) };
    });
    return { admitted, result, preparedProposals, wave1ById };
  }

  async #executeOutbound(batch: AccountAuthorityEntityBatchOutbound) {
    const ownerEntityId = normalizeEntityRef(batch.ownerEntityId);
    const ownerReplicaKey = entityReplicaKey(ownerEntityId, batch.ownerSignerId);
    const coordinator = await this.#coordinators.get(ownerReplicaKey);
    if (coordinator === undefined) {
      throw new Error(`TS_ACCOUNT_WORKER_PROVIDER_COORDINATOR_MISSING:${ownerReplicaKey}`);
    }
    const frameId = occurrenceFrameId(ownerEntityId, batch.ownerSignerId, batch.occurrence);
    const localBoardAuthority = certifiedBoardFor(this.#env, batch.entityState, ownerEntityId);
    const txs = outboundAdmissions(this.#env, batch);
    const extraCertifiedBoards = collectExtraCertifiedBoards(
      this.#env,
      batch.entityState,
      [
        batch.admissions.map(row => row.input),
        batch.proposals.map(row => ({
          mempool: row.account.mempool,
          currentFrame: row.account.currentFrame,
          pendingFrame: row.account.pendingFrame,
        })),
      ],
    );
    const baseRoot = coordinator.accountsRoot;
    const { admitted, result, preparedProposals, wave1ById } = await this.#prepareOutboundProposals(
      batch, coordinator, frameId, localBoardAuthority, txs, extraCertifiedBoards,
    );
    const generated = failedProposalContinuationRows(batch.entityState, preparedProposals);
    if (hasForwardWave1Edge(wave1ById, generated)) {
      return this.#executeSequentialCanonicalOutbound(
        batch, coordinator, frameId, localBoardAuthority, txs, extraCertifiedBoards, baseRoot,
      );
    }
    materializeOutboundAccounts(batch, result.postAccounts ?? []);
    const {
      continuationProposalIds,
      deferredWave1AccountIds,
      continuationAdmitted,
      generatedAdmissions,
      continuation,
      continuationProposals,
    } = await this.#continueFailedProposals(
      batch, coordinator, frameId, localBoardAuthority, wave1ById, preparedProposals, generated,
    );
    const postAccounts = new Map<string, TsAccountWorkerPostAccount>();
    for (const row of admitted?.postAccounts ?? []) postAccounts.set(row.accountId, row);
    for (const row of result.postAccounts ?? []) postAccounts.set(row.accountId, row);
    for (const row of continuationAdmitted?.postAccounts ?? []) postAccounts.set(row.accountId, row);
    for (const row of continuation?.postAccounts ?? []) postAccounts.set(row.accountId, row);
    const finalRoot = continuation?.accountsRoot ?? continuationAdmitted?.accountsRoot ?? result.accountsRoot;
    if (finalRoot === undefined) {
      throw new Error('TS_ACCOUNT_WORKER_PROVIDER_FINAL_ROOT_MISSING');
    }
    // Halting on the bare hash pair costs a whole reproduction run to learn
    // which Account moved, so the assertion carries its own evidence.
    assertAccountRootMatch({
      frameId,
      workers: this.#workerCount,
      entityTxTypes: batch.unsupportedEntityTxTypes,
      baseRoot,
      prepare: result,
      continuation,
      continuationTxAccountIds: generated.map(row => row.accountId),
      continuationProposalAccountIds: continuationProposalIds,
      applied: postAccounts,
      accounts: batch.entityState.accounts,
      finalRoot,
      entityRoot: batch.entityState.accounts.rootHash(),
    });
    return {
      proposals: mergeOutboundProposalWaves(preparedProposals, continuationProposals),
      generatedAdmissions,
      ...(deferredWave1AccountIds.length > 0 ? { deferredWave1AccountIds } : {}),
    };
  }

  async close(): Promise<void> {
    const coordinators = await Promise.all(this.#coordinators.values());
    for (const coordinator of coordinators) coordinator.close();
    this.#coordinators.clear();
  }

  async telemetry(): Promise<TsAccountWorkerTelemetry> {
    const coordinators = await Promise.all(this.#coordinators.values());
    const initialization = coordinators.map(coordinator => coordinator.initialization);
    const waveWallMs = this.#phases.inbound.waveWallMs + this.#phases.proposal.waveWallMs;
    const perWorker = [...this.#workers].sort(([left], [right]) => left - right)
      .map(([workerIndex, totals]) => ({
        workerIndex,
        ...totals,
        utilization: waveWallMs === 0 ? 0 : totals.workMs / waveWallMs,
      }));
    return {
      workers: this.#workerCount,
      initializedAccounts: initialization.reduce((sum, row) => sum + row.accounts, 0),
      logicalShards: initialization[0]?.logicalShards ?? 4096,
      initializationRequestBytes: initialization.reduce((sum, row) => sum + row.requestBytes, 0),
      initializationResponseBytes: initialization.reduce((sum, row) => sum + row.responseBytes, 0),
      phases: {
        inbound: { ...this.#phases.inbound },
        proposal: { ...this.#phases.proposal },
      },
      perWorker,
      rowsPerShard: [...this.#rowsPerShard].sort(([left], [right]) => left - right),
      touchedShards: this.#rowsPerShard.size,
      utilization: waveWallMs === 0
        ? 0
        : perWorker.reduce((sum, row) => sum + row.workMs, 0) / (this.#workerCount * waveWallMs),
      workerOperations: Object.fromEntries(Object.entries(this.#workerOperations)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([name, counter]) => [name, { ...counter }])),
    };
  }
}

export { canonicalTsAccountWorkerCount } from './coordinator/pool';

/** Install the sole TypeScript H1 Account executor before its first frame. */
export const installTsAccountWorkerAuthority = (env: RuntimeReplica): void => {
  assertTypeScriptAccountExecution();
  const processValue = Reflect.get(globalThis, 'process') as { env?: Record<string, string | undefined> } | undefined;
  if (env.accountAuthorityExecutionMode !== undefined) return;
  // Sovereign user Runtime hosts already shard whole Runtime instances across
  // OS workers. Spawning another Account worker pool per Runtime multiplies a
  // 1,000-user HLT into thousands of threads without adding Account-level
  // parallelism. Zero explicitly selects the canonical inline TS transition;
  // the MM spawner defaults to it. Hub processes multiplex every owner
  // replica over the one process-wide Account worker pool.
  if (processValue?.env?.['XLN_TS_ACCOUNT_WORKERS'] === '0') {
    if (processValue.env?.['XLN_HUB_NAME']?.toUpperCase() === 'H1') {
      throw new Error('TS_H1_BOOK_WORKER_PROVIDER_REQUIRED');
    }
    return;
  }
  const authority = new TsAccountWorkerAuthority(env, tsAccountWorkerPoolSize());
  env.accountAuthorityExecutionMode = 'cutover';
  env.accountAuthorityEntityStageProvider = authority.provider;
  startTsAccountWorkerPool();
};
