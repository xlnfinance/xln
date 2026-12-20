import { isLeftEntity } from '../../account/utils';
import { CROSS_J_MAX_FILL_RATIO } from '../../extensions/cross-j';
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

/**
 * PHASE 3b — after materialize: Entity route resting + Account offer/pulls +
 * cross-j book row on the book owner. Same-j surface = committed swapOffers.
 */
export const assertCrossJOrderbooksReady = (
  env: RuntimeReplica,
  orderId: string,
  sourceHubEntityId: string,
  targetHubEntityId: string,
): CrossJurisdictionSwapRoute => {
  const sourceHub = getEntityReplicaById(env, sourceHubEntityId);
  const targetHub = getEntityReplicaById(env, targetHubEntityId);
  assert(Boolean(sourceHub), `phase=ORDERBOOK source hub missing ${sourceHubEntityId.slice(-8)}`, env);
  assert(Boolean(targetHub), `phase=ORDERBOOK target hub missing ${targetHubEntityId.slice(-8)}`, env);

  const sourceRoute = sourceHub!.state.crossJurisdictionSwaps?.get(orderId);
  const targetRoute = targetHub!.state.crossJurisdictionSwaps?.get(orderId);
  assert(Boolean(sourceRoute), `phase=ORDERBOOK source route missing orderId=${orderId}`, env);
  assert(Boolean(targetRoute), `phase=ORDERBOOK target route missing orderId=${orderId}`, env);
  assert(
    sourceRoute!.status === 'resting',
    `phase=ORDERBOOK source status=${sourceRoute!.status} want=resting`,
    env,
  );
  assert(
    targetRoute!.status === 'resting',
    `phase=ORDERBOOK target status=${targetRoute!.status} want=resting`,
    env,
  );
  assert(Boolean(sourceRoute!.sourcePull), `phase=ORDERBOOK sourcePull missing`, env);
  assert(Boolean(sourceRoute!.targetPull), `phase=ORDERBOOK targetPull missing`, env);

  const sourceUser = String(sourceRoute!.source.entityId);
  const targetUser = String(sourceRoute!.target.counterpartyEntityId);
  const sourceAccount = getAccountReplica(env, sourceHubEntityId, sourceUser);
  const targetAccount = getAccountReplica(env, targetHubEntityId, targetUser);
  assert(Boolean(sourceAccount), `phase=ORDERBOOK source account missing`, env);
  assert(Boolean(targetAccount), `phase=ORDERBOOK target account missing`, env);

  // Same-j bilateral surface: committed swap offer on source hub↔MM.
  const offer = sourceAccount!.state.swapOffers?.get(orderId);
  assert(
    Boolean(offer?.crossJurisdiction),
    `phase=ORDERBOOK same-j offer missing on source account orderId=${orderId}`,
    env,
  );
  assert(
    Boolean(sourceAccount!.state.pulls?.has(sourceRoute!.sourcePull!.pullId)),
    `phase=ORDERBOOK source pull not committed pullId=${sourceRoute!.sourcePull!.pullId.slice(-8)}`,
    env,
  );
  assert(
    Boolean(targetAccount!.state.pulls?.has(sourceRoute!.targetPull!.pullId)),
    `phase=ORDERBOOK target pull not committed pullId=${sourceRoute!.targetPull!.pullId.slice(-8)}`,
    env,
  );

  assert(
    offer?.maxFee === 0n && offer.minNetReceive === sourceRoute!.target.amount,
    `phase=ORDERBOOK cross-j offer must deliver the full target orderId=${orderId}`, env,
  );
  for (const [leg, account] of [[sourceRoute!.source, sourceAccount!], [sourceRoute!.target, targetAccount!]] as const) {
    const delta = account.state.deltas.get(leg.tokenId);
    const leftPays = isLeftEntity(leg.entityId, leg.counterpartyEntityId);
    assert(
      delta?.offdelta === 0n && delta.leftHold === (leftPays ? leg.amount : 0n) &&
      delta.rightHold === (leftPays ? 0n : leg.amount),
      `phase=ORDERBOOK exact hold token=${leg.tokenId} amount=${leg.amount}`, env,
    );
  }

  // Cross-j book row on the book owner (usually source hub / book hub).
  const bookOwnerId = String(
    sourceRoute!.bookOwnerEntityId || sourceRoute!.hubEntityId || sourceHubEntityId,
  ).toLowerCase();
  const bookOwner = getEntityReplicaById(env, bookOwnerId);
  assert(Boolean(bookOwner), `phase=ORDERBOOK book owner missing ${bookOwnerId.slice(-8)}`, env);
  assert(
    hasCrossJurisdictionBookOrder(bookOwner!.state, sourceRoute!),
    `phase=ORDERBOOK cross-j book row missing owner=${bookOwnerId.slice(-8)} orderId=${orderId}`,
    env,
  );

  ok(
    `phase=ORDERBOOK orderId=${orderId} status=resting ` +
    `sameJOffer=1 sourcePull=1 targetPull=1 crossJBook=1`,
  );
  return sourceRoute!;
};

/** Fresh dual-Runtime accounts carry only this scenario's swaps. A pure cancel
 * must leave them at zero before they are reused for the exact full fill. */
export const crossJOutcomeReady = (
  env: RuntimeReplica,
  orderId: string,
  role: 'hubs' | 'users',
  sourceActor: string,
  targetActor: string,
  expected: 'cancelled' | 'settled',
  reverse = false,
): boolean => {
  const first = getEntityReplicaById(env, sourceActor)?.state.crossJurisdictionSwaps?.get(orderId);
  const second = getEntityReplicaById(env, targetActor)?.state.crossJurisdictionSwaps?.get(orderId);
  if (!first || !second) return false;
  const paid = expected === 'settled';
  const label = `phase=${expected} role=${role} orderId=${orderId}`;
  const usdc = asTokenId(1);
  const weth = asTokenId(2);
  const sourceToken = reverse ? weth : usdc;
  const targetToken = reverse ? usdc : weth;
  // Independent fixture at 2,500 USDC per WETH. Do not reuse the order's USD conversion.
  const usdcAmount = 1_000_000_000n;
  const wethAmount = 400_000_000_000_000_000n;
  const sourceAmount = reverse ? wethAmount : usdcAmount;
  const targetAmount = reverse ? usdcAmount : wethAmount;
  for (const [route, leg, actor] of [[first, 'source', sourceActor], [second, 'target', targetActor]] as const) {
    if (!['cancelled', 'expired', 'settled'].includes(route.status)) return false;
    assert(route.status === expected, `${label} ${leg} outcome=${route.status}`, env);
    const { entityId: payer, counterpartyEntityId: receiver, tokenId, amount } = route[leg];
    const localPays = (role === 'users') === (leg === 'source');
    const peer = localPays ? receiver : payer;
    const account = getAccountReplica(env, actor, peer);
    if (!account || !isAccountWriteLaneIdle(account)) return false;
    const delta = account.state.deltas.get(tokenId);
    const proof = leg === 'source' ? route.sourceCloseProof : route.targetCloseProof;
    assert(
      actor === (localPays ? payer : receiver) && !!first.routeHash && route.routeHash === first.routeHash &&
      route.source.tokenId === sourceToken && route.target.tokenId === targetToken &&
      route.source.amount === sourceAmount && route.target.amount === targetAmount,
      `${label} ${leg} signed route and exact amounts`, env,
    );
    assert(
      proof?.orderId === orderId && proof.routeHash === route.routeHash &&
      proof.closeMode === (paid ? 'full' : 'pure_cancel') &&
      proof.fillRatio === (paid ? CROSS_J_MAX_FILL_RATIO : 0) &&
      proof.cumulativeSourceAmount === (paid ? sourceAmount : 0n) &&
      proof.cumulativeTargetAmount === (paid ? targetAmount : 0n),
      `${label} ${leg} close proof`, env,
    );
    const movement = deriveTransferOffdeltaChange(isLeftEntity(payer, receiver), paid ? amount : 0n);
    assert(
      delta?.offdelta === movement && delta.leftHold === 0n && delta.rightHold === 0n &&
      (account.state.pulls?.size ?? 0) === 0 && !account.state.swapOffers.has(orderId),
      `${label} ${leg} offdelta=${delta?.offdelta} expected=${movement} all holds released`, env,
    );
  }
  if (role === 'hubs') {
    const owner = getEntityReplicaById(env, first.bookOwnerEntityId || first.hubEntityId);
    assert(!!owner && !hasCrossJurisdictionBookOrder(owner.state, first), `${label} book cleared`, env);
  }
  return true;
};
