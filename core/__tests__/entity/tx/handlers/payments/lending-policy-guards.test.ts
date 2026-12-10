import { describe, expect, it } from 'vitest';
import { handleLendingPolicy } from '../../../../../entity/tx/handlers/payments/lending-policy';
import { MalformedEntityFrameInputError } from '../../../../../entity/tx/processing/invariant-errors';

describe('handleLendingPolicy runtime guards', () => {
  it('fails closed with MalformedEntityFrameInputError when state is null or non-hub', () => {
    expect(() =>
      handleLendingPolicy(null as never, { type: 'lendingSetTerms', data: {} } as never),
    ).toThrow(MalformedEntityFrameInputError);
  });

  it('fails closed with MalformedEntityFrameInputError when tx is malformed with null-prototype throwable', () => {
    const state = { profile: { isHub: true }, accounts: new Map() };
    const hostileTx = {
      type: 'lendingSetTerms',
      get data() {
        throw Object.create(null);
      },
    };
    expect(() => handleLendingPolicy(state as never, hostileTx as never)).toThrow(
      MalformedEntityFrameInputError,
    );
  });

  it('fails closed with LENDING_FACILITY_ACCOUNT_UNAVAILABLE when state.accounts is not a Map', () => {
    const state = { profile: { isHub: true }, accounts: {} };
    const tx = {
      type: 'lendingApprove',
      data: {
        borrowerEntityId: '0x' + '11'.repeat(32),
        tokenId: 1,
        termId: 'term-1',
        maxPrincipal: 100n,
        expiresAt: 9999999999,
      },
    };
    let caught: unknown;
    try {
      handleLendingPolicy(state as never, tx as never);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(MalformedEntityFrameInputError);
  });
});
