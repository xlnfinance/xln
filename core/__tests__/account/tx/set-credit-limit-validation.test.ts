import { describe, expect, test } from 'bun:test';
import { handleSetCreditLimit } from '../../../account/tx/handlers/balance/set-credit-limit';

const makeDraftAccount = () => ({ deltas: new Map() }) as any;

describe('handleSetCreditLimit input validation', () => {
  test('rejects non-bigint amount without mutating deltas or throwing TypeError', () => {
    const account = makeDraftAccount();
    const res = handleSetCreditLimit(account, { type: 'set_credit_limit', data: { tokenId: 1, amount: undefined as any } }, true);
    expect(res.applied).toBe(false);
    expect(account.deltas.size).toBe(0);
  });

  test('rejects invalid tokenId (negative, NaN, out of range) without creating a delta', () => {
    const account = makeDraftAccount();
    for (const badTokenId of [-1, NaN, 1.5, Number.MAX_SAFE_INTEGER]) {
      const res = handleSetCreditLimit(account, { type: 'set_credit_limit', data: { tokenId: badTokenId, amount: 100n } }, true);
      expect(res.applied).toBe(false);
    }
    expect(account.deltas.size).toBe(0);
  });
});
