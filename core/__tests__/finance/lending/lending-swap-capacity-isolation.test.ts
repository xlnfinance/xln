import { describe, expect, test } from 'bun:test';
import { applyAccountTxToMutableReplica } from '../../../account/tx/apply';
import { hasQueuedWork, heldForwardWaits } from '../../../account/consensus/held-forward';
import { effectiveAccountOutCapacity } from '../../../account/validation/lending-risk';
import { sameMatchCapacity } from '../../../entity/tx/handlers/account/orderbook/same/capacity';
import type { SameOrderbookPass } from '../../../entity/tx/handlers/account/orderbook/same/pass';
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
          accountId: USER,
          makerIsLeft: true,
          giveTokenId: 2,
          giveTokenDecimals: 0,
          wantTokenId: 1,
          wantTokenDecimals: 0,
        },
      ],
      [
        'taker-offer',
        {
          accountId: entity('33'),
          makerIsLeft: true,
          giveTokenId: 1,
          giveTokenDecimals: 0,
          wantTokenId: 2,
          wantTokenDecimals: 0,
        },
      ],
    ]);
    const pass = {
      hubState: { accounts },
      accountTxs: [],
      nextDebitTx: 0,
      queuedDebits: new Map(),
      stagedAccountTxs: () => [],
      orderbookOfferMeta: meta,
    } as unknown as SameOrderbookPass;
    const admit = sameMatchCapacity(pass);
    const verdict = admit({ orderId: 'maker-offer' } as never, 'taker-offer', 10_000n, 1_100n);
    expect(verdict).toBe('cancel-maker');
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
});
