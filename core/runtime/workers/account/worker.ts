/** Bun Worker entry for the resident TypeScript Account-shard prototype. */

import { applyAccountInput, proposeAccountFrame } from '../../../account/consensus';
import { rejectAccountInput } from '../../../account/consensus/result';
import { AccountInputEvidenceError } from '../../../account/input/input-rejection';
import { AccountTxAdmissionError } from '../../../account/tx/admission-policy';
import { FailureDispositionError, StorageFailureError } from '../../../protocol/errors/failure-taxonomy';
import { applyAccountEnvelopeUpdate } from '../../../account/envelope/entity-update';
import type { AccountConsensusContext } from '../../../account/consensus/context';
import type { HandleAccountInputResult } from '../../../account/consensus/types';
import { forkAccountReplicaShell } from '../../../account/state/account-replica-shell';
import type { AccountReplica } from '../../../types/account';
import { getPerfMs } from '../../../support/time';
import { diffOpCounters, snapshotOpCounters } from '../../../support/performance/op-counters';
import { safeStringify } from '../../../protocol/serialization';
import { TsAccountWorkerTransferDecoder, TsAccountWorkerTransferEncoder } from './codec';
import { tsAccountLogicalShard } from './sharding';
import { decodeWorkerInitPayload, decodeWorkerPhasePayload } from './worker-boundary';
import {
  collectWorkerPostAccounts,
  projectWorkerPostAccounts,
  computeWorkerShardCommitment,
  createWorkerConsensusContext,
  initializeWorkerState,
  installWorkerCommittedHankos,
  hydrateWorkerGenesisAccount,
  prepareWorkerAttempt,
  workerHeapUsedBytes,
  type TsAccountWorkerState,
} from './worker-state';
import { processBookSlots } from './worker-books';
import type {
  TsAccountWorkerEffect,
  TsAccountWorkerFatalMeta,
  TsAccountWorkerInboundPayload,
  TsAccountWorkerOutboundPayload,
  TsAccountWorkerPhaseResult,
  TsAccountWorkerPhasePayload,
  TsAccountWorkerRequestEnvelope,
  TsAccountWorkerResponseEnvelope,
  TsAccountWorkerSubroot,
} from './protocol';
import { accountHasProposableMempool } from '../../../entity/consensus/account/mempool-eligibility';

type WorkerScope = {
  postMessage(value: unknown, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<TsAccountWorkerRequestEnvelope>) => void) | null;
};

type WorkspaceAccountCheckpoint = Readonly<{
  accountId: string;
  hadWorking: boolean;
  hadTouched: boolean;
  priorAccount?: AccountReplica;
}>;

type PhaseWorkspace = Readonly<{
  working: Map<string, AccountReplica>;
  touched: Set<string>;
  forRead(accountId: string): AccountReplica;
  forWrite(accountId: string): AccountReplica;
  capture(accountId: string): WorkspaceAccountCheckpoint;
  restore(checkpoint: WorkspaceAccountCheckpoint): void;
}>;

/**
 * One owner replica's logical worker on this shared thread. State and the
 * sequential codec pair are per resident, so co-residents never share
 * Accounts, J-claim nodes, candidates or codec structure history.
 */
type Resident = {
  state: TsAccountWorkerState | null;
  readonly requestDecoder: TsAccountWorkerTransferDecoder;
  readonly responseEncoder: TsAccountWorkerTransferEncoder;
};

const scope: WorkerScope = self;
const residents = new Map<number, Resident>();
let mailbox: Promise<void> = Promise.resolve();
let closed = false;

type ThreadCpuUsage = Readonly<{ user: number; system: number }>;
type ThreadCpuProcess = Readonly<{
  threadCpuUsage(previous?: ThreadCpuUsage): ThreadCpuUsage;
}>;

const readThreadCpuUsage = (previous?: ThreadCpuUsage): ThreadCpuUsage => {
  const candidate = Reflect.get(globalThis, 'process') as Partial<ThreadCpuProcess> | undefined;
  if (!candidate || typeof candidate.threadCpuUsage !== 'function') {
    return { user: 0, system: 0 };
  }
  return candidate.threadCpuUsage(previous);
};

const createWorkspace = (
  worker: TsAccountWorkerState,
  initialAccounts: ReadonlyMap<string, Record<string, unknown>> = new Map(),
): PhaseWorkspace => {
  const working = new Map<string, AccountReplica>();
  const touched = new Set<string>();
  return {
    working,
    touched,
    forRead(accountId): AccountReplica {
      return working.get(accountId)
        ?? worker.accounts.get(accountId)
        ?? (() => { throw new Error(`TS_ACCOUNT_WORKER_ACCOUNT_MISSING:${accountId}`); })();
    },
    forWrite(accountId): AccountReplica {
      const existing = working.get(accountId);
      if (existing) return existing;
      const initial = initialAccounts.get(accountId);
      const committed = worker.accounts.get(accountId)
        ?? (initial !== undefined
          ? hydrateWorkerGenesisAccount(worker, accountId, initial)
          : undefined);
      if (!committed) throw new Error(`TS_ACCOUNT_WORKER_ACCOUNT_MISSING:${accountId}`);
      const fork = forkAccountReplicaShell(committed);
      working.set(accountId, fork);
      touched.add(accountId);
      return fork;
    },
    capture(accountId): WorkspaceAccountCheckpoint {
      const existing = working.get(accountId);
      return {
        accountId,
        hadWorking: existing !== undefined,
        hadTouched: touched.has(accountId),
        ...(existing ? { priorAccount: forkAccountReplicaShell(existing) } : {}),
      };
    },
    restore(checkpoint): void {
      if (checkpoint.hadWorking && checkpoint.priorAccount) {
        working.set(checkpoint.accountId, checkpoint.priorAccount);
      } else {
        working.delete(checkpoint.accountId);
      }
      if (!checkpoint.hadTouched) {
        touched.delete(checkpoint.accountId);
      }
    },
  };
};

const assertIncreasingOrders = (rows: readonly Readonly<{ order: number }>[], label: string): void => {
  let previous = -1;
  for (const row of rows) {
    if (!Number.isSafeInteger(row.order) || row.order <= previous) {
      throw new Error(`${label}:${previous}:${row.order}`);
    }
    previous = row.order;
  }
};

const phaseCertifiedBoards = (
  input: TsAccountWorkerPhasePayload,
): ReadonlyMap<string, NonNullable<typeof input.localBoardAuthority>> => {
  const boards = new Map<string, NonNullable<typeof input.localBoardAuthority>>();
  const add = (board: typeof input.localBoardAuthority): void => {
    if (!board) return;
    const previous = boards.get(board.entityId);
    if (previous && safeStringify(previous) !== safeStringify(board)) {
      throw new Error(`TS_ACCOUNT_WORKER_CERTIFIED_BOARD_CONFLICT:${board.entityId}`);
    }
    boards.set(board.entityId, board);
  };
  add(input.localBoardAuthority);
  const rows = input.phase === 'inbound'
    ? input.inputs
    : [...input.txs, ...input.proposals];
  for (const row of rows) add(row.counterpartyBoardAuthority);
  for (const board of input.extraCertifiedBoards ?? []) add(board);
  return boards;
};

const applyInbound = async (
  worker: TsAccountWorkerState,
  input: TsAccountWorkerInboundPayload,
  workspace: PhaseWorkspace,
  certifiedBoards: ReturnType<typeof phaseCertifiedBoards>,
): Promise<TsAccountWorkerEffect[]> => {
  const context = createWorkerConsensusContext(
    worker,
    input.entityTimestamp,
    input.finalizedJHeight,
    certifiedBoards,
    input.creditorPolicySnapshot,
  );
  assertIncreasingOrders(input.inputs, 'TS_ACCOUNT_WORKER_INBOUND_ORDER');
  // Capture each Account's committed and cached-ACK heights at the start of this
  // Entity frame so unsigned ACKs minted inside the frame are recognized cleanly.
  const frameStartHeightByAccount = new Map<string, number>();
  const frameStartLastAckHeightByAccount = new Map<string, number>();
  const effects: TsAccountWorkerEffect[] = [];
  for (const item of input.inputs) {
    const checkpoint = workspace.capture(item.accountId);
    const isGenesisAccount = !checkpoint.hadWorking && !worker.accounts.has(item.accountId);
    const account = workspace.forWrite(item.accountId);
    let entityFrameStartAccountHeight = frameStartHeightByAccount.get(item.accountId);
    let entityFrameStartLastAckHeight = frameStartLastAckHeightByAccount.get(item.accountId);
    if (entityFrameStartAccountHeight === undefined) {
      entityFrameStartAccountHeight = account.currentHeight;
      frameStartHeightByAccount.set(item.accountId, entityFrameStartAccountHeight);
    }
    if (entityFrameStartLastAckHeight === undefined) {
      entityFrameStartLastAckHeight = account.lastOutboundAckFrame?.height ?? 0;
      frameStartLastAckHeightByAccount.set(item.accountId, entityFrameStartLastAckHeight);
    }
    let result: HandleAccountInputResult;
    try {
      result = await applyAccountInput(context, account, item.input, {
        entityTimestamp: input.entityTimestamp,
        finalizedJHeight: input.finalizedJHeight,
        owningEntityIsHub: input.owningEntityIsHub,
        entityFrameStartAccountHeight,
        entityFrameStartLastAckHeight,
        ...(input.chainId !== undefined ? { chainId: input.chainId } : {}),
        ...(item.refusalReason === undefined ? {} : { refusalReason: item.refusalReason }),
        verifyHanko: context.verifyHanko,
        ...(item.counterpartyBoardAuthority
          ? {
              counterpartyCertifiedBoard: {
                boardHash: item.counterpartyBoardAuthority.boardHash,
                boardEpoch: item.counterpartyBoardAuthority.boardEpoch,
              },
            }
          : {}),
      });
    } catch (error) {
      const isTypedReject =
        (error instanceof FailureDispositionError && error.disposition === 'reject')
        || error instanceof AccountInputEvidenceError
        || error instanceof AccountTxAdmissionError;
      if (!isTypedReject) throw error;
      workspace.restore(checkpoint);
      const message = error instanceof Error ? error.message : String(error);
      const code = error instanceof AccountInputEvidenceError
        ? error.code
        : 'ACCOUNT_INPUT_FRAME_STRUCTURE_INVALID';
      result = rejectAccountInput(code, message, []);
    }
    if (
      isGenesisAccount
      && !result.ok
      && result.disposition === 'rejected'
      && (result.committedFrames?.length ?? 0) === 0
      && !result.pendingFrameWithdrawn
    ) {
      workspace.restore(checkpoint);
    }
    effects.push({ phase: 'inbound', order: item.order, accountId: item.accountId, result });
  }
  return effects;
};

const applyOutboundTxs = async (
  context: AccountConsensusContext,
  input: TsAccountWorkerOutboundPayload,
  workspace: PhaseWorkspace,
): Promise<TsAccountWorkerEffect[]> => {
  const effects: TsAccountWorkerEffect[] = [];
  assertIncreasingOrders(input.txs, 'TS_ACCOUNT_WORKER_OUTBOUND_TX_ORDER');
  for (const item of input.txs) {
    const result: HandleAccountInputResult = await applyAccountInput(
      context,
      workspace.forWrite(item.accountId),
      { kind: 'enqueue', txs: [...item.txs] },
    );
    effects.push({ phase: 'outbound-enqueue', order: item.order, accountId: item.accountId, result });
  }
  return effects;
};

const applyOutboundEnvelopeUpdates = (
  input: TsAccountWorkerOutboundPayload,
  workspace: PhaseWorkspace,
): void => {
  for (const item of input.envelopeUpdates) {
    applyAccountEnvelopeUpdate(workspace.forWrite(item.accountId), item.update);
  }
};

const applyOutboundStage = async (
  context: AccountConsensusContext,
  input: TsAccountWorkerOutboundPayload,
  workspace: PhaseWorkspace,
): Promise<TsAccountWorkerEffect[]> => {
  const hasCausalOrder =
    input.envelopeUpdates.some(item => item.causalOrder !== undefined)
    || input.txs.some(item => item.causalOrder !== undefined);
  if (!hasCausalOrder) {
    applyOutboundEnvelopeUpdates(input, workspace);
    return applyOutboundTxs(context, input, workspace);
  }
  assertIncreasingOrders(input.txs, 'TS_ACCOUNT_WORKER_OUTBOUND_TX_ORDER');
  type Step =
    | Readonly<{ kind: 'envelope'; sortKey: number; seq: number; item: TsAccountWorkerOutboundPayload['envelopeUpdates'][number] }>
    | Readonly<{ kind: 'tx'; sortKey: number; seq: number; txIndex: number; item: TsAccountWorkerOutboundPayload['txs'][number] }>;
  const allCausalOrder =
    input.envelopeUpdates.every(item => item.causalOrder !== undefined)
    && input.txs.every(item => item.causalOrder !== undefined);
  if (hasCausalOrder && !allCausalOrder) {
    throw new Error('TS_ACCOUNT_WORKER_OUTBOUND_CAUSAL_ORDER_PARTIAL');
  }
  const steps: Step[] = [
    ...input.envelopeUpdates.map((item, seq) => ({
      kind: 'envelope' as const,
      sortKey: item.causalOrder as number,
      seq,
      item,
    })),
    ...input.txs.map((item, txIndex) => ({
      kind: 'tx' as const,
      sortKey: item.causalOrder as number,
      seq: input.envelopeUpdates.length + txIndex,
      txIndex,
      item,
    })),
  ];
  steps.sort((left, right) => left.sortKey - right.sortKey || left.seq - right.seq);
  const effects: Array<TsAccountWorkerEffect | undefined> = Array.from({ length: input.txs.length });
  for (const step of steps) {
    if (step.kind === 'envelope') {
      applyAccountEnvelopeUpdate(workspace.forWrite(step.item.accountId), step.item.update);
    } else {
      const result: HandleAccountInputResult = await applyAccountInput(
        context,
        workspace.forWrite(step.item.accountId),
        { kind: 'enqueue', txs: [...step.item.txs] },
      );
      effects[step.txIndex] = {
        phase: 'outbound-enqueue',
        order: step.item.order,
        accountId: step.item.accountId,
        result,
      };
    }
  }
  return effects.filter((effect): effect is TsAccountWorkerEffect => effect !== undefined);
};

const applyOutboundProposals = async (
  context: AccountConsensusContext,
  input: TsAccountWorkerOutboundPayload,
  workspace: PhaseWorkspace,
): Promise<Readonly<{
  effects: TsAccountWorkerEffect[];
  skippedProposals: Array<Readonly<{ order: number; accountId: string }>>;
}>> => {
  const effects: TsAccountWorkerEffect[] = [];
  const skippedProposals: Array<Readonly<{ order: number; accountId: string }>> = [];
  assertIncreasingOrders(input.proposals, 'TS_ACCOUNT_WORKER_OUTBOUND_PROPOSAL_ORDER');
  for (const item of input.proposals) {
    if (!accountHasProposableMempool(workspace.forRead(item.accountId))) {
      skippedProposals.push({ order: item.order, accountId: item.accountId });
      continue;
    }
    const result = await proposeAccountFrame(
      context,
      workspace.forWrite(item.accountId),
      input.timestamp,
      input.jHeight,
      item.selectedMempoolPositions?.map(position => {
        const tx = workspace.forRead(item.accountId).mempool[position];
        if (tx === undefined) throw new Error(`TS_ACCOUNT_WORKER_PROPOSAL_SELECTION_POSITION:${item.accountId}:${position}`);
        return tx;
      }),
    );
    effects.push({ phase: 'outbound-proposal', order: item.order, accountId: item.accountId, result });
  }
  return { effects, skippedProposals };
};

const publishWorkspace = (
  worker: TsAccountWorkerState,
  workspace: PhaseWorkspace,
  needShardRoot: boolean,
): TsAccountWorkerSubroot[] => {
  const mutations: Array<Readonly<{ kind: 'put'; key: string; value: AccountReplica }>> = [];
  for (const accountId of [...workspace.touched].sort()) {
    const account = workspace.working.get(accountId);
    if (account === undefined) {
      throw new Error(`TS_ACCOUNT_WORKER_TOUCHED_ACCOUNT_MISSING:${accountId}`);
    }
    mutations.push({ kind: 'put', key: accountId, value: account });
    worker.frameTouchedAccountIds.add(accountId);
  }
  worker.accounts = worker.accounts.foldDirty(mutations);
  if (!needShardRoot) return [];
  // Inbound deliberately defers sealing. The final Account visit therefore
  // seals the union of every Account touched anywhere in this Entity frame,
  // including shards with no Stage-3 transaction or proposal of their own.
  return [...new Set([...worker.frameTouchedAccountIds].map(tsAccountLogicalShard))]
    .sort((left, right) => left - right)
    .map(shardId => computeWorkerShardCommitment(worker, shardId));
};

const phaseShardOperationCounts = (input: TsAccountWorkerPhasePayload): Map<number, number> => {
  const shardRows = new Map<number, number>();
  const operationAccountIds = input.phase === 'inbound'
    ? input.inputs.map(row => row.accountId)
    : [...input.txs.map(row => row.accountId), ...input.proposals.map(row => row.accountId)];
  if (input.phase === 'outbound') {
    operationAccountIds.unshift(...input.envelopeUpdates.map(row => row.accountId));
  }
  for (const accountId of operationAccountIds) {
    const shardId = tsAccountLogicalShard(accountId);
    shardRows.set(shardId, (shardRows.get(shardId) ?? 0) + 1);
  }
  return shardRows;
};

const applyOutboundBaseTransition = (
  worker: TsAccountWorkerState,
  input: TsAccountWorkerOutboundPayload,
): void => {
  if (input.prepareAttempt) prepareWorkerAttempt(worker, false);
  if (input.restoreOutboundBase) {
    if (worker.outboundBaseAccounts === null) {
      throw new Error(`TS_ACCOUNT_WORKER_RESTORE_OUTBOUND_BASE_MISSING:${worker.workerIndex}`);
    }
    worker.accounts = worker.outboundBaseAccounts;
    worker.frameTouchedAccountIds.clear();
    for (const accountId of worker.outboundBaseTouchedAccountIds) {
      worker.frameTouchedAccountIds.add(accountId);
    }
  }
  if (input.captureOutboundBase) {
    worker.outboundBaseAccounts = worker.accounts;
    worker.outboundBaseTouchedAccountIds = new Set(worker.frameTouchedAccountIds);
  }
};

const isPureOutboundRestore = (input: TsAccountWorkerPhasePayload): boolean =>
  input.phase === 'outbound'
  && input.restoreOutboundBase === true
  && !input.needShardRoot
  && input.envelopeUpdates.length === 0
  && input.txs.length === 0
  && input.proposals.length === 0;

const collectPhaseInitialAccounts = (
  input: TsAccountWorkerPhasePayload,
): Map<string, Record<string, unknown>> =>
  input.phase === 'inbound'
    ? new Map(input.inputs.flatMap(row => row.initialAccount === undefined
      ? []
      : [[row.accountId, row.initialAccount] as const]))
    : new Map([
        ...input.envelopeUpdates.flatMap(row => row.initialAccount === undefined
          ? []
          : [[row.accountId, row.initialAccount] as const]),
        ...input.txs.flatMap(row => row.initialAccount === undefined
          ? []
          : [[row.accountId, row.initialAccount] as const]),
      ]);

const processPhase = async (worker: TsAccountWorkerState, value: unknown): Promise<TsAccountWorkerPhaseResult> => {
  const input = decodeWorkerPhasePayload(worker, value);
  const startedAt = getPerfMs();
  const operationsBefore = snapshotOpCounters();
  const cpuStartedAt = readThreadCpuUsage();
  const workspace = createWorkspace(worker, collectPhaseInitialAccounts(input));
  const certifiedBoards = phaseCertifiedBoards(input);
  let transitionUs = 0;
  let proposalUs = 0;
  let effects: TsAccountWorkerEffect[];
  let skippedProposals: Array<Readonly<{ order: number; accountId: string }>> = [];
  if (input.phase === 'inbound') {
    prepareWorkerAttempt(worker, input.restorePrevious);
    const transitionStartedAt = getPerfMs();
    effects = await applyInbound(worker, input, workspace, certifiedBoards);
    transitionUs = Math.round((getPerfMs() - transitionStartedAt) * 1_000);
  } else {
    applyOutboundBaseTransition(worker, input);
    const outboundContext = createWorkerConsensusContext(
      worker, input.timestamp, input.jHeight, certifiedBoards, input.creditorPolicySnapshot,
    );
    const transitionStartedAt = getPerfMs();
    const admissions = await applyOutboundStage(outboundContext, input, workspace);
    transitionUs = Math.round((getPerfMs() - transitionStartedAt) * 1_000);
    const proposalStartedAt = getPerfMs();
    const proposals = await applyOutboundProposals(outboundContext, input, workspace);
    proposalUs = Math.round((getPerfMs() - proposalStartedAt) * 1_000);
    effects = [...admissions, ...proposals.effects];
    skippedProposals = proposals.skippedProposals;
  }
  // Publish only after this worker completed every canonical transition. If a
  // sibling fails, the coordinator becomes permanently fatal and kills all isolates.
  const rootStartedAt = getPerfMs();
  const subroots = publishWorkspace(worker, workspace, input.needShardRoot);
  const rootUs = Math.round((getPerfMs() - rootStartedAt) * 1_000);
  const materializeStartedAt = getPerfMs();
  // Stage 2 Entity followups consume the exact Account state committed by
  // Stage 1.  Returning only outbound rows left those followups reading the
  // stale coordinator-side replica even though this worker had committed the
  // inbound frame already.  Export only the worker's touched Account IDs; the
  // Account root remains unsealed until the final outbound phase.
  const postAccounts = isPureOutboundRestore(input)
    ? undefined
    : input.phase === 'inbound'
      ? projectWorkerPostAccounts(worker)
      : collectWorkerPostAccounts(worker);
  const materializeUs = Math.round((getPerfMs() - materializeStartedAt) * 1_000);
  const cpu = readThreadCpuUsage(cpuStartedAt);
  const shardRows = phaseShardOperationCounts(input);
  return {
    workerIndex: worker.workerIndex,
    effects,
    skippedProposals,
    subroots,
    ...(postAccounts ? { postAccounts } : {}),
    operations: effects.length + (input.phase === 'outbound' ? input.envelopeUpdates.length : 0),
    shardRows: [...shardRows].sort(([left], [right]) => left - right),
    operationsProfile: diffOpCounters(operationsBefore),
    elapsedUs: Math.round((getPerfMs() - startedAt) * 1_000),
    heapUsedBytes: workerHeapUsedBytes(),
    timings: { transitionUs, proposalUs, rootUs, materializeUs },
    threadCpuUserUs: cpu.user,
    threadCpuSystemUs: cpu.system,
  };
};

const postResult = (resident: Resident, requestId: number, result: unknown): void => {
  const startedAt = getPerfMs();
  const payload = resident.responseEncoder.encode(result);
  const encodeUs = Math.round((getPerfMs() - startedAt) * 1_000);
  const response: TsAccountWorkerResponseEnvelope = { requestId, kind: 'result', payload, encodeUs };
  scope.postMessage(response, [payload]);
};

const postFatal = (requestId: number, error: unknown): void => {
  const failure = error instanceof Error ? error : new Error(String(error));
  const failureMeta: TsAccountWorkerFatalMeta | undefined =
    error instanceof StorageFailureError
      ? { kind: 'storage', disposition: error.disposition, code: error.code }
      : error instanceof FailureDispositionError
        ? { kind: 'disposition', disposition: error.disposition, code: error.code }
        : undefined;
  const response: TsAccountWorkerResponseEnvelope = {
    requestId,
    kind: 'fatal',
    error: failure.message,
    ...(failure.stack ? { stack: failure.stack } : {}),
    ...(failureMeta ? { failure: failureMeta } : {}),
  };
  scope.postMessage(response);
  // A fatal response retires this whole thread and every co-resident; this
  // isolate never serves another request. The unhandled rejection is a second,
  // independent signal carrying the same evidence in case Bun loses the final
  // cross-thread message under contention (Bun workers have no `self.close`).
  closed = true;
  void Promise.reject(new Error(`TS_ACCOUNT_WORKER_FATAL_CLOSE:${failure.message}`));
};

const initializedState = (resident: Resident): TsAccountWorkerState => {
  if (resident.state === null) throw new Error('TS_ACCOUNT_WORKER_NOT_INITIALIZED');
  return resident.state;
};

const residentFor = (request: TsAccountWorkerRequestEnvelope): Resident => {
  const existing = residents.get(request.residentId);
  if (request.kind !== 'init') {
    if (!existing) throw new Error(`TS_ACCOUNT_WORKER_NOT_INITIALIZED:resident=${request.residentId}`);
    return existing;
  }
  if (existing) throw new Error('TS_ACCOUNT_WORKER_ALREADY_INITIALIZED');
  const created: Resident = {
    state: null,
    requestDecoder: new TsAccountWorkerTransferDecoder(),
    responseEncoder: new TsAccountWorkerTransferEncoder(),
  };
  residents.set(request.residentId, created);
  return created;
};

const handleRequest = async (request: TsAccountWorkerRequestEnvelope): Promise<void> => {
  if (request.kind === 'release') {
    if (!residents.delete(request.residentId)) {
      throw new Error(`TS_ACCOUNT_WORKER_RELEASE_UNKNOWN:resident=${request.residentId}`);
    }
    return;
  }
  const resident = residentFor(request);
  const decoded = resident.requestDecoder.decode(request.payload);
  if (request.kind === 'init') {
    const initialized = initializeWorkerState(decodeWorkerInitPayload(decoded));
    resident.state = initialized.state;
    postResult(resident, request.requestId, initialized.result);
  } else if (request.kind === 'phase') {
    postResult(resident, request.requestId, await processPhase(initializedState(resident), decoded));
  } else if (request.kind === 'books') {
    postResult(resident, request.requestId, processBookSlots(
      initializedState(resident).workerIndex,
      decoded as import('./protocol').TsBookWorkerPayload,
    ));
  } else if (request.kind === 'install_hankos') {
    postResult(resident, request.requestId, installWorkerCommittedHankos(
      initializedState(resident),
      decoded as import('./protocol').TsAccountWorkerInstallHankosPayload,
    ));
  } else {
    throw new Error(`TS_ACCOUNT_WORKER_REQUEST_UNKNOWN:${String((request as { kind: unknown }).kind)}`);
  }
};

// One request at a time in arrival order: a co-resident's await can never
// interleave with another owner's transition or its op-counter window.
scope.onmessage = event => {
  const request = event.data;
  mailbox = mailbox.then(async () => {
    if (closed) return;
    try {
      await handleRequest(request);
    } catch (error) {
      postFatal(request.requestId, error);
    }
  });
};
