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
import type { EntityTx } from '../../../types/entity-tx';
import { findAccountKey } from '../../tx/account-key';
import type { EntityRuntimeContext } from '../../runtime-context';
import type { EntityState, EntityFrame } from '../../types';
import { selectCrossJCommitPhaseTxs } from '../../transition/cross-j-proposer-materialization';
import {
  selectEntityFrameTxByteBudgetWithMeter,
  type EntityFrameWirePrefixMeter,
} from '../frame';
import {
  verifyEntityLeaderCertificate,
  verifyEntityRelayCertificate,
} from '../leader/certificates';
import { getActivatedFrameConfig, getFrameAuthorityState } from '../authority/board-activation';
import { resolveEntityProposalTimestamp } from './clock';

const FOUNDATION_ENTITY_ID = `0x${'0'.repeat(63)}1`;

const getSelfAuthorityTargetFromJRange = (
  tx: Extract<EntityTx, { type: 'j_event' }>,
  entityId: string,
): string | null => {
  const normalizedEntityId = entityId.toLowerCase();
  let target: string | null = null;
  for (const block of tx.data.blocks) {
    for (const event of block.events) {
      if (event.type === 'FoundationBootstrapped' && normalizedEntityId === FOUNDATION_ENTITY_ID) {
        target = event.data.boardHash.toLowerCase();
      } else if (
        (event.type === 'EntityRegistered' || event.type === 'BoardActivated') &&
        event.data.entityId.toLowerCase() === normalizedEntityId
      ) {
        target = (event.type === 'EntityRegistered' ? event.data.boardHash : event.data.newBoardHash).toLowerCase();
      }
    }
  }
  return target;
};

/** Nested Entity transactions a frame applies through the same reducers. */
const nestedEntityTxs = (tx: EntityTx): readonly EntityTx[] =>
  tx.type === 'runtimeOutput' ? tx.data.entityTxs
  : tx.type === 'entityCommand' ? tx.data.txs
  : [];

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
    if (tx.type === 'j_anchor') {
      for (const record of tx.data.values.boardRecords) {
        const target = record.entityId.toLowerCase();
        if (target !== entityId) activated.add(target);
      }
      continue;
    }
    if (tx.type !== 'j_event') {
      collectCounterpartyBoardTransitions(nestedEntityTxs(tx), entityId, activated);
      continue;
    }
    for (const block of tx.data.blocks) {
      for (const event of block.events) {
        const target =
          event.type === 'BoardActivated' || event.type === 'EntityRegistered'
            ? event.data.entityId.toLowerCase()
            : event.type === 'FoundationBootstrapped'
              ? FOUNDATION_ENTITY_ID
              : null;
        if (target && target !== entityId) activated.add(target);
      }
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
  const activated = new Set<string>();
  collectCounterpartyBoardTransitions(txs, entityId.toLowerCase(), activated);
  if (activated.size === 0) return null;
  for (const tx of txs) {
    const conflict = findConflictingAccountInput(tx, activated);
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
  const activated = new Set<string>();
  collectCounterpartyBoardTransitions(txs, entityId.toLowerCase(), activated);
  if (activated.size === 0) return txs;
  return txs.filter(tx => !findConflictingAccountInput(tx, activated));
};

const collectCreditPolicyCounterpartiesFromEntityTx = (
  state: Pick<EntityState, 'proposals'>,
  tx: EntityTx,
  out: Set<string>,
): void => {
  if (tx.type === 'setAccountCreditPolicy') {
    const counterparty = String(tx.data.counterpartyEntityId ?? '').trim().toLowerCase();
    if (counterparty) out.add(counterparty);
    return;
  }
  if (tx.type === 'entityCommand') {
    for (const nested of tx.data.txs) collectCreditPolicyCounterpartiesFromEntityTx(state, nested, out);
    return;
  }
  if (tx.type === 'runtimeOutput') {
    for (const nested of tx.data.entityTxs) collectCreditPolicyCounterpartiesFromEntityTx(state, nested, out);
    return;
  }
  if (tx.type === 'propose' && tx.data.action.type === 'entity_transaction') {
    for (const nested of tx.data.action.data.txs) {
      collectCreditPolicyCounterpartiesFromEntityTx(state, nested, out);
    }
    return;
  }
  if (tx.type === 'vote' && tx.data.choice === 'yes') {
    const proposal = state.proposals.get(tx.data.proposalId);
    if (proposal?.action.type === 'entity_transaction') {
      for (const nested of proposal.action.data.txs) {
        collectCreditPolicyCounterpartiesFromEntityTx(state, nested, out);
      }
    }
  }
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
      continue;
    }
    if (tx.type === 'entityCommand') {
      const conflict = findCreditPolicyConflictInSequence(state, tx.data.txs, updated);
      if (conflict) return conflict;
      continue;
    }
    if (tx.type === 'runtimeOutput') {
      const conflict = findCreditPolicyConflictInSequence(state, tx.data.entityTxs, updated);
      if (conflict) return conflict;
      continue;
    }
    if (tx.type === 'propose' && tx.data.action.type === 'entity_transaction') {
      const conflict = findCreditPolicyConflictInSequence(state, tx.data.action.data.txs, updated);
      if (conflict) return conflict;
      continue;
    }
    if (tx.type === 'vote' && tx.data.choice === 'yes') {
      const proposal = state.proposals.get(tx.data.proposalId);
      if (proposal?.action.type === 'entity_transaction') {
        const conflict = findCreditPolicyConflictInSequence(state, proposal.action.data.txs, updated);
        if (conflict) return conflict;
      }
      continue;
    }
    collectCreditPolicyCounterpartiesFromEntityTx(state, tx, updated);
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
  wirePrefixMeter?: EntityFrameWirePrefixMeter;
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

const collectLeafPaymentDebit = (
  tx: EntityTx,
  summary: TxPaymentDebitSummary,
): void => {
  if (tx.type === 'directPayment') {
    const nextHop = tx.data.route?.[1];
    // A command without its debit is refused by its handler and reserves nothing.
    const debit = tx.data.deliveryMode === 'trusted' ? tx.data.senderAmount : tx.data.amount;
    if (typeof nextHop === 'string' && nextHop && typeof debit === 'bigint' && debit > 0n) {
      addPaymentDebit(summary.totals, nextHop, tx.data.tokenId, debit);
    }
    return;
  }
  if (tx.type === 'htlcPayment') {
    const nextHop = tx.data.route?.[1];
    if (typeof nextHop !== 'string' || !nextHop) return;
    const amount = resolveHtlcDebitCeiling(tx);
    if (amount === 'unfundable') {
      summary.hasUnfundableLeg = true;
      return;
    }
    if (amount !== undefined && amount > 0n) addPaymentDebit(summary.totals, nextHop, tx.data.tokenId, amount);
    return;
  }
  for (const nested of nestedEntityTxs(tx)) {
    collectLeafPaymentDebit(nested, summary);
  }
};

const collectTxPaymentDebits = (
  effectiveTxs: readonly EntityTx[],
): TxPaymentDebitSummary => {
  const summary: TxPaymentDebitSummary = {
    totals: new Map<string, PaymentDebitEstimate>(),
    hasUnfundableLeg: false,
  };
  for (const effective of effectiveTxs) {
    collectLeafPaymentDebit(effective, summary);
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

const containsDisputeRecoveryTx = (state: EntityState, tx: EntityTx): boolean => {
  if (DISPUTE_RECOVERY_TX_TYPES.has(tx.type)) return true;
  if (tx.type === 'propose' && tx.data.action.type === 'entity_transaction') {
    return tx.data.action.data.txs.some(nested => containsDisputeRecoveryTx(state, nested));
  }
  if (tx.type === 'vote' && tx.data.choice === 'yes') {
    const proposal = state.proposals.get(tx.data.proposalId);
    if (proposal?.action.type === 'entity_transaction') {
      return proposal.action.data.txs.some(nested => containsDisputeRecoveryTx(state, nested));
    }
  }
  return nestedEntityTxs(tx).some(nested => containsDisputeRecoveryTx(state, nested));
};

const containsCapacityOrDisputeEscapeTx = (state: EntityState, tx: EntityTx): boolean => {
  if (CAPACITY_OR_DISPUTE_ESCAPE_TX_TYPES.has(tx.type)) return true;
  if (tx.type === 'propose' && tx.data.action.type === 'entity_transaction') {
    return tx.data.action.data.txs.some(nested => containsCapacityOrDisputeEscapeTx(state, nested));
  }
  if (tx.type === 'vote' && tx.data.choice === 'yes') {
    const proposal = state.proposals.get(tx.data.proposalId);
    if (proposal?.action.type === 'entity_transaction') {
      return proposal.action.data.txs.some(nested => containsCapacityOrDisputeEscapeTx(state, nested));
    }
  }
  return nestedEntityTxs(tx).some(nested => containsCapacityOrDisputeEscapeTx(state, nested));
};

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
    const pendingFrameStalled = typeof account?.pendingFrame?.timestamp === 'number'
      && account.pendingFrame.timestamp > 0
      && proposalTimestamp - account.pendingFrame.timestamp >= MAX_PENDING_FRAME_DEFERRAL_MS;
    const queueStalled = pendingFrameStalled
      || (!account?.pendingFrame
        && (account?.mempool?.length ?? 0) > 0
        && typeof account?.currentFrame?.timestamp === 'number'
        && account.currentFrame.timestamp > 0
        && proposalTimestamp - account.currentFrame.timestamp >= MAX_PENDING_FRAME_DEFERRAL_MS);
    const localAccountReady = account !== undefined
      && canProcessAccountTxForDisputeStatus(account.status)
      && !hasSignedSettlement(account);
    if (
      localAccountReady
      && !authorHasDisputeEscape
      && !queueStalled
      && committedAvail >= estimate.amount
      && localAvail < estimate.amount
    ) {
      hasLocalBlock = true;
      const blockingTimestamp = typeof account?.pendingFrame?.timestamp === 'number' && account.pendingFrame.timestamp > 0
        ? account.pendingFrame.timestamp
        : (!account?.pendingFrame
            && (account?.mempool?.length ?? 0) > 0
            && typeof account?.currentFrame?.timestamp === 'number'
            && account.currentFrame.timestamp > 0)
          ? account.currentFrame.timestamp
          : null;
      if (blockingTimestamp !== null) {
        const retryAt = blockingTimestamp + MAX_PENDING_FRAME_DEFERRAL_MS;
        if (nextHoldRetryAt === null || retryAt < nextHoldRetryAt) nextHoldRetryAt = retryAt;
      }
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
  const candidates = txs.map(tx => ({
    tx,
    authorKey: commandAuthorLaneKey(tx),
  }));
  const lastDisputeEscapeIndexByAuthor = new Map<string, number>();
  for (const [index, candidate] of candidates.entries()) {
    if (candidate.authorKey === null) continue;
    if (
      getEffectiveHtlcFrameTxs(state, [candidate.tx]).some(effective => containsCapacityOrDisputeEscapeTx(state, effective))
      || containsCapacityOrDisputeEscapeTx(state, candidate.tx)
    ) {
      lastDisputeEscapeIndexByAuthor.set(candidate.authorKey, index);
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
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    if (!candidate) continue;
    const { tx, authorKey } = candidate;
    if (authorKey !== null && deferredAuthors.has(authorKey)) {
      deferredCount += 1;
      continue;
    }
    const effectiveTxs = expandCandidateWithStagedVotes(state, tx, stagedProposalVotes);
    const { totals, hasUnfundableLeg } = collectTxPaymentDebits(effectiveTxs);
    if (totals.size === 0 || hasUnfundableLeg) {
      selected.push(tx);
      recordSelectedVote(state, tx, stagedProposalVotes);
      continue;
    }
    const authorHasDisputeEscape =
      containsDisputeRecoveryTx(state, tx)
      || effectiveTxs.some(effective => containsDisputeRecoveryTx(state, effective))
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
      if (candidateRetryAt !== null && (nextHoldRetryAt === null || candidateRetryAt < nextHoldRetryAt)) {
        nextHoldRetryAt = candidateRetryAt;
      }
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
  const frameBudget = selectEntityFrameTxByteBudgetWithMeter(budgeted.txs);
  const frameBudgetedTxs = frameBudget.txs;
  const deferredByFrameBytes = frameBudgetedTxs.length !== budgeted.txs.length;
  if (budgeted.deferredJRangeCount === 0 && !deferredByFrameBytes) {
    return { ...selection, txs: frameBudgetedTxs, wirePrefixMeter: frameBudget.meter };
  }
  return {
    ...selection,
    txs: frameBudgetedTxs,
    wirePrefixMeter: frameBudget.meter,
    ...(selection.reason
      ? {}
      : { reason: deferredByFrameBytes ? 'ENTITY_FRAME_BYTE_BUDGET_DEFERRED' : 'J_RANGE_FRAME_BUDGET_DEFERRED' }),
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
  const jRanges = mempool.filter((tx): tx is Extract<EntityTx, { type: 'j_event' }> => tx.type === 'j_event');
  const selfAuthorityRanges = jRanges
    .map(tx => ({ tx, target: getSelfAuthorityTargetFromJRange(tx, normalizedEntityId) }))
    .filter((entry): entry is { tx: Extract<EntityTx, { type: 'j_event' }>; target: string } => Boolean(entry.target));

  if (selfAuthorityRanges.length > 0) {
    const latestRange = selfAuthorityRanges.at(-1);
    if (!latestRange) throw new Error('SELF_BOARD_AUTHORITY_RANGE_MISSING');
    const latestTarget = latestRange.target;
    if (latestTarget !== configBoardHash) {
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
    .map(tx => getSelfAuthorityTargetFromJRange(tx as Extract<EntityTx, { type: 'j_event' }>, state.entityId))
    .filter((target): target is string => Boolean(target))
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
    const firstLeader = authorityState.config.validators[0];
    if (frame.leader.view === 0) {
      if (
        !firstLeader ||
        frame.leader.certificate ||
        frame.leader.proposerSignerId.toLowerCase() !== firstLeader.toLowerCase()
      ) return false;
    } else if (!frame.leader.certificate && !frame.leader.relayCertificate) {
      return false;
    }
  }
  return Boolean(
    frame.leader &&
    verifyEntityLeaderCertificate(env, authorityState, frame) &&
    verifyEntityRelayCertificate(env, authorityState, frame)
  );
};
