import { describe, expect, test } from 'bun:test';
import { bindCustodyWithdrawalInitiation } from '../withdrawal-journal';
import type { CustodyStore } from '../store';

const CUSTODY = `0x${'11'.repeat(32)}`;
const TARGET = `0x${'22'.repeat(32)}`;
const HASHLOCK = `0x${'ab'.repeat(32)}`;
const WD_ID = 'wd_abcd1234';
const DESC = `custody-withdrawal:${WD_ID} payout`;

const makeStore = (tokenId: number, requestedAmountMinor: bigint) => {
  let bound = false;
  const store = {
    getWithdrawalById: (id: string) =>
      id === WD_ID
        ? {
            id: WD_ID,
            description: DESC,
            targetEntityId: TARGET,
            tokenId,
            requestedAmountMinor,
            routeJson: JSON.stringify([CUSTODY, TARGET]),
            status: 'reserved',
          }
        : null,
    markWithdrawalSent: () => {
      bound = true;
      return { status: 'sent' };
    },
  } as unknown as CustodyStore;
  return { store, wasBound: () => bound };
};

const makeLog = (overrides: Record<string, unknown>) => ({
  message: 'HtlcInitiated',
  timestamp: 1_735_000_000_000,
  data: {
    entityId: CUSTODY,
    toEntity: TARGET,
    description: DESC,
    tokenId: 0,
    amount: '1000',
    hashlock: HASHLOCK,
    route: [CUSTODY, TARGET],
    ...overrides,
  },
});

describe('bindCustodyWithdrawalInitiation strict tokenId and amount parsing', () => {
  test('rejects null, empty string, boolean, and array tokenId coercion to 0', () => {
    for (const badTokenId of [null, '', '   ', false, [], Number.NaN, -1, 1.5]) {
      const { store, wasBound } = makeStore(0, 1000n);
      expect(() =>
        bindCustodyWithdrawalInitiation(store, CUSTODY, makeLog({ tokenId: badTokenId }) as never),
      ).toThrow('CUSTODY_WITHDRAWAL_INITIATION_TOKEN_ID_INVALID');
      expect(wasBound()).toBe(false);
    }
  });

  test('rejects hex, signed, and malformed amount strings with structured error', () => {
    for (const badAmount of ['0x3e8', '+1000', '-1000', '1000.5', 'not-a-number']) {
      const { store, wasBound } = makeStore(1, 1000n);
      expect(() =>
        bindCustodyWithdrawalInitiation(
          store,
          CUSTODY,
          makeLog({ tokenId: 1, amount: badAmount }) as never,
        ),
      ).toThrow('CUSTODY_WITHDRAWAL_INITIATION_AMOUNT_INVALID');
      expect(wasBound()).toBe(false);
    }
  });

  test('binds valid withdrawal initiation with numeric or decimal-string tokenId and unsigned decimal amount', () => {
    const { store, wasBound } = makeStore(0, 1000n);
    const ok = bindCustodyWithdrawalInitiation(
      store,
      CUSTODY,
      makeLog({ tokenId: '0', amount: '1000' }) as never,
    );
    expect(ok).toBe(true);
    expect(wasBound()).toBe(true);
  });
});
