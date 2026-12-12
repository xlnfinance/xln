import { exactKeys, isRecord, record } from '../../../support/boundary-guards';
import type { PersistentRadixBranchRecord } from '../../../protocol/state/persistent-radix-value-map';
import { encodeBuffer } from '../codec/codec';

export const MAX_STORAGE_TREE_ROW_BYTES = 10_000;

export type RadixStorageRow = Readonly<{ key: Buffer; value: Buffer }>;

export const boundedStorageRow = (
  key: Buffer,
  value: unknown,
  formatTooLarge: (encodedBytes: number, keyHex: string) => string,
): RadixStorageRow => {
  const encoded = encodeBuffer(value);
  if (encoded.byteLength >= MAX_STORAGE_TREE_ROW_BYTES) {
    throw new Error(formatTooLarge(encoded.byteLength, key.toString('hex')));
  }
  return { key, value: encoded };
};

type RadixNodeRefLike = Readonly<{
  kind: 'branch' | 'leaf';
  path: readonly number[];
  keyBytes?: Uint8Array;
}>;

type RadixTreeSource<TTree, TRecord> = Readonly<{
  nodeChangesSince(previous: TTree): Readonly<{
    puts: readonly TRecord[];
    dels: readonly RadixNodeRefLike[];
  }>;
  nodeRecords(): Iterable<TRecord>;
}>;

export const appendRadixTreeChanges = <
  TRecord extends RadixNodeRefLike,
  TTree extends RadixTreeSource<TTree, TRecord>,
>(options: {
  puts: RadixStorageRow[];
  dels: Buffer[];
  nextTree: TTree | undefined;
  previousTree: TTree | undefined;
  encodePut: (node: TRecord) => RadixStorageRow;
  encodeDelKey: (ref: RadixNodeRefLike) => Buffer;
}): void => {
  if (options.nextTree && options.previousTree) {
    const changes = options.nextTree.nodeChangesSince(options.previousTree);
    for (const node of changes.puts) options.puts.push(options.encodePut(node));
    for (const ref of changes.dels) options.dels.push(options.encodeDelKey(ref));
  } else if (options.nextTree) {
    for (const node of options.nextTree.nodeRecords()) options.puts.push(options.encodePut(node));
  } else if (options.previousTree) {
    for (const ref of options.previousTree.nodeRecords()) options.dels.push(options.encodeDelKey(ref));
  }
};

const isRadixSlot = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) < 16;

const isRadixHash = (value: unknown): value is string =>
  typeof value === 'string' && /^0x[0-9a-f]{64}$/.test(value);

export const decodeRadixBranchRecord = (
  value: unknown,
  path: readonly number[],
  mode: 'entity' | 'account' | 'book',
): PersistentRadixBranchRecord => {
  const isBook = mode === 'book';
  const scope = mode === 'entity' ? 'STORAGE_ENTITY_BRANCH' : mode === 'account' ? 'STORAGE_ACCOUNT_BRANCH' : 'STORAGE_BOOK_BRANCH_INVALID';
  const branch = isBook
    ? (() => {
        if (!isRecord(value)) throw new Error(scope);
        exactKeys(value, ['children'], scope);
        if (!Array.isArray(value['children'])) throw new Error(`${scope}_CHILDREN`);
        return value;
      })()
    : (() => {
        const obj = record(value, `${scope}_INVALID`);
        if (Object.keys(obj).length !== 1 || !Array.isArray(obj['children'])) {
          throw new Error(`${scope}_FIELDS`);
        }
        return obj;
      })();

  const children = (branch['children'] as unknown[]).map((raw, index) => {
    const childCode = isBook ? `${scope}_${index}` : `${scope}_CHILD_${index}`;
    const child = isBook
      ? (() => {
          if (!isRecord(raw)) throw new Error(`${childCode}_INVALID`);
          exactKeys(raw, ['slot', 'kind', 'path', 'edgeHash'], childCode);
          return raw;
        })()
      : (() => {
          const obj = record(raw, childCode);
          if (Object.keys(obj).sort().join(',') !== 'edgeHash,kind,path,slot') {
            throw new Error(`${scope}_CHILD_FIELDS:${index}`);
          }
          return obj;
        })();

    const slot = child['slot'];
    const kind = child['kind'];
    const childPath = child['path'];
    const edgeHash = child['edgeHash'];

    if (!isRadixSlot(slot)) {
      throw new Error(isBook ? `${childCode}_SLOT` : `${scope}_CHILD_SLOT:${index}`);
    }
    if (kind !== 'branch' && kind !== 'leaf') {
      throw new Error(isBook ? `${childCode}_KIND` : `${scope}_CHILD_KIND:${index}`);
    }
    if (!Array.isArray(childPath)) {
      throw new Error(isBook ? `${childCode}_PATH` : `${scope}_CHILD_PATH:${index}`);
    }
    const decodedPath = childPath.map((pathSlot, pathIndex) => {
      if (!isRadixSlot(pathSlot)) {
        throw new Error(isBook ? `${childCode}_PATH_${pathIndex}` : `${scope}_CHILD_PATH:${index}`);
      }
      return Number(pathSlot);
    });
    if (!isRadixHash(edgeHash)) {
      throw new Error(isBook ? `${childCode}_EDGE_HASH` : `${scope}_CHILD_HASH:${index}`);
    }
    return {
      slot: Number(slot),
      kind: (kind === 'branch' ? 'branch' : 'leaf') as 'branch' | 'leaf',
      path: decodedPath,
      edgeHash,
    };
  });
  return { kind: 'branch', path: [...path], children };
};

export const decodeRadixLeafEnvelope = (
  value: unknown,
  prefix: 'ENTITY' | 'ACCOUNT',
): Readonly<{ key: unknown; value: unknown }> => {
  const leaf = record(value, `STORAGE_${prefix}_LEAF_INVALID`);
  if (Object.keys(leaf).sort().join(',') !== 'key,value') {
    throw new Error(`STORAGE_${prefix}_LEAF_FIELDS`);
  }
  return { key: leaf['key'], value: leaf['value'] };
};
