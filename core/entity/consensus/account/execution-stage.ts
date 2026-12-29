import { toEntityId, toSignerId, type EntityId, type SignerId } from '../../../protocol/identity';
import { nowMicros } from '../../../support/diagnostics/perf-ring';
import { recordNestedPerfUs } from '../frame/profile';
import type {
  AccountAuthorityInputRequest,
  AccountAuthorityProposalRequest,
} from '../../../account/consensus/context';
import type {
  HandleAccountInputRejected,
  HandleAccountInputResult,
  ProposeAccountFrameResult,
} from '../../../account/consensus/types';
import type { AccountTxBatch, AccountInput, AccountReplica, AccountTx } from '../../../types/account';
import { forkAccountReplicaShell } from '../../../account/state/account-replica-shell';
import type { EntityTx } from '../../../types/entity-tx';
import type {
  AccountAuthorityFrameBeginRequest,
  AccountAuthorityFrameBooksRequest,
  AccountAuthorityCommittedHankosRequest,
  AccountAuthorityFrameOutboundRequest,
  AccountAuthorityEntityStageCapability,
  AccountAuthorityEntityStageCheckpoint,
  AccountAuthorityInboundPreState,
  EntityRuntimeContext,
} from '../../runtime-context';
import { accountInputApplied, rejectAccountInput } from '../../../account/consensus/result';
import { acceptsInboundAccountInput, isDisputeEvidenceAccountTx, staysThroughFreeze } from '../../../account/consensus/dispute/policy';
import { isHeldTrustedForward } from '../../../account/consensus/held-forward';
import { planLocalAccountTxAdmission } from '../../../account/input/local-tx-admission';
import { assertAccountMempoolAdmission } from '../../../account/input/mempool';
import { accountTxAdmissionError, assertAccountTxsAdmissible } from '../../../account/tx/admission-policy';
import { decodeAccountInput } from '../../../account/validation/input-validation';
import { getInboundAccountProposalPreRejectError, refusedAccountFrames } from '../../account/inbound-pre-reject';
import { requirePersistentAccountStateMap } from '../../../account/state/persistent-state-map';
import { inboundArrivals, type InboundArrival } from '../../account/inbound-arrivals';
import { safeStringify } from '../../../protocol/serialization';
import { countOp, OP_COUNTERS_ENABLED } from '../../../support/performance/op-counters';
import { getPerfMs } from '../../../support/time';
import type { AccountEnvelopeUpdate } from '../../../account/envelope/entity-update';
import { MalformedEntityFrameInputError, RefusedInputs } from '../../tx/processing/invariant-errors';
import { refusedAccountInput } from '../../account/refused-input';
import { FailureDispositionError, StorageFailureError } from '../../../protocol/errors/failure-taxonomy';

const inboundGenesisPolicy = (
  created: ReturnType<AccountAuthorityFrameBeginRequest['createInboundAccount']>,
): AccountAuthorityInboundGenesisPolicy => {
  const shadowPolicy = requirePersistentAccountStateMap(created.account.shadow.rebalance.policy, 'rebalanceShadowPolicy');
  return {
    expectedDomain: created.account.state.domain,
    shadowPolicyRoot: shadowPolicy.rootHash(),
    shadowPolicyRows: [...shadowPolicy.entries()],
    clauseEvaluator: created.clauseEvaluator,
    publicPinned: false,
  };
};

/** A refusal after a committed ACK keeps that ACK, so its input stays in the frame. */
const isRefusedWhole = (result: HandleAccountInputResult): result is HandleAccountInputRejected =>
  !result.ok && result.disposition === 'rejected' && (result.committedFrames?.length ?? 0) === 0 && !result.pendingFrameWithdrawn;

const countFrameApplyPhase = (name: string, startedAt: number): void => {
  if (!OP_COUNTERS_ENABLED) return;
  countOp(`entity.phase.frameApply.authority.${name}`, 0, Math.round((getPerfMs() - startedAt) * 1_000));
};

export type AccountAuthorityEntityOccurrence =
  | Readonly<{ kind: 'runtime-input'; inputIndex: number }>
  | Readonly<{ kind: 'local-event'; ordinal: number }>;

export type AccountAuthorityEntityStageProvider = Readonly<{
  /** Release this live Runtime-owned executor after frame processing has stopped. */
  close?(): Promise<void>;
  executeAccountInboundBatch(
    input: AccountAuthorityEntityBatchInbound,
  ): Promise<readonly ((request: AccountAuthorityInputRequest) => HandleAccountInputResult)[]>;
  executeAccountOutboundBatch(
    input: AccountAuthorityEntityBatchOutbound,
  ): Promise<AccountAuthorityPreparedOutbound>;
  discardEntityFrameAttempt(input: Readonly<{
    ownerEntityId: string;
    ownerSignerId: string;
    occurrence: AccountAuthorityEntityOccurrence;
  }>): Promise<void>;
  executeEntityBooksBatch(input: Readonly<{
    ownerEntityId: string;
    ownerSignerId: string;
    request: AccountAuthorityFrameBooksRequest;
  }>): Promise<void>;
  installCommittedAccountHankos?(
    input: AccountAuthorityCommittedHankosRequest & Readonly<{ ownerSignerId: string }>,
  ): Promise<void>;
  /** Drop what the workers hold of this replica. The next frame loads its Accounts again. */
  forgetAccounts?(owner: Readonly<{ entityId: string; signerId: string }>): Promise<void>;
  hasMatchingAccountsRoot?(
    ownerEntityId: string,
    ownerSignerId: string,
    expectedAccountsRoot: string,
  ): Promise<boolean>;
}>;

type AccountAuthorityPreparedOutbound = Readonly<{
  proposals: readonly Readonly<{
    accountId: string;
    result: ProposeAccountFrameResult;
    selectedMempoolTxs?: readonly AccountTx[];
  }>[];
  generatedAdmissions: readonly Readonly<{
    accountId: string;
    input: AccountTxBatch;
    result: HandleAccountInputResult;
  }>[];
  deferredWave1AccountIds?: readonly string[];
}>;

/** Entity-owned fields a peer is never allowed to choose at Account genesis. */
type AccountAuthorityInboundGenesisPolicy = Readonly<{
  expectedDomain: AccountAuthorityInputRequest['account']['state']['domain'];
  shadowPolicyRoot: string;
  shadowPolicyRows: readonly (readonly [number, unknown])[];
  clauseEvaluator: string;
  publicPinned: false;
}>;

type AccountAuthorityInboundBatchRequest = AccountAuthorityInputRequest & Readonly<{
  accountId: string;
  /** `AccountInputSecurityContext.refusalReason`, judged on the state from before the frame. */
  refusalReason?: string;
  genesisPolicy?: AccountAuthorityInboundGenesisPolicy;
}>;

type AccountAuthorityEntityParent = Readonly<{
  ownerEntityId: string;
  ownerSignerId: string;
  unsupportedEntityTxTypes: readonly EntityTx['type'][];
  occurrence: AccountAuthorityEntityOccurrence;
}>;

export type AccountAuthorityEntityBatchInbound = AccountAuthorityEntityParent & Readonly<{
  expectedAccountsRoot: string;
  entityState: AccountAuthorityFrameBeginRequest['entityState'];
  entityContext: AccountAuthorityFrameBeginRequest['entityContext'];
  requests: readonly AccountAuthorityInboundBatchRequest[];
}>;

export type AccountAuthorityEntityBatchOutbound = AccountAuthorityEntityParent & Readonly<{
  entityState: AccountAuthorityFrameOutboundRequest['entityState'];
  entityHeight: AccountAuthorityFrameOutboundRequest['entityHeight'];
  accountForWrite(accountId: string): AccountAuthorityInputRequest['account'] | undefined;
  admissions: readonly AccountAuthorityInputRequest[];
  admissionCausalOrders?: readonly number[];
  proposals: readonly AccountAuthorityProposalRequest[];
  envelopeUpdates: readonly Readonly<{
    accountId: string;
    update: AccountEnvelopeUpdate;
    causalOrder?: number;
  }>[];
  genesisAccounts?: ReadonlyMap<string, AccountReplica>;
  materializeAccountIds: readonly string[];
}>;

export type AccountAuthorityEntityStageOptions = Readonly<{
  ownerEntityId: string;
  ownerSignerId: string;
  provider: AccountAuthorityEntityStageProvider;
  occurrence: AccountAuthorityEntityOccurrence;
}>;

export type AccountAuthorityEntityStageConfiguration = Readonly<{
  accountAuthorityExecutionMode?: 'cutover' | undefined;
  accountAuthorityEntityStageProvider?: AccountAuthorityEntityStageProvider | undefined;
}>;

export const resolveAccountAuthorityEntityStageOptions = (
  configuration: AccountAuthorityEntityStageConfiguration,
  { ownerEntityId, ownerSignerId, occurrence }: Readonly<{
    ownerEntityId: string;
    ownerSignerId: string;
    occurrence?: AccountAuthorityEntityOccurrence | undefined;
  }>,
): AccountAuthorityEntityStageOptions | null => {
  const mode = configuration.accountAuthorityExecutionMode;
  const provider = configuration.accountAuthorityEntityStageProvider;
  if (mode !== undefined && provider === undefined) {
    throw new Error(`ACCOUNT_AUTHORITY_ENTITY_STAGE_PROVIDER_REQUIRED:${mode}`);
  }
  if (mode === undefined && provider !== undefined) {
    throw new Error('ACCOUNT_AUTHORITY_ENTITY_STAGE_MODE_REQUIRED');
  }
  if (mode === undefined || provider === undefined) return null;
  if (occurrence === undefined) {
    throw new Error(`ACCOUNT_AUTHORITY_ENTITY_OCCURRENCE_REQUIRED:${mode}`);
  }
  return { ownerEntityId, ownerSignerId, provider, occurrence };
};

/** Process-wide tally of the Account operations that the workers executed. */
const executionLedger = { authoritativeOperations: 0 };

export const accountAuthorityExecutionLedger = (): Readonly<typeof executionLedger> =>
  ({ ...executionLedger });

export const printAccountAuthorityExecutionLedger = (): void => {
  console.error(`RSCORE_ACCOUNT_EXECUTION ${safeStringify(executionLedger)}`);
};

const assertOccurrence = (occurrence: AccountAuthorityEntityOccurrence): void => {
  const value = occurrence.kind === 'runtime-input'
    ? occurrence.inputIndex
    : occurrence.ordinal;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`ACCOUNT_AUTHORITY_ENTITY_OCCURRENCE_INVALID:${occurrence.kind}:${value}`);
  }
};

/** Identity is the common case: the frame hands over the same `entityTx.data`. A rebuilt value compares by its bytes. */
const isSameValue = (left: unknown, right: unknown): boolean =>
  left === right || safeStringify(left) === safeStringify(right);

type InboundRow = Readonly<{
  request: AccountAuthorityInboundBatchRequest;
  /** Taken before the workers change the Account, so prepareAccountConsensusRun sees the exact pre-state. */
  preState: AccountAuthorityInboundPreState;
}>;

/** What one attempt to build or replay an Entity frame gathers. Every attempt starts from an empty one. */
const createFrameQueues = () => ({
  startAccounts: undefined as AccountAuthorityFrameBeginRequest['accounts'] | undefined,
  entityTxTypes: [] as EntityTx['type'][],
  arrivals: [] as readonly InboundArrival[],
  inbound: [] as InboundRow[],
  inboundResults: [] as HandleAccountInputResult[],
  inboundCursor: 0,
  refused: new RefusedInputs(),
  admissions: [] as AccountAuthorityInputRequest[],
  admissionCausalOrders: [] as number[],
  outboundEventSeq: 0,
  outboundGenesisAccounts: new Map<string, AccountReplica>(),
  stagedTxs: new Map<string, AccountTx[]>(),
  envelopeUpdates: [] as Array<AccountAuthorityEntityBatchOutbound['envelopeUpdates'][number]>,
  preparedProposals: new Map<string, AccountAuthorityPreparedOutbound['proposals'][number]>(),
  preparedProposalIds: [] as string[],
  proposalCursor: 0,
  deferredWave1WaitPending: new Map<string, number>(),
  generatedAdmissions: [] as AccountAuthorityPreparedOutbound['generatedAdmissions'],
  generatedAdmissionCursor: 0,
});

/** One Entity frame goes through these phases in this order; 'closed' is before the first one and after a discard. */
type FramePhase = 'closed' | 'inbound' | 'books' | 'outbound' | 'finished';

class AccountAuthorityEntityStage implements AccountAuthorityEntityStageCapability {
  private readonly ownerEntityId: EntityId;
  private readonly ownerSignerId: SignerId;
  private readonly occurrence: AccountAuthorityEntityOccurrence;
  private readonly provider: AccountAuthorityEntityStageProvider;
  private phase: FramePhase = 'closed';
  private queues = createFrameQueues();

  constructor(options: AccountAuthorityEntityStageOptions, private readonly nestedPerfUs?: { value: number }) {
    assertOccurrence(options.occurrence);
    this.provider = options.provider;
    this.ownerEntityId = toEntityId(options.ownerEntityId);
    this.ownerSignerId = toSignerId(options.ownerSignerId.trim().toLowerCase());
    this.occurrence = options.occurrence;
  }

  private isFrameOpen(): boolean {
    return this.phase !== 'closed' && this.phase !== 'finished';
  }

  private assertFrameOpen(): void {
    if (!this.isFrameOpen()) throw new Error(`ACCOUNT_AUTHORITY_FRAME_NOT_OPEN:${this.ownerEntityId}`);
  }

  private async discardAttempt(): Promise<void> {
    await this.provider.discardEntityFrameAttempt({
      ownerEntityId: this.ownerEntityId,
      ownerSignerId: this.ownerSignerId,
      occurrence: this.occurrence,
    });
    this.phase = 'closed';
  }

  async discardOpenAttempt(): Promise<void> {
    if (this.isFrameOpen()) await this.discardAttempt();
  }

  async discardFinishedAttempt(): Promise<void> {
    if (this.phase === 'finished') await this.discardAttempt();
  }

  private parentOf(): AccountAuthorityEntityParent {
    return {
      ownerEntityId: this.ownerEntityId,
      ownerSignerId: this.ownerSignerId,
      unsupportedEntityTxTypes: this.queues.entityTxTypes,
      occurrence: this.occurrence,
    };
  }

  async beginEntityAccountFrame(request: AccountAuthorityFrameBeginRequest): Promise<void> {
    const startedUs = nowMicros();
    try {
      await this.beginEntityAccountFrameInner(request);
    } finally {
      recordNestedPerfUs(this.nestedPerfUs, 'accountStep', startedUs);
    }
  }

  /** The peer that an arrival names. Whatever cannot be read as its input refuses that input alone. */
  private judgeArrival({ accountId, input, frameTx }: InboundArrival): EntityId | null {
    let sender: EntityId | null = null;
    const refuse = (peer: string, code: 'ACCOUNT_INPUT_FRAME_STRUCTURE_INVALID' | 'ACCOUNT_INPUT_PARTY_MISMATCH', reason: unknown): never => {
      const message = reason instanceof Error ? reason.message : String(reason);
      throw Object.assign(refusedAccountInput(peer, rejectAccountInput(code, message, [])), { frameTx });
    };
    this.queues.refused.judge(input, () => {
      try {
        decodeAccountInput(input, 'ACCOUNT_AUTHORITY_INBOUND_INPUT');
      } catch (error) {
        if (
          error instanceof StorageFailureError
          || (error instanceof FailureDispositionError && error.disposition !== 'reject')
        ) throw error;
        refuse(accountId, 'ACCOUNT_INPUT_FRAME_STRUCTURE_INVALID', error);
      }
      let parties: [from: EntityId, to: EntityId];
      try {
        parties = [toEntityId(input.fromEntityId), toEntityId(input.toEntityId)];
      } catch (error) {
        return refuse(accountId, 'ACCOUNT_INPUT_PARTY_MISMATCH', error);
      }
      const [from, to] = parties;
      if (to !== this.ownerEntityId) {
        refuse(from, 'ACCOUNT_INPUT_PARTY_MISMATCH', `ACCOUNT_INPUT_PARTICIPANTS_MISMATCH:expected=${this.ownerEntityId}:got=${to}`);
      }
      if (from === this.ownerEntityId) {
        refuse(from, 'ACCOUNT_INPUT_PARTY_MISMATCH', `ACCOUNT_INPUT_SELF_SENDER:entity=${this.ownerEntityId}`);
      }
      sender = from;
    });
    return sender;
  }

  private createArrivalAccount(
    request: AccountAuthorityFrameBeginRequest,
    accountId: string,
    { input, frameTx }: InboundArrival,
  ): ReturnType<AccountAuthorityFrameBeginRequest['createInboundAccount']> {
    let created: ReturnType<AccountAuthorityFrameBeginRequest['createInboundAccount']>;
    try {
      created = request.createInboundAccount(input);
    } catch (error) {
      if (error instanceof MalformedEntityFrameInputError) error.frameTx = frameTx;
      throw error;
    }
    const actualAccountId = toEntityId(created.account.proofHeader.toEntity);
    if (actualAccountId !== accountId) {
      throw new Error(`ACCOUNT_AUTHORITY_INBOUND_CREATE_ACCOUNT_MISMATCH:${accountId}:${actualAccountId}`);
    }
    if (created.account.publicPinned === true) {
      throw new Error(`ACCOUNT_AUTHORITY_INBOUND_CREATE_PUBLIC_PINNED:${accountId}`);
    }
    return created;
  }

  private async beginEntityAccountFrameInner(request: AccountAuthorityFrameBeginRequest): Promise<void> {
    if (toEntityId(request.ownerEntityId) !== this.ownerEntityId) {
      throw new Error(`ACCOUNT_AUTHORITY_FRAME_OWNER_MISMATCH:${this.ownerEntityId}:${request.ownerEntityId}`);
    }
    await this.discardOpenAttempt();
    // Entity fitting may reject one transaction after an isolated apply and
    // rebuild the proposal. A retry is a new attempt against the same parent
    // head, not a third Account phase. Rust reconciles its held path-copy
    // candidate from expectedAccountsRoot before applying this batch.
    const queues = this.queues = createFrameQueues();
    this.phase = 'inbound';
    const { refused } = queues;
    queues.entityTxTypes = [...new Set(request.entityTxs
      .map(tx => tx.type)
      .filter(type => type !== 'accountInput'))].sort();
    queues.startAccounts = request.accounts;
    const prepareStartedAt = OP_COUNTERS_ENABLED ? getPerfMs() : 0;
    const newAccounts = new Map<string, AccountReplica>();
    queues.arrivals = inboundArrivals(request.entityTxs);
    const judged = queues.arrivals.flatMap(arrival => {
      const accountId = this.judgeArrival(arrival);
      return accountId === null ? [] : [{ ...arrival, accountId }];
    });
    const refusedFrames = refusedAccountFrames(request.entityState, judged.map(arrival => arrival.input));
    const requestFrameTxs: EntityTx[] = [];
    const addRow = (
      accountId: string,
      account: AccountReplica,
      { input, frameTx }: InboundArrival,
      extra: Pick<AccountAuthorityInboundBatchRequest, 'refusalReason' | 'genesisPolicy'>,
    ): void => {
      const { entityTimestamp, finalizedJHeight } = request;
      requestFrameTxs.push(frameTx);
      queues.inbound.push({
        request: { accountId, account, input, entityTimestamp, finalizedJHeight, ...extra },
        preState: { currentHeight: account.currentHeight, locks: account.state.locks },
      });
    };
    for (const arrival of judged) {
      const { accountId, input } = arrival;
      const existing = request.accountForWrite(accountId) ?? newAccounts.get(accountId);
      if (existing !== undefined) {
        // Entity owns the frozen-input drop and pre-worker admission guards
        // before Account consensus. Do not speculatively execute an arrival
        // which prepareAccountConsensusRun will reject on pre-state.
        if (!acceptsInboundAccountInput(existing, input)) continue;
        if (getInboundAccountProposalPreRejectError(request.entityState, existing, input)) {
          refused.inputs.add(input);
          continue;
        }
        const refusalReason = refusedFrames.get(input);
        addRow(accountId, existing, arrival, refusalReason === undefined ? {} : { refusalReason });
        continue;
      }
      refused.judge(input, () => {
        const created = this.createArrivalAccount(request, accountId, arrival);
        if (getInboundAccountProposalPreRejectError(request.entityState, created.account, input)) {
          refused.inputs.add(input);
          return;
        }
        newAccounts.set(accountId, created.account);
        addRow(accountId, created.account, arrival, { genesisPolicy: inboundGenesisPolicy(created) });
      });
    }
    refused.throwIfAny();
    countFrameApplyPhase('inbound.prepare', prepareStartedAt);
    const requests = queues.inbound.map(row => row.request);
    const providerStartedAt = OP_COUNTERS_ENABLED ? getPerfMs() : 0;
    const materializers = await this.provider.executeAccountInboundBatch({
      ...this.parentOf(),
      expectedAccountsRoot: request.expectedAccountsRoot,
      entityState: request.entityState,
      entityContext: request.entityContext,
      requests,
    });
    countFrameApplyPhase('inbound.provider', providerStartedAt);
    if (materializers.length !== requests.length) {
      throw new Error(`ACCOUNT_AUTHORITY_INBOUND_RESULT_ARITY:${requests.length}:${materializers.length}`);
    }
    const materializeStartedAt = OP_COUNTERS_ENABLED ? getPerfMs() : 0;
    queues.inboundResults = materializers.map((materializeResult, index) => {
      const expected = requests[index];
      if (expected === undefined) throw new Error(`ACCOUNT_AUTHORITY_INBOUND_REQUEST_MISSING:${index}`);
      const result = materializeResult(expected);
      refused.judge(expected.input, () => {
        if (!isRefusedWhole(result)) return;
        throw Object.assign(refusedAccountInput(expected.accountId, result), { frameTx: requestFrameTxs[index] });
      });
      return result;
    });
    // Before any Entity work, as in Rust: the order of the rebuilds is part of the journal.
    refused.throwIfAny();
    countFrameApplyPhase('inbound.materialize', materializeStartedAt);
    executionLedger.authoritativeOperations += requests.length;
  }

  async executeEntityBooks(request: AccountAuthorityFrameBooksRequest): Promise<void> {
    this.assertFrameOpen();
    if (this.phase !== 'inbound') throw new Error(`ACCOUNT_AUTHORITY_BOOKS_DUPLICATE:${this.ownerEntityId}`);
    this.phase = 'books';
    await this.provider.executeEntityBooksBatch({
      ownerEntityId: this.ownerEntityId,
      ownerSignerId: this.ownerSignerId,
      request,
    });
  }

  checkpoint(): AccountAuthorityEntityStageCheckpoint {
    const { queues } = this;
    return {
      inboundCursor: queues.inboundCursor,
      admissionRequestsLen: queues.admissions.length,
      outboundEventSeq: queues.outboundEventSeq,
      outboundGenesisKeys: new Set(queues.outboundGenesisAccounts.keys()),
      stagedTxs: new Map([...queues.stagedTxs].map(([accountId, txs]) => [accountId, [...txs]])),
      envelopeUpdatesLen: queues.envelopeUpdates.length,
      generatedAdmissionCursor: queues.generatedAdmissionCursor,
    };
  }

  rollbackTo(cp: AccountAuthorityEntityStageCheckpoint): void {
    const { queues } = this;
    queues.inboundCursor = cp.inboundCursor;
    queues.admissions.length = cp.admissionRequestsLen;
    queues.admissionCausalOrders.length = cp.admissionRequestsLen;
    queues.outboundEventSeq = cp.outboundEventSeq;
    for (const key of queues.outboundGenesisAccounts.keys()) {
      if (!cp.outboundGenesisKeys.has(key)) queues.outboundGenesisAccounts.delete(key);
    }
    queues.stagedTxs = new Map([...cp.stagedTxs].map(([accountId, txs]) => [accountId, [...txs]]));
    queues.envelopeUpdates.length = cp.envelopeUpdatesLen;
    queues.generatedAdmissionCursor = cp.generatedAdmissionCursor;
  }

  recordAccountEnvelopeUpdate(
    accountId: string,
    update: AccountEnvelopeUpdate,
    preUpdateGenesisAccount?: AccountReplica,
  ): void {
    this.assertFrameOpen();
    if (this.phase === 'outbound') {
      throw new Error(`ACCOUNT_AUTHORITY_ENVELOPE_UPDATE_AFTER_OUTBOUND:${this.ownerEntityId}`);
    }
    const normalizedId = toEntityId(accountId);
    if (preUpdateGenesisAccount !== undefined && !this.queues.outboundGenesisAccounts.has(normalizedId)) {
      this.queues.outboundGenesisAccounts.set(normalizedId, preUpdateGenesisAccount);
    }
    this.queues.envelopeUpdates.push({
      accountId: normalizedId,
      update,
      causalOrder: this.queues.outboundEventSeq,
    });
    this.queues.outboundEventSeq += 1;
    // Mirror applyAccountEnvelopeUpdate's freeze filter on same-frame stagedTxs so a
    // dispute transition clears non-surviving staged proposals before later Stage-2 checks.
    const starts = update.type === 'applyDisputeStarted';
    const finishes = update.type === 'applyDisputeFinality';
    if (starts || finishes || update.type === 'replaceDisputeLifecycle') {
      const staged = this.queues.stagedTxs.get(normalizedId);
      if (staged && staged.length > 0) {
        const filtered = starts
          ? staged.filter(tx => isDisputeEvidenceAccountTx(tx) || isHeldTrustedForward(tx))
          : !finishes && update.status === 'dispute_preparing'
          ? staged.filter(staysThroughFreeze)
          : finishes || update.status === 'disputed'
          ? staged.filter(isHeldTrustedForward)
          : staged;
        if (filtered.length === 0) this.queues.stagedTxs.delete(normalizedId);
        else if (filtered.length !== staged.length) this.queues.stagedTxs.set(normalizedId, filtered);
      }
    }
  }

  async prepareEntityAccountOutbound(request: AccountAuthorityFrameOutboundRequest): Promise<void> {
    this.assertFrameOpen();
    const { queues } = this;
    if (this.phase === 'outbound') throw new Error(`ACCOUNT_AUTHORITY_OUTBOUND_DUPLICATE:${this.ownerEntityId}`);
    if (queues.inboundCursor !== queues.inbound.length) {
      throw new Error(`ACCOUNT_AUTHORITY_INBOUND_UNCONSUMED:${queues.inboundCursor}:${queues.inbound.length}`);
    }
    if (this.phase !== 'books') throw new Error(`ACCOUNT_AUTHORITY_BOOKS_NOT_EXECUTED:${this.ownerEntityId}`);
    this.phase = 'outbound';
    const prepareStartedAt = OP_COUNTERS_ENABLED ? getPerfMs() : 0;
    const proposalIds = [...new Set(request.proposalAccountIds.map(toEntityId))]
      .filter(accountId => request.accounts.has(accountId));
    const forcedIds = new Set([...(request.forcedProposalAccountIds ?? [])].map(toEntityId));
    const proposals = proposalIds.map(accountId => {
      // Selection only reads the replica. Claiming it for write would fork an
      // idle Account and invalidate its sealed leaf before any worker result.
      const account = request.accounts.get(accountId);
      if (account === undefined) throw new Error(`ACCOUNT_AUTHORITY_PROPOSAL_ACCOUNT_MISSING:${accountId}`);
      return {
        account,
        timestamp: request.timestamp,
        jHeight: request.jHeight,
        entityTimestamp: request.timestamp,
        finalizedJHeight: request.jHeight,
        ...(forcedIds.has(accountId) ? { force: true } : {}),
      };
    });
    const materializeAccountIds = [...new Set(queues.inbound.map(row => row.request.accountId))];
    countFrameApplyPhase('outbound.prepare', prepareStartedAt);
    const providerStartedAt = OP_COUNTERS_ENABLED ? getPerfMs() : 0;
    const prepared = await this.provider.executeAccountOutboundBatch({
      ...this.parentOf(),
      entityState: request.entityState,
      entityHeight: request.entityHeight,
      accountForWrite: request.accountForWrite,
      admissions: queues.admissions,
      admissionCausalOrders: queues.admissionCausalOrders,
      proposals,
      envelopeUpdates: queues.envelopeUpdates,
      genesisAccounts: queues.outboundGenesisAccounts,
      materializeAccountIds,
    });
    countFrameApplyPhase('outbound.provider', providerStartedAt);
    const materializeStartedAt = OP_COUNTERS_ENABLED ? getPerfMs() : 0;
    for (const row of prepared.proposals) queues.preparedProposals.set(toEntityId(row.accountId), row);
    if (queues.preparedProposals.size !== prepared.proposals.length) {
      throw new Error('ACCOUNT_AUTHORITY_PROPOSAL_RESULT_DUPLICATE');
    }
    queues.preparedProposalIds = [...queues.preparedProposals.keys()];
    queues.generatedAdmissions = [...prepared.generatedAdmissions];
    const deferred = queues.deferredWave1WaitPending;
    for (const rawId of prepared.deferredWave1AccountIds ?? []) {
      const id = toEntityId(rawId);
      deferred.set(id, (deferred.get(id) ?? 0) + 1);
    }
    const originalIds = new Set<string>(proposalIds.filter(id => !deferred.has(id)));
    const retainedOriginalOrder = queues.preparedProposalIds.filter(id => originalIds.has(id));
    const retained = new Set(retainedOriginalOrder);
    const expectedRetainedOrder = proposalIds.filter(id => retained.has(id));
    if (safeStringify(retainedOriginalOrder) !== safeStringify(expectedRetainedOrder)) {
      throw new Error(
        `ACCOUNT_AUTHORITY_PROPOSAL_ORDER_MISMATCH:${safeStringify(expectedRetainedOrder)}:${safeStringify(retainedOriginalOrder)}`,
      );
    }
    countFrameApplyPhase('outbound.materialize', materializeStartedAt);
    executionLedger.authoritativeOperations += queues.admissions.length
      + queues.generatedAdmissions.length
      + queues.preparedProposalIds.length;
  }

  consumeDeferredAccountProposalWait(accountId: string): boolean {
    const key = toEntityId(accountId);
    const pending = this.queues.deferredWave1WaitPending;
    const remaining = pending.get(key) ?? 0;
    if (remaining <= 0) return false;
    if (remaining === 1) pending.delete(key);
    else pending.set(key, remaining - 1);
    return true;
  }

  hasPreparedAccountProposal(accountId: string): boolean {
    return this.queues.preparedProposals.has(toEntityId(accountId));
  }

  preparedAccountProposalTxs(accountId: string): readonly AccountTx[] | undefined {
    const prepared = this.queues.preparedProposals.get(toEntityId(accountId));
    if (!prepared) throw new Error(`ACCOUNT_AUTHORITY_PROPOSAL_NOT_PREPARED:${accountId}`);
    return prepared.selectedMempoolTxs;
  }

  refusedAccountInputs(): ReadonlySet<unknown> {
    return this.queues.refused.inputs;
  }

  refuseStatusChange(
    input: AccountInput,
    acceptsInput: (accountId: string, laterInput: AccountInput) => boolean | undefined,
  ): void {
    const { arrivals, inbound, refused } = this.queues;
    const prepared = new Set<unknown>(inbound.map(row => row.request.input));
    const first = arrivals.findIndex(arrival => arrival.input === input);
    for (const later of first < 0 ? [] : arrivals.slice(first)) {
      const ran = prepared.has(later.input);
      if ((acceptsInput(later.accountId, later.input) ?? ran) !== ran) refused.inputs.add(later.input);
    }
  }

  /** The first request of this Account and input that the Entity has not consumed yet. */
  private findPrepared(
    accountId: string,
    input: AccountInput,
    accepts: (request: AccountAuthorityInboundBatchRequest) => boolean = () => true,
  ): AccountAuthorityInboundBatchRequest | undefined {
    const normalized = toEntityId(accountId);
    // Serialize the needle at most once, and only if no arrival is the very
    // object the Entity is holding. The frame hands the engine the same
    // `entityTx.data` references it later dispatches, so the scan is normally
    // a pointer compare over a queue that can be hundreds of arrivals long.
    let serializedInput: string | undefined;
    for (let index = this.queues.inboundCursor; index < this.queues.inbound.length; index += 1) {
      const request = this.queues.inbound[index]?.request;
      if (request?.accountId !== normalized || !accepts(request)) continue;
      if (request.input === input) return request;
      serializedInput ??= safeStringify(input);
      if (safeStringify(request.input) === serializedInput) return request;
    }
    return undefined;
  }

  hasPreparedAccountInput(accountId: string, input: AccountInput): boolean {
    return this.findPrepared(accountId, input) !== undefined;
  }

  preparedInboundGenesis(accountId: string, input: AccountInput): AccountReplica | null {
    return this.findPrepared(accountId, input, request => request.genesisPolicy !== undefined)?.account ?? null;
  }

  finishEntityAccountFrame(): void {
    const { queues } = this;
    if (this.phase !== 'outbound') throw new Error(`ACCOUNT_AUTHORITY_OUTBOUND_NOT_PREPARED:${this.ownerEntityId}`);
    if (queues.proposalCursor !== queues.preparedProposalIds.length) {
      throw new Error(`ACCOUNT_AUTHORITY_PROPOSAL_UNCONSUMED:${queues.proposalCursor}:${queues.preparedProposalIds.length}`);
    }
    if (queues.generatedAdmissionCursor !== queues.generatedAdmissions.length) {
      throw new Error(
        `ACCOUNT_AUTHORITY_GENERATED_ADMISSION_UNCONSUMED:${queues.generatedAdmissionCursor}:${queues.generatedAdmissions.length}`,
      );
    }
    this.phase = 'finished';
  }

  async hasMatchingAccountsRoot(expectedAccountsRoot: string): Promise<boolean> {
    if (!this.provider.hasMatchingAccountsRoot) return true;
    return this.provider.hasMatchingAccountsRoot(
      this.ownerEntityId,
      this.ownerSignerId,
      expectedAccountsRoot,
    );
  }

  async installCommittedAccountHankos(request: AccountAuthorityCommittedHankosRequest): Promise<void> {
    if (toEntityId(request.ownerEntityId) !== this.ownerEntityId) {
      throw new Error(
        `ACCOUNT_AUTHORITY_COMMITTED_HANKO_OWNER_MISMATCH:${this.ownerEntityId}:${request.ownerEntityId}`,
      );
    }
    if (this.phase === 'finished') this.phase = 'closed';
    await this.provider.installCommittedAccountHankos?.({
      ...request,
      ownerSignerId: this.ownerSignerId,
    });
  }

  stagedAccountTxs(accountId: string): readonly AccountTx[] {
    return this.queues.stagedTxs.get(toEntityId(accountId)) ?? [];
  }

  hasPreStage1OutboundLock(accountId: string, hashlock: string, iAmLeft: boolean): boolean {
    const normalizedAccount = toEntityId(accountId);
    const key = hashlock.toLowerCase();
    // A settlement can remove a lock even when the peer sent no AccountInput.
    let initialLocks: AccountAuthorityInboundPreState['locks'] | undefined =
      this.queues.startAccounts?.get(normalizedAccount)?.state.locks;
    for (const [index, { request, preState }] of this.queues.inbound.entries()) {
      if (request.accountId !== normalizedAccount) continue;
      initialLocks ??= preState.locks;
      const materialized = this.queues.inboundResults[index];
      if (!materialized) continue;
      if (materialized.committedFrames?.some(cf =>
        cf.proposerIsLeft === iAmLeft
        && cf.frame.accountTxs.some(tx =>
          tx.type === 'htlc_lock' && tx.data.hashlock.toLowerCase() === key
        )
      )) return true;
      if (
        materialized.ok
        && (request.account.state.leftEntity === this.ownerEntityId) === iAmLeft
        && materialized.failedHtlcLocks?.some(f => f.hashlock.toLowerCase() === key)
      ) return true;
    }
    if (!initialLocks) return false;
    const direct = initialLocks.get(key) ?? initialLocks.get(hashlock);
    if (direct?.senderIsLeft === iAmLeft) return true;
    for (const lock of initialLocks.values()) {
      if (lock.hashlock.toLowerCase() === key && lock.senderIsLeft === iAmLeft) return true;
    }
    return false;
  }

  peekInboundPreState(
    accountId: string,
    input: AccountInput,
  ): AccountAuthorityInboundPreState | undefined {
    const row = this.queues.inbound[this.queues.inboundCursor];
    return row?.request.accountId === toEntityId(accountId) && isSameValue(row.request.input, input)
      ? row.preState
      : undefined;
  }

  async executeAccountInput(request: AccountAuthorityInputRequest): Promise<HandleAccountInputResult> {
    this.assertFrameOpen();
    const { queues } = this;
    const accountId = toEntityId(request.account.proofHeader.toEntity);
    if (request.input.kind === 'enqueue') return this.executeEnqueue(request, request.input, accountId);
    const expected = queues.inbound[queues.inboundCursor]?.request;
    const result = queues.inboundResults[queues.inboundCursor];
    if (expected === undefined || result === undefined) {
      throw new Error(`ACCOUNT_AUTHORITY_INBOUND_UNPREPARED:${request.account.proofHeader.toEntity}`);
    }
    if (expected.accountId !== accountId || !isSameValue(expected.input, request.input)) {
      throw new Error(`ACCOUNT_AUTHORITY_INBOUND_ORDER_MISMATCH:${expected.accountId}:${accountId}`);
    }
    queues.inboundCursor += 1;
    return this.restoreCollisionQueueEvent(result, accountId);
  }

  private executeEnqueue(
    request: AccountAuthorityInputRequest,
    { txs }: AccountTxBatch,
    accountId: EntityId,
  ): HandleAccountInputResult {
    const { queues } = this;
    if (this.phase === 'outbound') {
      const prepared = queues.generatedAdmissions[queues.generatedAdmissionCursor];
      if (
        prepared === undefined
        || toEntityId(prepared.accountId) !== accountId
        || !isSameValue(prepared.input, request.input)
      ) {
        throw new Error(
          `ACCOUNT_AUTHORITY_GENERATED_ADMISSION_MISMATCH:${prepared?.accountId ?? 'none'}:${accountId}`,
        );
      }
      queues.generatedAdmissionCursor += 1;
      return prepared.result;
    }
    // Enforce admissibility, deduplication, and mempool-size rules before staging so Stage-3
    // worker replay never halts on invalid/duplicate/overflow local AccountTxs.
    if (txs.some(tx => accountTxAdmissionError(tx) !== undefined)) assertAccountTxsAdmissible(txs);
    const staged = queues.stagedTxs.get(accountId) ?? [];
    const virtualAccount = staged.length > 0
      ? { ...request.account, mempool: [...request.account.mempool, ...staged] }
      : request.account;
    const { admitted, rejections } = planLocalAccountTxAdmission(virtualAccount, txs);
    assertAccountMempoolAdmission(virtualAccount, admitted, 'account:localInput');
    if (
      request.account.currentHeight === 0
      && request.account.currentFrame.height === 0
      && !queues.outboundGenesisAccounts.has(accountId)
    ) {
      queues.outboundGenesisAccounts.set(accountId, forkAccountReplicaShell(request.account));
    }
    if (admitted.length > 0) {
      queues.admissions.push({ ...request, input: { kind: 'enqueue', txs: admitted } });
      queues.admissionCausalOrders.push(queues.outboundEventSeq);
      queues.outboundEventSeq += 1;
      queues.stagedTxs.set(accountId, [...staged, ...admitted]);
    }
    return accountInputApplied({
      events: [],
      admittedAccountTxCount: admitted.length,
      ...(rejections.length > 0 ? { admissionRejections: rejections } : {}),
    });
  }

  private restoreCollisionQueueEvent(
    result: HandleAccountInputResult,
    accountId: string,
  ): HandleAccountInputResult {
    const collision = result.ok && result.events.some(event =>
      event.startsWith('📤 LEFT-WINS: Ignored RIGHT'));
    // A collision is exceptional. Scanning every admission for every ordinary
    // inbound result made this path quadratic in a busy Entity frame even
    // though the scan can only affect the collision-only diagnostic below.
    if (!collision) return result;
    const alreadyQueued = this.queues.admissions
      .filter(entry => toEntityId(entry.account.proofHeader.toEntity) === accountId)
      .reduce((count, entry) => count + (entry.input.kind === 'enqueue' ? entry.input.txs.length : 0), 0);
    if (alreadyQueued === 0) return result;
    const warningPrefix = '⚠️ LEFT has ';
    const warningSuffix = " pending txs while waiting for RIGHT's ACK";
    const warningIndexes = result.events.flatMap((event, index) =>
      event.startsWith(warningPrefix) ? [index] : []);
    if (warningIndexes.length > 1) {
      throw new Error(`ACCOUNT_AUTHORITY_COLLISION_QUEUE_WARNING_DUPLICATE:${accountId}`);
    }
    const warningIndex = warningIndexes[0];
    if (warningIndex !== undefined) {
      const warning = result.events[warningIndex] ?? '';
      if (!warning.endsWith(warningSuffix)) {
        throw new Error(`ACCOUNT_AUTHORITY_COLLISION_QUEUE_WARNING_INVALID:${accountId}`);
      }
      const engineQueued = Number(warning.slice(warningPrefix.length, -warningSuffix.length));
      const total = engineQueued + alreadyQueued;
      if (!Number.isSafeInteger(engineQueued) || engineQueued < 1 || !Number.isSafeInteger(total)) {
        throw new Error(`ACCOUNT_AUTHORITY_COLLISION_QUEUE_COUNT_INVALID:${accountId}`);
      }
      return {
        ...result,
        events: result.events.map((event, index) => index === warningIndex
          ? `${warningPrefix}${total}${warningSuffix}`
          : event),
      };
    }
    return {
      ...result,
      events: [
        ...result.events,
        `${warningPrefix}${alreadyQueued}${warningSuffix}`,
      ],
    };
  }

  async executeAccountProposal(
    request: AccountAuthorityProposalRequest,
  ): Promise<ProposeAccountFrameResult> {
    this.assertFrameOpen();
    if (this.phase !== 'outbound') throw new Error('ACCOUNT_AUTHORITY_PROPOSAL_BEFORE_OUTBOUND');
    const { queues } = this;
    // The Entity consumes the exact preproposal selection. Re-selecting from
    // the already-published worker mempool would choose the next cross-j cohort.
    const expectedId = queues.preparedProposalIds[queues.proposalCursor];
    const prepared = expectedId === undefined ? undefined : this.queues.preparedProposals.get(expectedId);
    if (!isSameValue(request.selectedMempoolTxs, prepared?.selectedMempoolTxs)) {
      throw new Error('ACCOUNT_AUTHORITY_PROPOSAL_SELECTION_MISMATCH');
    }
    const actualId = toEntityId(request.account.proofHeader.toEntity);
    const result = prepared?.result;
    if (expectedId === undefined || result === undefined || expectedId !== actualId) {
      throw new Error(`ACCOUNT_AUTHORITY_PROPOSAL_ORDER_MISMATCH:${safeStringify({
        cursor: queues.proposalCursor,
        expectedId: expectedId ?? null,
        actualId,
        preparedProposalIds: queues.preparedProposalIds,
        mempool: request.account.mempool.map(tx => tx.type),
        currentHeight: request.account.currentHeight,
        pendingFrame: request.account.pendingFrame?.height ?? null,
      })}`);
    }
    queues.proposalCursor += 1;
    return result;
  }
}

type AccountAuthorityStageHost = EntityRuntimeContext & {
  accountAuthorityEntityStage?: AccountAuthorityEntityStageCapability | undefined;
};

/** Install exactly for one Entity transition and clear even when cleanup fails. */
export const runAccountAuthorityEntityStage = async <T>(
  env: AccountAuthorityStageHost,
  options: AccountAuthorityEntityStageOptions | null,
  apply: () => Promise<T>,
): Promise<T> => {
  if (env.accountAuthorityEntityStage !== undefined) {
    throw new Error('ACCOUNT_AUTHORITY_ENTITY_STAGE_LEAKED');
  }
  if (options === null) return apply();
  const stage = new AccountAuthorityEntityStage(options, env.nestedPerfUs);
  env.accountAuthorityEntityStage = stage;
  try {
    let value: T;
    try {
      value = await apply();
    } catch (applyError) {
      await stage.discardOpenAttempt().catch(discardError => {
        // Same poisoned coordinator fatal error thrown from both apply and discard:
        // keep its typed disposition intact instead of erasing it inside AggregateError.
        if (applyError === discardError) throw applyError;
        // Runtime and browser logs retain Error.message, not AggregateError.errors.
        // Keep the failing transition and failed cleanup visible in that evidence;
        // a generic aggregate label hid the actual lending admission rejection.
        throw new AggregateError(
          [applyError, discardError],
          `ACCOUNT_AUTHORITY_ENTITY_STAGE_APPLY_DISCARD_FAILED:${safeStringify({
            apply: applyError instanceof Error ? applyError.message : String(applyError),
            discard: discardError instanceof Error ? discardError.message : String(discardError),
          })}`,
        );
      });
      throw applyError;
    }
    await stage.discardOpenAttempt();
    return value;
  } finally {
    delete env.accountAuthorityEntityStage;
  }
};
