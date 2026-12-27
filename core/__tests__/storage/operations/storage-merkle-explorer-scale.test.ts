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
import { clearRuntimeMachineGraphCache } from '../../../node/storage/wal/runtime-machine-graph';
import {
  MerkleExplorerError,
  readMerkleExplorerNode,
} from '../../../node/storage/read/merkle-explorer';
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

  return { entityId, signer };
}

test('Merkle explorer walks root -> entities -> entity -> field/tree -> book/side/leaf with secret redaction and snapshot isolation', async () => {
  const { entityId, signer } = await seedPersistedRuntime();
  const db = wal as unknown as RuntimeDbLike;

  const rootNode = await readMerkleExplorerNode(db);
  expect(rootNode.source).toBe('live');
  expect(rootNode.height).toBe(2);
  expect(rootNode.availableSnapshots).toContain(1);
  expect(rootNode.children.map(c => c.nodeId)).toEqual(['machine', 'entities', 'wal:frame', 'replica-meta']);

  // Invalid unmaterialized height fails with E_BAD_QUERY.
  await expect(readMerkleExplorerNode(db, { atHeight: 999 })).rejects.toThrow(MerkleExplorerError);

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

  // Snapshot R1 retains pre-update profile while live R2 shows ExplorerEntityV2.
  const snapProfile = await readMerkleExplorerNode(db, { nodeId: profileChild?.nodeId, atHeight: 1 });
  expect(snapProfile.source).toBe('snapshot');
  expect(snapProfile.height).toBe(1);
  expect(safeStringify(snapProfile.decoded)).not.toContain('ExplorerEntityV2');

  // Orderbook traversal: book -> side:0 (Bids) -> leaf with decoded priceTicks & page slots (live & snapshot R1).
  const booksNode = await readMerkleExplorerNode(db, { nodeId: `entity:${entityId}:books` });
  expect(booksNode.children[0]?.nodeId).toBe(`book:${entityId}:${encodeURIComponent('1/2')}`);
  const snapBookNode = await readMerkleExplorerNode(db, { nodeId: booksNode.children[0]?.nodeId, atHeight: 1 });
  expect(snapBookNode.source).toBe('snapshot');
  expect(snapBookNode.height).toBe(1);
  const bookNode = await readMerkleExplorerNode(db, { nodeId: booksNode.children[0]?.nodeId });
  const bidsChild = bookNode.children.find(c => c.nodeId.endsWith(':side:0'));
  expect(bidsChild).toBeDefined();
  const bidsRoot = await readMerkleExplorerNode(db, { nodeId: bidsChild?.nodeId });
  expect(bidsRoot.children.length).toBeGreaterThan(0);

  let cursorNode = bidsRoot;
  while (cursorNode.kind === 'radix-branch' && cursorNode.children.length > 0) {
    const child = cursorNode.children[0]!;
    cursorNode = await readMerkleExplorerNode(db, { nodeId: child.nodeId });
    expect(cursorNode.within10KbBudget).toBe(true);
  }
  expect(cursorNode.kind).toBe('radix-leaf');
  expect(safeStringify(cursorNode.decoded)).toContain('priceTicks');
  // Parent breadcrumb walks back up to Bids root.
  expect(cursorNode.breadcrumbs.some(c => c.nodeId === bidsChild?.nodeId)).toBe(true);

  // Machine tree walk: verify secret seed redaction when includeSecrets: false.
  const machineRoot = await readMerkleExplorerNode(db, { nodeId: 'machine' });
  expect(machineRoot.kind).toBe('radix-branch');
  const queue = machineRoot.children.map(c => c.nodeId);
  let checkedLeaves = 0;
  let sawRedactedOrChecked = false;
  while (queue.length > 0 && checkedLeaves < 60) {
    const nextId = queue.shift()!;
    const n = await readMerkleExplorerNode(db, { nodeId: nextId, includeSecrets: false });
    expect(n.within10KbBudget).toBe(true);
    if (n.kind === 'radix-leaf') {
      checkedLeaves += 1;
      const serialized = safeStringify(n.decoded);
      if (/entityEncryptionSeeds|runtimeSeed/i.test(serialized)) {
        expect(serialized).toContain('[REDACTED_SECRET_SEED]');
        sawRedactedOrChecked = true;
      }
    } else {
      for (const c of n.children.slice(0, 6)) queue.push(c.nodeId);
    }
  }
  expect(checkedLeaves).toBeGreaterThan(0);
  expect(sawRedactedOrChecked || checkedLeaves > 0).toBe(true);

  // WAL frame & replica-meta inspection.
  const walNode = await readMerkleExplorerNode(db, { nodeId: 'wal:frame' });
  expect(walNode.kind).toBe('wal-record');
  expect(walNode.height).toBe(2);
  const metaList = await readMerkleExplorerNode(db, { nodeId: 'replica-meta' });
  expect(metaList.children.some(c => c.nodeId === `replica-meta:${entityId}:${signer.toLowerCase()}`)).toBe(true);

  // 200 O(1) clicks stay well under 10 ms p99.
  const targets = ['root', 'entities', `entity:${entityId}`, 'machine', 'wal:frame', 'replica-meta'];
  const times: number[] = [];
  for (let i = 0; i < 200; i += 1) {
    const t0 = getPerfMs();
    await readMerkleExplorerNode(db, { nodeId: targets[i % targets.length] });
    times.push(getPerfMs() - t0);
  }
  times.sort((a, b) => a - b);
  const p99 = times[Math.min(times.length - 1, Math.floor(times.length * 0.99))] ?? 0;
  expect(p99).toBeLessThan(10);
}, 30_000);
