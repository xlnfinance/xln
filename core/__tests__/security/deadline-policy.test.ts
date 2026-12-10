import { describe, expect, test } from 'bun:test';
import {
  getIncomingAccountDeadlineViolation,
  isHtlcSecretEnforcementWindowClosed,
  type AccountInputSecurityContext,
} from '../../account/consensus/dispute/deadline-policy';
import type { AccountFrame, AccountState } from '../../types/account';

const makeContext = (overrides: Partial<AccountInputSecurityContext> = {}): AccountInputSecurityContext => ({
  entityTimestamp: 1_700_000_000_000,
  finalizedJHeight: 100,
  owningEntityIsHub: false,
  verifyHanko: async () => ({ valid: true, entityId: '0x1' }),
  ...overrides,
});

const makeAccount = (): AccountState => ({
  locks: new Map(),
  rebalanceFeePolicies: new Map(),
} as unknown as AccountState);

const makeFrame = (accountTxs: AccountFrame['accountTxs'], overrides: Partial<AccountFrame> = {}): AccountFrame => ({
  height: 1,
  timestamp: 1_700_000_000_000,
  jHeight: 100,
  accountTxs,
  ...overrides,
} as unknown as AccountFrame);

describe('account deadline policy fail-closed validation', () => {
  test('fails closed on NaN/non-integer entityTimestamp in isHtlcSecretEnforcementWindowClosed', () => {
    const lock = { timelock: BigInt(1_700_000_999_999), revealBeforeHeight: 500 };
    expect(isHtlcSecretEnforcementWindowClosed(lock, makeContext({ entityTimestamp: Number.NaN }))).toBe(true);
    expect(isHtlcSecretEnforcementWindowClosed(lock, makeContext({ entityTimestamp: 1.5 }))).toBe(true);
  });

  test('rejects htlc_lock with NaN revealBeforeHeight instead of bypassing enforcement window guard', () => {
    const frame = makeFrame([
      {
        type: 'htlc_lock',
        data: {
          lockId: 'lock-1',
          hashlock: '0x' + '1'.repeat(64),
          timelock: BigInt(1_700_010_000_000),
          revealBeforeHeight: Number.NaN,
          amount: 100n,
          tokenId: 1,
        },
      } as unknown as AccountFrame['accountTxs'][number],
    ]);
    const violation = getIncomingAccountDeadlineViolation(makeAccount(), frame, true, makeContext());
    expect(violation).toBeDefined();
    expect(violation?.disposition).toBe('reject');
    expect(violation?.reason).toContain('HTLC_LOCK_ENFORCEMENT_WINDOW_TOO_SHORT');
  });

  test('rejects NaN frame.timestamp on clock-priced tx instead of bypassing backdating guard', () => {
    const frame = makeFrame(
      [{ type: 'lending_fund', data: {} } as unknown as AccountFrame['accountTxs'][number]],
      { timestamp: Number.NaN },
    );
    const violation = getIncomingAccountDeadlineViolation(makeAccount(), frame, true, makeContext());
    expect(violation).toBeDefined();
    expect(violation?.disposition).toBe('reject');
  });

  test('rejects lending_disburse with NaN expiresAt instead of bypassing receiver expiry guard', () => {
    const frame = makeFrame([
      {
        type: 'lending_disburse',
        data: { expiresAt: Number.NaN },
      } as unknown as AccountFrame['accountTxs'][number],
    ]);
    const violation = getIncomingAccountDeadlineViolation(makeAccount(), frame, true, makeContext());
    expect(violation).toBeDefined();
    expect(violation?.disposition).toBe('reject');
    expect(violation?.reason).toContain('LENDING_BORROW_AUTHORIZATION_EXPIRED_AT_RECEIVER');
  });

  test('allows valid clock-priced tx with non-expired authorization', () => {
    const frame = makeFrame([
      {
        type: 'lending_disburse',
        data: { expiresAt: 1_700_000_060_000 },
      } as unknown as AccountFrame['accountTxs'][number],
    ]);
    const violation = getIncomingAccountDeadlineViolation(makeAccount(), frame, true, makeContext());
    expect(violation).toBeUndefined();
  });
});
