import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Wallet, ethers, verifyMessage } from 'ethers';

import { handleLendingOfferEntityTx } from '../../entity/tx/handlers/payments/lending';
import { CodedError } from '../../protocol/errors/coded-error';
import { FailureDispositionError } from '../../protocol/errors/failure-taxonomy';
import { reportRelayClientError } from '../../node/network/p2p/p2p';
import { assertWatchtowerDepositoryAllowed } from '../../node/watchtower/action';
import { createWatchtowerStore } from '../../node/watchtower/store';
import { buildWatchtowerReceiptMessage } from '../../node/watchtower/store/appointments';
import { buildBoardQuorumHanko } from '../../hanko/batch';
import { hashHankoBoardClaim, resolveHankoBoardDelays, verifyCanonicalHanko } from '../../hanko/claims';
import { MAX_RUNTIME_OUTPUT_ROWS, prepareRuntimeOutputRows } from '../../node/storage/wal/outbox-payload';
import { MAX_PENDING_NETWORK_OUTPUTS } from '../../runtime/delivery/pending';
import { createEmptyEnv } from '../../runtime/composition';
import type { EntityState } from '../../entity/types';
import { PersistentAccountStateMap } from '../../account/state/persistent-state-map';
import { beginAccountStateDraft } from '../../account/state/account-state-draft';
import { createDefaultDelta } from '../../account/state/delta';
import { handleSwapOffer } from '../../account/tx/handlers/swap/offer';
import { handleRequestCollateral } from '../../account/tx/handlers/rebalance/request-collateral';
import { decryptPayload, deriveEncryptionKeyPair, encryptPayload } from '../../protocol/crypto/p2p-crypto';
import { serializeTaggedJson } from '../../protocol/serialization';
import { getStaticSwapTokenDimensions, SWAP_LOT_SCALE } from '../../books/swap/types';
import { makeAccount } from '../helpers/cross-j';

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
        new CodedError('P2P_INBOUND_ENTITY_INPUT_REJECTED', 'P2P_INBOUND_ENTITY_INPUT_REJECTED:bad-ciphertext'),
        () => { closedCount += 1; },
      );
      expect(closedCount).toBe(0);

      reportRelayClientError(
        env,
        'wss://xln.finance/relay',
        new CodedError('P2P_REMOTE_REJECTED', 'P2P_REMOTE_REJECTED:id=msg-1:to=0xpeer:reason=TARGET_OFFLINE'),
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
      const makeAppointment = async (proofNonce: number, seq: number, signedAt: number, height = proofNonce) => {
        const bundle = {
          version: 1 as const,
          lookupKey,
          runtimeId,
          height,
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
      // Restored older replica signing proofNonce=9 at the same bundle height and newer timestamp must NEVER overwrite proofNonce=10.
      await expect(store.upsertAppointment(await makeAppointment(9, 15, 2000, 10))).rejects.toThrow('TOWER_APPOINTMENT_PROOF_STALE');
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

  test('same-J swap_offer enforces BOTH giveToken outCapacity and wantToken inCapacity (cumulative)', async () => {
    const amount = 2n * SWAP_LOT_SCALE;
    const baseAccount = makeAccount(`0x${'11'.repeat(32)}`, `0x${'22'.repeat(32)}`);
    // Token 1 has plenty of outCapacity, token 2 has ZERO inCapacity -> must reject!
    const zeroWantDraft = beginAccountStateDraft(baseAccount).draft;
    const rejectedZero = await handleSwapOffer(
      zeroWantDraft,
      {
        type: 'swap_offer',
        data: {
          offerId: 'dual-cap-zero-in',
          giveTokenId: 1,
          ...getStaticSwapTokenDimensions(1, 2),
          giveAmount: amount,
          wantTokenId: 2,
          wantAmount: amount,
          maxFee: 0n,
          minNetReceive: amount,
        },
      },
      true,
      1,
    );
    expect(rejectedZero.ok).toBe(false);
    if (rejectedZero.ok) throw new Error('expected rejection when wantToken inCapacity is 0');
    expect(rejectedZero.rejection.message).toContain('Insufficient receive capacity for wantToken 2');

    // Grant wantToken inCapacity for exactly ONE offer: first passes, second cumulative offer rejects!
    const fundedDraft = beginAccountStateDraft(baseAccount).draft;
    const wantDelta = createDefaultDelta(2);
    wantDelta.rightCreditLimit = amount;
    fundedDraft.state.deltas.put(2, wantDelta);
    const accepted = await handleSwapOffer(
      fundedDraft,
      {
        type: 'swap_offer',
        data: {
          offerId: 'dual-cap-ok',
          giveTokenId: 1,
          ...getStaticSwapTokenDimensions(1, 2),
          giveAmount: amount,
          wantTokenId: 2,
          wantAmount: amount,
          maxFee: 0n,
          minNetReceive: amount,
        },
      },
      true,
      1,
    );
    expect(accepted.ok).toBe(true);

    const rejectedSecond = await handleSwapOffer(
      fundedDraft,
      {
        type: 'swap_offer',
        data: {
          offerId: 'dual-cap-second-overflow',
          giveTokenId: 1,
          ...getStaticSwapTokenDimensions(1, 2),
          giveAmount: amount,
          wantTokenId: 2,
          wantAmount: amount,
          maxFee: 0n,
          minNetReceive: amount,
        },
      },
      true,
      1,
    );
    expect(rejectedSecond.ok).toBe(false);
    if (rejectedSecond.ok) throw new Error('expected rejection when cumulative open offers exceed wantToken inCapacity');
    expect(rejectedSecond.rejection.message).toContain('Insufficient receive capacity for wantToken 2');
  });

  test('request_collateral rejects feeTokenId that does not match the tariff token', () => {
    const baseAccount = makeAccount(`0x${'11'.repeat(32)}`, `0x${'22'.repeat(32)}`);
    const draft = beginAccountStateDraft(baseAccount).draft;
    const token2 = createDefaultDelta(2);
    token2.rightCreditLimit = 1_000_000n;
    draft.state.deltas.put(2, token2);
    draft.state.rebalanceFeePolicies.put(1, {
      right: {
        active: { policyVersion: 1, baseFee: 10n, feeBps: 0, effectiveAt: 0 },
      },
    });
    const res = handleRequestCollateral(
      draft,
      {
        type: 'request_collateral',
        data: { tokenId: 1, amount: 1_000n, feeTokenId: 2, feeAmount: 10n, policyVersion: 1 },
      },
      true,
      100,
    );
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error('expected tariff token mismatch rejection');
    expect(res.rejection.message).toContain('feeTokenId 2 must match tariff token 1');
  });

  test('watchtower getLatest returns the snapshot accepted last with its own receipt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'xln-tower-latest-receipt-'));
    const store = createWatchtowerStore({ dbPath: dir, towerId: 'test-tower', maxBundlesPerLookupKey: 8 });
    try {
      const runtimeId = `0x${'aa'.repeat(20)}`;
      const lookupKey = `0x${'bb'.repeat(32)}`;
      const mkBackup = (slot: number, height: number, signedAt: number, hashByte: string, replaces = ethers.ZeroHash) => ({
        type: 'tower_appointment' as const,
        version: 1 as const,
        lookupKey,
        runtimeId,
        slot,
        towerMode: 'blind_backup' as const,
        replaces,
        bundle: {
          version: 1 as const,
          lookupKey,
          runtimeId,
          height,
          createdAt: signedAt,
          kind: 'snapshot' as const,
          bundleHash: `0x${hashByte.repeat(32)}`,
          ciphertext: `0x${'cc'.repeat(48)}`,
          iv: `0x${'22'.repeat(12)}`,
        },
        ownerProof: { signer: runtimeId, signedAt, signature: `0x${'00'.repeat(65)}` },
      });
      await store.upsertAppointment(mkBackup(0, 100, 1000, '11'));
      await store.upsertAppointment(mkBackup(1, 90, 2000, '22', `0x${'11'.repeat(32)}`));
      const latest = await store.getLatest(lookupKey);
      expect(latest).not.toBeNull();
      expect(latest?.bundle.height).toBe(90);
      expect(latest?.receipt.height).toBe(90);
      expect(latest?.receipt.bundleHash).toBe(`0x${'22'.repeat(32)}`);
    } finally {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('p2p-crypto sealed-box round-trips with HKDF-SHA256 key derivation and rejects wrong recipient key', () => {
    const alice = deriveEncryptionKeyPair('alice-seed-hkdf');
    const bob = deriveEncryptionKeyPair('bob-seed-hkdf');
    const sealed = encryptPayload({ amount: 12345678901234567890n, tag: 'hkdf' }, bob.publicKey);
    expect(decryptPayload(sealed, bob.privateKey)).toEqual({ amount: 12345678901234567890n, tag: 'hkdf' });
    expect(() => decryptPayload(sealed, alice.privateKey)).toThrow();
  });
});
