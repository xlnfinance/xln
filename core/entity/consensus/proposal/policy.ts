import { canProcessAccountTxForDisputeStatus } from '../../../account/consensus/dispute/policy';
import { hasSignedSettlement } from '../../../account/consensus/incoming/refused-frame';
import { getEffectiveHtlcFrameTxs } from '../../../books/pay/materialize-context';
import {
  committedAvailableOutboundCapacity,
  hopTokenReservationKey,
  localAvailableOutboundCapacity,
} from '../../../books/pay/outbound-capacity';
import { getEntityConfigBoardHash } from '../../../hanko/signing';
import { getCertifiedBoardNodeStore, resolveObserverCertifiedBoardRecord } from '../../../jurisdiction/machine/board-registry';
import { selectEntityTxsWithinJRangeBudget } from '../../../jurisdiction/machine/range-budget';
import type { AccountReplica } from '../../../types/account';
import type { EntityTx } from '../../../types/entity-tx';
import { findAccountKey } from '../../tx/account-key';
import type { EntityRuntimeContext } from '../../runtime-context';
import type { EntityState, EntityFrame } from '../../types';
import { selectCrossJCommitPhaseTxs } from '../../transition/cross-j-proposer-materialization';
import { selectEntityFrameTxsWithinByteBudget } from '../frame';
import {
  verifyEntityLeaderCertificate,
  verifyEntityRelayCertificate,
} from '../leader/certificates';
import { getActivatedFrameConfig, getFrameAuthorityState } from '../authority/board-activation';
import { resolveEntityProposalTimestamp } from './clock';

const FOUNDATION_ENTITY_ID = `0x${'0'.repeat(63)}1`;

type JEventTx = Extract<EntityTx, { type: 'j_event' }>;

/** Each certified board that the J range installs, in event order. */
const boardChangesOf = (tx: JEventTx): { entityId: string; boardHash: string }[] =>
  tx.data.blocks.flatMap(block => block.events.flatMap(event =>
    event.type === 'FoundationBootstrapped' ? [{ entityId: FOUNDATION_ENTITY_ID, boardHash: event.data.boardHash }]
    : event.type === 'EntityRegistered' ? [{ entityId: event.data.entityId.toLowerCase(), boardHash: event.data.boardHash }]
    : event.type === 'BoardActivated' ? [{ entityId: event.data.entityId.toLowerCase(), boardHash: event.data.newBoardHash }]
    : []));

const getSelfAuthorityTargetFromJRange = (tx: JEventTx, entityId: string): string | undefined =>
  boardChangesOf(tx).filter(change => change.entityId === entityId.toLowerCase()).at(-1)?.boardHash.toLowerCase();

/** Nested Entity transactions a frame applies through the same reducers. */
const nestedEntityTxs = (tx: EntityTx): readonly EntityTx[] =>
  tx.type === 'runtimeOutput' ? tx.data.entityTxs
  : tx.type === 'entityCommand' ? tx.data.txs
  : [];

/** The same, and the transactions of the board draft that this one opens or supports. */
const nestedOrApprovedTxs = ({ proposals }: Pick<EntityState, 'proposals'>, tx: EntityTx): readonly EntityTx[] => {
  const action = tx.type === 'propose' ? tx.data.action
    : tx.type === 'vote' && tx.data.choice === 'yes' ? proposals.get(tx.data.proposalId)?.action
    : undefined;
  return action?.type === 'entity_transaction' ? action.data.txs : nestedEntityTxs(tx);
};

/**
 * Counterparty board transitions this transaction list introduces.
 *
 * `BoardActivated`, `EntityRegistered`, `FoundationBootstrapped`, and `j_anchor`
 * all update the certified board registry that inbound Account rows consult
 * (`resolveObserverCertifiedBoardRecord` in `input-phases.ts`). Activating the
 * entity's OWN board is a different rule, isolated by the self-authority branch
 * of `selectProposableEntityTxs` below.
 */
const collectCounterpartyBoardTransitions = (
  txs: readonly EntityTx[],
  entityId: string,
  activated: Set<string>,
): void => {
  for (const tx of txs) {
    if (tx.type !== 'j_anchor' && tx.type !== 'j_event') {
      collectCounterpartyBoardTransitions(nestedEntityTxs(tx), entityId, activated);
      continue;
    }
    for (const changed of tx.type === 'j_anchor' ? tx.data.values.boardRecords : boardChangesOf(tx)) {
      const target = changed.entityId.toLowerCase();
      if (target !== entityId) activated.add(target);
    }
  }
};

const findConflictingAccountInput = (
  tx: EntityTx,
  activated: ReadonlySet<string>,
): string | null => {
  if (tx.type === 'accountInput') {
    const from = tx.data.fromEntityId.toLowerCase();
    return activated.has(from) ? from : null;
  }
  for (const nested of nestedEntityTxs(tx)) {
    const conflict = findConflictingAccountInput(nested, activated);
    if (conflict) return conflict;
  }
  return null;
};

/** For each transaction, the counterparty whose board these transactions change and whose row it carries. */
const boardActivationConflictsIn = (
  entityId: string,
  txs: readonly EntityTx[],
): (tx: EntityTx) => string | null => {
  const activated = new Set<string>();
  collectCounterpartyBoardTransitions(txs, entityId.toLowerCase(), activated);
  return tx => activated.size === 0 ? null : findConflictingAccountInput(tx, activated);
};

/**
 * Forbidden frame shape: one Entity frame both activating a counterparty's
 * certified board and carrying an `accountInput` from that same counterparty.
 *
 * TypeScript applies frame transactions strictly in order with the certified J
 * range first, so the row is verified against the NEW board. Rust resolves every
 * inbound row from start-of-frame state and applies the frame's J events after
 * the whole Account ingress wave, so the same row is verified against the
 * RETIRED board. Both engines merely reject the row, on different branches, so
 * the split is silent: Account state and Entity roots fork with no error.
 * Recorded by `05a90c88e`; the shape is refused instead of reconciled.
 *
 * Signer/authority: the counterparty signs its Account frame Hanko under one
 * certified board; nonce/lineage is the Account frame height carried in the row.
 * Old state = the registered board, new state = the activated board. Adversarial
 * counterexample: a proposer that wants a peer's refresh judged against the
 * retired board packs the activation into the same frame; a validator on the
 * other engine commits the opposite verdict and neither halts.
 *
 * @returns the counterparty id that both activates a board and sends a row.
 */
export const findCounterpartyBoardActivationConflict = (
  entityId: string,
  txs: readonly EntityTx[],
): string | null => {
  const conflictOf = boardActivationConflictsIn(entityId, txs);
  for (const tx of txs) {
    const conflict = conflictOf(tx);
    if (conflict) return conflict;
  }
  return null;
};

/**
 * Proposal side of the same rule: the certified J range keeps priority and the
 * counterparty's rows wait for the next frame, exactly as the self-authority
 * branch below makes a self board rotation wait out every other transaction.
 * Deferred work stays in the replica mempool unchanged.
 */
export const withoutCounterpartyBoardActivationConflicts = (
  entityId: string,
  txs: EntityTx[],
): EntityTx[] => {
  const conflictOf = boardActivationConflictsIn(entityId, txs);
  return txs.filter(tx => !conflictOf(tx));
};

const findCreditPolicyConflictInSequence = (
  state: Pick<EntityState, 'proposals'>,
  txs: readonly EntityTx[],
  updated: Set<string>,
): string | null => {
  for (const tx of txs) {
    if (tx.type === 'accountInput') {
      const from = tx.data.fromEntityId.toLowerCase();
      if (updated.has(from)) return from;
    } else if (tx.type === 'setAccountCreditPolicy') {
      const counterparty = String(tx.data.counterpartyEntityId ?? '').trim().toLowerCase();
      if (counterparty) updated.add(counterparty);
    } else {
      const conflict = findCreditPolicyConflictInSequence(state, nestedOrApprovedTxs(state, tx), updated);
      if (conflict) return conflict;
    }
  }
  return null;
};

/**
 * Forbidden frame shape: an Entity frame updates `accountCreditPolicies[P]`
 * before an `accountInput` from that same counterparty `P`. Stage-1 Account
 * ingress (TS cutover and Rust `resident.rs`) evaluates all inbound rows
 * against start-of-frame policy, while inline TS executes txs sequentially.
 * Ordering `[accountInput(P), setAccountCreditPolicy(P)]` remains valid.
 */
export const findCounterpartyCreditPolicyConflict = (
  state: Pick<EntityState, 'proposals'>,
  txs: readonly EntityTx[],
): string | null => findCreditPolicyConflictInSequence(state, txs, new Set<string>());

export const withoutCounterpartyCreditPolicyConflicts = (
  state: Pick<EntityState, 'proposals'>,
  txs: EntityTx[],
): EntityTx[] => {
  const updated = new Set<string>();
  const kept: EntityTx[] = [];
  for (const tx of txs) {
    const trialUpdated = new Set(updated);
    if (findCreditPolicyConflictInSequence(state, [tx], trialUpdated) !== null) continue;
    kept.push(tx);
    for (const peer of trialUpdated) updated.add(peer);
  }
  return kept;
};

export type ProposableEntityTxSelection = {
  txs: EntityTx[];
  currentAuthorityReady: boolean;
  reason?: string;
  nextHoldRetryAt?: number;
};

type PaymentDebitEstimate = {
  nextHop: string;
  tokenId: number;
  amount: bigint;
};

const DISPUTE_RECOVERY_TX_TYPES = new Set<EntityTx['type']>([
  'prepareDispute',
  'disputeStart',
  'disputeFinalize',
  'crossJurisdictionForceSiblingDispute',
  'settle_execute',
  'settle_reject',
]);

const MAX_PENDING_FRAME_DEFERRAL_MS = 5_000;

type TxPaymentDebitSummary = {
  totals: Map<string, PaymentDebitEstimate>;
  hasUnfundableLeg: boolean;
};

/**
 * The most that the payment may take here. The real fee of a hub comes from its live profile, which a replay does not
 * have: it would select other payments than the journal holds, and the Runtime would not start.
 */
const resolveHtlcDebitCeiling = (
  { data: { amount, maxSenderDebit, route } }: Extract<EntityTx, { type: 'htlcPayment' }>,
): bigint | 'unfundable' | undefined => {
  if (typeof amount !== 'bigint' || amount <= 0n) return undefined;
  if (typeof maxSenderDebit === 'bigint' && maxSenderDebit < amount) return 'unfundable';
  if (!Array.isArray(route) || route.length < 2) return undefined;
  return route.length === 2 || typeof maxSenderDebit !== 'bigint' ? amount : maxSenderDebit;
};

const addPaymentDebit = (
  totals: Map<string, PaymentDebitEstimate>,
  nextHop: string,
  tokenId: number,
  amount: bigint,
): void => {
  const normalizedHop = nextHop.toLowerCase();
  const key = hopTokenReservationKey(normalizedHop, tokenId);
  const existing = totals.get(key);
  totals.set(key, {
    nextHop: normalizedHop,
    tokenId,
    amount: (existing?.amount ?? 0n) + amount,
  });
};

const commandAuthorLaneKey = (tx: EntityTx): string | null =>
  tx.type === 'entityCommand' && typeof tx.data.authorSignerId === 'string' && tx.data.authorSignerId.length > 0
    ? `${tx.data.boardHash}:${tx.data.boardEpoch}:${tx.data.authorSignerId}`.toLowerCase()
    : null;

const collectPaymentDebits = (
  txs: readonly EntityTx[],
  summary: TxPaymentDebitSummary = { totals: new Map(), hasUnfundableLeg: false },
): TxPaymentDebitSummary => {
  for (const tx of txs) {
    if (tx.type !== 'directPayment' && tx.type !== 'htlcPayment') {
      collectPaymentDebits(nestedEntityTxs(tx), summary);
      continue;
    }
    const nextHop = tx.data.route?.[1];
    if (typeof nextHop !== 'string' || !nextHop) continue;
    // A command without its debit is refused by its handler and reserves nothing.
    const debit = tx.type === 'htlcPayment' ? resolveHtlcDebitCeiling(tx)
      : tx.data.deliveryMode === 'trusted' ? tx.data.senderAmount
      : tx.data.amount;
    if (debit === 'unfundable') summary.hasUnfundableLeg = true;
    else if (typeof debit === 'bigint' && debit > 0n) addPaymentDebit(summary.totals, nextHop, tx.data.tokenId, debit);
  }
  return summary;
};

const CAPACITY_OR_DISPUTE_ESCAPE_TX_TYPES = new Set<EntityTx['type']>([
  ...DISPUTE_RECOVERY_TX_TYPES,
  'r2c',
  'extendCredit',
  'setAccountCreditPolicy',
  'requestCollateral',
  'settle_propose',
  'settle_approve',
]);

const containsTxOf = (types: ReadonlySet<EntityTx['type']>, state: EntityState, tx: EntityTx): boolean =>
  types.has(tx.type) || nestedOrApprovedTxs(state, tx).some(nested => containsTxOf(types, state, nested));

const expandCandidateWithStagedVotes = (
  state: EntityState,
  tx: EntityTx,
  stagedProposalVotes: ReadonlyMap<string, ReadonlySet<string>>,
): EntityTx[] => {
  if (stagedProposalVotes.size === 0) return getEffectiveHtlcFrameTxs(state, [tx]);
  const proposals = new Map(state.proposals);
  for (const [proposalId, voters] of stagedProposalVotes.entries()) {
    const proposal = state.proposals.get(proposalId);
    if (!proposal) continue;
    const votes = new Map(proposal.votes);
    for (const voter of voters) {
      if (!votes.has(voter)) votes.set(voter, { choice: 'yes', comment: '' });
    }
    proposals.set(proposalId, { ...proposal, votes });
  }
  return getEffectiveHtlcFrameTxs({ ...state, proposals }, [tx]);
};

const recordSelectedVote = (
  state: EntityState,
  tx: EntityTx,
  stagedProposalVotes: Map<string, Set<string>>,
): void => {
  if (tx.type === 'vote' && tx.data.choice === 'yes') {
    const proposal = state.proposals.get(tx.data.proposalId);
    if (!proposal) return;
    const voter = tx.data.voter.trim().toLowerCase();
    if (proposal.votes.has(voter)) return;
    let staged = stagedProposalVotes.get(tx.data.proposalId);
    if (!staged) {
      staged = new Set<string>();
      stagedProposalVotes.set(tx.data.proposalId, staged);
    }
    staged.add(voter);
    return;
  }
  for (const nested of nestedEntityTxs(tx)) {
    recordSelectedVote(state, nested, stagedProposalVotes);
  }
};

/** Since when the Account's own queue holds this payment back, if a valid time tells it. */
const queueBlockedSince = (account: AccountReplica | undefined): number | null => {
  const frame = account?.pendingFrame ?? ((account?.mempool?.length ?? 0) > 0 ? account?.currentFrame : undefined);
  return typeof frame?.timestamp === 'number' && frame.timestamp > 0 ? frame.timestamp : null;
};

const earliest = (left: number | null, right: number | null): number | null =>
  left === null ? right : right === null ? left : Math.min(left, right);

const evaluateCandidateLocalCapacity = (
  state: EntityState,
  totals: ReadonlyMap<string, PaymentDebitEstimate>,
  batchReserved: ReadonlyMap<string, bigint>,
  proposalTimestamp: number,
  authorHasDisputeEscape: boolean,
): { shouldDefer: boolean; committedByKey: Map<string, bigint>; nextHoldRetryAt: number | null } => {
  let allCommittedSufficient = true;
  let hasLocalBlock = false;
  let nextHoldRetryAt: number | null = null;
  const committedByKey = new Map<string, bigint>();
  for (const [key, estimate] of totals.entries()) {
    const reserved = batchReserved.get(key) ?? 0n;
    const committedAvail = committedAvailableOutboundCapacity(state, estimate.nextHop, estimate.tokenId, {
      batchReserved: reserved,
    });
    committedByKey.set(key, committedAvail);
    if (committedAvail < estimate.amount) allCommittedSufficient = false;
    const localAvail = localAvailableOutboundCapacity(state, estimate.nextHop, estimate.tokenId, reserved);
    const accountKey = findAccountKey(state, estimate.nextHop);
    const account = accountKey === null ? undefined : state.accounts.get(accountKey);
    const blockedSince = queueBlockedSince(account);
    const retryAt = blockedSince === null ? null : blockedSince + MAX_PENDING_FRAME_DEFERRAL_MS;
    const localAccountReady = account !== undefined
      && canProcessAccountTxForDisputeStatus(account.status)
      && !hasSignedSettlement(account);
    if (
      localAccountReady
      && !authorHasDisputeEscape
      && (retryAt === null || proposalTimestamp < retryAt)
      && committedAvail >= estimate.amount
      && localAvail < estimate.amount
    ) {
      hasLocalBlock = true;
      nextHoldRetryAt = earliest(nextHoldRetryAt, retryAt);
    }
  }
  const shouldDefer = allCommittedSufficient && hasLocalBlock;
  return { shouldDefer, committedByKey, nextHoldRetryAt: shouldDefer ? nextHoldRetryAt : null };
};

const deferPaymentsBlockedByLocalAccountQueues = (
  env: EntityRuntimeContext,
  state: EntityState,
  txs: EntityTx[],
): { txs: EntityTx[]; deferredCount: number; nextHoldRetryAt: number | null } => {
  const lastDisputeEscapeIndexByAuthor = new Map<string, number>();
  for (const [index, tx] of txs.entries()) {
    const authorKey = commandAuthorLaneKey(tx);
    if (authorKey === null) continue;
    if ([tx, ...getEffectiveHtlcFrameTxs(state, [tx])]
      .some(effective => containsTxOf(CAPACITY_OR_DISPUTE_ESCAPE_TX_TYPES, state, effective))) {
      lastDisputeEscapeIndexByAuthor.set(authorKey, index);
    }
  }
  const proposalTimestamp = typeof env?.state?.timestamp === 'number'
    ? resolveEntityProposalTimestamp(env, state)
    : state.timestamp;
  const batchReserved = new Map<string, bigint>();
  const deferredAuthors = new Set<string>();
  const stagedProposalVotes = new Map<string, Set<string>>();
  const selected: EntityTx[] = [];
  let deferredCount = 0;
  let nextHoldRetryAt: number | null = null;
  for (const [index, tx] of txs.entries()) {
    const authorKey = commandAuthorLaneKey(tx);
    if (authorKey !== null && deferredAuthors.has(authorKey)) {
      deferredCount += 1;
      continue;
    }
    const effectiveTxs = expandCandidateWithStagedVotes(state, tx, stagedProposalVotes);
    const { totals, hasUnfundableLeg } = collectPaymentDebits(effectiveTxs);
    if (totals.size === 0 || hasUnfundableLeg) {
      selected.push(tx);
      recordSelectedVote(state, tx, stagedProposalVotes);
      continue;
    }
    const authorHasDisputeEscape =
      [tx, ...effectiveTxs].some(effective => containsTxOf(DISPUTE_RECOVERY_TX_TYPES, state, effective))
      || (authorKey !== null && (lastDisputeEscapeIndexByAuthor.get(authorKey) ?? -1) >= index);
    const { shouldDefer, committedByKey, nextHoldRetryAt: candidateRetryAt } = evaluateCandidateLocalCapacity(
      state,
      totals,
      batchReserved,
      proposalTimestamp,
      authorHasDisputeEscape,
    );
    if (shouldDefer) {
      if (authorKey !== null) deferredAuthors.add(authorKey);
      deferredCount += 1;
      nextHoldRetryAt = earliest(nextHoldRetryAt, candidateRetryAt);
      continue;
    }
    selected.push(tx);
    recordSelectedVote(state, tx, stagedProposalVotes);
    for (const [key, estimate] of totals.entries()) {
      const committedAvail = committedByKey.get(key) ?? 0n;
      if (committedAvail >= estimate.amount) {
        batchReserved.set(key, (batchReserved.get(key) ?? 0n) + estimate.amount);
      }
    }
  }
  return { txs: selected, deferredCount, nextHoldRetryAt };
};

const applyJRangeBudgetToSelection = (selection: ProposableEntityTxSelection): ProposableEntityTxSelection => {
  const budgeted = selectEntityTxsWithinJRangeBudget(selection.txs);
  // Bound the candidate before materializing HTLC/profile context. The later
  // combined wire meter enforces the same cap without another full encode,
  // but feeding an unbounded backlog into context fitting is substantially
  // slower than this exact early prefix selection.
  const txs = selectEntityFrameTxsWithinByteBudget(budgeted.txs);
  const reason = selection.reason
    ?? (txs.length !== budgeted.txs.length ? 'ENTITY_FRAME_BYTE_BUDGET_DEFERRED'
      : budgeted.deferredJRangeCount > 0 ? 'J_RANGE_FRAME_BUDGET_DEFERRED'
      : undefined);
  return {
    ...selection,
    txs,
    ...(reason === undefined ? {} : { reason }),
  };
};

/**
 * An anchor start replaces the genesis fold, so it applies before any queued
 * work in its frame can create the local state it refuses.
 */
const withJAnchorFirst = (txs: EntityTx[]): EntityTx[] => {
  if (!txs.some(tx => tx.type === 'j_anchor')) return txs;
  return [...txs.filter(tx => tx.type === 'j_anchor'), ...txs.filter(tx => tx.type !== 'j_anchor')];
};

/**
 * Select only transactions whose authority prerequisites are already
 * committed. Deferred work remains in the replica mempool unchanged.
 */
export const selectProposableEntityTxs = async (
  env: EntityRuntimeContext,
  state: EntityState,
  mempool: EntityTx[],
): Promise<ProposableEntityTxSelection> => {
  const configBoardHash = await getEntityConfigBoardHash(env, state.config);
  const normalizedEntityId = state.entityId.toLowerCase();
  const selfRecord = resolveObserverCertifiedBoardRecord(state, getCertifiedBoardNodeStore(env), normalizedEntityId);
  const currentAuthorityReady = configBoardHash === normalizedEntityId || selfRecord?.boardHash === configBoardHash;
  const selfAuthorityRanges = mempool.flatMap(tx => {
    const target = tx.type === 'j_event' && getSelfAuthorityTargetFromJRange(tx, normalizedEntityId);
    return target ? [{ tx, target }] : [];
  });

  const latestRange = selfAuthorityRanges.at(-1);
  if (latestRange) {
    if (latestRange.target !== configBoardHash) {
      return getActivatedFrameConfig(env, state, [latestRange.tx])
        ? { txs: [latestRange.tx], currentAuthorityReady: true, reason: 'SELF_BOARD_ACTIVATION_PRIORITY' }
        : { txs: [], currentAuthorityReady, reason: 'SELF_BOARD_CONFIG_MISMATCH' };
    }
    return applyJRangeBudgetToSelection({
      txs: selfAuthorityRanges.map(entry => entry.tx),
      currentAuthorityReady,
      reason: currentAuthorityReady ? 'SELF_BOARD_ROTATION_PRIORITY' : 'SELF_BOARD_BOOTSTRAP_PRIORITY',
    });
  }
  if (!currentAuthorityReady) {
    return { txs: [], currentAuthorityReady: false, reason: 'SELF_BOARD_CERTIFICATION_REQUIRED' };
  }

  const withoutBoardConflicts = withoutCounterpartyBoardActivationConflicts(normalizedEntityId, mempool);
  const deferredForCounterpartyBoard = withoutBoardConflicts.length !== mempool.length;
  const proposable = withJAnchorFirst(withoutBoardConflicts);
  const phaseSelection = selectCrossJCommitPhaseTxs(proposable);
  const capacitySelection = deferPaymentsBlockedByLocalAccountQueues(env, state, phaseSelection.txs);
  const withoutPolicyConflicts = withoutCounterpartyCreditPolicyConflicts(state, capacitySelection.txs);
  const deferredForCounterpartyPolicy = withoutPolicyConflicts.length !== capacitySelection.txs.length;
  const holdRetryAt =
    withoutPolicyConflicts.length === 0
    && capacitySelection.deferredCount > 0
    && !deferredForCounterpartyBoard
    && !phaseSelection.deferredCrossJSetup
    && capacitySelection.nextHoldRetryAt !== null
      ? capacitySelection.nextHoldRetryAt
      : undefined;
  return applyJRangeBudgetToSelection({
    txs: withoutPolicyConflicts,
    currentAuthorityReady: true,
    ...(deferredForCounterpartyBoard
      ? { reason: 'COUNTERPARTY_BOARD_ACTIVATION_PRIORITY' }
      : phaseSelection.deferredCrossJSetup
        ? { reason: 'CROSS_J_ACCOUNT_COMMIT_PRIORITY' }
        : capacitySelection.deferredCount > 0
          ? { reason: 'LOCAL_ACCOUNT_QUEUE_CAPACITY_DEFERRED' }
          : deferredForCounterpartyPolicy
            ? { reason: 'COUNTERPARTY_CREDIT_POLICY_PRIORITY' }
            : {}),
    ...(holdRetryAt !== undefined ? { nextHoldRetryAt: holdRetryAt } : {}),
  });
};

export const isSelfBoardAuthorityTransitionFrame = async (
  env: EntityRuntimeContext,
  state: EntityState,
  entityTxs: EntityTx[],
): Promise<boolean> => {
  if (entityTxs.length === 0 || entityTxs.some(tx => tx.type !== 'j_event')) return false;
  const configBoardHash = await getEntityConfigBoardHash(env, state.config);
  if (configBoardHash === state.entityId.toLowerCase()) return false;
  const current = resolveObserverCertifiedBoardRecord(state, getCertifiedBoardNodeStore(env), state.entityId);
  if (current?.boardHash === configBoardHash) return false;
  const finalTarget = entityTxs
    .flatMap(tx => (tx.type === 'j_event' && getSelfAuthorityTargetFromJRange(tx, state.entityId)) || [])
    .at(-1);
  return finalTarget === configBoardHash;
};

export const validateProposedFrameLeader = (
  env: EntityRuntimeContext,
  state: EntityState,
  frame: EntityFrame,
): boolean => {
  if (!frame.leader || typeof frame.leader.proposerSignerId !== 'string') return false;
  const authorityState = getFrameAuthorityState(env, state, frame.txs, frame.height);
  if (authorityState !== state) {
    // Rules for the first frame of an incoming board; other frames proceed straight to
    // verifyEntityLeaderCertificate and verifyEntityRelayCertificate below.
    if (!Number.isSafeInteger(frame.leader.view) || frame.leader.view < 0) return false;
    if (frame.leader.view === 0) {
      if (
        frame.leader.certificate ||
        frame.leader.proposerSignerId.toLowerCase() !== authorityState.config.validators[0]?.toLowerCase()
      ) return false;
    } else if (!frame.leader.certificate && !frame.leader.relayCertificate) {
      return false;
    }
  }
  return verifyEntityLeaderCertificate(env, authorityState, frame) &&
    verifyEntityRelayCertificate(env, authorityState, frame);
};
