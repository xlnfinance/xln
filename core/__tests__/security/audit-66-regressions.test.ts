import { materializeEntityInfraContext } from '../../entity/consensus/proposal/infra-context';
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
import { markLocalJAuthorityRuntimeTx } from '../../jurisdiction/machine/registration-evidence';
import {
  applySignerEntityExternalWalletDelta,
  applySignerEntityExternalWalletSnapshot,
} from '../../entity/auth/signer-wallet';
import { createEmptyEnv, enqueueRuntimeInput, processRuntime } from '../../runtime';
import { applyRuntimeTx } from '../../runtime/tx/tx-handlers';
import { createCheckpointBarrierRuntimeTx } from '../../runtime/checkpoint/barrier';
import { prepareRuntimeFrameInput } from '../../runtime/frame/lifecycle/prepare';
import { createFrameExecutionState } from '../../runtime/frame/intake/execution-state';
import { restoreUndurableRuntimeInput } from '../../runtime/frame/intake/recovery';
import { buildStarterArguments } from '../../entity/tx/handlers/dispute/start-evidence';
import { buildAccountProofBodyFromJurisdictions } from '../../account/consensus/helpers';
import { getEntityConfigBoardHash } from '../../hanko/signing';
import { getJEventJurisdictionRef } from '../../jurisdiction/machine/event-observation';
import { recordValidatorJHistory } from '../../jurisdiction/machine/local-history';
import { readErc20TokenInfo } from '../../jurisdiction/adapter/rpc/rpc-reads';
import { createRuntimeStorageCommitApi } from '../../node/storage/commit/commit';
import { assertAccountLendingCovenants } from '../../protocol/dispute/lending-covenant';
import { hasRefusedSentBatchOps, scrubRefusedSentBatch } from '../../entity/tx/dispute-finalize-guards';
import { initJBatch } from '../../jurisdiction/machine/batch';
import { PersistentEntityAccountMap } from '../../entity/state/persistent-account-map';
import { computeEntityAccountValueHash } from '../../entity/consensus/state-root';
import { BookBranchMap } from '../../books/swap/book-overlay';
import { applyCommand, createBook, getBestAsk, getBestBid } from '../../books/swap/core';
import { PathFinder } from '../../pathfinding/pathfinding';
import type { AccountEdge, NetworkGraph } from '../../pathfinding/graph';
import { createDefaultDelta } from '../../account/state/delta';
import { requirePersistentAccountStateMap } from '../../account/state/persistent-state-map';
import { createSettlementWorkspaceHash } from '../../account/tx/handlers/settlement/transition';
import { validateProposalTransactions } from '../../account/consensus/proposal/transactions';
import { canAutoApproveWorkspace } from '../../entity/tx/handlers/payments/settle';
import { buildMppChallengeHeader, encodeMppJson, parseMppChallengeHeader } from '../../protocol/payments/mpp';
import { encodeOnionLayer } from '../../protocol/htlc/codec/onion';
import { committedAvailableOutboundCapacity, localAvailableOutboundCapacity } from '../../books/pay/outbound-capacity';
import { selectProposableEntityTxs } from '../../entity/consensus/proposal/policy';
import { runAccountAuthorityEntityStage } from '../../entity/consensus/account/execution-stage';
import { relayPreparedFrameIfReady } from '../../entity/consensus/proposal/start';
import {
  enqueueJHistoryRewindForReplicaKeys,
  enqueueJHistoryRewindForReplicaKeysWithSummary,
} from '../../jurisdiction/adapter/events/history-rewind';
import { auditWatcherCanonicalState } from '../../jurisdiction/adapter/rpc/watcher/rpc-watcher-canonical';
import { applyCrossJurisdictionFillProgress } from '../../extensions/cross-j';
import { handleRequestCrossJurisdictionClearEntityTx } from '../../entity/tx/handlers/cross-j/clear';
import {
  getTestAccountForWrite,
  jref,
  makeAccount,
  makeJurisdiction,
  makeState,
  putTestAccountPull,
} from '../helpers/cross-j';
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
    // One changed digit, and a text that is no hex any more: the person must read the same reason for both.
    const { ciphertext } = encrypted;
    for (const damaged of [`${ciphertext.slice(0, -1)}${ciphertext.endsWith('0') ? '1' : '0'}`, ciphertext.slice(1)]) {
      await expect(decryptRuntimeRecoveryBundle({ ...encrypted, ciphertext: damaged }, TEST_MNEMONIC))
        .rejects.toThrow('RECOVERY_BUNDLE_DAMAGED');
    }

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
        observedOnChain: true,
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

  test('BookBranchMap.keys() respects newest layer precedence across delete -> set -> delete chains', () => {
    const base = new Map<string, number>([['a', 1], ['b', 2]]);
    const layer1 = new BookBranchMap(base);
    layer1.delete('a');
    const layer2 = new BookBranchMap(layer1);
    layer2.set('a', 10);
    layer2.set('c', 3);
    const layer3 = new BookBranchMap(layer2);
    layer3.delete('a');
    layer3.delete('b');

    expect([...layer3.keys()]).toEqual(['c']);
    expect([...layer3.entries()]).toEqual([['c', 3]]);
  });

  test('PathFinder prunes dead-end 0-fee hub cliques via reverse reachability while preserving visited-set and fee-slack routes', () => {
    const graph: NetworkGraph = {
      nodes: new Set(),
      edges: new Map(),
      accountCapacities: new Map(),
    };
    const addNode = (_g: NetworkGraph, node: string): void => {
      graph.nodes.add(node);
    };
    const addEdge = (_g: NetworkGraph, edge: Omit<AccountEdge, 'disabled'>): void => {
      const list = graph.edges.get(edge.from) ?? [];
      list.push({ ...edge, disabled: false });
      graph.edges.set(edge.from, list);
    };
    const source = entityHex(0x01);
    const target = entityHex(0x02);
    const hubA = entityHex(0x10);
    const hubB = entityHex(0x11);
    const hubC = entityHex(0x12);
    const hubMid = entityHex(0x13);
    const hubExit = entityHex(0x14);
    for (const node of [source, target, hubA, hubB, hubC, hubMid, hubExit]) addNode(graph, node);

    // Dead-end 20-hub 0-fee clique attached to source: reverse BFS must prune it in 0 pops.
    const deadHubs = Array.from({ length: 20 }, (_, index) => entityHex(0x30 + index));
    for (const dead of deadHubs) {
      addNode(graph, dead);
      addEdge(graph, { from: source, to: dead, tokenId: 1, capacity: 1_000_000n, baseFee: 0n, feePPM: 0 });
    }
    for (const from of deadHubs) {
      for (const to of deadHubs) {
        if (from !== to) {
          addEdge(graph, { from, to, tokenId: 1, capacity: 1_000_000n, baseFee: 0n, feePPM: 0 });
        }
      }
    }

    // Two cheaper prefixes into hubMid fail downstream:
    // 1) source -> hubExit -> hubMid (0 fee) loops at hubExit when trying hubMid -> hubExit -> target.
    // 2) source -> hubA -> hubMid (1 base fee, tight capacity 100_010) lacks slack for hubExit's 1_000 ppm fee (100).
    // 3) source -> hubB -> hubC -> hubMid (5 base fee, high capacity 200_000) succeeds through hubMid -> hubExit -> target!
    addEdge(graph, { from: source, to: hubExit, tokenId: 1, capacity: 200_000n, baseFee: 0n, feePPM: 0 });
    addEdge(graph, { from: hubExit, to: hubMid, tokenId: 1, capacity: 200_000n, baseFee: 0n, feePPM: 0 });
    addEdge(graph, { from: source, to: hubA, tokenId: 1, capacity: 100_010n, baseFee: 0n, feePPM: 0 });
    addEdge(graph, { from: hubA, to: hubMid, tokenId: 1, capacity: 100_010n, baseFee: 1n, feePPM: 0 });
    addEdge(graph, { from: source, to: hubB, tokenId: 1, capacity: 200_000n, baseFee: 0n, feePPM: 0 });
    addEdge(graph, { from: hubB, to: hubC, tokenId: 1, capacity: 200_000n, baseFee: 2n, feePPM: 0 });
    addEdge(graph, { from: hubC, to: hubMid, tokenId: 1, capacity: 200_000n, baseFee: 3n, feePPM: 0 });
    addEdge(graph, { from: hubMid, to: hubExit, tokenId: 1, capacity: 200_000n, baseFee: 0n, feePPM: 0 });
    addEdge(graph, { from: hubExit, to: target, tokenId: 1, capacity: 200_000n, baseFee: 0n, feePPM: 1_000 });

    const finder = new PathFinder(graph);
    const routes = finder.findRoutes(source, target, 100_000n, 1, 10);
    expect(routes.some(route => route.path.join(',') === [source, hubB, hubC, hubMid, hubExit, target].join(','))).toBe(true);
  });

  test('canAutoApproveWorkspace blocks peer c2r that undercollateralizes resting local-maker swapOffer proceeds', () => {
    const left = entityHex(0x11);
    const right = entityHex(0x22);
    const account = makeAccount(left, right);
    account.state.deltas = requirePersistentAccountStateMap(account.state.deltas, 'deltas').updated(2, {
      ...createDefaultDelta(2),
      collateral: 100n,
      ondelta: 100n,
      offdelta: 0n,
      leftCreditLimit: 1_000n,
      rightCreditLimit: 1_000n,
    });
    account.state.swapOffers = requirePersistentAccountStateMap(account.state.swapOffers, 'swapOffers').updated('offer-1', {
      offerId: 'offer-1',
      giveTokenId: 1,
      giveTokenDecimals: 6,
      giveAmount: 80n,
      wantTokenId: 2,
      wantTokenDecimals: 6,
      wantAmount: 80n,
      maxFee: 0n,
      minNetReceive: 80n,
      priceTicks: 1_000_000n,
      makerIsLeft: false,
      createdHeight: 1,
    });

    const buildC2R = (amount: bigint) => {
      const base = {
        revision: 1,
        ops: [{ type: 'c2r' as const, tokenId: 2, amount }],
        lastModifiedByLeft: true,
        executorIsLeft: true,
        status: 'awaiting_counterparty' as const,
        createdAt: 1_000,
        lastUpdatedAt: 1_000,
      };
      return { ...base, workspaceHash: createSettlementWorkspaceHash(account.state, base) };
    };

    // Withdrawing 50n leaves only 50n collateral to cover 80n resting swap want proceeds -> must refuse auto-approve.
    expect(canAutoApproveWorkspace(buildC2R(50n), false, account)).toBe(false);
    // Withdrawing 20n keeps all 80n resting swap want proceeds collateral-backed -> safe to auto-approve.
    expect(canAutoApproveWorkspace(buildC2R(20n), false, account)).toBe(true);
  });

  test('2.3 getBestBid and getBestAsk skip suspended and inactive makers', () => {
    let book = createBook({ bucketWidthTicks: 10n, maxOrders: 100, stpPolicy: 1 });
    book = applyCommand(book, {
      kind: 0,
      orderId: 'ask-suspended',
      ownerId: entityHex(0x01),
      side: 1,
      tif: 0,
      postOnly: false,
      priceTicks: 100n,
      qtyLots: 10n,
    }).state;
    book = applyCommand(book, {
      kind: 0,
      orderId: 'ask-eligible',
      ownerId: entityHex(0x04),
      side: 1,
      tif: 0,
      postOnly: false,
      priceTicks: 115n,
      qtyLots: 10n,
    }).state;
    book = applyCommand(book, {
      kind: 0,
      orderId: 'bid-suspended',
      ownerId: entityHex(0x02),
      side: 0,
      tif: 0,
      postOnly: false,
      priceTicks: 95n,
      qtyLots: 10n,
    }).state;
    book = applyCommand(book, {
      kind: 0,
      orderId: 'bid-eligible',
      ownerId: entityHex(0x03),
      side: 0,
      tif: 0,
      postOnly: false,
      priceTicks: 80n,
      qtyLots: 10n,
    }).state;

    expect(getBestBid(book)).toBe(95n);
    expect(getBestBid(book, { suspendedOrderIds: new Set(['bid-suspended']) })).toBe(80n);
    expect(getBestAsk(book)).toBe(100n);
    expect(
      getBestAsk(book, {
        makerDisposition: maker => (maker.orderId === 'ask-suspended' ? 'cancel' : 'eligible'),
      }),
    ).toBe(115n);
  });

  test('MPP challenge parser normalizes mixed-case standard auth-params, rejects duplicate extension keys, and onion codec enforces canonical 32-byte nextHop', () => {
    const req = encodeMppJson({ amount: '10', currency: 'USD' });
    const parsed = parseMppChallengeHeader(
      `Payment ID="chal-1", Realm="api.example.com", Method="evm", Intent="charge", Request="${req}", X-Custom="ok"`,
    );
    expect(parsed.id).toBe('chal-1');
    expect(parsed.realm).toBe('api.example.com');
    expect(parsed.extensions).toEqual({ 'X-Custom': 'ok' });

    expect(() =>
      buildMppChallengeHeader({
        ...parsed,
        extensions: { 'x-tier': 'a', 'X-Tier': 'b' },
      }),
    ).toThrow('MPP_CHALLENGE_EXTENSION_DUPLICATE');

    expect(() =>
      encodeOnionLayer({
        nextHop: 'not-a-bytes32-entity-id',
        forwardAmount: '100',
        innerEnvelope: { version: 'xln-htlc-mr-v1', ciphertext: 'AAAA' },
      }),
    ).toThrow('HTLC_ONION_NEXT_HOP_INVALID');

    expect(() =>
      encodeOnionLayer({
        finalRecipient: true,
        secret: entityHex(0x77),
        description: 'x'.repeat(257),
      }),
    ).toThrow('HTLC_ONION_DESCRIPTION_TOO_LONG');
  });

  test('validateProposalTransactions evicts stale settle_transition(clear) instead of halting Account proposal generation', async () => {
    const left = entityHex(0x11);
    const right = entityHex(0x22);
    const account = makeAccount(left, right);
    const base = {
      revision: 1,
      ops: [{ type: 'r2r' as const, tokenId: 1, amount: 5n }],
      lastModifiedByLeft: true,
      executorIsLeft: true,
      status: 'awaiting_counterparty' as const,
      createdAt: 1_000,
      lastUpdatedAt: 1_000,
      settlementHash: entityHex(0x99),
    };
    const workspaceHash = createSettlementWorkspaceHash(account.state, base);
    account.state.settlementWorkspace = { ...base, workspaceHash };
    const clearTx = {
      type: 'settle_transition' as const,
      data: { kind: 'clear' as const, revision: 1, workspaceHash },
    };

    const outcome = await validateProposalTransactions({
      consensusContext: { jurisdictions: { jReplicas: new Map() } } as never,
      account,
      proposalWindow: [clearTx],
      frameTimestamp: 2_000,
      frameJHeight: 0,
    });
    expect(outcome.validTxs).toHaveLength(0);
    expect(outcome.txsToRemove).toHaveLength(1);
    expect(outcome.droppedTransactions[0]?.disposition).toBe('removed');
  });

  test('RC2 PathFinder does not let 64 under-slack cheap prefixes starve the feasible 65th route', () => {
    const graph: NetworkGraph = { nodes: new Set(), edges: new Map(), accountCapacities: new Map() };
    const addEdge = (edge: Omit<AccountEdge, 'disabled'>) => {
      graph.nodes.add(edge.from);
      graph.nodes.add(edge.to);
      const list = graph.edges.get(edge.from) ?? [];
      list.push({ ...edge, disabled: false });
      graph.edges.set(edge.from, list);
    };
    const source = entityHex(0x01);
    const target = entityHex(0x02);
    const hub = entityHex(0x99);
    for (let i = 0; i < 64; i += 1) {
      const c = entityHex(0x40 + i);
      addEdge({ from: source, to: c, tokenId: 1, capacity: 100n, baseFee: 0n, feePPM: 0 });
      addEdge({ from: c, to: hub, tokenId: 1, capacity: 100n, baseFee: 1n, feePPM: 0 });
    }
    const detour = entityHex(0x88);
    addEdge({ from: source, to: detour, tokenId: 1, capacity: 500n, baseFee: 0n, feePPM: 0 });
    addEdge({ from: detour, to: hub, tokenId: 1, capacity: 500n, baseFee: 10n, feePPM: 0 });
    addEdge({ from: hub, to: target, tokenId: 1, capacity: 500n, baseFee: 5n, feePPM: 0 });

    const routes = new PathFinder(graph).findRoutes(source, target, 100n, 1, 5);
    expect(routes.some(r => r.path.join(',') === [source, detour, hub, target].join(','))).toBe(true);
  });

  test('RC2 checkpointBarrier waits for earlier queued runtimeTxs before executing solo', async () => {
    const env = createEmptyEnv('rc2-barrier-fifo');
    env.runtimeConfig = { ...env.runtimeConfig, storage: { enabled: false } };
    env.quietRuntimeLogs = true;
    env.scenarioMode = true;
    const seed = 'rc2-barrier-fifo-seed';
    const signerId = deriveSignerAddressSync(seed, '1').toLowerCase();
    registerSignerKey(seed, signerId, deriveSignerKeySync(seed, '1'));
    const dep = '0x0000000000000000000000000000000000000001';
    env.state.jReplicas.set('test-j', {
      name: 'test-j',
      chainId: 31337,
      contracts: { depository: dep },
      lastBlockNumber: 0,
    } as never);
    enqueueRuntimeInput(env, {
      runtimeTxs: [
        markLocalJAuthorityRuntimeTx({
          type: 'advanceJWatcherCursor',
          data: {
            depositoryAddress: dep,
            chainId: 31337,
            blockNumber: 1,
          },
        }),
        createCheckpointBarrierRuntimeTx(),
        createCheckpointBarrierRuntimeTx(),
      ],
      entityInputs: [],
    });
    // Run frame 1: must execute the earlier tx and keep both barriers queued.
    await processRuntime(env);
    expect(env.state.height).toBe(1);
    expect(env.runtimeMempool?.runtimeTxs).toHaveLength(2);
    expect(env.runtimeMempool?.runtimeTxs.every(tx => tx.type === 'checkpointBarrier')).toBe(true);

    // Run frame 2: first barrier executes solo.
    await processRuntime(env);
    expect(env.state.height).toBe(2);
    expect(env.runtimeMempool?.runtimeTxs).toHaveLength(1);

    // Run frame 3: second barrier executes solo.
    await processRuntime(env);
    expect(env.state.height).toBe(3);
    expect(env.runtimeMempool?.runtimeTxs).toHaveLength(0);
  });

  test('disputeStart binds no counter arguments to a proposal it cannot rebuild', async () => {
    const left = entityHex(0x11);
    const right = entityHex(0x22);
    const signerId = addrHex(0x01);
    const state = makeEntityState(left, signerId);
    const baseAccount = makeAccount(left, right);
    const withPending = makeAccount(left, right);
    withPending.pendingFrame = {
      height: 9,
      timestamp: 100_000,
      prevFrameHash: ethers.ZeroHash,
      stateHash: entityHex(0x99),
      accountTxs: [],
    } as never;
    withPending.pendingAccountInput = {
      proposal: {
        disputeHanko: {
          proofNonce: 9,
          proposerIsLeft: true,
          proofBodyHash: entityHex(0x88),
        },
      },
    } as never;
    const env = createEmptyEnv('rc3-dispute-purity');
    env.state.jReplicas.set('rc3-dispute-j', {
      name: 'rc3-dispute-j',
      chainId: baseAccount.state.domain.chainId,
      contracts: {
        depository: baseAccount.state.domain.depositoryAddress,
        entityRegistry: addrHex(0xe3),
        account: addrHex(0xac),
        court: addrHex(0xc3),
        hankoVerifier: addrHex(0xb3),
        clauseEvaluator: addrHex(0xce),
      },
      lastBlockNumber: 1,
    } as never);
    const realProofBodyHash = buildAccountProofBodyFromJurisdictions(env.state, baseAccount).proofBodyHash;
    const initial = { signedNonce: 8, proposerIsLeft: false, proofBodyHash: realProofBodyHash };
    const cleanArgs = await buildStarterArguments(state, baseAccount, right, initial, undefined, env);
    const pendingArgs = await buildStarterArguments(state, withPending, right, initial, undefined, env);
    expect(pendingArgs).toEqual(cleanArgs);
    expect(pendingArgs.starterCounterArguments).toBe('0x');
    expect(pendingArgs.starterCounterProofbodyHash).toBe(ethers.ZeroHash);
  });

  test('RC3 rewindJHistory fails closed on conflicting signed jPrefixRound and preserves non-conflicting own attestation', async () => {
    const env = createEmptyEnv('rc3-jprefix-rewind');
    env.runtimeConfig = { ...env.runtimeConfig, storage: { enabled: false } };
    const seed = 'rc3-jprefix-rewind-seed';
    const signerId = deriveSignerAddressSync(seed, '1').toLowerCase();
    const peerSigner = deriveSignerAddressSync(seed, '2').toLowerCase();
    const entityId = entityHex(0x31);
    const jurisdiction = {
      name: 'rc3-j',
      chainId: 31337,
      depositoryAddress: addrHex(0xd1),
      entityRegistryAddress: addrHex(0xe1),
      courtAddress: addrHex(0xc1),
      clauseEvaluatorAddress: addrHex(0xa1),
      hankoVerifierAddress: addrHex(0xb1),
    };
    const state = {
      ...makeEntityState(entityId, signerId),
      config: {
        mode: 'proposer-based' as const,
        threshold: 2n,
        validators: [signerId, peerSigner],
        shares: { [signerId]: 1n, [peerSigner]: 1n },
        jurisdiction,
      },
    };
    const jurisdictionRef = getJEventJurisdictionRef(jurisdiction);
    const blockHash = (h: number) => ethers.keccak256(ethers.toUtf8Bytes(`rc3-block-${h}`));
    const jHistory = recordValidatorJHistory(undefined, {
      jurisdictionRef,
      scannedThroughHeight: 12,
      tipBlockHash: blockHash(12),
      headers: [10, 11, 12].map(jHeight => ({ jHeight, jBlockHash: blockHash(jHeight) })),
      blocks: [],
    });
    const ownAtt = {
      jurisdictionRef,
      baseHeight: 0,
      scannedThroughHeight: 10,
      tipBlockHash: blockHash(10),
      eventHistoryRoot: ethers.ZeroHash,
      rangeHash: ethers.ZeroHash,
      blocks: [],
      headers: [],
      signerId,
      signature: '0x01',
    };
    const peerAtt = { ...ownAtt, scannedThroughHeight: 12, tipBlockHash: blockHash(12), signerId: peerSigner, signature: '0x02' };
    const replica = {
      entityId,
      signerId,
      entityEncPubKey: '',
      state,
      mempool: [],
      isProposer: true,
      jHistory,
      jPrefixRound: {
        targetEntityHeight: 1,
        parentFrameHash: 'genesis',
        jurisdictionRef,
        baseHeight: 0,
        attestations: new Map([[signerId, ownAtt], [peerSigner, peerAtt]]),
        certificate: { selected: { scannedThroughHeight: 12 } },
      },
    };
    env.state.eReplicas.set(`${entityId}:${signerId}`, replica as never);

    await expect(applyRuntimeTx(env, markLocalJAuthorityRuntimeTx({
      type: 'rewindJHistory',
      data: {
        entityId,
        signerId,
        jurisdictionRef,
        conflictingHeight: 10,
        conflictingBlockHash: entityHex(0xfe),
      },
    }))).rejects.toThrow('J_HISTORY_SIGNED_PREFIX_REORG');
    expect(replica.jPrefixRound?.attestations.has(signerId)).toBe(true);
    expect(replica.jHistory?.scannedThroughHeight).toBe(12);

    await applyRuntimeTx(env, markLocalJAuthorityRuntimeTx({
      type: 'rewindJHistory',
      data: {
        entityId,
        signerId,
        jurisdictionRef,
        conflictingHeight: 11,
        conflictingBlockHash: entityHex(0xff),
      },
    }));
    expect(replica.jPrefixRound?.attestations.has(signerId)).toBe(true);
    expect(replica.jPrefixRound?.attestations.has(peerSigner)).toBe(false);
    expect(replica.jPrefixRound?.certificate).toBeUndefined();
  });

  test('RC3 authenticated token registry pins ERC-20 metadata eth_call to EIP-1898 blockHash', async () => {
    const tokenAddr = addrHex(0x77);
    const blockHash = entityHex(0xab);
    const seenTags: unknown[] = [];
    const iface = new ethers.Interface([
      'function symbol() view returns (string)',
      'function name() view returns (string)',
      'function decimals() view returns (uint8)',
    ]);
    const sendRpc = async (method: string, params: unknown[]) => {
      if (method !== 'eth_call') throw new Error(`unexpected rpc ${method}`);
      seenTags.push(params[1]);
      const data = String((params[0] as { data?: string }).data ?? '');
      if (data === iface.encodeFunctionData('symbol')) return iface.encodeFunctionResult('symbol', ['USDC']);
      if (data === iface.encodeFunctionData('name')) return iface.encodeFunctionResult('name', ['USD Coin']);
      if (data === iface.encodeFunctionData('decimals')) return iface.encodeFunctionResult('decimals', [6]);
      throw new Error(`unexpected call data ${data}`);
    };
    const info = await readErc20TokenInfo({} as never, 1, tokenAddr, 0n, { sendRpc, blockHash });
    expect(info.decimals).toBe(6);
    expect(seenTags).toEqual([{ blockHash }, { blockHash }, { blockHash }]);

    const failingSendRpc = async (method: string, params: unknown[]) => {
      if (method !== 'eth_call') throw new Error(`unexpected rpc ${method}`);
      const data = String((params[0] as { data?: string }).data ?? '');
      if (data === iface.encodeFunctionData('decimals')) throw new Error('block not found');
      return iface.encodeFunctionResult(data === iface.encodeFunctionData('symbol') ? 'symbol' : 'name', ['X']);
    };
    await expect(
      readErc20TokenInfo({} as never, 1, tokenAddr, 0n, { sendRpc: failingSendRpc, blockHash }),
    ).rejects.toThrow('TOKEN_METADATA_UNAVAILABLE');
  });

  test('RC4: PathFinder reverse pruning checks outgoing capacity before forwarding fee', () => {
    const s = entityHex(0x01);
    const a = entityHex(0x02);
    const b = entityHex(0x03);
    const t = entityHex(0x04);
    const mkEdge = (from: string, to: string, capacity: bigint, baseFee: bigint): AccountEdge => ({
      from, to, tokenId: 1, capacity, baseFee, feePPM: 0, disabled: false,
    });
    const graph: NetworkGraph = {
      nodes: new Set([s, a, b, t]),
      edges: new Map([
        [s, [mkEdge(s, a, 200n, 0n)]],
        [a, [mkEdge(a, b, 100n, 1n)]],
        [b, [mkEdge(b, t, 100n, 0n)]],
      ]),
      accountCapacities: new Map(),
    };
    const routes = new PathFinder(graph).findRoutes(s, t, 100n, 1);
    expect(routes).toHaveLength(1);
    expect(routes[0]!.path).toEqual([s, a, b, t]);
    expect(routes[0]!.totalAmount).toBe(101n);
    expect(routes[0]!.totalFee).toBe(1n);
  });

  test('RC4: outbound capacity matches committed lock by hashlock without double-deducting paybook entry', () => {
    const selfId = entityHex(0x11);
    const peerId = entityHex(0x22);
    const hashlock = entityHex(0xaa);
    const account = makeAccount(selfId, peerId);
    const delta = createDefaultDelta(1);
    delta.offdelta = 0n;
    delta.rightCreditLimit = 100n;
    delta.leftCreditLimit = 100n;
    delta.leftHold = 40n;
    account.state.deltas = requirePersistentAccountStateMap(account.state.deltas, 'deltas').updated(1, delta);
    account.state.locks = requirePersistentAccountStateMap(account.state.locks, 'locks').updated('different-map-key', {
      lockId: 'different-map-key',
      hashlock,
      timelock: 100_000n,
      revealBeforeHeight: 50,
      amount: 40n,
      tokenId: 1,
      senderIsLeft: true,
      createdHeight: 1,
      createdTimestamp: 1_000,
    });
    const state = makeEntityState(selfId, addrHex(0x01));
    state.accounts = PersistentEntityAccountMap.fromEntries([[peerId, account]], selfId, computeEntityAccountValueHash);
    state.paybook.entries.set(hashlock, {
      hashlock,
      tokenId: 1,
      amount: 40n,
      senderLockAmount: 40n,
      originated: true,
      outboundEntity: peerId,
      outboundSettled: false,
      createdAt: 1_000,
    } as never);
    expect(committedAvailableOutboundCapacity(state, peerId, 1)).toBe(60n);
    expect(localAvailableOutboundCapacity(state, peerId, 1)).toBe(60n);
  });

  test('HTLC proposal selection asks no live profile, because a replay has none', async () => {
    const hop1 = entityHex(0x22);
    const hop2 = entityHex(0x33);
    const target = entityHex(0x44);
    const signerId = addrHex(0x01);
    const env = createEmptyEnv(TEST_MNEMONIC);
    const draftState = makeEntityState(entityHex(0x11), signerId);
    const selfId = await getEntityConfigBoardHash(env, draftState.config);
    const account = makeAccount(selfId, hop1);
    const delta = createDefaultDelta(1);
    delta.leftCreditLimit = 1_000n;
    delta.rightCreditLimit = 1_000n;
    account.state.deltas = requirePersistentAccountStateMap(account.state.deltas, 'deltas').updated(1, delta);
    const state = makeEntityState(selfId, signerId);
    state.accounts = PersistentEntityAccountMap.fromEntries([[hop1, account]], selfId, computeEntityAccountValueHash);
    const profiles = new Map<string, never>();
    let calls = 0;
    env.gossip = {
      profiles,
      getProfile(id: string) {
        calls += 1;
        return this.profiles.get(id);
      },
    } as never;
    const mempool = [{
      type: 'htlcPayment' as const,
      data: {
        amount: 50n,
        maxSenderDebit: 60n,
        tokenId: 1,
        route: [selfId, hop1, hop2, target],
        targetEntityId: target,
      },
    }];
    const selected = await selectProposableEntityTxs(env, state, mempool as never);
    expect(calls).toBe(0);
    expect(selected.txs.length).toBe(1);
  });

  test('HTLC preparation keeps the receiver of the gossip methods', async () => {
    const signerId = addrHex(0x01);
    const env = createEmptyEnv(TEST_MNEMONIC);
    const state = makeEntityState(entityHex(0x11), signerId);
    const hop = entityHex(0x22);
    const asked: string[] = [];
    env.gossip = {
      profiles: new Map<string, never>(),
      getProfiles() {
        asked.push('all');
        return [...this.profiles.values()];
      },
      getProfile(id: string) {
        asked.push(id);
        return this.profiles.get(id);
      },
    } as never;
    const payment = (route: string[]) => ({
      type: 'htlcPayment' as const,
      data: { amount: 50n, maxSenderDebit: 60n, tokenId: 1, route, targetEntityId: hop, deliveryMode: 'instant' as const },
    });
    for (const route of [[], [state.entityId, hop]]) await expect(materializeEntityInfraContext(
      env, { entityId: state.entityId, signerId, state } as never, [payment(route)] as never, { usePersistedReplayContext: false },
    )).rejects.toThrow('ENTITY_INFRA_LIVENESS_OBSERVER_UNAVAILABLE');
    expect(asked).toContain('all');
    expect(asked).toContain(hop);
  });

  test('RC4: history rewind evicts conflicting queued observeJRange for carried replica', () => {
    const env = createEmptyEnv(TEST_MNEMONIC);
    const entityId = entityHex(0x51);
    const signerId = addrHex(0x52);
    const replicaKey = `${entityId}:${signerId}`;
    const state = makeEntityState(entityId, signerId);
    const jurisdictionRef = getJEventJurisdictionRef(state.config.jurisdiction!);
    state.lastFinalizedJHeight = 100;
    state.lastFinalizedJBlockHash = entityHex(0x10);
    state.jEventHistoryRoot = entityHex(0x20);
    state.jHistoryFinality = {
      jurisdictionRef,
      finalizedThroughHeight: 100,
      tipBlockHash: entityHex(0x10),
      eventHistoryRoot: entityHex(0x20),
    };
    const replica = {
      entityId,
      signerId,
      state,
      mempool: [],
      isProposer: true,
      jHistory: {
        jurisdictionRef,
        scannedThroughHeight: 100,
        scannedThroughBlockHash: entityHex(0x10),
        blocks: new Map(),
      },
    };
    env.state.eReplicas.set(replicaKey, replica as never);
    env.infrastructure = {
      ...env.infrastructure,
      carriedJScanTips: new Map([[replicaKey, { height: 110, blockHash: entityHex(0x11) }]]),
    } as never;
    env.runtimeMempool.runtimeTxs = [
      markLocalJAuthorityRuntimeTx({
        type: 'observeJRange',
        data: {
          entityId,
          signerId,
          jurisdictionRef,
          fromHeight: 101,
          scannedThroughHeight: 108,
          scannedThroughBlockHash: entityHex(0x12),
          events: [],
        } as never,
      }),
    ];
    enqueueJHistoryRewindForReplicaKeys(env, 105, entityHex(0x13), [replicaKey]);
    expect(env.runtimeMempool.runtimeTxs).toEqual([]);
  });

  test('RC4: a cross-j fill step must grow both traded totals inside the order', () => {
    const route = {
      orderId: 'order-rc4',
      source: { jurisdiction: 'stack:31337:0x1111111111111111111111111111111111111111', tokenId: 1, amount: 1_000n },
      target: { jurisdiction: 'stack:31338:0x2222222222222222222222222222222222222222', tokenId: 1, amount: 1_000n },
      fillSeq: 1,
      cumulativeFillRatio: 1,
      executionSourceAmount: 10n,
      executionTargetAmount: 10n,
    } as never;
    const step = (fillSeq: number, cumulativeExecutionSourceAmount: bigint, cumulativeExecutionTargetAmount: bigint) =>
      applyCrossJurisdictionFillProgress(route, { fillSeq, cumulativeExecutionSourceAmount, cumulativeExecutionTargetAmount }, 1);
    expect(step(2, 10n, 20n)).toBeUndefined();
    expect(step(2, 20n, 10n)).toBeUndefined();
    expect(step(2, 1_001n, 20n)).toBeUndefined();
    expect(step(1, 20n, 20n)).toBeUndefined();
    expect(step(2, 11n, 11n)?.executionTargetAmount).toBe(11n);
    // A later step carries the totals of every step before it.
    expect(step(5, 20n, 20n)).toMatchObject({ fillSeq: 5, executionSourceAmount: 20n });
  });

  test('a solo checkpoint consumes only the first occurrence of a reused barrier', async () => {
    const env = createEmptyEnv(TEST_MNEMONIC);
    const barrier = createCheckpointBarrierRuntimeTx();
    const tx = { type: 'noop', data: {} } as never;
    const input = { runtimeTxs: [barrier], entityInputs: [] };
    const mempool = { runtimeTxs: [barrier, tx, barrier], entityInputs: [], queuedAt: 1_000 };
    const profile = {
      metrics: { runtimeTxs: 0, entityInputs: 0, entityTxs: 0, jInputs: 0 },
      mark: () => {},
    } as never;
    await prepareRuntimeFrameInput(env, {} as never, input, mempool, 1_000, createFrameExecutionState(), profile);
    expect(mempool.runtimeTxs).toEqual([tx, barrier]);
    expect(mempool.queuedAt).toBe(1_000);
  });

  test('RC9: prepareRuntimeFrameInput evicts purged observeJRange and preserves concurrent entity/j arrivals', async () => {
    const env = createEmptyEnv(TEST_MNEMONIC);
    const jurisdiction = {
      chainId: 31337,
      depositoryAddress: addrHex(0x95),
      entityRegistryAddress: addrHex(0x96),
      name: 'anvil',
    };
    const jurisdictionRef = getJEventJurisdictionRef(jurisdiction);
    const txSelected = { type: 'noop', data: {} } as never;
    const obsA = markLocalJAuthorityRuntimeTx({
      type: 'observeJRange',
      data: {
        entityId: entityHex(0x91),
        signerId: addrHex(0x92),
        jurisdictionRef,
        baseHeight: 0,
        scannedThroughHeight: 5,
        headers: [],
        blocks: [],
      },
    } as never);
    const barrier = createCheckpointBarrierRuntimeTx();
    const eSelected = { entityId: entityHex(0x91), signerId: addrHex(0x92), entityTxs: [] } as never;
    const eConcurrent = { entityId: entityHex(0x93), signerId: addrHex(0x94), entityTxs: [] } as never;
    const jSelected = { kind: 'j' } as never;
    const jConcurrent = { kind: 'j2' } as never;
    const mempool = {
      runtimeTxs: [txSelected, obsA, barrier],
      entityInputs: [eSelected, eConcurrent],
      jInputs: [jSelected, jConcurrent],
      queuedAt: 1_000,
    };
    env.runtimeMempool = mempool;
    env.state.eReplicas.set(`${entityHex(0x91)}:${addrHex(0x92)}`, {
      entityId: entityHex(0x91),
      signerId: addrHex(0x92),
      state: {
        entityId: entityHex(0x91),
        height: 1,
        lastFinalizedJHeight: 0,
        config: {
          jurisdiction,
          validators: [addrHex(0x92)],
          shares: { [addrHex(0x92)]: 1n },
          threshold: 1n,
        },
      },
      mempool: [],
    } as never);
    const input = { runtimeTxs: [txSelected], entityInputs: [eSelected], jInputs: [jSelected] };
    // Simulate reorg purge after selection while a stale reference remains queued ahead of barrier.
    enqueueJHistoryRewindForReplicaKeys(env, 4, entityHex(0x97), [`${entityHex(0x91)}:${addrHex(0x92)}`]);
    mempool.runtimeTxs.splice(1, 0, obsA);
    const profile = { metrics: { runtimeTxs: 0, entityInputs: 0, entityTxs: 0, jInputs: 0 }, mark: () => {} } as never;
    await prepareRuntimeFrameInput(env, { maxEntityTxsPerFrame: 0, maxEntityInputsPerFrame: 0 } as never, input, mempool, 1_000, createFrameExecutionState(), profile);
    expect(mempool.runtimeTxs).toEqual([barrier]);
    expect(mempool.entityInputs).toEqual([eConcurrent]);
    expect(mempool.jInputs).toEqual([jConcurrent]);
  });

  test('RC5: prepareRuntimeFrameInput drains only included runtimeTxs when a checkpointBarrier arrives mid-frame', async () => {
    const env = createEmptyEnv(TEST_MNEMONIC);
    const txA = { type: 'noop', data: {} } as never;
    const barrier = createCheckpointBarrierRuntimeTx();
    const input = { runtimeTxs: [txA], entityInputs: [] };
    const mempool = { runtimeTxs: [txA, barrier], entityInputs: [] };
    const frame = createFrameExecutionState();
    const profile = {
      metrics: { runtimeTxs: 0, entityInputs: 0, entityTxs: 0, jInputs: 0 },
      mark: () => {},
    } as never;
    await prepareRuntimeFrameInput(env, { maxEntityTxsPerFrame: 0, maxEntityInputsPerFrame: 0 } as never, input, mempool, 1_000, frame, profile);
    expect(mempool.runtimeTxs).toEqual([barrier]);
    expect(frame.inputDrained).toBe(true);

    const liveEnv = createEmptyEnv(TEST_MNEMONIC);
    frame.transaction = {
      liveEnv,
      frameMempool: mempool,
      liveFrameEventBaseLength: 0,
      published: false,
    };
    await restoreUndurableRuntimeInput({
      frame,
      liveEnv,
      attemptedEnv: env,
      runtimeInput: input,
      mempoolQueuedAt: 1_000,
      frameTimestampBeforeTick: 1_000,
      discardMalformedRemoteInput: () => null,
      discardedError: error => error,
    }, new Error('transient commit failure'));
    expect(liveEnv.runtimeMempool?.runtimeTxs).toEqual([txA, barrier]);
  });

  test('RC5: PathFinder binary min-heap handles wide equal-cost fan-in rapidly', () => {
    const source = entityHex(0x01);
    const target = entityHex(0x99);
    const edges = new Map<string, AccountEdge[]>();
    const nodes = new Set<string>([source, target]);
    const sourceEdges: AccountEdge[] = [];
    for (let i = 1; i <= 2_000; i += 1) {
      const hub = `0x${i.toString(16).padStart(64, '0')}`;
      nodes.add(hub);
      sourceEdges.push({ from: source, to: hub, tokenId: 1, capacity: 1_000n, baseFee: 0n, feePPM: 0, disabled: false });
      edges.set(hub, [{ from: hub, to: target, tokenId: 1, capacity: 1_000n, baseFee: 0n, feePPM: 0, disabled: false }]);
    }
    edges.set(source, sourceEdges);
    const graph: NetworkGraph = { nodes, edges, accountCapacities: new Map() };
    const started = performance.now();
    const routes = new PathFinder(graph).findRoutes(source, target, 100n, 1, 1);
    expect(routes).toHaveLength(1);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  test('RC6: PathFinder reverse-search exhaustion preserves reachable route via frontierFloor', () => {
    const source = entityHex(0x01);
    const mid = entityHex(0x7e);
    const target = entityHex(0x99);
    const edges = new Map<string, AccountEdge[]>();
    const nodes = new Set<string>([source, mid, target]);
    for (let i = 1; i <= 16_400; i += 1) {
      const leaf = `0x${(0x10000 + i).toString(16).padStart(64, '0')}`;
      nodes.add(leaf);
      edges.set(leaf, [{ from: leaf, to: target, tokenId: 1, capacity: 1_000n, baseFee: 0n, feePPM: 0, disabled: false }]);
    }
    edges.set(source, [{ from: source, to: mid, tokenId: 1, capacity: 1_000n, baseFee: 0n, feePPM: 0, disabled: false }]);
    edges.set(mid, [{ from: mid, to: target, tokenId: 1, capacity: 1_000n, baseFee: 0n, feePPM: 0, disabled: false }]);
    const graph: NetworkGraph = { nodes, edges, accountCapacities: new Map() };
    const routes = new PathFinder(graph).findRoutes(source, target, 100n, 1, 1);
    expect(routes).toHaveLength(1);
    expect(routes[0]?.path).toEqual([source, mid, target]);
  });

  test('RC6: enqueueJHistoryRewindForReplicaKeys purges queued observeJRange even without carriedJScanTips', () => {
    const env = createEmptyEnv(TEST_MNEMONIC);
    const entityId = entityHex(0x55);
    const signerId = addrHex(0x66);
    const replicaKey = `${entityId}:${signerId}`;
    const state = makeEntityState(entityId, signerId);
    const jurisdictionRef = getJEventJurisdictionRef(state.config.jurisdiction!);
    state.lastFinalizedJHeight = 10;
    state.lastFinalizedJBlockHash = entityHex(0x10);
    state.jEventHistoryRoot = entityHex(0x20);
    state.jHistoryFinality = {
      jurisdictionRef,
      finalizedThroughHeight: 10,
      tipBlockHash: entityHex(0x10),
      eventHistoryRoot: entityHex(0x20),
    };
    env.state.eReplicas.set(replicaKey, {
      entityId,
      signerId,
      state,
      jHistory: {
        jurisdictionRef,
        scannedThroughHeight: 10,
        scannedThroughBlockHash: entityHex(0x10),
        blocks: new Map(),
      },
      mempool: [],
    } as never);
    env.runtimeMempool.runtimeTxs.push({
      type: 'observeJRange',
      data: { entityId, signerId, jurisdictionRef, fromHeight: 11, scannedThroughHeight: 13 },
    } as never);
    // carriedJScanTips intentionally absent (e.g. cleared by a previous shallower rewind).
    enqueueJHistoryRewindForReplicaKeys(env, 12, entityHex(0x12), [replicaKey]);
    expect(env.runtimeMempool.runtimeTxs).toEqual([]);
  });

  test('RC6: rewindJHistoryRuntimeTx fail-closes when conflictingHeight <= ownAttestation.baseHeight', () => {
    const entityId = entityHex(0x41);
    const signerId = addrHex(0x42);
    const jurisdiction = {
      chainId: 31337,
      depositoryAddress: addrHex(0x43),
      entityRegistryAddress: addrHex(0x44),
      name: 'anvil',
    };
    const jurisdictionRef = getJEventJurisdictionRef(jurisdiction);
    const env = createEmptyEnv(TEST_MNEMONIC);
    env.state.eReplicas.set(`${entityId}:${signerId}`, {
      entityId,
      signerId,
      state: {
        entityId,
        height: 5,
        lastFinalizedJHeight: 0,
        config: { jurisdiction, validators: [signerId], shares: { [signerId]: 1n }, threshold: 1n },
      },
      jHistory: {
        jurisdictionRef,
        scannedThroughHeight: 80,
        tipBlockHash: entityHex(0x80),
        blockHashes: new Map([[40, entityHex(0x40)], [80, entityHex(0x80)]]),
      },
      jPrefixRound: {
        targetEntityHeight: 6,
        parentFrameHash: entityHex(0x05),
        jurisdictionRef,
        baseHeight: 40,
        attestations: new Map([[signerId, {
          signerId,
          targetEntityHeight: 6,
          parentFrameHash: entityHex(0x05),
          jurisdictionRef,
          baseHeight: 40,
          scannedThroughHeight: 80,
          headers: [],
        }]]),
      },
      mempool: [],
    } as never);
    expect(() => applyRuntimeTx(env, markLocalJAuthorityRuntimeTx({
      type: 'rewindJHistory',
      data: {
        entityId,
        signerId,
        jurisdictionRef,
        conflictingHeight: 40,
        conflictingBlockHash: entityHex(0x99),
      },
    }))).toThrow('J_HISTORY_SIGNED_PREFIX_REORG');
  });

  test('RC7: prepareRuntimeFrameInput purges reorg-cancelled observeJRange and drains by identity', async () => {
    const entityId = entityHex(0x51);
    const signerId = addrHex(0x52);
    const jurisdiction = {
      chainId: 31337,
      depositoryAddress: addrHex(0x53),
      entityRegistryAddress: addrHex(0x54),
      name: 'anvil',
    };
    const jurisdictionRef = getJEventJurisdictionRef(jurisdiction);
    const env = createEmptyEnv(TEST_MNEMONIC);
    env.state.eReplicas.set(`${entityId}:${signerId}`, {
      entityId,
      signerId,
      state: {
        entityId,
        height: 1,
        lastFinalizedJHeight: 0,
        config: { jurisdiction, validators: [signerId], shares: { [signerId]: 1n }, threshold: 1n },
      },
      mempool: [],
    } as never);
    const obsA = markLocalJAuthorityRuntimeTx({
      type: 'observeJRange',
      data: { entityId, signerId, jurisdictionRef, baseHeight: 0, scannedThroughHeight: 15, headers: [], blocks: [] },
    } as never);
    const otherTx = createCheckpointBarrierRuntimeTx(1);
    const rewindB = markLocalJAuthorityRuntimeTx({
      type: 'rewindJHistory',
      data: { entityId, signerId, jurisdictionRef, conflictingHeight: 12, conflictingBlockHash: entityHex(0x12) },
    });
    const mempool = { runtimeTxs: [obsA, otherTx], entityInputs: [] };
    env.runtimeMempool = mempool;
    // Candidate frame already selected [obsA, otherTx] before reorg fired.
    const input = { runtimeTxs: [obsA, otherTx], entityInputs: [] };
    enqueueJHistoryRewindForReplicaKeys(env, 12, entityHex(0x12), [`${entityId}:${signerId}`]);
    env.runtimeMempool.runtimeTxs.push(rewindB);

    const frame = { inputDrained: false, entityInputs: [], jInputs: [] } as never;
    const profile = { metrics: { runtimeTxs: 0, entityInputs: 0, entityTxs: 0, jInputs: 0 }, mark: () => {} } as never;
    await prepareRuntimeFrameInput(env, { maxEntityTxsPerFrame: 0, maxEntityInputsPerFrame: 0 } as never, input, mempool, 1_000, frame, profile);

    expect(input.runtimeTxs).toEqual([otherTx]);
    expect(mempool.runtimeTxs).toContain(rewindB);
    expect(mempool.runtimeTxs).not.toContain(otherTx);
    expect(frame.inputDrained).toBe(true);
  });

  test('RC7: PathFinder enforces firstHopCapacity before counting toward maxRoutes', () => {
    const src = entityHex(0x61);
    const hUnfunded = entityHex(0x62);
    const hFunded = entityHex(0x63);
    const dst = entityHex(0x64);
    const edge = (from: string, to: string, capacity: bigint, feePPM: number): AccountEdge => ({
      from, to, tokenId: 1, capacity, feePPM, baseFee: 0n, disabled: false,
    });
    const graph: NetworkGraph = {
      nodes: new Set([src, hUnfunded, hFunded, dst]),
      edges: new Map([
        [src, [edge(src, hUnfunded, 1_000n, 0), edge(src, hFunded, 1_000n, 0)]],
        [hUnfunded, [edge(hUnfunded, dst, 1_000n, 10)]],
        [hFunded, [edge(hFunded, dst, 1_000n, 500)]],
      ]),
    };
    const finder = new PathFinder(graph);
    const routes = finder.findRoutes(
      src,
      dst,
      100n,
      1,
      1,
      undefined,
      nextHop => (nextHop === hUnfunded ? 0n : 1_000n),
    );
    expect(routes).toHaveLength(1);
    expect(routes[0]?.path).toEqual([src, hFunded, dst]);
  });

  test('RC7: scrubRefusedSentBatch keeps unconfirmed local DisputeStarted placeholder', () => {
    const owner = entityHex(0x71);
    const peer = entityHex(0x72);
    const batch = initJBatch().batch;
    batch.reserveToCollateral.push({ tokenId: 1, receivingEntity: owner, pairs: [{ entity: peer, amount: 5n }] });
    batch.revealSecrets.push({ transformer: addrHex(0x73), secret: entityHex(0x74) });
    const state = {
      entityId: owner,
      timestamp: 50_000,
      accounts: new Map([
        [peer, {
          state: { jNonce: 0 },
          shadow: { rebalance: { submittedAtByToken: new Map() } },
          activeDispute: { observedOnChain: false, disputeTimeout: 0 },
        } as never],
      ]),
      jBatchState: {
        ...initJBatch(),
        sentBatch: {
          batch,
          batchHash: entityHex(0x75),
          encodedBatch: '0x',
          entityNonce: 1,
          firstSubmittedAt: 1_000,
          lastSubmittedAt: 1_000,
          submitAttempts: 1,
        },
        status: 'sent',
      },
    } as never;
    expect(hasRefusedSentBatchOps(state, state.jBatchState)).toBe(false);
    expect(scrubRefusedSentBatch({} as never, state, state.jBatchState)).toBe(0);
    expect(state.jBatchState.sentBatch).toBeDefined();
  });

  test('RC11: a replacement drops locally disputed deposits and releases their submitted latch', () => {
    const owner = entityHex(0x71);
    const peer = entityHex(0x72);
    const state = makeState(owner, addrHex(0x01), makeJurisdiction('Local', 31_337, 'dd', 'ee'), peer);
    const account = getTestAccountForWrite(state, peer);
    account.state.jNonce = 1;
    account.activeDispute = { observedOnChain: false, disputeTimeout: 0 } as never;
    account.shadow.rebalance.submittedAtByToken = requirePersistentAccountStateMap(
      account.shadow.rebalance.submittedAtByToken,
      'rebalanceShadowSubmitted',
    ).updated(1, 1_000);
    const batch = initJBatch().batch;
    batch.collateralToReserve.push({ counterparty: peer, tokenId: 1, amount: 2n, nonce: 1, sig: '0x' });
    batch.reserveToCollateral.push({ tokenId: 1, receivingEntity: owner, pairs: [{ entity: peer, amount: 5n }] });
    batch.revealSecrets.push({ transformer: addrHex(0x73), secret: entityHex(0x74) });
    const lane = initJBatch();
    lane.status = 'sent';
    lane.sentBatch = {
      batch,
      batchHash: entityHex(0x75),
      encodedBatch: '0x',
      entityNonce: 1,
      firstSubmittedAt: 1_000,
      lastSubmittedAt: 1_000,
      submitAttempts: 1,
    };
    state.jBatchState = lane;
    expect(scrubRefusedSentBatch({} as never, state, lane)).toBe(2);
    expect(lane.sentBatch).toBeUndefined();
    expect(lane.batch.revealSecrets).toEqual(batch.revealSecrets);
    expect(lane.batch.reserveToCollateral).toHaveLength(0);
    expect(lane.recoveryBatches ?? []).toHaveLength(0);
    expect(lane.supersededBatches?.[0]?.batch.reserveToCollateral).toHaveLength(1);
    expect(state.accounts.get(peer)?.shadow.rebalance.submittedAtByToken.has(1)).toBe(false);
  });

  test('RC8: hasRefusedSentBatchOps drops finalized counterDispute and preserves missing account', () => {
    const peer = entityHex(0x81);
    const makeSent = () => ({
      ...initJBatch(),
      sentBatch: {
        batch: {
          ...initJBatch().batch,
          counterDisputes: [{
            counterentity: peer,
            initialNonce: 1n,
            initialProofbodyHash: entityHex(0x82),
            counterNonce: 2n,
            proposerIsLeft: true,
            counterProofbody: {} as never,
            sig: '0x',
          }],
        },
        batchHash: entityHex(0x83),
        encodedBatch: '0x',
        entityNonce: 1,
        firstSubmittedAt: 1_000,
        lastSubmittedAt: 1_000,
        submitAttempts: 1,
      },
      status: 'sent' as const,
    });
    const missingAccount = {
      entityId: entityHex(0x80),
      timestamp: 50_000,
      accounts: new Map(),
      jBatchState: makeSent(),
    } as never;
    expect(hasRefusedSentBatchOps(missingAccount, missingAccount.jBatchState)).toBe(false);
    expect(scrubRefusedSentBatch({} as never, missingAccount, missingAccount.jBatchState)).toBe(0);

    const finalizedAccount = {
      entityId: entityHex(0x80),
      timestamp: 50_000,
      accounts: new Map([[peer, { state: { jNonce: 0 }, activeDispute: undefined } as never]]),
      jBatchState: makeSent(),
    } as never;
    expect(hasRefusedSentBatchOps(finalizedAccount, finalizedAccount.jBatchState)).toBe(true);
    expect(scrubRefusedSentBatch({} as never, finalizedAccount, finalizedAccount.jBatchState)).toBe(1);
    expect(finalizedAccount.jBatchState.sentBatch).toBeUndefined();
  });

  test('RC11: equal-cost fanout retains a route before any target is discovered', () => {
    const nodes = new Set<string>();
    const edges = new Map<string, AccountEdge[]>();
    const add = (from: string, to: string, baseFee = 0n): void => {
      nodes.add(from).add(to);
      const list = edges.get(from) ?? [];
      list.push({ from, to, baseFee, capacity: 10_000n, tokenId: 1, feePPM: 0, disabled: false });
      edges.set(from, list);
    };
    for (let i = 0; i < 16; ++i) {
      add('s', 'a' + i);
      for (let j = 0; j < 16; ++j) {
        add('a' + i, 'b' + j, 1n);
        add('b' + i, 'c' + j);
      }
      add('c' + i, 'd');
    }
    add('d', 't');
    add('s', 'p');
    add('p', 'q');
    add('q', 'r');
    add('r', 'u');
    add('u', 't', 1n);
    const finder = new PathFinder({ nodes, edges, accountCapacities: new Map() });
    const [route] = finder.findRoutes('s', 't', 100n, 1);
    expect(route?.hops).toHaveLength(5);
    expect(route?.path[0]).toBe('s');
    expect(route?.path[5]).toBe('t');
    expect(route?.totalAmount).toBe(101n);
    expect(finder.findRoutes('s', 't', 100n, 1, 0)).toHaveLength(0);
  });

  test('RC10 1.5: PathFinder tight A* fee lower bound handles 64x64 high downstream fee and rescues target routes under 17-hub clique budget exhaustion', () => {
    const source = entityHex(0x90);
    const target = entityHex(0x91);
    const highFeeExit = entityHex(0x92);
    const cheapMid = entityHex(0x93);
    const nodes = new Set<string>([source, target, highFeeExit, cheapMid]);
    const edges = new Map<string, AccountEdge[]>();
    const addEdge = (from: string, to: string, capacity: bigint, baseFee: bigint, feePPM: number): void => {
      const list = edges.get(from) ?? [];
      list.push({ from, to, tokenId: 1, capacity, baseFee, feePPM, disabled: false });
      edges.set(from, list);
    };

    const layer1 = Array.from({ length: 64 }, (_, i) => `0x${(0x20000 + i).toString(16).padStart(64, '0')}`);
    const layer2 = Array.from({ length: 64 }, (_, i) => `0x${(0x30000 + i).toString(16).padStart(64, '0')}`);
    for (const n of [...layer1, ...layer2]) nodes.add(n);
    for (const n1 of layer1) {
      addEdge(source, n1, 1_000_000n, 0n, 0);
      for (const n2 of layer2) addEdge(n1, n2, 1_000_000n, 0n, 0);
    }
    for (const n2 of layer2) addEdge(n2, highFeeExit, 1_000_000n, 0n, 0);
    addEdge(highFeeExit, target, 1_000_000n, 100_000n, 0);
    addEdge(source, cheapMid, 1_000_000n, 0n, 0);
    addEdge(cheapMid, target, 1_000_000n, 10n, 0);

    const highFeeRoutes = new PathFinder({ nodes, edges, accountCapacities: new Map() }).findRoutes(source, target, 1_000n, 1, 1);
    expect(highFeeRoutes).toHaveLength(1);
    expect(highFeeRoutes[0]?.path).toEqual([source, cheapMid, target]);
    expect(highFeeRoutes[0]?.totalFee).toBe(10n);

    // 17-hub 0-fee clique where every hub also has a fee-10 edge to target:
    // clique expansions exceed MAX_PATHFINDER_POPS before target nodes are popped,
    // so discoveredTargetRoutes must rescue the discovered route(s).
    const cSrc = entityHex(0xa0);
    const cDst = entityHex(0xa1);
    const clique = Array.from({ length: 17 }, (_, i) => `0x${(0x40000 + i).toString(16).padStart(64, '0')}`);
    const cNodes = new Set<string>([cSrc, cDst, ...clique]);
    const cEdges = new Map<string, AccountEdge[]>();
    const addCEdge = (from: string, to: string, baseFee: bigint): void => {
      const list = cEdges.get(from) ?? [];
      list.push({ from, to, tokenId: 1, capacity: 1_000_000n, baseFee, feePPM: 0, disabled: false });
      cEdges.set(from, list);
    };
    for (const h of clique) {
      addCEdge(cSrc, h, 0n);
      addCEdge(h, cDst, 10n);
      for (const peer of clique) {
        if (peer !== h) addCEdge(h, peer, 0n);
      }
    }
    const cliqueRoutes = new PathFinder({ nodes: cNodes, edges: cEdges, accountCapacities: new Map() }).findRoutes(cSrc, cDst, 1_000n, 1, 3);
    expect(cliqueRoutes.length).toBeGreaterThan(0);
    expect(cliqueRoutes[0]?.path).toHaveLength(3);
    expect(cliqueRoutes[0]?.totalFee).toBe(10n);
  });

  test('RC10 1.6: hasPreStage1OutboundLock scans from index 0 after inboundCursor advances and checks committedFrames and failedHtlcLocks', async () => {
    const owner = entityHex(0xb0);
    const peer = entityHex(0xb1);
    const signer = addrHex(0xb2);
    const hPre = entityHex(0xb3);
    const hCommitted = entityHex(0xb4);
    const hFailed = entityHex(0xb5);
    const hOther = entityHex(0xb6);
    const quietPeer = entityHex(0xb7);
    const account = makeAccount(owner, peer);
    account.state.locks = requirePersistentAccountStateMap(account.state.locks, 'locks').updated(hPre, {
      lockId: hPre,
      hashlock: hPre,
      senderIsLeft: true,
      amount: 10n,
      tokenId: 1,
      timelock: 1_000_000n,
      revealBeforeHeight: 100,
      createdHeight: 1,
      createdTimestamp: 1_000,
    });
    const state = makeEntityState(owner, signer);
    const quiet = makeAccount(owner, quietPeer);
    quiet.state.locks = account.state.locks;
    const parentAccounts = PersistentEntityAccountMap.fromEntries(
      [[peer, account], [quietPeer, quiet]], owner, computeEntityAccountValueHash,
    );
    state.accounts = parentAccounts;
    const tx0 = {
      type: 'accountInput' as const,
      data: {
        kind: 'dispute' as const,
        fromEntityId: peer,
        toEntityId: owner,
        domain: {
          chainId: state.config.jurisdiction.chainId,
          depositoryAddress: state.config.jurisdiction.depositoryAddress,
        },
        disputeConfig: account.state.disputeConfig,
        disputeHanko: {
          hash: entityHex(0x11),
          proofBodyHash: entityHex(0x22),
          proofNonce: 0,
          proposerIsLeft: true,
        },
      },
    };
    const host = {} as never;
    const provider = {
      executeAccountInboundBatch: async () => [
        () => ({
          ok: true as const,
          events: [],
          committedFrames: [{
            proposerIsLeft: true,
            committedViaNewFrame: true,
            frame: {
              accountTxs: [{ type: 'htlc_lock' as const, data: { hashlock: hCommitted } }],
            } as never,
          }],
          failedHtlcLocks: [{ hashlock: hFailed, reason: 'expired' }],
        }),
      ],
      executeAccountOutboundBatch: async () => ({ proposals: [], generatedAdmissions: [] }),
      discardEntityFrameAttempt: async () => {},
      executeEntityBooksBatch: async () => {},
    };

    await runAccountAuthorityEntityStage(
      host,
      {
        provider,
        ownerEntityId: owner,
        ownerSignerId: signer,
        occurrence: { kind: 'local-event', ordinal: 1 },
        deferProposal: false,
      },
      async () => {
        const stage = (host as { accountAuthorityEntityStage: any }).accountAuthorityEntityStage;
        await stage.beginEntityAccountFrame({
          ownerEntityId: owner,
          expectedAccountsRoot: state.accounts.rootHash(),
          accounts: parentAccounts,
          entityState: state,
          entityContext: {} as never,
          entityTxs: [tx0],
          entityTimestamp: 100_000,
          finalizedJHeight: 0,
          accountForWrite: () => account,
          createInboundAccount: () => { throw new Error('UNEXPECTED_CREATE'); },
        });
        // Advance inboundCursor past index 0.
        await stage.executeAccountInput({
          account,
          input: tx0.data,
          entityTimestamp: 100_000,
          finalizedJHeight: 0,
        });
        expect(stage.hasPreStage1OutboundLock(peer, hPre, true)).toBe(true);
        expect(stage.hasPreStage1OutboundLock(peer, hCommitted, true)).toBe(true);
        expect(stage.hasPreStage1OutboundLock(peer, hFailed, true)).toBe(true);
        expect(stage.hasPreStage1OutboundLock(peer, hFailed, false)).toBe(false);
        expect(stage.hasPreStage1OutboundLock(quietPeer, hPre, true)).toBe(true);
        expect(stage.hasPreStage1OutboundLock(quietPeer, hPre, false)).toBe(false);
        expect(stage.hasPreStage1OutboundLock(peer, hOther, true)).toBe(false);
        expect(stage.hasPreStage1OutboundLock(peer, hCommitted, false)).toBe(false);
      },
    );
  });

  test('RC10 1.7: selectProposableEntityTxs defers cross-j policy conflicts before filtering, and relayPreparedFrameIfReady keeps pending certificate without halting when handover frame is missing', async () => {
    const peer = entityHex(0xc1);
    const otherPeer = entityHex(0xc3);
    const signer = addrHex(0xc2);
    const env = createEmptyEnv('rc10-1-7-policy');
    const draftState = makeEntityState(entityHex(0xc0), signer);
    const entityId = await getEntityConfigBoardHash(env, draftState.config);
    const state = makeEntityState(entityId, signer);
    const otherAccountInput = {
      type: 'accountInput' as const,
      data: {
        fromEntityId: otherPeer,
        toEntityId: entityId,
        kind: 'proposal' as const,
        proposal: { frame: { height: 1, accountTxs: [] }, sig: '0x' },
      },
    };
    const crossJSetupWithPolicyCmd = {
      type: 'entityCommand' as const,
      data: {
        authorSignerId: signer,
        boardHash: entityId,
        boardEpoch: 0,
        nonce: 1,
        hanko: '0x00',
        txs: [
          { type: 'registerCrossJurisdictionSwap' as const, data: { route: { orderId: 'rc10-ord-1' } } },
          { type: 'setAccountCreditPolicy' as const, data: { counterpartyEntityId: peer, usdCreditLimitMinor: 100n } },
        ],
      },
    };
    const peerAccountInput = {
      type: 'accountInput' as const,
      data: {
        fromEntityId: peer,
        toEntityId: entityId,
        kind: 'proposal' as const,
        proposal: { frame: { height: 1, accountTxs: [] }, sig: '0x' },
      },
    };
    // Direct policy update followed by peer accountInput is filtered out when policy stays.
    const directPolicy = {
      type: 'setAccountCreditPolicy' as const,
      data: { counterpartyEntityId: peer, usdCreditLimitMinor: 100n },
    };
    const filtered = await selectProposableEntityTxs(env, state, [directPolicy as never, peerAccountInput as never]);
    expect(filtered.txs).toEqual([directPolicy as never]);
    expect(filtered.reason).toBe('COUNTERPARTY_CREDIT_POLICY_PRIORITY');

    // When selectCrossJCommitPhaseTxs defers the cross-J setup command carrying setAccountCreditPolicy,
    // withoutCounterpartyCreditPolicyConflicts runs afterward and retains peerAccountInput.
    const crossJPhase = await selectProposableEntityTxs(
      env,
      state,
      [otherAccountInput as never, crossJSetupWithPolicyCmd as never, peerAccountInput as never],
    );
    expect(crossJPhase.txs).toEqual([otherAccountInput as never, peerAccountInput as never]);
    expect(crossJPhase.reason).toBe('CROSS_J_ACCOUNT_COMMIT_PRIORITY');

    // relayPreparedFrameIfReady: if handover state returns a wrong-hash frame and workingReplica.state
    // also cannot supply the expected hash, it returns without halting, clearing the pending certificate,
    // or recording a proposal.
    const expectedHash = entityHex(0xc9);
    const pendingLeaderCertificate = {
      targetHeight: 1,
      toView: 1,
      nextLeaderId: signer,
      preparedFrameHash: expectedHash,
      votes: new Map(),
    };
    const workingReplica = {
      entityId,
      signerId: signer,
      state,
      mempool: [],
      pendingLeaderCertificate,
    };
    await expect(
      relayPreparedFrameIfReady(
        {
          env: env as never,
          entityInput: { entityId, signerId: signer, entityTxs: [] } as never,
          entityOutbox: [],
          workingReplica: workingReplica as never,
        },
        true,
        false,
      ),
    ).resolves.toBeUndefined();
    expect((workingReplica as { proposal?: unknown }).proposal).toBeUndefined();
    expect(workingReplica.pendingLeaderCertificate).toBe(pendingLeaderCertificate);
  });

  test('RC10 1.8: missing probe header and empty rewind summary fail loudly without clearing watcher session', async () => {
    const entityId = entityHex(0xd0);
    const signer = addrHex(0xd1);
    const dep = addrHex(0xd2);
    const reg = addrHex(0xd3);
    const jurisdiction = {
      name: 'RegTest',
      address: 'rpc://reg-test',
      chainId: 31_337,
      depositoryAddress: dep,
      entityRegistryAddress: reg,
    };
    const jurisdictionRef = getJEventJurisdictionRef(jurisdiction);
    const env = createEmptyEnv('rc10-1-8-watcher');
    const state = makeEntityState(entityId, signer);
    state.config.jurisdiction = jurisdiction;
    state.lastFinalizedJHeight = 0;
    state.lastFinalizedJBlockHash = ethers.ZeroHash;
    const replicaKey = `${entityId}:${signer}`;
    const jHistory = recordValidatorJHistory(
      undefined,
      {
        jurisdictionRef,
        baseHeight: 0,
        scannedThroughHeight: 6,
        tipBlockHash: entityHex(0xe6),
        headers: [
          { jHeight: 1, jBlockHash: entityHex(0xe1) },
          { jHeight: 2, jBlockHash: entityHex(0xe2) },
          { jHeight: 3, jBlockHash: entityHex(0xe3) },
          { jHeight: 4, jBlockHash: entityHex(0xe4) },
          { jHeight: 5, jBlockHash: entityHex(0xe5) },
          { jHeight: 6, jBlockHash: entityHex(0xe6) },
        ],
        blocks: [],
      } as never,
      state,
    );
    env.state.eReplicas.set(replicaKey, {
      entityId,
      signerId: signer,
      state,
      jHistory,
      mempool: [],
    } as never);
    env.state.jReplicas.set(`31337:${dep}`, {
      name: 'RegTest',
      chainId: 31_337,
      contracts: {
        depository: dep,
        entityRegistry: reg,
      },
    } as never);

    // Direct summary test: empty rewind on already-finalized replica returns { rewoundReplicaKeys: [], purgedTransientCount: 0 }.
    const finalizedState = makeEntityState(entityHex(0xd8), signer);
    finalizedState.config.jurisdiction = jurisdiction;
    finalizedState.lastFinalizedJHeight = 5;
    finalizedState.lastFinalizedJBlockHash = entityHex(0xe5);
    finalizedState.jHistoryFinality = {
      jurisdictionRef,
      finalizedThroughHeight: 5,
      tipBlockHash: entityHex(0xe5),
      eventHistoryRoot: ethers.ZeroHash,
    };
    const finalizedKey = `${entityHex(0xd8)}:${signer}`;
    const finalizedEnv = createEmptyEnv('rc10-1-8-empty');
    finalizedEnv.state.eReplicas.set(finalizedKey, {
      entityId: entityHex(0xd8),
      signerId: signer,
      state: finalizedState,
      jHistory: recordValidatorJHistory(
        undefined,
        {
          jurisdictionRef,
          baseHeight: 0,
          scannedThroughHeight: 5,
          tipBlockHash: entityHex(0xe5),
          headers: [{ jHeight: 5, jBlockHash: entityHex(0xe5) }],
          blocks: [],
        } as never,
        finalizedState,
      ),
      mempool: [],
    } as never);
    finalizedEnv.state.jReplicas.set(`31337:${dep}`, {
      name: 'RegTest',
      chainId: 31_337,
      contracts: {
        depository: dep,
        entityRegistry: reg,
      },
    } as never);
    expect(() =>
      enqueueJHistoryRewindForReplicaKeysWithSummary(finalizedEnv, 6, entityHex(0xf6), [finalizedKey], dep, 31_337),
    ).toThrow(`J_HISTORY_REWIND_TARGET_NOT_PRIVATE:${finalizedKey}`);

    finalizedEnv.runtimeMempool.runtimeTxs.push({
      type: 'observeJRange',
      data: {
        entityId: entityHex(0xd8),
        signerId: signer,
        jurisdictionRef,
        fromHeight: 6,
        scannedThroughHeight: 7,
      },
    } as never);
    expect(
      enqueueJHistoryRewindForReplicaKeysWithSummary(finalizedEnv, 6, entityHex(0xf6), [finalizedKey], dep, 31_337),
    ).toEqual({ rewoundReplicaKeys: [], purgedTransientCount: 1 });

    const session = {
      lastSyncedBlock: 5,
      pendingRewindReplicaKeys: [],
      txCounter: { _seenLogs: { set: new Set<string>(), order: [] } },
      boardAnchorAudits: new Map(),
      reserveAnchorAudits: new Map(),
      debtAnchorAudits: new Map(),
      nonceAnchorAudits: new Map(),
      debtProvenanceAudits: new Map(),
      provenValues: new Map(),
    } as never;
    const services = {
      mode: 'memory',
      chainId: 31_337,
      depositoryAddress: dep,
      entityRegistryAddress: reg,
      readBlockHeaders: async (heights: number[]) =>
        heights.flatMap((h) => {
          if (h === 5) return [{ jHeight: 5, jBlockHash: entityHex(0xf5) }];
          if (h === 6) return [{ jHeight: 6, jBlockHash: entityHex(0xe6) }];
          return [];
        }),
    } as never;

    await expect(
      auditWatcherCanonicalState(session, env, 5, services, () => {}),
    ).rejects.toThrow('J_HISTORY_PROBE_HEADER_MISSING:height=1');
  });

  test('RC11: requestCrossJurisdictionClear works for a disputed source Account, however old the order is', () => {
    const sourceHub = entityHex(0xa1);
    const sourceUser = entityHex(0xa2);
    const targetHub = entityHex(0xa3);
    const targetUser = entityHex(0xa4);
    const srcJur = makeJurisdiction('SrcChain', 31_337, 'dd', 'ee');
    const dstJur = makeJurisdiction('DstChain', 31_338, 'aa', 'bb');
    const state = makeState(sourceHub, addrHex(0x01), srcJur, sourceUser);
    state.timestamp = 200_000_000_000;
    const sourceAccount = getTestAccountForWrite(state, sourceUser);
    sourceAccount.status = 'disputed';
    sourceAccount.activeDispute = {
      initialNonce: 1,
      disputeTimeout: 200_000_600,
      observedOnChain: true,
    } as never;
    putTestAccountPull(sourceAccount, 'pull-src-1', {
      pullId: 'pull-src-1',
      direction: 'incoming',
      tokenId: 2,
      maxAmount: 1_000n,
      fullHash: entityHex(0x55),
      partialRoot: entityHex(0x66),
      status: 'open',
      createdAt: 1_000,
      isCrossJurisdiction: true,
    } as never);
    const route = {
      orderId: 'order-rc11-disputed',
      source: {
        jurisdiction: jref(srcJur),
        entityId: sourceUser,
        counterpartyEntityId: sourceHub,
        tokenId: 2,
        amount: 1_000n,
      },
      target: {
        jurisdiction: jref(dstJur),
        entityId: targetHub,
        counterpartyEntityId: targetUser,
        tokenId: 1,
        amount: 1_000n,
      },
      sourcePull: {
        pullId: 'pull-src-1',
        fullHash: entityHex(0x55),
        partialRoot: entityHex(0x66),
        tokenId: 2,
        maxAmount: 1_000n,
      },
      targetPull: {
        pullId: 'pull-dst-1',
        fullHash: entityHex(0x55),
        partialRoot: entityHex(0x66),
        tokenId: 1,
        maxAmount: 1_000n,
      },
      status: 'partially_filled',
      cumulativeFillRatio: 65_535,
      createdAt: 1_000,
      updatedAt: 1_000,
    };
    state.crossJurisdictionSwaps!.set('order-rc11-disputed', route as never);

    const env = createEmptyEnv('rc11-disputed-clear');
    const result = handleRequestCrossJurisdictionClearEntityTx(
      env as never,
      state,
      { type: 'requestCrossJurisdictionClear', data: { orderId: 'order-rc11-disputed' } } as never,
      [],
      true,
    );
    expect(result.newState.crossJurisdictionSwaps?.get('order-rc11-disputed')?.status).toBe('clear_requested');
  });
});
