import { describe, expect, test } from 'bun:test';
import { bindCustodyWithdrawalInitiation } from '../withdrawal-journal';

const entityA = '0x' + 'aa'.repeat(32);
const entityB = '0x' + 'bb'.repeat(32);
const hashlock = '0x' + 'cc'.repeat(32);

const makeStore = (tokenId = 0, amount = 1000n): any => ({
  getWithdrawalById: () => ({
    id: 'wd_12345678',
    description: 'custody-withdrawal:wd_12345678',
    targetEntityId: entityB,
    tokenId,
    requestedAmountMinor: amount,
    routeJson: JSON.stringify([entityA, entityB]),
  }),
  markWithdrawalSent: () => ({ status: 'sent' }),
});

const makeLog = (tokenId: unknown, amount: unknown): any => ({
  message: 'HtlcInitiated',
  timestamp: 1000,
  data: {
    entityId: entityA,
    toEntity: entityB,
    description: 'custody-withdrawal:wd_12345678',
    tokenId,
    amount,
    hashlock,
    route: [entityA, entityB],
  },
});

describe('bindCustodyWithdrawalInitiation strict parsing (#165)', () => {
  test('rejects null/empty/boolean/array tokenId coercion to 0', () => {
    const store = makeStore(0, 1000n);
    for (const bad of [null, undefined, '', '   ', false, true, [], -1, 1.5, '0x0']) {
      expect(() => bindCustodyWithdrawalInitiation(store, entityA, makeLog(bad, '1000'))).toThrow(
        'CUSTODY_WITHDRAWAL_INITIATION_TOKEN_ID_INVALID',
      );
    }
    expect(bindCustodyWithdrawalInitiation(store, entityA, makeLog(0, '1000'))).toBe(true);
    expect(bindCustodyWithdrawalInitiation(store, entityA, makeLog('0', 1000n))).toBe(true);
  });

  test('rejects hex, signed, and malformed amount strings', () => {
    const store = makeStore(1, 1000n);
    for (const bad of ['0x3e8', '+1000', '-1000', 'abc', '', null, -1n]) {
      expect(() => bindCustodyWithdrawalInitiation(store, entityA, makeLog(1, bad))).toThrow(
        'CUSTODY_WITHDRAWAL_INITIATION_AMOUNT_INVALID',
      );
    }
  });
});
