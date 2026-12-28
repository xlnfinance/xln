import { toEntityId, toSignerId, type EntityId, type SignerId } from '../../../protocol/identity';
import { nowMicros, recordPerfUs } from '../../../support/diagnostics/perf-ring';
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
import { acceptsInboundAccountInput, staysThroughFreeze } from '../../../account/consensus/dispute/policy';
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

const isPreRejectedInboundProposal = (
  entityState: AccountAuthorityFrameBeginRequest['entityState'],
  account: AccountAuthorityInputRequest['account'],
  input: AccountInput,
): boolean => Boolean(getInboundAccountProposalPreRejectError(entityState, account, input));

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

type TypeScriptAccountExecutionCounts = Readonly<{
  applyAccountInput: number;
  proposeAccountFrame: number;
}>;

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
  trustedLocalRuntimeProtocol?: 'cross-j' | 'account-work';
  deferProposal: boolean;
  requiredEntityTxIndex?: number;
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

interface AccountAuthorityEntityStage extends AccountAuthorityEntityStageCapability {
  readonly ownerEntityId: EntityId;
  readonly ownerSignerId: SignerId;
  typeScriptExecutionCounts(): TypeScriptAccountExecutionCounts;
  discard(): Promise<void>;
}

export type AccountAuthorityEntityStageOptions = Readonly<{
  ownerEntityId: string;
  ownerSignerId: string;
  provider: AccountAuthorityEntityStageProvider;
  occurrence: AccountAuthorityEntityOccurrence;
  trustedLocalRuntimeProtocol?: 'cross-j' | 'account-work';
  deferProposal: boolean;
  requiredEntityTxIndex?: number;
}>;

export type AccountAuthorityEntityStageConfiguration = Readonly<{
  accountAuthorityExecutionMode?: 'cutover' | undefined;
  accountAuthorityEntityStageProvider?: AccountAuthorityEntityStageProvider | undefined;
}>;

export type AccountAuthorityEntityTransition = Readonly<{
  ownerEntityId: string;
  ownerSignerId: string;
  occurrence?: AccountAuthorityEntityOccurrence | undefined;
  trustedLocalRuntimeProtocol?: 'cross-j' | 'account-work';
  deferProposal: boolean;
  requiredEntityTxIndex?: number;
}>;

export const resolveAccountAuthorityEntityStageOptions = (
  configuration: AccountAuthorityEntityStageConfiguration,
  transition: AccountAuthorityEntityTransition,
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
  const occurrence = transition.occurrence;
  if (occurrence === undefined) {
    throw new Error(`ACCOUNT_AUTHORITY_ENTITY_OCCURRENCE_REQUIRED:${mode}`);
  }
  return {
    ownerEntityId: transition.ownerEntityId,
    ownerSignerId: transition.ownerSignerId,
    provider,
    occurrence,
    ...(transition.trustedLocalRuntimeProtocol === undefined
      ? {}
      : { trustedLocalRuntimeProtocol: transition.trustedLocalRuntimeProtocol }),
    deferProposal: transition.deferProposal,
    ...(transition.requiredEntityTxIndex === undefined
      ? {}
      : { requiredEntityTxIndex: transition.requiredEntityTxIndex }),
  };
};

/**
 * Process-wide tally of who executed the Account layer.
 *
 * A cutover is only a cutover if TypeScript stopped executing, and the only
 * proof of that is a count nobody can argue with.
 */
const executionLedger = {
  typescriptApplyAccountInput: 0,
  typescriptProposeAccountFrame: 0,
  authoritativeOperations: 0,
};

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

const assertNoTypeScriptAccountExecution = (
  scope: Pick<AccountAuthorityEntityStage, 'ownerEntityId' | 'typeScriptExecutionCounts'>,
): void => {
  const counts = scope.typeScriptExecutionCounts();
  if (counts.applyAccountInput === 0 && counts.proposeAccountFrame === 0) return;
  throw new Error(
    `ACCOUNT_AUTHORITY_CUTOVER_TS_EXECUTION:${scope.ownerEntityId}:` +
    `apply=${counts.applyAccountInput}:propose=${counts.proposeAccountFrame}`,
  );
};

class AccountAuthorityEntityStageImpl implements AccountAuthorityEntityStage {
  readonly ownerEntityId: EntityId;
  readonly ownerSignerId: SignerId;
  private readonly options: AccountAuthorityEntityStageOptions;
  private readonly nestedPerfUs?: { value: number } | undefined;
  private readonly occurrence: AccountAuthorityEntityOccurrence;
  private unsupportedEntityTxTypes: EntityTx['type'][] | null = null;
  private discarded = false;
  private applyAccountInputCount = 0;
  private proposeAccountFrameCount = 0;
  private frameOpened = false;
  private frameFinished = false;
  private frameOutboundPrepared = false;
  private frameBooksExecuted = false;
  private frameStartAccounts?: AccountAuthorityFrameBeginRequest['accounts'];
  private arrivals: readonly InboundArrival[] = [];
  private inboundRequests: AccountAuthorityInboundBatchRequest[] = [];
  private inboundPreStates: AccountAuthorityInboundPreState[] = [];
  private inboundResults: HandleAccountInputResult[] = [];
  private inboundCursor = 0;
  private refused = new RefusedInputs();
  private admissionRequests: AccountAuthorityInputRequest[] = [];
  private admissionCausalOrders: number[] = [];
  private outboundEventSeq = 0;
  private outboundGenesisAccounts = new Map<string, AccountReplica>();
  private readonly stagedTxs = new Map<string, AccountTx[]>();
  private envelopeUpdates: Array<Readonly<{
    accountId: string;
    update: AccountEnvelopeUpdate;
    causalOrder: number;
  }>> = [];
  private preparedProposalIds: string[] = [];
  private readonly deferredWave1WaitPending = new Map<string, number>();
  private readonly preparedProposals = new Map<string, AccountAuthorityPreparedOutbound['proposals'][number]>();
  private proposalCursor = 0;
  private generatedAdmissions: AccountAuthorityPreparedOutbound['generatedAdmissions'] = [];
  private generatedAdmissionCursor = 0;

  private async discardOpenFrameAttempt(): Promise<void> {
    if (!this.frameOpened) return;
    await this.options.provider.discardEntityFrameAttempt({
      ownerEntityId: this.ownerEntityId,
      ownerSignerId: this.ownerSignerId,
      occurrence: this.occurrence,
    });
    this.frameOpened = false;
    this.frameFinished = false;
  }

  constructor(options: AccountAuthorityEntityStageOptions, nestedPerfUs?: { value: number }) {
    assertOccurrence(options.occurrence);
    this.options = options;
    this.nestedPerfUs = nestedPerfUs;
    this.ownerEntityId = toEntityId(options.ownerEntityId);
    this.ownerSignerId = toSignerId(options.ownerSignerId.trim().toLowerCase());
    this.occurrence = options.occurrence.kind === 'runtime-input'
      ? { kind: 'runtime-input', inputIndex: options.occurrence.inputIndex }
      : { kind: 'local-event', ordinal: options.occurrence.ordinal };
  }

  private parentOf(): AccountAuthorityEntityParent {
    if (this.discarded) throw new Error('ACCOUNT_AUTHORITY_ENTITY_STAGE_DISCARDED');
    if (this.unsupportedEntityTxTypes === null) {
      throw new Error(`ACCOUNT_AUTHORITY_ENTITY_FRAME_REQUIRED:${this.ownerEntityId}`);
    }
    return {
      ownerEntityId: this.ownerEntityId,
      ownerSignerId: this.ownerSignerId,
      unsupportedEntityTxTypes: this.unsupportedEntityTxTypes,
      occurrence: this.occurrence,
      ...(this.options.trustedLocalRuntimeProtocol === undefined
        ? {}
        : { trustedLocalRuntimeProtocol: this.options.trustedLocalRuntimeProtocol }),
      deferProposal: this.options.deferProposal,
      ...(this.options.requiredEntityTxIndex === undefined
        ? {}
        : { requiredEntityTxIndex: this.options.requiredEntityTxIndex }),
    };
  }

  private resetFrameQueues(): void {
    this.frameOpened = true;
    this.frameFinished = false;
    this.frameOutboundPrepared = false;
    this.frameBooksExecuted = false;
    this.inboundRequests = [];
    this.inboundPreStates = [];
    this.inboundResults = [];
    this.inboundCursor = 0;
    this.refused = new RefusedInputs();
    this.admissionRequests = [];
    this.admissionCausalOrders = [];
    this.outboundEventSeq = 0;
    this.outboundGenesisAccounts = new Map();
    this.stagedTxs.clear();
    this.envelopeUpdates = [];
    this.preparedProposalIds = [];
    this.deferredWave1WaitPending.clear();
    this.preparedProposals.clear();
    this.proposalCursor = 0;
    this.generatedAdmissions = [];
    this.generatedAdmissionCursor = 0;
  }

  async beginEntityAccountFrame(request: AccountAuthorityFrameBeginRequest): Promise<void> {
    const startedUs = nowMicros();
    try {
      await this.beginEntityAccountFrameInner(request);
    } finally {
      const elapsedUs = nowMicros() - startedUs;
      recordPerfUs('accountStep', elapsedUs);
      if (this.nestedPerfUs) this.nestedPerfUs.value += elapsedUs;
    }
  }

  private preValidateInboundArrival(arrival: InboundArrival): EntityId | null {
    let validAccountId: EntityId | null = null;
    this.refused.judge(arrival.input, () => {
      try {
        decodeAccountInput(arrival.input, 'ACCOUNT_AUTHORITY_INBOUND_INPUT');
      } catch (error) {
        if (
          error instanceof StorageFailureError
          || (error instanceof FailureDispositionError && error.disposition !== 'reject')
        ) throw error;
        throw Object.assign(
          refusedAccountInput(
            arrival.accountId,
            rejectAccountInput(
              'ACCOUNT_INPUT_FRAME_STRUCTURE_INVALID',
              error instanceof Error ? error.message : String(error),
              [],
            ),
          ),
          { frameTx: arrival.frameTx },
        );
      }
      let fromId: EntityId;
      let toId: EntityId;
      try {
        fromId = toEntityId(arrival.input.fromEntityId);
        toId = toEntityId(arrival.input.toEntityId);
      } catch (error) {
        throw Object.assign(
          refusedAccountInput(
            arrival.accountId,
            rejectAccountInput(
              'ACCOUNT_INPUT_PARTY_MISMATCH',
              error instanceof Error ? error.message : String(error),
              [],
            ),
          ),
          { frameTx: arrival.frameTx },
        );
      }
      if (toId !== this.ownerEntityId || fromId === this.ownerEntityId) {
        const reason = toId !== this.ownerEntityId
          ? `ACCOUNT_INPUT_PARTICIPANTS_MISMATCH:expected=${this.ownerEntityId}:got=${toId}`
          : `ACCOUNT_INPUT_SELF_SENDER:entity=${this.ownerEntityId}`;
        throw Object.assign(
          refusedAccountInput(fromId, rejectAccountInput('ACCOUNT_INPUT_PARTY_MISMATCH', reason, [])),
          { frameTx: arrival.frameTx },
        );
      }
      validAccountId = fromId;
    });
    return validAccountId;
  }

  private buildInboundRequest(
    request: AccountAuthorityFrameBeginRequest,
    accountId: EntityId,
    arrival: InboundArrival,
    refusedFrames: ReadonlyMap<AccountInput, string>,
    newAccounts: Map<string, AccountAuthorityInputRequest['account']>,
  ): AccountAuthorityInboundBatchRequest | null {
    const existing = request.accountForWrite(accountId) ?? newAccounts.get(accountId);
    if (existing !== undefined) {
      if (!acceptsInboundAccountInput(existing, arrival.input)) return null;
      if (isPreRejectedInboundProposal(request.entityState, existing, arrival.input)) {
        this.refused.inputs.add(arrival.input);
        return null;
      }
      const refusalReason = refusedFrames.get(arrival.input);
      return {
        accountId,
        account: existing,
        input: arrival.input,
        entityTimestamp: request.entityTimestamp,
        finalizedJHeight: request.finalizedJHeight,
        ...(refusalReason === undefined ? {} : { refusalReason }),
      };
    }
    let created: ReturnType<typeof request.createInboundAccount> | undefined;
    this.refused.judge(arrival.input, () => {
      try {
        created = request.createInboundAccount(arrival.input);
      } catch (error) {
        if (error instanceof MalformedEntityFrameInputError) {
          error.frameTx = arrival.frameTx;
        }
        throw error;
      }
    });
    if (!created) return null;
    const actualAccountId = toEntityId(created.account.proofHeader.toEntity);
    if (actualAccountId !== accountId) {
      throw new Error(`ACCOUNT_AUTHORITY_INBOUND_CREATE_ACCOUNT_MISMATCH:${accountId}:${actualAccountId}`);
    }
    if (created.account.publicPinned === true) {
      throw new Error(`ACCOUNT_AUTHORITY_INBOUND_CREATE_PUBLIC_PINNED:${accountId}`);
    }
    newAccounts.set(accountId, created.account);
    return {
      accountId,
      account: created.account,
      input: arrival.input,
      entityTimestamp: request.entityTimestamp,
      finalizedJHeight: request.finalizedJHeight,
      genesisPolicy: inboundGenesisPolicy(created),
    };
  }

  private async beginEntityAccountFrameInner(request: AccountAuthorityFrameBeginRequest): Promise<void> {
    if (toEntityId(request.ownerEntityId) !== this.ownerEntityId) {
      throw new Error(`ACCOUNT_AUTHORITY_FRAME_OWNER_MISMATCH:${this.ownerEntityId}:${request.ownerEntityId}`);
    }
    await this.discardOpenFrameAttempt();
    this.unsupportedEntityTxTypes = [...new Set(request.entityTxs
      .map(tx => tx.type)
      .filter(type => type !== 'accountInput'))].sort();
    this.resetFrameQueues();
    this.frameStartAccounts = request.accounts;
    const prepareStartedAt = OP_COUNTERS_ENABLED ? getPerfMs() : 0;
    const newAccounts = new Map<string, AccountAuthorityInputRequest['account']>();
    const arrivals = this.arrivals = inboundArrivals(request.entityTxs);
    const validatedArrivals = arrivals.flatMap(arrival => {
      const accountId = this.preValidateInboundArrival(arrival);
      return accountId === null ? [] : [{ accountId, arrival }];
    });
    const refusedFrames = refusedAccountFrames(
      request.entityState,
      validatedArrivals.map(entry => entry.arrival.input),
    );
    const arrivalFrameTxs: EntityTx[] = [];
    this.inboundRequests = validatedArrivals.flatMap(({ accountId, arrival }) => {
      const built = this.buildInboundRequest(request, accountId, arrival, refusedFrames, newAccounts);
      if (!built) return [];
      arrivalFrameTxs.push(arrival.frameTx);
      return [built];
    });
    this.refused.throwIfAny();
    this.inboundPreStates = this.inboundRequests.map(item => ({
      currentHeight: item.account.currentHeight,
      locks: item.account.state.locks,
    }));
    countFrameApplyPhase('inbound.prepare', prepareStartedAt);
    const run = this.options.provider.executeAccountInboundBatch;
    const providerStartedAt = OP_COUNTERS_ENABLED ? getPerfMs() : 0;
    const materializers = [...await run.call(this.options.provider, {
      ...this.parentOf(),
      expectedAccountsRoot: request.expectedAccountsRoot,
      entityState: request.entityState,
      entityContext: request.entityContext,
      requests: this.inboundRequests,
    })];
    countFrameApplyPhase('inbound.provider', providerStartedAt);
    if (materializers.length !== this.inboundRequests.length) {
      throw new Error(
        `ACCOUNT_AUTHORITY_INBOUND_RESULT_ARITY:${this.inboundRequests.length}:${materializers.length}`,
      );
    }
    const materializeStartedAt = OP_COUNTERS_ENABLED ? getPerfMs() : 0;
    this.inboundResults = materializers.map((materializeResult, index) => {
      const expected = this.inboundRequests[index];
      if (expected === undefined) throw new Error(`ACCOUNT_AUTHORITY_INBOUND_REQUEST_MISSING:${index}`);
      const result = materializeResult(expected);
      this.refused.judge(expected.input, () => {
        if (!isRefusedWhole(result)) return;
        const frameTx = arrivalFrameTxs[index];
        throw Object.assign(refusedAccountInput(expected.accountId, result), { frameTx });
      });
      return result;
    });
    this.refused.throwIfAny();
    countFrameApplyPhase('inbound.materialize', materializeStartedAt);
    executionLedger.authoritativeOperations += this.inboundRequests.length;
  }

  async executeEntityBooks(request: AccountAuthorityFrameBooksRequest): Promise<void> {
    if (!this.frameOpened) throw new Error(`ACCOUNT_AUTHORITY_FRAME_NOT_OPEN:${this.ownerEntityId}`);
    if (this.frameBooksExecuted) throw new Error(`ACCOUNT_AUTHORITY_BOOKS_DUPLICATE:${this.ownerEntityId}`);
    if (this.frameOutboundPrepared) throw new Error(`ACCOUNT_AUTHORITY_BOOKS_AFTER_OUTBOUND:${this.ownerEntityId}`);
    this.frameBooksExecuted = true;
    await this.options.provider.executeEntityBooksBatch({
      ownerEntityId: this.ownerEntityId,
      ownerSignerId: this.ownerSignerId,
      request,
    });
  }

  checkpoint(): AccountAuthorityEntityStageCheckpoint {
    const stagedTxs = new Map<string, readonly AccountTx[]>();
    for (const [accountId, txs] of this.stagedTxs.entries()) {
      stagedTxs.set(accountId, [...txs]);
    }
    return {
      inboundCursor: this.inboundCursor,
      admissionRequestsLen: this.admissionRequests.length,
      admissionCausalOrdersLen: this.admissionCausalOrders.length,
      outboundEventSeq: this.outboundEventSeq,
      outboundGenesisKeys: new Set(this.outboundGenesisAccounts.keys()),
      stagedTxs,
      envelopeUpdatesLen: this.envelopeUpdates.length,
      generatedAdmissionCursor: this.generatedAdmissionCursor,
    };
  }

  rollbackTo(cp: AccountAuthorityEntityStageCheckpoint): void {
    this.inboundCursor = cp.inboundCursor;
    this.admissionRequests.length = cp.admissionRequestsLen;
    this.admissionCausalOrders.length = cp.admissionCausalOrdersLen;
    this.outboundEventSeq = cp.outboundEventSeq;
    for (const key of this.outboundGenesisAccounts.keys()) {
      if (!cp.outboundGenesisKeys.has(key)) this.outboundGenesisAccounts.delete(key);
    }
    this.stagedTxs.clear();
    for (const [id, txs] of cp.stagedTxs) {
      this.stagedTxs.set(id, [...txs]);
    }
    this.envelopeUpdates.length = cp.envelopeUpdatesLen;
    this.generatedAdmissionCursor = cp.generatedAdmissionCursor;
  }

  recordAccountEnvelopeUpdate(
    accountId: string,
    update: AccountEnvelopeUpdate,
    preUpdateGenesisAccount?: AccountReplica,
  ): void {
    if (!this.frameOpened) throw new Error(`ACCOUNT_AUTHORITY_FRAME_NOT_OPEN:${this.ownerEntityId}`);
    if (this.frameOutboundPrepared) {
      throw new Error(`ACCOUNT_AUTHORITY_ENVELOPE_UPDATE_AFTER_OUTBOUND:${this.ownerEntityId}`);
    }
    const normalizedId = toEntityId(accountId);
    if (preUpdateGenesisAccount !== undefined && !this.outboundGenesisAccounts.has(normalizedId)) {
      this.outboundGenesisAccounts.set(normalizedId, preUpdateGenesisAccount);
    }
    this.envelopeUpdates.push({
      accountId: normalizedId,
      update,
      causalOrder: this.outboundEventSeq,
    });
    this.outboundEventSeq += 1;
    // Mirror applyAccountEnvelopeUpdate's freeze filter on same-frame stagedTxs so a
    // dispute transition clears non-surviving staged proposals before later Stage-2 checks.
    if (update.type === 'replaceDisputeLifecycle') {
      const staged = this.stagedTxs.get(normalizedId);
      if (staged && staged.length > 0) {
        const filtered = update.status === 'dispute_preparing'
          ? staged.filter(staysThroughFreeze)
          : update.status === 'disputed'
          ? staged.filter(isHeldTrustedForward)
          : staged;
        if (filtered.length === 0) this.stagedTxs.delete(normalizedId);
        else if (filtered.length !== staged.length) this.stagedTxs.set(normalizedId, filtered);
      }
    }
  }

  async prepareEntityAccountOutbound(request: AccountAuthorityFrameOutboundRequest): Promise<void> {
    if (!this.frameOpened) throw new Error(`ACCOUNT_AUTHORITY_FRAME_NOT_OPEN:${this.ownerEntityId}`);
    if (this.frameOutboundPrepared) throw new Error(`ACCOUNT_AUTHORITY_OUTBOUND_DUPLICATE:${this.ownerEntityId}`);
    if (this.inboundCursor !== this.inboundRequests.length) {
      throw new Error(`ACCOUNT_AUTHORITY_INBOUND_UNCONSUMED:${this.inboundCursor}:${this.inboundRequests.length}`);
    }
    if (!this.frameBooksExecuted) throw new Error(`ACCOUNT_AUTHORITY_BOOKS_NOT_EXECUTED:${this.ownerEntityId}`);
    this.frameOutboundPrepared = true;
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
    const run = this.options.provider.executeAccountOutboundBatch;
    const materializeAccountIds = [...new Set(this.inboundRequests.map(request =>
      toEntityId(request.account.proofHeader.toEntity)))];
    countFrameApplyPhase('outbound.prepare', prepareStartedAt);
    const providerStartedAt = OP_COUNTERS_ENABLED ? getPerfMs() : 0;
    const prepared = await run.call(this.options.provider, {
      ...this.parentOf(),
      entityState: request.entityState,
      entityHeight: request.entityHeight,
      accountForWrite: request.accountForWrite,
      admissions: this.admissionRequests,
      admissionCausalOrders: this.admissionCausalOrders,
      proposals,
      envelopeUpdates: this.envelopeUpdates,
      genesisAccounts: this.outboundGenesisAccounts,
      materializeAccountIds,
    });
    countFrameApplyPhase('outbound.provider', providerStartedAt);
    const materializeStartedAt = OP_COUNTERS_ENABLED ? getPerfMs() : 0;
    for (const row of prepared.proposals) this.preparedProposals.set(toEntityId(row.accountId), row);
    if (this.preparedProposals.size !== prepared.proposals.length) {
      throw new Error('ACCOUNT_AUTHORITY_PROPOSAL_RESULT_DUPLICATE');
    }
    this.preparedProposalIds = [...this.preparedProposals.keys()];
    this.generatedAdmissions = [...prepared.generatedAdmissions];
    this.deferredWave1WaitPending.clear();
    for (const rawId of prepared.deferredWave1AccountIds ?? []) {
      const id = toEntityId(rawId);
      this.deferredWave1WaitPending.set(id, (this.deferredWave1WaitPending.get(id) ?? 0) + 1);
    }
    const deferredWave1 = new Set(this.deferredWave1WaitPending.keys());
    const originalProposalIds = new Set(proposalIds.filter(id => !deferredWave1.has(toEntityId(id))));
    const retainedOriginalOrder = this.preparedProposalIds.filter(accountId =>
      originalProposalIds.has(toEntityId(accountId)));
    const retainedSet = new Set(retainedOriginalOrder);
    const expectedRetainedOrder = proposalIds.filter(accountId => retainedSet.has(toEntityId(accountId)));
    if (safeStringify(retainedOriginalOrder) !== safeStringify(expectedRetainedOrder)) {
      throw new Error(
        `ACCOUNT_AUTHORITY_PROPOSAL_ORDER_MISMATCH:${safeStringify(expectedRetainedOrder)}:${safeStringify(retainedOriginalOrder)}`,
      );
    }
    const executed = this.admissionRequests.length
      + this.generatedAdmissions.length
      + this.preparedProposalIds.length;
    countFrameApplyPhase('outbound.materialize', materializeStartedAt);
    executionLedger.authoritativeOperations += executed;
  }

  consumeDeferredAccountProposalWait(accountId: string): boolean {
    const key = toEntityId(accountId);
    const remaining = this.deferredWave1WaitPending.get(key) ?? 0;
    if (remaining <= 0) return false;
    if (remaining === 1) this.deferredWave1WaitPending.delete(key);
    else this.deferredWave1WaitPending.set(key, remaining - 1);
    return true;
  }

  hasPreparedAccountProposal(accountId: string): boolean {
    return this.preparedProposals.has(toEntityId(accountId));
  }

  preparedAccountProposalTxs(accountId: string): readonly AccountTx[] | undefined {
    const prepared = this.preparedProposals.get(toEntityId(accountId));
    if (!prepared) throw new Error(`ACCOUNT_AUTHORITY_PROPOSAL_NOT_PREPARED:${accountId}`);
    return prepared.selectedMempoolTxs;
  }

  refusedAccountInputs(): ReadonlySet<unknown> {
    return this.refused.inputs;
  }

  refuseStatusChange(
    input: AccountInput,
    acceptsInput: (accountId: string, laterInput: AccountInput) => boolean | undefined,
  ): void {
    const prepared = new Set<unknown>(this.inboundRequests.map(request => request.input));
    const first = this.arrivals.findIndex(arrival => arrival.input === input);
    for (const later of first < 0 ? [] : this.arrivals.slice(first)) {
      const ran = prepared.has(later.input);
      if ((acceptsInput(later.accountId, later.input) ?? ran) !== ran) this.refused.inputs.add(later.input);
    }
  }

  hasPreparedAccountInput(accountId: string, input: AccountInput): boolean {
    const normalized = toEntityId(accountId);
    // Serialize the needle at most once, and only if no arrival is the very
    // object the Entity is holding. The frame hands the engine the same
    // `entityTx.data` references it later dispatches, so the scan is normally
    // a pointer compare over a queue that can be hundreds of arrivals long.
    let serializedInput: string | undefined;
    for (let index = this.inboundCursor; index < this.inboundRequests.length; index += 1) {
      const request = this.inboundRequests[index];
      if (request === undefined) continue;
      if (request.accountId !== normalized) continue;
      if (request.input === input) return true;
      serializedInput ??= safeStringify(input);
      if (safeStringify(request.input) === serializedInput) return true;
    }
    return false;
  }

  preparedInboundGenesis(accountId: string, input: AccountInput): AccountAuthorityInputRequest['account'] | null {
    const normalized = toEntityId(accountId);
    let serializedInput: string | undefined;
    for (let index = this.inboundCursor; index < this.inboundRequests.length; index += 1) {
      const request = this.inboundRequests[index];
      if (request?.genesisPolicy === undefined || request.accountId !== normalized) continue;
      if (request.input === input) return request.account;
      serializedInput ??= safeStringify(input);
      if (safeStringify(request.input) === serializedInput) return request.account;
    }
    return null;
  }

  finishEntityAccountFrame(): void {
    if (!this.frameOutboundPrepared) throw new Error(`ACCOUNT_AUTHORITY_OUTBOUND_NOT_PREPARED:${this.ownerEntityId}`);
    if (this.proposalCursor !== this.preparedProposalIds.length) {
      throw new Error(`ACCOUNT_AUTHORITY_PROPOSAL_UNCONSUMED:${this.proposalCursor}:${this.preparedProposalIds.length}`);
    }
    if (this.generatedAdmissionCursor !== this.generatedAdmissions.length) {
      throw new Error(
        `ACCOUNT_AUTHORITY_GENERATED_ADMISSION_UNCONSUMED:${this.generatedAdmissionCursor}:${this.generatedAdmissions.length}`,
      );
    }
    this.frameOpened = false;
    this.frameFinished = true;
  }

  async discardFinishedAttempt(): Promise<void> {
    if (!this.frameFinished) return;
    await this.options.provider.discardEntityFrameAttempt({
      ownerEntityId: this.ownerEntityId,
      ownerSignerId: this.ownerSignerId,
      occurrence: this.occurrence,
    });
    this.frameFinished = false;
  }

  async hasMatchingAccountsRoot(expectedAccountsRoot: string): Promise<boolean> {
    if (!this.options.provider.hasMatchingAccountsRoot) return true;
    return this.options.provider.hasMatchingAccountsRoot(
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
    this.frameFinished = false;
    await this.options.provider.installCommittedAccountHankos?.({
      ...request,
      ownerSignerId: this.ownerSignerId,
    });
  }

  async beforeTypeScriptAccountExecution(
    kind: 'applyAccountInput' | 'proposeAccountFrame',
    _accountId: string,
  ): Promise<void> {
    if (this.discarded) throw new Error('ACCOUNT_AUTHORITY_ENTITY_STAGE_DISCARDED');
    if (this.unsupportedEntityTxTypes === null) {
      throw new Error(`ACCOUNT_AUTHORITY_ENTITY_FRAME_REQUIRED:${this.ownerEntityId}`);
    }
    if (kind === 'applyAccountInput') {
      this.applyAccountInputCount += 1;
      executionLedger.typescriptApplyAccountInput += 1;
    } else {
      this.proposeAccountFrameCount += 1;
      executionLedger.typescriptProposeAccountFrame += 1;
    }
    assertNoTypeScriptAccountExecution(this);
  }

  stagedAccountTxs(accountId: string): readonly AccountTx[] {
    return this.stagedTxs.get(toEntityId(accountId)) ?? [];
  }

  hasPreStage1OutboundLock(accountId: string, hashlock: string, iAmLeft: boolean): boolean {
    const normalizedAccount = toEntityId(accountId);
    const key = hashlock.toLowerCase();
    // A settlement can remove a lock even when the peer sent no AccountInput.
    let initialLocks: AccountAuthorityInboundPreState['locks'] | undefined =
      this.frameStartAccounts?.get(normalizedAccount)?.state.locks;
    for (let i = 0; i < this.inboundRequests.length; i += 1) {
      const expected = this.inboundRequests[i];
      if (!expected || expected.accountId !== normalizedAccount) continue;
      initialLocks ??= this.inboundPreStates[i]?.locks;
      const materialized = this.inboundResults[i];
      if (materialized) {
        if (materialized.committedFrames?.some(cf =>
          cf.proposerIsLeft === iAmLeft
          && cf.frame.accountTxs.some(tx =>
            tx.type === 'htlc_lock' && tx.data.hashlock.toLowerCase() === key
          )
        )) return true;
        if (
          materialized.ok
          && (expected.account.state.leftEntity === this.ownerEntityId) === iAmLeft
          && materialized.failedHtlcLocks?.some(f => f.hashlock.toLowerCase() === key)
        ) return true;
      }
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
    const expected = this.inboundRequests[this.inboundCursor];
    const preState = this.inboundPreStates[this.inboundCursor];
    if (expected === undefined || preState === undefined) return undefined;
    if (expected.accountId !== toEntityId(accountId)) return undefined;
    const sameInput = expected.input === input || safeStringify(expected.input) === safeStringify(input);
    return sameInput ? preState : undefined;
  }

  async executeAccountInput(request: AccountAuthorityInputRequest): Promise<HandleAccountInputResult | null> {
    if (!this.frameOpened) throw new Error(`ACCOUNT_AUTHORITY_FRAME_NOT_OPEN:${this.ownerEntityId}`);
    if (request.input.kind === 'enqueue') {
      if (this.frameOutboundPrepared) {
        const prepared = this.generatedAdmissions[this.generatedAdmissionCursor];
        const actualAccount = toEntityId(request.account.proofHeader.toEntity);
        const sameInput = prepared?.input === request.input
          || (prepared !== undefined && safeStringify(prepared.input) === safeStringify(request.input));
        if (
          prepared === undefined
          || toEntityId(prepared.accountId) !== actualAccount
          || !sameInput
        ) {
          throw new Error(
            `ACCOUNT_AUTHORITY_GENERATED_ADMISSION_MISMATCH:${prepared?.accountId ?? 'none'}:${actualAccount}`,
          );
        }
        this.generatedAdmissionCursor += 1;
        return prepared.result;
      }
      const stagedId = toEntityId(request.account.proofHeader.toEntity);
      // Enforce admissibility, deduplication, and mempool-size rules before staging so Stage-3
      // worker replay never halts on invalid/duplicate/overflow local AccountTxs.
      const admissible = !request.input.txs.some(tx => accountTxAdmissionError(tx) !== undefined);
      if (!admissible) assertAccountTxsAdmissible(request.input.txs);
      const existingStaged = this.stagedTxs.get(stagedId) ?? [];
      const virtualAccount = existingStaged.length > 0
        ? { ...request.account, mempool: [...request.account.mempool, ...existingStaged] }
        : request.account;
      const { admitted, rejections } = planLocalAccountTxAdmission(virtualAccount, request.input.txs);
      assertAccountMempoolAdmission(virtualAccount, admitted.length, 'account:localInput');
      if (
        request.account.currentHeight === 0
        && request.account.currentFrame.height === 0
        && !this.outboundGenesisAccounts.has(stagedId)
      ) {
        this.outboundGenesisAccounts.set(stagedId, forkAccountReplicaShell(request.account));
      }
      if (admitted.length > 0) {
        this.admissionRequests.push({ ...request, input: { kind: 'enqueue', txs: admitted } });
        this.admissionCausalOrders.push(this.outboundEventSeq);
        this.outboundEventSeq += 1;
        const staged = this.stagedTxs.get(stagedId);
        if (staged) staged.push(...admitted);
        else this.stagedTxs.set(stagedId, [...admitted]);
      }
      return accountInputApplied({
        events: [],
        admittedAccountTxCount: admitted.length,
        ...(rejections.length > 0 ? { admissionRejections: rejections } : {}),
      });
    }
    const expected = this.inboundRequests[this.inboundCursor];
    const result = this.inboundResults[this.inboundCursor];
    if (expected === undefined || result === undefined) {
      throw new Error(`ACCOUNT_AUTHORITY_INBOUND_UNPREPARED:${request.account.proofHeader.toEntity}`);
    }
    const expectedAccount = expected.accountId;
    const actualAccount = toEntityId(request.account.proofHeader.toEntity);
    // Identity is the common case and is exactly as strong as comparing the
    // canonical bytes: both sides hold the same `entityTx.data`. A frame that
    // rebuilt its inputs still gets the full byte comparison.
    const sameInput = expected.input === request.input
      || safeStringify(expected.input) === safeStringify(request.input);
    if (expectedAccount !== actualAccount || !sameInput) {
      throw new Error(`ACCOUNT_AUTHORITY_INBOUND_ORDER_MISMATCH:${expectedAccount}:${actualAccount}`);
    }
    this.inboundRequests[this.inboundCursor] = { ...expected, account: request.account };
    this.inboundCursor += 1;
    return this.restoreCollisionQueueEvent(result, actualAccount);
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
    const alreadyQueued = this.admissionRequests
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
  ): Promise<ProposeAccountFrameResult | null> {
    if (!this.frameOpened) throw new Error(`ACCOUNT_AUTHORITY_FRAME_NOT_OPEN:${this.ownerEntityId}`);
    if (!this.frameOutboundPrepared) throw new Error('ACCOUNT_AUTHORITY_PROPOSAL_BEFORE_OUTBOUND');
    // The Entity consumes the exact preproposal selection. Re-selecting from
    // the already-published worker mempool would choose the next cross-j cohort.
    const expectedId = this.preparedProposalIds[this.proposalCursor];
    const prepared = expectedId === undefined ? undefined : this.preparedProposals.get(expectedId);
    if (request.selectedMempoolTxs !== prepared?.selectedMempoolTxs
      && safeStringify(request.selectedMempoolTxs) !== safeStringify(prepared?.selectedMempoolTxs)) {
      throw new Error('ACCOUNT_AUTHORITY_PROPOSAL_SELECTION_MISMATCH');
    }
    const actualId = toEntityId(request.account.proofHeader.toEntity);
    const result = prepared?.result;
    if (expectedId === undefined || result === undefined || expectedId !== actualId) {
      throw new Error(`ACCOUNT_AUTHORITY_PROPOSAL_ORDER_MISMATCH:${safeStringify({
        cursor: this.proposalCursor,
        expectedId: expectedId ?? null,
        actualId,
        preparedProposalIds: this.preparedProposalIds,
        mempool: request.account.mempool.map(tx => tx.type),
        currentHeight: request.account.currentHeight,
        pendingFrame: request.account.pendingFrame?.height ?? null,
      })}`);
    }
    this.proposalCursor += 1;
    return result;
  }

  typeScriptExecutionCounts(): TypeScriptAccountExecutionCounts {
    return {
      applyAccountInput: this.applyAccountInputCount,
      proposeAccountFrame: this.proposeAccountFrameCount,
    };
  }


  async discard(): Promise<void> {
    if (this.discarded) throw new Error('ACCOUNT_AUTHORITY_ENTITY_STAGE_DISCARD_DUPLICATE');
    await this.discardOpenFrameAttempt();
    this.discarded = true;
  }
}

const createAccountAuthorityEntityStage = (
  options: AccountAuthorityEntityStageOptions,
  nestedPerfUs?: { value: number },
): AccountAuthorityEntityStage => new AccountAuthorityEntityStageImpl(options, nestedPerfUs);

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
  const stage = createAccountAuthorityEntityStage(options, env.nestedPerfUs);
  env.accountAuthorityEntityStage = stage;
  let outcome: Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; error: unknown }>;
  try {
    outcome = { ok: true, value: await apply() };
  } catch (error) {
    outcome = { ok: false, error };
  }
  let cleanup: Readonly<{ ok: true }> | Readonly<{ ok: false; error: unknown }>;
  try {
    await stage.discard();
    cleanup = { ok: true };
  } catch (error) {
    cleanup = { ok: false, error };
  } finally {
    delete env.accountAuthorityEntityStage;
  }
  if (!outcome.ok && !cleanup.ok) {
    // Same poisoned coordinator fatal error thrown from both apply and discard:
    // keep its typed disposition intact instead of erasing it inside AggregateError.
    if (outcome.error === cleanup.error) throw outcome.error;
    // Runtime and browser logs retain Error.message, not AggregateError.errors.
    // Keep the failing transition and failed cleanup visible in that evidence;
    // a generic aggregate label hid the actual lending admission rejection.
    throw new AggregateError(
      [outcome.error, cleanup.error],
      `ACCOUNT_AUTHORITY_ENTITY_STAGE_APPLY_DISCARD_FAILED:${safeStringify({
        apply: outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
        discard: cleanup.error instanceof Error ? cleanup.error.message : String(cleanup.error),
      })}`,
    );
  }
  if (!outcome.ok) throw outcome.error;
  if (!cleanup.ok) throw cleanup.error;
  return outcome.value;
};
