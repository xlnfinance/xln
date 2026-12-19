import { describe, expect, test } from 'bun:test';
import { ethers } from 'ethers';

import {
  decryptRuntimeRecoveryBundle,
  deriveRuntimeRecoveryActionLookupKey,
  deriveRuntimeRecoveryLookupKey,
  encryptRuntimeRecoveryBundle,
} from '../../node/storage/recovery/bundle/crypto';
import { buildRuntimeRecoveryBundle } from '../../node/storage/recovery/bundle';
import { buildRuntimeRecoveryCandidate } from '../../node/storage/recovery/discovery/candidates';
import { buildRuntimeRecording } from '../../node/storage/recovery/bundle/recording';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../account/crypto';
import { encodeAccountStateValue } from '../../account/commitment/account-state-value';
import { requantizeSwapNetAuthorization } from '../../account/swap/swap-net-authorization';
import { buildCarriedBoardRegistry } from '../../jurisdiction/machine/state-anchor/proven-values-root';
import { getCertifiedBoardStackKey } from '../../jurisdiction/machine/board-registry';
import {
  applySignerEntityExternalWalletDelta,
  applySignerEntityExternalWalletSnapshot,
} from '../../entity/auth/signer-wallet';
import { createEmptyEnv, enqueueRuntimeInput, processRuntime } from '../../runtime';
import { createCheckpointBarrierRuntimeTx } from '../../runtime/checkpoint/barrier';
import { createRuntimeStorageCommitApi } from '../../node/storage/commit/commit';
import { assertAccountLendingCovenants } from '../../protocol/dispute/lending-covenant';
import { hasRefusedSentBatchOps, scrubRefusedSentBatch } from '../../entity/tx/dispute-finalize-guards';
import { initJBatch } from '../../jurisdiction/machine/batch';
import { PersistentEntityAccountMap } from '../../entity/state/persistent-account-map';
import { computeEntityAccountValueHash } from '../../entity/consensus/state-root';
import type { EntityState } from '../../entity/types';
import type { RuntimeRecoveryBundleV1 } from '../../node/storage/recovery/bundle/types';

const entityHex = (byte: number): string => `0x${byte.toString(16).padStart(2, '0').repeat(32)}`;
const addrHex = (byte: number): string => `0x${byte.toString(16).padStart(2, '0').repeat(20)}`;

const TEST_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

const makeEntityState = (entityId: string, signerId: string): EntityState => ({
  entityId,
  entityEncryptionPublicKey: entityHex(0x44),
  height: 0,
  timestamp: 100_000,
  nonces: new Map(),
  proposals: new Map(),
  config: {
    mode: 'proposer-based',
    threshold: 1n,
    validators: [signerId],
    shares: { [signerId]: 1n },
    jurisdiction: {
      name: 'RegTest',
      address: 'rpc://reg-test',
      chainId: 31_337,
      depositoryAddress: addrHex(0x44),
      entityRegistryAddress: addrHex(0x55),
    },
  },
  reserves: new Map(),
  accounts: PersistentEntityAccountMap.empty(entityId, computeEntityAccountValueHash),
  lastFinalizedJHeight: 0,
  lastFinalizedJBlockHash: ethers.ZeroHash,
  jEventHistoryRoot: ethers.ZeroHash,
  orderbook: { pairs: new Map() },
  paybook: { entries: new Map(), feesEarned: new Map() },
  lendbook: { deposits: new Map(), offers: new Map(), loans: new Map() },
});

describe('Audit 66-item closing regressions', () => {
  test('1.4 normalizes BIP-39 seeds, rejects envelope metadata tampering, and propagates expectedLookupKey in discovery', async () => {
    const env = createEmptyEnv(TEST_MNEMONIC);
    const runtimeId = deriveSignerAddressSync(TEST_MNEMONIC, '1').toLowerCase();
    registerSignerKey(env, runtimeId, deriveSignerKeySync(TEST_MNEMONIC, '1'));
    const messyMnemonic = `  ABANDON   abandon\tAbandon abandon abandon abandon abandon abandon abandon abandon abandon about  `;

    expect(deriveRuntimeRecoveryLookupKey(runtimeId, messyMnemonic)).toBe(
      deriveRuntimeRecoveryLookupKey(runtimeId, TEST_MNEMONIC),
    );

    const bundle = buildRuntimeRecoveryBundle(env, {
      signers: [{ index: 0, derivationIndex: 0, address: runtimeId, name: 'owner' }],
      createdAt: 1_000,
    });
    const encrypted = await encryptRuntimeRecoveryBundle(bundle, TEST_MNEMONIC);
    const decryptedWithMessy = await decryptRuntimeRecoveryBundle(encrypted, messyMnemonic);
    expect(decryptedWithMessy.runtimeId).toBe(runtimeId);

    // Tampered envelope metadata must fail loudly even with valid ciphertext.
    await expect(
      decryptRuntimeRecoveryBundle({ ...encrypted, height: 99 }, TEST_MNEMONIC),
    ).rejects.toThrow('RECOVERY_BUNDLE_ENVELOPE_HEIGHT_MISMATCH');
    await expect(
      decryptRuntimeRecoveryBundle({ ...encrypted, kind: 'journal_tail' }, TEST_MNEMONIC),
    ).rejects.toThrow('RECOVERY_BUNDLE_ENVELOPE_KIND_MISMATCH');
    await expect(
      decryptRuntimeRecoveryBundle({ ...encrypted, compression: 'brotli' as never }, TEST_MNEMONIC),
    ).rejects.toThrow('RECOVERY_BUNDLE_COMPRESSION_UNSUPPORTED');

    // delayed_last_resort action lookup key propagates through buildRuntimeRecoveryCandidate.
    const actionKey = deriveRuntimeRecoveryActionLookupKey(runtimeId, TEST_MNEMONIC, entityHex(0x01), entityHex(0x02));
    const actionEncrypted = { ...encrypted, lookupKey: actionKey };
    const candidate = await buildRuntimeRecoveryCandidate({
      source: 'tower',
      sourceLabel: 'https://tower.example',
      seed: messyMnemonic,
      expectedRuntimeId: runtimeId,
      expectedLookupKey: actionKey,
      encryptedBundles: [actionEncrypted],
    });
    expect(candidate.runtimeId).toBe(runtimeId);
    expect(candidate.bundles).toHaveLength(1);
  });

  test('2.1 requantizeSwapNetAuthorization scales maxFee and minNetReceive to lot-quantized effectiveWant', () => {
    const scaled = requantizeSwapNetAuthorization(
      { giveAmount: 1_000n, wantAmount: 10_000n, maxFee: 100n, minNetReceive: 9_900n },
      999n,
      9_990n,
    );
    expect(scaled.maxFee + scaled.minNetReceive).toBeLessThanOrEqual(9_990n);
    expect(scaled.minNetReceive).toBeGreaterThan(0n);
    expect(scaled.maxFee).toBeLessThanOrEqual(100n);
  });

  test('6.4 encodeAccountStateValue normalizes -0, rejects non-safe floats, non-plain prototypes, and cycles', () => {
    expect(encodeAccountStateValue(-0)).toEqual(encodeAccountStateValue(0));
    expect(() => encodeAccountStateValue(0.5)).toThrow('ACCOUNT_STATE_RLP_NON_SAFE_INTEGER');
    expect(() => encodeAccountStateValue(new Date())).toThrow('ACCOUNT_STATE_RLP_UNSUPPORTED_OBJECT');
    expect(() => encodeAccountStateValue(new Uint8Array([1, 2]))).toThrow('ACCOUNT_STATE_RLP_UNSUPPORTED_OBJECT');
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    expect(() => encodeAccountStateValue(cyclic)).toThrow('ACCOUNT_STATE_RLP_CYCLE');
  });

  test('7.3 checkpointBarrier executes solo while preserving concurrent queued work for the next frame', async () => {
    const env = createEmptyEnv('audit-7-3-barrier-solo');
    env.runtimeConfig = { ...env.runtimeConfig, storage: { enabled: false } };
    env.quietRuntimeLogs = true;
    env.scenarioMode = true;
    const seed = 'audit-7-3-seed';
    const signerId = deriveSignerAddressSync(seed, '1').toLowerCase();
    registerSignerKey(seed, signerId, deriveSignerKeySync(seed, '1'));
    enqueueRuntimeInput(env, {
      runtimeTxs: [createCheckpointBarrierRuntimeTx()],
      entityInputs: [],
    });
    // Mix a second barrier directly into the live mempool queue.
    env.runtimeMempool?.runtimeTxs.push(createCheckpointBarrierRuntimeTx());

    await processRuntime(env);
    expect(env.state.height).toBe(1);
    expect(env.runtimeMempool?.runtimeTxs).toHaveLength(1);

    await processRuntime(env);
    expect(env.state.height).toBe(2);
    expect(env.runtimeMempool?.runtimeTxs).toHaveLength(0);
  });

  test('8.1 storage commit classifies operationStillRunning errors as unknown without probing WAL post-failure', async () => {
    let walOpens = 0;
    const env = createEmptyEnv('audit-8-1-still-running');
    env.runtimeConfig = { ...env.runtimeConfig, storage: { enabled: true } };
    const api = createRuntimeStorageCommitApi({
      tryOpenStorageDb: async () => {
        const err = new Error('DEADLINE_EVAL_FAILED') as Error & { operationStillRunning?: boolean };
        err.operationStillRunning = true;
        throw err;
      },
      getStorageDb: () => { throw new Error('UNEXPECTED_GET_DB'); },
      tryOpenRuntimeWalDb: async () => {
        walOpens += 1;
        return false;
      },
      getRuntimeWalDb: () => { throw new Error('UNEXPECTED_GET_WAL'); },
      rotateStorageEpochDb: async () => false,
    });

    let caught: unknown;
    try {
      await api.saveEnvToDB(env, { runtimeTxs: [], entityInputs: [] }, [], new Map());
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(api.RuntimeFrameStorageError);
    expect((caught as { commitStatus?: string }).commitStatus).toBe('unknown');
    expect((caught as { operationStillRunning?: boolean }).operationStillRunning).toBe(true);
    // Opened once in prepareStorageFrameSave, never re-probed after operationStillRunning failure.
    expect(walOpens).toBe(1);
  });

  test('8.3 buildRuntimeRecording collapses a valid 2-slot watchtower snapshot pair cleanly', () => {
    const seed = 'audit-8-3-recording-seed';
    const env = createEmptyEnv(seed);
    const runtimeId = deriveSignerAddressSync(seed, '1').toLowerCase();
    registerSignerKey(env, runtimeId, deriveSignerKeySync(seed, '1'));
    const snapA = buildRuntimeRecoveryBundle(env, {
      signers: [{ index: 0, derivationIndex: 0, address: runtimeId, name: 'owner' }],
      createdAt: 1_000,
    });
    const snapB = buildRuntimeRecoveryBundle(env, {
      signers: [{ index: 0, derivationIndex: 0, address: runtimeId, name: 'owner' }],
      createdAt: 2_000,
    });
    const recording = buildRuntimeRecording([snapA, snapB], 3_000);
    expect(recording.bundles).toHaveLength(1);
    expect(recording.baseHeight).toBe(0);
    expect(recording.targetHeight).toBe(0);

    const envConflict = createEmptyEnv(seed);
    envConflict.state.timestamp = 999;
    registerSignerKey(envConflict, runtimeId, deriveSignerKeySync(seed, '1'));
    const conflicting: RuntimeRecoveryBundleV1 = buildRuntimeRecoveryBundle(envConflict, {
      signers: [{ index: 0, derivationIndex: 0, address: runtimeId, name: 'owner' }],
      createdAt: 2_000,
    });
    expect(() => buildRuntimeRecording([snapA, conflicting])).toThrow(
      'RECOVERY_CONFLICTING_SNAPSHOTS_AT_HEIGHT',
    );
  });

  test('9.4 buildCarriedBoardRegistry handles mixed-case stackKey, rejects duplicate entityId, and prunes orphan nodes', () => {
    const jurisdiction = {
      name: 'RegTest',
      address: 'rpc://reg-test',
      chainId: 31_337,
      depositoryAddress: addrHex(0x44),
      entityRegistryAddress: addrHex(0x55),
    };
    const stackKey = getCertifiedBoardStackKey(jurisdiction);
    const makeRecord = (idByte: number, epoch: number) => ({
      stackKey: stackKey.toUpperCase(),
      entityId: entityHex(idByte),
      boardHash: entityHex(0xa0 + idByte),
      boardEpoch: epoch,
      previousBoardHash: ethers.ZeroHash,
      previousBoardValidUntil: 0,
      previousBoardHash2: ethers.ZeroHash,
      previousBoardValidUntil2: 0,
      source: 'EntityRegistered' as const,
    });
    const built = buildCarriedBoardRegistry(jurisdiction, [makeRecord(1, 0), makeRecord(2, 0), makeRecord(3, 0)]);
    // 3 leaves + 2 internal branch nodes = exactly 5 reachable nodes (no intermediate orphans).
    expect(built.nodes.size).toBe(5);
    expect(() => buildCarriedBoardRegistry(jurisdiction, [makeRecord(1, 0), makeRecord(1, 1)])).toThrow(
      'PROVEN_VALUES_BOARD_ENTITY_DUPLICATE',
    );
  });

  test('10.1 consecutive WETH9 negative external-wallet deltas clamp to 0n without dropping baseline', () => {
    const owner = addrHex(0x31);
    const weth = addrHex(0x99);
    const state = makeEntityState(entityHex(0x01), owner);
    applySignerEntityExternalWalletSnapshot(state, {
      type: 'ExternalWalletSnapshot',
      data: {
        owner,
        nativeBalance: 100n,
        tokenBalances: [{ tokenAddress: weth, balance: 50n }],
        allowances: [],
      },
    }, 10);
    // First WETH9 withdrawal exceeds tracked balance -> clamps to 0n (baseline retained).
    applySignerEntityExternalWalletDelta(state, {
      type: 'ExternalWalletDelta',
      data: { owner, tokenAddress: weth, balanceDelta: -80n },
    }, 11);
    expect(state.externalWallet?.balances.get(owner)?.get(weth)?.balance).toBe(0n);
    // Second consecutive WETH9 withdrawal in the next block must not crash with BASELINE_MISSING.
    applySignerEntityExternalWalletDelta(state, {
      type: 'ExternalWalletDelta',
      data: { owner, tokenAddress: weth, balanceDelta: -20n },
    }, 12);
    expect(state.externalWallet?.balances.get(owner)?.get(weth)?.balance).toBe(0n);
  });

  test('C1 scrubRefusedSentBatch clears expired counterDispute from sentBatch before broadcast check', () => {
    const owner = addrHex(0x31);
    const peer = entityHex(0x02);
    const state = makeEntityState(entityHex(0x01), owner);
    state.timestamp = 200_000; // 200s
    state.accounts = new Map([[peer, {
      status: 'disputed',
      activeDispute: {
        disputeTimeout: 100, // expired at 100s < 200s
      },
    }]] as never) as unknown as EntityState['accounts'];
    const sentBatch = initJBatch().batch;
    sentBatch.counterDisputes.push({
      counterentity: peer,
      nonce: 2n,
      proposerIsLeft: true,
      proofbodyHash: entityHex(0xbb),
      proofbody: {} as never,
      sig: '0x',
      startedByLeft: false,
      cooperative: false,
    } as never);
    state.jBatchState = {
      ...initJBatch(),
      nonce: 1n,
      sentBatch: {
        nonce: 1n,
        batch: sentBatch,
        batchHash: entityHex(0xcc),
        submittedAt: 50_000,
        lastBroadcastAt: 50_000,
      },
    };
    const env = createEmptyEnv('audit-c1-scrub');
    expect(hasRefusedSentBatchOps(state, state.jBatchState)).toBe(true);
    const scrubbed = scrubRefusedSentBatch(env, state, state.jBatchState);
    expect(scrubbed).toBeGreaterThan(0);
    expect(state.jBatchState.sentBatch).toBeUndefined();
    expect(hasRefusedSentBatchOps(state, state.jBatchState)).toBe(false);
  });

  test('H5 assertAccountLendingCovenants rejects duplicate or out-of-range external subcontract deltaIndex', () => {
    const validEvaluator = addrHex(0x44);
    const oneDelta = new Map([[1, {}]]);
    expect(() => assertAccountLendingCovenants({
      deltas: oneDelta,
      subcontracts: new Map([['ext-dup', {
        transformerAddress: validEvaluator,
        encodedBatch: '0x',
        allowances: [
          { deltaIndex: 0, leftAllowance: 10n, rightAllowance: 10n },
          { deltaIndex: 0, leftAllowance: 5n, rightAllowance: 5n },
        ],
      }]]),
    } as never)).toThrow('ACCOUNT_SUBCONTRACT_ALLOWANCE_INDEX_INVALID');

    expect(() => assertAccountLendingCovenants({
      deltas: oneDelta,
      subcontracts: new Map([['ext-oob', {
        transformerAddress: validEvaluator,
        encodedBatch: '0x',
        allowances: [{ deltaIndex: 2, leftAllowance: 10n, rightAllowance: 10n }],
      }]]),
    } as never)).toThrow('ACCOUNT_SUBCONTRACT_ALLOWANCE_INDEX_INVALID');

    expect(() => assertAccountLendingCovenants({
      deltas: oneDelta,
      subcontracts: new Map([['ext-bad-addr', {
        transformerAddress: 'not-an-address',
        encodedBatch: '0x',
        allowances: [],
      }]]),
    } as never)).toThrow('ACCOUNT_SUBCONTRACT_ADDRESS_INVALID');
  });
});
