/**
 * Read-only projection of one snapshot's typed graph as ordinary live keys.
 * This keeps Account hydration canonical: snapshots and live storage use the
 * same exact decoders, while only the physical key namespace differs.
 * Human-audit importance: 98/100 — a snapshot must restore without live rows.
 */
import {
  KEY_BOUNDED_VALUE_CHUNK,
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
  KEY_RUNTIME_MACHINE_BRANCH,
  KEY_RUNTIME_MACHINE_LEAF,
  keySnapshotGraph,
  parseBoundedValueChunkKey,
  parseSnapshotGraphKey,
  snapshotKeyForLiveKey,
} from '../keys';
import { iterateKeys } from './level';
import type { RuntimeDbLike } from '../types';

const isAccountGraphKey = (key: Buffer): boolean =>
  key[0] === KEY_LIVE_ACCOUNT_FIELD ||
  key[0] === KEY_LIVE_ACCOUNT_BRANCH ||
  key[0] === KEY_LIVE_ACCOUNT_LEAF;

const isBookGraphKey = (key: Buffer): boolean =>
  key[0] === KEY_LIVE_BOOK_BRANCH ||
  key[0] === KEY_LIVE_BOOK_LEAF;

const isEntityGraphKey = (key: Buffer): boolean =>
  key[0] === KEY_LIVE_ENTITY_FIELD ||
  key[0] === KEY_LIVE_ENTITY_BRANCH ||
  key[0] === KEY_LIVE_ENTITY_LEAF;

const isRuntimeMachineGraphKey = (key: Buffer): boolean =>
  key[0] === KEY_RUNTIME_MACHINE_BRANCH || key[0] === KEY_RUNTIME_MACHINE_LEAF;

/** A graph row or one continuation of a chunked graph row, both copied verbatim. */
export const isRuntimeMachineGraphPhysicalKey = (key: Buffer): boolean =>
  isRuntimeMachineGraphKey(key) || (
    key[0] === KEY_BOUNDED_VALUE_CHUNK &&
    isRuntimeMachineGraphKey(parseBoundedValueChunkKey(key).ownerKey)
  );

/** Exact inverse key view used only while decoding a retained snapshot. */
const createSnapshotGraphView = (
  db: RuntimeDbLike,
  height: number,
  code: string,
  isGraphKey: (key: Buffer) => boolean,
  isReadableKey: (key: Buffer) => boolean,
  toSnapshotKey: (height: number, liveKey: Buffer) => Buffer,
): RuntimeDbLike => ({
  get: (key: Buffer) => {
    if (!isReadableKey(key)) throw new Error(`${code}_KEY_UNSUPPORTED:${key.toString('hex')}`);
    return db.get(toSnapshotKey(height, key));
  },
  batch: () => { throw new Error('STORAGE_SNAPSHOT_GRAPH_VIEW_READ_ONLY'); },
  keys: async function* (options) {
    const gte = options?.gte;
    const lt = options?.lt;
    if (!gte || !isGraphKey(gte)) throw new Error(`${code}_RANGE_INVALID`);
    for await (const key of iterateKeys(db, {
      gte: keySnapshotGraph(height, gte),
      ...(lt ? { lt: keySnapshotGraph(height, lt) } : {}),
      ...(options?.reverse ? { reverse: true } : {}),
    })) {
      const parsed = parseSnapshotGraphKey(key);
      if (parsed.height !== height || !isGraphKey(parsed.liveKey)) {
        throw new Error(`${code}_RANGE_KEY_INVALID`);
      }
      yield parsed.liveKey;
    }
  },
});

export const createSnapshotAccountGraphView = (db: RuntimeDbLike, height: number): RuntimeDbLike =>
  createSnapshotGraphView(
    db, height, 'STORAGE_SNAPSHOT_GRAPH', isAccountGraphKey,
    key => key[0] === KEY_LIVE_ACCOUNT || isAccountGraphKey(key), snapshotKeyForLiveKey,
  );

/** Book equivalent: header and Bid/Ask Patricia rows share one decoder. */
export const createSnapshotBookGraphView = (db: RuntimeDbLike, height: number): RuntimeDbLike =>
  createSnapshotGraphView(
    db, height, 'STORAGE_SNAPSHOT_BOOK_GRAPH', isBookGraphKey,
    key => key[0] === KEY_LIVE_BOOK || isBookGraphKey(key), snapshotKeyForLiveKey,
  );

/** Entity equivalent: the manifest and all owned graph rows share one decoder. */
export const createSnapshotEntityGraphView = (db: RuntimeDbLike, height: number): RuntimeDbLike =>
  createSnapshotGraphView(
    db, height, 'STORAGE_SNAPSHOT_ENTITY_GRAPH', isEntityGraphKey,
    key => key[0] === KEY_LIVE_ENTITY || isEntityGraphKey(key), snapshotKeyForLiveKey,
  );

/** Historical Runtime-machine equivalent of the latest-only live graph. */
export const createSnapshotRuntimeMachineGraphView = (db: RuntimeDbLike, height: number): RuntimeDbLike =>
  createSnapshotGraphView(
    db, height, 'STORAGE_SNAPSHOT_RUNTIME_MACHINE', isRuntimeMachineGraphKey,
    isRuntimeMachineGraphPhysicalKey, keySnapshotGraph,
  );
