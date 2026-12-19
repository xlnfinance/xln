import { describe, expect, test } from 'bun:test';
import { ethers } from 'ethers';

import {
  EMPTY_CERTIFIED_BOARD_ROOT,
  lookupCertifiedBoardRecord,
  putCertifiedBoardRecord,
} from '../../jurisdiction/machine/board-registry';
import { buildReserveAnchorRoot } from '../../jurisdiction/machine/state-anchor/reserve-root';
import { getJEventJurisdictionRef } from '../../jurisdiction/machine/event-observation';
import {
  hasCurrentRoundJPrefixAttestation,
  hasSignedCurrentRoundJPrefixAttestation,
} from '../../jurisdiction/machine/history/j-prefix-consensus';
import { getJAnchorLocalRefusal } from '../../entity/tx/j-anchor/j-anchor-finality';
import { initJBatch } from '../../jurisdiction/machine/batch';
import { BookBranchMap } from '../../books/swap/book-overlay';
import {
  appendBookPricePageOrder,
  BOOK_PRICE_PAGE_CAPACITY,
  createBookPricePageTree,
} from '../../books/swap/pages/page';
import { deriveSameOrderbookPriceBandBounds } from '../../books/swap/price-band';
import { buildNetworkGraph } from '../../pathfinding/graph';
import { PathFinder } from '../../pathfinding/pathfinding';
import { buildBoardQuorumHanko } from '../../hanko/batch';
import { buildRuntimeRecoveryCandidate } from '../../node/storage/recovery/discovery/candidates';
import { buildRuntimeRecoveryBundle } from '../../node/storage/recovery/bundle';
import {
  decryptRuntimeRecoveryBundle,
  deriveRuntimeRecoveryActionLookupKey,
  encryptRuntimeRecoveryBundle,
} from '../../node/storage/recovery/bundle/crypto';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../account/crypto';
import { createEmptyEnv } from '../../runtime';
import { PersistentEntityAccountMap } from '../../entity/state/persistent-account-map';
import { computeEntityAccountValueHash } from '../../entity/consensus/state-root';
import type { EntityReplica, EntityState } from '../../entity/types';
import type { Profile } from '../../entity/profile';
import type { RuntimeRecoveryBundleV1 } from '../../node/storage/recovery/bundle/types';

const entityHex = (byte: number): string => `0x${byte.toString(16).padStart(2, '0').repeat(32)}`;
const addrHex = (byte: number): string => `0x${byte.toString(16).padStart(2, '0').repeat(20)}`;

const makeBaseEntityState = (entityId: string, signerId: string): EntityState => ({
  entityId,
  entityEncryptionPublicKey: entityHex(0x44),
  height: 0,
  timestamp: 1_000,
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
  deferredAccountProposals: new Map(),
  lastFinalizedJHeight: 100,
  profile: { name: 'RegTest', isHub: false, avatar: '', bio: '', website: '' },
  paybook: { entries: new Map(), feesEarned: 0n },
  swapTradingPairs: [],
});

describe('Module 2C regressions', () => {
  test('9.1 separates signed-in-round check from local history match after tail rewind', () => {
    const signerId = addrHex(0x11);
    const entityId = entityHex(0x01);
    const state = makeBaseEntityState(entityId, signerId);
    const jurisdictionRef = getJEventJurisdictionRef(state.config.jurisdiction);
    const replica = {
      entityId,
      signerId,
      state,
      mempool: [],
      jHistory: {
        jurisdictionRef,
        baseHeight: 100,
        scannedThroughHeight: 102,
        contiguousThroughHeight: 102,
        blockHashes: new Map([[102, entityHex(0x12)]]),
        eventBlocks: new Map(),
      },
      jPrefixRound: {
        targetEntityHeight: 1,
        parentFrameHash: 'genesis',
        jurisdictionRef,
        baseHeight: 100,
        attestations: new Map([[signerId, {
          version: 1,
          entityId,
          targetEntityHeight: 1,
          parentFrameHash: 'genesis',
          validatorId: signerId,
          jurisdictionRef,
          baseHeight: 100,
          scannedThroughHeight: 105,
          tipBlockHash: entityHex(0x15),
          eventHistoryRoot: entityHex(0),
          rangeHash: entityHex(0),
          blocks: [],
          headers: [],
          signature: `0x${'11'.repeat(65)}`,
        }]]),
      },
    } as unknown as EntityReplica;

    expect(hasSignedCurrentRoundJPrefixAttestation(replica)).toBe(true);
    expect(() => hasCurrentRoundJPrefixAttestation(replica)).not.toThrow();
    expect(hasCurrentRoundJPrefixAttestation(replica)).toBe(false);
  });

  test('9.3 refuses j_anchor over multi-signer, registrationBlock, or non-empty draft batch', () => {
    const signerA = addrHex(0x11);
    const signerB = addrHex(0x22);
    const entityId = entityHex(0x02);

    const multi = makeBaseEntityState(entityId, signerA);
    multi.config.validators = [signerA, signerB];
    multi.config.shares = { [signerA]: 1n, [signerB]: 1n };
    multi.config.threshold = 2n;
    expect(getJAnchorLocalRefusal(multi)).toBe('SINGLE_SIGNER_ONLY');

    const registered = makeBaseEntityState(entityId, signerA);
    registered.config.jurisdiction = { ...registered.config.jurisdiction!, registrationBlock: 10 };
    expect(getJAnchorLocalRefusal(registered)).toBe('REGISTRATION_BLOCK_SET');

    const withDraftBatch = makeBaseEntityState(entityId, signerA);
    const batchState = initJBatch();
    batchState.batch.reserveToReserve.push({ receivingEntity: entityHex(0x03), tokenId: 1, amount: 5n });
    withDraftBatch.jBatchState = batchState;
    expect(getJAnchorLocalRefusal(withDraftBatch)).toBe('SENT_BATCH_PRESENT');
  });

  test('9.4 normalizes hex case in certified board records and reserve anchor roots', () => {
    const stackKey = entityHex(0xaa).toUpperCase().replace('0X', '0x');
    const idUpper = entityHex(0xbb).toUpperCase().replace('0X', '0x');
    const boardHash = entityHex(0xcc).toUpperCase().replace('0X', '0x');
    const put = putCertifiedBoardRecord(new Map(), EMPTY_CERTIFIED_BOARD_ROOT, {
      stackKey,
      entityId: idUpper,
      boardHash,
      boardEpoch: 1,
      previousBoardHash: ethers.ZeroHash,
      previousBoardValidUntil: 0,
      previousBoardHash2: ethers.ZeroHash,
      previousBoardValidUntil2: 0,
      source: 'EntityRegistered',
    });
    const stored = lookupCertifiedBoardRecord(put.newNodes, put.root, stackKey.toLowerCase(), idUpper.toLowerCase());
    expect(stored?.entityId).toBe(idUpper.toLowerCase());
    expect(stored?.boardHash).toBe(boardHash.toLowerCase());

    const lowerRoot = buildReserveAnchorRoot(2n, new Map([[idUpper.toLowerCase(), new Map([[1, 10n]])]]));
    const upperRoot = buildReserveAnchorRoot(2n, new Map([[idUpper, new Map([[1, 10n]])]]));
    expect(upperRoot).toBe(lowerRoot);
    expect(() => buildReserveAnchorRoot(2n, new Map([
      [idUpper.toLowerCase(), new Map([[1, 10n]])],
      [idUpper, new Map([[1, 10n]])],
    ]))).toThrow('RESERVE_ANCHOR_ENTITY_DUPLICATE');
  });

  test('1.2 normalizes signer keys and rejects mismatched key->address in buildBoardQuorumHanko', () => {
    const walletA = ethers.Wallet.createRandom();
    const walletB = ethers.Wallet.createRandom();
    const addrA = walletA.address.toLowerCase();
    expect(() => buildBoardQuorumHanko({
      entityId: entityHex(0x01),
      hash: entityHex(0x02),
      validators: [addrA],
      shares: { [addrA]: 1n },
      threshold: 1n,
      privateKeysByAddress: new Map([[walletA.address.toUpperCase(), walletB.privateKey]]),
    })).toThrow('WATCHTOWER_SIGNER_KEY_ADDRESS_MISMATCH');
  });

  test('1.4 enforces 12-byte IV and supports delayed_last_resort action lookup key', async () => {
    const seed = 'module-2c-recovery-crypto-test';
    const env = createEmptyEnv(seed);
    const runtimeId = deriveSignerAddressSync(seed, '1').toLowerCase();
    registerSignerKey(env, runtimeId, deriveSignerKeySync(seed, '1'));
    const bundle = buildRuntimeRecoveryBundle(env, {
      signers: [{ index: 0, derivationIndex: 0, address: runtimeId, name: 'owner' }],
      createdAt: 1,
    });
    const encrypted = await encryptRuntimeRecoveryBundle(bundle, seed);
    await expect(decryptRuntimeRecoveryBundle({ ...encrypted, iv: '0x010203' }, seed))
      .rejects.toThrow('RECOVERY_BUNDLE_IV_LENGTH_INVALID:3');
    const actionKey = deriveRuntimeRecoveryActionLookupKey(runtimeId, seed, entityHex(1), entityHex(2));
    await expect(decryptRuntimeRecoveryBundle(
      { ...encrypted, lookupKey: actionKey },
      seed,
      { expectedLookupKey: actionKey },
    )).resolves.toMatchObject({ runtimeId, runtimeHeight: bundle.runtimeHeight });
  });

  test('2.2 BookBranchMap handles deep nesting iteratively and records delete unconditionally', () => {
    let map: Map<string, number> = new Map([['seed', 1]]);
    for (let i = 0; i < 6_000; i += 1) {
      map = new BookBranchMap(map);
    }
    expect(map.get('seed')).toBe(1);
    expect(map.has('seed')).toBe(true);
    const leaf = new BookBranchMap(new Map<string, number>());
    leaf.delete('missing');
    expect([...leaf.deletedKeys()]).toEqual(['missing']);
  });

  test('2.3 compacts sparse full price page in-place and reports relocated slots', () => {
    let tree = createBookPricePageTree();
    const locs: Array<{ orderId: string; key: { priceTicks: bigint; pageSequence: number }; slot: number }> = [];
    for (let i = 0; i < BOOK_PRICE_PAGE_CAPACITY; i += 1) {
      const appended = appendBookPricePageOrder(tree, 100n, {
        orderId: `o-${i}`,
        ownerId: addrHex(1),
        qtyLots: 1n,
        seq: i,
      });
      tree = appended.tree;
      locs.push({ orderId: `o-${i}`, key: appended.location.key, slot: appended.location.slot });
    }
    // Leave only 4 live entries so liveCount <= 8 triggers in-place compaction.
    let sparseTree = tree;
    const removedPage = sparseTree.get(locs[0]!.key)!;
    const sparseSlots = removedPage.slots.map((entry, idx) => (idx >= 12 ? entry : null));
    sparseTree = sparseTree.updated(locs[0]!.key, {
      headSlot: 12,
      nextSlot: BOOK_PRICE_PAGE_CAPACITY,
      liveCount: 4,
      totalQtyLots: 4n,
      slots: sparseSlots,
    });
    const compacted = appendBookPricePageOrder(sparseTree, 100n, {
      orderId: 'o-new',
      ownerId: addrHex(1),
      qtyLots: 1n,
      seq: 99,
    });
    expect(compacted.location.key.pageSequence).toBe(0);
    expect(compacted.location.slot).toBe(4);
    expect(compacted.relocated?.map(entry => [entry.orderId, entry.slot])).toEqual([
      ['o-12', 0],
      ['o-13', 1],
      ['o-14', 2],
      ['o-15', 3],
    ]);
  });

  test('2.4 enforces minimum 1n price band offset for tiny anchors', () => {
    expect(deriveSameOrderbookPriceBandBounds(3n)).toEqual({ minAllowed: 2n, maxAllowed: 4n });
    expect(deriveSameOrderbookPriceBandBounds(1n)).toEqual({ minAllowed: 1n, maxAllowed: 2n });
  });

  test('3.1/3.2 forbids non-hub intermediate transit hops and deduplicates accounts', () => {
    const alice = entityHex(0x01);
    const bob = entityHex(0x02);
    const carol = entityHex(0x03);
    const cap = { '1': { inCapacity: 10_000n, outCapacity: 10_000n } };
    const domain = { chainId: 31_337, depositoryAddress: addrHex(0x44) };
    const makeProfile = (entityId: string, isHub: boolean, peers: string[]): Profile => ({
      entityId,
      name: entityId.slice(0, 8),
      metadata: { isHub, routingFeePPM: 0, baseFee: 0n },
      accounts: peers.map(counterpartyId => ({ counterpartyId, domain, tokenCapacities: cap })),
    } as unknown as Profile);
    const profiles = new Map<string, Profile>([
      [alice, makeProfile(alice, false, [bob, bob])],
      [bob, makeProfile(bob, false, [alice, carol])],
      [carol, makeProfile(carol, false, [bob])],
    ]);
    const graph = buildNetworkGraph(profiles, 1);
    expect(graph.edges.get(alice)).toHaveLength(1);
    expect(new PathFinder(graph).findRoutes(alice, carol, 100n, 1)).toEqual([]);
  });

  test('8.3 ignores orphaned journal_tail bundle that does not connect to the snapshot', async () => {
    const runtimeId = addrHex(0x77);
    const snapshot: RuntimeRecoveryBundleV1 = {
      version: 1,
      kind: 'snapshot',
      runtimeId,
      runtimeHeight: 10,
      runtimeTimestamp: 100,
      createdAt: 100,
      signers: [{ index: 0, address: runtimeId, name: 'owner' }],
      checkpoint: {},
      checkpointHash: entityHex(0x10),
      signature: '0x00',
    };
    const orphanTail: RuntimeRecoveryBundleV1 = {
      version: 1,
      kind: 'journal_tail',
      runtimeId,
      runtimeHeight: 99,
      baseRuntimeHeight: 50,
      baseCheckpointHash: entityHex(0x50),
      runtimeTimestamp: 999,
      createdAt: 999,
      signers: [{ index: 0, address: runtimeId, name: 'owner' }],
      frames: [],
      signature: '0x00',
    };
    const enc = (bundle: RuntimeRecoveryBundleV1) => ({
      version: 1 as const,
      kind: bundle.kind,
      runtimeId,
      lookupKey: entityHex(0x01),
      height: bundle.runtimeHeight,
      createdAt: bundle.createdAt,
      bundleHash: entityHex(bundle.runtimeHeight),
      iv: `0x${'00'.repeat(12)}`,
      ciphertext: '0x00',
    });
    const candidate = await buildRuntimeRecoveryCandidate({
      source: 'file',
      sourceLabel: 'test',
      seed: 'unused',
      expectedRuntimeId: runtimeId,
      encryptedBundles: [enc(snapshot), enc(orphanTail)],
      crypto: {
        decryptRuntimeRecoveryBundle: async encrypted =>
          encrypted.height === 10 ? snapshot : orphanTail,
      },
    });
    expect(candidate.runtimeHeight).toBe(10);
    expect(candidate.bundleCount).toBe(1);
    expect(candidate.tipBundle).toBe(snapshot);
  });

  test('Neon P1 #3: recovery preserves conflicting tails and picks highest connected tip over bare snapshot', async () => {
    const runtimeId = addrHex(0x88);
    const mkSnap = (height: number, hashByte: number): RuntimeRecoveryBundleV1 => ({
      version: 1,
      kind: 'snapshot',
      runtimeId,
      runtimeHeight: height,
      runtimeTimestamp: height * 10,
      createdAt: height * 10,
      signers: [{ index: 0, address: runtimeId, name: 'owner' }],
      checkpoint: {},
      checkpointHash: entityHex(hashByte),
      signature: '0x00',
    });
    const mkTail = (baseH: number, baseByte: number, tipH: number, tipByte: number): RuntimeRecoveryBundleV1 => ({
      version: 1,
      kind: 'journal_tail',
      runtimeId,
      runtimeHeight: tipH,
      baseRuntimeHeight: baseH,
      baseCheckpointHash: entityHex(baseByte),
      runtimeTimestamp: tipH * 10,
      createdAt: tipH * 10,
      signers: [{ index: 0, address: runtimeId, name: 'owner' }],
      frames: [],
      checkpointHash: entityHex(tipByte),
      signature: '0x00',
    });
    const s1 = mkSnap(10, 0x10);
    const s2 = mkSnap(12, 0x12);
    const t1 = mkTail(10, 0x10, 20, 0x20);
    const t2 = mkTail(10, 0x10, 20, 0x21);
    const enc = (bundle: RuntimeRecoveryBundleV1, id: number) => ({
      version: 1 as const,
      kind: bundle.kind,
      runtimeId,
      lookupKey: entityHex(id),
      height: bundle.runtimeHeight,
      createdAt: bundle.createdAt,
      bundleHash: entityHex(id),
      iv: `0x${'00'.repeat(12)}`,
      ciphertext: '0x00',
    });
    const all = [t2, s1, t1, s2];
    const candidate = await buildRuntimeRecoveryCandidate({
      source: 'file',
      sourceLabel: 'test',
      seed: 'unused',
      expectedRuntimeId: runtimeId,
      encryptedBundles: all.map((b, i) => enc(b, i + 1)),
      crypto: {
        decryptRuntimeRecoveryBundle: async encrypted => {
          const item = all[Number.parseInt(encrypted.bundleHash.slice(-2), 16) - 1];
          if (!item) throw new Error('TEST_MISSING_BUNDLE');
          return item;
        },
      },
    });
    expect(candidate.runtimeHeight).toBe(20);
    expect(candidate.bundleCount).toBe(4);
    expect(candidate.metadataBundle).toBe(s1);
    expect(candidate.bundles[0]?.kind).toBe('snapshot');
    expect(candidate.bundles[1]?.kind).toBe('snapshot');
    expect(candidate.bundles[2]?.kind).toBe('journal_tail');
    expect(candidate.bundles[3]?.kind).toBe('journal_tail');
  });

  test('Neon P1 #4: PathFinder preserves higher-slack prefix when cheaper prefix cannot carry downstream fee', () => {
    const s = entityHex(0x11);
    const a = entityHex(0x12);
    const b = entityHex(0x13);
    const x = entityHex(0x14);
    const t = entityHex(0x15);
    const domain = { chainId: 31_337, depositoryAddress: addrHex(0x44) };
    const mkEdge = (peer: string, outCapacity: bigint) => ({
      counterpartyId: peer,
      domain,
      tokenCapacities: { '1': { inCapacity: outCapacity, outCapacity } },
    });
    const mkProf = (entityId: string, isHub: boolean, baseFee: bigint, accounts: ReturnType<typeof mkEdge>[]): Profile => ({
      entityId,
      name: entityId.slice(0, 8),
      metadata: {
        isHub,
        routingFeePPM: 0,
        baseFee,
        ...(isHub ? { profileHanko: '0x01', jurisdiction: domain } : {}),
      },
      accounts,
    } as unknown as Profile);
    const profiles = new Map<string, Profile>([
      [s, mkProf(s, false, 0n, [mkEdge(a, 100n), mkEdge(b, 1_000n)])],
      [a, mkProf(a, true, 0n, [mkEdge(s, 100n), mkEdge(x, 100n)])],
      [b, mkProf(b, true, 1n, [mkEdge(s, 1_000n), mkEdge(x, 1_000n)])],
      [x, mkProf(x, true, 10n, [mkEdge(a, 100n), mkEdge(b, 1_000n), mkEdge(t, 1_000n)])],
      [t, mkProf(t, false, 0n, [mkEdge(x, 1_000n)])],
    ]);
    const routes = new PathFinder(buildNetworkGraph(profiles, 1)).findRoutes(s, t, 100n, 1, 1);
    expect(routes).toHaveLength(1);
    expect(routes[0]?.path).toEqual([s, b, x, t]);
  });
});
