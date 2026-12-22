import type { RuntimeReplica } from '../../../runtime/types';
import {
  KEY_FRAME,
  KEY_BOUNDED_VALUE_CHUNK,
  KEY_RUNTIME_OUTPUT_BODY,
  KEY_RUNTIME_OUTPUT_INDEX,
  KEY_ENTITY_CONTEXT_PAYLOAD,
  KEY_RUNTIME_MACHINE_BRANCH,
  KEY_RUNTIME_MACHINE_LEAF,
  KEY_LIVE_ACCOUNT,
  KEY_LIVE_ACCOUNT_BRANCH,
  KEY_LIVE_ACCOUNT_FIELD,
  KEY_LIVE_ACCOUNT_LEAF,
  KEY_LIVE_BOOK,
  KEY_LIVE_BOOK_BRANCH,
  KEY_LIVE_BOOK_LEAF,
  KEY_LIVE_ENTITY,
  KEY_LIVE_ENTITY_BRANCH,
  KEY_LIVE_ENTITY_FIELD,
  KEY_LIVE_ENTITY_LEAF,
  KEY_LIVE_REPLICA_META,
  KEY_CERTIFIED_BOARD_NODE,
  KEY_ACCOUNT_J_CLAIM_NODE,
  KEY_SNAPSHOT_ACCOUNT,
  KEY_SNAPSHOT_BOOK,
  KEY_SNAPSHOT_ENTITY,
  KEY_SNAPSHOT_MANIFEST,
  KEY_SNAPSHOT_REPLICA_META,
  KEY_SNAPSHOT_GRAPH,
} from '../keys';
import { readRequiredRaw, iterateKeys, measurePrefixBytes } from '../database/level';
import { listSnapshotHeights } from '../database/lifecycle';
import { readStorageHead } from './read';
import type { NamespaceBytes, RuntimeDbLike, StorageDebugStats } from '../types';
import { requireStorageDbOpen } from '../commit/availability';

const measureBoundedValueChunks = async (db: RuntimeDbLike) => {
  const total = { count: 0, bytes: 0, maxValueBytes: 0 };
  for await (const key of iterateKeys(db, { prefix: Buffer.from([KEY_BOUNDED_VALUE_CHUNK]) })) {
    const value = await readRequiredRaw(db, key);
    total.count += 1;
    total.bytes += key.byteLength + value.byteLength;
    total.maxValueBytes = Math.max(total.maxValueBytes, value.byteLength);
  }
  return total;
};

/** Every measured namespace once, grouped by the byte total it counts towards. */
const PREFIX_GROUPS = {
  live: {
    entity: KEY_LIVE_ENTITY,
    entityField: KEY_LIVE_ENTITY_FIELD,
    entityBranch: KEY_LIVE_ENTITY_BRANCH,
    entityLeaf: KEY_LIVE_ENTITY_LEAF,
    account: KEY_LIVE_ACCOUNT,
    accountField: KEY_LIVE_ACCOUNT_FIELD,
    accountBranch: KEY_LIVE_ACCOUNT_BRANCH,
    accountLeaf: KEY_LIVE_ACCOUNT_LEAF,
    book: KEY_LIVE_BOOK,
    bookBranch: KEY_LIVE_BOOK_BRANCH,
    bookLeaf: KEY_LIVE_BOOK_LEAF,
    replicaMeta: KEY_LIVE_REPLICA_META,
  },
  snapshot: {
    manifest: KEY_SNAPSHOT_MANIFEST,
    entity: KEY_SNAPSHOT_ENTITY,
    account: KEY_SNAPSHOT_ACCOUNT,
    book: KEY_SNAPSHOT_BOOK,
    replicaMeta: KEY_SNAPSHOT_REPLICA_META,
    graph: KEY_SNAPSHOT_GRAPH,
  },
  wal: {
    frame: KEY_FRAME,
    outputIndex: KEY_RUNTIME_OUTPUT_INDEX,
    outputBody: KEY_RUNTIME_OUTPUT_BODY,
    entityContext: KEY_ENTITY_CONTEXT_PAYLOAD,
    machineBranch: KEY_RUNTIME_MACHINE_BRANCH,
    machineLeaf: KEY_RUNTIME_MACHINE_LEAF,
    certifiedBoardNode: KEY_CERTIFIED_BOARD_NODE,
    accountJClaimNode: KEY_ACCOUNT_J_CLAIM_NODE,
  },
} as const;

const measureGroup = async <Name extends string>(db: RuntimeDbLike, prefixes: Readonly<Record<Name, number>>) => {
  const names = Object.keys(prefixes) as Name[];
  const measured = await Promise.all(names.map(name => measurePrefixBytes(db, Buffer.from([prefixes[name]]))));
  return {
    of: Object.fromEntries(names.map((name, index) => [name, measured[index]])) as Record<Name, NamespaceBytes>,
    bytes: measured.reduce((total, stats) => total + stats.bytes, 0),
    maxValueBytes: Math.max(...measured.map(stats => stats.maxValueBytes)),
  };
};

export const inspectStorage = async (options: {
  env: RuntimeReplica;
  tryOpenDb: (env: RuntimeReplica) => Promise<boolean>;
  getRuntimeDb: (env: RuntimeReplica) => RuntimeDbLike;
}): Promise<StorageDebugStats | null> => {
  await requireStorageDbOpen(
    () => options.tryOpenDb(options.env),
    'storage-inspection',
  );
  const db = options.getRuntimeDb(options.env);
  // Reject incompatible durable bytes before scanning any storage namespace.
  const head = await readStorageHead(db);
  const [live, snapshot, wal, chunks, snapshotHeights] = await Promise.all([
    measureGroup(db, PREFIX_GROUPS.live),
    measureGroup(db, PREFIX_GROUPS.snapshot),
    measureGroup(db, PREFIX_GROUPS.wal),
    measureBoundedValueChunks(db),
    listSnapshotHeights(db),
  ]);
  const walBytes = wal.bytes + chunks.bytes + snapshot.bytes;

  return {
    head,
    frameCount: wal.of.frame.count,
    snapshotHeights,
    liveEntityCount: live.of.entity.count,
    liveAccountCount: live.of.account.count,
    liveAccountFieldCount: live.of.accountField.count,
    liveAccountFieldBytes: live.of.accountField.bytes,
    liveBookCount: live.of.book.count,
    accountGraphLeafCount: live.of.accountLeaf.count,
    certifiedBoardNodeCount: wal.of.certifiedBoardNode.count,
    certifiedBoardNodeBytes: wal.of.certifiedBoardNode.bytes,
    frameBytes: wal.of.frame.bytes,
    boundedValueCount: chunks.count,
    boundedValueBytes: chunks.bytes,
    snapshotBytes: snapshot.bytes,
    liveBytes: live.bytes,
    walBytes,
    totalBytes: walBytes + live.bytes,
    maxFrameBytes: wal.of.frame.maxValueBytes,
    maxPhysicalValueBytes: Math.max(
      live.maxValueBytes, snapshot.maxValueBytes, wal.maxValueBytes, chunks.maxValueBytes,
    ),
    maxSnapshotBytes: snapshot.maxValueBytes,
  };
};
