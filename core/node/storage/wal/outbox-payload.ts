/**
 * Runtime outbox storage.
 *
 * A frame commits its ordered outbox by count and digest. Each output body is
 * stored once, at the height that first wrote it and its position in that
 * frame's outbox. Each frame stores an ordered index of body references, so
 * the outbox of every retained height can be read as it stood, including
 * outputs delivered later. A reference carries the body hash only so the next
 * frame can tell a carried output from a new one; no row is keyed by a hash.
 *
 * Invariant: a reference stays in consecutive frame indexes from the height
 * that stored its body until the output leaves the outbox. An output that
 * returns later is stored again under the later height. Pruning relies on it.
 */

import { computeIntegrityBytes, createIntegrityHasher } from '../../../support/bytes/integrity-checksum';
import type { RoutedEntityInput } from '../../../runtime/types';
import { decodeRoutedEntityInput } from '../../../runtime/delivery/topology/routing-validation';
import {
  toRuntimeOutputsDigest,
  type RuntimeOutputsDigest,
} from '../../../protocol/hashes';
import { Buffer } from '../../../support/platform-crypto';
import {
  boundedStorageRowsBytes,
  prepareBoundedStorageValueMutation,
  prepareBoundedStorageValueRows,
  readBoundedEncodedValue,
  type BoundedStorageRow,
} from '../codec/bounded-value';
import { decodeBuffer, encodeBuffer, writeBatch } from '../codec/codec';
import {
  decodeHeight,
  encodeHeight,
  keyRuntimeOutputBody,
  keyRuntimeOutputIndex,
} from '../keys';
import type { RuntimeDbLike } from '../types';

/** The digest and the index encode the count as u32. Admission bounds the live outbox. */
export const MAX_RUNTIME_OUTPUT_ROWS = 0xffff_ffff;
/** A frame at a multiple of this height stores every reference, so a read follows fewer deltas. */
export const RUNTIME_OUTPUT_INDEX_FULL_PERIOD = 32;
const OUTBOX_DIGEST_DOMAIN = Buffer.from('xln.runtime.outbox.v1', 'utf8');
const HASH_BYTES = 32;
const REF_BYTES = 8 + 4 + HASH_BYTES;

export type RuntimeOutputCommitment = Readonly<{
  count: number;
  digest: RuntimeOutputsDigest;
}>;

type RuntimeOutputRef = Readonly<{ storedHeight: number; position: number; hash: Buffer }>;

/** The ordered outbox of one frame as references to stored bodies. */
export type RuntimeOutputIndex = Readonly<{
  height: number;
  refs: readonly RuntimeOutputRef[];
}>;

/** Copies `length` references of the previous frame from `start`, or is the hash of a body stored here. */
type RuntimeOutputIndexOp = readonly [start: number, length: number] | Buffer;

type RuntimeOutputIndexRow =
  | Readonly<{ refs: readonly RuntimeOutputRef[] }>
  | Readonly<{ ops: readonly RuntimeOutputIndexOp[] }>;

const u32 = (value: number): Buffer => {
  const encoded = Buffer.allocUnsafe(4);
  encoded.writeUInt32BE(value);
  return encoded;
};

const computeRuntimeOutputsDigest = (
  rows: readonly Uint8Array[],
): RuntimeOutputsDigest => {
  if (rows.length > MAX_RUNTIME_OUTPUT_ROWS) {
    throw new Error(`STORAGE_RUNTIME_OUTPUT_COUNT_MAX:${rows.length}`);
  }
  const digest = createIntegrityHasher();
  digest.update(OUTBOX_DIGEST_DOMAIN);
  digest.update(u32(rows.length));
  for (const row of rows) {
    if (row.byteLength > 0xffff_ffff) {
      throw new Error(`STORAGE_RUNTIME_OUTPUT_BYTES_MAX:${row.byteLength}`);
    }
    digest.update(u32(row.byteLength));
    digest.update(row);
  }
  return toRuntimeOutputsDigest(`0x${Buffer.from(digest.digest()).toString('hex')}`);
};

const encodeFullIndexRow = (refs: readonly RuntimeOutputRef[]): Buffer =>
  encodeBuffer({
    refs: Buffer.concat(refs.flatMap(ref => [encodeHeight(ref.storedHeight), u32(ref.position), ref.hash])),
  });

const decodeIndexRow = (row: Buffer, height: number): RuntimeOutputIndexRow => {
  const fail = (detail: string): never => {
    throw new Error(`STORAGE_RUNTIME_OUTPUT_INDEX_INVALID:${height}:${detail}`);
  };
  const value = decodeBuffer(row);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return fail('record');
  const { refs, ops, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || (refs === undefined) === (ops === undefined)) return fail('fields');
  if (refs !== undefined) {
    if (!(refs instanceof Uint8Array) || refs.byteLength % REF_BYTES !== 0) return fail('refs');
    const bytes = Buffer.from(refs);
    return {
      refs: Array.from({ length: bytes.byteLength / REF_BYTES }, (_, at) => {
        const offset = at * REF_BYTES;
        const storedHeight = decodeHeight(bytes, offset);
        if (storedHeight < 1 || storedHeight > height) return fail(`storedHeight:${at}`);
        return {
          storedHeight,
          position: bytes.readUInt32BE(offset + 8),
          hash: bytes.subarray(offset + 12, offset + REF_BYTES),
        };
      }),
    };
  }
  if (!Array.isArray(ops)) return fail('ops');
  return {
    ops: ops.map((op, position): RuntimeOutputIndexOp => {
      if (op instanceof Uint8Array) {
        return op.byteLength === HASH_BYTES ? Buffer.from(op) : fail(`hash:${position}`);
      }
      if (!Array.isArray(op) || op.length !== 2) return fail(`op:${position}`);
      const [start, length] = op as unknown[];
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) ||
          Number(start) < 0 || Number(length) < 1) return fail(`copy:${position}`);
      return [Number(start), Number(length)];
    }),
  };
};

const applyIndexOps = (
  previous: readonly RuntimeOutputRef[],
  ops: readonly RuntimeOutputIndexOp[],
  height: number,
): RuntimeOutputRef[] => {
  const refs: RuntimeOutputRef[] = [];
  for (const op of ops) {
    if (op instanceof Uint8Array) {
      refs.push({ storedHeight: height, position: refs.length, hash: op });
      continue;
    }
    const [start, length] = op;
    if (start + length > previous.length) {
      throw new Error(`STORAGE_RUNTIME_OUTPUT_INDEX_INVALID:${height}:copy-range:${start}:${length}`);
    }
    if (refs.length + length > MAX_RUNTIME_OUTPUT_ROWS) {
      throw new Error(`STORAGE_RUNTIME_OUTPUT_COUNT_MAX:${refs.length + length}`);
    }
    for (const ref of previous.slice(start, start + length)) refs.push(ref);
  }
  return refs;
};

/**
 * Reference every body already present in the previous frame and mark the
 * rest as stored at this height. Order is free: a moved output is a new copy
 * run, never a new body.
 */
const planIndexOps = (
  positions: ReadonlyMap<string, number>,
  hashes: readonly Buffer[],
): RuntimeOutputIndexOp[] => {
  const ops: RuntimeOutputIndexOp[] = [];
  let run: [number, number] | null = null;
  for (const hash of hashes) {
    const position = positions.get(hash.toString('hex'));
    if (position === undefined) {
      run = null;
      ops.push(hash);
    } else if (run && run[0] + run[1] === position) {
      run[1] += 1;
    } else {
      run = [position, 1];
      ops.push(run);
    }
  }
  return ops;
};

const encodeRuntimeOutputs = (outputs: readonly RoutedEntityInput[]): Buffer[] =>
  outputs.map(output => encodeBuffer(output, { omitSymbolKeys: true }));

/** What a frame header commits about its outbox, without preparing any row. */
export const computeRuntimeOutputCommitment = (
  outputs: readonly RoutedEntityInput[],
): RuntimeOutputCommitment => ({
  count: outputs.length,
  digest: computeRuntimeOutputsDigest(encodeRuntimeOutputs(outputs)),
});

/**
 * `previous` is the index of the frame directly below, read from the same
 * database. Without it every body is stored at this height.
 */
export const prepareRuntimeOutputRows = (
  height: number,
  outputs: readonly RoutedEntityInput[],
  previous: RuntimeOutputIndex | null = null,
): Readonly<{
  commitment: RuntimeOutputCommitment;
  rows: BoundedStorageRow[];
  index: RuntimeOutputIndex;
}> => {
  if (previous && previous.height !== height - 1) {
    throw new Error(`STORAGE_RUNTIME_OUTPUT_INDEX_PARENT_INVALID:${height}:${previous.height}`);
  }
  const encoded = encodeRuntimeOutputs(outputs);
  const commitment = { count: encoded.length, digest: computeRuntimeOutputsDigest(encoded) };
  const bodies = encoded.map(value => ({ value, hash: Buffer.from(computeIntegrityBytes(value)) }));
  // First position of each body the parent frame already references.
  const carried = new Map<string, number>();
  for (const [position, ref] of (previous?.refs ?? []).entries()) {
    const key = ref.hash.toString('hex');
    if (!carried.has(key)) carried.set(key, position);
  }
  const ops = planIndexOps(carried, bodies.map(body => body.hash));
  const refs = applyIndexOps(previous?.refs ?? [], ops, height);
  const index = { height, refs };
  const indexRows = prepareBoundedStorageValueRows(
    keyRuntimeOutputIndex(height),
    previous && height % RUNTIME_OUTPUT_INDEX_FULL_PERIOD !== 0
      ? encodeBuffer({ ops })
      : encodeFullIndexRow(refs),
  );
  const bodyRows = bodies.flatMap(({ value, hash }, position) =>
    carried.has(hash.toString('hex'))
      ? []
      : prepareBoundedStorageValueRows(keyRuntimeOutputBody(height, position), value));
  return { commitment, rows: [...indexRows, ...bodyRows], index };
};

const readStoredRuntimeOutputIndex = async (
  db: Pick<RuntimeDbLike, 'get'>,
  height: number,
): Promise<Readonly<{ index: RuntimeOutputIndex; full: boolean }> | null> => {
  const deltas: Array<Readonly<{ at: number; ops: readonly RuntimeOutputIndexOp[] }>> = [];
  for (let at = height; ; at -= 1) {
    const row = at > 0 ? await readBoundedEncodedValue(db, keyRuntimeOutputIndex(at)) : null;
    if (!row) {
      if (at === height) return null;
      throw new Error(`STORAGE_RUNTIME_OUTPUT_INDEX_PARENT_MISSING:${height}:${at}`);
    }
    const decoded = decodeIndexRow(row, at);
    if ('ops' in decoded) {
      if (deltas.length >= RUNTIME_OUTPUT_INDEX_FULL_PERIOD) {
        throw new Error(`STORAGE_RUNTIME_OUTPUT_INDEX_CHAIN_MAX:${height}`);
      }
      deltas.push({ at, ops: decoded.ops });
      continue;
    }
    let refs = [...decoded.refs];
    for (const delta of deltas.reverse()) refs = applyIndexOps(refs, delta.ops, delta.at);
    return { index: { height, refs }, full: deltas.length === 0 };
  }
};

/** Null when the frame has no index in this database. */
export const readRuntimeOutputIndex = async (
  db: Pick<RuntimeDbLike, 'get'>,
  height: number,
): Promise<RuntimeOutputIndex | null> =>
  (await readStoredRuntimeOutputIndex(db, height))?.index ?? null;

/**
 * Before the frames below them are pruned: store every reference of each
 * retained height in its own index, and return the body keys they hold.
 */
export const anchorRuntimeOutputIndexes = async (
  db: RuntimeDbLike,
  heights: readonly number[],
): Promise<Readonly<{ retainedBodyKeys: Set<string>; addedBytes: number }>> => {
  const retainedBodyKeys = new Set<string>();
  let addedBytes = 0;
  for (const height of heights) {
    const stored = await readStoredRuntimeOutputIndex(db, height);
    if (!stored) continue;
    if (!stored.full) {
      const mutation = await prepareBoundedStorageValueMutation(
        db,
        keyRuntimeOutputIndex(height),
        encodeFullIndexRow(stored.index.refs),
      );
      const batch = db.batch();
      for (const key of mutation.dels) batch.del(key);
      for (const row of mutation.puts) batch.put(row.key, row.value);
      await writeBatch(batch);
      addedBytes += boundedStorageRowsBytes(mutation.puts) - mutation.removedBytes;
    }
    for (const ref of stored.index.refs) {
      retainedBodyKeys.add(keyRuntimeOutputBody(ref.storedHeight, ref.position).toString('hex'));
    }
  }
  return { retainedBodyKeys, addedBytes };
};

/**
 * Pure read-only anchor plan for seeding a fresh WAL epoch without mutating
 * the archived source epoch. Returns the full index rows at `height` and the
 * exact body owner keys referenced by those rows.
 */
export const prepareAnchoredRuntimeOutputEpochRows = async (
  sourceDb: Pick<RuntimeDbLike, 'get'>,
  height: number,
): Promise<Readonly<{ indexRows: BoundedStorageRow[]; bodyOwnerKeys: Buffer[] }>> => {
  const stored = await readStoredRuntimeOutputIndex(sourceDb, height);
  if (!stored) return { indexRows: [], bodyOwnerKeys: [] };
  const indexRows = prepareBoundedStorageValueRows(
    keyRuntimeOutputIndex(height),
    encodeFullIndexRow(stored.index.refs),
  );
  const bodyOwnerKeys = stored.index.refs.map(ref =>
    keyRuntimeOutputBody(ref.storedHeight, ref.position),
  );
  return { indexRows, bodyOwnerKeys };
};

export const readRuntimeOutputRows = async (
  db: RuntimeDbLike,
  height: number,
  commitment: RuntimeOutputCommitment,
): Promise<RoutedEntityInput[]> => {
  if (!Number.isSafeInteger(commitment.count) || commitment.count < 0 ||
      commitment.count > MAX_RUNTIME_OUTPUT_ROWS) {
    throw new Error(`STORAGE_RUNTIME_OUTPUT_COUNT_INVALID:${String(commitment.count)}`);
  }
  const index = await readRuntimeOutputIndex(db, height);
  if (!index) throw new Error(`STORAGE_RUNTIME_OUTPUT_INDEX_MISSING:${height}`);
  if (index.refs.length !== commitment.count) {
    throw new Error(
      `STORAGE_RUNTIME_OUTPUT_COUNT_MISMATCH:height=${height}:` +
      `expected=${commitment.count}:actual=${index.refs.length}`,
    );
  }
  const encoded = await Promise.all(index.refs.map(async (ref, position) => {
    const value = await readBoundedEncodedValue(db, keyRuntimeOutputBody(ref.storedHeight, ref.position));
    if (!value) throw new Error(`STORAGE_RUNTIME_OUTPUT_ROW_MISSING:${height}:${position}`);
    return value;
  }));
  const digest = computeRuntimeOutputsDigest(encoded);
  if (digest !== commitment.digest) {
    throw new Error(
      `STORAGE_RUNTIME_OUTPUT_DIGEST_MISMATCH:height=${height}:` +
      `expected=${commitment.digest}:actual=${digest}`,
    );
  }
  return encoded.map((value, position) => {
    try {
      return decodeRoutedEntityInput(decodeBuffer(value));
    } catch (error) {
      throw new Error(`STORAGE_RUNTIME_OUTPUT_ROW_INVALID:${position}`, { cause: error });
    }
  });
};
