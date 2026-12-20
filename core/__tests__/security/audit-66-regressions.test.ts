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
import { makeAccount } from '../helpers/cross-j';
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
      quantizedGive: 80n,
      quantizedWant: 80n,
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
      jClaimNodeStore: new Map(),
    });
    expect(outcome.validTxs).toHaveLength(0);
    expect(outcome.txsToRemove).toHaveLength(1);
    expect(outcome.droppedTransactions[0]?.disposition).toBe('removed');
  });
});
