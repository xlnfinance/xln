import { describe, expect, test } from 'bun:test';
import {
  assertSafeMainnetHtlcTiming,
  HTLC,
  HTLC_ENFORCEMENT_RESERVE_MS,
  MAINNET_HTLC_ENFORCEMENT_RESERVE_MS,
  resolveHtlcTimingProfile,
} from '../../../../config/constants';
import { getIncomingAccountDeadlineViolation } from '../../../../account/consensus/dispute/deadline-policy';
import { resolveRpcFinalityDepth } from '../../../../jurisdiction/adapter/rpc/rpc-finality';
import { entity, makeAccount, makeJurisdiction } from '../../../helpers/cross-j';
import type { AccountFrame, HtlcLock } from '../../../../types/account';

describe('per-chain HTLC timing and finality bounds (S2-5)', () => {
  test('retains fast 10s/30s timings on dev chains and undefined unit fixtures', () => {
    expect(resolveHtlcTimingProfile(undefined)).toEqual({
      minTimelockDeltaMs: HTLC.MIN_TIMELOCK_DELTA_MS,
      enforcementReserveMs: HTLC_ENFORCEMENT_RESERVE_MS,
    });
    for (const devChainId of [31_337, 31_338]) {
      expect(resolveHtlcTimingProfile(devChainId)).toEqual({
        minTimelockDeltaMs: 10_000,
        enforcementReserveMs: 30_000,
      });
    }
  });

  test.each([
    { chainId: 1, mode: 'rpc' as const, blockTimeMs: 12_000 },
    { chainId: 42_161, mode: 'rpc' as const, blockTimeMs: 250 },
    { chainId: 10, mode: 'rpc' as const, blockTimeMs: 2_000 },
    { chainId: 137, mode: 'rpc' as const, blockTimeMs: 2_000 },
    { chainId: 56, mode: 'rpc' as const, blockTimeMs: 3_000 },
    { chainId: 728_126_428, mode: 'tron' as const, blockTimeMs: 3_000 },
  ])('mainnet chain $chainId resolves 300s hop / 600s reserve exceeding finality lag', ({ chainId, mode, blockTimeMs }) => {
    const profile = resolveHtlcTimingProfile(chainId);
    expect(profile).toEqual({
      minTimelockDeltaMs: HTLC.MAINNET_MIN_TIMELOCK_DELTA_MS,
      enforcementReserveMs: MAINNET_HTLC_ENFORCEMENT_RESERVE_MS,
    });
    const finalityDelayMs = resolveRpcFinalityDepth({ mode, chainId }, false) * blockTimeMs;
    expect(profile.minTimelockDeltaMs).toBeGreaterThan(finalityDelayMs);
    expect(profile.enforcementReserveMs).toBeGreaterThan(profile.minTimelockDeltaMs);
    expect(() => assertSafeMainnetHtlcTiming(chainId, 10_000, 30_000)).toThrow('HTLC_MAINNET_TIMING_UNSAFE');
    expect(() => assertSafeMainnetHtlcTiming(chainId, profile.minTimelockDeltaMs, profile.enforcementReserveMs)).not.toThrow();
  });

  test('deadline-policy enforces mainnet reserve against inbound HTLC lock', () => {
    const left = entity('11');
    const right = entity('22');
    const j = makeJurisdiction('anvil', 31_337, '33', '44');
    const account = makeAccount(left, right, j).state;
    const lockId = `0x${'ab'.repeat(32)}`;
    const lock: HtlcLock = {
      lockId,
      hashlock: lockId,
      tokenId: 1,
      amount: 100n,
      timelock: 1_045_000n, // only 45s after entityTimestamp=1_000_000
      revealBeforeHeight: 100,
      senderIsLeft: false,
      createdHeight: 1,
      createdTimestamp: 1_000_000,
    };
    const accountTxs: AccountFrame['accountTxs'] = [{
      type: 'htlc_lock',
      data: {
        lockId: lock.lockId,
        hashlock: lock.hashlock,
        tokenId: lock.tokenId,
        amount: lock.amount,
        timelock: lock.timelock,
        revealBeforeHeight: lock.revealBeforeHeight,
        envelope: '0x1234',
      },
    }];
    const frame: AccountFrame = {
      height: 1,
      timestamp: 1_000_000,
      jHeight: 10,
      accountTxs,
      previousStateHash: account.stateHash,
      stateHash: entity('cc'),
    };

    const baseContext = {
      entityTimestamp: 1_000_000,
      finalizedJHeight: 10,
      owningEntityIsHub: false,
      verifyHanko: async () => ({ valid: true, entityId: account.leftEntity }),
    };

    // Dev timing allows 45s (> 30s), Ethereum mainnet rejects (< 600s).
    expect(getIncomingAccountDeadlineViolation(account, frame, true, { ...baseContext, chainId: 31_337 })).toBeUndefined();
    const mainnetViolation = getIncomingAccountDeadlineViolation(account, frame, true, { ...baseContext, chainId: 1 });
    expect(mainnetViolation?.disposition).toBe('reject');
    expect(mainnetViolation?.reason).toContain('HTLC_LOCK_ENFORCEMENT_WINDOW_TOO_SHORT');
  });
});
