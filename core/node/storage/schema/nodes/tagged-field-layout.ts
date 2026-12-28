/**
 * The storage layout shared by Account and Entity roots: a small manifest,
 * scalar fields at permanent tagged keys (large values in fixed chunks) and
 * the rows of the in-memory Patricia trees.
 */
import { computeIntegrityDigest } from '../../../../support/bytes/integrity-checksum';
import { exactKeys, record } from '../../../../support/boundary-guards';
import { decodeBuffer, encodeBuffer } from '../../codec/codec';
import { iterateKeys, readRawOrNull } from '../../database/level';
import type { RuntimeDbLike } from '../../types';
import {
  MAX_STORAGE_TREE_ROW_BYTES,
  type OwnedTreeDescriptor,
  type OwnedTreeLabel,
  type RadixStorageRow,
} from '../radix-graph-codec';
import { MAX_BOUNDED_LOGICAL_VALUE_BYTES } from '../../codec/bounded-value';

const CHUNK_BYTES = MAX_STORAGE_TREE_ROW_BYTES - 1;

type FieldKeys = Readonly<{
  field: (tag: number) => Buffer;
  chunk: (tag: number, index: number) => Buffer;
}>;

type TaggedFieldDescriptor = Readonly<{
  tag: number;
  valueHash: string;
  byteLength: number;
  chunkCount: number;
}>;

/** Compact prior-state entry retained in RAM for O(dirty-field) deletions without re-encoding. */
export type TaggedFieldManifestEntry = Readonly<{
  tag: number;
  valueHash: string;
  chunkCount: number;
}>;

type TaggedField = Readonly<{ descriptor: TaggedFieldDescriptor; rows: readonly RadixStorageRow[] }>;

export type TaggedLayoutChanges = Readonly<{
  rootValue: Buffer;
  puts: readonly RadixStorageRow[];
  dels: readonly Buffer[];
}>;

export const taggedFieldManifest = (fields: readonly TaggedField[]): readonly TaggedFieldManifestEntry[] =>
  fields.map(({ descriptor: { tag, valueHash, chunkCount } }) => ({ tag, valueHash, chunkCount }));

const priorFieldRowKeys = (keys: FieldKeys, { tag, chunkCount }: TaggedFieldManifestEntry): Buffer[] =>
  chunkCount === 0
    ? [keys.field(tag)]
    : Array.from({ length: chunkCount }, (_, index) => keys.chunk(tag, index));

/** Zero chunks means that the value is stored whole under its field key. */
const chunkCountFor = (byteLength: number): number =>
  byteLength < MAX_STORAGE_TREE_ROW_BYTES ? 0 : Math.ceil(byteLength / CHUNK_BYTES);

export const encodeTaggedField = (keys: FieldKeys, tag: number, fieldValue: unknown): TaggedField => {
  const value = encodeBuffer(fieldValue);
  if (value.byteLength > MAX_BOUNDED_LOGICAL_VALUE_BYTES) {
    throw new Error(`STORAGE_TAGGED_FIELD_TOO_LARGE:${tag}:${value.byteLength}:${MAX_BOUNDED_LOGICAL_VALUE_BYTES}`);
  }
  const chunkCount = chunkCountFor(value.byteLength);
  return {
    descriptor: { tag, valueHash: computeIntegrityDigest(value), byteLength: value.byteLength, chunkCount },
    rows: chunkCount === 0
      ? [{ key: keys.field(tag), value }]
      : Array.from({ length: chunkCount }, (_, index) => ({
          key: keys.chunk(tag, index),
          // Allocate an owned copy per chunk: subarray() shares the full backing
          // ArrayBuffer, which IndexedDB structured-clones per chunk (O(n^2) bloat, 02 P1-4).
          value: Buffer.from(value.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES)),
        })),
  };
};

/** Rows that turn the previous layout into the next one. Fields must come in tag order. */
export const taggedLayoutChanges = (options: Readonly<{
  label: OwnedTreeLabel;
  version: Readonly<Record<string, number>>;
  rootKey: Buffer;
  fields: readonly TaggedField[];
  priorFields?: readonly TaggedField[];
  priorManifest?: readonly TaggedFieldManifestEntry[];
  priorKeys?: FieldKeys;
  trees: readonly OwnedTreeDescriptor<string>[];
  treeChanges: Readonly<{ puts: readonly RadixStorageRow[]; dels: readonly Buffer[] }>;
}>): TaggedLayoutChanges => {
  const { fields, priorFields = [], priorManifest, priorKeys, treeChanges } = options;
  if (priorManifest && !priorKeys) {
    throw new Error(`STORAGE_${options.label}_PRIOR_KEYS_REQUIRED`);
  }
  const rootValue = encodeBuffer({
    ...options.version,
    fields: fields.map(field => field.descriptor),
    trees: options.trees,
  });
  if (rootValue.byteLength >= MAX_STORAGE_TREE_ROW_BYTES) {
    throw new Error(`STORAGE_${options.label}_MANIFEST_TOO_LARGE:${rootValue.byteLength}`);
  }
  const priorEntries: readonly TaggedFieldManifestEntry[] = priorManifest ?? taggedFieldManifest(priorFields);
  const priorHash = new Map(priorEntries.map(entry => [entry.tag, entry.valueHash]));
  const nextTags = new Set(fields.map(field => field.descriptor.tag));
  const changed = fields.filter(({ descriptor }) => priorHash.get(descriptor.tag) !== descriptor.valueHash);
  const changedTags = new Set(changed.map(field => field.descriptor.tag));
  const written = new Set(changed.flatMap(field => field.rows.map(row => row.key.toString('hex'))));
  const obsoleteKeys = priorManifest && priorKeys
    ? priorManifest
        .filter(({ tag }) => !nextTags.has(tag) || changedTags.has(tag))
        .flatMap(entry => priorFieldRowKeys(priorKeys, entry))
    : priorFields
        .filter(({ descriptor: { tag } }) => !nextTags.has(tag) || changedTags.has(tag))
        .flatMap(field => field.rows.map(row => row.key));
  return {
    rootValue,
    puts: [{ key: options.rootKey, value: rootValue }, ...changed.flatMap(field => field.rows), ...treeChanges.puts],
    dels: [
      ...obsoleteKeys.filter(key => !written.has(key.toString('hex'))),
      ...treeChanges.dels,
    ],
  };
};

const decodeHash = (value: unknown, code: string): string => {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{64}$/.test(value)) throw new Error(code);
  return value;
};

const decodeCount = (value: unknown, minimum: number, code: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) {
    throw new Error(`${code}:${String(value)}`);
  }
  return value;
};

/** Strict boundary decoder shared by recovery and snapshot graph verification. */
export const readTaggedManifest = <Field extends string, Namespace extends string>(value: Buffer, options: Readonly<{
  label: OwnedTreeLabel;
  version: Readonly<Record<string, number>>;
  scalarField: (tag: number) => Field | undefined;
  namespaces: readonly Namespace[];
}>): Readonly<{ fields: Array<TaggedFieldDescriptor & Readonly<{ field: Field }>>; trees: OwnedTreeDescriptor<Namespace>[] }> => {
  const code = `STORAGE_${options.label}_MANIFEST`;
  const manifest = record(decodeBuffer(value), `${code}_INVALID`);
  exactKeys(manifest, [...Object.keys(options.version), 'fields', 'trees'], code);
  if (Object.entries(options.version).some(([key, version]) => manifest[key] !== version)) {
    throw new Error(`${code}_VERSION`);
  }
  if (!Array.isArray(manifest['fields']) || !Array.isArray(manifest['trees'])) throw new Error(`${code}_ARRAYS`);
  let previousTag = 0;
  const fields = manifest['fields'].map((raw, index) => {
    const row = record(raw, `${code}_FIELD_${index}`);
    exactKeys(row, ['tag', 'valueHash', 'byteLength', 'chunkCount'], `${code}_FIELD_${index}`);
    const tag = decodeCount(row['tag'], 1, `${code}_FIELD_TAG`);
    const field = options.scalarField(tag);
    if (field === undefined) throw new Error(`${code}_FIELD_TAG:${tag}`);
    if (tag <= previousTag) throw new Error(`${code}_FIELD_ORDER`);
    previousTag = tag;
    const byteLength = decodeCount(row['byteLength'], 1, `${code}_FIELD_BYTES`);
    if (byteLength > MAX_BOUNDED_LOGICAL_VALUE_BYTES) {
      throw new Error(`${code}_FIELD_BYTES_TOO_LARGE:${tag}:${byteLength}:${MAX_BOUNDED_LOGICAL_VALUE_BYTES}`);
    }
    const chunkCount = decodeCount(row['chunkCount'], 0, `${code}_FIELD_CHUNKS`);
    if (chunkCount !== chunkCountFor(byteLength)) {
      throw new Error(`${code}_FIELD_LAYOUT:${byteLength}:${chunkCount}`);
    }
    return { field, tag, valueHash: decodeHash(row['valueHash'], `${code}_FIELD_HASH`), byteLength, chunkCount };
  });
  const trees = manifest['trees'].map((raw, index) => {
    const tree = record(raw, `${code}_TREE_${index}`);
    exactKeys(tree, ['namespace', 'rootHash', 'leafCount'], `${code}_TREE_${index}`);
    const namespace = options.namespaces.find(candidate => candidate === tree['namespace']);
    if (namespace === undefined) throw new Error(`${code}_TREE_NAMESPACE:${String(tree['namespace'])}`);
    const leafCount = decodeCount(tree['leafCount'], 0, `${code}_TREE_COUNT`);
    return { namespace, rootHash: decodeHash(tree['rootHash'], `${code}_TREE_ROOT`), leafCount };
  });
  if (new Set(trees.map(tree => tree.namespace)).size !== trees.length) throw new Error(`${code}_TREE_DUPLICATE`);
  return { fields, trees };
};

/** Read one field, validate chunk boundaries sequentially before full allocation, check digest and decode. */
export const readTaggedField = async (
  db: RuntimeDbLike,
  label: OwnedTreeLabel,
  keys: FieldKeys,
  { tag, valueHash, byteLength, chunkCount }: TaggedFieldDescriptor,
): Promise<unknown> => {
  const code = `STORAGE_${label}_FIELD`;
  if (!Number.isSafeInteger(byteLength) || byteLength < 1) {
    throw new Error(`${code}_BYTES_INVALID:${tag}:${String(byteLength)}`);
  }
  if (byteLength > MAX_BOUNDED_LOGICAL_VALUE_BYTES) {
    throw new Error(`${code}_BYTES_TOO_LARGE:${tag}:${byteLength}:${MAX_BOUNDED_LOGICAL_VALUE_BYTES}`);
  }
  if (chunkCount !== chunkCountFor(byteLength)) {
    throw new Error(`${code}_LAYOUT:${tag}:${byteLength}:${chunkCount}`);
  }
  let value: Buffer;
  if (chunkCount === 0) {
    const row = await readRawOrNull(db, keys.field(tag));
    if (!row) throw new Error(`${code}_ROW_MISSING:${tag}:0`);
    if (row.byteLength !== byteLength) {
      throw new Error(`${code}_BYTES_MISMATCH:${tag}:${byteLength}:${row.byteLength}`);
    }
    value = row;
  } else {
    // Read and validate chunk 0 before allocating the full logical buffer.
    const firstChunk = await readRawOrNull(db, keys.chunk(tag, 0));
    if (!firstChunk) throw new Error(`${code}_ROW_MISSING:${tag}:0`);
    const firstExpectedBytes = Math.min(CHUNK_BYTES, byteLength);
    if (firstChunk.byteLength !== firstExpectedBytes) {
      throw new Error(`${code}_CHUNK_BYTES_MISMATCH:${tag}:0:${firstExpectedBytes}:${firstChunk.byteLength}`);
    }
    value = Buffer.alloc(byteLength);
    firstChunk.copy(value, 0);
    // Sequential reads bound peak retained backing buffers (e.g. IndexedDB rows).
    for (let index = 1; index < chunkCount; index += 1) {
      const chunk = await readRawOrNull(db, keys.chunk(tag, index));
      if (!chunk) throw new Error(`${code}_ROW_MISSING:${tag}:${index}`);
      const expectedBytes = Math.min(CHUNK_BYTES, byteLength - index * CHUNK_BYTES);
      if (chunk.byteLength !== expectedBytes) {
        throw new Error(`${code}_CHUNK_BYTES_MISMATCH:${tag}:${index}:${expectedBytes}:${chunk.byteLength}`);
      }
      chunk.copy(value, index * CHUNK_BYTES);
    }
  }
  if (computeIntegrityDigest(value) !== valueHash) throw new Error(`${code}_HASH_MISMATCH:${tag}`);
  return decodeBuffer(value);
};

/** Every key of a stored layout; none when its root is absent. */
export const taggedLayoutKeys = async (
  db: RuntimeDbLike,
  rootKey: Buffer,
  checkRoot: (root: Buffer) => unknown,
  prefixes: readonly Buffer[],
): Promise<Buffer[]> => {
  const root = await readRawOrNull(db, rootKey);
  if (!root) return [];
  checkRoot(root);
  const keys = [rootKey];
  for (const prefix of prefixes) for await (const key of iterateKeys(db, { prefix })) keys.push(key);
  return keys;
};
