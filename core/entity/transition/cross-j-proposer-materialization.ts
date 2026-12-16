import { haltRuntimeFailure } from "../../protocol/errors/failure-taxonomy";
import { compareStableText } from '../../protocol/serialization';

import {
  buildCrossJurisdictionCloseProof,
  buildCrossJurisdictionPullReveal,
  buildPreparedCrossJurisdictionRoute,
  getCrossJurisdictionCommittedFillAmounts,
  getCrossJurisdictionPrivateSeed,
  isCrossJurisdictionRouteExpired,
} from '../../extensions/cross-j';
import { MAX_ACCOUNT_FRAME_TXS } from '../../account/consensus/frame/hash';
import type { AccountReplica, AccountTx } from '../../types/account';
import type { CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';
import type { EntityReplica, EntityState } from '../types';
import type { EntityRuntimeContext } from '../runtime-context';
import type { EntityTx } from '../../types/entity-tx';
import { hasPendingLocalJEvent } from '../../jurisdiction/machine/history/j-prefix-consensus';
import { findAccountKey, normalizeEntityRef } from '../tx/account-key';
import { isSourceRevealWindowExpired } from '../tx/j-events-htlc';
import { accountHasCrossPullCloseQueued } from '../tx/j-events-htlc/cross-jurisdiction-helpers';
import { getAccountPerspective } from '../../account/state/perspective';
import { queuedTokenDebit } from '../tx/handlers/account/orderbook/same/pass';
import { getPullCapacityError } from '../../account/tx/handlers/settlement/pull';
import { getSignedSettlementWorkspaceTxError } from '../../account/tx/handlers/settlement/transition';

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

type CrossJOpeningLeg = Readonly<{
  orderId: string;
  route: CrossJurisdictionSwapRoute;
}>;

const crossJOpeningLegs = (txs: readonly AccountTx[]): CrossJOpeningLeg[] => {
  const byOrderId = new Map<string, CrossJOpeningLeg>();
  for (const tx of txs) {
    if (tx.type !== 'cross_pull_lock' || !tx.data.crossJurisdiction || !tx.data.crossJurisdictionRoute) continue;
    const orderId = normalizeEntityRef(tx.data.crossJurisdiction.orderId);
    if (!orderId) throw haltRuntimeFailure("CROSS_J_OPENING_ORDER_ID_REQUIRED", 'CROSS_J_OPENING_ORDER_ID_REQUIRED');
    byOrderId.set(orderId, { orderId, route: tx.data.crossJurisdictionRoute });
  }
  return [...byOrderId.values()].sort((left, right) => compareStableText(left.orderId, right.orderId));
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

/**
 * Admission saw room for this lock, but the payer may spend or revoke it before the proposal.
 * Both siblings must then skip the order, or one proposes a leg its pair can never join.
 * Admission never queues a lock without a funded row, so a missing row is not that race.
 * A signed settlement freezes an opening the same way, and only its submission, queued behind, ends that.
 * A disputed Account never proposes again, and a frame on its way to the peer already spends its debits.
 */
const openingStillFits = (account: AccountReplica, openingTxs: readonly AccountTx[]): boolean =>
  (account.status ?? 'active') === 'active' && openingTxs.every(tx => getSignedSettlementWorkspaceTxError(account, tx) === undefined && (tx.type !== 'cross_pull_lock'
    || account.state.deltas.get(tx.data.tokenId) === undefined
    || getPullCapacityError(account.state, tx.data.tokenId, tx.data.amount, queuedTokenDebit(
      account, account.pendingFrame?.accountTxs ?? [], tx.data.tokenId, tx.data.amount < 0n)) === null));

const crossJOpeningOrderId = (tx: AccountTx): string | undefined => {
  if (tx.type === 'cross_pull_lock' && tx.data.crossJurisdiction) {
    const orderId = normalizeEntityRef(tx.data.crossJurisdiction.orderId);
    if (!orderId) throw haltRuntimeFailure("CROSS_J_OPENING_ORDER_ID_REQUIRED", 'CROSS_J_OPENING_ORDER_ID_REQUIRED');
    return orderId;
  }
  if (tx.type === 'swap_offer' && tx.data.crossJurisdiction) {
    const orderId = normalizeEntityRef(tx.data.crossJurisdiction.orderId);
    if (!orderId) throw haltRuntimeFailure("CROSS_J_OPENING_ORDER_ID_REQUIRED", 'CROSS_J_OPENING_ORDER_ID_REQUIRED');
    return orderId;
  }
  return undefined;
};

const selectOpeningTxs = (txs: readonly AccountTx[], orderIds: ReadonlySet<string>): AccountTx[] =>
  txs.filter(tx => {
    const orderId = crossJOpeningOrderId(tx);
    return orderId !== undefined && orderIds.has(orderId);
  });

const reciprocalOpeningOrderIds = (
  txs: readonly AccountTx[],
  siblingEntityId: string,
  localEntityId: string,
  localAccountCounterparty: string,
): Set<string> =>
  new Set(
    crossJOpeningLegs(txs)
      .filter(leg => {
        const reciprocal = pairedCrossJSiblingAccount(siblingEntityId, leg.route);
        return (
          normalizeEntityRef(reciprocal.entityId) === normalizeEntityRef(localEntityId) &&
          normalizeEntityRef(reciprocal.accountId) === localAccountCounterparty
        );
      })
      .map(leg => leg.orderId),
  );

type CrossJOpeningGroup = Readonly<{
  sibling: CrossJSiblingAccount;
  orderIds: Set<string>;
}>;

// One order per cohort keeps both Accounts on the same proof-gas boundary;
// later arrivals cannot change a sibling's already selected opening.
const fitOpeningCohort = (
  localAccount: AccountReplica,
  siblingAccount: AccountReplica,
  candidateOrderIds: readonly string[],
): Set<string> => {
  for (const orderId of candidateOrderIds) {
    const oneOrder = new Set([orderId]);
    const local = selectOpeningTxs(localAccount.mempool, oneOrder);
    const sibling = selectOpeningTxs(siblingAccount.mempool, oneOrder);
    if (local.length === 0 || sibling.length === 0) continue;
    if (!openingStillFits(localAccount, local) || !openingStillFits(siblingAccount, sibling)) continue;
    if (local.length > MAX_ACCOUNT_FRAME_TXS || sibling.length > MAX_ACCOUNT_FRAME_TXS) break;
    return oneOrder;
  }
  return new Set();
};

const closeOrderId = (tx: AccountTx): string | undefined =>
  tx.type === 'cross_pull_close' ? tx.data.proof.orderId : undefined;

/**
 * The wallet commits both legs of a close or neither, so both frames must carry the same closes. A leg whose
 * sibling Account was busy used to batch a later close, matched nothing, and held every later message to that
 * wallet. Closes of one sibling go together; those it already froze in its pending frame go first and alone.
 */
const selectHeldCloses = (env: EntityRuntimeContext, state: EntityState, mempool: readonly AccountTx[]): Set<AccountTx> => {
  const groups = new Map<string, { sibling: CrossJSiblingAccount; txs: AccountTx[] }>();
  for (const tx of mempool) {
    const orderId = closeOrderId(tx);
    const route = orderId === undefined ? undefined : state.crossJurisdictionSwaps?.get(orderId);
    if (!route) continue;
    const sibling = pairedCrossJSiblingAccount(state.entityId, route);
    const group = groups.get(siblingKey(sibling)) ?? { sibling, txs: [] };
    group.txs.push(tx);
    groups.set(siblingKey(sibling), group);
  }
  const held = new Set([...groups.values()].flatMap(group => group.txs));
  for (const { sibling, txs } of groups.values()) {
    const reciprocal = siblingReplica(env, sibling.entityId, sibling.signerId);
    const frozen = (reciprocal && accountOf(reciprocal.state, sibling.accountId))?.pendingFrame?.accountTxs
      .flatMap(tx => closeOrderId(tx) ?? []) ?? [];
    const ready = frozen.length === 0 ? txs : txs.filter(tx => frozen.includes(closeOrderId(tx)!));
    if (frozen.length > 0 && ready.length !== frozen.length) continue;
    for (const tx of ready) held.delete(tx);
    break;
  }
  return held;
};

/**
 * The exact replica and Account whose pending frame carries the other leg of `txs`. A wallet refuses a pair
 * whole, so a leg that lost its height to the user's own frame returns alone while its sibling already left.
 */
export const pendingCrossJSiblingLeg = (
  env: EntityRuntimeContext,
  localEntityId: string,
  txs: readonly AccountTx[],
): { replica: EntityReplica; counterparty: string } | undefined => {
  const orderIdOf = (tx: AccountTx) => closeOrderId(tx) ?? crossJOpeningOrderId(tx);
  const orderId = txs.map(orderIdOf).find(id => id !== undefined);
  const local = [...env.state.eReplicas.values()].find(({ entityId }) => normalizeEntityRef(entityId) === normalizeEntityRef(localEntityId));
  const route = orderId === undefined ? undefined : local?.state.crossJurisdictionSwaps?.get(orderId);
  if (!route) return undefined;
  const sibling = pairedCrossJSiblingAccount(localEntityId, route);
  const replica = siblingReplica(env, sibling.entityId, sibling.signerId);
  const pending = replica && accountOf(replica.state, sibling.accountId)?.pendingFrame;
  return replica && pending?.accountTxs.some(tx => orderIdOf(tx) === orderId)
    ? { replica, counterparty: sibling.accountId } : undefined;
};

/**
 * Select one exact two-account opening cohort. The sibling Entities share one
 * Runtime, but their Account schedulers can run in adjacent Runtime frames.
 * Once either side freezes a cohort in a pending frame, the other side must
 * select precisely those order IDs and leave later arrivals queued. Without
 * this partition, a new route appended between the two proposals permanently
 * prevents equality even though the already-signed pair is complete.
 *
 * `undefined` means this is an ordinary Account proposal. A leg that cannot
 * go yet never holds back other work: closes are what free its capacity.
 * `null` means nothing but such legs is queued.
 */
export const selectCrossJOpeningAccountProposalTxs = (
  env: EntityRuntimeContext,
  state: EntityState,
  account: AccountReplica,
): AccountTx[] | null | undefined => {
  const localLegs = crossJOpeningLegs(account.mempool);
  const heldCloses = selectHeldCloses(env, state, account.mempool);
  if (localLegs.length === 0 && heldCloses.size === 0) return undefined;
  const localAccountCounterparty =
    normalizeEntityRef(account.proofHeader.fromEntity) === normalizeEntityRef(state.entityId)
      ? normalizeEntityRef(account.proofHeader.toEntity)
      : normalizeEntityRef(account.proofHeader.fromEntity);

  const localGroups = new Map<string, CrossJOpeningGroup>();
  for (const leg of localLegs) {
    const sibling = pairedCrossJSiblingAccount(state.entityId, leg.route);
    if (!sibling.entityId || !sibling.signerId || !sibling.accountId) {
      throw haltRuntimeFailure("CROSS_J_OPENING_SIBLING_BINDING_REQUIRED", `CROSS_J_OPENING_SIBLING_BINDING_REQUIRED:${leg.orderId}`);
    }
    const key = siblingKey(sibling);
    const group = localGroups.get(key) ?? { sibling, orderIds: new Set<string>() };
    group.orderIds.add(leg.orderId);
    localGroups.set(key, group);
  }

  for (const [, { sibling, orderIds }] of [...localGroups.entries()].sort(([left], [right]) =>
    compareStableText(left, right),
  )) {
    const reciprocal = siblingReplica(env, sibling.entityId, sibling.signerId);
    if (!reciprocal) throw haltRuntimeFailure("CROSS_J_OPENING_SIBLING_REPLICA_MISSING", `CROSS_J_OPENING_SIBLING_REPLICA_MISSING:${siblingKey(sibling)}`);
    const siblingAccount = accountOf(reciprocal.state, sibling.accountId);
    // A sibling with no Account to the route's user can never post the
    // reciprocal leg: the user chose that counterparty, so wait (the route
    // expires and sweeps) instead of a Runtime halt. Rust waits too.
    if (!siblingAccount) continue;
    // Only a pending OPENING freezes the cohort. An unrelated pending frame
    // (credit, rebalance, …) must not hide opening legs already queued in
    // the sibling mempool — otherwise dual-Runtime credit ACKs permanently
    // wedge cross-j bootstrap.
    const siblingPendingTxs = siblingAccount.pendingFrame?.accountTxs ?? [];
    const siblingPendingOpening = crossJOpeningLegs(siblingPendingTxs);
    // The sibling applies its chain events before its leg, and one of them may close its Account.
    if (siblingPendingOpening.length === 0 && hasPendingLocalJEvent(reciprocal.state, reciprocal.jHistory)) continue;
    const siblingTxs = siblingPendingOpening.length > 0 ? siblingPendingTxs : siblingAccount.mempool;
    const reciprocalOrderIds = reciprocalOpeningOrderIds(
      siblingTxs,
      reciprocal.entityId,
      state.entityId,
      localAccountCounterparty,
    );
    if (reciprocalOrderIds.size === 0) continue;

    const commonOrderIds = [...orderIds]
      .filter(orderId => reciprocalOrderIds.has(orderId))
      .sort((left, right) => compareStableText(left, right));
    if (commonOrderIds.length === 0) continue;

    if (siblingPendingOpening.length > 0) {
      if (reciprocalOrderIds.size !== commonOrderIds.length) continue;
      const selectedOrderIds = new Set(commonOrderIds);
      const selected = selectOpeningTxs(account.mempool, selectedOrderIds);
      if (!openingStillFits(account, selected)) continue;
      if (selected.length > MAX_ACCOUNT_FRAME_TXS) {
        throw haltRuntimeFailure("CROSS_J_OPENING_RECIPROCAL_COHORT_TOO_LARGE", `CROSS_J_OPENING_RECIPROCAL_COHORT_TOO_LARGE:${selected.length}`);
      }
      return selected;
    }

    const selectedOrderIds = fitOpeningCohort(account, siblingAccount, commonOrderIds);
    if (selectedOrderIds.size > 0) return selectOpeningTxs(account.mempool, selectedOrderIds);
  }
  const unrelated = account.mempool.filter(tx => crossJOpeningOrderId(tx) === undefined && !heldCloses.has(tx));
  return unrelated.length > 0 ? unrelated : null;
};

/**
 * Registration refuses a leg without room, and the pair's other leg would then wait alone forever.
 * So an intent is materialized only while both legs fit beside every queued debit and every
 * opening already on its way to registration. The user names the target Hub: an unknown one has no room.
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
    account: owner && accountOf(owner, peer), payer, tokenId, amount, key: `${payer}:${peer}:${tokenId}`,
  }));
  return {
    reserve: (route: CrossJurisdictionSwapRoute): void => {
      for (const { key, amount } of legs(route)) planned.set(key, (planned.get(key) ?? 0n) + amount);
    },
    fits: (route: CrossJurisdictionSwapRoute): boolean => legs(route).every(({ account, payer, tokenId, amount, key }) => {
      if (!account) return false;
      const payerIsLeft = getAccountPerspective(account.state, normalizeEntityRef(payer)).iAmLeft;
      const uncommitted = [...(account.pendingFrame?.accountTxs ?? []), ...account.mempool];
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
    if (registering && !isCrossJurisdictionRouteExpired(route, env.state.timestamp)) room.reserve(route);
  }
  for (const route of routes) {
    if (
      route.status !== 'intent' ||
      route.sourcePull ||
      route.targetPull ||
      pending.has(`setup:${route.orderId}`) ||
      normalizeEntityRef(route.source.counterpartyEntityId) !== normalizeEntityRef(replica.entityId) ||
      // A peer chooses expiresAt; an intent past it can no longer be prepared
      // (CROSS_J_EXPIRES_AT_INVALID halted the hub on the next wake).
      isCrossJurisdictionRouteExpired(route, env.state.timestamp) ||
      !room.fits(route)
    ) continue;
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
      isSourceRevealWindowExpired(env.state.timestamp, route.sourcePull.deadline) ||
      normalizeEntityRef(route.source.counterpartyEntityId) !== normalizeEntityRef(replica.entityId)
    ) continue;
    const { fillRatio } = getCrossJurisdictionCommittedFillAmounts(route);
    if (fillRatio <= 0) continue;
    const accountId = findAccountKey(replica.state, route.source.entityId);
    const account = accountId ? replica.state.accounts.get(accountId) : undefined;
    if (
      !account ||
      !account.state.pulls?.has(route.sourcePull.pullId) ||
      accountHasCrossPullCloseQueued(account, route.sourcePull.pullId)
    ) continue;
    const reveal = buildCrossJurisdictionPullReveal(
      route,
      fillRatio,
      getCrossJurisdictionPrivateSeed(env, route),
    );
    additions.push({
      type: 'materializeCrossJurisdictionClear',
      data: {
        proposerSignerId: replica.signerId,
        orderId: route.orderId,
        binary: reveal.binary,
        proof: buildCrossJurisdictionCloseProof(route, reveal.binary),
      },
    });
    pending.add(`clear:${route.orderId}`);
  }
  return additions.length > 0 ? [...txs, ...additions] : [...txs];
};
