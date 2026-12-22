import { exactKeys, isRecord, record } from '../../../support/boundary-guards';
import type {
  PersistentRadixBranchRecord,
  PersistentRadixNodeRecord,
} from '../../../protocol/state/persistent-radix-value-map';
import { radixMerklePathSlots } from '../../../protocol/state/radix-merkle';
import { decodeBuffer, encodeBuffer } from '../codec/codec';
import { readPrefixRows } from '../database/level';
import type { RuntimeDbLike } from '../types';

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

export type OwnedTreeLabel = 'ACCOUNT' | 'ENTITY';

export type OwnedTreeDescriptor<Namespace extends string> = Readonly<{
  namespace: Namespace;
  rootHash: string;
  leafCount: number;
}>;

type OwnedTree<Tree, Key> = RadixTreeSource<Tree, PersistentRadixNodeRecord<Key, unknown>> & Readonly<{
  size: number;
  rootHash(): string;
}>;

/** Physical keys of one tree of one Account or Entity. */
type OwnedTreeKeys = Readonly<{
  branch: (path: readonly number[]) => Buffer;
  leaf: (keyBytes: Uint8Array) => Buffer;
  branchPrefix: () => Buffer;
  leafPrefix: () => Buffer;
}>;

/**
 * Exact LevelDB projection of the persistent maps an Account or an Entity owns.
 * Rows are the in-memory Patricia nodes; hydration relinks them and compares the root.
 */
export const ownedTreeCodec = <
  Owner extends readonly string[],
  Namespace extends string,
  Key,
  Tree extends OwnedTree<Tree, Key>,
>(family: Readonly<{
  label: OwnedTreeLabel;
  namespaces: readonly Namespace[];
  tags: Readonly<Record<Namespace, number>>;
  keys: (owner: Owner, namespaceTag: number) => OwnedTreeKeys;
  parseBranchKey: (key: Buffer) => Readonly<{ namespaceTag: number; path: readonly number[] }>;
  parseLeafKey: (key: Buffer) => Readonly<{ namespaceTag: number; payload: Uint8Array }>;
  isKey: (value: unknown) => value is Key;
  relink: (namespace: Namespace, records: readonly PersistentRadixNodeRecord<Key, unknown>[]) => Tree;
}>) => {
  type NodeRecord = PersistentRadixNodeRecord<Key, unknown>;
  type TreeOf = (namespace: Namespace) => Tree | undefined;
  const code = `STORAGE_${family.label}`;

  const nodeKey = (keys: OwnedTreeKeys, node: RadixNodeRefLike): Buffer => {
    if (node.kind === 'branch') return keys.branch(node.path);
    if (!node.keyBytes) throw new Error(`${code}_TREE_LEAF_KEY_MISSING`);
    return keys.leaf(node.keyBytes);
  };

  const nodeRow = (keys: OwnedTreeKeys, node: NodeRecord): RadixStorageRow => boundedStorageRow(
    nodeKey(keys, node),
    node.kind === 'branch' ? { children: node.children } : { key: node.key, value: node.value },
    (bytes, keyHex) => `${code}_TREE_ROW_TOO_LARGE:${bytes}:${keyHex}`,
  );

  const decodeLeaf = (raw: unknown, keyBytes: Uint8Array): NodeRecord => {
    const leaf = record(raw, `${code}_LEAF_INVALID`);
    if (Object.keys(leaf).sort().join(',') !== 'key,value') throw new Error(`${code}_LEAF_FIELDS`);
    const key = leaf['key'];
    if (!family.isKey(key)) throw new Error(`${code}_LEAF_KEY`);
    return {
      kind: 'leaf',
      path: radixMerklePathSlots(keyBytes, 16),
      key,
      keyBytes: Uint8Array.from(keyBytes),
      value: leaf['value'],
    };
  };

  const readRecords = async (db: RuntimeDbLike, owner: Owner, namespace: Namespace): Promise<NodeRecord[]> => {
    const tag = family.tags[namespace];
    const keys = family.keys(owner, tag);
    const [branches, leaves] = await Promise.all([
      readPrefixRows(db, keys.branchPrefix()),
      readPrefixRows(db, keys.leafPrefix()),
    ]);
    return [
      ...branches.map(({ key, value }): NodeRecord => {
        const parsed = family.parseBranchKey(key);
        if (parsed.namespaceTag !== tag) throw new Error(`${code}_BRANCH_NAMESPACE`);
        return decodeRadixBranchRecord(
          decodeBuffer(value), parsed.path, family.label === 'ACCOUNT' ? 'account' : 'entity',
        );
      }),
      ...leaves.map(({ key, value }): NodeRecord => {
        const parsed = family.parseLeafKey(key);
        if (parsed.namespaceTag !== tag) throw new Error(`${code}_LEAF_NAMESPACE`);
        return decodeLeaf(decodeBuffer(value), parsed.payload);
      }),
    ];
  };

  return {
    descriptors: (treeOf: TreeOf): OwnedTreeDescriptor<Namespace>[] => family.namespaces.flatMap(namespace => {
      const tree = treeOf(namespace);
      return tree ? [{ namespace, rootHash: tree.rootHash(), leafCount: tree.size }] : [];
    }),
    changes: (owner: Owner, next: TreeOf, previous?: TreeOf): Readonly<{ puts: RadixStorageRow[]; dels: Buffer[] }> => {
      const puts: RadixStorageRow[] = [];
      const dels: Buffer[] = [];
      for (const namespace of family.namespaces) {
        const keys = family.keys(owner, family.tags[namespace]);
        appendRadixTreeChanges<NodeRecord, Tree>({
          puts,
          dels,
          nextTree: next(namespace),
          previousTree: previous?.(namespace),
          encodePut: node => nodeRow(keys, node),
          encodeDelKey: ref => nodeKey(keys, ref),
        });
      }
      return { puts, dels };
    },
    hydrate: async (
      db: RuntimeDbLike,
      owner: Owner,
      descriptors: readonly OwnedTreeDescriptor<Namespace>[],
    ): Promise<Array<readonly [Namespace, Tree]>> => {
      const loaded = await Promise.all(descriptors.map(({ namespace }) => readRecords(db, owner, namespace)));
      return descriptors.map(({ namespace, rootHash, leafCount }, index) => {
        const tree = family.relink(namespace, loaded[index]!);
        if (tree.rootHash() !== rootHash || tree.size !== leafCount) {
          throw new Error(`${code}_TREE_ROOT_MISMATCH:${namespace}`);
        }
        return [namespace, tree] as const;
      });
    },
  };
};
