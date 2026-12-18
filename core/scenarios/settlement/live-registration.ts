/**
 * Live registration scenario, part 2: money moves in tokens listed after boot.
 *
 * Every amount is asserted in raw units of the token's own on-chain decimals,
 * on the chain and in both replicas. None of the three tokens has a reference
 * row in the stack's signed configuration, so each is unanchored: no rebalance
 * policy, hub rebalance offer or built-in price band applies. That holds for id 2
 * although its contract calls itself WETH, has 18 decimals and sits in the
 * catalog slot of WETH, and for id 3 although it matches a catalog row by id and
 * decimals.
 *
 * What this covers, exactly:
 * - ids 2 (18 decimals) and 3 (6 decimals) inside an Account: collateral deposit,
 *   routed payment, same-chain swap. They enter the Account only because 2 and 3
 *   are in DEFAULT_ACCOUNT_TOKEN_IDS; no step adds a token to an existing Account.
 * - id 4 (8 decimals) on the chain edge only: wallet deposit to reserve,
 *   reserve-to-reserve transfer, withdrawal to a wallet. It never enters an Account.
 * - the 2-of-3 company only receives a reserve transfer and withdraws part of it.
 */

import type { RuntimeReplica } from '../../runtime/types';
import type { EntityTx } from '../../types/entity-tx';
import type { RegisteredEntity } from '../harness/boot';
import {
  assert,
  assertBilateralSync,
  converge,
  enableStrictScenario,
  ensureSignerKeysFromSeed,
  findReplica,
  getOffdelta,
  getProcess,
  requireRuntimeSeed,
  syncChain,
} from '../harness/helpers';
import { htlcRouteConvergenceCycleBudget } from '../payments/test-economy';
import { quoteHtlcPaymentRoute } from '../../pathfinding/htlc-quote';
import { withDeterministicHtlcTestSecret } from '../../protocol/htlc/test-secret-capability';
import { deriveTransferOffdeltaChange } from '../../protocol/transform/delta-movement';
import { isLeftEntity } from '../../protocol/identity/entity-id';
import { defaultAccountDisputeConfigForParties } from '../../account/config/dispute-config';
import { deriveSwapNetAuthorization } from '../../account/swap/swap-net-authorization';
import { DEFAULT_SPREAD_DISTRIBUTION } from '../../books/swap';
import {
  NAME,
  assertConservation,
  assertFeeOnTransferDepositReverts,
  depositToReserve,
  registerOnRunningSystem,
  submit,
  units,
  type LiveRegistrationContext,
  type LiveToken,
} from './live-registration-setup';
import { disputeAndFinalize, registerCompanyAndWithdraw, withdrawToWallet } from './live-registration-exit';

const PAYMENT_SECRET = '0x0000000000000000000000000000000000000000000000000000000000000001';
const GENESIS_TOKEN_ID = 1;
const SIGNERS = ['2', '3', '4', '5', '6', '7', '9'];

const requireAccount = (ctx: LiveRegistrationContext, owner: RegisteredEntity, peer: RegisteredEntity) => {
  const account = findReplica(ctx.env, owner.id)[1].state.accounts.get(peer.id);
  if (!account) throw new Error(`LIVE_REGISTRATION_ACCOUNT_MISSING:${owner.name}:${peer.name}`);
  return account;
};

const accountDelta = (ctx: LiveRegistrationContext, owner: RegisteredEntity, peer: RegisteredEntity, token: LiveToken) => {
  const delta = requireAccount(ctx, owner, peer).state.deltas.get(token.tokenId);
  if (!delta) throw new Error(`LIVE_REGISTRATION_DELTA_MISSING:${owner.name}:${peer.name}:${token.symbol}`);
  return delta;
};

/** Reserve -> collateral through the entity's own signed batch; both replicas and the chain must agree exactly. */
const reserveToCollateral = async (
  ctx: LiveRegistrationContext,
  funder: RegisteredEntity,
  peer: RegisteredEntity,
  token: LiveToken,
  amount: bigint,
): Promise<void> => {
  const reserveBefore = await ctx.jadapter.getReserves(funder.id, token.tokenId);
  const collateralBefore = await ctx.jadapter.getCollateral(funder.id, peer.id, token.tokenId);
  await submit(ctx, funder, [
    { type: 'r2c', data: { counterpartyId: peer.id, tokenId: token.tokenId, amount } },
    { type: 'j_broadcast', data: {} },
  ]);
  await syncChain(ctx.env, 6);
  assert(
    (await ctx.jadapter.getReserves(funder.id, token.tokenId)) === reserveBefore - amount,
    `${funder.name} on-chain reserve debited ${amount} ${token.symbol}`,
  );
  assert(
    (await ctx.jadapter.getCollateral(funder.id, peer.id, token.tokenId)) === collateralBefore + amount,
    `${funder.name}-${peer.name} on-chain collateral credited ${amount} ${token.symbol}`,
  );
  for (const [owner, other] of [[funder, peer], [peer, funder]] as const) {
    assert(
      accountDelta(ctx, owner, other, token).collateral === collateralBefore + amount,
      `${owner.name} sees ${collateralBefore + amount} ${token.symbol} collateral with ${other.name}`,
    );
  }
  assertBilateralSync(ctx.env, funder.id, peer.id, token.tokenId, `${NAME}:r2c:${token.symbol}`);
};

/** The hub role is taken on the running system: rebalance config, then an order book for the new pair. */
const becomeHub = async (ctx: LiveRegistrationContext): Promise<void> => {
  const { t18, t6 } = ctx.tokens;
  await submit(ctx, ctx.hub, [
    {
      type: 'setHubConfig',
      data: {
        matchingStrategy: 'amount',
        routingFeePPM: 1,
        baseFee: 0n,
        swapTakerFeeBps: 0,
        minCollateralThreshold: 0n,
        rebalanceLiquidityFeeBps: 1n,
        rebalanceTimeoutMs: 10 * 60 * 1000,
      },
    },
    {
      type: 'initOrderbookExt',
      data: {
        name: ctx.hub.name,
        spreadDistribution: DEFAULT_SPREAD_DISTRIBUTION,
        referenceTokenId: t6.tokenId,
        usdQuoteAuthorityEntityId: ctx.hub.id,
        minTradeSize: 0n,
        supportedPairs: [`${t18.tokenId}/${t6.tokenId}`],
      },
    },
  ]);
  await converge(ctx.env, 12);
  assert(!!findReplica(ctx.env, ctx.hub.id)[1].state.hubRebalanceConfig, 'Hub took the hub role after boot');
};

/**
 * An unanchored token is a typed state, not a zero rate: the Account holds its
 * delta, no default rebalance policy and no hub rebalance offer. The genesis
 * stablecoin on the same Account is anchored and has both.
 */
const assertAnchors = (ctx: LiveRegistrationContext, user: RegisteredEntity): void => {
  const { t18, t6 } = ctx.tokens;
  for (const [owner, peer] of [[user, ctx.hub], [ctx.hub, user]] as const) {
    const account = requireAccount(ctx, owner, peer);
    const label = `${owner.name} account with ${peer.name}`;
    for (const token of [t18, t6]) {
      assert(account.state.deltas.has(token.tokenId), `${label} holds a ${token.symbol} delta`);
      assert(!account.shadow.rebalance.policy.has(token.tokenId), `${label} has no default rebalance policy for unanchored ${token.symbol}`);
      assert(!account.state.rebalanceFeePolicies?.has(token.tokenId), `${label} carries no hub rebalance offer for unanchored ${token.symbol}`);
    }
    assert(account.shadow.rebalance.policy.has(GENESIS_TOKEN_ID), `${label} has the default rebalance policy for anchored USDT`);
    assert(!!account.state.rebalanceFeePolicies?.has(GENESIS_TOKEN_ID), `${label} carries the hub rebalance offer for anchored USDT`);
  }
};

const openAccountsAndCollateralize = async (ctx: LiveRegistrationContext): Promise<void> => {
  const { t18, t6 } = ctx.tokens;
  for (const user of [ctx.alice, ctx.bob]) {
    await submit(ctx, user, [{
      type: 'openAccount',
      data: {
        targetEntityId: ctx.hub.id,
        disputeConfig: defaultAccountDisputeConfigForParties(user.id, false, ctx.hub.id, true),
        tokenId: t6.tokenId,
      },
    }]);
    await converge(ctx.env, 12);
    assertAnchors(ctx, user);
  }
  await reserveToCollateral(ctx, ctx.alice, ctx.hub, t6, units(t6, 600n, 250_000n));
  await reserveToCollateral(ctx, ctx.hub, ctx.bob, t6, units(t6, 500n));
  await reserveToCollateral(ctx, ctx.bob, ctx.hub, t18, units(t18, 100n, 1n));
  // 15 whole 18-decimal tokens: far above what the catalog row for id 2 calls a $500 soft limit (0.2).
  await reserveToCollateral(ctx, ctx.hub, ctx.alice, t18, units(t18, 15n));
};

/**
 * The hub's rebalance task runs every second. Collateral of an unanchored token
 * has no USD soft limit to exceed, so the hub must leave it in the Account.
 */
const assertHubKeepsUnanchoredCollateral = async (ctx: LiveRegistrationContext): Promise<void> => {
  const { t18 } = ctx.tokens;
  const process = await getProcess();
  for (let tick = 0; tick < 5; tick += 1) {
    ctx.env.state.timestamp += 1000;
    await process(ctx.env);
    await syncChain(ctx.env, 2);
  }
  await converge(ctx.env, 12);
  assert(
    (await ctx.jadapter.getCollateral(ctx.hub.id, ctx.alice.id, t18.tokenId)) === units(t18, 15n),
    `Hub left its 15 ${t18.symbol} collateral with Alice on the chain`,
  );
  assert(!requireAccount(ctx, ctx.hub, ctx.alice).state.settlementWorkspace, 'Hub drafted no withdrawal for unanchored collateral');
};

/** Off-chain payment Alice -> Hub -> Bob in the 6-decimal token, down to its smallest unit. */
const payThroughHub = async (ctx: LiveRegistrationContext): Promise<void> => {
  const { t6 } = ctx.tokens;
  const route = [ctx.alice.id, ctx.hub.id, ctx.bob.id];
  const amount = units(t6, 100n, 1n);
  const quote = quoteHtlcPaymentRoute(ctx.env.gossip.getProfiles(), route, t6.tokenId, amount);
  const aliceHubBefore = getOffdelta(ctx.env, ctx.alice.id, ctx.hub.id, t6.tokenId);
  const hubBobBefore = getOffdelta(ctx.env, ctx.hub.id, ctx.bob.id, t6.tokenId);
  await submit(ctx, ctx.alice, [withDeterministicHtlcTestSecret({
    type: 'htlcPayment',
    data: {
      targetEntityId: ctx.bob.id,
      tokenId: t6.tokenId,
      amount,
      maxSenderDebit: quote.senderLockAmount,
      route,
      deliveryMode: 'async',
      description: 'live-registration payment',
    },
  }, PAYMENT_SECRET)]);
  await converge(ctx.env, htlcRouteConvergenceCycleBudget(1));
  assert(
    getOffdelta(ctx.env, ctx.alice.id, ctx.hub.id, t6.tokenId) ===
      aliceHubBefore + deriveTransferOffdeltaChange(isLeftEntity(ctx.alice.id, ctx.hub.id), quote.senderLockAmount),
    `Alice paid Hub exactly ${quote.senderLockAmount} ${t6.symbol} raw units`,
  );
  assert(
    getOffdelta(ctx.env, ctx.hub.id, ctx.bob.id, t6.tokenId) ===
      hubBobBefore + deriveTransferOffdeltaChange(isLeftEntity(ctx.hub.id, ctx.bob.id), amount),
    `Hub paid Bob exactly ${amount} ${t6.symbol} raw units`,
  );
  assertBilateralSync(ctx.env, ctx.alice.id, ctx.hub.id, t6.tokenId, `${NAME}:pay:alice-hub`);
  assertBilateralSync(ctx.env, ctx.hub.id, ctx.bob.id, t6.tokenId, `${NAME}:pay:hub-bob`);
};

/** What `user` gained from the hub in `token` since `before`, in raw units. */
const gainedFromHub = (ctx: LiveRegistrationContext, user: RegisteredEntity, token: LiveToken, before: bigint): bigint =>
  deriveTransferOffdeltaChange(isLeftEntity(ctx.hub.id, user.id), 1n) *
    (getOffdelta(ctx.env, ctx.hub.id, user.id, token.tokenId) - before);

/**
 * Bob sells 10 of the 18-decimal token for 20 of the 6-decimal token; Alice takes
 * the other side at the same price. No market maker quotes this pair. The pair is
 * 2/3, the ids of the catalog WETH/USDT pair whose policy mid is 2500: a price of 2
 * is honest for these tokens and must not be measured against that mid.
 */
const swapBetweenNewTokens = async (ctx: LiveRegistrationContext): Promise<void> => {
  const { t18, t6 } = ctx.tokens;
  const give18 = units(t18, 10n);
  const give6 = units(t6, 20n);
  const before = new Map([ctx.alice, ctx.bob].flatMap(user => [t18, t6].map(token =>
    [`${user.name}:${token.symbol}`, getOffdelta(ctx.env, ctx.hub.id, user.id, token.tokenId)] as const)));
  const offer = (offerId: string, give: LiveToken, giveAmount: bigint, want: LiveToken, wantAmount: bigint): EntityTx => ({
    type: 'placeSwapOffer',
    data: {
      offerId,
      counterpartyEntityId: ctx.hub.id,
      giveTokenId: give.tokenId,
      giveAmount,
      wantTokenId: want.tokenId,
      giveTokenDecimals: give.decimals,
      wantTokenDecimals: want.decimals,
      wantAmount,
      ...deriveSwapNetAuthorization(wantAmount, 0),
    },
  });
  await submit(ctx, ctx.bob, [offer('bob-sells-lrc', t18, give18, t6, give6)]);
  await converge(ctx.env, 30);
  assert(!!requireAccount(ctx, ctx.bob, ctx.hub).state.swapOffers?.has('bob-sells-lrc'), 'Bob offer rests at an honest price of 2');
  await submit(ctx, ctx.alice, [offer('alice-buys-lrc', t6, give6, t18, give18)]);
  await converge(ctx.env, 40);
  const gained = (user: RegisteredEntity, token: LiveToken): bigint =>
    gainedFromHub(ctx, user, token, before.get(`${user.name}:${token.symbol}`)!);
  assert(gained(ctx.bob, t18) === -give18, `Bob gave exactly 10 ${t18.symbol} (${give18} raw)`);
  assert(gained(ctx.bob, t6) === give6, `Bob received exactly 20 ${t6.symbol} (${give6} raw)`);
  assert(gained(ctx.alice, t6) === -give6, `Alice gave exactly 20 ${t6.symbol} (${give6} raw)`);
  assert(gained(ctx.alice, t18) === give18, `Alice received exactly 10 ${t18.symbol} (${give18} raw)`);
  for (const user of [ctx.alice, ctx.bob]) {
    assert(!requireAccount(ctx, user, ctx.hub).state.swapOffers?.size, `${user.name} has no open offer after the fill`);
    for (const token of [t18, t6]) {
      assertBilateralSync(ctx.env, ctx.hub.id, user.id, token.tokenId, `${NAME}:swap:${user.name}:${token.symbol}`);
    }
  }
};

export async function runLiveRegistration(env: RuntimeReplica): Promise<RuntimeReplica> {
  const restoreStrict = enableStrictScenario(env, NAME);
  try {
    // Deterministic frame clock, as bootScenario sets it: the dispute step moves time past its deadline.
    env.scenarioMode = true;
    requireRuntimeSeed(env, NAME);
    ensureSignerKeysFromSeed(env, SIGNERS, NAME);
    const ctx = await registerOnRunningSystem(env);
    const { t18, t6, t8 } = ctx.tokens;
    await becomeHub(ctx);
    for (const token of [t18, t6, t8]) await depositToReserve(ctx, ctx.hub, token, units(token, 50_000n));
    await depositToReserve(ctx, ctx.alice, t6, units(t6, 1_000n, 250_000n));
    await depositToReserve(ctx, ctx.alice, t8, units(t8, 40n, 12_345_678n));
    await depositToReserve(ctx, ctx.bob, t18, units(t18, 900n, 1n));
    await assertFeeOnTransferDepositReverts(ctx);
    await assertConservation(ctx, 'deposits');
    await openAccountsAndCollateralize(ctx);
    await assertHubKeepsUnanchoredCollateral(ctx);
    await assertConservation(ctx, 'collateral');
    await payThroughHub(ctx);
    await swapBetweenNewTokens(ctx);
    await assertConservation(ctx, 'swap');
    await withdrawToWallet(ctx, ctx.alice, t8, units(t8, 0n, 12_345_678n));
    await registerCompanyAndWithdraw(ctx);
    await assertConservation(ctx, 'withdrawals');
    await disputeAndFinalize(ctx);
    await assertConservation(ctx, 'dispute');
    await ctx.jadapter.close();
    return env;
  } finally {
    restoreStrict();
  }
}
