import { expect, test } from 'bun:test';

import { createDefaultDelta } from '../../../account/state/delta';
import { computeAccountStateRoot } from '../../../account/commitment/state-root';
import {
  PersistentAccountStateMap,
  requirePersistentAccountStateMap,
} from '../../../account/state/persistent-state-map';
import { encodeBuffer } from '../../../node/storage/codec/codec';
import { createSnapshot, readSnapshotDocs } from '../../../node/storage/database/lifecycle';
import {
  KEY_HEAD,
  KEY_LIVE_ACCOUNT_BRANCH,
  KEY_LIVE_ACCOUNT_FIELD,
  KEY_LIVE_ACCOUNT_LEAF,
  KEY_SNAPSHOT_GRAPH,
  STORAGE_SCHEMA_VERSION,
  keyLiveAccount,
  keyLiveAccountBranch,
  keySnapshotAccount,
  keySnapshotGraph,
  parseSnapshotGraphKey,
} from '../../../node/storage/keys';
import { inspectSnapshotGraphRows } from '../../../node/storage/read/integrity/snapshot-graph';
import {
  MAX_INLINE_STORAGE_VALUE_BYTES,
  prepareAccountStorageLayout,
  readAccountStorageLayout,
} from '../../../node/storage/schema/account-layout';
import type { AccountTx } from '../../../types/account';
import type { StorageHead } from '../../../node/storage/types';
import { MemoryRuntimeDb } from '../../fixtures/storage/memory-runtime-db';
import { makeAccount } from '../../helpers/cross-j';

const entityId = `0x${'11'.repeat(32)}`;
const counterpartyId = `0x${'22'.repeat(32)}`;

const payment = (index: number): AccountTx => ({
  type: 'direct_payment',
  data: {
    tokenId: 1,
    amount: BigInt(index + 1),
    route: [entityId, counterpartyId],
    deliveryMode: 'direct',
    fromEntityId: entityId,
    toEntityId: counterpartyId,
    description: `chunked-payment-${index}`,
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

test('Account snapshot copies and relinks the exact Patricia graph without live rows', async () => {
  const source = new MemoryRuntimeDb();
  const snapshot = new MemoryRuntimeDb();
  const account = makeAccount(entityId, counterpartyId);
  account.state.deltas = requirePersistentAccountStateMap(account.state.deltas, 'deltas')
    .updated(7, createDefaultDelta(7));
  const rootKey = keyLiveAccount(entityId, counterpartyId);
  const layout = await prepareAccountStorageLayout(
    source,
    entityId,
    counterpartyId,
    rootKey,
    account,
  );
  const liveBatch = source.batch();
  for (const row of layout.puts) liveBatch.put(row.key, row.value);
  await liveBatch.write();
  const headBatch = snapshot.batch();
  headBatch.put(KEY_HEAD, encodeBuffer(head()));
  await headBatch.write();

  const created = await createSnapshot(source, snapshot, 1, 1_000);
  const restored = await readSnapshotDocs(snapshot, 1);
  const accountDoc = restored.find(
    (doc): doc is Extract<(typeof restored)[number], { family: 'account' }> =>
      doc.family === 'account',
  );
  expect(accountDoc?.value).toEqual(account);
  expect(snapshot.rows.has(rootKey.toString('hex'))).toBeFalse();
  const graphKeys = [...snapshot.rows.keys()].filter(key =>
    Number.parseInt(key.slice(0, 2), 16) === KEY_SNAPSHOT_GRAPH);
  expect(graphKeys.length).toBeGreaterThan(0);
  expect(await inspectSnapshotGraphRows(snapshot, 1)).toBe(graphKeys.length);
  expect(created.docCount).toBe(graphKeys.length + 1);

  const corruptKey = graphKeys.at(-1);
  if (!corruptKey) throw new Error('TEST_SNAPSHOT_ACCOUNT_GRAPH_MISSING');
  snapshot.rows.get(corruptKey)![0] ^= 0xff;
  await expect(readSnapshotDocs(snapshot, 1)).rejects.toThrow();
});

test('first independently materialized Account delta uses one namespace owner and recovers exact root', async () => {
  const db = new MemoryRuntimeDb();
  const rootKey = keyLiveAccount(entityId, counterpartyId);
  const deltas = (changed: boolean) => Array.from({ length: 32 }, (_, index) => {
    const tokenId = index + 1;
    const delta = createDefaultDelta(tokenId);
    delta.offdelta = BigInt(tokenId + (changed && tokenId === 17 ? 1 : 0));
    return [tokenId, delta] as const;
  });
  const previous = makeAccount(entityId, counterpartyId);
  previous.state.deltas = PersistentAccountStateMap.fromEntries('deltas', deltas(false));
  const initial = await prepareAccountStorageLayout(
    db,
    entityId,
    counterpartyId,
    rootKey,
    previous,
  );
  const initialBatch = db.batch();
  for (const row of initial.puts) initialBatch.put(row.key, row.value);
  await initialBatch.write();

  // Rust materialization authors a fresh Account object rather than mutating
  // the cached TS replica. Its independently reconstructed tree must still
  // share the namespace options owner required for a dirty-path diff.
  const next = makeAccount(entityId, counterpartyId);
  next.state.deltas = PersistentAccountStateMap.fromEntries('deltas', deltas(true));
  const incremental = await prepareAccountStorageLayout(
    db,
    entityId,
    counterpartyId,
    rootKey,
    next,
    previous,
  );
  const initialTreeRows = initial.puts.filter(row =>
    row.key[0] === KEY_LIVE_ACCOUNT_BRANCH || row.key[0] === KEY_LIVE_ACCOUNT_LEAF);
  const incrementalTreeRows = incremental.puts.filter(row =>
    row.key[0] === KEY_LIVE_ACCOUNT_BRANCH || row.key[0] === KEY_LIVE_ACCOUNT_LEAF);
  expect(incrementalTreeRows.length).toBeGreaterThan(0);
  expect(incrementalTreeRows.length).toBeLessThan(initialTreeRows.length);

  const incrementalBatch = db.batch();
  for (const key of incremental.dels) incrementalBatch.del(key);
  for (const row of incremental.puts) incrementalBatch.put(row.key, row.value);
  await incrementalBatch.write();
  const recovered = await readAccountStorageLayout(db, entityId, counterpartyId, rootKey);
  if (recovered === null) throw new Error('TEST_ACCOUNT_STORAGE_RECOVERY_REQUIRED');
  expect(computeAccountStateRoot(recovered.doc.state)).toBe(computeAccountStateRoot(next.state));
  expect(recovered.doc.state.deltas.get(17)?.offdelta).toBe(18n);
});

test('large Account envelope fields use bounded static-key chunks and round-trip exactly', async () => {
  const db = new MemoryRuntimeDb();
  const account = makeAccount(entityId, counterpartyId);
  account.mempool = Array.from({ length: 1_000 }, (_, index) => payment(index));
  const rootKey = keyLiveAccount(entityId, counterpartyId);
  const layout = await prepareAccountStorageLayout(
    db,
    entityId,
    counterpartyId,
    rootKey,
    account,
  );
  const batch = db.batch();
  for (const row of layout.puts) batch.put(row.key, row.value);
  await batch.write();

  const fieldRows = layout.puts.filter(row => row.key[0] === KEY_LIVE_ACCOUNT_FIELD);
  expect(fieldRows.some(row => row.key.byteLength === 70)).toBeTrue();
  expect(Math.max(...fieldRows.map(row => row.value.byteLength)))
    .toBeLessThan(MAX_INLINE_STORAGE_VALUE_BYTES);
  expect((await readAccountStorageLayout(db, entityId, counterpartyId, rootKey))?.doc.mempool)
    .toEqual(account.mempool);

  const chunkRow = fieldRows.find(row => row.key.byteLength === 70);
  if (!chunkRow) throw new Error('TEST_ACCOUNT_FIELD_CHUNK_MISSING');
  const chunkHex = chunkRow.key.toString('hex');
  db.rows.delete(chunkHex);
  await expect(readAccountStorageLayout(db, entityId, counterpartyId, rootKey))
    .rejects.toThrow('STORAGE_ACCOUNT_FIELD_CHUNK_MISSING');
  const corruptChunk = Buffer.from(chunkRow.value);
  corruptChunk[0] ^= 0xff;
  db.rows.set(chunkHex, corruptChunk);
  await expect(readAccountStorageLayout(db, entityId, counterpartyId, rootKey))
    .rejects.toThrow('STORAGE_ACCOUNT_FIELD_HASH_MISMATCH');
});

test('snapshot graph verification rejects an orphan row', async () => {
  const source = new MemoryRuntimeDb();
  const snapshot = new MemoryRuntimeDb();
  const account = makeAccount(entityId, counterpartyId);
  const rootKey = keyLiveAccount(entityId, counterpartyId);
  const layout = await prepareAccountStorageLayout(
    source,
    entityId,
    counterpartyId,
    rootKey,
    account,
  );
  const liveBatch = source.batch();
  for (const row of layout.puts) liveBatch.put(row.key, row.value);
  await liveBatch.write();
  const headBatch = snapshot.batch();
  headBatch.put(KEY_HEAD, encodeBuffer(head()));
  await headBatch.write();
  await createSnapshot(source, snapshot, 1, 1_000);

  const graphHex = [...snapshot.rows.keys()].find(key => {
    if (Number.parseInt(key.slice(0, 2), 16) !== KEY_SNAPSHOT_GRAPH) return false;
    const liveTag = parseSnapshotGraphKey(Buffer.from(key, 'hex')).liveKey[0];
    return liveTag === KEY_LIVE_ACCOUNT_BRANCH || liveTag === KEY_LIVE_ACCOUNT_LEAF;
  });
  if (!graphHex) throw new Error('TEST_SNAPSHOT_ACCOUNT_GRAPH_MISSING');
  const graphKey = Buffer.from(graphHex, 'hex');
  const orphanLiveKey = Buffer.from(graphKey.subarray(9));
  orphanLiveKey[1] ^= 0xff;
  const orphanKey = keySnapshotGraph(1, orphanLiveKey);
  const batch = snapshot.batch();
  batch.put(orphanKey, Buffer.from(snapshot.rows.get(graphHex)!));
  await batch.write();

  await expect(inspectSnapshotGraphRows(snapshot, 1)).rejects.toThrow(
    'STORAGE_SNAPSHOT_GRAPH_OWNER_MISSING',
  );
});

test('snapshot graph verification rejects an Account namespace absent from its header', async () => {
  const source = new MemoryRuntimeDb();
  const snapshot = new MemoryRuntimeDb();
  const account = makeAccount(entityId, counterpartyId);
  const rootKey = keyLiveAccount(entityId, counterpartyId);
  const layout = await prepareAccountStorageLayout(
    source,
    entityId,
    counterpartyId,
    rootKey,
    account,
  );
  const liveBatch = source.batch();
  for (const row of layout.puts) liveBatch.put(row.key, row.value);
  await liveBatch.write();
  const headBatch = snapshot.batch();
  headBatch.put(KEY_HEAD, encodeBuffer(head()));
  await headBatch.write();
  await createSnapshot(source, snapshot, 1, 1_000);

  const unknownNamespaceLiveKey = keyLiveAccountBranch(
    entityId,
    counterpartyId,
    0xfe,
    [0],
  );
  const batch = snapshot.batch();
  batch.put(
    keySnapshotGraph(1, unknownNamespaceLiveKey),
    encodeBuffer({ children: [] }),
  );
  await batch.write();

  await expect(inspectSnapshotGraphRows(snapshot, 1)).rejects.toThrow(
    'STORAGE_SNAPSHOT_GRAPH_ACCOUNT_NAMESPACE_UNDECLARED',
  );
});

test('snapshot graph verification typeguards the owning Account header', async () => {
  const source = new MemoryRuntimeDb();
  const snapshot = new MemoryRuntimeDb();
  const account = makeAccount(entityId, counterpartyId);
  const rootKey = keyLiveAccount(entityId, counterpartyId);
  const layout = await prepareAccountStorageLayout(
    source,
    entityId,
    counterpartyId,
    rootKey,
    account,
  );
  const liveBatch = source.batch();
  for (const row of layout.puts) liveBatch.put(row.key, row.value);
  await liveBatch.write();
  const headBatch = snapshot.batch();
  headBatch.put(KEY_HEAD, encodeBuffer(head()));
  await headBatch.write();
  await createSnapshot(source, snapshot, 1, 1_000);

  const corruptHeader = snapshot.batch();
  corruptHeader.put(
    keySnapshotAccount(1, entityId, counterpartyId),
    encodeBuffer({ version: 1, envelope: {}, trees: [], unexpected: true }),
  );
  await corruptHeader.write();

  await expect(inspectSnapshotGraphRows(snapshot, 1)).rejects.toThrow(
    'STORAGE_ACCOUNT_MANIFEST_FIELDS',
  );
});
