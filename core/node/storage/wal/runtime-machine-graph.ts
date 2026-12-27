/**
 * Runtime checkpoint storage is the exact structural projection of the RAM
 * value, not a machine blob. Containers become typed Patricia paths and atoms
 * live in leaves; the frame commits one root and leaf count. A row's physical
 * value follows the shared bounded layout: its exact canonical bytes under
 * 10 KB, otherwise a manifest plus continuation rows. One atom (a pending J
 * batch's encodedBatch or signed rawTransaction) grows with peer-driven batch
 * width, and the root hashes the logical value, never the physical rows.
 */
import { computeIntegrityDigest } from '../../../support/bytes/integrity-checksum';
import { exactKeys, record } from '../../../support/boundary-guards';
import { createStructuredLogger } from '../../../support/logger';
import { isRuntimePerfProfileEnabled } from '../../../support/performance/runtime-flags';

const machineGraphLog = createStructuredLogger('storage.machine-graph');
import {
  toRuntimeMachineRootHash,
} from '../../../protocol/hashes';
import {
  PersistentRadixValueMap,
  type PersistentRadixBranchRecord,
  type PersistentRadixNodeRecord,
} from '../../../protocol/state/persistent-radix-value-map';
import {
  packRadixMerklePath,
  radixMerklePathSlots,
  unpackRadixMerklePath,
} from '../../../protocol/state/radix-merkle';
import { validateStorageSafeValue } from '../../../protocol/boundary-validation';
import { decodeBuffer, encodeBuffer } from '../codec/codec';
import { prepareBoundedStorageValueRows, readBoundedDecodedValue } from '../codec/bounded-value';
import { requireStorageHash } from '../schema/schema-primitives';
import { iterateKeys } from '../database/level';
import { LIMITS } from '../../../config/constants';
import {
  KEY_RUNTIME_MACHINE_BRANCH,
  KEY_RUNTIME_MACHINE_LEAF,
  keyBoundedValueChunkOwnerRange,
  keyRuntimeMachineBranch,
  keyRuntimeMachineLeaf,
  keyRuntimeMachineTreePrefix,
  parseRuntimeMachineBranchKey,
  parseRuntimeMachineLeafKey,
} from '../keys';
import type {
  RuntimeDbLike,
  RuntimeMachineGraphRoot,
} from '../types';
import type { RuntimeOutputIndex } from './outbox-payload';
import { validateDurableRuntimeMachineSnapshot, type DurableRuntimeMachineSnapshot } from './runtime-machine-schema';

/** Rows are bounded on disk; one logical row may not exceed a whole frame. */
const MAX_RUNTIME_MACHINE_GRAPH_ROW_BYTES = LIMITS.MAX_FRAME_SIZE_BYTES;
const MAX_RUNTIME_MACHINE_GRAPH_DEPTH = 64;

type PropertySegment = Readonly<{ kind: 'property'; name: string }>;
type ArraySegment = Readonly<{ kind: 'array'; index: number }>;
type MapSegment = Readonly<{ kind: 'map'; index: number; key: unknown }>;
type SetSegment = Readonly<{ kind: 'set'; index: number }>;
type StorageValueGraphPathSegment = PropertySegment | ArraySegment | MapSegment | SetSegment;
type StorageValueGraphPath = readonly StorageValueGraphPathSegment[];

type StorageValueGraphValue =
  | Readonly<{ kind: 'atom'; value: unknown }>
  | Readonly<{ kind: 'container'; container: 'object' | 'array' | 'map' | 'set' }>;

type StorageValueGraph = PersistentRadixValueMap<
  StorageValueGraphPath,
  StorageValueGraphValue
>;

export type RuntimeMachineGraphRow = Readonly<{ key: Buffer; value: Buffer }>;
export type RuntimeMachineGraphWrite = Readonly<{
  root?: RuntimeMachineGraphRoot;
  rows: readonly RuntimeMachineGraphRow[];
  dels: readonly Buffer[];
  fullRowsBytes?: number;
  unchangedRowsBytes?: number;
  commitCache?: () => void;
}>;

// Explicit cleanup on WAL DB close or in-place base replacement via clearRuntimeMachineGraphCache (A06-04).
// Cache only 32-byte row digests instead of full Buffer copies to keep RAM bounded.
const lastWrittenMachineGraph = new Map<
  RuntimeDbLike,
  Readonly<{ rootHash: string; rowDigestsByKey: Map<string, string> }>
>();

// Remember the last persisted frame per WAL DB so append checks skip decoding a
// multi-megabyte Hub frame (~27 ms). Owned here so in-place base replacements
// (`clearRuntimeMachineGraphCache`) never leave a stale prevFrameHash behind.
const lastWrittenFrame = new Map<
  RuntimeDbLike,
  Readonly<{ height: number; hash: string; outputIndex: RuntimeOutputIndex }>
>();

export const rememberLastWrittenFrame = (
  db: RuntimeDbLike,
  entry: Readonly<{ height: number; hash: string; outputIndex: RuntimeOutputIndex }>,
): void => {
  lastWrittenFrame.set(db, entry);
};

export const getLastWrittenFrame = (
  db: RuntimeDbLike,
): Readonly<{ height: number; hash: string; outputIndex: RuntimeOutputIndex }> | undefined =>
  lastWrittenFrame.get(db);

export const clearRuntimeMachineGraphCache = (db: RuntimeDbLike): void => {
  lastWrittenMachineGraph.delete(db);
  lastWrittenFrame.delete(db);
};

const index = (value: unknown, code: string): number => {
  if (!Number.isSafeInteger(value) || Number(value) < 0) throw new Error(code);
  return Number(value);
};

const decodeSegment = (value: unknown, code: string): StorageValueGraphPathSegment => {
  const source = record(value, code);
  const kind = source['kind'];
  if (kind === 'property') {
    exactKeys(source, ['kind', 'name'], code);
    if (typeof source['name'] !== 'string' || source['name'].length === 0) {
      throw new Error(`${code}_NAME`);
    }
    return { kind, name: source['name'] };
  }
  if (kind === 'array' || kind === 'set') {
    exactKeys(source, ['kind', 'index'], code);
    return { kind, index: index(source['index'], `${code}_INDEX`) };
  }
  if (kind === 'map') {
    exactKeys(source, ['kind', 'index', 'key'], code);
    validateStorageSafeValue(source['key'], `${code}_KEY`);
    return { kind, index: index(source['index'], `${code}_INDEX`), key: source['key'] };
  }
  throw new Error(`${code}_KIND`);
};

export const decodeStorageValueGraphPath = (value: unknown, code: string): StorageValueGraphPath => {
  if (!Array.isArray(value) || value.length > MAX_RUNTIME_MACHINE_GRAPH_DEPTH) {
    throw new Error(code);
  }
  return Object.freeze(value.map((segment, offset) =>
    Object.freeze(decodeSegment(segment, `${code}_${offset}`))));
};

const decodeStorageValueGraphValue = (value: unknown, code: string): StorageValueGraphValue => {
  const source = record(value, code);
  if (source['kind'] === 'atom') {
    exactKeys(source, ['kind', 'value'], code);
    validateStorageSafeValue(source['value'], `${code}_VALUE`);
    return Object.freeze({ kind: 'atom', value: source['value'] });
  }
  if (source['kind'] === 'container') {
    exactKeys(source, ['kind', 'container'], code);
    const container = source['container'];
    if (container !== 'object' && container !== 'array' && container !== 'map' && container !== 'set') {
      throw new Error(`${code}_CONTAINER`);
    }
    return Object.freeze({ kind: 'container', container });
  }
  throw new Error(`${code}_KIND`);
};

const storageValueGraphPathBytes = (path: StorageValueGraphPath): Uint8Array =>
  encodeBuffer(path, { omitSymbolKeys: true });

// The decoders return fresh frozen values, so they also give the graph its own copy.
const STORAGE_VALUE_GRAPH_OPTIONS = Object.freeze({
  radix: 16 as const,
  ownKey: (path: StorageValueGraphPath): StorageValueGraphPath =>
    decodeStorageValueGraphPath(path, 'STORAGE_VALUE_GRAPH_PATH'),
  keyBytes: storageValueGraphPathBytes,
  valueHash: (value: StorageValueGraphValue): string =>
    computeIntegrityDigest(encodeBuffer(value, { omitSymbolKeys: true })).toLowerCase(),
  ownValue: (value: StorageValueGraphValue): StorageValueGraphValue =>
    decodeStorageValueGraphValue(value, 'STORAGE_VALUE_GRAPH_VALUE'),
});

const isPlainObject = (value: object): boolean => {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

const appendGraphEntries = (
  output: Array<readonly [StorageValueGraphPath, StorageValueGraphValue]>,
  value: unknown,
  path: StorageValueGraphPath,
): void => {
  if (path.length > MAX_RUNTIME_MACHINE_GRAPH_DEPTH) {
    throw new Error('STORAGE_RUNTIME_MACHINE_GRAPH_DEPTH_EXCEEDED');
  }
  if (Array.isArray(value)) {
    output.push([path, { kind: 'container', container: 'array' }]);
    value.forEach((child, childIndex) => appendGraphEntries(
      output,
      child,
      [...path, { kind: 'array', index: childIndex }],
    ));
    return;
  }
  if (value instanceof Map) {
    output.push([path, { kind: 'container', container: 'map' }]);
    let childIndex = 0;
    for (const [key, child] of value) {
      validateStorageSafeValue(key, 'STORAGE_RUNTIME_MACHINE_MAP_KEY');
      appendGraphEntries(output, child, [
        ...path,
        { kind: 'map', index: childIndex, key },
      ]);
      childIndex += 1;
    }
    return;
  }
  if (value instanceof Set) {
    output.push([path, { kind: 'container', container: 'set' }]);
    let childIndex = 0;
    for (const child of value) {
      appendGraphEntries(output, child, [...path, { kind: 'set', index: childIndex }]);
      childIndex += 1;
    }
    return;
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    !(value instanceof Uint8Array) &&
    !Buffer.isBuffer(value)
  ) {
    if (!isPlainObject(value)) throw new Error('STORAGE_RUNTIME_MACHINE_OBJECT_PROTOTYPE');
    output.push([path, { kind: 'container', container: 'object' }]);
    Object.keys(value).sort().forEach(name => appendGraphEntries(
      output,
      (value as Record<string, unknown>)[name],
      [...path, { kind: 'property', name }],
    ));
    return;
  }
  validateStorageSafeValue(value, 'STORAGE_RUNTIME_MACHINE_ATOM');
  output.push([path, { kind: 'atom', value }]);
};

const buildStorageValueGraph = (value: unknown): StorageValueGraph => {
  const entries: Array<readonly [StorageValueGraphPath, StorageValueGraphValue]> = [];
  appendGraphEntries(entries, value, []);
  return PersistentRadixValueMap.fromMap(entries, STORAGE_VALUE_GRAPH_OPTIONS);
};

const boundedRows = (key: Buffer, value: unknown): RuntimeMachineGraphRow[] => {
  const encoded = encodeBuffer(value, { omitSymbolKeys: true });
  if (encoded.byteLength >= MAX_RUNTIME_MACHINE_GRAPH_ROW_BYTES) {
    throw new Error(
      `STORAGE_RUNTIME_MACHINE_GRAPH_ROW_TOO_LARGE:${encoded.byteLength}:` +
      `${key.toString('hex')}`,
    );
  }
  return prepareBoundedStorageValueRows(key, encoded);
};

const assertStorageRuntimeMachineProjection = (
  machine: Readonly<Record<string, unknown>>,
): void => {
  if (Object.hasOwn(machine, 'pendingNetworkOutputs')) {
    throw new Error('STORAGE_RUNTIME_MACHINE_PENDING_OUTPUTS_DUPLICATED');
  }
};

/** Parent key already owns the common path; repeating it per child can exceed 10 KB. */
const storageValueGraphBranchValue = (branch: PersistentRadixBranchRecord) => ({
  children: branch.children.map(child => ({
    slot: child.slot,
    kind: child.kind,
    suffix: packRadixMerklePath(16, child.path.slice(branch.path.length)),
    edgeHash: child.edgeHash,
  })),
});

export const prepareRuntimeMachineGraphRows = (
  machine: Readonly<Record<string, unknown>> | undefined,
): Readonly<{
  root?: RuntimeMachineGraphRoot;
  rows: readonly RuntimeMachineGraphRow[];
}> => {
  if (!machine) return { rows: [] };
  assertStorageRuntimeMachineProjection(machine);
  const graph = buildStorageValueGraph(machine);
  const rows = [...graph.nodeRecords()].flatMap(record => record.kind === 'branch'
    ? boundedRows(keyRuntimeMachineBranch(record.path), storageValueGraphBranchValue(record))
    : boundedRows(keyRuntimeMachineLeaf(record.keyBytes), record.value));
  if (isRuntimePerfProfileEnabled('XLN_STORAGE_MACHINE_PROFILE')) {
    machineGraphLog.info('machine_graph.profile', {
      leaves: graph.size,
      rows: rows.length,
      rowBytes: rows.reduce((total, row) => total + row.key.byteLength + row.value.byteLength, 0),
      topLevel: Object.entries(machine).map(([key, value]) => ({
        key,
        bytes: encodeBuffer(value, { omitSymbolKeys: true }).byteLength,
      })).sort((left, right) => right.bytes - left.bytes).slice(0, 8),
    });
  }
  return {
    root: Object.freeze({
      rootHash: toRuntimeMachineRootHash(graph.rootHash()),
      leafCount: graph.size,
    }),
    rows,
  };
};

/**
 * Every physical row of the latest graph: 0x15/0x16 owner rows, then the 0x11
 * continuations of chunked owners. A continuation key carries its owner's
 * length before the owner bytes, so one exact range per distinct owner length
 * enumerates them without reading or decoding any owner value.
 */
export async function* iterateRuntimeMachineGraphPhysicalKeys(
  db: RuntimeDbLike,
): AsyncGenerator<Buffer> {
  const ownerLengths = new Set<number>();
  for (const tag of [KEY_RUNTIME_MACHINE_BRANCH, KEY_RUNTIME_MACHINE_LEAF] as const) {
    for await (const key of iterateKeys(db, { prefix: keyRuntimeMachineTreePrefix(tag) })) {
      ownerLengths.add(key.byteLength);
      yield key;
    }
  }
  for (const length of [...ownerLengths].sort((left, right) => left - right)) {
    yield* iterateKeys(
      db,
      keyBoundedValueChunkOwnerRange(length, KEY_RUNTIME_MACHINE_BRANCH, KEY_RUNTIME_MACHINE_LEAF),
    );
  }
}

/**
 * Plan one latest-only Runtime-machine graph replacement. The owning Runtime
 * is the WAL database itself; 0x15/0x16 are permanent branch/leaf namespaces.
 * Common paths are overwritten; owner and continuation rows absent from the
 * new physical row set are deleted by the same authoritative batch that
 * publishes the checkpoint.
 */
export const prepareRuntimeMachineGraphWrite = async (
  db: RuntimeDbLike,
  machine: Readonly<Record<string, unknown>>,
): Promise<RuntimeMachineGraphWrite> => {
  const prepared = prepareRuntimeMachineGraphRows(machine);
  const fullRowsBytes = prepared.rows.reduce(
    (total, row) => total + row.key.byteLength + row.value.byteLength,
    0,
  );
  const rootHash = prepared.root?.rootHash ?? '';
  const nextRowDigestsByKey = new Map<string, string>();
  for (const row of prepared.rows) {
    nextRowDigestsByKey.set(row.key.toString('hex'), computeIntegrityDigest(row.value));
  }
  const commitCache = (): void => {
    if (rootHash) lastWrittenMachineGraph.set(db, { rootHash, rowDigestsByKey: nextRowDigestsByKey });
    else lastWrittenMachineGraph.delete(db);
  };
  const previous = lastWrittenMachineGraph.get(db);
  if (previous && prepared.root && rootHash) {
    if (previous.rootHash === rootHash) {
      return {
        root: prepared.root,
        rows: [],
        dels: [],
        fullRowsBytes,
        unchangedRowsBytes: fullRowsBytes,
        commitCache,
      };
    }
    let unchangedRowsBytes = 0;
    const rows = prepared.rows.filter(row => {
      const keyHex = row.key.toString('hex');
      const prior = previous.rowDigestsByKey.get(keyHex);
      if (prior && prior === nextRowDigestsByKey.get(keyHex)) {
        unchangedRowsBytes += row.key.byteLength + row.value.byteLength;
        return false;
      }
      return true;
    });
    const dels: Buffer[] = [];
    for (const keyHex of previous.rowDigestsByKey.keys()) {
      if (!nextRowDigestsByKey.has(keyHex)) dels.push(Buffer.from(keyHex, 'hex'));
    }
    return { root: prepared.root, rows, dels, fullRowsBytes, unchangedRowsBytes, commitCache };
  }
  const dels: Buffer[] = [];
  for await (const key of iterateRuntimeMachineGraphPhysicalKeys(db)) {
    if (!nextRowDigestsByKey.has(key.toString('hex'))) dels.push(Buffer.from(key));
  }
  return { ...prepared, dels, fullRowsBytes, unchangedRowsBytes: 0, commitCache };
};

export const decodeRuntimeMachineGraphRoot = (
  value: unknown,
  code: string,
): RuntimeMachineGraphRoot => {
  const source = record(value, code);
  exactKeys(source, ['rootHash', 'leafCount'], code);
  return Object.freeze({
    rootHash: toRuntimeMachineRootHash(requireStorageHash(source['rootHash'], `${code}_ROOT_HASH`)),
    leafCount: index(source['leafCount'], `${code}_LEAF_COUNT`),
  });
};

const decodeChild = (
  value: unknown,
  parentPath: readonly number[],
  code: string,
) => {
  const child = record(value, code);
  exactKeys(child, ['slot', 'kind', 'suffix', 'edgeHash'], code);
  const slot = index(child['slot'], `${code}_SLOT`);
  if (slot >= 16) throw new Error(`${code}_SLOT`);
  const kind = child['kind'];
  if (kind !== 'branch' && kind !== 'leaf') throw new Error(`${code}_KIND`);
  if (!(child['suffix'] instanceof Uint8Array)) throw new Error(`${code}_SUFFIX`);
  const suffix = unpackRadixMerklePath(16, child['suffix']);
  if (suffix.length === 0 || suffix[0] !== slot) throw new Error(`${code}_SUFFIX_SLOT`);
  const path = [...parentPath, ...suffix];
  if (typeof child['edgeHash'] !== 'string' || !/^0x[0-9a-f]{64}$/.test(child['edgeHash'])) {
    throw new Error(`${code}_EDGE_HASH`);
  }
  return { slot, kind, path, edgeHash: child['edgeHash'] } as const;
};

export const decodeStorageValueGraphBranch = (
  value: unknown,
  path: readonly number[],
): PersistentRadixBranchRecord => {
  const source = record(value, 'STORAGE_RUNTIME_MACHINE_BRANCH');
  exactKeys(source, ['children'], 'STORAGE_RUNTIME_MACHINE_BRANCH');
  if (!Array.isArray(source['children'])) throw new Error('STORAGE_RUNTIME_MACHINE_BRANCH_CHILDREN');
  return {
    kind: 'branch',
    path: [...path],
    children: source['children'].map((child, offset) =>
      decodeChild(child, path, `STORAGE_RUNTIME_MACHINE_BRANCH_CHILD_${offset}`)),
  };
};

const exactBytes = (left: Uint8Array, right: Uint8Array): boolean =>
  left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);

export const decodeStorageValueGraphLeaf = (
  pathBytes: Uint8Array,
  decodedValue: unknown,
): readonly [StorageValueGraphPath, StorageValueGraphValue] => {
  const path = decodeStorageValueGraphPath(
    decodeBuffer(Buffer.from(pathBytes)),
    'STORAGE_RUNTIME_MACHINE_LEAF_PATH',
  );
  if (!exactBytes(storageValueGraphPathBytes(path), pathBytes)) {
    throw new Error('STORAGE_RUNTIME_MACHINE_LEAF_PATH_NON_CANONICAL');
  }
  return [path, decodeStorageValueGraphValue(decodedValue, 'STORAGE_RUNTIME_MACHINE_LEAF_VALUE')];
};

/** Logical value of one owner row, reassembled from continuations when chunked. */
const readGraphRowValue = async (db: RuntimeDbLike, key: Buffer): Promise<unknown> => {
  const row = await readBoundedDecodedValue(db, key);
  if (!row) throw new Error(`STORAGE_RUNTIME_MACHINE_ROW_MISSING:${key.toString('hex')}`);
  return row.decoded;
};

const readGraphRecords = async (
  db: RuntimeDbLike,
): Promise<PersistentRadixNodeRecord<StorageValueGraphPath, StorageValueGraphValue>[]> => {
  const records: PersistentRadixNodeRecord<StorageValueGraphPath, StorageValueGraphValue>[] = [];
  const rows = async (prefix: Buffer) => {
    const keys: Buffer[] = [];
    for await (const key of iterateKeys(db, { prefix })) keys.push(key);
    // Request every owner row together: one awaited get per row cost an
    // IndexedDB round trip each on every browser restore.
    const values = await Promise.all(keys.map(key => readGraphRowValue(db, key)));
    return keys.map((key, index) => ({ key, value: values[index] }));
  };
  const [branches, leaves] = await Promise.all([
    rows(keyRuntimeMachineTreePrefix(KEY_RUNTIME_MACHINE_BRANCH)),
    rows(keyRuntimeMachineTreePrefix(KEY_RUNTIME_MACHINE_LEAF)),
  ]);
  for (const { key, value: rowValue } of branches) {
    const parsed = parseRuntimeMachineBranchKey(key);
    records.push(decodeStorageValueGraphBranch(rowValue, parsed.path));
  }
  for (const { key, value: rowValue } of leaves) {
    const parsed = parseRuntimeMachineLeafKey(key);
    const [path, value] = decodeStorageValueGraphLeaf(parsed.payload, rowValue);
    records.push({
      kind: 'leaf',
      path: radixMerklePathSlots(parsed.payload, 16),
      key: path,
      keyBytes: Uint8Array.from(parsed.payload),
      value,
    });
  }
  return records;
};

const pathId = (path: StorageValueGraphPath): string =>
  Buffer.from(storageValueGraphPathBytes(path)).toString('hex');

const CONTAINER_CHILD_KIND = { object: 'property', array: 'array', map: 'map', set: 'set' } as const;

const rebuildStorageValueGraph = (graph: StorageValueGraph): unknown => {
  const values = new Map<string, Readonly<{ path: StorageValueGraphPath; value: StorageValueGraphValue }>>();
  const children = new Map<string, StorageValueGraphPath[]>();
  for (const [path, value] of graph) {
    const id = pathId(path);
    if (values.has(id)) throw new Error('STORAGE_RUNTIME_MACHINE_PATH_DUPLICATE');
    values.set(id, { path, value });
    if (path.length > 0) {
      const parentId = pathId(path.slice(0, -1));
      const siblings = children.get(parentId);
      if (siblings) siblings.push(path);
      else children.set(parentId, [path]);
    }
  }
  const lastSegment = (path: StorageValueGraphPath): StorageValueGraphPath[number] => {
    const segment = path[path.length - 1];
    if (!segment) throw new Error('STORAGE_RUNTIME_MACHINE_PATH_EMPTY');
    return segment;
  };
  const build = (path: StorageValueGraphPath): unknown => {
    const entry = values.get(pathId(path));
    if (!entry) throw new Error('STORAGE_RUNTIME_MACHINE_PATH_MISSING');
    const childPaths = children.get(pathId(path)) ?? [];
    if (entry.value.kind === 'atom') {
      if (childPaths.length > 0) throw new Error('STORAGE_RUNTIME_MACHINE_ATOM_HAS_CHILDREN');
      return entry.value.value;
    }
    const ordered = [...childPaths].sort((left, right) => {
      const leftSegment = lastSegment(left);
      const rightSegment = lastSegment(right);
      if (leftSegment.kind === 'property' && rightSegment.kind === 'property') {
        return leftSegment.name < rightSegment.name ? -1 : leftSegment.name > rightSegment.name ? 1 : 0;
      }
      if (leftSegment.kind === 'property' || rightSegment.kind === 'property') {
        throw new Error('STORAGE_VALUE_GRAPH_CHILD_KIND_MIXED');
      }
      return leftSegment.index - rightSegment.index;
    });
    const { container } = entry.value;
    const segments = ordered.map((child, expectedIndex) => {
      const segment = lastSegment(child);
      if (segment.kind !== CONTAINER_CHILD_KIND[container] ||
          (segment.kind !== 'property' && segment.index !== expectedIndex)) {
        throw new Error(`STORAGE_RUNTIME_MACHINE_${container.toUpperCase()}_CHILD_INVALID`);
      }
      return segment;
    });
    const items = ordered.map(build);
    if (container === 'array') return items;
    if (container === 'set') return new Set(items);
    const entries = segments.map((segment, offset) =>
      [segment.kind === 'property' ? segment.name : segment.kind === 'map' ? segment.key : offset, items[offset]] as const);
    // fromEntries defines own fields, so names such as `constructor` or
    // `__proto__` round-trip. Distinct paths already make every name unique.
    if (container === 'object') return Object.fromEntries(entries);
    const output = new Map<unknown, unknown>(entries);
    if (output.size !== entries.length) throw new Error('STORAGE_RUNTIME_MACHINE_MAP_CHILD_INVALID');
    return output;
  };
  return build([]);
};

const validateRuntimeMachineGraph = (
  graph: StorageValueGraph,
  expected: RuntimeMachineGraphRoot,
): DurableRuntimeMachineSnapshot => {
  if (graph.rootHash() !== expected.rootHash || graph.size !== expected.leafCount) {
    throw new Error(
      `STORAGE_RUNTIME_MACHINE_GRAPH_ROOT_MISMATCH:` +
      `expected=${expected.rootHash}/${expected.leafCount}:` +
      `actual=${graph.rootHash()}/${graph.size}`,
    );
  }
  const machine = validateDurableRuntimeMachineSnapshot(
    rebuildStorageValueGraph(graph),
    'STORAGE_RUNTIME_MACHINE_GRAPH',
  );
  assertStorageRuntimeMachineProjection(machine);
  return machine;
};

/** Authenticate exported checkpoint leaves through the same graph and snapshot boundary as DB reads. */
export const decodeRuntimeMachineGraphLeaves = (
  rows: readonly Readonly<{ pathBytes: Uint8Array; valueBytes: Uint8Array }>[],
  expected: RuntimeMachineGraphRoot,
): DurableRuntimeMachineSnapshot => {
  const entries = rows.map(row =>
    decodeStorageValueGraphLeaf(row.pathBytes, decodeBuffer(Buffer.from(row.valueBytes))));
  const graph = PersistentRadixValueMap.fromMap(entries, STORAGE_VALUE_GRAPH_OPTIONS);
  return validateRuntimeMachineGraph(graph, expected);
};

export const readRuntimeMachineGraph = async (
  db: RuntimeDbLike,
  expected: RuntimeMachineGraphRoot,
): Promise<DurableRuntimeMachineSnapshot> => {
  const records = await readGraphRecords(db);
  const graph = PersistentRadixValueMap.fromNodeRecords(records, STORAGE_VALUE_GRAPH_OPTIONS);
  return validateRuntimeMachineGraph(graph, expected);
};
