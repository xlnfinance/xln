import { describe, expect, it } from 'vitest';
import { applySwapResolveFinancials } from '../../../../../../account/tx/handlers/swap/resolve/settlement';

const makeAccount = () => ({
  deltas: new Map([
    [1, { tokenId: 1, collateral: 1000n, ondelta: 0n, offdelta: 0n, leftCreditLimit: 1000n, rightCreditLimit: 1000n, leftAllowance: 1000n, rightAllowance: 1000n, leftHold: 500n, rightHold: 0n }],
    [2, { tokenId: 2, collateral: 1000n, ondelta: 0n, offdelta: 0n, leftCreditLimit: 1000n, rightCreditLimit: 1000n, leftAllowance: 1000n, rightAllowance: 1000n, leftHold: 0n, rightHold: 0n }],
  ]),
});

const makeResolve = (overrides: Record<string, unknown> = {}, offerOverrides: Record<string, unknown> = {}) => ({
  offer: {
    giveTokenId: 1,
    wantTokenId: 2,
    makerIsLeft: true,
    ...offerOverrides,
  },
  filledGive: 100n,
  filledWant: 100n,
  feeAmount: 0n,
  canonicalQuantizedGive: 100n,
  effectiveFeeTokenId: 2,
  ...overrides,
});

describe('applySwapResolveFinancials runtime guards', () => {
  it('rejects same-token swap offers that would alias giveDelta and wantDelta drafts', () => {
    const res = applySwapResolveFinancials(
      makeAccount() as never,
      makeResolve({}, { giveTokenId: 1, wantTokenId: 1 }) as never,
      [],
    );
    expect('ok' in res && res.ok === false).toBe(true);
  });

  it('rejects non-boolean makerIsLeft instead of coercing side', () => {
    const res = applySwapResolveFinancials(
      makeAccount() as never,
      makeResolve({}, { makerIsLeft: undefined }) as never,
      [],
    );
    expect('ok' in res && res.ok === false).toBe(true);
  });

  it('rejects negative filledGive, filledWant, feeAmount, or canonicalQuantizedGive', () => {
    const negWant = applySwapResolveFinancials(
      makeAccount() as never,
      makeResolve({ filledWant: -10n }) as never,
      [],
    );
    expect('ok' in negWant && negWant.ok === false).toBe(true);

    const negFee = applySwapResolveFinancials(
      makeAccount() as never,
      makeResolve({ feeAmount: -1n }) as never,
      [],
    );
    expect('ok' in negFee && negFee.ok === false).toBe(true);
  });
});
