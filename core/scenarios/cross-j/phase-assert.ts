import { isLeftEntity } from '../../account/utils';
import { CROSS_J_MAX_FILL_RATIO, crossJurisdictionLegPull, deriveCanonicalCrossJurisdictionMarket } from '../../extensions/cross-j';
import { crossJurisdictionBookOwnerRef } from '../../extensions/cross-j/market';
import { deriveTransferOffdeltaChange } from '../../protocol/transform/delta-movement';
import { asTokenId } from '../../protocol/units';
/**
 * Fail-fast phase asserts for cross-j dual-Runtime scenarios / e2e.
 * Reuses orchestrator mesh + orderbook helpers — no parallel credit math.
 */

import { wholeUsdToTokenAmount } from '../../jurisdiction/machine/config/usd-reference-rate';
import type { RuntimeReplica } from '../../runtime/types';
import type { CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';
import {
  getAccountReplica,
  getCreditGrantedByEntity,
  hasCommittedAccountState,
  isAccountWriteLaneIdle,
} from '../../node/orchestrator/mesh/mesh-common';
import { hasCrossJurisdictionBookOrder } from '../../books/swap/cross-j';
import { getBookOrder } from '../../books/swap';
import { getEntityReplicaById } from '../../node/api/server/entities/lookup';
import { assert } from '../harness/helpers';

export type CrossJAccountPair = Readonly<{
  hubEntityId: string;
  userEntityId: string;
  tokenId: number;
  hubCreditMin: bigint;
  userCreditMin: bigint;
}>;

const ok = (message: string): void => {
  console.log(`[OK] ${message}`);
};

/** PHASE 1 — bilateral open committed and write-lane idle. */
export const assertAccountsOpenPhase = (
  env: RuntimeReplica,
  pairs: readonly CrossJAccountPair[],
  role: string,
): void => {
  for (const pair of pairs) {
    const account =
      getAccountReplica(env, pair.hubEntityId, pair.userEntityId)
      ?? getAccountReplica(env, pair.userEntityId, pair.hubEntityId);
    assert(
      hasCommittedAccountState(account),
      `phase=ACCOUNTS_OPEN role=${role} account missing/inactive ` +
      `hub=${pair.hubEntityId.slice(-8)} user=${pair.userEntityId.slice(-8)}`,
      env,
    );
    assert(
      isAccountWriteLaneIdle(account),
      `phase=ACCOUNTS_OPEN role=${role} account not idle ` +
      `h=${account.currentHeight} pending=${Boolean(account.pendingFrame)} ` +
      `mempool=${account.mempool.length}`,
      env,
    );
  }
  ok(`phase=ACCOUNTS_OPEN role=${role} pairs=${pairs.length}`);
};

/**
 * PHASE 2 — hub→user credit committed (hub is trusted).
 * User open credit may be smaller; do not require symmetric 500k mutual.
 */
export const assertCreditReadyPhase = (
  env: RuntimeReplica,
  pairs: readonly CrossJAccountPair[],
  role: string,
): void => {
  for (const pair of pairs) {
    const account =
      getAccountReplica(env, pair.hubEntityId, pair.userEntityId)
      ?? getAccountReplica(env, pair.userEntityId, pair.hubEntityId);
    assert(
      account !== null,
      `phase=CREDIT_READY role=${role} account missing ` +
      `hub=${pair.hubEntityId.slice(-8)} user=${pair.userEntityId.slice(-8)}`,
      env,
    );
    assert(
      isAccountWriteLaneIdle(account),
      `phase=CREDIT_READY role=${role} account not idle ` +
      `hub=${pair.hubEntityId.slice(-8)} user=${pair.userEntityId.slice(-8)}`,
      env,
    );
    // getCreditGrantedByEntity → deriveDelta(...).peerCreditLimit only.
    const fromHub = getCreditGrantedByEntity(account, pair.hubEntityId, pair.tokenId);
    const fromUser = getCreditGrantedByEntity(account, pair.userEntityId, pair.tokenId);
    assert(
      fromHub >= pair.hubCreditMin,
      `phase=CREDIT_READY role=${role} hub credit too low ` +
      `have=${fromHub} need=${pair.hubCreditMin} token=${pair.tokenId}`,
      env,
    );
    assert(
      fromUser >= pair.userCreditMin,
      `phase=CREDIT_READY role=${role} user credit too low ` +
      `have=${fromUser} need=${pair.userCreditMin} token=${pair.tokenId}`,
      env,
    );
  }
  ok(`phase=CREDIT_READY role=${role} pairs=${pairs.length}`);
};

/** Default hub/user credit floors used by the dual-Runtime scenario. */
export const defaultCrossJCreditPairs = (
  hubSrcId: string,
  mmId: string,
  hubTgtId: string,
  mmtId: string,
  usdc = asTokenId(1),
  weth = asTokenId(2),
): CrossJAccountPair[] => [
  {
    hubEntityId: hubSrcId,
    userEntityId: mmId,
    tokenId: usdc,
    hubCreditMin: wholeUsdToTokenAmount(usdc, 500_000n),
    userCreditMin: wholeUsdToTokenAmount(usdc, 100_000n),
  },
  {
    hubEntityId: hubTgtId,
    userEntityId: mmtId,
    tokenId: weth,
    hubCreditMin: wholeUsdToTokenAmount(weth, 500_000n),
    userCreditMin: wholeUsdToTokenAmount(weth, 100_000n),
  },
];

const crossJBookOrder = (env: RuntimeReplica, route: CrossJurisdictionSwapRoute) => {
  const owner = getEntityReplicaById(env, crossJurisdictionBookOwnerRef(route));
  const { venueId } = deriveCanonicalCrossJurisdictionMarket(route);
  const book = owner?.state.orderbookExt?.books.get(venueId);
  return book && getBookOrder(book, `${route.source.entityId}:${route.orderId}`);
};

/** Both Hubs have a resting route, signed Pulls and a live row at the book owner. */
export const assertCrossJOrderbooksReady = (
  env: RuntimeReplica,
  orderId: string,
  sourceHubEntityId: string,
  targetHubEntityId: string,
): bigint => {
  const sourceHub = getEntityReplicaById(env, sourceHubEntityId);
  const targetHub = getEntityReplicaById(env, targetHubEntityId);
  const sourceRoute = sourceHub?.state.crossJurisdictionSwaps?.get(orderId);
  const targetRoute = targetHub?.state.crossJurisdictionSwaps?.get(orderId);
  assert(
    sourceRoute?.status === 'resting' && targetRoute?.status === 'resting' &&
    !!sourceRoute.routeHash && sourceRoute.routeHash === targetRoute.routeHash,
    `phase=ORDERBOOK orderId=${orderId} both Hubs have the same resting route`,
    env,
  );
  assertCrossJOpenHolds(env, sourceRoute, 'hubs');
  const order = crossJBookOrder(env, sourceRoute);
  assert(order && order.qtyLots > 0n, `phase=ORDERBOOK cross-j book row missing orderId=${orderId}`, env);
  return order.qtyLots;
};

type CrossJRole = 'hubs' | 'users';

const crossJAccountLegs = (route: CrossJurisdictionSwapRoute, role: CrossJRole) =>
  (['source', 'target'] as const).map(leg => {
    const { entityId: payer, counterpartyEntityId: receiver } = route[leg];
    const localPays = (role === 'users') === (leg === 'source');
    return { leg, actor: localPays ? payer : receiver, peer: localPays ? receiver : payer };
  });

/** A book match alone changes neither bilateral balance nor a signed Pull. */
export const assertCrossJOpenHolds = (
  env: RuntimeReplica,
  route: CrossJurisdictionSwapRoute,
  role: CrossJRole,
): void => {
  for (const { leg, actor, peer } of crossJAccountLegs(route, role)) {
    const terms = route[leg];
    const account = getAccountReplica(env, actor, peer);
    const pull = crossJurisdictionLegPull(route, leg);
    const locked = pull && account?.state.pulls?.get(pull.pullId);
    const delta = account?.state.deltas.get(terms.tokenId);
    const leftPays = isLeftEntity(terms.entityId, terms.counterpartyEntityId);
    const label = `orderId=${route.orderId} ${role} ${leg}`;
    assert(
      pull && locked && locked.crossJurisdiction.leg === leg &&
      locked.crossJurisdiction.orderId === route.orderId && locked.crossJurisdiction.routeHash === route.routeHash &&
      locked.tokenId === terms.tokenId && locked.amount === (leftPays ? -terms.amount : terms.amount),
      `${label} committed Pull matches the signed leg`, env,
    );
    assert(
      delta?.offdelta === 0n && delta.leftHold === (leftPays ? terms.amount : 0n) &&
      delta.rightHold === (leftPays ? 0n : terms.amount),
      `${label} original hold and no movement before close`, env,
    );
  }
};

const USDC_AMOUNT = 1_000_000_000n;
const WETH_AMOUNT = 400_000_000_000_000_000n;
const HALF_FILL_RATIO = 32_768;

export const assertCrossJPartialMatch = (
  env: RuntimeReplica,
  route: CrossJurisdictionSwapRoute,
  originalLots: bigint,
): void => {
  assert(
    route.fillSeq === 1 && route.cumulativeFillRatio === HALF_FILL_RATIO &&
    route.executionSourceAmount === USDC_AMOUNT && route.executionTargetAmount === WETH_AMOUNT,
    `orderId=${route.orderId} exactly half matched in one book execution`, env,
  );
  const order = crossJBookOrder(env, route);
  assert(order && order.qtyLots > 0n && order.qtyLots < originalLots,
    `orderId=${route.orderId} book row stays open with fewer lots`, env);
  assertCrossJOpenHolds(env, route, 'hubs');
};

export const crossJOutcomeReady = (
  env: RuntimeReplica,
  orderId: string,
  role: CrossJRole,
  sourceActor: string,
  targetActor: string,
  outcome: 'cancelled' | 'partial' | 'full',
): boolean => {
  const first = getEntityReplicaById(env, sourceActor)?.state.crossJurisdictionSwaps?.get(orderId);
  const second = getEntityReplicaById(env, targetActor)?.state.crossJurisdictionSwaps?.get(orderId);
  if (!first || !second) return false;
  const expected = outcome === 'cancelled' ? 'cancelled' : 'settled';
  const label = `outcome=${outcome} role=${role} orderId=${orderId}`;
  const reverse = outcome === 'full';
  const usdc = asTokenId(1);
  const weth = asTokenId(2);
  const ratio = outcome === 'cancelled' ? 0 : outcome === 'partial' ? HALF_FILL_RATIO : CROSS_J_MAX_FILL_RATIO;
  const sourceToken = reverse ? weth : usdc;
  const targetToken = reverse ? usdc : weth;
  // Independent fixture at 2,500 USDC per WETH. Do not reuse the order's USD conversion.
  const size = outcome === 'partial' ? 2n : 1n;
  const sourceAmount = (reverse ? WETH_AMOUNT : USDC_AMOUNT) * size;
  const targetAmount = (reverse ? USDC_AMOUNT : WETH_AMOUNT) * size;
  for (const { leg, actor, peer } of crossJAccountLegs(first, role)) {
    const route = leg === 'source' ? first : second;
    if (!['cancelled', 'settled'].includes(route.status)) return false;
    assert(route.status === expected, `${label} ${leg} outcome=${route.status}`, env);
    const { entityId: payer, counterpartyEntityId: receiver, tokenId, amount } = route[leg];
    const account = getAccountReplica(env, actor, peer);
    if (!account || !isAccountWriteLaneIdle(account)) return false;
    const delta = account.state.deltas.get(tokenId);
    assert(
      actor === (leg === 'source' ? sourceActor : targetActor) && !!first.routeHash && route.routeHash === first.routeHash &&
      route.source.tokenId === sourceToken && route.target.tokenId === targetToken &&
      route.source.amount === sourceAmount && route.target.amount === targetAmount,
      `${label} ${leg} signed route and exact amounts`, env,
    );
    assert(
      route.cumulativeFillRatio === ratio,
      `${label} ${leg} close ratio`, env,
    );
    // When the signed 16-bit ratio credits more WETH than the exact matched half,
    // the buy-side fair-spend floor raises the maker's USDC spend to preserve the
    // matched price without leaking the 1/65535 rounding surplus from the Hub.
    const grossTransferred = amount * BigInt(ratio) / BigInt(CROSS_J_MAX_FILL_RATIO);
    const transferred = outcome === 'partial' && leg === 'source'
      ? (() => {
        const grossTarget = targetAmount * BigInt(ratio) / BigInt(CROSS_J_MAX_FILL_RATIO);
        const fairFloor = grossTarget > WETH_AMOUNT
          ? (USDC_AMOUNT * grossTarget + WETH_AMOUNT - 1n) / WETH_AMOUNT
          : USDC_AMOUNT;
        return fairFloor >= grossTransferred ? grossTransferred : fairFloor;
      })()
      : grossTransferred;
    const movement = deriveTransferOffdeltaChange(isLeftEntity(payer, receiver), transferred);
    assert(
      delta?.offdelta === movement && delta.leftHold === 0n && delta.rightHold === 0n &&
      (account.state.pulls?.size ?? 0) === 0,
      `${label} ${leg} offdelta=${delta?.offdelta} expected=${movement} all holds released`, env,
    );
  }
  if (role === 'hubs') {
    const owner = getEntityReplicaById(env, crossJurisdictionBookOwnerRef(first));
    assert(!!owner && !hasCrossJurisdictionBookOrder(owner.state, first), `${label} book cleared`, env);
  }
  return true;
};

/** Verify what was actually co-signed on each Account, including the current lock wire format. */
export const assertCrossJAccountHistory = async (
  env: RuntimeReplica,
  orderId: string,
  role: CrossJRole,
  sourceActor: string,
): Promise<void> => {
  const { readPersistedAccountFrameHistoryRecords } = await import('../../runtime');
  const route = getEntityReplicaById(env, sourceActor)?.state.crossJurisdictionSwaps?.get(orderId);
  assert(route, `${role} orderId=${orderId} closed route present`, env);
  const evidence = await Promise.all(crossJAccountLegs(route, role).map(async ({ leg, actor, peer }) => {
    const records = await readPersistedAccountFrameHistoryRecords(env, actor, peer);
    const executions = records.flatMap(record => record.frame.accountTxs.map(tx => ({ tx, record })))
      .filter(({ tx }) => (tx.type === 'cross_pull_lock' && tx.data.route.orderId === orderId) ||
        (tx.type === 'cross_pull_close' && tx.data.crossJurisdiction.orderId === orderId))
      .sort((a, b) => a.record.accountHeight - b.record.accountHeight);
    const [lock, close] = executions;
    const pull = crossJurisdictionLegPull(route, leg);
    const label = `${role} orderId=${orderId} ${leg} Account history`;
    assert(executions.length === 2 && lock?.tx.type === 'cross_pull_lock' && close?.tx.type === 'cross_pull_close',
      `${label} one opening and one close`, env);
    assert(pull && lock.tx.data.leg === leg && lock.tx.data.route.routeHash === route.routeHash &&
      crossJurisdictionLegPull(lock.tx.data.route, leg)?.pullId === pull.pullId &&
      close.tx.data.pullId === pull.pullId && close.tx.data.crossJurisdiction.leg === leg &&
      close.tx.data.crossJurisdiction.routeHash === route.routeHash &&
      close.record.accountHeight > lock.record.accountHeight &&
      close.record.frame.accountStateRoot !== lock.record.frame.accountStateRoot,
    `${label} close releases the opening's Pull and changes the Account root`, env);
    return { opened: lock.record.runtimeHeight, closed: close.record.runtimeHeight, binary: close.tx.data.binary };
  }));
  const [source, target] = evidence;
  assert(source && target && source.opened === target.opened && source.closed === target.closed &&
    source.binary === target.binary,
  `${role} orderId=${orderId} both openings and closes committed together with one close witness`, env);
};
