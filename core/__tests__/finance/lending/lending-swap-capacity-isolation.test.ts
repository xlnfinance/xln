import { describe, expect, test } from 'bun:test';
import { applyAccountTxToMutableReplica } from '../../../account/tx/apply';
import { hasQueuedWork, heldForwardWaits } from '../../../account/consensus/held-forward';
import { effectiveAccountOutCapacity } from '../../../account/validation/lending-risk';
import { localAvailableOutboundCapacity } from '../../../books/pay/outbound-capacity';
import { sameMatchCapacity } from '../../../entity/tx/handlers/account/orderbook/same/capacity';
import { matchingDebtorLendingClaim, queuedTokenDebit, type SameOrderbookPass } from '../../../entity/tx/handlers/account/orderbook/same/pass';
import { lendingCovenantHash, lendingMaximumAmount } from '../../../protocol/dispute/lending-covenant';
import type { EntityState } from '../../../entity/types';
import type { AccountReplica, AccountTx } from '../../../types/account';
import { entity, makeAccount, putTestAccountDelta } from '../../helpers/cross-j';

const USER = entity('11');
const HUB = entity('22');
const POSITION = 'lend-aaaa1111bbbb2222';

const setupZeroCreditWithSavings = async (hubCollateral = 1_100n, userCollateral = 1_000n) => {
  const account = makeAccount(USER, HUB);
  // Token 1 (USDC): totalDelta = userCollateral (User is LEFT, positive offdelta means User owns it).
  putTestAccountDelta(account, {
    tokenId: 1,
    collateral: hubCollateral,
    ondelta: userCollateral,
    offdelta: 0n,
    leftCreditLimit: 0n,
    rightCreditLimit: 0n,
    leftAllowance: 0n,
    rightAllowance: 0n,
    leftHold: 0n,
    rightHold: 0n,
  });
  // Token 2 (WETH): User owns 1_000_000 units collateral (6 decimals for exact integer lot math).
  putTestAccountDelta(account, {
    tokenId: 2,
    collateral: 1_000_000n,
    ondelta: 1_000_000n,
    offdelta: 0n,
    leftCreditLimit: 0n,
    rightCreditLimit: 0n,
    leftAllowance: 0n,
    rightAllowance: 0n,
    leftHold: 0n,
    rightHold: 0n,
  });
  const fund: AccountTx = {
    type: 'lending_fund',
    data: {
      positionId: POSITION,
      lenderEntityId: USER,
      hubEntityId: HUB,
      tokenId: 1,
      amount: 1_000n,
      termId: '1d',
      interestBps: 1_000, // max obligation = 1_100n
    },
  };
  const funded = await applyAccountTxToMutableReplica(account, fund, true, 1_000);
  expect(funded.ok).toBe(true);
  return account;
};

describe('Lending + Swapbooks capacity isolation', () => {
  test('P0-1A: blocks swap_offer whose want leg steals collateral encumbered by TermLoan at creditLimit=0', async () => {
    const account = await setupZeroCreditWithSavings(1_100n, 1_000n);
    const offer: AccountTx = {
      type: 'swap_offer',
      data: {
        offerId: 'offer-theft',
        makerIsLeft: true,
        giveTokenId: 2,
        giveTokenDecimals: 6,
        giveAmount: 1_000_000n,
        wantTokenId: 1,
        wantTokenDecimals: 6,
        wantAmount: 1_100n,
        maxFee: 0n,
        minNetReceive: 1_100n,
        priceTicks: 11n,
        timeInForce: 0,
        nonce: 1n,
      },
    };
    const res = await applyAccountTxToMutableReplica(account, offer, true, 2_000);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.rejection.message).toContain('LENDING_CREDIT_EXPOSURE_EXCEEDED');
    }
  });

  test('allows legitimate swap_offer and swap_resolve when Hub has sufficient free collateral', async () => {
    const account = await setupZeroCreditWithSavings(2_200n, 1_000n);
    const offer: AccountTx = {
      type: 'swap_offer',
      data: {
        offerId: 'offer-legit',
        makerIsLeft: true,
        giveTokenId: 2,
        giveTokenDecimals: 6,
        giveAmount: 1_000_000n,
        wantTokenId: 1,
        wantTokenDecimals: 6,
        wantAmount: 1_100n,
        maxFee: 0n,
        minNetReceive: 1_100n,
        priceTicks: 11n,
        timeInForce: 0,
        nonce: 1n,
      },
    };
    const placed = await applyAccountTxToMutableReplica(account, offer, true, 2_000);
    expect(placed.ok).toBe(true);
    const resolved = await applyAccountTxToMutableReplica(
      account,
      {
        type: 'swap_resolve',
        data: {
          offerId: 'offer-legit',
          giveTokenId: 2,
          wantTokenId: 1,
          expectedRestingGiveAmount: 1_000_000n,
          giveAmount: 500_000n,
          wantAmount: 550n,
          feeAmount: 0n,
          cancelRemainder: false,
        },
      },
      false,
      2_100,
    );
    expect(resolved.ok).toBe(true);
  });

  test('P0-1B: sameMatchCapacity rejects match when Hub wantToken capacity is encumbered by TermLoan', async () => {
    const encumberedAccount = await setupZeroCreditWithSavings(1_100n, 1_000n);
    const freeAccount = makeAccount(entity('33'), HUB);
    putTestAccountDelta(freeAccount, {
      tokenId: 1,
      collateral: 5_000n,
      ondelta: 5_000n,
      offdelta: 0n,
      leftCreditLimit: 0n,
      rightCreditLimit: 0n,
      leftAllowance: 0n,
      rightAllowance: 0n,
      leftHold: 0n,
      rightHold: 0n,
    });
    putTestAccountDelta(freeAccount, {
      tokenId: 2,
      collateral: 5_000n,
      ondelta: 0n,
      offdelta: 0n,
      leftCreditLimit: 0n,
      rightCreditLimit: 0n,
      leftAllowance: 0n,
      rightAllowance: 0n,
      leftHold: 0n,
      rightHold: 0n,
    });
    const accounts = new Map<string, AccountReplica>([
      [USER, encumberedAccount],
      [entity('33'), freeAccount],
    ]);
    const meta = new Map([
      [
        'maker-offer',
        {
          offerId: 'maker-offer',
          accountId: USER,
          makerIsLeft: true,
          giveTokenId: 2,
          giveTokenDecimals: 0,
          giveAmount: 1_100n,
          wantTokenId: 1,
          wantTokenDecimals: 0,
          wantAmount: 1_100n,
          priceTicks: 10_000n,
          timeInForce: 0,
        },
      ],
      [
        'taker-offer',
        {
          offerId: 'taker-offer',
          accountId: entity('33'),
          makerIsLeft: true,
          giveTokenId: 1,
          giveTokenDecimals: 0,
          giveAmount: 1_100n,
          wantTokenId: 2,
          wantTokenDecimals: 0,
          wantAmount: 1_100n,
          priceTicks: 10_000n,
          timeInForce: 0,
        },
      ],
    ]);
    const pass = {
      hubState: { accounts },
      accountTxs: [],
      nextDebitTx: 0,
      queuedDebits: new Map(),
      subcontractObligations: new Map(),
      stagedAccountTxs: () => [],
      orderbookOfferMeta: meta,
    } as unknown as SameOrderbookPass;
    const admit = sameMatchCapacity(pass);
    const verdict = admit({ orderId: 'maker-offer' } as never, 'taker-offer', 10_000n, 1_100n);
    expect(verdict).toBe('cancel-maker');
  });

  test('R2 A1.1: two resting offers sharing exact free capacity both fill without double-counting', async () => {
    const account = await setupZeroCreditWithSavings(2_100n, 1_000n); // 1_000n free beyond 1_100n savings max
    for (const [offerId, nonce] of [['offer-a', 1n], ['offer-b', 2n]] as const) {
      const placed = await applyAccountTxToMutableReplica(
        account,
        {
          type: 'swap_offer',
          data: {
            offerId,
            makerIsLeft: true,
            giveTokenId: 2,
            giveTokenDecimals: 6,
            giveAmount: 500_000n,
            wantTokenId: 1,
            wantTokenDecimals: 6,
            wantAmount: 500n,
            maxFee: 0n,
            minNetReceive: 500n,
            priceTicks: 10n,
            timeInForce: 0,
            nonce,
          },
        },
        true,
        2_000,
      );
      expect(placed.ok).toBe(true);
    }
    const freeAccount = makeAccount(entity('33'), HUB);
    putTestAccountDelta(freeAccount, {
      tokenId: 1, collateral: 5_000n, ondelta: 5_000n, offdelta: 0n,
      leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
    });
    putTestAccountDelta(freeAccount, {
      tokenId: 2, collateral: 5_000_000n, ondelta: 0n, offdelta: 0n,
      leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
    });
    const makeMeta = (offerId: string, accountId: string, giveTokenId: number, wantTokenId: number, giveAmount: bigint, wantAmount: bigint, priceTicks: bigint) => ({
      offerId, accountId, makerIsLeft: true, giveTokenId, giveTokenDecimals: 6, giveAmount,
      wantTokenId, wantTokenDecimals: 6, wantAmount, priceTicks, timeInForce: 0,
    });
    const meta = new Map([
      ['offer-a', makeMeta('offer-a', USER, 2, 1, 500_000n, 500n, 10n)],
      ['offer-b', makeMeta('offer-b', USER, 2, 1, 500_000n, 500n, 10n)],
      ['taker-1', makeMeta('taker-1', entity('33'), 1, 2, 500n, 500_000n, 10n)],
      ['taker-2', makeMeta('taker-2', entity('33'), 1, 2, 500n, 500_000n, 10n)],
    ]);
    const accountTxs: SameOrderbookPass['accountTxs'] = [];
    const pass = {
      hubState: { accounts: new Map<string, AccountReplica>([[USER, account], [entity('33'), freeAccount]]) },
      accountTxs,
      nextDebitTx: 0,
      queuedDebits: new Map(),
      subcontractObligations: new Map(),
      stagedAccountTxs: () => [],
      orderbookOfferMeta: meta,
    } as unknown as SameOrderbookPass;

    // First command fills offer-a and records its swap_resolve in pass.accountTxs.
    const admit1 = sameMatchCapacity(pass);
    expect(admit1({ orderId: 'offer-a' } as never, 'taker-1', 10n, 500_000n)).toBe('fill');
    accountTxs.push({
      accountId: USER,
      tx: {
        type: 'swap_resolve',
        data: {
          offerId: 'offer-a', giveTokenId: 2, wantTokenId: 1,
          expectedRestingGiveAmount: 500_000n, giveAmount: 500_000n, wantAmount: 500n, feeAmount: 0n, cancelRemainder: true,
        },
      },
    });
    // Second command syncs offer-a's queued resolve and must still admit offer-b.
    const admit2 = sameMatchCapacity(pass);
    expect(admit2({ orderId: 'offer-b' } as never, 'taker-2', 10n, 500_000n)).toBe('fill');

    // Both resolves commit cleanly on Account.
    for (const offerId of ['offer-a', 'offer-b']) {
      const resolved = await applyAccountTxToMutableReplica(
        account,
        {
          type: 'swap_resolve',
          data: {
            offerId, giveTokenId: 2, wantTokenId: 1,
            expectedRestingGiveAmount: 500_000n, giveAmount: 500_000n, wantAmount: 500n, feeAmount: 0n, cancelRemainder: true,
          },
        },
        false,
        2_100,
      );
      expect(resolved.ok).toBe(true);
    }
  });

  test('R2 A1.2: partial GTC ask fill with price improvement reserves remainder wantAmount surplus', async () => {
    const buildScenario = async (hubCollateral: bigint) => {
      const account = await setupZeroCreditWithSavings(hubCollateral, 1_000n);
      putTestAccountDelta(account, {
        tokenId: 2, collateral: 2_000_000n, ondelta: 2_000_000n, offdelta: 0n,
        leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
      });
      const placed = await applyAccountTxToMutableReplica(
        account,
        {
          type: 'swap_offer',
          data: {
            offerId: 'offer-taker-ask',
            makerIsLeft: true,
            giveTokenId: 2,
            giveTokenDecimals: 6,
            giveAmount: 2_000_000n,
            wantTokenId: 1,
            wantTokenDecimals: 6,
            wantAmount: 1_000n,
            maxFee: 0n,
            minNetReceive: 1_000n,
            priceTicks: 5n,
            timeInForce: 0,
            nonce: 1n,
          },
        },
        true,
        2_000,
      );
      expect(placed.ok).toBe(true);
      const other = makeAccount(entity('33'), HUB);
      putTestAccountDelta(other, {
        tokenId: 1, collateral: 5_000n, ondelta: 5_000n, offdelta: 0n,
        leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
      });
      putTestAccountDelta(other, {
        tokenId: 2, collateral: 5_000_000n, ondelta: 0n, offdelta: 0n,
        leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
      });
      const pass = {
        hubState: { accounts: new Map<string, AccountReplica>([[USER, account], [entity('33'), other]]) },
        accountTxs: [],
        nextDebitTx: 0,
        queuedDebits: new Map(),
        subcontractObligations: new Map(),
        stagedAccountTxs: () => [],
        orderbookOfferMeta: new Map([
          ['bid-maker', {
            offerId: 'bid-maker', accountId: entity('33'), makerIsLeft: true,
            giveTokenId: 1, giveTokenDecimals: 6, giveAmount: 600n,
            wantTokenId: 2, wantTokenDecimals: 6, wantAmount: 1_000_000n, priceTicks: 6n, timeInForce: 0,
          }],
          ['offer-taker-ask', {
            offerId: 'offer-taker-ask', accountId: USER, makerIsLeft: true,
            giveTokenId: 2, giveTokenDecimals: 6, giveAmount: 2_000_000n,
            wantTokenId: 1, wantTokenDecimals: 6, wantAmount: 1_000n, priceTicks: 5n, timeInForce: 0,
          }],
        ]),
      } as unknown as SameOrderbookPass;
      return { account, pass };
    };

    // With 2_100n collateral (1_000n free beyond savings), 600n filled + 500n remainder = 1_100n > 1_000n -> cancel-taker.
    const tight = await buildScenario(2_100n);
    expect(sameMatchCapacity(tight.pass)({ orderId: 'bid-maker' } as never, 'offer-taker-ask', 6n, 1_000_000n)).toBe('cancel-taker');
    // Confirm real Account transition rejects the same resolve too.
    const rejected = await applyAccountTxToMutableReplica(
      tight.account,
      {
        type: 'swap_resolve',
        data: {
          offerId: 'offer-taker-ask', giveTokenId: 2, wantTokenId: 1,
          expectedRestingGiveAmount: 2_000_000n, giveAmount: 1_000_000n, wantAmount: 600n, feeAmount: 0n, cancelRemainder: false,
        },
      },
      false,
      2_100,
    );
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.rejection.message).toContain('LENDING_CREDIT_EXPOSURE_EXCEEDED');

    // With 2_200n collateral (1_100n free beyond savings), both matcher and Account commit cleanly.
    const funded = await buildScenario(2_200n);
    expect(sameMatchCapacity(funded.pass)({ orderId: 'bid-maker' } as never, 'offer-taker-ask', 6n, 1_000_000n)).toBe('fill');
    const committed = await applyAccountTxToMutableReplica(
      funded.account,
      {
        type: 'swap_resolve',
        data: {
          offerId: 'offer-taker-ask', giveTokenId: 2, wantTokenId: 1,
          expectedRestingGiveAmount: 2_000_000n, giveAmount: 1_000_000n, wantAmount: 600n, feeAmount: 0n, cancelRemainder: false,
        },
      },
      false,
      2_100,
    );
    expect(committed.ok).toBe(true);
  });

  test('P0-4: held Trusted forward waits on savings-encumbered Account without starving withdrawals', async () => {
    const account = await setupZeroCreditWithSavings(1_100n, 1_000n);
    const heldForward: AccountTx = {
      type: 'direct_payment',
      data: {
        tokenId: 1,
        amount: 500n,
        route: [USER],
        fromEntityId: HUB,
        toEntityId: USER,
        deliveryMode: 'trusted',
        trustedGatewayEntityId: HUB,
      },
    };
    const hubView = { ...account, proofHeader: { ...account.proofHeader, fromEntity: HUB, toEntity: USER } };
    hubView.mempool = [heldForward];
    expect(heldForwardWaits(hubView, heldForward)).toBe(true);
    expect(hasQueuedWork(hubView)).toBe(false);
  });

  test('creditor clamp invariant: creditor cannot spend unwithdrawn savings claim as collateral', async () => {
    const account = await setupZeroCreditWithSavings(1_100n, 1_000n);
    expect(effectiveAccountOutCapacity(account, 1, true)).toBe(0n);
  });

  test('R3 B1: omitted optional timeInForce defaults to GTC and still reserves remainder surplus', async () => {
    const account = await setupZeroCreditWithSavings(2_100n, 1_000n);
    putTestAccountDelta(account, {
      tokenId: 2, collateral: 2_000_000n, ondelta: 2_000_000n, offdelta: 0n,
      leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
    });
    // Intentionally omit optional timeInForce (defaults to GTC = 0 everywhere in protocol).
    const placed = await applyAccountTxToMutableReplica(
      account,
      {
        type: 'swap_offer',
        data: {
          offerId: 'offer-taker-no-tif',
          makerIsLeft: true,
          giveTokenId: 2,
          giveTokenDecimals: 6,
          giveAmount: 2_000_000n,
          wantTokenId: 1,
          wantTokenDecimals: 6,
          wantAmount: 1_000n,
          maxFee: 0n,
          minNetReceive: 1_000n,
          priceTicks: 5n,
          nonce: 1n,
        },
      },
      true,
      2_000,
    );
    expect(placed.ok).toBe(true);
    const other = makeAccount(entity('33'), HUB);
    putTestAccountDelta(other, {
      tokenId: 1, collateral: 5_000n, ondelta: 5_000n, offdelta: 0n,
      leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
    });
    putTestAccountDelta(other, {
      tokenId: 2, collateral: 5_000_000n, ondelta: 0n, offdelta: 0n,
      leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
    });
    const pass = {
      hubState: { accounts: new Map<string, AccountReplica>([[USER, account], [entity('33'), other]]) },
      accountTxs: [],
      nextDebitTx: 0,
      queuedDebits: new Map(),
      subcontractObligations: new Map(),
      stagedAccountTxs: () => [],
      orderbookOfferMeta: new Map([
        ['bid-maker', {
          offerId: 'bid-maker', accountId: entity('33'), makerIsLeft: true,
          giveTokenId: 1, giveTokenDecimals: 6, giveAmount: 600n,
          wantTokenId: 2, wantTokenDecimals: 6, wantAmount: 1_000_000n, priceTicks: 6n, timeInForce: 0,
        }],
        ['offer-taker-no-tif', {
          offerId: 'offer-taker-no-tif', accountId: USER, makerIsLeft: true,
          giveTokenId: 2, giveTokenDecimals: 6, giveAmount: 2_000_000n,
          wantTokenId: 1, wantTokenDecimals: 6, wantAmount: 1_000n, priceTicks: 5n, timeInForce: 0,
        }],
      ]),
    } as unknown as SameOrderbookPass;
    expect(sameMatchCapacity(pass)({ orderId: 'bid-maker' } as never, 'offer-taker-no-tif', 6n, 1_000_000n)).toBe('cancel-taker');
  });

  test('R3 B2a: Hub-creditor TermLoan does not cause false cancel-maker in sameMatchCapacity', async () => {
    const account = makeAccount(USER, HUB);
    putTestAccountDelta(account, {
      tokenId: 1, collateral: 1_010n, ondelta: 10n, offdelta: 0n,
      leftCreditLimit: 500n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
    });
    putTestAccountDelta(account, {
      tokenId: 2, collateral: 2_000_000n, ondelta: 2_000_000n, offdelta: 0n,
      leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
    });
    // Place two resting asks wanting 500n each (total 1_000n <= 1_000n Hub room).
    for (const [offerId, nonce] of [['offer-c1', 1n], ['offer-c2', 2n]] as const) {
      const placed = await applyAccountTxToMutableReplica(
        account,
        {
          type: 'swap_offer',
          data: {
            offerId, makerIsLeft: true, giveTokenId: 2, giveTokenDecimals: 6, giveAmount: 500_000n,
            wantTokenId: 1, wantTokenDecimals: 6, wantAmount: 500n, maxFee: 0n, minNetReceive: 500n,
            priceTicks: 10n, timeInForce: 0, nonce,
          },
        },
        true,
        1_000,
      );
      expect(placed.ok).toBe(true);
    }
    // Borrower requests 300n loan first, then Hub (RIGHT) disburses it -> baseOut becomes 700n while unclamped projectedRoom stays 1_000n.
    const borrowReq = await applyAccountTxToMutableReplica(
      account,
      {
        type: 'lending_borrow_request',
        data: {
          requestId: 'borrow-1111111111111111', hubEntityId: HUB, borrowerEntityId: USER,
          tokenId: 1, amount: 300n, termId: '1d', maxInterestBps: 100,
          maxLateMs: 86_400_000, expiresAt: 10_000,
        },
      },
      true,
      1_500,
    );
    expect(borrowReq.ok).toBe(true);
    const disburse = await applyAccountTxToMutableReplica(
      account,
      {
        type: 'lending_disburse',
        data: {
          loanId: 'loan-1111111111111111', requestId: 'borrow-1111111111111111', hubEntityId: HUB, borrowerEntityId: USER,
          tokenId: 1, amount: 300n, termId: '1d', interestBps: 0, maxInterestBps: 100, lateMs: 86_400_000,
          maxLateMs: 86_400_000, expiresAt: 10_000,
        },
      },
      false,
      2_000,
    );
    expect(disburse.ok).toBe(true);
    // Queue an unrelated outbound 100n payment (leaving 600n baseOut for the 500n fill).
    account.mempool = [{
      type: 'direct_payment',
      data: { tokenId: 1, amount: 100n, route: [USER], fromEntityId: HUB, toEntityId: USER },
    }];
    account.proofHeader = { ...account.proofHeader, fromEntity: HUB, toEntity: USER };
    const other = makeAccount(entity('33'), HUB);
    putTestAccountDelta(other, {
      tokenId: 1, collateral: 5_000n, ondelta: 5_000n, offdelta: 0n,
      leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
    });
    putTestAccountDelta(other, {
      tokenId: 2, collateral: 5_000_000n, ondelta: 0n, offdelta: 0n,
      leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
    });
    const makeMeta = (offerId: string, accountId: string, giveTokenId: number, wantTokenId: number, giveAmount: bigint, wantAmount: bigint) => ({
      offerId, accountId, makerIsLeft: true, giveTokenId, giveTokenDecimals: 6, giveAmount,
      wantTokenId, wantTokenDecimals: 6, wantAmount, priceTicks: 10n, timeInForce: 0,
    });
    const pass = {
      hubState: { accounts: new Map<string, AccountReplica>([[USER, account], [entity('33'), other]]) },
      accountTxs: [], nextDebitTx: 0, queuedDebits: new Map(), subcontractObligations: new Map(),
      stagedAccountTxs: () => [],
      orderbookOfferMeta: new Map([
        ['offer-c1', makeMeta('offer-c1', USER, 2, 1, 500_000n, 500n)],
        ['taker-c1', makeMeta('taker-c1', entity('33'), 1, 2, 500n, 500_000n)],
      ]),
    } as unknown as SameOrderbookPass;
    expect(sameMatchCapacity(pass)({ orderId: 'offer-c1' } as never, 'taker-c1', 10n, 500_000n)).toBe('fill');
    const resolved = await applyAccountTxToMutableReplica(
      account,
      {
        type: 'swap_resolve',
        data: {
          offerId: 'offer-c1', giveTokenId: 2, wantTokenId: 1,
          expectedRestingGiveAmount: 500_000n, giveAmount: 500_000n, wantAmount: 500n, feeAmount: 0n, cancelRemainder: true,
        },
      },
      false,
      2_100,
    );
    expect(resolved.ok).toBe(true);
  });

  test('R3 B2b: localAvailableOutboundCapacity enforces both baseOut and projected room on creditor TermLoan', async () => {
    const account = makeAccount(USER, HUB);
    putTestAccountDelta(account, {
      tokenId: 1, collateral: 1_000n, ondelta: 0n, offdelta: 0n,
      leftCreditLimit: 1_000n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
    });
    putTestAccountDelta(account, {
      tokenId: 2, collateral: 2_000_000n, ondelta: 2_000_000n, offdelta: 0n,
      leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
    });
    const borrowReq = await applyAccountTxToMutableReplica(
      account,
      {
        type: 'lending_borrow_request',
        data: {
          requestId: 'borrow-2222222222222222', hubEntityId: HUB, borrowerEntityId: USER,
          tokenId: 1, amount: 500n, termId: '1d', maxInterestBps: 100,
          maxLateMs: 86_400_000, expiresAt: 10_000,
        },
      },
      true,
      900,
    );
    expect(borrowReq.ok).toBe(true);
    const disburse = await applyAccountTxToMutableReplica(
      account,
      {
        type: 'lending_disburse',
        data: {
          loanId: 'loan-2222222222222222', requestId: 'borrow-2222222222222222', hubEntityId: HUB, borrowerEntityId: USER,
          tokenId: 1, amount: 500n, termId: '1d', interestBps: 0, maxInterestBps: 100, lateMs: 86_400_000,
          maxLateMs: 86_400_000, expiresAt: 10_000,
        },
      },
      false,
      1_000,
    );
    expect(disburse.ok).toBe(true);
    const placed = await applyAccountTxToMutableReplica(
      account,
      {
        type: 'swap_offer',
        data: {
          offerId: 'offer-loc-1', makerIsLeft: true, giveTokenId: 2, giveTokenDecimals: 6, giveAmount: 400_000n,
          wantTokenId: 1, wantTokenDecimals: 6, wantAmount: 400n, maxFee: 0n, minNetReceive: 400n,
          priceTicks: 10n, timeInForce: 0, nonce: 1n,
        },
      },
      true,
      1_100,
    );
    expect(placed.ok).toBe(true);
    // baseOut = 500n, queued full resolve = 400n -> remaining cash capacity MUST be 100n (not 500n).
    account.mempool = [{
      type: 'swap_resolve',
      data: {
        offerId: 'offer-loc-1', giveTokenId: 2, wantTokenId: 1,
        expectedRestingGiveAmount: 400_000n, giveAmount: 400_000n, wantAmount: 400n, feeAmount: 0n, cancelRemainder: true,
      },
    }];
    const hubState = {
      entityId: HUB,
      accounts: new Map([[USER, account]]),
      paybook: { entries: new Map() },
    } as unknown as EntityState;
    expect(localAvailableOutboundCapacity(hubState, USER, 1)).toBe(100n);
  });

  test('C1.1: queued first lending_disburse enables subcontract obligation check before subcontracts map is non-empty', async () => {
    const account = makeAccount(USER, HUB);
    putTestAccountDelta(account, {
      tokenId: 1, collateral: 1_000n, ondelta: 0n, offdelta: 0n,
      leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
    });
    putTestAccountDelta(account, {
      tokenId: 2, collateral: 2_000_000n, ondelta: 2_000_000n, offdelta: 0n,
      leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
    });
    const placed = await applyAccountTxToMutableReplica(
      account,
      {
        type: 'swap_offer',
        data: {
          offerId: 'offer-first-sub', makerIsLeft: true,
          giveTokenId: 2, giveTokenDecimals: 6, giveAmount: 2_000_000n,
          wantTokenId: 1, wantTokenDecimals: 6, wantAmount: 1_000n,
          maxFee: 0n, minNetReceive: 1_000n, priceTicks: 5n, timeInForce: 0, nonce: 1n,
        },
      },
      true,
      1_000,
    );
    expect(placed.ok).toBe(true);
    expect(account.state.subcontracts?.size ?? 0).toBe(0);
    // Queue a first lending_disburse on a different tokenId so baseOut(1) stays 1_000n while subcontracts will become non-empty.
    const stagedDisburse = {
      type: 'lending_disburse' as const,
      data: {
        loanId: 'loan-3333333333333333', requestId: 'borrow-3333333333333333',
        hubEntityId: HUB, borrowerEntityId: USER,
        tokenId: 99, amount: 1n, termId: '1d' as const, interestBps: 0, maxInterestBps: 100,
        lateMs: 86_400_000, maxLateMs: 86_400_000, expiresAt: 10_000,
      },
    };
    const other = makeAccount(entity('33'), HUB);
    putTestAccountDelta(other, {
      tokenId: 1, collateral: 5_000n, ondelta: 5_000n, offdelta: 0n,
      leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
    });
    putTestAccountDelta(other, {
      tokenId: 2, collateral: 5_000_000n, ondelta: 0n, offdelta: 0n,
      leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
    });
    const pass = {
      hubState: { accounts: new Map<string, AccountReplica>([[USER, account], [entity('33'), other]]) },
      accountTxs: [], nextDebitTx: 0, queuedDebits: new Map(), subcontractObligations: new Map(),
      stagedAccountTxs: (accountId: string) => (accountId === USER ? [stagedDisburse] : []),
      orderbookOfferMeta: new Map([
        ['bid-maker', {
          offerId: 'bid-maker', accountId: entity('33'), makerIsLeft: true,
          giveTokenId: 1, giveTokenDecimals: 6, giveAmount: 600n,
          wantTokenId: 2, wantTokenDecimals: 6, wantAmount: 1_000_000n, priceTicks: 6n, timeInForce: 0,
        }],
        ['offer-first-sub', {
          offerId: 'offer-first-sub', accountId: USER, makerIsLeft: true,
          giveTokenId: 2, giveTokenDecimals: 6, giveAmount: 2_000_000n,
          wantTokenId: 1, wantTokenDecimals: 6, wantAmount: 1_000n, priceTicks: 5n, timeInForce: 0,
        }],
      ]),
    } as unknown as SameOrderbookPass;
    // Price improvement wants 600n now + 500n remainder = 1_100n > 1_000n room -> cancel-taker.
    expect(sameMatchCapacity(pass)({ orderId: 'bid-maker' } as never, 'offer-first-sub', 6n, 1_000_000n)).toBe('cancel-taker');
  });

  test('C1 R2: staged same-token lending_disburse reduces baseOut without double-subtracting projected creditor room', async () => {
    const buildHubCase = async (disburseAmount: bigint) => {
      // Hub-perspective replica so queuedTokenDebit evaluates HUB (fromEntity=HUB) accurately.
      const account = makeAccount(HUB, USER);
      putTestAccountDelta(account, {
        tokenId: 1, collateral: 1_100n, ondelta: 0n, offdelta: 0n,
        leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
      });
      putTestAccountDelta(account, {
        tokenId: 2, collateral: 2_000_000n, ondelta: 2_000_000n, offdelta: 0n,
        leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
      });
      const placed = await applyAccountTxToMutableReplica(
        account,
        {
          type: 'swap_offer',
          data: {
            offerId: 'offer-same-tok-disb', makerIsLeft: true,
            giveTokenId: 2, giveTokenDecimals: 6, giveAmount: 2_000_000n,
            wantTokenId: 1, wantTokenDecimals: 6, wantAmount: 1_000n,
            maxFee: 0n, minNetReceive: 1_000n, priceTicks: 5n, timeInForce: 0, nonce: 1n,
          },
        },
        true,
        1_000,
      );
      expect(placed.ok).toBe(true);
      const borrowReq = await applyAccountTxToMutableReplica(
        account,
        {
          type: 'lending_borrow_request',
          data: {
            requestId: 'borrow-4444444444444444', hubEntityId: HUB, borrowerEntityId: USER,
            tokenId: 1, amount: disburseAmount, termId: '1d', maxInterestBps: 100,
            maxLateMs: 86_400_000, expiresAt: 10_000,
          },
        },
        true,
        1_100,
      );
      expect(borrowReq.ok).toBe(true);
      const stagedDisburse = {
        type: 'lending_disburse' as const,
        data: {
          loanId: 'loan-4444444444444444', requestId: 'borrow-4444444444444444',
          hubEntityId: HUB, borrowerEntityId: USER,
          tokenId: 1, amount: disburseAmount, termId: '1d' as const, interestBps: 0, maxInterestBps: 100,
          lateMs: 86_400_000, maxLateMs: 86_400_000, expiresAt: 10_000,
        },
      };
      const other = makeAccount(entity('33'), HUB);
      putTestAccountDelta(other, {
        tokenId: 1, collateral: 5_000n, ondelta: 5_000n, offdelta: 0n,
        leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
      });
      putTestAccountDelta(other, {
        tokenId: 2, collateral: 5_000_000n, ondelta: 0n, offdelta: 0n,
        leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
      });
      const pass = {
        hubState: { accounts: new Map<string, AccountReplica>([[USER, account], [entity('33'), other]]) },
        accountTxs: [], nextDebitTx: 0, queuedDebits: new Map(), subcontractObligations: new Map(),
        stagedAccountTxs: (accountId: string) => (accountId === USER ? [stagedDisburse] : []),
        orderbookOfferMeta: new Map([
          ['bid-maker', {
            offerId: 'bid-maker', accountId: entity('33'), makerIsLeft: true,
            giveTokenId: 1, giveTokenDecimals: 6, giveAmount: 600n,
            wantTokenId: 2, wantTokenDecimals: 6, wantAmount: 1_000_000n, priceTicks: 6n, timeInForce: 0,
          }],
          ['offer-same-tok-disb', {
            offerId: 'offer-same-tok-disb', accountId: USER, makerIsLeft: true,
            giveTokenId: 2, giveTokenDecimals: 6, giveAmount: 2_000_000n,
            wantTokenId: 1, wantTokenDecimals: 6, wantAmount: 1_000n, priceTicks: 5n, timeInForce: 0,
          }],
        ]),
      } as unknown as SameOrderbookPass;
      return { account, stagedDisburse, pass };
    };

    // 300n disburse: baseOut = 1100 - 300 = 800 >= 600; projected room stays 1100 >= 600 + 500 remainder -> fill.
    const fits = await buildHubCase(300n);
    expect(sameMatchCapacity(fits.pass)({ orderId: 'bid-maker' } as never, 'offer-same-tok-disb', 6n, 1_000_000n)).toBe('fill');
    const disbursed = await applyAccountTxToMutableReplica(fits.account, fits.stagedDisburse, false, 1_200);
    expect(disbursed.ok).toBe(true);
    const resolved = await applyAccountTxToMutableReplica(
      fits.account,
      {
        type: 'swap_resolve',
        data: {
          offerId: 'offer-same-tok-disb', giveTokenId: 2, wantTokenId: 1,
          expectedRestingGiveAmount: 2_000_000n, giveAmount: 1_000_000n, wantAmount: 600n, feeAmount: 0n, cancelRemainder: false,
        },
      },
      false,
      1_300,
    );
    expect(resolved.ok).toBe(true);

    // 501n disburse: baseOut = 1100 - 501 = 599 < 600 -> cancel-taker.
    const tight = await buildHubCase(501n);
    expect(sameMatchCapacity(tight.pass)({ orderId: 'bid-maker' } as never, 'offer-same-tok-disb', 6n, 1_000_000n)).toBe('cancel-taker');
  });

  test('C1 R3: staged same-token lending_fund does not double-subtract principal from projected creditor room', async () => {
    const buildFundCase = async (fundAmount: bigint) => {
      const account = makeAccount(HUB, USER);
      putTestAccountDelta(account, {
        tokenId: 1, collateral: 5_100n, ondelta: 0n, offdelta: 0n,
        leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
      });
      putTestAccountDelta(account, {
        tokenId: 2, collateral: 2_000_000n, ondelta: 2_000_000n, offdelta: 0n,
        leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
      });
      const placed = await applyAccountTxToMutableReplica(
        account,
        {
          type: 'swap_offer',
          data: {
            offerId: 'offer-same-tok-fund', makerIsLeft: true,
            giveTokenId: 2, giveTokenDecimals: 6, giveAmount: 2_000_000n,
            wantTokenId: 1, wantTokenDecimals: 6, wantAmount: 5_000n,
            maxFee: 0n, minNetReceive: 5_000n, priceTicks: 25n, timeInForce: 0, nonce: 1n,
          },
        },
        true,
        1_000,
      );
      expect(placed.ok).toBe(true);
      // Valid Hub-proposed lending_fund: HUB is lender/creditor, USER is counterparty pool.
      const stagedFund: AccountTx = {
        type: 'lending_fund',
        data: {
          positionId: 'lend-5555555555555555',
          hubEntityId: USER,
          lenderEntityId: HUB,
          tokenId: 1,
          amount: fundAmount,
          termId: '1d',
          interestBps: 0,
        },
      };
      const other = makeAccount(entity('33'), HUB);
      putTestAccountDelta(other, {
        tokenId: 1, collateral: 10_000n, ondelta: 10_000n, offdelta: 0n,
        leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
      });
      putTestAccountDelta(other, {
        tokenId: 2, collateral: 5_000_000n, ondelta: 0n, offdelta: 0n,
        leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
      });
      const pass = {
        hubState: { accounts: new Map<string, AccountReplica>([[USER, account], [entity('33'), other]]) },
        accountTxs: [], nextDebitTx: 0, queuedDebits: new Map(), subcontractObligations: new Map(),
        stagedAccountTxs: (accountId: string) => (accountId === USER ? [stagedFund] : []),
        orderbookOfferMeta: new Map([
          ['bid-maker-fund', {
            offerId: 'bid-maker-fund', accountId: entity('33'), makerIsLeft: true,
            giveTokenId: 1, giveTokenDecimals: 6, giveAmount: 2_600n,
            wantTokenId: 2, wantTokenDecimals: 6, wantAmount: 1_000_000n, priceTicks: 26n, timeInForce: 0,
          }],
          ['offer-same-tok-fund', {
            offerId: 'offer-same-tok-fund', accountId: USER, makerIsLeft: true,
            giveTokenId: 2, giveTokenDecimals: 6, giveAmount: 2_000_000n,
            wantTokenId: 1, wantTokenDecimals: 6, wantAmount: 5_000n, priceTicks: 25n, timeInForce: 0,
          }],
        ]),
      } as unknown as SameOrderbookPass;
      return { account, stagedFund, pass };
    };

    // 1200n fund: baseOut = 5100 - 1200 = 3900 >= 2600; projected room stays 5100 >= 2600 + 2500 remainder -> fill.
    const fits = await buildFundCase(1_200n);
    expect(sameMatchCapacity(fits.pass)({ orderId: 'bid-maker-fund' } as never, 'offer-same-tok-fund', 26n, 1_000_000n)).toBe('fill');
    const funded = await applyAccountTxToMutableReplica(fits.account, fits.stagedFund, false, 1_200);
    expect(funded.ok).toBe(true);
    const resolved = await applyAccountTxToMutableReplica(
      fits.account,
      {
        type: 'swap_resolve',
        data: {
          offerId: 'offer-same-tok-fund', giveTokenId: 2, wantTokenId: 1,
          expectedRestingGiveAmount: 2_000_000n, giveAmount: 1_000_000n, wantAmount: 2_600n, feeAmount: 0n, cancelRemainder: false,
        },
      },
      false,
      1_300,
    );
    expect(resolved.ok).toBe(true);

    // 2501n fund: baseOut = 5100 - 2501 = 2599 < 2600 -> cancel-taker.
    const tight = await buildFundCase(2_501n);
    expect(sameMatchCapacity(tight.pass)({ orderId: 'bid-maker-fund' } as never, 'offer-same-tok-fund', 26n, 1_000_000n)).toBe('cancel-taker');
  });

  test('C2.1: queued lending_close_payout on an active savings claim does not double-subtract from projected room', async () => {
    const buildCloseCase = async (hubCollateral: bigint) => {
      const account = makeAccount(HUB, USER);
      putTestAccountDelta(account, {
        tokenId: 1, collateral: hubCollateral, ondelta: 1_000n, offdelta: 0n,
        leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
      });
      putTestAccountDelta(account, {
        tokenId: 2, collateral: 2_000_000n, ondelta: 2_000_000n, offdelta: 0n,
        leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
      });
      const fund = await applyAccountTxToMutableReplica(
        account,
        {
          type: 'lending_fund',
          data: {
            positionId: 'lend-6666666666666666',
            hubEntityId: HUB,
            lenderEntityId: USER,
            tokenId: 1,
            amount: 1_000n,
            termId: 'demand',
            interestBps: 0,
          },
        },
        true,
        900,
      );
      expect(fund.ok).toBe(true);
      // Keep a second unrelated subcontract alive so subcontracts.size > 0 after payout
      // and applyAccountTx executes lendingRiskAdmissionError during swap_resolve.
      putTestAccountDelta(account, {
        tokenId: 99, collateral: 100n, ondelta: 100n, offdelta: 0n,
        leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
      });
      const unrelatedFund = await applyAccountTxToMutableReplica(
        account,
        {
          type: 'lending_fund',
          data: {
            positionId: 'lend-7777777777777777',
            hubEntityId: HUB,
            lenderEntityId: USER,
            tokenId: 99,
            amount: 10n,
            termId: 'demand',
            interestBps: 0,
          },
        },
        true,
        910,
      );
      expect(unrelatedFund.ok).toBe(true);
      const closeReq = await applyAccountTxToMutableReplica(
        account,
        {
          type: 'lending_close_request',
          data: {
            positionId: 'lend-6666666666666666',
            hubEntityId: HUB,
            lenderEntityId: USER,
            tokenId: 1,
          },
        },
        true,
        950,
      );
      expect(closeReq.ok).toBe(true);
      const placed = await applyAccountTxToMutableReplica(
        account,
        {
          type: 'swap_offer',
          data: {
            offerId: 'offer-close-payout', makerIsLeft: true,
            giveTokenId: 2, giveTokenDecimals: 6, giveAmount: 2_000_000n,
            wantTokenId: 1, wantTokenDecimals: 6, wantAmount: 2_000n,
            maxFee: 0n, minNetReceive: 2_000n, priceTicks: 10n, timeInForce: 0, nonce: 1n,
          },
        },
        true,
        1_000,
      );
      expect(placed.ok).toBe(true);
      const stagedPayout: AccountTx = {
        type: 'lending_close_payout',
        data: {
          positionId: 'lend-6666666666666666',
          hubEntityId: HUB,
          lenderEntityId: USER,
          tokenId: 1,
          amount: 1_000n,
        },
      };
      const other = makeAccount(entity('33'), HUB);
      putTestAccountDelta(other, {
        tokenId: 1, collateral: 10_000n, ondelta: 10_000n, offdelta: 0n,
        leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
      });
      putTestAccountDelta(other, {
        tokenId: 2, collateral: 5_000_000n, ondelta: 0n, offdelta: 0n,
        leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
      });
      const pass = {
        hubState: { accounts: new Map<string, AccountReplica>([[USER, account], [entity('33'), other]]) },
        accountTxs: [], nextDebitTx: 0, queuedDebits: new Map(), subcontractObligations: new Map(),
        stagedAccountTxs: (accountId: string) => (accountId === USER ? [stagedPayout] : []),
        orderbookOfferMeta: new Map([
          ['bid-maker-close', {
            offerId: 'bid-maker-close', accountId: entity('33'), makerIsLeft: true,
            giveTokenId: 1, giveTokenDecimals: 6, giveAmount: 1_100n,
            wantTokenId: 2, wantTokenDecimals: 6, wantAmount: 1_000_000n, priceTicks: 11n, timeInForce: 0,
          }],
          ['offer-close-payout', {
            offerId: 'offer-close-payout', accountId: USER, makerIsLeft: true,
            giveTokenId: 2, giveTokenDecimals: 6, giveAmount: 2_000_000n,
            wantTokenId: 1, wantTokenDecimals: 6, wantAmount: 2_000n, priceTicks: 10n, timeInForce: 0,
          }],
        ]),
      } as unknown as SameOrderbookPass;
      return { account, stagedPayout, pass };
    };

    // After USER funds 1000n, HUB holds total collateral: 3100 => baseOut=2100, projected=2100 >= 1100+1000 -> fill.
    const fits = await buildCloseCase(3_100n);
    expect(sameMatchCapacity(fits.pass)({ orderId: 'bid-maker-close' } as never, 'offer-close-payout', 11n, 1_000_000n)).toBe('fill');
    const paidOut = await applyAccountTxToMutableReplica(fits.account, fits.stagedPayout, false, 1_200);
    expect(paidOut.ok).toBe(true);
    const resolved = await applyAccountTxToMutableReplica(
      fits.account,
      {
        type: 'swap_resolve',
        data: {
          offerId: 'offer-close-payout', giveTokenId: 2, wantTokenId: 1,
          expectedRestingGiveAmount: 2_000_000n, giveAmount: 1_000_000n, wantAmount: 1_100n, feeAmount: 0n, cancelRemainder: false,
        },
      },
      false,
      1_300,
    );
    expect(resolved.ok).toBe(true);

    // Total 3099 => projected room=2099 < 2100 -> cancel-taker.
    const tight = await buildCloseCase(3_099n);
    expect(sameMatchCapacity(tight.pass)({ orderId: 'bid-maker-close' } as never, 'offer-close-payout', 11n, 1_000_000n)).toBe('cancel-taker');
  });

  test('C2 R2: lending_repay overpayment and duplicate claimHash cap queued reserves without false cancel-taker', async () => {
    const buildRepayCase = async (opts: {
      repayAmount: bigint;
      interestBps?: number;
      duplicate?: boolean;
      extraQueuedDebit?: bigint;
      startUser?: bigint;
    }) => {
      const account = makeAccount(USER, HUB);
      const interestBps = opts.interestBps ?? 0;
      const startUser = opts.startUser ?? 1_100n;
      putTestAccountDelta(account, {
        tokenId: 1, collateral: startUser + 2_000n, ondelta: startUser, offdelta: 0n,
        leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
      });
      putTestAccountDelta(account, {
        tokenId: 2, collateral: 2_000_000n, ondelta: 0n, offdelta: 0n,
        leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
      });
      const borrowReq = await applyAccountTxToMutableReplica(
        account,
        {
          type: 'lending_borrow_request',
          data: {
            requestId: 'borrow-9999999999999999', hubEntityId: HUB, borrowerEntityId: USER,
            tokenId: 1, amount: 1_000n, termId: '1d', maxInterestBps: 500,
            maxLateMs: 0, expiresAt: 10_000,
          },
        },
        true,
        1_000,
      );
      expect(borrowReq.ok).toBe(true);
      const disburse = await applyAccountTxToMutableReplica(
        account,
        {
          type: 'lending_disburse',
          data: {
            loanId: 'loan-9999999999999999', requestId: 'borrow-9999999999999999',
            hubEntityId: HUB, borrowerEntityId: USER,
            tokenId: 1, amount: 1_000n, termId: '1d', interestBps, maxInterestBps: 500,
            lateMs: 0, maxLateMs: 0, expiresAt: 10_000,
          },
        },
        false,
        1_100,
      );
      expect(disburse.ok).toBe(true);
      // HUB (RIGHT, makerIsLeft=false) sells token 2 for token 1 -> payer of wantTokenId=1 is USER (LEFT).
      const placed = await applyAccountTxToMutableReplica(
        account,
        {
          type: 'swap_offer',
          data: {
            offerId: 'offer-repay', makerIsLeft: false,
            giveTokenId: 2, giveTokenDecimals: 6, giveAmount: 1_000_000n,
            wantTokenId: 1, wantTokenDecimals: 6, wantAmount: 1_100n,
            maxFee: 0n, minNetReceive: 1_100n, priceTicks: 11n, timeInForce: 0, nonce: 1n,
          },
        },
        false,
        1_200,
      );
      expect(placed.ok).toBe(true);
      const claim = account.state.subcontracts.get('loan-9999999999999999')!;
      if (!('kind' in claim)) throw new Error('expected lending covenant');
      const claimHash = lendingCovenantHash(claim);
      const maxClaim = lendingMaximumAmount(claim);
      const repayTx: AccountTx = {
        type: 'lending_repay',
        data: {
          loanId: 'loan-9999999999999999',
          hubEntityId: HUB,
          borrowerEntityId: USER,
          tokenId: 1,
          amount: opts.repayAmount,
          claimHash,
        },
      };
      const staged: AccountTx[] = opts.duplicate ? [repayTx, repayTx] : [repayTx];
      if (opts.extraQueuedDebit && opts.extraQueuedDebit > 0n) {
        staged.push({
          type: 'direct_payment',
          data: { tokenId: 1, amount: opts.extraQueuedDebit, route: [HUB], fromEntityId: USER, toEntityId: HUB },
        });
      }
      const other = makeAccount(entity('33'), HUB);
      putTestAccountDelta(other, {
        tokenId: 1, collateral: 10_000n, ondelta: 10_000n, offdelta: 0n,
        leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
      });
      putTestAccountDelta(other, {
        tokenId: 2, collateral: 5_000_000n, ondelta: 0n, offdelta: 0n,
        leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
      });
      const pass = {
        hubState: { accounts: new Map<string, AccountReplica>([[USER, account], [entity('33'), other]]) },
        accountTxs: [], nextDebitTx: 0, queuedDebits: new Map(), subcontractObligations: new Map(),
        stagedAccountTxs: (accountId: string) => (accountId === USER ? staged : []),
        orderbookOfferMeta: new Map([
          ['bid-maker-repay', {
            offerId: 'bid-maker-repay', accountId: entity('33'), makerIsLeft: true,
            giveTokenId: 1, giveTokenDecimals: 6, giveAmount: 1_100n,
            wantTokenId: 2, wantTokenDecimals: 6, wantAmount: 1_000_000n, priceTicks: 11n, timeInForce: 0,
          }],
          ['offer-repay', {
            offerId: 'offer-repay', accountId: USER, makerIsLeft: false,
            giveTokenId: 2, giveTokenDecimals: 6, giveAmount: 1_000_000n,
            wantTokenId: 1, wantTokenDecimals: 6, wantAmount: 1_100n, priceTicks: 11n, timeInForce: 0,
          }],
        ]),
      } as unknown as SameOrderbookPass;
      return { account, repayTx, pass, maxClaim, claimHash };
    };

    // Exact 1-unit boundary: startUser=1100 + borrowed 1000 = 2100 baseOut.
    // Overpayment (1001n against 1000n loan) caps queued debit at 1000n -> baseAvailable = 1100 === 1100 -> fill.
    const overpaid = await buildRepayCase({ repayAmount: 1_001n, startUser: 1_100n });
    expect(queuedTokenDebit(overpaid.account, [overpaid.repayTx], 1, true)).toBe(1_000n);
    expect(sameMatchCapacity(overpaid.pass)({ orderId: 'bid-maker-repay' } as never, 'offer-repay', 11n, 1_000_000n)).toBe('fill');
    const appliedRepay = await applyAccountTxToMutableReplica(overpaid.account, overpaid.repayTx, true, 1_300);
    expect(appliedRepay.ok).toBe(true);
    const appliedSwap = await applyAccountTxToMutableReplica(
      overpaid.account,
      {
        type: 'swap_resolve',
        data: {
          offerId: 'offer-repay', giveTokenId: 2, wantTokenId: 1,
          expectedRestingGiveAmount: 1_000_000n, giveAmount: 1_000_000n, wantAmount: 1_100n, feeAmount: 0n, cancelRemainder: false,
        },
      },
      true,
      1_400,
    );
    expect(appliedSwap.ok).toBe(true);

    // 1 unit tighter via queued 1n debit (baseAvailable = 1099 < 1100) -> cancel-taker.
    const tight = await buildRepayCase({ repayAmount: 1_001n, startUser: 1_100n, extraQueuedDebit: 1n });
    expect(sameMatchCapacity(tight.pass)({ orderId: 'bid-maker-repay' } as never, 'offer-repay', 11n, 1_000_000n)).toBe('cancel-taker');

    // Duplicate queued repay against exact same claimHash reserves once, not twice.
    const dup = await buildRepayCase({ repayAmount: 1_001n, duplicate: true, startUser: 1_100n });
    expect(queuedTokenDebit(dup.account, [dup.repayTx, dup.repayTx], 1, true)).toBe(1_000n);
    expect(sameMatchCapacity(dup.pass)({ orderId: 'bid-maker-repay' } as never, 'offer-repay', 11n, 1_000_000n)).toBe('fill');

    // Partial repay with non-zero interestBps preserves exact room for fill.
    const partial = await buildRepayCase({ repayAmount: 400n, interestBps: 100, startUser: 1_110n });
    expect(partial.maxClaim).toBeGreaterThan(1_000n);
    expect(queuedTokenDebit(partial.account, [partial.repayTx], 1, true)).toBe(400n);
    expect(sameMatchCapacity(partial.pass)({ orderId: 'bid-maker-repay' } as never, 'offer-repay', 11n, 1_000_000n)).toBe('fill');

    // Wrong tokenId and creditor perspective (iAmLeft !== payerIsLeft) never match debtor claim.
    if (overpaid.repayTx.type !== 'lending_repay') throw new Error('expected lending_repay');
    const wrongTokenTx: AccountTx = {
      type: 'lending_repay',
      data: { ...overpaid.repayTx.data, tokenId: 2 },
    };
    expect(matchingDebtorLendingClaim(dup.account, wrongTokenTx, 1, true, true)).toBeUndefined();
    expect(matchingDebtorLendingClaim(dup.account, dup.repayTx, 1, false, true)).toBeUndefined();

    // Smaller tx before larger valid tx on same claimKey reserves the max clamped debit (never first-wins).
    if (dup.repayTx.type !== 'lending_repay') throw new Error('expected lending_repay');
    const smallerTx: AccountTx = {
      type: 'lending_repay',
      data: { ...dup.repayTx.data, amount: 200n },
    };
    expect(queuedTokenDebit(dup.account, [smallerTx, dup.repayTx], 1, true)).toBe(1_000n);
    expect(queuedTokenDebit(dup.account, [dup.repayTx, smallerTx], 1, true)).toBe(1_000n);

    // Mirrored right-side debtor (LOW_HUB < USER so USER is RIGHT / iAmLeft=false, creditorIsLeft=true).
    const LOW_HUB = entity('05');
    const mirrored = makeAccount(LOW_HUB, USER);
    putTestAccountDelta(mirrored, {
      tokenId: 1, collateral: 3_100n, ondelta: 2_000n, offdelta: 0n,
      leftCreditLimit: 0n, rightCreditLimit: 0n, leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n,
    });
    const mReq = await applyAccountTxToMutableReplica(
      mirrored,
      {
        type: 'lending_borrow_request',
        data: {
          requestId: 'borrow-8888888888888888', hubEntityId: LOW_HUB, borrowerEntityId: USER,
          tokenId: 1, amount: 1_000n, termId: '1d', maxInterestBps: 500,
          maxLateMs: 0, expiresAt: 10_000,
        },
      },
      false,
      1_000,
    );
    expect(mReq.ok).toBe(true);
    const mDisb = await applyAccountTxToMutableReplica(
      mirrored,
      {
        type: 'lending_disburse',
        data: {
          loanId: 'loan-8888888888888888', requestId: 'borrow-8888888888888888',
          hubEntityId: LOW_HUB, borrowerEntityId: USER,
          tokenId: 1, amount: 1_000n, termId: '1d', interestBps: 0, maxInterestBps: 500,
          lateMs: 0, maxLateMs: 0, expiresAt: 10_000,
        },
      },
      true,
      1_100,
    );
    expect(mDisb.ok).toBe(true);
    mirrored.proofHeader = { ...mirrored.proofHeader, fromEntity: USER, toEntity: LOW_HUB };
    const mClaim = mirrored.state.subcontracts.get('loan-8888888888888888')!;
    if (!('kind' in mClaim)) throw new Error('expected lending covenant');
    const mRepayOver: AccountTx = {
      type: 'lending_repay',
      data: {
        loanId: 'loan-8888888888888888', hubEntityId: LOW_HUB, borrowerEntityId: USER,
        tokenId: 1, amount: 1_001n, claimHash: lendingCovenantHash(mClaim),
      },
    };
    const mRepaySmall: AccountTx = {
      type: 'lending_repay',
      data: { ...mRepayOver.data, amount: 250n },
    };
    expect(queuedTokenDebit(mirrored, [mRepaySmall, mRepayOver], 1, false)).toBe(1_000n);
    expect(matchingDebtorLendingClaim(mirrored, mRepayOver, 1, true, false)).toBeUndefined();
  });
});
