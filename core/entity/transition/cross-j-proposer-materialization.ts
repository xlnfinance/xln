import { haltRuntimeFailure } from "../../protocol/errors/failure-taxonomy";
import { compareStableText } from '../../protocol/serialization';
import { LIMITS } from '../../config/constants';

import {
  buildCrossJurisdictionPullReveal,
  buildPreparedCrossJurisdictionRoute,
  crossJurisdictionLegPull,
  getCrossJurisdictionCommittedFillAmounts,
  deriveCrossJurisdictionPrivateSeed,
} from '../../extensions/cross-j';
import { MAX_ACCOUNT_FRAME_TXS } from '../../account/consensus/frame/hash';
import { isLateOpeningAccountTx } from '../../account/consensus/dispute/deadline-policy';
import type { AccountReplica, AccountTx } from '../../types/account';
import type { CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';
import type { EntityReplica, EntityState } from '../types';
import type { EntityRuntimeContext } from '../runtime-context';
import type { EntityTx } from '../../types/entity-tx';
import { hasPendingLocalJEvent } from '../../jurisdiction/machine/history/j-prefix-consensus';
import { findAccountKey, normalizeEntityRef } from '../tx/account-key';
import { isCrossJOpeningLate, isCrossJSourceRevealLate } from '../../extensions/cross-j/deadlines';
import { getCrossJurisdictionLocalUsdCapError } from '../../extensions/cross-j/orderbook';
import { accountHasCrossPullCloseQueued } from '../tx/j-events-htlc/cross-jurisdiction-helpers';
import { isSourceRevealUnderway } from '../tx/j-events-htlc';
import { getAccountPerspective } from '../../account/state/perspective';
import { queuedTokenDebit } from '../tx/handlers/account/orderbook/same/pass';
import { getNewPullSlotError, getPullCapacityError } from '../../account/tx/handlers/settlement/pull';
import { getSignedSettlementWorkspaceTxError } from '../../account/tx/handlers/settlement/transition';
import { firstSeatSignsAlone } from '../../hanko/codec';

const nestedTxs = (tx: EntityTx): readonly EntityTx[] =>
  tx.type === 'entityCommand'
    ? tx.data.txs
    : tx.type === 'runtimeOutput' && tx.data.protocol === 'cross-j'
      ? tx.data.entityTxs
      : [tx];

const pendingOrderIds = (replica: EntityReplica, txs: readonly EntityTx[]): Set<string> => {
  const ids = new Set<string>();
  for (const tx of [...replica.mempool, ...txs]) {
    for (const nested of nestedTxs(tx)) {
      if (nested.type === 'materializeCrossJurisdictionSwap') ids.add(`setup:${nested.data.route.orderId}`);
      if (nested.type === 'registerCrossJurisdictionSwap') ids.add(`setup:${nested.data.route.orderId}`);
      if (nested.type === 'materializeCrossJurisdictionClear') ids.add(`clear:${nested.data.orderId}`);
    }
  }
  return ids;
};

export const entityTxContainsAccountTransition = (tx: EntityTx): boolean =>
  nestedTxs(tx).some(
    nested =>
      nested.type === 'crossJurisdictionFillNotice' ||
      nested.type === 'accountInput',
  );

const entityTxContainsCrossJMaterialization = (tx: EntityTx): boolean =>
  nestedTxs(tx).some(
    nested => nested.type === 'materializeCrossJurisdictionSwap' || nested.type === 'materializeCrossJurisdictionClear',
  );

const entityTxContainsCrossJRegistration = (tx: EntityTx): boolean =>
  nestedTxs(tx).some(nested => nested.type === 'registerCrossJurisdictionSwap');

export const entityTxContainsCrossJSetup = (tx: EntityTx): boolean =>
  entityTxContainsCrossJMaterialization(tx) || entityTxContainsCrossJRegistration(tx);

type CrossJCommitPhaseSelection = Readonly<{
  txs: EntityTx[];
  deferredCrossJSetup: boolean;
}>;

/**
 * Account ACKs free both sibling Accounts for their next proposal. A queued
 * cross-j setup in that same Entity frame can enqueue a fresh route after only
 * one sibling has been freed, producing an unmatched Account leg.
 *
 * Defer the materialization command and every later command by the same author
 * so signed command nonces remain a contiguous prefix. Other authors and
 * protocol inputs remain independently proposable.
 */
export const selectCrossJCommitPhaseTxs = (txs: readonly EntityTx[]): CrossJCommitPhaseSelection => {
  if (!txs.some(entityTxContainsAccountTransition) || !txs.some(entityTxContainsCrossJSetup)) {
    return { txs: [...txs], deferredCrossJSetup: false };
  }

  const deferredAuthors = new Set<string>();
  const selected: EntityTx[] = [];
  for (const tx of txs) {
    if (tx.type === 'entityCommand') {
      const author = `${tx.data.boardHash}:${tx.data.boardEpoch}:${tx.data.authorSignerId}`.toLowerCase();
      if (deferredAuthors.has(author) || entityTxContainsCrossJSetup(tx)) {
        deferredAuthors.add(author);
        continue;
      }
    } else if (entityTxContainsCrossJSetup(tx)) {
      continue;
    }
    selected.push(tx);
  }
  return { txs: selected, deferredCrossJSetup: true };
};

type CrossJSiblingAccount = Readonly<{
  entityId: string;
  signerId: string;
  accountId: string;
}>;

const pairedCrossJSiblingAccount = (localEntityId: string, route: CrossJurisdictionSwapRoute): CrossJSiblingAccount => {
  const local = normalizeEntityRef(localEntityId);
  if (local === normalizeEntityRef(route.source.entityId)) {
    return {
      entityId: normalizeEntityRef(route.target.counterpartyEntityId),
      signerId: normalizeEntityRef(route.targetSignerId),
      accountId: normalizeEntityRef(route.target.entityId),
    };
  }
  if (local === normalizeEntityRef(route.source.counterpartyEntityId)) {
    return {
      entityId: normalizeEntityRef(route.target.entityId),
      signerId: normalizeEntityRef(route.targetHubSignerId),
      accountId: normalizeEntityRef(route.target.counterpartyEntityId),
    };
  }
  if (local === normalizeEntityRef(route.target.entityId)) {
    return {
      entityId: normalizeEntityRef(route.source.counterpartyEntityId),
      signerId: normalizeEntityRef(route.sourceHubSignerId),
      accountId: normalizeEntityRef(route.source.entityId),
    };
  }
  if (local === normalizeEntityRef(route.target.counterpartyEntityId)) {
    return {
      entityId: normalizeEntityRef(route.source.entityId),
      signerId: normalizeEntityRef(route.sourceSignerId),
      accountId: normalizeEntityRef(route.source.counterpartyEntityId),
    };
  }
  throw haltRuntimeFailure("CROSS_J_OPENING_LOCAL_ROLE_INVALID", `CROSS_J_OPENING_LOCAL_ROLE_INVALID:${route.orderId}:${local}`);
};

const siblingKey = (sibling: CrossJSiblingAccount): string =>
  `${sibling.entityId}:${sibling.signerId}:${sibling.accountId}`;

const siblingReplica = (env: EntityRuntimeContext, entityId: string, signerId: string): EntityReplica | undefined =>
  [...env.state.eReplicas.values()].find(candidate =>
    normalizeEntityRef(candidate.entityId) === entityId && normalizeEntityRef(candidate.signerId) === signerId);

const accountOf = (state: EntityState, counterpartyId: string): AccountReplica | undefined => {
  const key = findAccountKey(state, counterpartyId);
  return key ? state.accounts.get(key) : undefined;
};

/** Cross-market orders this Account can still open beside its committed ones and those in `uncommitted`. */
const freeOpeningPlaces = (account: AccountReplica, uncommitted: readonly AccountTx[]): number => {
  let places = LIMITS.MAX_ACCOUNT_CROSS_J_SWAP_OFFERS;
  for (const pull of account.state.pulls?.values() ?? []) if (pull.crossJurisdiction) places -= 1;
  for (const tx of uncommitted) if (tx.type === 'cross_pull_lock') places -= 1;
  return places;
};

/** A signed settlement freezes the Account until its submission, queued behind, ends it. A disputed one never proposes. */
const canProposeNow = (account: AccountReplica, tx: AccountTx): boolean =>
  (account.status ?? 'active') === 'active' && getSignedSettlementWorkspaceTxError(account, tx) === undefined;

/**
 * Admission saw room for this lock, but the payer may spend or revoke it before the proposal.
 * Admission never queues a lock without a funded row, so a missing row is not that race.
 * A frame on its way to the peer already spends its debits.
 * Openings commit one by one, so an earlier one, even still on its way to the peer, may take the last place.
 */
const hasOpeningRoom = (account: AccountReplica, { data: { leg, route } }: PullLockTx): boolean => {
  const uncommitted = account.pendingFrame?.accountTxs ?? [];
  const pull = crossJurisdictionLegPull(route, leg);
  if (freeOpeningPlaces(account, uncommitted) <= 0) return false;
  if (!pull || getNewPullSlotError(account.state, pull.pullId, route.orderId) !== null) return false;
  const { tokenId, signedAmount: amount } = pull;
  return account.state.deltas.get(tokenId) === undefined
    || getPullCapacityError(account.state, tokenId, amount, queuedTokenDebit(
      account, uncommitted, tokenId, amount < 0n)) === null;
};

/** Both siblings skip an order that fits only one of them, or one proposes a leg its pair cannot join yet. */
const openingStillFits = (account: AccountReplica, openingTxs: readonly AccountTx[]): boolean =>
  openingTxs.every(tx => canProposeNow(account, tx) && (tx.type !== 'cross_pull_lock' || hasOpeningRoom(account, tx)));

type PullLockTx = Extract<AccountTx, { type: 'cross_pull_lock' }>;

// Order ids are exact: two that differ only in letter case are two orders, never one cohort.
const crossJOpeningOrderId = (tx: AccountTx): string | undefined =>
  tx.type === 'cross_pull_lock' ? tx.data.route.orderId : undefined;

const closeOrderId = (tx: AccountTx): string | undefined =>
  tx.type === 'cross_pull_close' ? tx.data.crossJurisdiction.orderId : undefined;

/** The order of this lock or close did not open here, so nothing of it waits for the sibling. */
const isOfEndedOrder = (state: EntityState, tx: AccountTx): boolean => {
  const orderId = crossJOpeningOrderId(tx) ?? closeOrderId(tx);
  return orderId !== undefined && state.crossJurisdictionSwaps?.get(orderId)?.openingRefusal !== undefined;
};

const sameOrders = (left: ReadonlySet<string>, right: ReadonlySet<string>): boolean =>
  left.size === right.size && [...left].every(orderId => right.has(orderId));

const selectOpeningTxs = (txs: readonly AccountTx[], orderIds: ReadonlySet<string>): AccountTx[] =>
  txs.filter(tx => {
    const orderId = crossJOpeningOrderId(tx);
    return orderId !== undefined && orderIds.has(orderId);
  });

type CrossJLegs = Readonly<{ sibling: CrossJSiblingAccount; openings: Set<string>; closes: Set<string> }>;

/** The cross-market legs among `txs` of one Account, by the sibling Account that must carry the other half. */
const crossJLegs = (state: EntityState, txs: readonly AccountTx[]): CrossJLegs[] => {
  const legs = new Map<string, CrossJLegs>();
  for (const tx of txs) {
    const orderId = crossJOpeningOrderId(tx) ?? closeOrderId(tx);
    const route = tx.type === 'cross_pull_lock' ? tx.data.route
      : tx.type === 'cross_pull_close' ? state.crossJurisdictionSwaps?.get(tx.data.crossJurisdiction.orderId) : undefined;
    if (orderId === undefined || !route) continue;
    const sibling = pairedCrossJSiblingAccount(state.entityId, route);
    if (!sibling.entityId || !sibling.signerId || !sibling.accountId) {
      throw haltRuntimeFailure("CROSS_J_OPENING_SIBLING_BINDING_REQUIRED", `CROSS_J_OPENING_SIBLING_BINDING_REQUIRED:${orderId}`);
    }
    const key = siblingKey(sibling);
    const leg = legs.get(key) ?? { sibling, openings: new Set<string>(), closes: new Set<string>() };
    (tx.type === 'cross_pull_lock' ? leg.openings : leg.closes).add(orderId);
    legs.set(key, leg);
  }
  return [...legs.values()].sort((left, right) => compareStableText(siblingKey(left.sibling), siblingKey(right.sibling)));
};

const counterpartyOf = (state: EntityState, account: AccountReplica): string => {
  const from = normalizeEntityRef(account.proofHeader.fromEntity);
  return from === normalizeEntityRef(state.entityId) ? normalizeEntityRef(account.proofHeader.toEntity) : from;
};

/** The legs among `txs` whose other half belongs to this exact Account. */
const legsFor = (state: EntityState, txs: readonly AccountTx[], entityId: string, accountId: string): CrossJLegs | undefined =>
  crossJLegs(state, txs).find(({ sibling }) =>
    sibling.entityId === normalizeEntityRef(entityId) && sibling.accountId === normalizeEntityRef(accountId));

/** The legs that a sibling already froze in its pending frame for this Account. */
const frozenLegs = (
  env: EntityRuntimeContext,
  state: EntityState,
  account: AccountReplica,
  localMempool: readonly AccountTx[] = account.mempool,
): CrossJLegs | undefined => {
  for (const { sibling } of crossJLegs(state, localMempool)) {
    const replica = siblingReplica(env, sibling.entityId, sibling.signerId);
    const pending = replica && accountOf(replica.state, sibling.accountId)?.pendingFrame;
    if (!replica || !pending) continue;
    const halves = pending.accountTxs.filter(tx => !isOfEndedOrder(replica.state, tx));
    const legs = legsFor(replica.state, halves, state.entityId, counterpartyOf(state, account));
    if (legs) return legs;
  }
  return undefined;
};

// One order per cohort keeps both Accounts on the same proof-gas boundary;
// later arrivals cannot change a sibling's already selected opening.
const fitOpeningCohort = (
  localAccount: AccountReplica,
  siblingAccount: AccountReplica,
  candidateOrderIds: readonly string[],
  localMempool: readonly AccountTx[] = localAccount.mempool,
): Set<string> => {
  for (const orderId of candidateOrderIds) {
    const oneOrder = new Set([orderId]);
    const local = selectOpeningTxs(localMempool, oneOrder);
    const sibling = selectOpeningTxs(siblingAccount.mempool, oneOrder);
    if (local.length === 0 || sibling.length === 0) continue;
    if (!openingStillFits(localAccount, local) || !openingStillFits(siblingAccount, sibling)) continue;
    if (local.length > MAX_ACCOUNT_FRAME_TXS || sibling.length > MAX_ACCOUNT_FRAME_TXS) break;
    return oneOrder;
  }
  return new Set();
};

/**
 * The exact replica and Account whose pending frame carries the other half of `txs`. A wallet refuses a pair
 * whole, so a leg that lost its height to the user's own frame returns alone while its sibling already left.
 */
export const pendingCrossJSiblingLeg = (
  env: EntityRuntimeContext,
  { fromEntityId, toEntityId }: { fromEntityId: string; toEntityId: string },
  txs: readonly AccountTx[],
): { replica: EntityReplica; counterparty: string } | undefined => {
  const local = [...env.state.eReplicas.values()].find(({ entityId }) => normalizeEntityRef(entityId) === normalizeEntityRef(fromEntityId));
  const [leg, ...others] = local ? crossJLegs(local.state, txs) : [];
  if (!leg || others.length > 0) return undefined;
  const replica = siblingReplica(env, leg.sibling.entityId, leg.sibling.signerId);
  if (!replica) return undefined;
  const account = accountOf(replica.state, leg.sibling.accountId);
  if (!account?.pendingFrame || !account.pendingAccountInput || (account.status ?? 'active') !== 'active') return undefined;
  const half = legsFor(replica.state, account.pendingFrame.accountTxs, fromEntityId, toEntityId);
  return half && sameOrders(half.openings, leg.openings) && sameOrders(half.closes, leg.closes)
    ? { replica, counterparty: leg.sibling.accountId } : undefined;
};

/**
 * Select what one Account may propose beside its siblings. A wallet commits both halves of a cross-market
 * opening or close or neither, so both siblings must freeze halves of the same orders:
 * - a sibling froze halves for this Account: propose exactly those, or no half until they can go;
 * - otherwise propose a half only while the other one is queued too. Closes go first: they free capacity.
 *
 * A half waits for its sibling only while the order can still open. A lock that came up too late or without room is
 * ordinary work: its own proposal drops it and ends the order in both siblings. A half of an order that is over goes
 * alone, so that the wallet refuses it and the person sees the reason. It shares its frame with nothing, because its
 * mark speaks for the whole frame.
 * Counterexample: one half is dropped, and the other then waits for it without an end.
 *
 * `undefined` means this is an ordinary Account proposal. A half that cannot go yet never holds back other
 * work. `null` means nothing but such halves is queued.
 */
export const selectCrossJOpeningAccountProposalTxs = (
  env: EntityRuntimeContext,
  state: EntityState,
  account: AccountReplica,
  now = state.timestamp,
  stagedTxs: readonly AccountTx[] = [],
): AccountTx[] | null | undefined => {
  // Include stagedTxs for the LOCAL Account only so workers > 0 matches workers === 0;
  // sibling reads stay on siblingAccount.mempool to preserve SELECTION_NOT_IN_MEMPOOL.
  const localMempool = stagedTxs.length > 0 ? [...account.mempool, ...stagedTxs] : account.mempool;
  const opensNothing = (tx: AccountTx): boolean => tx.type === 'cross_pull_lock'
    && (isLateOpeningAccountTx(tx, now) || (canProposeNow(account, tx) && !hasOpeningRoom(account, tx)));
  const waitsForSibling = (tx: AccountTx): boolean => !isOfEndedOrder(state, tx) && !opensNothing(tx);
  const lone = localMempool.find(tx =>
    isOfEndedOrder(state, tx) && !opensNothing(tx) && canProposeNow(account, tx));
  if (lone) return [lone];
  const localLegs = crossJLegs(state, localMempool.filter(waitsForSibling));
  if (localLegs.length === 0) return undefined;
  const paired = new Set(localLegs.flatMap(leg => [...leg.closes]));
  const closesAndOtherWork = (closes: ReadonlySet<string>): AccountTx[] | null => {
    const selected = localMempool.filter(tx => {
      if (crossJOpeningOrderId(tx) !== undefined) return !waitsForSibling(tx);
      const orderId = closeOrderId(tx);
      return orderId === undefined || !paired.has(orderId) || closes.has(orderId);
    });
    return selected.length > 0 ? selected : null;
  };

  const frozen = frozenLegs(env, state, account, localMempool);
  if (frozen) {
    const openings = selectOpeningTxs(localMempool, frozen.openings);
    const queued = new Set(localLegs.flatMap(leg => [...leg.openings, ...leg.closes]));
    if (![...frozen.openings, ...frozen.closes].every(orderId => queued.has(orderId))) return closesAndOtherWork(new Set());
    if (frozen.openings.size === 0) return closesAndOtherWork(frozen.closes);
    return openingStillFits(account, openings) ? openings : closesAndOtherWork(new Set());
  }

  for (const { sibling, openings, closes } of localLegs) {
    const reciprocal = siblingReplica(env, sibling.entityId, sibling.signerId);
    if (!reciprocal) throw haltRuntimeFailure("CROSS_J_OPENING_SIBLING_REPLICA_MISSING", `CROSS_J_OPENING_SIBLING_REPLICA_MISSING:${siblingKey(sibling)}`);
    const siblingAccount = accountOf(reciprocal.state, sibling.accountId);
    // A sibling with no Account to the route's user can never post the
    // reciprocal leg: the user chose that counterparty, so wait
    // instead of a Runtime halt: only the user loses time. Rust waits too.
    if (!siblingAccount) continue;
    // The sibling applies its chain events before its leg, and one of them may close its Account.
    if (hasPendingLocalJEvent(reciprocal.state, reciprocal.jHistory)) continue;
    // It must answer another Account first, and only then this one.
    if (frozenLegs(env, reciprocal.state, siblingAccount)) continue;
    const queued = legsFor(reciprocal.state, siblingAccount.mempool, state.entityId, counterpartyOf(state, account));
    if (!queued) continue;
    const commonCloses = [...closes].filter(orderId => queued.closes.has(orderId));
    if (commonCloses.length > 0 && (siblingAccount.status ?? 'active') === 'active') return closesAndOtherWork(new Set(commonCloses));
    const commonOpenings = [...openings].filter(orderId => queued.openings.has(orderId)).sort(compareStableText);
    const opening = fitOpeningCohort(account, siblingAccount, commonOpenings, localMempool);
    if (opening.size > 0) return selectOpeningTxs(localMempool, opening);
  }
  return closesAndOtherWork(new Set());
};

/**
 * Registration refuses a leg without room, and the pair's other leg would then wait alone forever.
 * So an intent is materialized only while both legs have capacity and a place beside everything
 * uncommitted and every opening already on its way to registration. The user names the target Hub: an unknown one has no room.
 * The user's device answers both legs in one step, so that both locks stand or neither does. A board whose first seat
 * needs another signature cannot: that one comes later, from another device. Such an intent ends unopened, and no Account holds it.
 */
const createOpeningRoom = (env: EntityRuntimeContext, state: EntityState) => {
  const planned = new Map<string, bigint>();
  const legs = ({ source, target, targetHubSignerId }: CrossJurisdictionSwapRoute) => [
    { state, peer: source.entityId, payer: source.entityId, ...source },
    {
      state: siblingReplica(env, normalizeEntityRef(target.entityId), normalizeEntityRef(targetHubSignerId))?.state,
      peer: target.counterpartyEntityId, payer: target.entityId, ...target,
    },
  ].map(({ state: owner, peer, payer, tokenId, amount }) => ({
    account: owner && accountOf(owner, peer), payer, tokenId, amount,
    key: `${payer}:${peer}:${tokenId}`, placeKey: `${payer}:${peer}`,
  }));
  return {
    reserve: (route: CrossJurisdictionSwapRoute): void => {
      for (const { key, placeKey, amount } of legs(route)) {
        planned.set(key, (planned.get(key) ?? 0n) + amount);
        planned.set(placeKey, (planned.get(placeKey) ?? 0n) + 1n);
      }
    },
    fits: (route: CrossJurisdictionSwapRoute): boolean => legs(route).every(({ account, payer, tokenId, amount, key, placeKey }) => {
      if (!account || (account.counterpartyFrameHanko && !firstSeatSignsAlone(account.counterpartyFrameHanko))) return false;
      const payerIsLeft = getAccountPerspective(account.state, normalizeEntityRef(payer)).iAmLeft;
      const uncommitted = [...(account.pendingFrame?.accountTxs ?? []), ...account.mempool];
      if (freeOpeningPlaces(account, uncommitted) <= Number(planned.get(placeKey) ?? 0n)) return false;
      const reserved = queuedTokenDebit(account, uncommitted, tokenId, payerIsLeft) + (planned.get(key) ?? 0n);
      return getPullCapacityError(account.state, tokenId, payerIsLeft ? -amount : amount, reserved) === null;
    }),
  };
};

/**
 * Raw source-user intent is already durable before this runs. The source-hub
 * default proposer owns the private ladder seed and publishes only public
 * commitments in an ordinary signed command. Validators replay those exact
 * bytes and never read validator-local seeds.
 */
export const appendDefaultProposerCrossJMaterializations = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  txs: readonly EntityTx[],
): EntityTx[] => {
  const defaultProposer = normalizeEntityRef(replica.state.config.validators[0]);
  if (!defaultProposer || normalizeEntityRef(replica.signerId) !== defaultProposer) return [...txs];

  // Registration and Account ACK/frame application are commit phases of an
  // already-materialized envelope. Pulling a new local intent into either
  // phase can free one sibling Account first and append that route to only one
  // proposal. The peer then correctly rejects the unmatched money leg and both
  // accounts remain pending forever. Keep every commit phase separate from
  // preparation; the next ordinary wake/input materializes both legs together.
  const isCommitPhase = txs.some(tx =>
    entityTxContainsAccountTransition(tx) ||
    nestedTxs(tx).some(nested => nested.type === 'registerCrossJurisdictionSwap')
  );
  if (isCommitPhase) return [...txs];

  const pending = pendingOrderIds(replica, txs);
  const additions: EntityTx[] = [];
  const routes = [...(replica.state.crossJurisdictionSwaps?.values() ?? [])]
    .sort((left, right) => compareStableText(left.orderId, right.orderId));
  const room = createOpeningRoom(env, replica.state);
  for (const route of routes) {
    const registering = route.status === 'target_prepared' || (route.status === 'intent' && pending.has(`setup:${route.orderId}`));
    if (registering && !isCrossJOpeningLate(route, env.state.timestamp)) room.reserve(route);
  }
  for (const route of routes) {
    if (
      route.status !== 'intent' ||
      route.sourcePull ||
      route.targetPull ||
      pending.has(`setup:${route.orderId}`) ||
      normalizeEntityRef(route.source.counterpartyEntityId) !== normalizeEntityRef(replica.entityId) ||
      // Preparing it now would halt the hub (CROSS_J_OPENING_TOO_LATE).
      isCrossJOpeningLate(route, env.state.timestamp) ||
      !room.fits(route)
    ) continue;
    let capError: string | null;
    try {
      capError = getCrossJurisdictionLocalUsdCapError(replica.state, route);
    } catch {
      continue;
    }
    if (capError) continue;
    room.reserve(route);
    const preparedRoute = buildPreparedCrossJurisdictionRoute(route, {
      runtimeSeed: env.runtimeSeed,
      now: env.state.timestamp,
    });
    additions.push({
      type: 'materializeCrossJurisdictionSwap',
      data: { proposerSignerId: replica.signerId, route: preparedRoute },
    });
    pending.add(`setup:${route.orderId}`);
  }

  for (const route of routes) {
    if (
      route.status !== 'clear_requested' ||
      !route.sourcePull ||
      !route.targetPull ||
      pending.has(`clear:${route.orderId}`) ||
      normalizeEntityRef(route.source.counterpartyEntityId) !== normalizeEntityRef(replica.entityId)
    ) continue;
    const { fillRatio } = getCrossJurisdictionCommittedFillAmounts(route);
    if (fillRatio <= 0) continue;
    const accountId = findAccountKey(replica.state, route.source.entityId);
    const account = accountId ? replica.state.accounts.get(accountId) : undefined;
    if (
      !accountId ||
      !account ||
      !account.state.pulls?.has(route.sourcePull.pullId) ||
      accountHasCrossPullCloseQueued(account, route.sourcePull.pullId)
    ) continue;
    const status = account.status ?? 'active';
    if (status === 'disputed' && account.activeDispute) {
      if (
        isCrossJSourceRevealLate(account, Math.floor(env.state.timestamp / 1000)) ||
        isSourceRevealUnderway(replica.state, route)
      ) continue;
    } else if (status !== 'active') {
      continue;
    }
    const reveal = buildCrossJurisdictionPullReveal(
      route,
      fillRatio,
      deriveCrossJurisdictionPrivateSeed(env.runtimeSeed, route),
    );
    additions.push({
      type: 'materializeCrossJurisdictionClear',
      data: {
        proposerSignerId: replica.signerId,
        orderId: route.orderId,
        binary: reveal.binary,
      },
    });
    pending.add(`clear:${route.orderId}`);
  }
  return additions.length > 0 ? [...txs, ...additions] : [...txs];
};
