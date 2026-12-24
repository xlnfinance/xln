import { expect, test } from 'bun:test';

import { computeEntityAccountValueHash } from '../../../entity/consensus/state-root';
import { PersistentEntityAccountMap } from '../../../entity/state/persistent-account-map';
import { PersistentEntityCollectionMap } from '../../../entity/state/persistent-collection-map';
import { initCrontab, scheduleHook } from '../../../entity/scheduler';
import type { ScheduledHook } from '../../../entity/scheduler/types';
import type { EntityState, PaybookEntry } from '../../../entity/types';
import { encodeBuffer } from '../../../node/storage/codec/codec';
import { createSnapshot, readSnapshotDocs } from '../../../node/storage/database/lifecycle';
import {
  KEY_HEAD,
  KEY_LIVE_ENTITY_BRANCH,
  KEY_LIVE_ENTITY_FIELD,
  KEY_LIVE_ENTITY_LEAF,
  KEY_LIVE_REPLICA_META,
  KEY_SNAPSHOT_GRAPH,
  KEY_SNAPSHOT_REPLICA_META,
  STORAGE_SCHEMA_VERSION,
  keyLiveAccount,
  keyLiveBook,
  keyLiveEntity,
  keyLiveEntityField,
  keyRuntimeMachineLeaf,
} from '../../../node/storage/keys';
import { inspectSnapshotGraphRows } from '../../../node/storage/read/integrity/snapshot-graph';
import { verifyLiveStorageIntegrity } from '../../../node/storage/read/integrity/live';
import { loadEntityStatesAtHeightFromStorage } from '../../../node/storage/read/read';
import { hydrateEntityStatesFromDocs } from '../../../node/storage/read/hydration';
import { STORAGE_ENTITY_FIELD_TAG } from '../../../node/storage/schema/entity/field-tags';
import {
  decodeEntityGraphManifest,
  prepareEntityStorageLayout,
  readEntityStorageLayout,
} from '../../../node/storage/schema/entity/layout';
import { MAX_STORAGE_TREE_ROW_BYTES } from '../../../node/storage/schema/radix-graph-codec';
import type { StorageHead } from '../../../node/storage/types';
import { validateStorageEntityCoreDocValue } from '../../../node/storage/schema/schema-state-docs';
import { MemoryRuntimeDb } from '../../fixtures/storage/memory-runtime-db';

const entityId = `0x${'31'.repeat(32)}`;
const counterpartyId = `0x${'32'.repeat(32)}`;
const validatorId = `0x${'51'.repeat(20)}`;

const payment = (index: number): PaybookEntry => ({
  hashlock: `0x${index.toString(16).padStart(64, '0')}`,
  amount: BigInt(index + 1),
  createdTimestamp: index + 1,
});

const state = (routes = 1, bioBytes = 0): EntityState => ({
  entityId,
  height: 1,
  timestamp: 1_000,
  nonces: new Map(),
  proposals: new Map(),
  config: {
    mode: 'proposer-based',
    threshold: 1n,
    validators: [validatorId],
    shares: { [validatorId]: 1n },
  },
  reserves: new Map(),
  accounts: PersistentEntityAccountMap.empty(entityId, computeEntityAccountValueHash),
  deferredAccountProposals: PersistentEntityCollectionMap.from(new Map([
    [counterpartyId, `0x${'61'.repeat(32)}`],
  ])),
  settlementContinuations: PersistentEntityCollectionMap.from(new Map([[
    counterpartyId,
    {
      workspaceHash: `0x${'62'.repeat(32)}`,
      actions: [{ type: 'r2r', toEntityId: counterpartyId, tokenId: 1, amount: 2n }],
      broadcast: false,
    },
  ]])),
  lastFinalizedJHeight: 0,
  entityEncryptionPublicKey: `0x${'41'.repeat(32)}`,
  profile: { name: 'entity-graph', isHub: true, avatar: '', bio: 'x'.repeat(bioBytes), website: '' },
  paybook: {
    entries: PersistentEntityCollectionMap.from(new Map(
      Array.from({ length: routes }, (_, index) => {
        const entry = payment(index);
        return [entry.hashlock, entry];
      }),
    ), 'paybookHashlock'),
    feesEarned: 0n,
  },
});

const head = (): StorageHead => ({
  schemaVersion: STORAGE_SCHEMA_VERSION,
  latestHeight: 1,
  latestMaterializedHeight: 1,
  latestSnapshotHeight: 0,
  snapshotPeriodFrames: 100,
  retainSnapshots: 10,
  epochMaxBytes: Number.MAX_SAFE_INTEGER,
  accountMerkleRadix: 16,
  epochReplayBytes: 0,
  retainedWalBytes: 0,
});

const stateWithHooks = (count: number): EntityState => {
  const next = state();
  next.crontabState = initCrontab();
  for (let index = 0; index < count; index += 1) {
    scheduleHook(next.crontabState, {
      id: `watchdog:${index}`,
      triggerAt: 10_000 + index,
      type: 'watchdog',
      data: {},
    });
  }
  return next;
};

const install = async (
  db: MemoryRuntimeDb,
  next: EntityState,
  previous?: EntityState,
) => {
  const layout = prepareEntityStorageLayout(entityId, keyLiveEntity(entityId), next, previous);
  const batch = db.batch();
  for (const key of layout.dels) batch.del(key);
  for (const row of layout.puts) batch.put(row.key, row.value);
  await batch.write();
  return layout;
};

test('Entity checkpoint rows stay bounded and exact Patricia paths are dirty-only', async () => {
  const db = new MemoryRuntimeDb();
  const previous = state(256, 25_000);
  const initial = await install(db, previous);
  expect(Math.max(...initial.puts.map(row => row.value.byteLength)))
    .toBeLessThan(MAX_STORAGE_TREE_ROW_BYTES);
  expect(initial.puts.some(row => row.key[0] === KEY_LIVE_ENTITY_FIELD && row.key.byteLength === 38))
    .toBeTrue();

  const changedHashlock = payment(128).hashlock;
  const nextEntries = (previous.paybook.entries as PersistentEntityCollectionMap<PaybookEntry>)
    .updated(changedHashlock, { ...payment(128), amount: 999n });
  const next = { ...previous, height: 2, paybook: { ...previous.paybook, entries: nextEntries } };
  const changed = await install(db, next, previous);
  const initialTreeRows = initial.puts.filter(row =>
    row.key[0] === KEY_LIVE_ENTITY_BRANCH || row.key[0] === KEY_LIVE_ENTITY_LEAF);
  const changedTreeRows = changed.puts.filter(row =>
    row.key[0] === KEY_LIVE_ENTITY_BRANCH || row.key[0] === KEY_LIVE_ENTITY_LEAF);
  expect(changedTreeRows.length).toBeGreaterThan(0);
  expect(changedTreeRows.length).toBeLessThan(initialTreeRows.length / 4);

  const restored = await readEntityStorageLayout(db, entityId, keyLiveEntity(entityId));
  expect(restored?.doc.height).toBe(2);
  expect(restored?.doc.profile.bio.length).toBe(25_000);
  expect(restored?.doc.paybook.entries.get(changedHashlock)?.amount).toBe(999n);
  expect(restored?.doc.deferredAccountProposals?.get(counterpartyId)).toBe(`0x${'61'.repeat(32)}`);
  expect(restored?.doc.settlementContinuations?.get(counterpartyId)?.workspaceHash)
    .toBe(`0x${'62'.repeat(32)}`);
  // Rust `validate_settlement_collections` refuses the same stored deposit into the owner's own Account.
  const withDeposit = (counterparty: string) => ({
    ...restored!.doc,
    settlementContinuations: new Map([[counterpartyId, {
      workspaceHash: `0x${'62'.repeat(32)}`,
      actions: [{ type: 'r2c', counterpartyId: counterparty, tokenId: 1, amount: 1n }],
      broadcast: false,
    }]]),
  });
  validateStorageEntityCoreDocValue(withDeposit(counterpartyId));
  expect(() => validateStorageEntityCoreDocValue(withDeposit(entityId))).toThrow('SETTLEMENT_CONTINUATION_ENTITY_INVALID:0');
});

test('Entity snapshot copies and relinks its graph without live rows', async () => {
  const source = new MemoryRuntimeDb();
  const snapshot = new MemoryRuntimeDb();
  const expected = state(32);
  await install(source, expected);
  const headBatch = snapshot.batch();
  headBatch.put(KEY_HEAD, encodeBuffer(head()));
  await headBatch.write();

  const created = await createSnapshot(source, snapshot, 1, 1_000);
  const restored = await readSnapshotDocs(snapshot, 1);
  const entity = restored.find(
    (doc): doc is Extract<(typeof restored)[number], { family: 'entity' }> => doc.family === 'entity',
  );
  expect(entity?.value.paybook.entries.size).toBe(32);
  expect(snapshot.rows.has(keyLiveEntity(entityId).toString('hex'))).toBeFalse();
  const graphKeys = [...snapshot.rows.keys()].filter(key =>
    Number.parseInt(key.slice(0, 2), 16) === KEY_SNAPSHOT_GRAPH);
  expect(await inspectSnapshotGraphRows(snapshot, 1)).toBe(graphKeys.length);
  expect(created.docCount).toBe(graphKeys.length + 1);
});

test('a snapshot takes the Runtime machine and replica metadata from its source, not from its target', async () => {
  const source = new MemoryRuntimeDb();
  const target = new MemoryRuntimeDb();
  const metaKey = Buffer.concat([Buffer.from([KEY_LIVE_REPLICA_META]), Buffer.alloc(64, 1)]);
  const machineKey = keyRuntimeMachineLeaf(Buffer.from([1]));
  for (const [db, value] of [[source, 'source'], [target, 'stale']] as const) {
    const batch = db.batch();
    for (const key of [metaKey, machineKey]) batch.put(key, Buffer.from(value));
    if (db === target) batch.put(KEY_HEAD, encodeBuffer(head()));
    await batch.write();
  }

  await createSnapshot(source, target, 1, 1_000);
  const copied = [...target.rows].filter(([key]) =>
    [KEY_SNAPSHOT_GRAPH, KEY_SNAPSHOT_REPLICA_META].includes(Number.parseInt(key.slice(0, 2), 16)));
  expect(copied.map(([, value]) => value.toString())).toEqual(['source', 'source']);
});

test('a checkpoint Account or book without its Entity is refused, not dropped', () => {
  for (const orphan of [
    { family: 'account', entityId, counterpartyId, value: {} },
    { family: 'book', entityId, pairId: '1/2', value: {} },
  ]) {
    expect(() => hydrateEntityStatesFromDocs([orphan as never]))
      .toThrow(`STORAGE_CHECKPOINT_ENTITY_DOC_MISSING:${orphan.family}:${entityId}`);
  }
});

test('the latest state refuses a live Account or book row whose Entity is missing', async () => {
  const stranger = `0x${'77'.repeat(32)}`;
  for (const [family, key] of [
    ['account', keyLiveAccount(stranger, counterpartyId)],
    ['book', keyLiveBook(stranger, '1/2')],
  ] as const) {
    const db = new MemoryRuntimeDb();
    const batch = db.batch();
    batch.put(KEY_HEAD, encodeBuffer(head()));
    batch.put(key, Buffer.from([1]));
    await batch.write();
    await expect(loadEntityStatesAtHeightFromStorage({
      env: {} as never,
      tryOpenDb: async () => true,
      getRuntimeDb: () => db,
    })).rejects.toThrow(`STORAGE_CHECKPOINT_ENTITY_DOC_MISSING:${family}:${stranger}`);
  }
});

test('growing crontab hooks persist as bounded dirty Patricia rows', async () => {
  const db = new MemoryRuntimeDb();
  const previous = stateWithHooks(256);
  const initial = await install(db, previous);
  expect(Math.max(...initial.puts.map(row => row.value.byteLength)))
    .toBeLessThan(MAX_STORAGE_TREE_ROW_BYTES);

  const previousHooks = previous.crontabState?.hooks;
  if (!(previousHooks instanceof PersistentEntityCollectionMap)) {
    throw new Error('TEST_CRONTAB_HOOK_TREE_REQUIRED');
  }
  const changedHook: ScheduledHook = {
    id: 'watchdog:128',
    triggerAt: 99_999,
    type: 'watchdog',
    data: {},
  };
  const next: EntityState = {
    ...previous,
    height: 2,
    crontabState: {
      tasks: previous.crontabState.tasks,
      hooks: previousHooks.updated(changedHook.id, changedHook),
    },
  };
  const changed = await install(db, next, previous);
  const initialTreeRows = initial.puts.filter(row =>
    row.key[0] === KEY_LIVE_ENTITY_BRANCH || row.key[0] === KEY_LIVE_ENTITY_LEAF);
  const changedTreeRows = changed.puts.filter(row =>
    row.key[0] === KEY_LIVE_ENTITY_BRANCH || row.key[0] === KEY_LIVE_ENTITY_LEAF);
  expect(changedTreeRows.length).toBeGreaterThan(0);
  expect(changedTreeRows.length).toBeLessThan(initialTreeRows.length / 4);

  const restored = await readEntityStorageLayout(db, entityId, keyLiveEntity(entityId));
  expect(restored?.doc.crontabState?.hooks.size).toBe(256);
  expect(restored?.doc.crontabState?.hooks.get(changedHook.id)).toEqual(changedHook);
});

test('a manifest with a retired field tag is refused', () => {
  const manifest = (tag: number): Buffer => encodeBuffer({
    schemaVersion: STORAGE_SCHEMA_VERSION,
    fields: [{ tag, valueHash: `0x${'11'.repeat(32)}`, byteLength: 1, chunkCount: 0 }],
    trees: [],
  });
  expect(decodeEntityGraphManifest(manifest(STORAGE_ENTITY_FIELD_TAG.accountCreditPolicies)).fields).toHaveLength(1);
  for (const tag of [32, 33, 41, 42]) {
    expect(() => decodeEntityGraphManifest(manifest(tag))).toThrow(`STORAGE_ENTITY_MANIFEST_FIELD_TAG:${tag}`);
  }
});

test('live integrity rejects an Entity field row absent from its manifest', async () => {
  const db = new MemoryRuntimeDb();
  await install(db, state());
  const batch = db.batch();
  batch.put(keyLiveEntityField(entityId, 0xfe), encodeBuffer('orphan'));
  await batch.write();
  await expect(verifyLiveStorageIntegrity(db)).rejects.toThrow(
    'STORAGE_ENTITY_FIELD_OWNER_MISSING',
  );
});
