import { toEntityId, type EntityId } from '../../../../protocol/identity';
import { getBookSideLevels, projectBookDepth, type BookState } from '../../../../books/swap';
import { projectBookPricePageTree, type BookPricePage } from '../../../../books/swap/pages/page';
import type { ExternalWalletState } from '../../../../entity/types';
import type { JBatch, JBatchState, SentJBatch } from '../../../../jurisdiction/machine/batch';
import { J_BATCH_CONTRACT_LIMITS } from '../../../../jurisdiction/machine/batch/limits';
import { ORDINARY_FAMILIES, signatureWords } from '../../../../jurisdiction/machine/batch/partition';
import { DEBT_ENFORCEMENT_CHUNK } from '../../../../jurisdiction/machine/batch/reserve-simulation';

import type { StorageAccountDoc, StorageEntityCoreDoc } from '../../../storage/types';
import { normalizeEntityRef } from '../../../../support/boundary-guards';
import { compareAscii } from '../../../../support/collections/sorted-map-index';
import { copyAccountStateDomain } from '../../../../protocol/state/account-input-clone';
import { accountLendingRisk, type LendingRisk } from '../../../../account/validation/lending-risk';
import type { AccountCreditorEvaluation } from '../../../../account/credit-policy';
import { hasPendingSettlementTransition, settlementSideHasSigned } from '../../../../account/tx/handlers/settlement/transition';
import { isUnsignedSettlementWorkspace } from '../../../../account/tx/handlers/settlement/workspace-views';
import type { SettlementWorkspace } from '../../../../types/account';
import { accountLendingBalances } from './lending-balances';
import { openLendingRequests } from '../../../../books/lend/requests';
import type { LendingRequest } from '../../../../types/finance/lending';
import {
  emptyPageMeta,
  withDefinedProp,
  type NativeMapView,
  type RuntimeAdapterAccountPage,
  type RuntimeAdapterAccountPageSummary,
  type RuntimeAdapterBookPage,
  type RuntimeAdapterEntityCoreDoc,
} from './context';
import { RuntimeAdapterError } from '../errors';
import type { RuntimeAdapterReadQuery } from '../types';

// Bounded network DTOs for Entity cores, Account docs, J-batches and books:
// samples, counts and redactions so a view never clones unbounded live state.

type RuntimeAdapterDebtTotals = Readonly<{
  incoming: ReadonlyMap<number, bigint>;
  outgoing: ReadonlyMap<number, bigint>;
}>;

export type RuntimeAdapterEntityCoreView = RuntimeAdapterEntityCoreDoc & {
  /** Full active debt amounts, computed before the bounded detail sample. */
  debtTotals: RuntimeAdapterDebtTotals;
  /** Requests that wait for a person at this bank. Absent when nobody waits. */
  lendingRequests?: readonly LendingRequest[];
};

const debtTotalsByToken = (ledger: StorageEntityCoreDoc['inDebtsByToken']): Map<number, bigint> =>
  new Map(Array.from(ledger ?? [], ([tokenId, entries]) => [
    tokenId, Array.from(entries.values()).reduce((total, entry) => total + entry.remainingAmount, 0n),
  ]));

type AccountStateDoc = StorageAccountDoc['state'];
type RuntimeAdapterAccountStateDoc = Omit<
  AccountStateDoc,
  | 'deltas'
  | 'locks'
  | 'swapOffers'
  | 'pulls'
  | 'subcontracts'
  | 'lendingIntents'
  | 'requestedRebalance'
  | 'requestedRebalanceFeeState'
  | 'pendingJClaims'
  | 'rebalanceFeePolicies'
> & {
  deltas: NativeMapView<AccountStateDoc['deltas']>;
  locks: NativeMapView<AccountStateDoc['locks']>;
  swapOffers: NativeMapView<AccountStateDoc['swapOffers']>;
  pulls?: NativeMapView<NonNullable<AccountStateDoc['pulls']>>;
  subcontracts?: NativeMapView<NonNullable<AccountStateDoc['subcontracts']>>;
  lendingIntents?: NativeMapView<NonNullable<AccountStateDoc['lendingIntents']>>;
  requestedRebalance: NativeMapView<AccountStateDoc['requestedRebalance']>;
  requestedRebalanceFeeState: NativeMapView<AccountStateDoc['requestedRebalanceFeeState']>;
  pendingJClaims: NativeMapView<AccountStateDoc['pendingJClaims']>;
  rebalanceFeePolicies?: NativeMapView<NonNullable<AccountStateDoc['rebalanceFeePolicies']>>;
};
type AccountRebalanceShadow = StorageAccountDoc['shadow']['rebalance'];
type RuntimeAdapterActiveDispute = Pick<NonNullable<StorageAccountDoc['activeDispute']>,
  | 'startedByLeft' | 'initialProofbodyHash' | 'initialNonce' | 'initialProposerIsLeft'
  | 'disputeTimeout' | 'disputeStartTimestamp' | 'jNonce' | 'starterCounterProofbodyHash'
  | 'observedOnChain' | 'observedBlockNumber' | 'batchNonce' | 'selectedCounterNonce'
  | 'selectedCounterProofbodyHash' | 'selectedCounterProposerIsLeft' | 'finalizeQueued'
>;
/** What a person reads before signing or refusing a settlement. Hankos and compiled proofs stay with the Account. */
type RuntimeAdapterAccountSettlement = Pick<SettlementWorkspace,
  'workspaceHash' | 'ops' | 'lastModifiedByLeft' | 'executorIsLeft' | 'status' | 'revision' | 'nonceAtSign'
> & {
  memo: string;
  /** All operations; more than `ops` holds means that this view shows only a part. */
  opCount: number;
  leftSigned: boolean;
  rightSigned: boolean;
  /** Nobody has signed yet, so either side may still clear it. */
  cancellable: boolean;
};
type RuntimeAdapterAccountDoc = Omit<StorageAccountDoc, 'state' | 'pendingWithdrawals' | 'shadow' | 'activeDispute' | 'disputePrepare'> & {
  state: RuntimeAdapterAccountStateDoc;
  /** Exact current exposure, including every signed claim and settlement hold. */
  lendingRisk: LendingRisk;
  /** Signed lending claim value by token, from the left party's perspective. */
  lendingBalances: ReadonlyMap<number, bigint>;
  /** Local bilateral creditor USD ceiling evaluation (current committed state only). */
  creditorPolicy?: AccountCreditorEvaluation;
  settlement?: RuntimeAdapterAccountSettlement;
  /** A settlement step waits for the peer to sign its Account frame. */
  settlementPending?: true;
  /** Bodies stay redacted; zero here means the live Account queue is actually empty. */
  mempoolCount: number;
  activeDispute?: RuntimeAdapterActiveDispute;
  disputePrepare?: Pick<NonNullable<StorageAccountDoc['disputePrepare']>, 'startedAt' | 'readyAfter' | 'reason'>;
  pendingWithdrawals: NativeMapView<StorageAccountDoc['pendingWithdrawals']>;
  shadow: {
    rebalance: Omit<AccountRebalanceShadow, 'policy' | 'submittedAtByToken'> & {
      policy: NativeMapView<AccountRebalanceShadow['policy']>;
      submittedAtByToken: NativeMapView<AccountRebalanceShadow['submittedAtByToken']>;
    };
    observedSettledNonce?: number;
  };
};
export type RuntimeAdapterAccountViewPage = Omit<RuntimeAdapterAccountPage, 'items'> & {
  items: RuntimeAdapterAccountDoc[];
};

export type RuntimeAdapterPortableBookPage = Omit<RuntimeAdapterBookPage, 'items'> & {
  items: Array<{ pairId: string; book: PortableBookState }>;
};

type PortableBookState = Omit<BookState, 'orders' | 'bidPages' | 'askPages'> & Readonly<{
  bidPages: ReadonlyMap<string, BookPricePage>;
  askPages: ReadonlyMap<string, BookPricePage>;
  /** Best-first committed levels to the requested depth; page slots are only the bounded order sample. */
  bidLevels: ReadonlyArray<PortableBookLevel>;
  askLevels: ReadonlyArray<PortableBookLevel>;
}>;

type PortableBookLevel = Readonly<{
  priceTicks: bigint;
  qtyLots: bigint;
  orderCount: number;
  /**
   * Distinct maker Entities, at most BOOK_VIEW_MAX_LEVEL_OWNERS: the query's
   * `ownerEntityId` first when it rests an order here, then book order.
   */
  ownerIds: readonly string[];
}>;

type BookViewOptions = Readonly<{ depth?: number; ownerEntityId?: string }>;

const BOOK_VIEW_DEFAULT_DEPTH = 5;
const BOOK_VIEW_MAX_DEPTH = 100;
const BOOK_VIEW_MAX_LEVEL_OWNERS = 16;

export const readBookViewOptions = (query?: RuntimeAdapterReadQuery): BookViewOptions => {
  const depth = query?.bookDepth;
  if (depth !== undefined && (!Number.isInteger(depth) || depth < 1 || depth > BOOK_VIEW_MAX_DEPTH)) {
    throw new RuntimeAdapterError('E_BAD_QUERY', `bookDepth must be an integer in 1..${BOOK_VIEW_MAX_DEPTH}`);
  }
  return {
    ...(depth === undefined ? {} : { depth }),
    ...(query?.ownerEntityId ? { ownerEntityId: query.ownerEntityId } : {}),
  };
};

const compactArrayTail = <T>(value: readonly T[] | undefined, limit = 20): T[] | undefined =>
  Array.isArray(value) ? value.slice(-limit) : undefined;

const compactMapHead = <K, V>(value: ReadonlyMap<K, V> | undefined, limit = 20): Map<K, V> | undefined =>
  value === undefined ? undefined : new Map(Array.from(value.entries()).slice(0, limit));

const compactMapTail = <K, V>(value: ReadonlyMap<K, V> | undefined, limit = 20): Map<K, V> | undefined =>
  value === undefined ? undefined : new Map(Array.from(value.entries()).slice(-limit));

const compactAccountFrameForView = (
  frame: StorageAccountDoc['currentFrame'],
  txLimit = 20,
): StorageAccountDoc['currentFrame'] => ({
  height: frame.height,
  timestamp: frame.timestamp,
  jHeight: frame.jHeight,
  accountTxs: compactArrayTail(frame.accountTxs, txLimit) ?? [],
  prevFrameHash: frame.prevFrameHash,
  accountStateRoot: frame.accountStateRoot,
  stateHash: frame.stateHash,
});

/** Lifecycle metadata is observable; proof arguments and recovery work stay with the owning Account. */
const compactActiveDisputeForView = (
  dispute: NonNullable<StorageAccountDoc['activeDispute']>,
): RuntimeAdapterActiveDispute => ({
  startedByLeft: dispute.startedByLeft,
  initialProofbodyHash: dispute.initialProofbodyHash,
  initialNonce: dispute.initialNonce,
  initialProposerIsLeft: dispute.initialProposerIsLeft,
  disputeTimeout: dispute.disputeTimeout,
  jNonce: dispute.jNonce,
  starterCounterProofbodyHash: dispute.starterCounterProofbodyHash,
  ...withDefinedProp('disputeStartTimestamp', dispute.disputeStartTimestamp),
  ...withDefinedProp('observedOnChain', dispute.observedOnChain),
  ...withDefinedProp('observedBlockNumber', dispute.observedBlockNumber),
  ...withDefinedProp('batchNonce', dispute.batchNonce),
  ...withDefinedProp('selectedCounterNonce', dispute.selectedCounterNonce),
  ...withDefinedProp('selectedCounterProofbodyHash', dispute.selectedCounterProofbodyHash),
  ...withDefinedProp('selectedCounterProposerIsLeft', dispute.selectedCounterProposerIsLeft),
  ...withDefinedProp('finalizeQueued', dispute.finalizeQueued),
});

const SETTLEMENT_VIEW_OPS = 64;
const SETTLEMENT_VIEW_MEMO_CHARS = 512;

const compactSettlementForView = (workspace: SettlementWorkspace): RuntimeAdapterAccountSettlement => ({
  workspaceHash: workspace.workspaceHash,
  ops: workspace.ops.slice(0, SETTLEMENT_VIEW_OPS).map(op => ({ ...op })),
  opCount: workspace.ops.length,
  lastModifiedByLeft: workspace.lastModifiedByLeft,
  executorIsLeft: workspace.executorIsLeft,
  status: workspace.status,
  revision: workspace.revision,
  ...(workspace.nonceAtSign === undefined ? {} : { nonceAtSign: workspace.nonceAtSign }),
  // A cut inside an emoji would leave half a character, which is not valid text.
  memo: (workspace.memo ?? '').slice(0, SETTLEMENT_VIEW_MEMO_CHARS).replace(/[\uD800-\uDBFF]$/, ''),
  leftSigned: settlementSideHasSigned(workspace, true),
  rightSigned: settlementSideHasSigned(workspace, false),
  cancellable: isUnsignedSettlementWorkspace(workspace),
});

export const compactAccountDocForView = (
  doc: StorageAccountDoc,
  creditorPolicy?: AccountCreditorEvaluation,
): RuntimeAdapterAccountDoc => {
  // Settlement workspaces may contain large transient proof material. They are
  // consensus data: a view gets the bounded `settlement` instead of the workspace.
  const {
    settlementWorkspace: _settlementWorkspace,
    deltas: _deltas,
    locks: _locks,
    swapOffers: _swapOffers,
    pulls: _pulls,
    subcontracts: _subcontracts,
    lendingIntents: _lendingIntents,
    requestedRebalance: _requestedRebalance,
    requestedRebalanceFeeState: _requestedRebalanceFeeState,
    pendingJClaims: _pendingJClaims,
    rebalanceFeePolicies: _rebalanceFeePolicies,
    ...boundedState
  } = doc.state;
  const compact: RuntimeAdapterAccountDoc = {
    // Compute against every claim before matching the visible token page.
    lendingRisk: compactMapHead(accountLendingRisk(doc), 100) ?? new Map(),
    lendingBalances: compactMapHead(accountLendingBalances(doc), 100) ?? new Map(),
    state: {
      ...boundedState,
      domain: copyAccountStateDomain(doc.state.domain),
      watchSeed: '',
      // Runtime-adapter payloads are network DTOs. The Patricia collection is
      // an internal live-state owner and must never leak into the binary codec.
      deltas: compactMapHead(doc.state.deltas, 100) ?? new Map(),
      locks: compactMapTail(doc.state.locks, 20) ?? new Map(),
      swapOffers: compactMapTail(doc.state.swapOffers, 100) ?? new Map(),
      requestedRebalance: compactMapHead(doc.state.requestedRebalance, 100) ?? new Map(),
      requestedRebalanceFeeState: compactMapHead(doc.state.requestedRebalanceFeeState, 100) ?? new Map(),
      pendingJClaims: compactMapHead(doc.state.pendingJClaims, 100) ?? new Map(),
    },
    status: doc.status,
    mempool: [],
    mempoolCount: doc.mempool.length,
    currentFrame: compactAccountFrameForView(doc.currentFrame),
    currentHeight: doc.currentHeight,
    rollbackCount: doc.rollbackCount,
    proofHeader: doc.proofHeader,
    pendingWithdrawals: compactMapTail(doc.pendingWithdrawals, 20) ?? new Map(),
    shadow: {
      rebalance: {
        policy: compactMapHead(doc.shadow.rebalance.policy, 100) ?? new Map(),
        submittedAtByToken: compactMapHead(doc.shadow.rebalance.submittedAtByToken, 100) ?? new Map(),
        ...(doc.shadow.rebalance.activeQuote ? { activeQuote: doc.shadow.rebalance.activeQuote } : {}),
        ...(doc.shadow.rebalance.pendingRequest ? { pendingRequest: doc.shadow.rebalance.pendingRequest } : {}),
      },
      ...(doc.shadow.observedSettledNonce === undefined ? {} : { observedSettledNonce: doc.shadow.observedSettledNonce }),
    },
  };

  if (doc.publicPinned === true) compact.publicPinned = true;
  if (creditorPolicy !== undefined) compact.creditorPolicy = creditorPolicy;
  if (doc.state.settlementWorkspace) compact.settlement = compactSettlementForView(doc.state.settlementWorkspace);
  if (hasPendingSettlementTransition(doc)) compact.settlementPending = true;
  if (doc.activeDispute) compact.activeDispute = compactActiveDisputeForView(doc.activeDispute);
  if (doc.disputePrepare) {
    const { startedAt, readyAfter, reason } = doc.disputePrepare;
    compact.disputePrepare = { startedAt, readyAfter, reason };
  }
  const pulls = compactMapTail(doc.state.pulls, 20);
  if (pulls) compact.state.pulls = pulls;
  const subcontracts = compactMapTail(doc.state.subcontracts, 20);
  if (subcontracts) compact.state.subcontracts = subcontracts;
  const lendingIntents = compactMapTail(doc.state.lendingIntents, 20);
  if (lendingIntents) compact.state.lendingIntents = lendingIntents;
  const rebalanceFeePolicies = compactMapHead(doc.state.rebalanceFeePolicies, 100);
  if (rebalanceFeePolicies) compact.state.rebalanceFeePolicies = rebalanceFeePolicies;
  // Account history is a point-read concern. Aggregate Entity views retain
  // the required canonical fields as empty maps instead of multiplying their
  // payload by the page width.
  if (doc.pendingFrame) compact.pendingFrame = compactAccountFrameForView(doc.pendingFrame);
  if (doc.lastOutboundAckFrame) compact.lastOutboundAckFrame = doc.lastOutboundAckFrame;
  if (doc.lastRollbackFrameHash) compact.lastRollbackFrameHash = doc.lastRollbackFrameHash;
  if (doc.currentFrameHanko) compact.currentFrameHanko = doc.currentFrameHanko;
  if (doc.counterpartyFrameHanko) compact.counterpartyFrameHanko = doc.counterpartyFrameHanko;
  if (doc.boardHankoRefreshMigration) compact.boardHankoRefreshMigration = { ...doc.boardHankoRefreshMigration };
  if (doc.currentDisputeProofHanko) compact.currentDisputeProofHanko = doc.currentDisputeProofHanko;
  if (doc.currentDisputeProofNonce !== undefined) compact.currentDisputeProofNonce = doc.currentDisputeProofNonce;
  if (doc.currentDisputeProofBodyHash) compact.currentDisputeProofBodyHash = doc.currentDisputeProofBodyHash;
  if (doc.currentDisputeHash) compact.currentDisputeHash = doc.currentDisputeHash;
  if (doc.counterpartyDisputeProofHanko) compact.counterpartyDisputeProofHanko = doc.counterpartyDisputeProofHanko;
  if (doc.counterpartyDisputeProofNonce !== undefined) compact.counterpartyDisputeProofNonce = doc.counterpartyDisputeProofNonce;
  if (doc.counterpartyDisputeProofBodyHash) compact.counterpartyDisputeProofBodyHash = doc.counterpartyDisputeProofBodyHash;
  if (doc.counterpartyDisputeHash) compact.counterpartyDisputeHash = doc.counterpartyDisputeHash;
  if (doc.counterpartySettlementHanko) compact.counterpartySettlementHanko = doc.counterpartySettlementHanko;
  return compact;
};

const compactDebtLedgerForView = (
  value: StorageEntityCoreDoc['outDebtsByToken'] | StorageEntityCoreDoc['inDebtsByToken'],
  rowsPerToken = 20,
): typeof value => {
  if (!(value instanceof Map)) return undefined;
  const tokens = compactMapHead(value);
  if (!tokens) return undefined;
  for (const [tokenId, bucket] of tokens) {
    const rows = compactMapHead(bucket, rowsPerToken);
    if (rows) tokens.set(tokenId, rows);
  }
  return tokens;
};

const compactExternalWalletMap = <V>(
  value: Map<string, Map<string, V>>,
  outerLimit = 20,
  innerLimit = 20,
): Map<string, Map<string, V>> =>
  new Map(Array.from(value.entries()).slice(0, outerLimit).map(([owner, records]) => [
    owner,
    records instanceof Map ? new Map(Array.from(records.entries()).slice(0, innerLimit)) : new Map(),
  ]));

const compactExternalWalletForView = (wallet: ExternalWalletState | undefined): ExternalWalletState | undefined =>
  wallet
    ? {
      balances: compactExternalWalletMap(wallet.balances),
      allowances: compactExternalWalletMap(wallet.allowances),
    }
    : undefined;

const BATCH_VIEW_OP_LIMIT = J_BATCH_CONTRACT_LIMITS.maxTotalOps;

const compactProofBodyForBatchView = (proofBody: unknown): unknown => {
  if (!proofBody || typeof proofBody !== 'object') return proofBody;
  const body = proofBody as {
    watchSeed?: unknown;
    offdeltas?: unknown[];
    tokenIds?: unknown[];
    transformers?: Array<{ allowances?: unknown[] }>;
  };
  return {
    ...body,
    watchSeed: '',
    offdeltas: compactArrayTail(body.offdeltas, 100) ?? [],
    tokenIds: compactArrayTail(body.tokenIds, 100) ?? [],
    transformers: compactArrayTail(body.transformers, 20)?.map((transformer) => ({
      ...transformer,
      allowances: compactArrayTail(transformer.allowances, 50) ?? [],
    })) ?? [],
  };
};

const compactJBatchForView = (batch: JBatch | undefined): JBatch | undefined => {
  if (!batch) return undefined;
  // A priced batch can return to a full draft. Show both halves in order, even when
  // already signed behind a dispute. Keep the usual one-call sample for oversized input.
  const ordinaryCount = ORDINARY_FAMILIES.reduce((total, key) => total + (batch[key]?.length ?? 0), 0);
  const ordinaryLimit = ordinaryCount <= 2 * BATCH_VIEW_OP_LIMIT ? 2 * BATCH_VIEW_OP_LIMIT : BATCH_VIEW_OP_LIMIT;
  return {
    reserveToReserve: compactArrayTail(batch.reserveToReserve, ordinaryLimit) ?? [],
    reserveToCollateral: (compactArrayTail(batch.reserveToCollateral, ordinaryLimit) ?? []).map((op) => ({
      ...op,
      pairs: compactArrayTail(op.pairs, J_BATCH_CONTRACT_LIMITS.maxReserveToCollateralPairs) ?? [],
    })),
    collateralToReserve: compactArrayTail(batch.collateralToReserve, ordinaryLimit) ?? [],
    settlements: (compactArrayTail(batch.settlements, ordinaryLimit) ?? []).map((op) => ({
      ...op,
      diffs: compactArrayTail(op.diffs, 100) ?? [],
      forgiveDebts: compactArrayTail(op.forgiveDebts, 100) ?? [],
      signatureWords: signatureWords(op),
      sig: op.sig && op.sig !== '0x' ? '[redacted]' : '',
    })),
    disputeStarts: (compactArrayTail(batch.disputeStarts, BATCH_VIEW_OP_LIMIT) ?? []).map((op) => ({
      ...op,
      initialProofbody: compactProofBodyForBatchView(op.initialProofbody) as typeof op.initialProofbody,
      watchSeed: '',
      sig: op.sig ? '[redacted]' : '',
      starterInitialArguments: op.starterInitialArguments ? '[redacted]' : '',
      starterCounterArguments: op.starterCounterArguments ? '[redacted]' : '',
    })),
    counterDisputes: (compactArrayTail(batch.counterDisputes, BATCH_VIEW_OP_LIMIT) ?? []).map((op) => ({
      ...op,
      counterProofbody: compactProofBodyForBatchView(op.counterProofbody) as typeof op.counterProofbody,
      sig: op.sig ? '[redacted]' : '',
    })),
    disputeFinalizations: (compactArrayTail(batch.disputeFinalizations, BATCH_VIEW_OP_LIMIT) ?? []).map((op) => ({
      ...op,
      finalProofbody: compactProofBodyForBatchView(op.finalProofbody) as typeof op.finalProofbody,
      starterArguments: op.starterArguments ? '[redacted]' : '',
      otherArguments: op.otherArguments ? '[redacted]' : '',
      sig: op.sig ? '[redacted]' : '',
    })),
    externalTokenToReserve: compactArrayTail(batch.externalTokenToReserve, ordinaryLimit) ?? [],
    reserveToExternalToken: compactArrayTail(batch.reserveToExternalToken, ordinaryLimit) ?? [],
    revealSecrets: (compactArrayTail(batch.revealSecrets, BATCH_VIEW_OP_LIMIT) ?? []).map((op) => ({
      ...op,
      secret: op.secret ? '[redacted]' : '',
    })),
    hashLadderRegistrations: (compactArrayTail(batch.hashLadderRegistrations, BATCH_VIEW_OP_LIMIT) ?? []).map((op) => ({
      ...op,
      witness: {
        ...op.witness,
        fullSecret: op.witness.fullSecret ? '[redacted]' : '',
        reveals: ['[redacted]', '[redacted]', '[redacted]', '[redacted]'],
      } as typeof op.witness,
    })),
  };
};

const compactSentJBatchForView = (sentBatch: SentJBatch | undefined): SentJBatch | undefined => {
  if (!sentBatch) return undefined;
  const batch = compactJBatchForView(sentBatch.batch);
  if (!batch) return undefined;
  return {
    ...sentBatch,
    batch,
    encodedBatch: sentBatch.encodedBatch ? '[redacted]' : '',
  };
};

const compactJBatchStateForView = (state: JBatchState | undefined): JBatchState | undefined => {
  if (!state) return undefined;
  const batch = compactJBatchForView(state.batch);
  if (!batch) return undefined;
  const compactState: JBatchState = {
    batch,
    jurisdiction: state.jurisdiction,
    lastBroadcast: state.lastBroadcast,
    broadcastCount: state.broadcastCount,
    failedAttempts: state.failedAttempts,
    status: state.status,
  };
  if (typeof state.entityNonce === 'number') compactState.entityNonce = state.entityNonce;
  const sentBatch = compactSentJBatchForView(state.sentBatch);
  if (sentBatch) compactState.sentBatch = sentBatch;
  // Signed and waiting to leave: the person must see it, because it is in the draft no more.
  const signed = state.recoveryBatches?.flatMap(waiting => compactJBatchForView(waiting) ?? []);
  if (signed?.length) compactState.recoveryBatches = signed;
  // The network did not take this one at the approved price: the wallet says why its moves are unsigned again.
  const withdrawn = compactSentJBatchForView(sentBatch ? undefined : state.supersededBatches?.at(-1));
  if (withdrawn?.feeOverrides) compactState.supersededBatches = [withdrawn];
  return compactState;
};

/**
 * The newest 20 orders between networks, and beside them every open order of this Entity's own, however old. The wallet
 * lists them from here, and that list is where a person takes an order back. A hub serves thousands and sends the newest.
 */
const compactCrossSwapsForView = (
  { entityId, crossJurisdictionSwaps: swaps }: RuntimeAdapterEntityCoreDoc,
): RuntimeAdapterEntityCoreView['crossJurisdictionSwaps'] => {
  const own = normalizeEntityRef(entityId);
  return swaps && new Map([...swaps].filter(([, { source, target, status }], index) =>
    index >= swaps.size - 20
    || status !== 'settled' && status !== 'cancelled'
      && [source.entityId, target.counterpartyEntityId].map(normalizeEntityRef).includes(own)));
};

export const compactEntityCoreForRemote = (core: RuntimeAdapterEntityCoreDoc): RuntimeAdapterEntityCoreView => {
  const compact: RuntimeAdapterEntityCoreView = {
    entityId: core.entityId,
    entityEncryptionPublicKey: core.entityEncryptionPublicKey,
    ...withDefinedProp('signerId', core.signerId),
    ...withDefinedProp('isProposer', core.isProposer),
    height: core.height,
    timestamp: core.timestamp,
    profile: core.profile,
    config: core.config,
    nonces: compactMapTail(core.nonces, 100) ?? new Map(),
    // Every one waits for a director's vote. A director has one at a time, so there are never more than board members.
    proposals: new Map(core.proposals),
    reserves: compactMapHead(core.reserves, 100) ?? new Map(),
    lastFinalizedJHeight: core.lastFinalizedJHeight,
    paybook: {
      entries: compactMapTail(core.paybook.entries, 20) ?? new Map(),
      feesEarned: core.paybook.feesEarned,
    },
    paybookOpen: core.paybook.entries.size,
    debtTotals: {
      incoming: debtTotalsByToken(core.inDebtsByToken),
      outgoing: debtTotalsByToken(core.outDebtsByToken),
    },
    ...withDefinedProp('metrics', core.metrics),
    ...withDefinedProp('entityRegistryActionState', core.entityRegistryActionState),
    ...withDefinedProp('observers', core.observers),
  };

  if (core.prevFrameHash) compact.prevFrameHash = core.prevFrameHash;
  const externalWallet = compactExternalWalletForView(core.externalWallet);
  if (externalWallet) compact.externalWallet = externalWallet;
  const deferredAccountProposals = compactMapTail(core.deferredAccountProposals, 20);
  if (deferredAccountProposals) compact.deferredAccountProposals = deferredAccountProposals;
  const jBatchState = compactJBatchStateForView(core.jBatchState);
  if (jBatchState) compact.jBatchState = jBatchState;
  // The wallet can clear a whole outgoing debt sweep before spending. Totals still cover the full ledger.
  const outDebtsByToken = compactDebtLedgerForView(core.outDebtsByToken, DEBT_ENFORCEMENT_CHUNK);
  if (outDebtsByToken) compact.outDebtsByToken = outDebtsByToken;
  const inDebtsByToken = compactDebtLedgerForView(core.inDebtsByToken);
  if (inDebtsByToken) compact.inDebtsByToken = inDebtsByToken;
  if (core.swapTradingPairs) compact.swapTradingPairs = core.swapTradingPairs.slice(0, 50);
  const crossJurisdictionSwaps = compactCrossSwapsForView(core);
  if (crossJurisdictionSwaps) compact.crossJurisdictionSwaps = crossJurisdictionSwaps;
  // Orders the person signed and no hub has opened. One that never opens keeps its record, so the newest need more room.
  const crossJurisdictionAuthorizations = compactMapTail(core.crossJurisdictionAuthorizations, 100);
  if (crossJurisdictionAuthorizations) compact.crossJurisdictionAuthorizations = crossJurisdictionAuthorizations;
  const orderbookReferrals = compactMapTail(core.orderbookReferrals, 20);
  if (orderbookReferrals) compact.orderbookReferrals = orderbookReferrals;
  if (core.orderbookHubProfile) compact.orderbookHubProfile = core.orderbookHubProfile;
  if (core.hubRebalanceConfig) compact.hubRebalanceConfig = core.hubRebalanceConfig;
  const lendingRequests = openLendingRequests(core.lending);
  if (lendingRequests.length > 0) compact.lendingRequests = lendingRequests;
  return compact;
};

const accountCounterpartyIdForView = (
  entityId: string,
  doc: StorageAccountDoc | RuntimeAdapterAccountDoc,
): string => {
  const normalized = toEntityId(entityId);
  const left = toEntityId(doc.state.leftEntity);
  const right = toEntityId(doc.state.rightEntity);
  return left === normalized ? right : left;
};

const absoluteBigInt = (value: bigint): bigint => value < 0n ? -value : value;

export const accountPageSummaryForView = (
  entityId: string,
  page: RuntimeAdapterAccountPage | RuntimeAdapterAccountViewPage,
): RuntimeAdapterAccountPageSummary => {
  const limit = Math.max(1, Number(page.limit ?? (page.items.length || 1)));
  const totalItems = Number.isFinite(Number(page.totalItems)) ? Math.max(0, Math.floor(Number(page.totalItems))) : null;
  const pageIndex = Number.isFinite(Number(page.pageIndex)) ? Math.max(0, Math.floor(Number(page.pageIndex))) : null;
  const pageCount = Number.isFinite(Number(page.pageCount)) ? Math.max(0, Math.floor(Number(page.pageCount))) : null;
  const sampleIds = page.items.slice(0, 8).map((doc) => accountCounterpartyIdForView(entityId, doc));
  const pageStateHashes = Array.from(new Set(page.items
    .map((doc) => String(doc.currentFrame?.stateHash || doc.currentDisputeProofBodyHash || doc.counterpartyDisputeProofBodyHash || '').trim())
    .filter(Boolean)))
    .slice(0, 8);
  const visibleTopDeltas = page.items
    .flatMap((doc) => {
      const counterpartyId = accountCounterpartyIdForView(entityId, doc);
      return Array.from(doc.state.deltas.entries()).map(([tokenId, delta]) => {
        const netDelta = BigInt(delta.offdelta ?? 0n) + BigInt(delta.ondelta ?? 0n);
        return {
          counterpartyId,
          tokenId: Number(delta.tokenId ?? tokenId),
          delta: String(netDelta),
          magnitude: absoluteBigInt(netDelta),
        };
      });
    })
    .sort((left, right) => {
      if (left.magnitude === right.magnitude) return compareAscii(left.counterpartyId, right.counterpartyId);
      return left.magnitude > right.magnitude ? -1 : 1;
    })
    .slice(0, 8)
    .map(({ counterpartyId, tokenId, delta }) => ({ counterpartyId, tokenId, delta }));

  return {
    totalItems,
    visibleItems: page.items.length,
    limit,
    pageIndex,
    pageCount,
    hasMore: Boolean(page.nextCursor) || (totalItems !== null && pageIndex !== null && pageCount !== null && pageIndex + 1 < pageCount),
    sampleIds,
    pageStateHashes,
    visibleTopDeltas,
  };
};

const compactBookLevels = (book: BookState, side: 0 | 1, depth: number, owner: EntityId | ''): PortableBookLevel[] =>
  getBookSideLevels(book, side, depth).map(({ priceTicks, qtyLots, orderIds, ownerIds }) => {
    const owners = ownerIds.map(toEntityId);
    const ordered = owner !== '' && owners.includes(owner) ? [owner, ...owners.filter((id) => id !== owner)] : owners;
    return { priceTicks, qtyLots, orderCount: orderIds.length, ownerIds: ordered.slice(0, BOOK_VIEW_MAX_LEVEL_OWNERS) };
  });

const compactBookStateForView = (
  book: BookState,
  options: BookViewOptions = {},
  maxOrdersPerLevel = 20,
): PortableBookState => {
  // This is a bounded remote view, never a persistence format. LevelDB stores
  // the original Patricia header/branch/leaf graph directly. Level aggregates
  // follow the requested depth; the order sample stays at the default depth.
  const depth = options.depth ?? BOOK_VIEW_DEFAULT_DEPTH;
  // Viewer selectors are unsigned user input; canonicalize at this read boundary.
  const owner = options.ownerEntityId ? toEntityId(options.ownerEntityId.toLowerCase()) : '';
  const compact = projectBookDepth(book, BOOK_VIEW_DEFAULT_DEPTH, maxOrdersPerLevel);
  return {
    params: compact.params,
    bidLevels: compactBookLevels(book, 0, depth, owner),
    askLevels: compactBookLevels(book, 1, depth, owner),
    bidPages: projectBookPricePageTree(compact.bidPages),
    askPages: projectBookPricePageTree(compact.askPages),
    nextSeq: compact.nextSeq,
    tradeCount: compact.tradeCount,
    tradeQtySum: compact.tradeQtySum,
    lastTradePriceTicks: compact.lastTradePriceTicks,
    lastAcceptedUsdAskPriceTicks: compact.lastAcceptedUsdAskPriceTicks,
    eventHash: compact.eventHash,
    ...(compact.commitmentHash === undefined ? {} : { commitmentHash: compact.commitmentHash }),
  };
};

/**
 * When the Entity itself next tries to finish each dispute on the page. A starter may have to wait past the recorded
 * deadline, and only this wake names that moment. Every other hook stays with its owner: there may be thousands.
 */
const disputeWakesForView = (
  entityId: string,
  core: RuntimeAdapterEntityCoreDoc,
  accounts: RuntimeAdapterAccountPage,
): Pick<RuntimeAdapterEntityCoreDoc, 'crontabState'> => {
  const hooks = accounts.items.flatMap((account) => {
    if (!account.activeDispute) return [];
    const hook = core.crontabState?.hooks.get(`dispute-deadline:${accountCounterpartyIdForView(entityId, account)}`);
    return hook ? [[hook.id, hook] as const] : [];
  });
  return hooks.length > 0 ? { crontabState: { tasks: new Map(), hooks: new Map(hooks) } } : {};
};

export const compactViewPageForRemote = (entityId: string, view: {
  core: RuntimeAdapterEntityCoreDoc;
  accounts: RuntimeAdapterAccountPage;
  books: RuntimeAdapterBookPage;
}, bookOptions: BookViewOptions = {}, creditorPolicyForAccount?: (counterpartyId: string) => AccountCreditorEvaluation | undefined): {
  core: RuntimeAdapterEntityCoreView;
  accounts: RuntimeAdapterAccountViewPage;
  books: RuntimeAdapterPortableBookPage;
} => ({
  core: { ...compactEntityCoreForRemote(view.core), ...disputeWakesForView(entityId, view.core, view.accounts) },
  accounts: {
    ...view.accounts,
    items: view.accounts.items.map((account) => compactAccountDocForView(
      account,
      creditorPolicyForAccount?.(accountCounterpartyIdForView(entityId, account)),
    )),
    summary: accountPageSummaryForView(entityId, view.accounts),
  },
  books: {
    ...view.books,
    items: view.books.items.map((item) => ({
      pairId: item.pairId,
      book: compactBookStateForView(item.book, bookOptions),
    })),
  },
});

export const singleAccountViewPage = (
  accountId: string,
  account: RuntimeAdapterAccountDoc | null,
  limit: number,
): RuntimeAdapterAccountViewPage => account
  ? {
      items: [account],
      nextCursor: null,
      prevCursor: null,
      firstCursor: accountId,
      lastCursor: accountId,
      pageIndex: 0,
      pageCount: 1,
      totalItems: 1,
      limit,
    }
  : { items: [], ...emptyPageMeta(limit) };
