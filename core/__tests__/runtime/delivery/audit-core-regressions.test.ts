import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { applyRejectedIngressPolicy } from '../../../runtime/frame/intake/discard';
import { getLocalViewFence } from '../../../entity/consensus/leader/bft-round';
import { buildDuplicateCommittedAckFrame } from '../../../account/consensus/incoming/replay';
import { computeFrameHash } from '../../../account/consensus/frame/hash';
import { createPushStore } from '../../../node/watchtower/push/store';
import { hashPushToken } from '../../../node/watchtower/push/registration';
import { makeAccount, makeJurisdiction } from '../../helpers/cross-j';
import type { EntityReplica } from '../../../entity/types';
import type { AccountInput } from '../../../types/account';
import type { AccountInputSecurityContext } from '../../../account/consensus/dispute/deadline-policy';

const ALICE = `0x${'11'.repeat(32)}`;
const BOB = `0x${'22'.repeat(32)}`;
const SIGNER = `0x${'aa'.repeat(20)}`;
const OTHER_SIGNER = `0x${'bb'.repeat(20)}`;
const jurisdiction = makeJurisdiction('AuditCoreRegressions', 31_337, '91', '92');

describe('core audit regression guards', () => {
  test('applyRejectedIngressPolicy never halts on local rejections under fail-fast', () => {
    const previous = process.env['XLN_REJECT_FAIL_FAST'];
    process.env['XLN_REJECT_FAIL_FAST'] = '1';
    try {
      expect(() =>
        applyRejectedIngressPolicy([
          {
            origin: 'local',
            entityId: ALICE,
            signerId: SIGNER,
            sourceRuntimeId: undefined,
            rejectionCode: 'LOCAL_TX_REJECTED',
            txType: 'directPayment',
          },
          {
            origin: 'deferral',
            entityId: ALICE,
            signerId: SIGNER,
            sourceRuntimeId: undefined,
            rejectionCode: 'FRAME_DEFERRED',
          },
        ]),
      ).not.toThrow();

      expect(() =>
        applyRejectedIngressPolicy([
          {
            origin: 'remote',
            entityId: ALICE,
            signerId: SIGNER,
            sourceRuntimeId: 'peer-runtime',
            rejectionCode: 'PEER_TX_INVALID',
          },
        ]),
      ).toThrow('REMOTE_INPUT_REJECTED');
    } finally {
      if (previous === undefined) delete process.env['XLN_REJECT_FAIL_FAST'];
      else process.env['XLN_REJECT_FAIL_FAST'] = previous;
    }
  });

  test('getLocalViewFence advances from the local validator signed leaderVotes', () => {
    const replica = {
      entityId: ALICE,
      signerId: SIGNER,
      leaderVotes: new Map([
        [
          'local-v4',
          {
            entityId: ALICE,
            targetHeight: 7,
            fromView: 3,
            toView: 4,
            voterId: SIGNER,
            signature: `0x${'cc'.repeat(65)}`,
          },
        ],
        [
          'other-v9',
          {
            entityId: ALICE,
            targetHeight: 7,
            fromView: 8,
            toView: 9,
            voterId: OTHER_SIGNER,
            signature: `0x${'dd'.repeat(65)}`,
          },
        ],
        [
          'local-unsigned-v12',
          {
            entityId: ALICE,
            targetHeight: 7,
            fromView: 11,
            toView: 12,
            voterId: SIGNER,
            signature: '',
          },
        ],
      ]),
    } as unknown as EntityReplica;

    expect(getLocalViewFence(replica, 7)).toBe(4);
    expect(getLocalViewFence(replica, 8)).toBe(-1);
  });

  test('buildDuplicateCommittedAckFrame rejects forged proposal.disputeHanko on duplicate committed retries', async () => {
    const account = makeAccount(ALICE, BOB, jurisdiction);
    const committedFrame = {
      ...account.currentFrame,
      height: 1,
      timestamp: 1_000,
      jHeight: 0,
      accountTxs: [],
      prevFrameHash: account.currentFrame.stateHash,
      accountStateRoot: `0x${'33'.repeat(32)}`,
      stateHash: '',
    };
    committedFrame.stateHash = computeFrameHash(committedFrame);
    const peerHanko = `0x${'55'.repeat(65)}`;
    const ownHanko = `0x${'66'.repeat(65)}`;
    account.currentHeight = 1;
    account.currentFrame = committedFrame;
    account.counterpartyFrameHanko = peerHanko;
    account.currentFrameHanko = ownHanko;
    account.state.jNonce = 0;

    const duplicateProposal: AccountInput = {
      kind: 'frame',
      fromEntityId: BOB,
      toEntityId: ALICE,
      domain: account.state.domain,
      disputeConfig: account.state.disputeConfig,
      proposal: {
        frame: committedFrame,
        frameHanko: peerHanko,
        disputeHanko: {
          hanko: `0x${'ff'.repeat(65)}`,
          hash: `0x${'ee'.repeat(32)}`,
          proofBodyHash: `0x${'dd'.repeat(32)}`,
          proofNonce: 1,
          proposerIsLeft: false,
        },
      },
    };
    const securityContext: AccountInputSecurityContext = {
      currentTimestampMs: 1_000,
      currentJHeight: 0,
      verifyHanko: async () => ({ valid: false }),
    };

    const result = await buildDuplicateCommittedAckFrame(
      account,
      duplicateProposal,
      [],
      1,
      committedFrame,
      securityContext,
    );
    expect(result).not.toBeNull();
    expect(result?.ok).toBe(false);
    if (!result || result.ok) throw new Error('TEST_EXPECTED_REJECTION');
    expect(result.disposition).toBe('rejected');
  });

  test('createPushStore.pruneExpired deletes expired unregister tombstones and preserves fresh ones', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'xln-push-unreg-prune-'));
    let nowMs = 1_000_000;
    const store = createPushStore({
      dbPath: dir,
      registrationTtlMs: 120_000,
      wakeTtlMs: 60_000,
      now: () => nowMs,
    });
    const baseRegistration = {
      runtimeId: `0x${'12'.repeat(20)}`,
      entityId: ALICE,
      tokenHash: hashPushToken('device-token-1'),
      token: 'device-token-1',
      platform: 'ios' as const,
      chainId: 31_337,
      depositoryAddress: jurisdiction.depositoryAddress,
      rpcUrl: 'http://127.0.0.1:8545',
      signedAt: nowMs,
      updatedAt: nowMs,
    };
    try {
      await store.registerToken(baseRegistration);
      await store.removeToken(baseRegistration.runtimeId, baseRegistration.tokenHash, nowMs);

      // Fresh tombstone still blocks replaying the old registration.
      await expect(store.registerToken(baseRegistration)).rejects.toThrow('PUSH_REGISTRATION_STALE');
      expect((await store.pruneExpired()).deleted).toBe(0);

      // Once past registrationTtlMs, pruneExpired deletes the expired unreg: tombstone.
      nowMs += 180_000;
      const pruned = await store.pruneExpired();
      expect(pruned.deleted).toBe(1);

      // Second prune has nothing left to delete.
      expect((await store.pruneExpired()).deleted).toBe(0);
    } finally {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
