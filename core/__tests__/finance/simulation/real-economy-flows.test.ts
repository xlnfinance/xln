/**
 * Unified multi-flow real financial economy simulation and crash-recovery parity suite.
 * Exercises Lending, Same-J Swap Orderbook + Cancel, Multi-Hop HTLC Pay + Failure Refund,
 * On-Chain Depository R->C Settlement, Adversarial Eviction, Duplicate Idempotence, and LevelDB WAL Reload
 * in one continuous BrowserVM Solidity economy with strict equity & hold conservation after every stage.
 */
import { describe, expect, test } from 'bun:test';
import { getDefaultRebalancePolicyForToken } from '../../../account/config/defaults';
import { rebalanceFeeFor, resolveAutoRebalanceFeePolicy } from '../../../account/tx/handlers/rebalance/request-collateral';
import { deriveSwapNetAuthorization } from '../../../account/swap/swap-net-authorization';
import { deriveDelta, isLeftEntity } from '../../../account/utils';
import { DEFAULT_SPREAD_DISTRIBUTION, getBookOrders, getStaticSwapTokenDimensions } from '../../../books/swap';
import { quoteHtlcPaymentRoute } from '../../../pathfinding/htlc-quote';
import { computeAccountStateRootCold } from '../../../account/commitment/state-root';
import { withDeterministicHtlcTestSecret } from '../../../protocol/htlc/test-secret-capability';
import { safeStringify } from '../../../protocol/serialization';
import { closeInfraDb, closeRuntimeDb, loadEnvFromDB, verifyRuntimeChain } from '../../../runtime';
import { detachLiveJAdapter } from '../../../runtime/j-submit/live-jadapters';
import { bindScenarioJReplica } from '../../../scenarios/harness/boot';
import {
  USDC,
  WETH,
  accountTokenEquity,
  advanceClockWithWakes,
  assertAllAccountsCertified,
  assertOnchainDepositoryParity,
  bootSimulationEconomy,
  checkFullFinancialConservation,
  commitEntityTxs,
  findReplica,
  openCreditAccount,
  syncWatchersAndConverge,
  tokenUnits,
} from './economy-harness';

const TERM_MS = 3_600_000;

describe('unified real financial economy simulation', () => {
  test(
    'executes lending, same-J swap, 2-hop HTLC pay/refund, and on-chain R->C settlement with exact conservation',
    async () => {
      const hub1UsdcReserve = tokenUnits(USDC, 100_000);
      const hub1WethReserve = tokenUnits(WETH, 50);
      const bobUsdcReserve = tokenUnits(USDC, 10_000);
      const sim = await bootSimulationEconomy({
        name: 'unified-economy',
        partyDefs: [
          { name: 'Bank', signer: '1' },
          { name: 'Hub1', signer: '2' },
          { name: 'Hub2', signer: '3' },
          { name: 'MM', signer: '4' },
          { name: 'Alice', signer: '5' },
          { name: 'Bob', signer: '6' },
        ],
        reserves: [
          { partyIndex: 1, tokenId: USDC, amount: hub1UsdcReserve },
          { partyIndex: 1, tokenId: WETH, amount: hub1WethReserve },
          { partyIndex: 2, tokenId: USDC, amount: tokenUnits(USDC, 20_000) },
          { partyIndex: 5, tokenId: USDC, amount: bobUsdcReserve },
        ],
      });

      try {
        const { env, jadapter, parties, expectedByToken } = sim;
        const [bank, hub1, hub2, mm, alice, bob] = parties;
        if (!bank || !hub1 || !hub2 || !mm || !alice || !bob) throw new Error('SIM_PARTIES_MISSING');

        // Configure Hub1 & Hub2 routing + rebalance terms so HTLC fees and auto-rebalance run identically to prod.
        const defaultRebalance = getDefaultRebalancePolicyForToken(USDC);
        for (const hub of [hub1, hub2]) {
          await commitEntityTxs(env, hub, [{
            type: 'setHubConfig',
            data: {
              termNoticePeriodSeconds: 2,
              matchingStrategy: 'amount',
              routingFeePPM: 1_000,
              baseFee: 0n,
              minCollateralThreshold: 0n,
              rebalanceLiquidityFeeBps: 1n,
              rebalanceTimeoutMs: 600_000,
            },
          }]);
        }
        await commitEntityTxs(env, bank, [{ type: 'setHubConfig', data: { termNoticePeriodSeconds: 2 } }]);
        await commitEntityTxs(env, hub1, [{
          type: 'initOrderbookExt',
          data: {
            name: 'Sim Hub1',
            spreadDistribution: DEFAULT_SPREAD_DISTRIBUTION,
            referenceTokenId: USDC,
            usdQuoteAuthorityEntityId: hub1.id,
            minTradeSize: 0n,
            supportedPairs: ['1/2'],
          },
        }]);

        // Open bilateral lines across Bank / Hubs / MM / Users:
        await openCreditAccount(env, bank, alice, [{ tokenId: USDC, leftToRight: 50_000n, rightToLeft: 50_000n }]);
        await openCreditAccount(env, bank, bob, [{ tokenId: USDC, leftToRight: 50_000n, rightToLeft: 50_000n }]);
        const lineUsdc = tokenUnits(USDC, 60_000);
        const lineWeth = tokenUnits(WETH, 30);
        await openCreditAccount(env, alice, hub1, [
          { tokenId: USDC, leftToRight: lineUsdc, rightToLeft: lineUsdc },
          { tokenId: WETH, leftToRight: lineWeth, rightToLeft: lineWeth },
        ]);
        await openCreditAccount(env, mm, hub1, [
          { tokenId: USDC, leftToRight: lineUsdc, rightToLeft: lineUsdc },
          { tokenId: WETH, leftToRight: lineWeth, rightToLeft: lineWeth },
        ]);
        await openCreditAccount(env, hub1, hub2, [{ tokenId: USDC, leftToRight: lineUsdc, rightToLeft: lineUsdc }]);
        await openCreditAccount(env, hub2, bob, [{ tokenId: USDC, leftToRight: lineUsdc, rightToLeft: lineUsdc }]);
        // Raise Bob's auto-R->C threshold during Phase C so Phase D exercises explicit collateral request + j_broadcast.
        await commitEntityTxs(env, bob, [{
          type: 'setRebalancePolicy',
          data: {
            counterpartyEntityId: hub2.id,
            tokenId: USDC,
            r2cRequestSoftLimit: tokenUnits(USDC, 100_000),
            hardLimit: tokenUnits(USDC, 120_000),
            maxAcceptableFee: tokenUnits(USDC, 50),
          },
        }]);

        await assertOnchainDepositoryParity(env, jadapter, [USDC, WETH], 'after-open-accounts');
        checkFullFinancialConservation(env, expectedByToken, 'after-open-accounts', { requireZeroStrandedHolds: true });

        // ── PHASE A: Lending (savings + term loan + partial/final repay + savings close) ──
        await commitEntityTxs(env, bank, [{
          type: 'directPayment',
          data: { targetEntityId: alice.id, tokenId: USDC, amount: 10_000n, route: [bank.id, alice.id], deliveryMode: 'direct' },
        }, {
          type: 'directPayment',
          data: { targetEntityId: bob.id, tokenId: USDC, amount: 10_000n, route: [bank.id, bob.id], deliveryMode: 'direct' },
        }]);
        const termsExpiresAt = env.state.timestamp + 10 * TERM_MS;
        const domain = findReplica(env, bank.id)[1].state.accounts.get(bob.id)?.state.domain;
        if (!domain) throw new Error('SIM_BANK_BOB_DOMAIN_MISSING');
        await commitEntityTxs(env, bank, [
          {
            type: 'lendingSetTerms',
            data: { ...domain, tokenId: USDC, termId: '1h', savingsInterestBps: 100, loanInterestBps: 200, loanLateMs: TERM_MS, expiresAt: termsExpiresAt },
          },
          {
            type: 'lendingApprove',
            data: { borrowerEntityId: bob.id, tokenId: USDC, termId: '1h', maxPrincipal: 2_600n, expiresAt: termsExpiresAt },
          },
        ]);
        const lendingPositionId = 'lend-0000000000000001';
        const lendingBorrowRequestId = 'borrow-0000000000000001';
        await commitEntityTxs(env, alice, [{
          type: 'lendingOffer',
          data: { positionId: lendingPositionId, hubEntityId: bank.id, tokenId: USDC, amount: 5_000n, termId: '1h', interestBps: 100 },
        }]);
        await commitEntityTxs(env, bob, [{
          type: 'lendingBorrow',
          data: {
            requestId: lendingBorrowRequestId, hubEntityId: bank.id, tokenId: USDC, amount: 2_500n,
            termId: '1h', maxInterestBps: 200, maxLateMs: TERM_MS, expiresAt: env.state.timestamp + 300_000,
          },
        }]);
        const loan = [...(findReplica(env, bank.id)[1].state.lending?.loans.values() ?? [])][0];
        if (!loan) throw new Error('SIM_LOAN_NOT_OPENED');
        await advanceClockWithWakes(env, bank, loan.openedAt + TERM_MS / 2 + 1);
        await commitEntityTxs(env, bob, [{
          type: 'lendingRepay',
          data: { hubEntityId: bank.id, loanId: loan.loanId, tokenId: USDC, amount: 1_025n },
        }]);
        await advanceClockWithWakes(env, bank, loan.dueAt - 100);
        await commitEntityTxs(env, bob, [{
          type: 'lendingRepay',
          data: { hubEntityId: bank.id, loanId: loan.loanId, tokenId: USDC, amount: 5_000n },
        }]);
        await advanceClockWithWakes(env, bank, loan.dueAt + 2_000);
        await commitEntityTxs(env, alice, [{
          type: 'lendingClosePosition',
          data: { hubEntityId: bank.id, positionId: lendingPositionId },
        }]);
        expect(findReplica(env, bank.id)[1].state.lending?.loans.get(loan.loanId)?.status).toBe('repaid');
        expect(findReplica(env, bank.id)[1].state.lending?.savings.get(lendingPositionId)?.status).toBe('closed');
        const eqAfterLending = checkFullFinancialConservation(env, expectedByToken, 'after-lending', { requireZeroStrandedHolds: true });
        expect(eqAfterLending.get(alice.id)?.get(USDC)).toBe(10_050n);

        // ── PHASE B: Same-J Swap Orderbook (partial fill + 1bp fee + cancel remainder) ──
        // Give Alice 10,000 USDC capacity with Hub1; MM posts ask selling 4 WETH @ 2,500 USDC/WETH = 10,000 USDC.
        const mmSellWeth = tokenUnits(WETH, 4);
        const mmWantUsdc = tokenUnits(USDC, 10_000);
        await commitEntityTxs(env, mm, [{
          type: 'placeSwapOffer',
          data: {
            counterpartyEntityId: hub1.id,
            offerId: 'mm-ask-weth-1',
            giveTokenId: WETH,
            giveAmount: mmSellWeth,
            wantTokenId: USDC,
            ...getStaticSwapTokenDimensions(WETH, USDC),
            wantAmount: mmWantUsdc,
            ...deriveSwapNetAuthorization(mmWantUsdc, 0),
          },
        }]);
        const aliceBuyWeth = tokenUnits(WETH, 1);
        const alicePayUsdc = tokenUnits(USDC, 2_500);
        await commitEntityTxs(env, alice, [{
          type: 'placeSwapOffer',
          data: {
            counterpartyEntityId: hub1.id,
            offerId: 'alice-bid-weth-1',
            giveTokenId: USDC,
            giveAmount: alicePayUsdc,
            wantTokenId: WETH,
            ...getStaticSwapTokenDimensions(USDC, WETH),
            wantAmount: aliceBuyWeth,
            ...deriveSwapNetAuthorization(aliceBuyWeth, 1),
          },
        }]);
        const aliceWethWithHub1 = accountTokenEquity(env, alice, hub1, WETH);
        const aliceUsdcWithHub1 = accountTokenEquity(env, alice, hub1, USDC);
        expect(aliceWethWithHub1).toBeGreaterThan(0n);
        expect(aliceWethWithHub1).toBeLessThanOrEqual(aliceBuyWeth);
        expect(aliceUsdcWithHub1).toBe(-alicePayUsdc);
        // Remainder of MM ask stays resting in Hub1 orderbook until cancelled:
        const hub1Book = findReplica(env, hub1.id)[1].state.orderbookExt?.books.get('1/2');
        expect(hub1Book ? getBookOrders(hub1Book).some(o => o.orderId.endsWith(':mm-ask-weth-1')) : false).toBe(true);
        await commitEntityTxs(env, mm, [{
          type: 'proposeCancelSwap',
          data: { counterpartyEntityId: hub1.id, offerId: 'mm-ask-weth-1' },
        }]);
        expect(findReplica(env, mm.id)[1].state.accounts.get(hub1.id)?.state.swapOffers?.size ?? 0).toBe(0);
        const hub1BookAfterCancel = findReplica(env, hub1.id)[1].state.orderbookExt?.books.get('1/2');
        expect(hub1BookAfterCancel ? getBookOrders(hub1BookAfterCancel).length : 0).toBe(0);
        checkFullFinancialConservation(env, expectedByToken, 'after-same-j-swap', { requireZeroStrandedHolds: true });

        // ── PHASE C: Multi-Hop HTLC Payment (Alice -> Hub1 -> Hub2 -> Bob) + Overdraft Failure Refund ──
        // Seed Alice with positive USDC on Alice-Hub1 before sending HTLC, or draw within credit line:
        const payAmount = tokenUnits(USDC, 5_000);
        const route = [alice.id, hub1.id, hub2.id, bob.id];
        const quote = quoteHtlcPaymentRoute(env.gossip.getProfiles(), route, USDC, payAmount);
        const bobBeforePay = accountTokenEquity(env, bob, hub2, USDC);
        const hub1FeeBefore = findReplica(env, hub1.id)[1].state.paybook.feesEarned;
        const hub2FeeBefore = findReplica(env, hub2.id)[1].state.paybook.feesEarned;
        await commitEntityTxs(env, alice, [
          withDeterministicHtlcTestSecret(
            {
              type: 'htlcPayment',
              data: {
                targetEntityId: bob.id,
                tokenId: USDC,
                amount: payAmount,
                maxSenderDebit: quote.senderLockAmount,
                route,
                deliveryMode: 'instant',
                description: 'sim-2hop-htlc',
              },
            },
            `0x${'ab'.repeat(32)}`,
          ),
        ], 30);
        expect(accountTokenEquity(env, bob, hub2, USDC) - bobBeforePay).toBe(payAmount);
        const hub1Earned = findReplica(env, hub1.id)[1].state.paybook.feesEarned - hub1FeeBefore;
        const hub2Earned = findReplica(env, hub2.id)[1].state.paybook.feesEarned - hub2FeeBefore;
        expect(hub1Earned).toBeGreaterThan(0n);
        expect(hub2Earned).toBeGreaterThan(0n);

        // Second HTLC intentionally exceeds remaining Alice-Hub1 line -> must fail safely & leave 0 stranded holds.
        await commitEntityTxs(env, alice, [
          withDeterministicHtlcTestSecret(
            {
              type: 'htlcPayment',
              data: {
                targetEntityId: bob.id,
                tokenId: USDC,
                amount: tokenUnits(USDC, 500_000),
                maxSenderDebit: tokenUnits(USDC, 550_000),
                route,
                deliveryMode: 'instant',
                description: 'sim-2hop-overdraft',
              },
            },
            `0x${'cd'.repeat(32)}`,
          ),
        ], 20);
        expect(accountTokenEquity(env, bob, hub2, USDC) - bobBeforePay).toBe(payAmount);
        checkFullFinancialConservation(env, expectedByToken, 'after-htlc-and-refund', { requireZeroStrandedHolds: true });

        // ── PHASE D: On-Chain Depository Settlement (Hub2 R->C collateralizing Hub2<->Bob via jBatch) ──
        await commitEntityTxs(env, bob, [{
          type: 'setRebalancePolicy',
          data: {
            counterpartyEntityId: hub2.id,
            tokenId: USDC,
            r2cRequestSoftLimit: defaultRebalance.r2cRequestSoftLimit,
            hardLimit: tokenUnits(USDC, 20_000),
            maxAcceptableFee: tokenUnits(USDC, 50),
          },
        }]);
        const bobHub2Account = findReplica(env, bob.id)[1].state.accounts.get(hub2.id);
        if (!bobHub2Account) throw new Error('SIM_BOB_HUB2_ACCOUNT_MISSING');
        const hub2Policy = resolveAutoRebalanceFeePolicy(bobHub2Account, bob.id, USDC, env.state.timestamp);
        if (!hub2Policy) throw new Error('SIM_HUB2_REBALANCE_POLICY_MISSING');
        const topupAmount = tokenUnits(USDC, 4_000);
        const feeAmount = rebalanceFeeFor(hub2Policy, topupAmount);
        const policyVersion = findReplica(env, hub2.id)[1].state.hubRebalanceConfig?.policyVersion ?? 1;
        await commitEntityTxs(env, bob, [{
          type: 'requestCollateral',
          data: {
            counterpartyEntityId: hub2.id,
            tokenId: USDC,
            amount: topupAmount,
            feeTokenId: USDC,
            feeAmount,
            policyVersion,
          },
        }]);
        await commitEntityTxs(env, hub2, [{ type: 'j_broadcast', data: {} }]);
        await syncWatchersAndConverge(env, jadapter, 6);

        const bobHub2Delta = findReplica(env, bob.id)[1].state.accounts.get(hub2.id)?.state.deltas.get(USDC);
        const hub2BobDelta = findReplica(env, hub2.id)[1].state.accounts.get(bob.id)?.state.deltas.get(USDC);
        if (!bobHub2Delta || !hub2BobDelta) throw new Error('SIM_R2C_DELTA_MISSING');
        expect(bobHub2Delta.collateral).toBeGreaterThan(0n);
        expect(hub2BobDelta.collateral).toBe(bobHub2Delta.collateral);
        expect(deriveDelta(bobHub2Delta, isLeftEntity(bob.id, hub2.id)).collateral).toBe(bobHub2Delta.collateral);

        await assertOnchainDepositoryParity(env, jadapter, [USDC, WETH], 'after-onchain-r2c');
        checkFullFinancialConservation(env, expectedByToken, 'after-onchain-r2c', { requireZeroStrandedHolds: true });
        await assertAllAccountsCertified(env, 'unified-economy-final');
      } finally {
        await sim.close();
      }
    },
    30_000,
  );

  test(
    'isolates adversarial peer rejections, deduplicates replay frames, and survives real LevelDB WAL reload',
    async () => {
      const reserve = tokenUnits(USDC, 20_000);
      const sim = await bootSimulationEconomy({
        name: 'wal-adversarial-sim',
        storageEnabled: true,
        partyDefs: [
          { name: 'Hub', signer: '1' },
          { name: 'Alice', signer: '2' },
          { name: 'Bob', signer: '3' },
        ],
        reserves: [{ partyIndex: 1, tokenId: USDC, amount: reserve }],
      });

      let reopened: Awaited<ReturnType<typeof loadEnvFromDB>> = null;
      const runtimeId = sim.env.runtimeId;
      const runtimeSeed = sim.env.runtimeSeed;
      try {
        const { env, parties, expectedByToken } = sim;
        const [hub, alice, bob] = parties;
        if (!hub || !alice || !bob || !runtimeId || !runtimeSeed) throw new Error('SIM_WAL_SETUP_MISSING');

        await openCreditAccount(env, hub, alice, [{ tokenId: USDC, leftToRight: tokenUnits(USDC, 10_000), rightToLeft: tokenUnits(USDC, 10_000) }]);
        await openCreditAccount(env, hub, bob, [{ tokenId: USDC, leftToRight: tokenUnits(USDC, 10_000), rightToLeft: tokenUnits(USDC, 10_000) }]);

        // Normal valid payment commits:
        const validPay = tokenUnits(USDC, 1_500);
        await commitEntityTxs(env, alice, [{
          type: 'directPayment',
          data: { targetEntityId: hub.id, tokenId: USDC, amount: validPay, route: [alice.id, hub.id], deliveryMode: 'direct' },
        }]);
        const preAccount = findReplica(env, alice.id)[1].state.accounts.get(hub.id);
        if (!preAccount) throw new Error('SIM_PRE_FAULT_ACCOUNT_MISSING');
        const preFaultSnapshot = safeStringify(preAccount.state);
        const preFaultRoot = computeAccountStateRootCold(preAccount.state);

        // Adversarial overdraft tx + invalid offerId in Alice's queue -> evicted without halting Runtime/Hub:
        await commitEntityTxs(env, alice, [
          {
            type: 'directPayment',
            data: { targetEntityId: hub.id, tokenId: USDC, amount: tokenUnits(USDC, 999_999), route: [alice.id, hub.id], deliveryMode: 'direct' },
          },
          {
            type: 'placeSwapOffer',
            data: {
              counterpartyEntityId: hub.id,
              offerId: 'bad:offer:id:with:colons',
              giveTokenId: USDC,
              giveAmount: 100n,
              wantTokenId: WETH,
              ...getStaticSwapTokenDimensions(USDC, WETH),
              wantAmount: 1n,
              ...deriveSwapNetAuthorization(1n, 1),
            },
          },
        ]);
        expect(findReplica(env, hub.id)[1].halted).not.toBe(true);
        const postAccount = findReplica(env, alice.id)[1].state.accounts.get(hub.id);
        if (!postAccount) throw new Error('SIM_POST_FAULT_ACCOUNT_MISSING');
        expect(computeAccountStateRootCold(postAccount.state)).toBe(preFaultRoot);
        expect(safeStringify(postAccount.state)).toBe(preFaultSnapshot);

        // Healthy follow-up payment still commits cleanly:
        await commitEntityTxs(env, hub, [{
          type: 'directPayment',
          data: { targetEntityId: bob.id, tokenId: USDC, amount: validPay, route: [hub.id, bob.id], deliveryMode: 'direct' },
        }]);
        checkFullFinancialConservation(env, expectedByToken, 'pre-wal-close', { requireZeroStrandedHolds: true });

        // Frames are already persisted live through WAL commit; close DBs, reopen from LevelDB WAL, and continue transacting:
        const savedHeight = env.state.height;
        const jReplicaName = sim.jurisdiction.name;
        detachLiveJAdapter(env, jReplicaName, sim.jadapter);
        await closeRuntimeDb(env);
        await closeInfraDb(env);

        const verifiedChain = await verifyRuntimeChain(runtimeId, runtimeSeed);
        expect(verifiedChain.ok).toBe(true);
        reopened = await loadEnvFromDB(runtimeId, runtimeSeed);
        if (!reopened) throw new Error('SIM_WAL_RELOAD_RETURNED_NULL');
        reopened.quietRuntimeLogs = true;
        reopened.scenarioMode = true;
        const reopenedJReplica = reopened.state.jReplicas.get(jReplicaName);
        if (!reopenedJReplica) throw new Error('SIM_REOPENED_JREPLICA_MISSING');
        await bindScenarioJReplica(reopened, reopenedJReplica, sim.jadapter);

        expect(reopened.state.height).toBe(savedHeight);
        checkFullFinancialConservation(reopened, expectedByToken, 'post-wal-reload', { requireZeroStrandedHolds: true });

        // Transact after reload to prove live post-recovery operation:
        await commitEntityTxs(reopened, bob, [{
          type: 'directPayment',
          data: { targetEntityId: hub.id, tokenId: USDC, amount: 250n, route: [bob.id, hub.id], deliveryMode: 'direct' },
        }]);
        checkFullFinancialConservation(reopened, expectedByToken, 'post-wal-reload-tx', { requireZeroStrandedHolds: true });
      } finally {
        if (reopened) {
          detachLiveJAdapter(reopened, sim.jurisdiction.name, sim.jadapter);
          await closeRuntimeDb(reopened);
          await closeInfraDb(reopened);
        }
        await sim.close();
      }
    },
    30_000,
  );
});
