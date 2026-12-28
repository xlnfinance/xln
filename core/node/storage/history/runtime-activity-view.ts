import { Buffer } from '../../../support/platform-crypto';
import { Level } from 'level';

import {
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireExactBoundaryKeys,
} from '../../../protocol/boundary-validation';
import type { RuntimeReplica } from '../../../runtime/types';
import type { FrameLogEntry } from '../../../types/logging';
import { decodeBuffer, encodeBuffer } from '../codec/codec';
import { MAX_STORAGE_RECORD_BYTES } from '../schema/book-graph-codec';
import { resolveDbPath } from '../runtime-db-path';
import type { RuntimeFrame } from '../types';

const VIEW_SCHEMA_VERSION = 1;
const KEY_VIEW_HEAD = Buffer.from([0x00]);
const KEY_FRAME_MARKER = 0x01;
const KEY_FRAME_EVENT = 0x02;
const KEY_FRAME_EVENT_CHUNK = 0x03;
// Split oversized encoded events below MAX_STORAGE_RECORD_BYTES (10 KB) so a
// single large received Account frame never breaks activity reads or custody journals.
const EVENT_CHUNK_PAYLOAD_BYTES = 8_192;
const CHUNKED_EVENT_MARKER = 1;
const MAX_CHUNKED_EVENT_BYTES = 64 * 1024 * 1024;
// Bound disposable `-history-views` write queue depth. Authoritative WAL
// and activity history stay intact unless explicitly reset at a floor.
const MAX_PENDING_ACTIVITY_FRAMES = 64;

export type RuntimeActivityFrameRef = Readonly<{
  height: number;
  timestamp: number;
  frameHash?: string;
}>;

export type RuntimeActivityViewHead = Readonly<{
  schemaVersion: 1;
  latestHeight: number;
  availableFromHeight: number;
  unavailableThroughHeight: number;
}>;

type RuntimeActivityFrameMarker = Readonly<{
  height: number;
  timestamp: number;
  frameHash: string;
  eventCount: number;
}>;

type ActivityViewHandle = Readonly<{
  db: Level<Buffer, Buffer>;
  open: Promise<void>;
}>;

const handles = new Map<string, ActivityViewHandle>();
const operationTails = new Map<string, Promise<void>>();
const pendingCounts = new Map<string, number>();
const repairFlights = new Map<string, Promise<void>>();
const closingPaths = new Set<string>();

const resolveRuntimeActivityViewPath = (env: RuntimeReplica): string => `${resolveDbPath(env, 'core')}-history-views`;

const heightKey = (tag: number, height: number): Buffer => {
  const key = Buffer.allocUnsafe(9);
  key[0] = tag;
  key.writeBigUInt64BE(BigInt(requireBoundaryInteger(height, 'RUNTIME_ACTIVITY_HEIGHT_INVALID')), 1);
  return key;
};

const eventKey = (height: number, ordinal: number): Buffer => {
  const key = Buffer.allocUnsafe(13);
  heightKey(KEY_FRAME_EVENT, height).copy(key);
  key.writeUInt32BE(requireBoundaryInteger(ordinal, 'RUNTIME_ACTIVITY_ORDINAL_INVALID'), 9);
  return key;
};

const eventChunkKey = (height: number, ordinal: number, chunkIndex: number): Buffer => {
  const key = Buffer.allocUnsafe(17);
  heightKey(KEY_FRAME_EVENT_CHUNK, height).copy(key);
  key.writeUInt32BE(requireBoundaryInteger(ordinal, 'RUNTIME_ACTIVITY_ORDINAL_INVALID'), 9);
  key.writeUInt32BE(requireBoundaryInteger(chunkIndex, 'RUNTIME_ACTIVITY_CHUNK_INDEX_INVALID'), 13);
  return key;
};

const openView = async (env: RuntimeReplica): Promise<Level<Buffer, Buffer>> => {
  const path = resolveRuntimeActivityViewPath(env);
  let handle = handles.get(path);
  if (!handle) {
    const db = new Level<Buffer, Buffer>(path, {
      keyEncoding: 'binary',
      valueEncoding: 'buffer',
    });
    handle = { db, open: db.open() };
    handles.set(path, handle);
  }
  try {
    await handle.open;
    return handle.db;
  } catch (error) {
    if (handles.get(path) === handle) handles.delete(path);
    throw error;
  }
};

const withRuntimeActivityViewLock = async <T>(
  env: RuntimeReplica,
  operation: (db: Level<Buffer, Buffer>) => Promise<T>,
): Promise<T> => {
  const path = resolveRuntimeActivityViewPath(env);
  if (closingPaths.has(path)) throw new Error(`RUNTIME_ACTIVITY_VIEW_CLOSING:${path}`);
  const previous = operationTails.get(path) ?? Promise.resolve();
  let release!: () => void;
  const hold = new Promise<void>(resolve => {
    release = resolve;
  });
  const tail = previous.catch(() => {}).then(() => hold);
  operationTails.set(path, tail);
  await previous.catch(() => {});
  try {
    return await operation(await openView(env));
  } finally {
    release();
    if (operationTails.get(path) === tail) operationTails.delete(path);
  }
};

const readOptional = async (db: Level<Buffer, Buffer>, key: Buffer): Promise<unknown | null> => {
  const raw = await db.get(key);
  return raw === undefined ? null : decodeBuffer(raw);
};

const validateHead = (value: unknown): RuntimeActivityViewHead => {
  const record = requireBoundaryRecord(value, 'RUNTIME_ACTIVITY_VIEW_HEAD_INVALID');
  requireExactBoundaryKeys(
    record,
    ['schemaVersion', 'latestHeight', 'availableFromHeight', 'unavailableThroughHeight'],
    [],
    'RUNTIME_ACTIVITY_VIEW_HEAD_FIELDS_INVALID',
  );
  if (record['schemaVersion'] !== VIEW_SCHEMA_VERSION) {
    throw new Error(`RUNTIME_ACTIVITY_VIEW_SCHEMA_MISMATCH:${String(record['schemaVersion'])}`);
  }
  return {
    schemaVersion: VIEW_SCHEMA_VERSION,
    latestHeight: requireBoundaryInteger(record['latestHeight'], 'RUNTIME_ACTIVITY_VIEW_HEAD_HEIGHT_INVALID'),
    availableFromHeight: requireBoundaryInteger(record['availableFromHeight'], 'RUNTIME_ACTIVITY_VIEW_FLOOR_INVALID'),
    unavailableThroughHeight: requireBoundaryInteger(
      record['unavailableThroughHeight'],
      'RUNTIME_ACTIVITY_VIEW_UNAVAILABLE_INVALID',
    ),
  };
};

const validateMarker = (value: unknown): RuntimeActivityFrameMarker => {
  const record = requireBoundaryRecord(value, 'RUNTIME_ACTIVITY_VIEW_MARKER_INVALID');
  requireExactBoundaryKeys(
    record,
    ['height', 'timestamp', 'frameHash', 'eventCount'],
    [],
    'RUNTIME_ACTIVITY_VIEW_MARKER_FIELDS_INVALID',
  );
  const frameHash = String(record['frameHash'] ?? '');
  if (!/^0x[0-9a-f]{64}$/i.test(frameHash)) throw new Error(`RUNTIME_ACTIVITY_VIEW_FRAME_HASH_INVALID:${frameHash}`);
  return {
    height: requireBoundaryInteger(record['height'], 'RUNTIME_ACTIVITY_VIEW_MARKER_HEIGHT_INVALID'),
    timestamp: requireBoundaryInteger(record['timestamp'], 'RUNTIME_ACTIVITY_VIEW_MARKER_TIMESTAMP_INVALID'),
    frameHash,
    eventCount: requireBoundaryInteger(record['eventCount'], 'RUNTIME_ACTIVITY_VIEW_EVENT_COUNT_INVALID'),
  };
};

const validateEvent = (value: unknown, height: number, ordinal: number): FrameLogEntry => {
  const record = requireBoundaryRecord(value, `RUNTIME_ACTIVITY_VIEW_EVENT_INVALID:${height}:${ordinal}`);
  requireExactBoundaryKeys(
    record,
    ['id', 'timestamp', 'level', 'category', 'message'],
    ['entityId', 'data'],
    `RUNTIME_ACTIVITY_VIEW_EVENT_FIELDS_INVALID:${height}:${ordinal}`,
  );
  if (record['level'] !== 'info' || record['category'] !== 'system') {
    throw new Error(`RUNTIME_ACTIVITY_VIEW_EVENT_KIND_INVALID:${height}:${ordinal}`);
  }
  if (record['id'] !== ordinal) {
    throw new Error(`RUNTIME_ACTIVITY_VIEW_EVENT_ORDINAL_MISMATCH:${height}:${ordinal}`);
  }
  const timestamp = requireBoundaryInteger(
    record['timestamp'],
    `RUNTIME_ACTIVITY_VIEW_EVENT_TIMESTAMP_INVALID:${height}:${ordinal}`,
  );
  const entityId = record['entityId'];
  if (entityId !== undefined && typeof entityId !== 'string') {
    throw new Error(`RUNTIME_ACTIVITY_VIEW_EVENT_ENTITY_INVALID:${height}:${ordinal}`);
  }
  const data =
    record['data'] === undefined
      ? undefined
      : requireBoundaryRecord(record['data'], `RUNTIME_ACTIVITY_VIEW_EVENT_DATA_INVALID:${height}:${ordinal}`);
  if (typeof record['message'] !== 'string' || !record['message']) {
    throw new Error(`RUNTIME_ACTIVITY_VIEW_EVENT_MESSAGE_INVALID:${height}:${ordinal}`);
  }
  return {
    id: ordinal,
    timestamp,
    level: 'info',
    category: 'system',
    message: record['message'],
    ...(entityId === undefined ? {} : { entityId }),
    ...(data === undefined ? {} : { data }),
  };
};

const readRuntimeActivityViewHead = async (db: Level<Buffer, Buffer>): Promise<RuntimeActivityViewHead | null> => {
  const value = await readOptional(db, KEY_VIEW_HEAD);
  return value === null ? null : validateHead(value);
};

const deterministicEvents = (frame: RuntimeActivityFrameRef, events: readonly FrameLogEntry[]): FrameLogEntry[] =>
  events
    .filter(event => event.level === 'info' && event.category === 'system')
    .map((event, ordinal) => ({
      ...event,
      id: ordinal,
      timestamp: frame.timestamp,
    }));

const assertBounded = (value: Buffer, code: string): void => {
  if (value.byteLength >= MAX_STORAGE_RECORD_BYTES) {
    throw new Error(`${code}:bytes=${value.byteLength}:max=${MAX_STORAGE_RECORD_BYTES - 1}`);
  }
};

const appendFrame = async (
  db: Level<Buffer, Buffer>,
  frame: RuntimeActivityFrameRef,
  sourceEvents: readonly FrameLogEntry[],
): Promise<'written' | 'idempotent' | 'gap'> => {
  if (!frame.frameHash) throw new Error(`RUNTIME_ACTIVITY_VIEW_FRAME_HASH_MISSING:${frame.height}`);
  const head = await readRuntimeActivityViewHead(db);
  if (head && frame.height <= head.latestHeight) {
    const existing = await readOptional(db, heightKey(KEY_FRAME_MARKER, frame.height));
    const marker = existing === null ? null : validateMarker(existing);
    if (marker?.frameHash === frame.frameHash) return 'idempotent';
    throw new Error(`RUNTIME_ACTIVITY_VIEW_FRAME_CONFLICT:${frame.height}`);
  }
  const expected = (head?.latestHeight ?? 0) + 1;
  if (frame.height !== expected) return 'gap';
  const events = deterministicEvents(frame, sourceEvents);
  const marker: RuntimeActivityFrameMarker = {
    height: frame.height,
    timestamp: frame.timestamp,
    frameHash: frame.frameHash,
    eventCount: events.length,
  };
  const batch = db.batch();
  const markerValue = encodeBuffer(marker);
  assertBounded(markerValue, 'RUNTIME_ACTIVITY_VIEW_MARKER_TOO_LARGE');
  batch.put(heightKey(KEY_FRAME_MARKER, frame.height), markerValue);
  for (let ordinal = 0; ordinal < events.length; ordinal += 1) {
    const value = encodeBuffer(events[ordinal]);
    if (value.byteLength < MAX_STORAGE_RECORD_BYTES) {
      batch.put(eventKey(frame.height, ordinal), value);
      continue;
    }
    if (value.byteLength > MAX_CHUNKED_EVENT_BYTES) {
      throw new Error(`RUNTIME_ACTIVITY_VIEW_EVENT_TOO_LARGE:${frame.height}:${ordinal}:${value.byteLength}`);
    }
    const chunkCount = Math.ceil(value.byteLength / EVENT_CHUNK_PAYLOAD_BYTES);
    const descriptor = encodeBuffer({
      __xlnChunkedEvent: CHUNKED_EVENT_MARKER,
      chunkCount,
      totalBytes: value.byteLength,
    });
    assertBounded(descriptor, `RUNTIME_ACTIVITY_VIEW_EVENT_DESCRIPTOR_TOO_LARGE:${frame.height}:${ordinal}`);
    batch.put(eventKey(frame.height, ordinal), descriptor);
    for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
      const start = chunkIndex * EVENT_CHUNK_PAYLOAD_BYTES;
      const chunk = Buffer.from(value.subarray(start, Math.min(value.byteLength, start + EVENT_CHUNK_PAYLOAD_BYTES)));
      assertBounded(chunk, `RUNTIME_ACTIVITY_VIEW_EVENT_CHUNK_TOO_LARGE:${frame.height}:${ordinal}:${chunkIndex}`);
      batch.put(eventChunkKey(frame.height, ordinal, chunkIndex), chunk);
    }
  }
  batch.put(
    KEY_VIEW_HEAD,
    encodeBuffer({
      schemaVersion: VIEW_SCHEMA_VERSION,
      latestHeight: frame.height,
      availableFromHeight: head?.availableFromHeight || frame.height,
      unavailableThroughHeight: head?.unavailableThroughHeight ?? 0,
    } satisfies RuntimeActivityViewHead),
  );
  await batch.write();
  return 'written';
};

export const appendRuntimeActivityViewFrame = (
  env: RuntimeReplica,
  frame: RuntimeActivityFrameRef,
  events: readonly FrameLogEntry[],
): Promise<'written' | 'idempotent' | 'gap' | 'dropped'> => {
  const path = resolveRuntimeActivityViewPath(env);
  const queued = pendingCounts.get(path) ?? 0;
  if (queued >= MAX_PENDING_ACTIVITY_FRAMES) return Promise.resolve('dropped');
  pendingCounts.set(path, queued + 1);
  return withRuntimeActivityViewLock(env, db => appendFrame(db, frame, events)).finally(() => {
    const next = (pendingCounts.get(path) ?? 1) - 1;
    if (next <= 0) pendingCounts.delete(path);
    else pendingCounts.set(path, next);
  });
};

const resetAtFloor = async (db: Level<Buffer, Buffer>, unavailableThroughHeight: number): Promise<void> => {
  const floor = requireBoundaryInteger(unavailableThroughHeight, 'RUNTIME_ACTIVITY_VIEW_RESET_FLOOR_INVALID');
  await db.clear();
  await db.put(
    KEY_VIEW_HEAD,
    encodeBuffer({
      schemaVersion: VIEW_SCHEMA_VERSION,
      latestHeight: floor,
      availableFromHeight: 0,
      unavailableThroughHeight: floor,
    } satisfies RuntimeActivityViewHead),
  );
};

const readFrame = async (
  db: Level<Buffer, Buffer>,
  height: number,
): Promise<Readonly<{ marker: RuntimeActivityFrameMarker; logs: FrameLogEntry[] }> | null> => {
  const head = await readRuntimeActivityViewHead(db);
  if (!head || height > head.latestHeight) return null;
  if (height <= head.unavailableThroughHeight) {
    throw new Error(`RUNTIME_ACTIVITY_VIEW_UNAVAILABLE:height=${height}:through=${head.unavailableThroughHeight}`);
  }
  const raw = await readOptional(db, heightKey(KEY_FRAME_MARKER, height));
  if (raw === null) throw new Error(`RUNTIME_ACTIVITY_VIEW_MARKER_MISSING:${height}`);
  const marker = validateMarker(raw);
  if (marker.height !== height)
    throw new Error(`RUNTIME_ACTIVITY_VIEW_MARKER_HEIGHT_MISMATCH:${height}:${marker.height}`);
  const logs: FrameLogEntry[] = [];
  for (let ordinal = 0; ordinal < marker.eventCount; ordinal += 1) {
    const rawEvent = await readOptional(db, eventKey(height, ordinal));
    if (rawEvent === null) throw new Error(`RUNTIME_ACTIVITY_VIEW_EVENT_MISSING:${height}:${ordinal}`);
    let eventValue: unknown = rawEvent;
    if (
      typeof rawEvent === 'object'
      && rawEvent !== null
      && '__xlnChunkedEvent' in rawEvent
      && (rawEvent as Record<string, unknown>)['__xlnChunkedEvent'] === CHUNKED_EVENT_MARKER
    ) {
      const descriptor = requireBoundaryRecord(rawEvent, `RUNTIME_ACTIVITY_VIEW_EVENT_DESCRIPTOR_INVALID:${height}:${ordinal}`);
      requireExactBoundaryKeys(
        descriptor,
        ['__xlnChunkedEvent', 'chunkCount', 'totalBytes'],
        [],
        `RUNTIME_ACTIVITY_VIEW_EVENT_DESCRIPTOR_FIELDS_INVALID:${height}:${ordinal}`,
      );
      const chunkCount = requireBoundaryInteger(descriptor['chunkCount'], `RUNTIME_ACTIVITY_VIEW_CHUNK_COUNT_INVALID:${height}:${ordinal}`);
      const totalBytes = requireBoundaryInteger(descriptor['totalBytes'], `RUNTIME_ACTIVITY_VIEW_CHUNK_BYTES_INVALID:${height}:${ordinal}`);
      const expectedChunkCount = Math.ceil(totalBytes / EVENT_CHUNK_PAYLOAD_BYTES);
      if (
        chunkCount < 1
        || totalBytes < MAX_STORAGE_RECORD_BYTES
        || totalBytes > MAX_CHUNKED_EVENT_BYTES
        || chunkCount !== expectedChunkCount
      ) {
        throw new Error(`RUNTIME_ACTIVITY_VIEW_EVENT_DESCRIPTOR_INVALID:${height}:${ordinal}`);
      }
      const chunks: Buffer[] = [];
      for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
        const chunk = await db.get(eventChunkKey(height, ordinal, chunkIndex));
        if (chunk === undefined) {
          throw new Error(`RUNTIME_ACTIVITY_VIEW_EVENT_CHUNK_MISSING:${height}:${ordinal}:${chunkIndex}`);
        }
        const expectedChunkBytes = chunkIndex === chunkCount - 1
          ? totalBytes - chunkIndex * EVENT_CHUNK_PAYLOAD_BYTES
          : EVENT_CHUNK_PAYLOAD_BYTES;
        if (chunk.byteLength !== expectedChunkBytes) {
          throw new Error(
            `RUNTIME_ACTIVITY_VIEW_EVENT_CHUNK_SIZE_MISMATCH:${height}:${ordinal}:${chunkIndex}:${chunk.byteLength}:${expectedChunkBytes}`,
          );
        }
        chunks.push(chunk);
      }
      const assembled = Buffer.concat(chunks);
      if (assembled.byteLength !== totalBytes) {
        throw new Error(`RUNTIME_ACTIVITY_VIEW_EVENT_CHUNK_SIZE_MISMATCH:${height}:${ordinal}:${assembled.byteLength}:${totalBytes}`);
      }
      eventValue = decodeBuffer(assembled);
    }
    logs.push(validateEvent(eventValue, height, ordinal));
  }
  return { marker, logs };
};

export const resetRuntimeActivityViewAtFloor = (env: RuntimeReplica, unavailableThroughHeight: number): Promise<void> =>
  withRuntimeActivityViewLock(env, db => resetAtFloor(db, unavailableThroughHeight));

export const readRuntimeActivityViewFrame = (env: RuntimeReplica, height: number): ReturnType<typeof readFrame> =>
  withRuntimeActivityViewLock(env, db => readFrame(db, height));

export type RuntimeActivityViewAccess = Readonly<{
  readStatus: () => Promise<RuntimeActivityViewHead | null>;
  readFrame: (height: number) => ReturnType<typeof readFrame>;
  resetAtFloor: (height: number) => Promise<void>;
  appendFrame: (frame: RuntimeFrame, events: readonly FrameLogEntry[]) => ReturnType<typeof appendFrame>;
}>;

export const readRuntimeActivityViewStatus = (env: RuntimeReplica): Promise<RuntimeActivityViewHead | null> =>
  withRuntimeActivityViewLock(env, readRuntimeActivityViewHead);

export const assertRuntimeActivityViewEmpty = (env: RuntimeReplica): Promise<void> =>
  withRuntimeActivityViewLock(env, async db => {
    for await (const _key of db.keys()) throw new Error('RECOVERY_IMPORT_ACTIVITY_NOT_EMPTY');
  });

export const withRuntimeActivityRepairFlight = async (
  env: RuntimeReplica,
  repair: (view: RuntimeActivityViewAccess) => Promise<void>,
): Promise<void> => {
  const path = resolveRuntimeActivityViewPath(env);
  const existing = repairFlights.get(path);
  if (existing) return existing;
  // A repair may replace the entire disposable view. Its HEAD decision and
  // replacement share the append queue: a newer committed append cannot be
  // mistaken for corruption and erased while this reader awaits WAL I/O.
  const flight = withRuntimeActivityViewLock(env, db =>
    repair({
      readStatus: () => readRuntimeActivityViewHead(db),
      readFrame: height => readFrame(db, height),
      resetAtFloor: height => resetAtFloor(db, height),
      appendFrame: (frame, events) => appendFrame(db, frame, events),
    }),
  ).finally(() => {
    if (repairFlights.get(path) === flight) repairFlights.delete(path);
  });
  repairFlights.set(path, flight);
  return flight;
};

export const closeRuntimeActivityViewDb = async (env: RuntimeReplica): Promise<void> => {
  const path = resolveRuntimeActivityViewPath(env);
  closingPaths.add(path);
  try {
    await repairFlights.get(path)?.catch(() => {});
    await operationTails.get(path)?.catch(() => {});
    const handle = handles.get(path);
    if (!handle) return;
    await handle.open;
    await handle.db.close();
    handles.delete(path);
  } finally {
    closingPaths.delete(path);
  }
};
