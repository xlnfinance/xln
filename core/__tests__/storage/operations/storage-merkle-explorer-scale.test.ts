import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Level } from 'level';

import {
  createEmptyEnv,
  enqueueRuntimeInput,
  processRuntime,
} from '../../../runtime';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../account/crypto';
import { generateLazyEntityId } from '../../../entity/factory';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';
import { createTestJReplica } from '../../helpers/j-replica';
import { safeStringify } from '../../../protocol/serialization';
import { getPerfMs } from '../../../support/time';
import { saveRuntimeFrameToStorage } from '../../../node/storage';
import {
  KEY_SNAPSHOT_GRAPH,
  STORAGE_SCHEMA_VERSION,
  keyLiveAccount,
  keyLiveAccountField,
  keyLiveAccountFieldChunk,
  keyLiveEntity,
  keyLiveEntityField,
  keyLiveEntityFieldChunk,
  keyLiveReplicaMeta,
  keySnapshotManifest,
} from '../../../node/storage/keys';
import { encodeBuffer } from '../../../node/storage/codec/codec';
import { encodeTaggedField } from '../../../node/storage/schema/nodes/tagged-field-layout';
import { decodeEntityGraphManifest } from '../../../node/storage/schema/entity/layout';
import { STORAGE_ENTITY_FIELD_TAG } from '../../../node/storage/schema/entity/field-tags';
import { STORAGE_ACCOUNT_FIELD_TAG } from '../../../node/storage/schema/account-field-tags';
import { clearRuntimeMachineGraphCache, prepareRuntimeMachineGraphRows } from '../../../node/storage/wal/runtime-machine-graph';
import {
  MerkleExplorerError,
  readMerkleExplorerNode,
} from '../../../node/diagnostics/merkle-explorer';
import { redactMerkleValue } from '../../../node/diagnostics/merkle-explorer/redact';
import { resolveRuntimeAdapterRead } from '../../../node/api/runtime-adapter/resolve';
import { createBook, commitBookOverlay, applyCommand, replaceOrderbookPair } from '../../../books/swap';
import { mergeOverlayRecordsIntoEnv } from '../../../node/storage/schema/overlay-docs';
import type { RuntimeDbLike } from '../../../node/storage/types';

const openDb = async (dir: string): Promise<Level<Buffer, Buffer>> => {
  const level = new Level<Buffer, Buffer>(dir, { keyEncoding: 'buffer', valueEncoding: 'buffer' });
  await level.open();
  return level;
};

let root: string;
let wal: Level<Buffer, Buffer>;
let current: Level<Buffer, Buffer>;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'xln-merkle-explorer-'));
  [wal, current] = await Promise.all([openDb(join(root, 'wal')), openDb(join(root, 'current'))]);
});

afterEach(async () => {
  clearRuntimeMachineGraphCache(wal as unknown as RuntimeDbLike);
  await Promise.all([wal.close(), current.close()]);
  rmSync(root, { recursive: true, force: true });
});

async function seedPersistedRuntime() {
  const seed = 'merkle explorer scale test alpha beta gamma';
  const env = createEmptyEnv(seed, 1);
  env.dbNamespace = `merkle-explorer-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  env.quietRuntimeLogs = true;
  env.runtimeConfig = { ...env.runtimeConfig, storage: { enabled: false } };
  const signer = deriveSignerAddressSync(seed, '1');
  registerSignerKey(env, signer, deriveSignerKeySync(seed, '1'));
  const jurisdiction = {
    name: 'merkle-explorer-j',
    address: 'browservm://merkle-explorer-j',
    depositoryAddress: '0x000000000000000000000000000000000000dead',
    entityRegistryAddress: '0x000000000000000000000000000000000000beef',
    chainId: 31_337,
  };
  env.activeJurisdiction = jurisdiction.name;
  env.state.jReplicas.set(
    jurisdiction.name,
    createTestJReplica({
      name: jurisdiction.name,
      chainId: jurisdiction.chainId,
      contracts: {
        depository: jurisdiction.depositoryAddress,
        entityRegistry: jurisdiction.entityRegistryAddress,
      },
    }),
  );
  const entityId = generateLazyEntityId([signer], 1n).toLowerCase();
  enqueueRuntimeInput(env, {
    runtimeTxs: [createTestEntityImportRuntimeTx(env, {
      entityId,
      signerId: signer,
      data: {
        isProposer: true,
        config: {
          mode: 'proposer-based',
          threshold: 1n,
          validators: [signer],
          shares: { [signer]: 1n },
          jurisdiction,
        },
      },
    })],
    entityInputs: [],
  });
  await processRuntime(env, []);

  const replica = [...env.state.eReplicas.values()][0];
  if (!replica) throw new Error('TEST_ENTITY_REPLICA_MISSING');

  // Attach a real orderbook onto EntityState before save(1) so snapshot R1 and live R2 both persist it canonically.
  let book = createBook({ bucketWidthTicks: 10n, maxOrders: 100, stpPolicy: 1 });
  for (let i = 0; i < 6; i += 1) {
    book = commitBookOverlay(applyCommand(book, {
      kind: 0,
      ownerId: entityId,
      orderId: `bid-${i}`,
      side: 0,
      tif: 0,
      postOnly: true,
      priceTicks: 100n + BigInt(i),
      qtyLots: 5n,
    }).state);
  }
  const orderbookExt = {
    books: new Map(),
    orderPairs: new Map(),
    pairDimensions: new Map(),
    referrals: new Map(),
    hubProfile: {
      entityId,
      name: 'ExplorerHub',
      spreadDistribution: {
        makerBps: 0,
        takerBps: 10_000,
        hubBps: 0,
        makerReferrerBps: 0,
        takerReferrerBps: 0,
      },
      referenceTokenId: 1,
      usdQuoteAuthorityEntityId: entityId,
      minTradeSize: 0n,
    },
  };
  replaceOrderbookPair(orderbookExt as never, '1/2', book);
  replica.state = { ...replica.state, orderbookExt: orderbookExt as never };
  mergeOverlayRecordsIntoEnv(env, [
    { family: 'entity', entityId },
    { family: 'book', entityId, pairId: '1/2' },
  ]);

  env.runtimeConfig = {
    ...env.runtimeConfig,
    storage: {
      enabled: true,
      snapshotPeriodFrames: 1,
      retainSnapshots: Number.MAX_SAFE_INTEGER,
      materializePeriodFrames: 1,
      canonicalHashPeriodFrames: 1,
      accountMerkleRadix: 16 as const,
    },
  };
  const save = async (height: number) => {
    env.state.height = height;
    env.state.timestamp = height * 1_000;
    await saveRuntimeFrameToStorage({
      entityContexts: new Map(),
      env,
      tryOpenDb: async () => true,
      getRuntimeDb: () => current as unknown as RuntimeDbLike,
      tryOpenRuntimeWalDb: async () => true,
      getRuntimeWalDb: () => wal as unknown as RuntimeDbLike,
      getPerfMs,
      formatPerfMs: ms => `${ms.toFixed(1)}ms`,
    });
  };
  await save(1);

  // Advance height 2 with an entity profile update so snapshot height 1 and live height 2 diverge.
  replica.state = {
    ...replica.state,
    profile: { ...replica.state.profile, name: 'ExplorerEntityV2' },
  };
  mergeOverlayRecordsIntoEnv(env, [{ family: 'entity', entityId }]);
  await save(2);

  return { env, entityId, signer, seed };
}

const SENTINELS = {
  jBatchWatchSeed: 'SENTINEL_JBATCH_WATCH_SEED_9f1a',
  jBatchSig: 'SENTINEL_JBATCH_SIG_7c2b',
  jBatchStarterArgs: 'SENTINEL_JBATCH_STARTER_ARGS_5d3c',
  jBatchRevealSecret: 'SENTINEL_JBATCH_REVEAL_SECRET_4e4d',
  jBatchFullSecret: 'SENTINEL_JBATCH_FULL_SECRET_3f5e',
  jBatchRevealWitness: 'SENTINEL_JBATCH_REVEAL_WITNESS_2a6f',
  jBatchEncoded: 'SENTINEL_JBATCH_ENCODED_1b70',
  accountWatchSeed: 'SENTINEL_ACCOUNT_WATCH_SEED_8c81',
  accountMempoolSecret: 'SENTINEL_ACCOUNT_MEMPOOL_HTLC_SECRET_7d92',
  accountPendingInputSeed: 'SENTINEL_ACCOUNT_PENDING_INPUT_WATCH_SEED_6ea3',
  publicSecretHash: 'PUBLIC_HASH_OK_0xaaaa',
  publicLockId: 'PUBLIC_LOCK_ID_OK_77',
} as const;

async function writeSyntheticSecretNodes(entityId: string, peerId: string) {
  // 1. Add jBatchState (tag 18) with all compact-view sensitive fields onto the persisted Entity manifest.
  const entityRootKey = keyLiveEntity(entityId);
  const entityRaw = await wal.get(entityRootKey);
  if (!entityRaw) throw new Error('TEST_ENTITY_ROOT_MISSING');
  const entityManifest = decodeEntityGraphManifest(entityRaw);
  const entityFieldKeys = {
    field: (tag: number) => keyLiveEntityField(entityId, tag),
    chunk: (tag: number, index: number) => keyLiveEntityFieldChunk(entityId, tag, index),
  };
  const jBatchField = encodeTaggedField(entityFieldKeys, STORAGE_ENTITY_FIELD_TAG.jBatchState, {
    batch: {
      disputeStarts: [{
        watchSeed: SENTINELS.jBatchWatchSeed,
        sig: SENTINELS.jBatchSig,
        starterInitialArguments: SENTINELS.jBatchStarterArgs,
      }],
      revealSecrets: [{
        lockId: SENTINELS.publicLockId,
        secretHash: SENTINELS.publicSecretHash,
        secret: SENTINELS.jBatchRevealSecret,
      }],
      hashLadderRegistrations: [{
        witness: {
          fullSecret: SENTINELS.jBatchFullSecret,
          reveals: [SENTINELS.jBatchRevealWitness],
        },
      }],
    },
    sentBatch: {
      encodedBatch: SENTINELS.jBatchEncoded,
    },
  });
  const nextEntityFields = [
    ...entityManifest.fields
      .filter(f => f.tag !== STORAGE_ENTITY_FIELD_TAG.jBatchState)
      .map(({ tag, valueHash, byteLength, chunkCount }) => ({ tag, valueHash, byteLength, chunkCount })),
    jBatchField.descriptor,
  ].sort((a, b) => a.tag - b.tag);
  for (const row of jBatchField.rows) await wal.put(row.key, row.value);
  await wal.put(entityRootKey, encodeBuffer({
    schemaVersion: STORAGE_SCHEMA_VERSION,
    fields: nextEntityFields,
    trees: entityManifest.trees,
  }));

  // 2. Write a synthetic Account manifest carrying watchSeed (4), mempool htlc_resolve (6), pendingAccountInput (18).
  const accountFieldKeys = {
    field: (tag: number) => keyLiveAccountField(entityId, peerId, tag),
    chunk: (tag: number, index: number) => keyLiveAccountFieldChunk(entityId, peerId, tag, index),
  };
  const watchSeedField = encodeTaggedField(accountFieldKeys, STORAGE_ACCOUNT_FIELD_TAG['state.watchSeed'], SENTINELS.accountWatchSeed);
  const mempoolField = encodeTaggedField(accountFieldKeys, STORAGE_ACCOUNT_FIELD_TAG.mempool, [{
    type: 'htlc_resolve',
    data: {
      lockId: SENTINELS.publicLockId,
      secretHash: SENTINELS.publicSecretHash,
      hasSecret: true,
      secret: SENTINELS.accountMempoolSecret,
    },
  }]);
  const pendingInputField = encodeTaggedField(accountFieldKeys, STORAGE_ACCOUNT_FIELD_TAG.pendingAccountInput, {
    proposal: {
      proofBody: {
        watchSeed: SENTINELS.accountPendingInputSeed,
        secretAckPending: true,
      },
    },
  });
  const accountFields = [watchSeedField, mempoolField, pendingInputField].sort((a, b) => a.descriptor.tag - b.descriptor.tag);
  for (const field of accountFields) {
    for (const row of field.rows) await wal.put(row.key, row.value);
  }
  await wal.put(keyLiveAccount(entityId, peerId), encodeBuffer({
    version: 4,
    fields: accountFields.map(f => f.descriptor),
    trees: [],
  }));
}

test('Merkle explorer walks root -> entities -> entity -> field/tree -> book/side/leaf with snapshot 0x35 keys and matching edgeHash', async () => {
  const { env, entityId, signer, seed } = await seedPersistedRuntime();
  const db = wal as unknown as RuntimeDbLike;

  const rootNode = await readMerkleExplorerNode(db);
  expect(rootNode.source).toBe('live');
  expect(rootNode.height).toBe(2);
  expect(rootNode.liveHeight).toBe(2);
  expect(rootNode.availableSnapshots).toContain(1);
  expect(rootNode.children.map(c => c.nodeId)).toEqual(['machine', 'entities', 'wal:frame', 'replica-meta']);

  // Invalid unmaterialized height, malformed board path, empty book side, and trailing segments fail with E_BAD_QUERY.
  await expect(readMerkleExplorerNode(db, { atHeight: 999 })).rejects.toThrow(MerkleExplorerError);
  await expect(readMerkleExplorerNode(db, { nodeId: `entity:${entityId}:board:n:ff` }))
    .rejects.toMatchObject({ code: 'E_BAD_QUERY' });
  await expect(readMerkleExplorerNode(db, { nodeId: `book:${entityId}:${encodeURIComponent('1/2')}:side:` }))
    .rejects.toMatchObject({ code: 'E_BAD_QUERY' });
  await expect(readMerkleExplorerNode(db, { nodeId: 'machine:b:00:extra' }))
    .rejects.toMatchObject({ code: 'E_BAD_QUERY' });
  await expect(readMerkleExplorerNode(db, { nodeId: 'entities', limit: Number.NaN })).resolves.toMatchObject({ nodeId: 'entities' });

  // Entities pagination & manifest inspection.
  const entitiesNode = await readMerkleExplorerNode(db, { nodeId: 'entities', limit: 1 });
  expect(entitiesNode.children).toHaveLength(1);
  expect(entitiesNode.children[0]?.nodeId).toBe(`entity:${entityId}`);

  const entityNode = await readMerkleExplorerNode(db, { nodeId: `entity:${entityId}` });
  expect(entityNode.within10KbBudget).toBe(true);
  expect(entityNode.children.some(c => c.nodeId === `entity:${entityId}:accounts`)).toBe(true);
  expect(entityNode.children.some(c => c.nodeId === `entity:${entityId}:books`)).toBe(true);

  const profileChild = entityNode.children.find(c => c.label.includes('field:profile'));
  expect(profileChild).toBeDefined();
  const liveProfile = await readMerkleExplorerNode(db, { nodeId: profileChild?.nodeId });
  expect(liveProfile.within10KbBudget).toBe(true);
  expect(safeStringify(liveProfile.decoded)).toContain('ExplorerEntityV2');

  // Snapshot R1 retains pre-update profile, reports liveHeight=2, and uses physical 0x35 snapshot key/tag.
  const snapProfile = await readMerkleExplorerNode(db, { nodeId: profileChild?.nodeId, atHeight: 1 });
  expect(snapProfile.source).toBe('snapshot');
  expect(snapProfile.height).toBe(1);
  expect(snapProfile.liveHeight).toBe(2);
  expect(snapProfile.tag).toBe(KEY_SNAPSHOT_GRAPH);
  expect(snapProfile.physicalKeyHex?.startsWith('0x35')).toBe(true);
  expect(safeStringify(snapProfile.decoded)).not.toContain('ExplorerEntityV2');

  // Orderbook traversal: leaf hash MUST equal parent branch child edgeHash.
  const booksNode = await readMerkleExplorerNode(db, { nodeId: `entity:${entityId}:books` });
  expect(booksNode.children[0]?.nodeId).toBe(`book:${entityId}:${encodeURIComponent('1/2')}`);
  const snapBookNode = await readMerkleExplorerNode(db, { nodeId: booksNode.children[0]?.nodeId, atHeight: 1 });
  expect(snapBookNode.source).toBe('snapshot');
  expect(snapBookNode.height).toBe(1);
  expect(snapBookNode.liveHeight).toBe(2);
  const bookNode = await readMerkleExplorerNode(db, { nodeId: booksNode.children[0]?.nodeId });
  const bidsChild = bookNode.children.find(c => c.nodeId.endsWith(':side:0'));
  expect(bidsChild).toBeDefined();
  const bidsRoot = await readMerkleExplorerNode(db, { nodeId: bidsChild?.nodeId });
  expect(bidsRoot.hash).toBe(bidsChild?.hash);
  expect(bidsRoot.children.length).toBeGreaterThan(0);

  // Empty 0-leaf Ask side returns a valid empty branch instead of E_NOT_FOUND.
  const asksRoot = await readMerkleExplorerNode(db, { nodeId: `book:${entityId}:${encodeURIComponent('1/2')}:side:1` });
  expect(asksRoot.kind).toBe('radix-branch');
  expect(asksRoot.leafCount).toBe(0);
  expect(asksRoot.children).toEqual([]);

  let cursorNode = bidsRoot;
  let parentChildEdgeHash: string | null = null;
  while (cursorNode.kind === 'radix-branch' && cursorNode.children.length > 0) {
    const child = cursorNode.children[0]!;
    parentChildEdgeHash = child.hash;
    cursorNode = await readMerkleExplorerNode(db, { nodeId: child.nodeId });
    expect(cursorNode.within10KbBudget).toBe(true);
  }
  expect(cursorNode.kind).toBe('radix-leaf');
  expect(parentChildEdgeHash).not.toBeNull();
  expect(cursorNode.hash).toBe(parentChildEdgeHash);
  expect(cursorNode.breadcrumbs.at(-1)?.hash).toBe(parentChildEdgeHash);
  expect(safeStringify(cursorNode.decoded)).toContain('priceTicks');
  expect(cursorNode.breadcrumbs.some(c => c.nodeId === bidsChild?.nodeId)).toBe(true);

  // Machine tree BFS: find a real secret seed leaf without an arbitrary slice cap and verify redaction + rawHex null.
  const machineRoot = await readMerkleExplorerNode(db, { nodeId: 'machine' });
  expect(machineRoot.kind).toBe('radix-branch');
  const queue = machineRoot.children.map(c => c.nodeId);
  let checkedLeaves = 0;
  let sawRedactedSeedLeaf = false;
  while (queue.length > 0) {
    const nextId = queue.shift()!;
    const n = await readMerkleExplorerNode(db, { nodeId: nextId, includeSecrets: false });
    expect(n.within10KbBudget).toBe(true);
    if (n.kind === 'radix-leaf') {
      checkedLeaves += 1;
      const serialized = safeStringify(n.decoded);
      expect(serialized).not.toContain(seed);
      if (/entityEncryptionSeeds|runtimeSeed/i.test(serialized)) {
        expect(serialized).toContain('[REDACTED_SECRET_SEED]');
        expect(n.rawHex).toBeNull();
        sawRedactedSeedLeaf = true;
      }
    } else {
      for (const c of n.children) queue.push(c.nodeId);
    }
  }
  expect(checkedLeaves).toBeGreaterThan(0);
  expect(sawRedactedSeedLeaf).toBe(true);

  // WAL frame & replica-meta inspection: rawHex is stripped when includeSecrets: false.
  const walRedacted = await readMerkleExplorerNode(db, { nodeId: 'wal:frame', includeSecrets: false });
  expect(walRedacted.kind).toBe('wal-record');
  expect(walRedacted.height).toBe(2);
  expect(walRedacted.rawHex).toBeNull();
  const walFull = await readMerkleExplorerNode(db, { nodeId: 'wal:frame', includeSecrets: true });
  expect(walFull.rawHex).not.toBeNull();
  const metaList = await readMerkleExplorerNode(db, { nodeId: 'replica-meta' });
  expect(metaList.children.some(c => c.nodeId === `replica-meta:${entityId}:${signer.toLowerCase()}`)).toBe(true);

  // Non-vacuous secret redaction counterexamples via direct reader AND RuntimeAdapter route.
  const peerId = `0x${'22'.repeat(32)}`;
  await writeSyntheticSecretNodes(entityId, peerId);
  const adapterCtx = {
    env,
    readMerkleNode: (options: Parameters<typeof readMerkleExplorerNode>[1]) => readMerkleExplorerNode(db, options),
  };

  const jBatchDirect = await readMerkleExplorerNode(db, {
    nodeId: `entity:${entityId}:field:${STORAGE_ENTITY_FIELD_TAG.jBatchState}`,
    includeSecrets: false,
  });
  const jBatchAdapter = await resolveRuntimeAdapterRead<typeof jBatchDirect>(
    adapterCtx,
    'storage/merkle',
    { q: `entity:${entityId}:field:${STORAGE_ENTITY_FIELD_TAG.jBatchState}` },
  );
  for (const res of [jBatchDirect, jBatchAdapter]) {
    expect(res.rawHex).toBeNull();
    const json = safeStringify(res.decoded);
    for (const secret of [
      SENTINELS.jBatchWatchSeed,
      SENTINELS.jBatchSig,
      SENTINELS.jBatchStarterArgs,
      SENTINELS.jBatchRevealSecret,
      SENTINELS.jBatchFullSecret,
      SENTINELS.jBatchRevealWitness,
      SENTINELS.jBatchEncoded,
    ]) {
      expect(json).not.toContain(secret);
    }
    expect(json).toContain(SENTINELS.publicLockId);
    expect(json).toContain(SENTINELS.publicSecretHash);
  }

  for (const [tag, secret] of [
    [STORAGE_ACCOUNT_FIELD_TAG['state.watchSeed'], SENTINELS.accountWatchSeed],
    [STORAGE_ACCOUNT_FIELD_TAG.mempool, SENTINELS.accountMempoolSecret],
    [STORAGE_ACCOUNT_FIELD_TAG.pendingAccountInput, SENTINELS.accountPendingInputSeed],
  ] as const) {
    const nodeId = `account:${entityId}:${peerId}:field:${tag}`;
    const direct = await readMerkleExplorerNode(db, { nodeId, includeSecrets: false });
    const viaAdapter = await resolveRuntimeAdapterRead<typeof direct>(adapterCtx, 'storage/merkle', { q: nodeId });
    for (const res of [direct, viaAdapter]) {
      expect(res.rawHex).toBeNull();
      const json = safeStringify(res.decoded);
      expect(json).not.toContain(secret);
    }
    if (tag === STORAGE_ACCOUNT_FIELD_TAG.mempool) {
      expect(safeStringify(viaAdapter.decoded)).toContain(SENTINELS.publicSecretHash);
      expect(safeStringify(viaAdapter.decoded)).toContain('"hasSecret":true');
    }
    if (tag === STORAGE_ACCOUNT_FIELD_TAG.pendingAccountInput) {
      expect(safeStringify(viaAdapter.decoded)).toContain('"secretAckPending":true');
    }
  }

  // Live head skew metadata: save unmaterialized frame R3 (materializePeriodFrames=100).
  env.runtimeConfig = {
    ...env.runtimeConfig,
    storage: { ...env.runtimeConfig.storage, materializePeriodFrames: 100, snapshotPeriodFrames: 100 },
  };
  env.state.height = 3;
  env.state.timestamp = 3_000;
  await saveRuntimeFrameToStorage({
    entityContexts: new Map(),
    env,
    tryOpenDb: async () => true,
    getRuntimeDb: () => current as unknown as RuntimeDbLike,
    tryOpenRuntimeWalDb: async () => true,
    getRuntimeWalDb: () => wal as unknown as RuntimeDbLike,
    getPerfMs,
    formatPerfMs: ms => `${ms.toFixed(1)}ms`,
  });
  const skewedRoot = await readMerkleExplorerNode(db, { nodeId: 'root' });
  expect(safeStringify(skewedRoot.decoded)).toContain('"headHeight":3');
  expect(safeStringify(skewedRoot.decoded)).toContain('"materializedHeight":2');
  const skewedMeta = await readMerkleExplorerNode(db, { nodeId: 'replica-meta' });
  expect(safeStringify(skewedMeta.decoded)).toContain('"headHeight":3');
  expect(safeStringify(skewedMeta.decoded)).toContain('"materializedHeight":2');
  // Explicit snapshot read at publishedSnapshotHeight (2) while live head moved to 3 uses immutable snapshot source.
  const explicitSnap = await readMerkleExplorerNode(db, { nodeId: 'root', atHeight: 2 });
  expect(explicitSnap.source).toBe('snapshot');
  expect(explicitSnap.height).toBe(2);
  expect(explicitSnap.liveHeight).toBe(2);
  // Unpublished snapshot manifest (height > head.latestSnapshotHeight) is hidden and rejected.
  await wal.put(keySnapshotManifest(5), encodeBuffer({ height: 5 }));
  const afterUnpublished = await readMerkleExplorerNode(db, { nodeId: 'root' });
  expect(afterUnpublished.availableSnapshots).not.toContain(5);
  await expect(readMerkleExplorerNode(db, { nodeId: 'root', atHeight: 5 }))
    .rejects.toMatchObject({ code: 'E_BAD_QUERY' });

  // Prototype-lookup namespace injection fails with E_BAD_QUERY (never E_INTERNAL).
  await expect(readMerkleExplorerNode(db, { nodeId: `entity:${entityId}:tree:constructor` }))
    .rejects.toMatchObject({ code: 'E_BAD_QUERY' });
  await expect(readMerkleExplorerNode(db, { nodeId: `account:${entityId}:${peerId}:tree:toString` }))
    .rejects.toMatchObject({ code: 'E_BAD_QUERY' });

  // DAG reuse in redactMerkleValue must redact every reference to the same object.
  const sharedSecret = { secret: 'SENTINEL_DAG_SECRET_aa11' };
  const dagResult = redactMerkleValue([sharedSecret, sharedSecret], false);
  expect(dagResult.redacted).toBe(true);
  expect(safeStringify(dagResult.value)).not.toContain('SENTINEL_DAG_SECRET_aa11');

  // cross_pull_close.data.binary (fullSecret / reveals) must be redacted in Account mempool.
  const crossPullBinary = '0x' + 'de'.repeat(32) + 'beef';
  const mempoolCrossPullKeys = {
    field: (tag: number) => keyLiveAccountField(entityId, peerId, tag),
    chunk: (tag: number, index: number) => keyLiveAccountFieldChunk(entityId, peerId, tag, index),
  };
  const crossPullField = encodeTaggedField(mempoolCrossPullKeys, STORAGE_ACCOUNT_FIELD_TAG.mempool, [{
    type: 'cross_pull_close',
    data: { binary: crossPullBinary, lockId: SENTINELS.publicLockId },
  }]);
  for (const row of crossPullField.rows) await wal.put(row.key, row.value);
  await wal.put(keyLiveAccount(entityId, peerId), encodeBuffer({
    version: 4,
    fields: [crossPullField.descriptor],
    trees: [],
  }));
  const crossPullRes = await resolveRuntimeAdapterRead<typeof jBatchDirect>(
    adapterCtx,
    'storage/merkle',
    { q: `account:${entityId}:${peerId}:field:${STORAGE_ACCOUNT_FIELD_TAG.mempool}` },
  );
  expect(crossPullRes.rawHex).toBeNull();
  expect(safeStringify(crossPullRes.decoded)).not.toContain(crossPullBinary);
  expect(safeStringify(crossPullRes.decoded)).toContain(SENTINELS.publicLockId);

  // Chunked field (> 10 KB) reports chunk-0 key as physicalKeyHex instead of nonexistent base key.
  const chunkedProfileKeys = {
    field: (tag: number) => keyLiveEntityField(entityId, tag),
    chunk: (tag: number, index: number) => keyLiveEntityFieldChunk(entityId, tag, index),
  };
  const chunkedField = encodeTaggedField(chunkedProfileKeys, STORAGE_ENTITY_FIELD_TAG.profile, {
    name: 'ChunkedEntity',
    bio: 'x'.repeat(16_000),
  });
  expect(chunkedField.descriptor.chunkCount).toBeGreaterThan(1);
  const baseEntityRaw = await wal.get(keyLiveEntity(entityId));
  if (!baseEntityRaw) throw new Error('TEST_ENTITY_ROOT_MISSING');
  const baseManifest = decodeEntityGraphManifest(baseEntityRaw);
  for (const row of chunkedField.rows) await wal.put(row.key, row.value);
  await wal.put(keyLiveEntity(entityId), encodeBuffer({
    schemaVersion: STORAGE_SCHEMA_VERSION,
    fields: [
      ...baseManifest.fields
        .filter(f => f.tag !== STORAGE_ENTITY_FIELD_TAG.profile)
        .map(({ tag, valueHash, byteLength, chunkCount }) => ({ tag, valueHash, byteLength, chunkCount })),
      chunkedField.descriptor,
    ].sort((a, b) => a.tag - b.tag),
    trees: baseManifest.trees,
  }));
  const chunkedRes = await readMerkleExplorerNode(db, {
    nodeId: `entity:${entityId}:field:${STORAGE_ENTITY_FIELD_TAG.profile}`,
  });
  expect(chunkedRes.physicalKeyHex).toBe(`0x${keyLiveEntityFieldChunk(entityId, STORAGE_ENTITY_FIELD_TAG.profile, 0).toString('hex')}`);

  // Restore original non-chunked profile for integrity mutation test below.
  await wal.put(keyLiveEntity(entityId), baseEntityRaw);
  for (let i = 0; i < chunkedField.descriptor.chunkCount; i += 1) {
    await wal.del(keyLiveEntityFieldChunk(entityId, STORAGE_ENTITY_FIELD_TAG.profile, i));
  }

  // Runtime machine leaf atoms from pendingCommittedJOutbox must redact encodedBatch, rawTransaction,
  // competingTransactions, sig, starterInitialArguments, and reveals (both direct and via RuntimeAdapter).
  const machineSentinels = {
    encodedBatch: '0xaa' + '11'.repeat(16),
    rawTransaction: '0xbb' + '22'.repeat(16),
    competingTx: '0xcc' + '33'.repeat(16),
    sig: '0xdd' + '44'.repeat(16),
    starterArgs: '0xee' + '55'.repeat(16),
    revealAtom: '0xff' + '66'.repeat(16),
  };
  const outboxMachine = prepareRuntimeMachineGraphRows({
    infrastructure: {
      pendingCommittedJOutbox: [{
        jurisdiction: 'test-j',
        jTxs: [{
          data: {
            encodedBatch: machineSentinels.encodedBatch,
            runtimeSubmitAttempt: {
              rawTransaction: machineSentinels.rawTransaction,
              competingTransactions: [machineSentinels.competingTx],
            },
            disputeStarts: [{
              sig: machineSentinels.sig,
              starterInitialArguments: machineSentinels.starterArgs,
            }],
            witness: {
              reveals: [machineSentinels.revealAtom],
            },
          },
        }],
      }],
    },
  });
  const machineDb = new Level<Buffer, Buffer>(join(root, 'machine-redact'), { keyEncoding: 'buffer', valueEncoding: 'buffer' });
  await machineDb.open();
  try {
    for (const row of outboxMachine.rows) await machineDb.put(row.key, row.value);
    const machineHeadKey = Buffer.from([0x20]);
    const headRaw = await wal.get(machineHeadKey);
    if (!headRaw) throw new Error('TEST_HEAD_MISSING');
    await machineDb.put(machineHeadKey, headRaw);
    const mDb = machineDb as unknown as RuntimeDbLike;
    const mAdapterCtx = {
      env,
      readMerkleNode: (options: Parameters<typeof readMerkleExplorerNode>[1]) => readMerkleExplorerNode(mDb, options),
    };
    const mRoot = await readMerkleExplorerNode(mDb, { nodeId: 'machine' });
    const mQueue = mRoot.children.map(c => c.nodeId);
    let mLeaves = 0;
    const mRedactedPaths: string[] = [];
    while (mQueue.length > 0) {
      const id = mQueue.shift()!;
      const direct = await readMerkleExplorerNode(mDb, { nodeId: id, includeSecrets: false });
      const viaAdapter = await resolveRuntimeAdapterRead<typeof direct>(mAdapterCtx, 'storage/merkle', { q: id });
      if (direct.kind === 'radix-leaf') {
        mLeaves += 1;
        for (const res of [direct, viaAdapter]) {
          const text = safeStringify(res.decoded);
          for (const secret of Object.values(machineSentinels)) {
            expect(text).not.toContain(secret);
          }
          if (text.includes('[redacted]') || text.includes('[REDACTED_SECRET_SEED]')) {
            expect(res.rawHex).toBeNull();
            mRedactedPaths.push(text);
          }
        }
      } else {
        for (const c of direct.children) mQueue.push(c.nodeId);
      }
    }
    expect(mLeaves).toBeGreaterThanOrEqual(6);
    expect(mRedactedPaths.length).toBeGreaterThanOrEqual(12);
  } finally {
    clearRuntimeMachineGraphCache(machineDb as unknown as RuntimeDbLike);
    await machineDb.close();
  }

  // replica-meta (0x26) carrying crossPullClose and materializeCrossJurisdictionClear binary reveals
  // must redact `binary` and null `rawHex` (both direct and via RuntimeAdapter), while preserving empty `0x`.
  const rmCrossPull = '0x' + 'ab'.repeat(32) + '1111';
  const rmMatClear = '0x' + 'cd'.repeat(32) + '2222';
  const rmKey = keyLiveReplicaMeta(entityId, signer.toLowerCase());
  const rmOrig = await wal.get(rmKey);
  await wal.put(rmKey, encodeBuffer({
    certifiedFrameHead: {
      frame: {
        txs: [
          { type: 'crossPullClose', data: { binary: rmCrossPull, orderId: 'rm-1' } },
          { type: 'materializeCrossJurisdictionClear', data: { binary: rmMatClear, orderId: 'rm-2' } },
          { type: 'crossPullClose', data: { binary: '0x', orderId: 'rm-empty' } },
        ],
      },
    },
  }));
  const rmNodeId = `replica-meta:${entityId}:${signer.toLowerCase()}`;
  const rmDirect = await readMerkleExplorerNode(db, { nodeId: rmNodeId, includeSecrets: false });
  const rmAdapter = await resolveRuntimeAdapterRead<typeof rmDirect>(adapterCtx, 'storage/merkle', { q: rmNodeId });
  for (const res of [rmDirect, rmAdapter]) {
    expect(res.rawHex).toBeNull();
    const json = safeStringify(res.decoded);
    expect(json).not.toContain(rmCrossPull);
    expect(json).not.toContain(rmMatClear);
    expect(json).toContain('rm-1');
    expect(json).toContain('rm-2');
    expect(json).toContain('rm-empty');
    expect(json).toContain('"binary":"0x"');
  }
  // Multibyte UTF-8 bound: 140_000 Cyrillic characters (~280 KB > 256 KiB) must truncate.
  const cyrillicValue = '\u042f'.repeat(140_000);
  await wal.put(rmKey, encodeBuffer({ note: cyrillicValue }));
  const rmBig = await readMerkleExplorerNode(db, { nodeId: rmNodeId, includeSecrets: false });
  const rmBigDecoded = rmBig.decoded as Record<string, unknown>;
  const rmBigTarget = (rmBigDecoded['meta'] ?? rmBigDecoded) as Record<string, unknown>;
  expect(rmBigTarget['truncated']).toBe(true);
  expect(Number(rmBigTarget['serializedBytes'])).toBeGreaterThan(256 * 1024);
  if (rmOrig) await wal.put(rmKey, rmOrig);

  // 200 O(1) clicks stay well under CI-safe 50 ms p99.
  const targets = ['root', 'entities', `entity:${entityId}`, 'machine', 'wal:frame', 'replica-meta'];
  const times: number[] = [];
  for (let i = 0; i < 200; i += 1) {
    const t0 = getPerfMs();
    await readMerkleExplorerNode(db, { nodeId: targets[i % targets.length] });
    times.push(getPerfMs() - t0);
  }
  times.sort((a, b) => a - b);
  const p99 = times[Math.min(times.length - 1, Math.floor(times.length * 0.99))] ?? 0;
  expect(p99).toBeLessThan(50);

  // Field integrity check: mutating 1 byte of a persisted field row must fail loudly.
  const profileFieldKey = keyLiveEntityField(entityId, STORAGE_ENTITY_FIELD_TAG.profile);
  const originalProfileRaw = await wal.get(profileFieldKey);
  if (!originalProfileRaw || originalProfileRaw.byteLength === 0) throw new Error('TEST_PROFILE_FIELD_MISSING');
  const corrupted = Buffer.from(originalProfileRaw);
  corrupted[corrupted.byteLength - 1] = (corrupted[corrupted.byteLength - 1] ?? 0) ^ 0xff;
  await wal.put(profileFieldKey, corrupted);
  await expect(readMerkleExplorerNode(db, { nodeId: profileChild?.nodeId }))
    .rejects.toThrow('STORAGE_ENTITY_FIELD_HASH_MISMATCH');
}, 30_000);
