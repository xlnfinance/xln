import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { asTokenId } from '../../protocol/units';
import { BLOCKCHAIN, TIMING } from '../../config/constants';
import { getCreditRequestCap } from '../../account/config/defaults';
import { requireCatalogAnchor } from '../../jurisdiction/machine/config/usd-reference-rate';
import { CROSS_J_LEG_MARGIN } from '../../extensions/cross-j/deadlines';
import { buildCrossJurisdictionFillInstruction } from '../../extensions/cross-j/orderbook';
import { applyCrossJurisdictionFillProgress, crossJurisdictionFillRatioAfter } from '../../extensions/cross-j';
import { buildCrossJurisdictionFillProgressData } from '../../extensions/cross-j/fill-notice';
import { applyCommand, createBook, crossJurisdictionExecutableQtyLotsForDimensions, ORDERBOOK_PRICE_SCALE } from '../../books/swap';
import { LENDING_YEAR_MS } from '../../protocol/dispute/lending-covenant';
import { demandSavingsRenewals } from '../../books/lend/renewals';
import { retireDisputedLendingClaims } from '../../books/lend/lifecycle';
import { handleRequestCollateral } from '../../account/tx/handlers/rebalance/request-collateral';
import { handleRebalanceRefund } from '../../account/tx/handlers/rebalance/refund';
import { createDefaultDelta } from '../../account/state/delta';
import { PersistentAccountStateMap } from '../../account/state/persistent-state-map';
import {
  accountTransitionView,
  beginAccountTransition,
  commitAccountTransition,
  discardAccountTransition,
  publishAccountOverlay,
} from '../../account/state/candidate-overlay';
import { entity, makeAccount } from '../helpers/cross-j';
import type { EntityState } from '../../entity/types';
import type { AccountReplica } from '../../types/account';
import type { CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';

describe('kaizen core batch A (800+/1000 regressions)', () => {
  test('[960/1000] cross-j cumulative fill ratio is path-independent across fill fragmentation', () => {
    const maker = entity('11');
    const hub = entity('22');
    const route: CrossJurisdictionSwapRoute = {
      orderId: 'order-path-indep',
      status: 'resting',
      expiresAt: 100_000,
      fillSeq: 0,
      fillRatio: 0,
      filledAmount: 0n,
      source: {
        jurisdiction: 'stack:31337:0x1111111111111111111111111111111111111111',
        entityId: maker,
        counterpartyEntityId: hub,
        tokenId: 1,
        amount: 65_535_000n,
      },
      target: {
        jurisdiction: 'stack:31338:0x2222222222222222222222222222222222222222',
        entityId: hub,
        counterpartyEntityId: maker,
        tokenId: 3,
        amount: 65_535_000n,
      },
    } as CrossJurisdictionSwapRoute;
    const makeMeta = (currentRoute: typeof route) => ({
      pairId: 'cross:1:3',
      side: 1 as const,
      baseTokenId: 1,
      quoteTokenId: 3,
      baseAmount: 65_535_000n,
      quoteAmount: 65_535_000n,
      priceTicks: ORDERBOOK_PRICE_SCALE,
      makerId: maker,
      route: currentRoute,
      offer: {
        offerId: 'order-path-indep',
        makerIsLeft: true,
        fromEntity: maker,
        toEntity: hub,
        createdHeight: 1,
        giveTokenId: 1,
        giveTokenDecimals: 6,
        giveAmount: 65_535_000n,
        wantTokenId: 3,
        wantTokenDecimals: 6,
        wantAmount: 65_535_000n,
        maxFee: 0n,
        minNetReceive: 65_535_000n,
        priceTicks: ORDERBOOK_PRICE_SCALE,
        timeInForce: 'GTC' as const,
      },
    });
    const oneShot = buildCrossJurisdictionFillInstruction(maker, 'order-path-indep', `${maker}:order-path-indep`, makeMeta(route), {
      filledLots: 13_107_000n,
      weightedCost: 13_107_000n * ORDERBOOK_PRICE_SCALE,
    });
    expect(crossJurisdictionFillRatioAfter(route, oneShot!.executionTargetAmount)).toBe(13_107);

    // Two 10% fills (6,553,500 each): first rounds to 6,554 (claiming 6,554,000),
    // second MUST accumulate from exact executionTargetAmount (6,553,500 + 6,553,500 = 13,107,000) -> 13,107, NOT 13,108.
    const first = buildCrossJurisdictionFillInstruction(maker, 'order-path-indep', `${maker}:order-path-indep`, makeMeta(route), {
      filledLots: 6_553_500n,
      weightedCost: 6_553_500n * ORDERBOOK_PRICE_SCALE,
    });
    const afterFirst = applyCrossJurisdictionFillProgress(route, buildCrossJurisdictionFillProgressData(first!), 2_000)!;
    expect(afterFirst.cumulativeFillRatio).toBe(6_554);
    const second = buildCrossJurisdictionFillInstruction(maker, 'order-path-indep', `${maker}:order-path-indep`, makeMeta(afterFirst), {
      filledLots: 6_553_500n,
      weightedCost: 6_553_500n * ORDERBOOK_PRICE_SCALE,
    });
    expect(applyCrossJurisdictionFillProgress(afterFirst, buildCrossJurisdictionFillProgressData(second!), 3_000)?.cumulativeFillRatio)
      .toBe(13_107);
  });

  test('[920/1000] cross-j executable lots honor 6-decimal TRON WTRX instead of 18-decimal global slot 2', () => {
    // 1 WTRX (6 decimals = 1_000_000 base units) at price 0.25 USDC (ORDERBOOK_PRICE_SCALE / 4) -> 250_000 quote units.
    const lots = crossJurisdictionExecutableQtyLotsForDimensions(6, 6, 1_000_000n, 250_000n, ORDERBOOK_PRICE_SCALE / 4n);
    expect(lots).toBe(1_000_000n);
  });

  test('[870/1000] swapbook FOK continues past lot-rounded partial maker fill to next executable price level', () => {
    let book = createBook({ bucketWidthTicks: 1n, maxOrders: 64, stpPolicy: 0 });
    book = applyCommand(book, {
      kind: 0, orderId: 'ask-1', ownerId: 'm1', side: 1, priceTicks: 100n, qtyLots: 5n, tif: 0, postOnly: false,
    }).state;
    book = applyCommand(book, {
      kind: 0, orderId: 'ask-2', ownerId: 'm2', side: 1, priceTicks: 101n, qtyLots: 2n, tif: 0, postOnly: false,
    }).state;
    const res = applyCommand(
      book,
      { kind: 0, orderId: 'bid-fok', ownerId: 't1', side: 0, priceTicks: 101n, qtyLots: 3n, tif: 2, postOnly: false },
      { executionQtyMultipleAtPrice: price => (price === 100n ? 2n : 1n) },
    );
    const trades = res.events.filter(e => e.type === 'TRADE');
    expect(trades).toHaveLength(2);
    expect(trades[0]).toMatchObject({ makerOrderId: 'ask-1', qty: 2n });
    expect(trades[1]).toMatchObject({ makerOrderId: 'ask-2', qty: 1n });
  });

  test('[860/1000] CROSS_J_LEG_MARGIN is a day and bounds current operator delivery config', () => {
    expect(CROSS_J_LEG_MARGIN).toBe(86_400);
    const configured = BLOCKCHAIN.CONFIRMATION_BLOCKS * 12 + BLOCKCHAIN.J_WATCHER_POLL_INTERVAL_MS / 1000 + 24 + (2 * TIMING.TIMESTAMP_DRIFT_MS) / 1000;
    expect(configured).toBeLessThanOrEqual(CROSS_J_LEG_MARGIN);
  });

  test('[935/1000] demandSavingsRenewals picks identical first position regardless of Map insertion order', () => {
    const bank = entity('aa');
    const saver = entity('11');
    const account = makeAccount(saver, bank);
    const delta1 = { ...createDefaultDelta(1), collateral: 10_000n, ondelta: 0n, leftCreditLimit: 50_000n, rightCreditLimit: 50_000n };
    const delta2 = { ...createDefaultDelta(2), collateral: 10_000n, ondelta: 0n, leftCreditLimit: 50_000n, rightCreditLimit: 50_000n };
    account.state.deltas = PersistentAccountStateMap.fromEntries('deltas', [[1, delta1], [2, delta2]]);
    const day = 86_400_000;
    const termMs = LENDING_YEAR_MS;
    const now = termMs - day + 5_000;
    const mkClaim = (tokenId: number) => ({
      kind: 'demand' as const, tokenId, creditorIsLeft: true, principal: 1_000n,
      interestBps: 500, openedAt: 0, accruedAt: 0, accruedInterest: 0n, interestRemainder: 0n, termMs, lateMs: 0,
    });
    account.state.subcontracts = PersistentAccountStateMap.fromEntries('subcontracts', [
      ['lend-ff', mkClaim(1)],
      ['lend-00', mkClaim(2)],
    ]);
    const mkPos = (positionId: string, tokenId: number) => ({
      positionId, lenderEntityId: saver, tokenId, principalAmount: 1_000n, interestBps: 500,
      termId: 'demand' as const, openedAt: 0, maturesAt: termMs, status: 'open' as const, updatedAt: 0,
    });
    const mkState = (order: [string, ReturnType<typeof mkPos>][]): EntityState => ({
      entityId: bank,
      timestamp: now,
      accounts: new Map([[saver, account]]),
      lending: {
        terms: new Map([
          [`${account.state.domain.chainId}:${account.state.domain.depositoryAddress.toLowerCase()}:1:demand`, { savingsInterestBps: 500, borrowInterestBps: 800, expiresAt: now + termMs }],
          [`${account.state.domain.chainId}:${account.state.domain.depositoryAddress.toLowerCase()}:2:demand`, { savingsInterestBps: 500, borrowInterestBps: 800, expiresAt: now + termMs }],
        ]),
        savings: new Map(order),
        loans: new Map(),
      },
    } as unknown as EntityState);

    const liveOrder = demandSavingsRenewals(mkState([['lend-ff', mkPos('lend-ff', 1)], ['lend-00', mkPos('lend-00', 2)]]));
    const restoredOrder = demandSavingsRenewals(mkState([['lend-00', mkPos('lend-00', 2)], ['lend-ff', mkPos('lend-ff', 1)]]));
    expect(liveOrder).toHaveLength(1);
    expect(restoredOrder).toHaveLength(1);
    expect(liveOrder[0]!.tx).toEqual(restoredOrder[0]!.tx);
    expect((liveOrder[0]!.tx as { data: { positionId: string } }).data.positionId).toBe('lend-00');
  });

  test('[910/1000] retireDisputedLendingClaims does not retire another Account position sharing positionId', () => {
    const bank = entity('bb');
    const peerBank = entity('cc');
    const customer = entity('11');
    // Bank has its OWN deposit `lend-shared` at peerBank (bank is creditor -> creditorIsLeft=true since bb < cc).
    const peerAccount = makeAccount(bank, peerBank);
    peerAccount.state.subcontracts = PersistentAccountStateMap.fromEntries('subcontracts', [[
      'lend-shared',
      {
        kind: 'savings' as const, tokenId: 1, creditorIsLeft: true, principal: 500n,
        interestBps: 500, openedAt: 0, accruedAt: 0, accruedInterest: 0n, interestRemainder: 0n, termMs: 86_400_000, lateMs: 0,
      },
    ]]);
    const customerPool = {
      positionId: 'lend-shared', lenderEntityId: customer, tokenId: 1, principal: 1_000n,
      interestBps: 500, termId: '30d' as const, openedAt: 0, maturesAt: 86_400_000, status: 'open' as const, updatedAt: 0,
    };
    const state = {
      entityId: bank,
      timestamp: 5_000,
      accounts: new Map([[peerBank, peerAccount]]),
      lending: { terms: new Map(), savings: new Map([['lend-shared', customerPool]]), loans: new Map() },
    } as unknown as EntityState;

    retireDisputedLendingClaims(state, peerAccount);
    expect(customerPool.status).toBe('open');
  });

  test('[850/1000] zero-fee rebalance policy commits request_collateral cleanly and rejects unpaid refund', () => {
    const replica: AccountReplica = makeAccount(entity('11'), entity('22'));
    replica.currentHeight = 2;
    replica.state.rebalanceFeePolicies = PersistentAccountStateMap.fromEntries('rebalanceFeePolicies', [
      [1, { right: { policyVersion: 1, baseFee: 0n, liquidityFeeBps: 0n, gasFee: 0n, updatedAt: 1 } }],
    ]);
    replica.state.deltas = PersistentAccountStateMap.fromEntries('deltas', [
      [1, { ...createDefaultDelta(1), leftCreditLimit: 10_000n, rightCreditLimit: 10_000n }],
    ]);
    const t1 = beginAccountTransition(replica);
    const reqRes = handleRequestCollateral(accountTransitionView(t1), {
      type: 'request_collateral',
      data: { tokenId: 1, amount: 500n, feeTokenId: 1, feeAmount: 0n, policyVersion: 1 },
    }, true, 100);
    expect(reqRes.ok).toBe(true);
    publishAccountOverlay(replica, commitAccountTransition(t1).account);
    expect(replica.state.requestedRebalance.get(1)).toBe(500n);
    const feeState = replica.state.requestedRebalanceFeeState.get(1)!;
    expect(feeState.feePaidUpfront).toBe(0n);

    const t2 = beginAccountTransition(replica);
    const refundRes = handleRebalanceRefund(accountTransitionView(t2), {
      type: 'rebalance_refund',
      data: { requestId: feeState.requestId, requestTokenId: 1, amount: 1n, reason: 'policy_mismatch' },
    }, false);
    discardAccountTransition(t2);
    expect(refundRes.ok).toBe(false);
    if (!refundRes.ok) expect(refundRes.rejection.message).toContain('no prepaid fee to refund');
  });

  test('TS and Rust share identical cross-j deadline margin and zero credit request cap constants', () => {
    const repoRoot = join(import.meta.dir, '../../..');
    const rustCrossJ = readFileSync(join(repoRoot, 'rscore/crates/engine/src/cross_j_route.rs'), 'utf8');
    const rustTokens = readFileSync(join(repoRoot, 'rscore/crates/protocol/src/tokens.rs'), 'utf8');
    const rustCreditRequest = readFileSync(join(repoRoot, 'rscore/crates/entity-kernel/src/account/credit_request.rs'), 'utf8');

    expect(CROSS_J_LEG_MARGIN).toBe(86_400);
    expect(rustCrossJ).toContain('pub const RESPONSE_SECONDS: u32 = 24 * 60 * 60;');
    expect(rustCrossJ).toContain('pub const CROSS_J_LEG_MARGIN: u64 = RESPONSE_SECONDS as u64;');
    expect(getCreditRequestCap(requireCatalogAnchor(asTokenId(1)))).toBe(0n);
    expect(rustTokens).toContain('pub const CREDIT_REQUEST_CAP_USD: u64 = 0;');
    expect(rustCreditRequest).toContain('if cap <= BigInt::from(0)');
  });
});
