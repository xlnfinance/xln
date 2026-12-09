import { describe, expect, test } from 'bun:test';
import {
  acceptsExternalAccountInput,
  canProcessAccountTxForDisputeStatus,
  isDisputeStartedByLeft,
} from '../../account/consensus/dispute/policy';

describe('account dispute policy hardening', () => {
  test('allows active or undefined status and blocks frozen statuses', () => {
    expect(acceptsExternalAccountInput({ status: 'active' })).toBe(true);
    expect(acceptsExternalAccountInput({ status: undefined })).toBe(true);
    expect(acceptsExternalAccountInput({ status: 'dispute_preparing' })).toBe(false);
    expect(canProcessAccountTxForDisputeStatus('active')).toBe(true);
    expect(canProcessAccountTxForDisputeStatus(undefined)).toBe(true);
    expect(canProcessAccountTxForDisputeStatus('disputed')).toBe(false);
  });

  test('does not coerce explicit null status to active or crash on null account', () => {
    expect(acceptsExternalAccountInput({ status: null as unknown as undefined })).toBe(false);
    expect(acceptsExternalAccountInput(null as unknown as { status: undefined })).toBe(false);
    expect(canProcessAccountTxForDisputeStatus(null as unknown as undefined)).toBe(false);
  });

  test('rejects non-string, whitespace-only, Symbol, and null-prototype party IDs without TypeError', () => {
    const spoofed = { toString: () => '0xleft' } as unknown as string;
    expect(() => isDisputeStartedByLeft(spoofed, '0xleft', '0xright')).toThrow('DISPUTE_PARTY_ID_MISSING');
    expect(() => isDisputeStartedByLeft(Symbol('s') as unknown as string, '0xleft', '0xright')).toThrow('DISPUTE_PARTY_ID_MISSING');
    expect(() => isDisputeStartedByLeft(Object.create(null) as string, '0xleft', '0xright')).toThrow('DISPUTE_PARTY_ID_MISSING');
    expect(() => isDisputeStartedByLeft('   ', '0xleft', '0xright')).toThrow('DISPUTE_PARTY_ID_MISSING');
  });

  test('rejects degenerate bilateral account where left === right', () => {
    expect(() => isDisputeStartedByLeft('0xsame', '0xSAME', '0xsame')).toThrow('DISPUTE_PARTY_ID_DUPLICATE');
  });

  test('resolves valid left and right dispute starters case-insensitively', () => {
    expect(isDisputeStartedByLeft('0xLEFT', '0xleft', '0xright')).toBe(true);
    expect(isDisputeStartedByLeft('0xRIGHT', '0xleft', '0xright')).toBe(false);
  });
});
