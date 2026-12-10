import { describe, expect, test } from 'bun:test';
import { buildDefaultBankTermsTxs } from '../../../books/lend/default-terms';
import type { AccountStateDomain } from '../../../types/account';

const DOMAIN: AccountStateDomain = {
  chainId: 1,
  depositoryAddress: '0x1111111111111111111111111111111111111111',
};

describe('buildDefaultBankTermsTxs', () => {
  test('builds four default term txs per valid tokenId', () => {
    const txs = buildDefaultBankTermsTxs(DOMAIN, [1, 2], 1_700_000_000_000);
    expect(txs).toHaveLength(8);
  });

  test('rejects invalid tokenIds outside uint16 domain', () => {
    expect(() => buildDefaultBankTermsTxs(DOMAIN, [-1], 1_700_000_000_000)).toThrow(
      /DEFAULT_BANK_TERMS_TOKEN_ID_INVALID/,
    );
    expect(() => buildDefaultBankTermsTxs(DOMAIN, [0x10000], 1_700_000_000_000)).toThrow(
      /DEFAULT_BANK_TERMS_TOKEN_ID_INVALID/,
    );
    expect(() => buildDefaultBankTermsTxs(DOMAIN, [Number.NaN], 1_700_000_000_000)).toThrow(
      /DEFAULT_BANK_TERMS_TOKEN_ID_INVALID/,
    );
  });

  test('rejects overflowing clock and safely formats Symbol/null-proto clock values', () => {
    expect(() => buildDefaultBankTermsTxs(DOMAIN, [1], Number.MAX_SAFE_INTEGER)).toThrow(
      /DEFAULT_BANK_TERMS_CLOCK_INVALID/,
    );
    expect(() => buildDefaultBankTermsTxs(DOMAIN, [1], Symbol('t') as unknown as number)).toThrow(
      /DEFAULT_BANK_TERMS_CLOCK_INVALID/,
    );
    expect(() => buildDefaultBankTermsTxs(DOMAIN, [1], Object.create(null) as unknown as number)).toThrow(
      /DEFAULT_BANK_TERMS_CLOCK_INVALID/,
    );
  });
});
