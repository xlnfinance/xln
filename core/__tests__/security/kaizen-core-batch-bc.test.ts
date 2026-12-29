import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ethers } from 'ethers';

import { Level } from 'level';
import { verifyStorageTailIntegrity } from '../../node/storage/read/verify';
import { selectRecoveryCandidate } from '../../node/storage/recovery/bundle/restore';
import { createPushStore } from '../../node/watchtower/push/store';
import { hashPushToken } from '../../node/watchtower/push/registration';
import { createRpcTransactionSequencer } from '../../jurisdiction/adapter/rpc/write/rpc-transaction-sequencer';
import { JBroadcastReceiptError, classifyJAdapterFailure } from '../../protocol/errors/j-adapter-failure';
import { applyBatchFeeOverrides } from '../../jurisdiction/adapter/rpc/write/rpc-batch-plan';
import type { RuntimeRecoveryBundleV1 } from '../../node/storage/recovery/bundle/types';
import { computeRuntimeOutputCommitment } from '../../node/storage/wal/outbox-payload';
import type { PersistedFrameJournal, RuntimeDbLike } from '../../node/storage/types';

describe('kaizen core batch B+C (800+/1000 regressions)', () => {
  test('[945/1000] verifyStorageTailIntegrity fails closed when HEAD is missing on a non-empty WAL', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'xln-kaizen-wal-'));
    const db = new Level<Buffer, Buffer>(dir, { keyEncoding: 'buffer', valueEncoding: 'buffer' });
    try {
      await db.put(Buffer.from([0x02, 0x00, 0x00, 0x00, 0x01]), Buffer.from('orphan-frame'));
      await expect(verifyStorageTailIntegrity(db as unknown as RuntimeDbLike)).rejects.toThrow('STORAGE_HEAD_MISSING_NONEMPTY_STORE');
    } finally {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('[870/1000] selectRecoveryCandidate rejects cross-height fork on shared base snapshot and missing tip hash', () => {
    const hash = (byte: string) => '0x' + byte.repeat(32);
    const frame = (height: number, postStateHash: string): PersistedFrameJournal => ({
      height, timestamp: height * 100, postStateHash, materializedState: height === 10,
      replicaMetaDigest: hash('04'), runtimeInput: { runtimeTxs: [], entityInputs: [] },
      runtimeOutputCount: 0, runtimeOutputsDigest: computeRuntimeOutputCommitment([]).digest,
      entityContexts: new Map(), logs: [],
    });
    // Selection consumes decoded bundles. Validation of signatures happens before selection.
    const snap: RuntimeRecoveryBundleV1 = {
      version: 3, kind: 'snapshot', runtimeId: '0x' + '11'.repeat(20),
      runtimeHeight: 10, runtimeTimestamp: 1000, createdAt: 1000, signers: [], signature: '',
      checkpointHash: hash('aa'), frames: [frame(10, hash('10'))],
    };
    const tail = (tip: number, at15: string): RuntimeRecoveryBundleV1 => ({
      version: 3, kind: 'journal_tail', runtimeId: snap.runtimeId, baseRuntimeHeight: snap.runtimeHeight,
      baseCheckpointHash: hash('aa'), runtimeHeight: tip, runtimeTimestamp: tip * 100,
      createdAt: tip * 100, signers: [], signature: '',
      frames: Array.from({ length: tip - 10 }, (_, index) => {
        const height = index + 11;
        return frame(height, height === 15 ? at15 : hash(height.toString()));
      }),
    });
    const longest = tail(16, hash('aa'));
    const select = (at15: string) => selectRecoveryCandidate([snap, longest, tail(15, at15)]);
    expect(select(hash('aa')).height).toBe(16);
    expect(() => select(hash('bb'))).toThrow('RECOVERY_CONFLICTING_SNAPSHOTS_AT_HEIGHT:height=15');
    expect(() => selectRecoveryCandidate([{ ...snap, frames: [] }]))
      .toThrow('RECOVERY_CONFLICTING_SNAPSHOTS_AT_HEIGHT:height=10:missing-tip-hash');
  });

  test('[840/1000] replayed older push unregister cannot delete a newer push registration', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'xln-kaizen-push-'));
    const store = createPushStore({ dbPath: dir, now: () => 50_000 });
    try {
      const runtimeId = '0x' + '22'.repeat(20);
      const tokenHash = hashPushToken('fcm-token-1');
      const baseReg = {
        runtimeId,
        entityId: '0x' + '44'.repeat(32),
        tokenHash,
        token: 'fcm-token-1',
        platform: 'web' as const,
        chainId: 31337,
        depositoryAddress: '0x' + '55'.repeat(20),
        rpcUrl: 'http://127.0.0.1:8545',
      };
      await store.registerToken({ ...baseReg, signedAt: 10_000, updatedAt: 10_000 });
      expect(await store.removeToken(runtimeId, tokenHash, 20_000)).toBe(1);
      // Old registration <= unregister tombstone must be rejected.
      await expect(store.registerToken({ ...baseReg, signedAt: 15_000, updatedAt: 15_000 })).rejects.toThrow('PUSH_REGISTRATION_STALE');
      // Newer registration > unregister tombstone succeeds.
      await store.registerToken({ ...baseReg, signedAt: 30_000, updatedAt: 30_000 });
      // Replaying the older unregister (signedAt=20_000) MUST NOT delete the 30_000 registration.
      expect(await store.removeToken(runtimeId, tokenHash, 20_000)).toBe(0);
      const live = await store.listRegistrationsForTarget(31337, baseReg.depositoryAddress);
      expect(live).toHaveLength(1);
      expect(live[0]!.signedAt).toBe(30_000);
    } finally {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('[975/1000] rpc transaction sequencer never re-allocates nonce or double-sends after submit returns tx', async () => {
    let submitCalls = 0;
    let allocatedNonce = 10;
    const fakeSigner = {
      getAddress: async () => '0x' + '11'.repeat(20),
    } as unknown as ethers.Signer;
    const fakeProvider = {
      getTransactionCount: async () => allocatedNonce++,
    } as unknown as ethers.Provider;
    const sequencer = createRpcTransactionSequencer({
      provider: fakeProvider,
      primarySigner: fakeSigner,
      usesEvmNonce: true,
      buildFeeOverrides: async () => ({ maxFeePerGas: 10n, maxPriorityFeePerGas: 1n }),
      waitForReceipt: async () => {
        throw new JBroadcastReceiptError('0x' + 'aa'.repeat(32), new Error('nonce too low'));
      },
    });
    await expect(
      sequencer.send(fakeSigner, 'wallet-transfer', async () => {
        submitCalls += 1;
        return { hash: '0x' + 'aa'.repeat(32) };
      }),
    ).rejects.toBeInstanceOf(JBroadcastReceiptError);
    expect(submitCalls).toBe(1);
  });

  test('[960/1000] EVM fee caps are enforced after feeOverrides/gasBumpBps before signing', () => {
    expect(() =>
      applyBatchFeeOverrides(
        { maxFeePerGas: 100n, maxPriorityFeePerGas: 10n },
        { gasBumpBps: 5000 },
        120n,
      ),
    ).toThrow('EVM_FEE_CEILING_EXCEEDED');
    expect(() =>
      applyBatchFeeOverrides(
        { maxFeePerGas: 100n, maxPriorityFeePerGas: 10n },
        { maxPriorityFeePerGasWei: '150' },
        120n,
      ),
    ).toThrow('EVM_FEE_CEILING_EXCEEDED');
  });

  test('[925/1000] TRON SERVER_BUSY broadcast error stays transient so counter-disputes retry', () => {
    const classified = classifyJAdapterFailure(new Error('TRON_PREPARED_BROADCAST_FAILED:SERVER_BUSY'));
    expect(classified.category).toBe('transient');
  });
});
