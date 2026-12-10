import { describe, expect, test } from 'bun:test';

import {
  assertSwapNetAuthorization,
  deriveSwapFillPolicyFee,
  deriveSwapNetAuthorization,
  requantizeSwapNetAuthorization,
} from '../../../account/swap/swap-net-authorization';
import { createDefaultDelta } from '../../../account/state/delta';
import { beginAccountStateDraft } from '../../../account/state/account-state-draft';
import { PersistentAccountStateMap } from '../../../account/state/persistent-state-map';
import { handleSwapResolve } from '../../../account/tx/handlers/swap/resolve';
import { handleSwapOffer } from '../../../account/tx/handlers/swap/offer';
import { decodeAccountTx } from '../../../account/tx-validation';
import { validateAccountReplica } from '../../../account/validation/state-validation';
import { buildEntityTransactionProposalAction } from '../../../entity/auth/authorization';
import { validateEntityTx } from '../../../entity/tx-validation';
import { computeSwapPriceTicks, getStaticSwapTokenDimensions, SWAP_LOT_SCALE } from '../../../books/swap/types';
import { exactFillRatioToUint16 } from '../../../books/swap/swap-execution';
import type { AccountReplica, SwapOffer } from '../../../types/account';
import { makeAccount } from '../../helpers/cross-j';
import { INT512_MAX, INT512_MIN, UINT256_MAX } from '../../../protocol/boundary/integer-ranges';

const authorizationOffer = (overrides: Partial<SwapOffer> = {}): SwapOffer => ({
  offerId: 'net-authorized-offer',
  giveTokenId: 2,
  ...getStaticSwapTokenDimensions(2, 1),
  giveAmount: 100n,
  wantTokenId: 1,
  wantAmount: 100n,
  maxFee: 10n,
  minNetReceive: 90n,
  priceTicks: 1n,
  makerIsLeft: true,
  createdHeight: 1,
  quantizedGive: 100n,
  quantizedWant: 100n,
  ...overrides,
});

const resolvableAccount = (): AccountReplica => {
  const amount = 2n * SWAP_LOT_SCALE;
  const offer = authorizationOffer({
    giveAmount: amount,
    wantAmount: amount,
    maxFee: 200n,
    minNetReceive: amount - 200n,
    priceTicks: computeSwapPriceTicks(2, 1, amount, amount),
    quantizedGive: amount,
    quantizedWant: amount,
  });
  const account = makeAccount(`0x${'11'.repeat(32)}`, `0x${'22'.repeat(32)}`);
  const giveDelta = createDefaultDelta(offer.giveTokenId);
  const wantDelta = createDefaultDelta(offer.wantTokenId);
  giveDelta.leftCreditLimit = giveDelta.rightCreditLimit = 10n ** 30n;
  wantDelta.leftCreditLimit = wantDelta.rightCreditLimit = 10n ** 30n;
  giveDelta.leftHold = amount;
  account.state.deltas = PersistentAccountStateMap.fromEntries('deltas', [
    [offer.giveTokenId, giveDelta],
    [offer.wantTokenId, wantDelta],
  ]);
  account.state.swapOffers = PersistentAccountStateMap.fromEntries('swapOffers', [[offer.offerId, offer]]);
  return account;
};

describe('swap net authorization', () => {
  test('swap_resolve accepts final net int512 state when its fee cancels an oversized intermediate receive', async () => {
    const account = resolvableAccount();
    const wantBefore = account.state.deltas.get(1);
    if (!wantBefore) throw new Error('TEST_WANT_DELTA_MISSING');
    account.state.deltas = account.state.deltas.updated(1, {
      ...wantBefore,
      // Keep economic capacity small while exercising the wide persisted limb.
      offdelta: INT512_MAX - SWAP_LOT_SCALE + 100n,
      ondelta: -INT512_MAX + SWAP_LOT_SCALE - 100n,
      rightCreditLimit: UINT256_MAX,
    });
    const draft = beginAccountStateDraft(account).draft;
    const result = await handleSwapResolve(
      draft,
      {
        type: 'swap_resolve',
        data: {
          offerId: 'net-authorized-offer',
          fillRatio: exactFillRatioToUint16({ numerator: 1n, denominator: 2n }),
          fillNumerator: 1n,
          fillDenominator: 2n,
          cancelRemainder: false,
          executionGiveAmount: SWAP_LOT_SCALE,
          executionWantAmount: SWAP_LOT_SCALE,
          feeTokenId: 1,
          feeAmount: 100n,
        },
      },
      false,
      2,
    );
    expect(result.ok).toBe(true);
    expect(draft.state.deltas.get(1)?.offdelta).toBe(INT512_MAX);
    expect(draft.state.deltas.get(2)?.offdelta).toBe(-SWAP_LOT_SCALE);
  });

  test('swap_resolve rejects an overflowing token before changing either token or the remaining offer', async () => {
    const account = resolvableAccount();
    const giveBefore = account.state.deltas.get(2);
    if (!giveBefore) throw new Error('TEST_GIVE_DELTA_MISSING');
    account.state.deltas = account.state.deltas.updated(2, {
      ...giveBefore,
      // Both limbs are representable; their sum is -1 before the swap debit.
      offdelta: INT512_MIN,
      ondelta: INT512_MAX,
      leftCreditLimit: UINT256_MAX,
    });
    const draft = beginAccountStateDraft(account).draft;
    const result = await handleSwapResolve(
      draft,
      {
        type: 'swap_resolve',
        data: {
          offerId: 'net-authorized-offer',
          fillRatio: exactFillRatioToUint16({ numerator: 1n, denominator: 2n }),
          fillNumerator: 1n,
          fillDenominator: 2n,
          cancelRemainder: false,
          executionGiveAmount: SWAP_LOT_SCALE,
          executionWantAmount: SWAP_LOT_SCALE,
          feeTokenId: 1,
          feeAmount: 100n,
        },
      },
      false,
      2,
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('TEST_EXPECTED_REPRESENTATION_REJECTION');
    expect(result.rejection.message).toBe(`Offdelta outside int512: ${INT512_MIN - SWAP_LOT_SCALE}`);
    expect([...draft.state.deltas]).toEqual([...account.state.deltas]);
    expect([...draft.state.swapOffers]).toEqual([...account.state.swapOffers]);
    expect(result.events).toEqual([]);
  });

  test('derives deterministic 0/1/9999 bps limits and rejects 10000 bps', () => {
    expect(deriveSwapNetAuthorization(10_000n, 0)).toEqual({
      maxFee: 0n,
      minNetReceive: 10_000n,
    });
    expect(deriveSwapNetAuthorization(10_000n, 1)).toEqual({
      maxFee: 1n,
      minNetReceive: 9_999n,
    });
    expect(deriveSwapNetAuthorization(10_000n, 9_999)).toEqual({
      maxFee: 9_999n,
      minNetReceive: 1n,
    });
    expect(() => deriveSwapNetAuthorization(10_000n, 10_000)).toThrow('SWAP_NET_AUTH_MAX_FEE_INVALID');
  });

  test('bounds every partial fill without letting price improvement enlarge fee authority', () => {
    const offer = authorizationOffer();
    expect(() => assertSwapNetAuthorization(offer, 50n, 50n, 5n, false)).not.toThrow();
    expect(() => assertSwapNetAuthorization(offer, 50n, 50n, 6n, false)).toThrow('SWAP_NET_AUTH_MAX_FEE_EXCEEDED');
    expect(() => assertSwapNetAuthorization(offer, 50n, 49n, 5n, false)).toThrow('SWAP_NET_AUTH_MIN_RECEIVE_NOT_MET');
    expect(() => assertSwapNetAuthorization(offer, 100n, 200n, 11n, false)).toThrow('SWAP_NET_AUTH_MAX_FEE_EXCEEDED');
  });

  test('terminal price improvement may consume full signed authority exactly once', () => {
    const offer = authorizationOffer({
      giveAmount: 78_000_000n,
      wantAmount: 30_000_000_000_000_000n,
      maxFee: 3_000_000_000_000n,
      minNetReceive: 29_997_000_000_000_000n,
    });
    const executionGive = 75_000_000n;
    const executionWant = offer.wantAmount;
    expect(() => assertSwapNetAuthorization(offer, executionGive, executionWant, offer.maxFee, false)).toThrow(
      'SWAP_NET_AUTH_MAX_FEE_EXCEEDED',
    );
    expect(() => assertSwapNetAuthorization(offer, executionGive, executionWant, offer.maxFee, true)).not.toThrow();
  });

  test('terminal progress cannot amplify fee authority across prior partial fills', () => {
    const first = authorizationOffer();
    expect(() => assertSwapNetAuthorization(first, 50n, 50n, 5n, false)).not.toThrow();
    const remainingAuthorization = requantizeSwapNetAuthorization(first, 50n, 50n);
    const remaining = authorizationOffer({
      giveAmount: 50n,
      wantAmount: 50n,
      ...remainingAuthorization,
    });
    expect(() => assertSwapNetAuthorization(remaining, 40n, 50n, 5n, true)).not.toThrow();
    expect(5n + 5n).toBe(first.maxFee);
    expect(() =>
      assertSwapNetAuthorization({ ...first, maxFee: 0n, minNetReceive: 100n }, 75n, 100n, 1n, true),
    ).toThrow('SWAP_NET_AUTH_MAX_FEE_EXCEEDED');
  });

  test('derives policy fee from the same progress and rounding as signed authority', () => {
    const offer = { giveAmount: 10_001n, wantAmount: 10_001n };
    expect(deriveSwapFillPolicyFee(offer, 10_000n, 10_000n, 1, false)).toBe(0n);
    expect(deriveSwapFillPolicyFee(offer, 10_001n, 11_000n, 1, true)).toBe(1n);
  });

  test('requantizes remaining authorization conservatively across repeated partial fills', () => {
    const first = requantizeSwapNetAuthorization(authorizationOffer(), 50n, 50n);
    expect(first).toEqual({ maxFee: 5n, minNetReceive: 45n });
    const second = requantizeSwapNetAuthorization(
      {
        giveAmount: 50n,
        wantAmount: 50n,
        ...first,
      },
      25n,
      25n,
    );
    expect(second).toEqual({ maxFee: 3n, minNetReceive: 22n });
  });

  test('requires both authorization fields at the exact AccountTx boundary', () => {
    const data = {
      offerId: 'schema-offer',
      giveTokenId: 1,
      ...getStaticSwapTokenDimensions(1, 2),
      giveAmount: 100n,
      wantTokenId: 2,
      wantAmount: 100n,
      maxFee: 1n,
      minNetReceive: 99n,
    };
    expect(() => decodeAccountTx({ type: 'swap_offer', data }, 'TEST_SWAP')).not.toThrow();
    const { minNetReceive: _removed, ...missing } = data;
    expect(() => decodeAccountTx({ type: 'swap_offer', data: missing }, 'TEST_SWAP')).toThrow('TEST_SWAP_DATA_FIELDS');
  });

  test('persists authorized offers through the nested Entity proposal boundary', () => {
    const placeSwapOffer = {
      type: 'placeSwapOffer' as const,
      data: {
        counterpartyEntityId: 'hub',
        offerId: 'nested-storage-offer',
        giveTokenId: 1,
        ...getStaticSwapTokenDimensions(1, 2),
        giveAmount: 100n,
        wantTokenId: 2,
        wantAmount: 90n,
        maxFee: 1n,
        minNetReceive: 89n,
      },
    };
    const proposal = {
      type: 'propose' as const,
      data: {
        proposer: 'validator',
        action: buildEntityTransactionProposalAction([placeSwapOffer]),
      },
    };
    expect(() => validateEntityTx(proposal, 'AUTHORIZED_SWAP_PROPOSAL')).not.toThrow();
  });

  test('validates and commits authorization into canonical Account offer state', async () => {
    const amount = 2n * SWAP_LOT_SCALE;
    const account = beginAccountStateDraft(makeAccount(`0x${'11'.repeat(32)}`, `0x${'22'.repeat(32)}`)).draft;
    const wantDelta = createDefaultDelta(2);
    wantDelta.rightCreditLimit = amount;
    account.state.deltas.put(2, wantDelta);
    const accepted = await handleSwapOffer(
      account,
      {
        type: 'swap_offer',
        data: {
          offerId: 'committed-authorization',
          giveTokenId: 1,
          ...getStaticSwapTokenDimensions(1, 2),
          giveAmount: amount,
          wantTokenId: 2,
          wantAmount: amount,
          maxFee: 200n,
          minNetReceive: amount - 200n,
        },
      },
      true,
      1,
    );
    expect(accepted.ok).toBe(true);
    expect(account.state.swapOffers.get('committed-authorization')).toMatchObject({
      maxFee: 200n,
      minNetReceive: amount - 200n,
    });

    const invalid = await handleSwapOffer(
      account,
      {
        type: 'swap_offer',
        data: {
          offerId: 'invalid-authorization',
          giveTokenId: 1,
          ...getStaticSwapTokenDimensions(1, 2),
          giveAmount: amount,
          wantTokenId: 2,
          wantAmount: amount,
          maxFee: amount,
          minNetReceive: 1n,
        },
      },
      true,
      1,
    );
    expect(invalid.ok).toBe(false);
    if (invalid.ok) throw new Error('expected invalid swap auth');
    expect(invalid.rejection.message).toBe('SWAP_NET_AUTH_INITIAL_TERMS_INVALID');
    expect(account.state.swapOffers.has('invalid-authorization')).toBe(false);
  });

  test('rejects persisted Account offer state that omits authorization', () => {
    const account = resolvableAccount();
    expect(() => validateAccountReplica(account)).not.toThrow();
    const offer = account.state.swapOffers.get('net-authorized-offer');
    if (!offer) throw new Error('TEST_AUTHORIZED_OFFER_MISSING');
    const invalidOffer: Partial<SwapOffer> = { ...offer };
    delete invalidOffer.maxFee;
    const invalid = {
      ...account,
      state: {
        ...account.state,
        swapOffers: PersistentAccountStateMap.fromEntries('swapOffers', [[offer.offerId, invalidOffer]]),
      },
    };
    expect(() => validateAccountReplica(invalid)).toThrow(
      'AccountReplica.state.swapOffers.fields:missing=maxFee:extra=none',
    );
  });

  test('rejects an over-cap Account fill and scales authorization on the committed remainder', async () => {
    const overCap = beginAccountStateDraft(resolvableAccount()).draft;
    const amount = SWAP_LOT_SCALE;
    const fillRatio = exactFillRatioToUint16({ numerator: 1n, denominator: 2n });
    const rejected = await handleSwapResolve(
      overCap,
      {
        type: 'swap_resolve',
        data: {
          offerId: 'net-authorized-offer',
          fillRatio,
          fillNumerator: 1n,
          fillDenominator: 2n,
          cancelRemainder: false,
          executionGiveAmount: amount,
          executionWantAmount: amount,
          feeTokenId: 1,
          feeAmount: 101n,
        },
      },
      false,
      2,
    );
    expect(rejected.ok).toBe(false);
    if (rejected.ok) throw new Error('expected over-cap swap fill');
    expect(rejected.rejection.message).toBe('SWAP_NET_AUTH_MAX_FEE_EXCEEDED');
    expect(overCap.state.swapOffers.get('net-authorized-offer')?.giveAmount).toBe(2n * amount);

    const accepted = beginAccountStateDraft(resolvableAccount()).draft;
    const result = await handleSwapResolve(
      accepted,
      {
        type: 'swap_resolve',
        data: {
          offerId: 'net-authorized-offer',
          fillRatio,
          fillNumerator: 1n,
          fillDenominator: 2n,
          cancelRemainder: false,
          executionGiveAmount: amount,
          executionWantAmount: amount,
          feeTokenId: 1,
          feeAmount: 100n,
        },
      },
      false,
      2,
    );
    expect(result.ok).toBe(true);
    expect(accepted.state.swapOffers.get('net-authorized-offer')).toMatchObject({
      giveAmount: amount,
      wantAmount: amount,
      maxFee: 100n,
      minNetReceive: amount - 100n,
    });
  });
});

describe('swap-net-authorization runtime guards', () => {
  test('rejects non-bigint wantAmount, non-boolean closesRemainder, null offer, and non-bigint remainder amounts', () => {
    expect(() => deriveSwapNetAuthorization('100' as unknown as bigint, 100)).toThrow(
      'SWAP_NET_AUTH_WANT_INVALID',
    );
    expect(() =>
      deriveSwapFillPolicyFee(
        null as unknown as { giveAmount: bigint; wantAmount: bigint },
        10n,
        10n,
        100,
        false,
      ),
    ).toThrow('SWAP_NET_AUTH_OFFER_AMOUNT_INVALID');
    expect(() =>
      deriveSwapFillPolicyFee(
        { giveAmount: 100n, wantAmount: 100n },
        50n,
        100n,
        100,
        'false' as unknown as boolean,
      ),
    ).toThrow('SWAP_NET_AUTH_CLOSES_REMAINDER_INVALID');
    expect(() =>
      assertSwapNetAuthorization(
        { giveAmount: 100n, wantAmount: 100n, maxFee: 10n, minNetReceive: 90n },
        50n,
        100n,
        10n,
        'false' as unknown as boolean,
      ),
    ).toThrow('SWAP_NET_AUTH_CLOSES_REMAINDER_INVALID');
    expect(() =>
      assertSwapNetAuthorization(
        null as unknown as { giveAmount: bigint; wantAmount: bigint; maxFee: bigint; minNetReceive: bigint },
        10n,
        10n,
        1n,
        false,
      ),
    ).toThrow('SWAP_NET_AUTH_OFFER_AMOUNT_INVALID');
    expect(() =>
      requantizeSwapNetAuthorization(
        { giveAmount: 100n, wantAmount: 100n, maxFee: 10n, minNetReceive: 90n },
        '50' as unknown as bigint,
        50n,
      ),
    ).toThrow('SWAP_NET_AUTH_REMAINDER_INVALID');
  });
});
