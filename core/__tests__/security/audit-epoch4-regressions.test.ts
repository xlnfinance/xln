import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Wallet, ethers, verifyMessage } from 'ethers';

import { handleLendingOfferEntityTx } from '../../entity/tx/handlers/payments/lending';
import { FailureDispositionError } from '../../protocol/errors/failure-taxonomy';
import { reportRelayClientError } from '../../network/p2p/p2p';
import { assertWatchtowerDepositoryAllowed } from '../../watchtower/action';
import { createWatchtowerStore } from '../../watchtower/store';
import { buildWatchtowerReceiptMessage } from '../../watchtower/store/appointments';
import { buildBoardQuorumHanko } from '../../hanko/batch';
import { hashHankoBoardClaim, resolveHankoBoardDelays, verifyCanonicalHanko } from '../../hanko/claims';
import { MAX_RUNTIME_OUTPUT_ROWS, prepareRuntimeOutputRows } from '../../storage/wal/outbox-payload';
import { MAX_PENDING_NETWORK_OUTPUTS } from '../../runtime/delivery/pending';
import { createEmptyEnv } from '../../runtime/composition';
import type { EntityState } from '../../entity/types';
import { PersistentAccountStateMap } from '../../account/state/persistent-state-map';
import { createDefaultDelta } from '../../account/state/delta';
import { serializeTaggedJson } from '../../protocol/serialization';

describe('Mainnet audit epoch-4 security regressions (Lending, Relay, Watchtower)', () => {
  test('lendingOffer with unenabled token, bad id, or non-positive amount throws typed rejectFailure (never halt_runtime)', () => {
    const hubId = `0x${'22'.repeat(32)}`;
    const entityId = `0x${'11'.repeat(32)}`;
    const account = {
      state: {
        leftEntity: entityId,
        rightEntity: hubId,
        deltas: PersistentAccountStateMap.fromEntries('deltas', [[1, createDefaultDelta(1)]]),
      },
    };
    const state = {
      entityId,
      config: { validators: ['0x0000000000000000000000000000000000000001'] },
      accounts: new Map([[hubId, account as never]]),
    } as unknown as EntityState;

    const assertReject = (fn: () => unknown, expectedCode: string) => {
      let caught: unknown;
      try {
        fn();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(FailureDispositionError);
      expect((caught as FailureDispositionError).disposition).toBe('reject');
      expect((caught as FailureDispositionError).code).toBe(expectedCode);
    };

    assertReject(() => handleLendingOfferEntityTx(state, {
      type: 'lendingOffer',
      data: { hubEntityId: hubId, positionId: 'lend-0000000000000001', tokenId: 99, amount: 100n, termId: '1m', interestBps: 500 },
    }), 'LENDING_TOKEN_NOT_ENABLED');

    assertReject(() => handleLendingOfferEntityTx(state, {
      type: 'lendingOffer',
      data: { hubEntityId: hubId, positionId: 'bad-id', tokenId: 1, amount: 100n, termId: '1m', interestBps: 500 },
    }), 'LENDING_INTENT_ID_INVALID');

    assertReject(() => handleLendingOfferEntityTx(state, {
      type: 'lendingOffer',
      data: { hubEntityId: hubId, positionId: 'lend-0000000000000002', tokenId: 1, amount: 0n, termId: '1m', interestBps: 500 },
    }), 'LENDING_AMOUNT_INVALID');
  });

  test('reportRelayClientError isolates relayed peer envelope faults without closing the shared relay session', () => {
    const prev = process.env['XLN_REJECT_FAIL_FAST'];
    process.env['XLN_REJECT_FAIL_FAST'] = '0';
    try {
      const env = createEmptyEnv('relay-isolation-test');
      let closedCount = 0;
      reportRelayClientError(
        env,
        'wss://xln.finance/relay',
        new Error('P2P_INBOUND_ENTITY_INPUT_REJECTED:bad-ciphertext'),
        () => { closedCount += 1; },
      );
      expect(closedCount).toBe(0);

      reportRelayClientError(
        env,
        'wss://xln.finance/relay',
        new Error('P2P_REMOTE_REJECTED:id=msg-1:to=0xpeer:reason=TARGET_OFFLINE'),
        () => { closedCount += 1; },
      );
      expect(closedCount).toBe(0);

      reportRelayClientError(
        env,
        'wss://xln.finance/relay',
        new Error('WS_PREAUTH_FRAME_REJECTED:gossip_announce'),
        () => { closedCount += 1; },
      );
      expect(closedCount).toBe(1);
    } finally {
      if (prev === undefined) delete process.env['XLN_REJECT_FAIL_FAST'];
      else process.env['XLN_REJECT_FAIL_FAST'] = prev;
    }
  });

  test('assertWatchtowerDepositoryAllowed enforces canonical per-chain Depository binding when configured', () => {
    const canonical = '0x4e7333463cDde39AA58587D58AF3f66757117f61';
    const attacker = '0x000000000000000000000000000000000000dEaD';
    const allowlist = { 11155111: canonical };
    expect(assertWatchtowerDepositoryAllowed(11155111, canonical, allowlist)).toBe(canonical.toLowerCase());
    expect(() => assertWatchtowerDepositoryAllowed(11155111, attacker, allowlist)).toThrow('WATCHTOWER_DEPOSITORY_NOT_ALLOWED');
    expect(() => assertWatchtowerDepositoryAllowed(1, canonical, allowlist)).toThrow('WATCHTOWER_DEPOSITORY_NOT_ALLOWED');
  });

  test('watchtower rejects stale proofNonce overwrite in slot 0 and never returns action-only record as blind_backup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'xln-wt-epoch4-'));
    const store = createWatchtowerStore({ dbPath: join(dir, 'wt.level'), towerId: 'wt-epoch4' });
    try {
      const wallet = Wallet.createRandom();
      const runtimeId = wallet.address.toLowerCase();
      const lookupKey = `0x${'ab'.repeat(32)}`;
      const makeAppointment = async (proofNonce: number, seq: number, signedAt: number) => {
        const bundle = {
          version: 1 as const,
          lookupKey,
          runtimeId,
          height: proofNonce,
          createdAt: signedAt,
          kind: 'snapshot' as const,
          bundleHash: `0x${'ee'.repeat(32)}`,
          ciphertext: `0x${'cc'.repeat(48)}`,
          iv: `0x${'11'.repeat(12)}`,
        };
        const lastResortPayload = {
          actionKind: 'counter_dispute_only' as const,
          responseMode: 'last_resort' as const,
          watch: {
            rpcUrl: 'http://127.0.0.1:8545/',
            chainId: 31337,
            depositoryAddress: '0xa513E6E4b8f2a923D98304ec87F64353C4D5C853',
            watchedEntityId: `0x${'33'.repeat(32)}`,
            counterentity: `0x${'44'.repeat(32)}`,
          },
          triggerHint: 'dispute-active',
          appointmentSequence: seq,
          proofNonce,
          proofBodyHash: `0x${'55'.repeat(32)}`,
          lastResortWindowSeconds: 120,
          encryptedRemedy: serializeTaggedJson({
            type: 'tower_encrypted_payload',
            version: 1,
            alg: 'watch-seed-aes-256-gcm',
            iv: `0x${'11'.repeat(12)}`,
            ciphertext: `0x${'dd'.repeat(48)}`,
          }),
        };
        return {
          type: 'tower_appointment' as const,
          version: 1 as const,
          lookupKey,
          runtimeId,
          slot: 0,
          towerMode: 'delayed_last_resort' as const,
          bundle,
          lastResortPayload,
          ownerProof: { signer: runtimeId, signedAt, signature: `0x${'00'.repeat(65)}` },
        };
      };

      const receipt = await store.upsertAppointment(await makeAppointment(10, 14, 1000));
      // Tower receipt signature must cryptographically bind appointmentSequence (post-revocation floor > proofNonce).
      expect(receipt.appointmentSequence).toBe(14);
      expect(receipt.towerSignature).toBeTruthy();
      expect(
        verifyMessage(buildWatchtowerReceiptMessage(receipt), receipt.towerSignature ?? '').toLowerCase(),
      ).toBe(store.signerAddress);
      expect(
        verifyMessage(
          buildWatchtowerReceiptMessage({ ...receipt, appointmentSequence: 10 }),
          receipt.towerSignature ?? '',
        ).toLowerCase(),
      ).not.toBe(store.signerAddress);
      // Action-only lookup key must NOT be returned as a blind_backup restore snapshot.
      expect(await store.getLatest(lookupKey)).toBeNull();
      // Restored older replica signing proofNonce=9 at a newer timestamp must NEVER overwrite proofNonce=10.
      await expect(store.upsertAppointment(await makeAppointment(9, 15, 2000))).rejects.toThrow('TOWER_APPOINTMENT_PROOF_STALE');
    } finally {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('buildBoardQuorumHanko builds valid 2-of-3 Hanko and fails closed when local keys are below threshold', () => {
    const w1 = Wallet.createRandom();
    const w2 = Wallet.createRandom();
    const w3 = Wallet.createRandom();
    const hash = `0x${'88'.repeat(32)}`;
    const a1 = w1.address.toLowerCase();
    const a2 = w2.address.toLowerCase();
    const a3 = w3.address.toLowerCase();
    const validators = [a1, a2, a3];
    const shares = { [a1]: 1n, [a2]: 1n, [a3]: 1n };
    const entityId = hashHankoBoardClaim({
      entityId: `0x${'00'.repeat(32)}`,
      members: validators.map(v => ({ entityId: ethers.zeroPadValue(v, 32).toLowerCase() as `0x${string}`, weight: 1n })),
      threshold: 2n,
      delays: resolveHankoBoardDelays(),
    });

    // 1-of-3 local signer MUST fail closed (never issue invalid 1-of-1 Hanko for a 2-of-3 board).
    expect(() =>
      buildBoardQuorumHanko({
        entityId,
        hash,
        validators,
        shares,
        threshold: 2n,
        privateKeysByAddress: new Map([[a1, w1.privateKey]]),
      }),
    ).toThrow('WATCHTOWER_QUORUM_SIGNERS_INSUFFICIENT');

    // 2-of-3 local signers assemble a valid Hanko verified by canonical verifier.
    const hanko = buildBoardQuorumHanko({
      entityId,
      hash,
      validators,
      shares,
      threshold: 2n,
      privateKeysByAddress: new Map([
        [a1, w1.privateKey],
        [a3, w3.privateKey],
      ]),
    });
    const verified = verifyCanonicalHanko({ hanko: hanko as `0x${string}`, digest: hash, expectedTargetEntityId: entityId });
    expect(verified.targetEntityId.toLowerCase()).toBe(entityId);
  });

  test('WAL outbox structural ceiling keeps headroom above admission backpressure cap', () => {
    expect(MAX_RUNTIME_OUTPUT_ROWS).toBeGreaterThan(MAX_PENDING_NETWORK_OUTPUTS);
    expect(prepareRuntimeOutputRows(1, []).commitment.count).toBe(0);
  });
});
