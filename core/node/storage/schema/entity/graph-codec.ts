/** Exact LevelDB projection of Entity-owned persistent Patricia collections. */
import type { EntityState } from '../../../../entity/types';
import {
  isPersistentEntityCollectionMap,
  PersistentEntityCollectionMap,
} from '../../../../entity/state/persistent-collection-map';
import type { PersistentRadixNodeRecord } from '../../../../protocol/state/persistent-radix-value-map';
import { radixMerklePathSlots } from '../../../../protocol/state/radix-merkle';
import { decodeBuffer } from '../../codec/codec';
import {
  appendRadixTreeChanges,
  boundedStorageRow,
  decodeRadixBranchRecord,
  decodeRadixLeafEnvelope,
  type RadixStorageRow,
} from '../radix-graph-codec';
import { iterateKeys, readPrefixRows } from '../../database/level';
import {
  KEY_LIVE_ENTITY_BRANCH,
  KEY_LIVE_ENTITY_LEAF,
  keyLiveEntityBranch,
  keyLiveEntityLeaf,
  keyLiveEntityTreePrefix,
  parseLiveEntityBranchKey,
  parseLiveEntityLeafKey,
} from '../../keys';
import type { RuntimeDbLike } from '../../types';

export const ENTITY_COLLECTION_NAMESPACES = [
  'paybookEntries',
  'deferredAccountProposals',
  'settlementContinuations',
  'crossJurisdictionSwaps',
  'crossJurisdictionAuthorizations',
  'crossJurisdictionBookAdmissions',
  'crontabHooks',
] as const;

export type EntityCollectionNamespace = (typeof ENTITY_COLLECTION_NAMESPACES)[number];

/** Permanent physical graph keys. Never derive these from array order. */
export const ENTITY_COLLECTION_NAMESPACE_TAG = Object.freeze({
  paybookEntries: 1,
  deferredAccountProposals: 8,
  settlementContinuations: 9,
  crossJurisdictionSwaps: 3,
  crossJurisdictionAuthorizations: 4,
  crossJurisdictionBookAdmissions: 6,
  crontabHooks: 7,
} as const satisfies Record<EntityCollectionNamespace, number>);

const NAMESPACE_BY_TAG = new Map<number, EntityCollectionNamespace>(
  Object.entries(ENTITY_COLLECTION_NAMESPACE_TAG).map(([namespace, tag]) => [
    tag,
    namespace as EntityCollectionNamespace,
  ]),
);

export type StorageEntityTreeDescriptor = Readonly<{
  namespace: EntityCollectionNamespace;
  rootHash: string;
  leafCount: number;
}>;

type EntityTree = PersistentEntityCollectionMap<unknown>;
type EntityTreeRecord = PersistentRadixNodeRecord<string, unknown>;
type EntityTreeRow = RadixStorageRow;

const entityTree = (value: unknown, namespace: EntityCollectionNamespace): EntityTree => {
  if (!isPersistentEntityCollectionMap(value)) {
    throw new Error(`STORAGE_ENTITY_TREE_REQUIRED:${namespace}`);
  }
  return value;
};

const entityTreeFromState = (state: EntityState, namespace: EntityCollectionNamespace): EntityTree | undefined => {
  const value =
    namespace === 'crontabHooks'
      ? state.crontabState?.hooks
      : namespace === 'paybookEntries'
        ? state.paybook.entries
        : state[namespace];
  return value === undefined ? undefined : entityTree(value, namespace);
};

export const projectEntityTreeDescriptors = (state: EntityState): StorageEntityTreeDescriptor[] =>
  ENTITY_COLLECTION_NAMESPACES.flatMap(namespace => {
    const tree = entityTreeFromState(state, namespace);
    return tree ? [{ namespace, rootHash: tree.rootHash(), leafCount: tree.size }] : [];
  });

const boundedRow = (key: Buffer, value: unknown): EntityTreeRow =>
  boundedStorageRow(key, value, (bytes, keyHex) => `STORAGE_ENTITY_TREE_ROW_TOO_LARGE:${bytes}:${keyHex}`);

const rowForRecord = (
  entityId: string,
  namespace: EntityCollectionNamespace,
  record: EntityTreeRecord,
): EntityTreeRow => {
  const tag = ENTITY_COLLECTION_NAMESPACE_TAG[namespace];
  return record.kind === 'branch'
    ? boundedRow(keyLiveEntityBranch(entityId, tag, record.path), { children: record.children })
    : boundedRow(keyLiveEntityLeaf(entityId, tag, record.keyBytes), { key: record.key, value: record.value });
};

const keyForRef = (
  entityId: string,
  namespace: EntityCollectionNamespace,
  record: Readonly<{
    kind: 'branch' | 'leaf';
    path: readonly number[];
    keyBytes?: Uint8Array;
  }>,
): Buffer =>
  record.kind === 'branch'
    ? keyLiveEntityBranch(entityId, ENTITY_COLLECTION_NAMESPACE_TAG[namespace], record.path)
    : keyLiveEntityLeaf(
        entityId,
        ENTITY_COLLECTION_NAMESPACE_TAG[namespace],
        record.keyBytes ??
          (() => {
            throw new Error('STORAGE_ENTITY_TREE_LEAF_KEY_MISSING');
          })(),
      );

export const projectEntityTreeChanges = (
  entityId: string,
  next: EntityState,
  previous?: EntityState,
): Readonly<{ puts: EntityTreeRow[]; dels: Buffer[] }> => {
  const puts: EntityTreeRow[] = [];
  const dels: Buffer[] = [];
  for (const namespace of ENTITY_COLLECTION_NAMESPACES) {
    appendRadixTreeChanges<EntityTreeRecord, EntityTree>({
      puts,
      dels,
      nextTree: entityTreeFromState(next, namespace),
      previousTree: previous ? entityTreeFromState(previous, namespace) : undefined,
      encodePut: node => rowForRecord(entityId, namespace, node),
      encodeDelKey: ref => keyForRef(entityId, namespace, ref),
    });
  }
  return { puts, dels };
};

const decodeLeaf = (value: unknown, keyBytes: Uint8Array): EntityTreeRecord => {
  const leaf = decodeRadixLeafEnvelope(value, 'ENTITY');
  if (typeof leaf.key !== 'string') throw new Error('STORAGE_ENTITY_LEAF_KEY');
  return {
    kind: 'leaf',
    path: radixMerklePathSlots(keyBytes, 16),
    key: leaf.key,
    keyBytes: Uint8Array.from(keyBytes),
    value: leaf.value,
  };
};

const readTreeRecords = async (
  db: RuntimeDbLike,
  entityId: string,
  namespace: EntityCollectionNamespace,
): Promise<EntityTreeRecord[]> => {
  const tag = ENTITY_COLLECTION_NAMESPACE_TAG[namespace];
  const [branches, leaves] = await Promise.all([
    readPrefixRows(db, keyLiveEntityTreePrefix(KEY_LIVE_ENTITY_BRANCH, entityId, tag)),
    readPrefixRows(db, keyLiveEntityTreePrefix(KEY_LIVE_ENTITY_LEAF, entityId, tag)),
  ]);
  const records: EntityTreeRecord[] = branches.map(({ key, value }) => {
    const parsed = parseLiveEntityBranchKey(key);
    if (NAMESPACE_BY_TAG.get(parsed.namespaceTag) !== namespace) throw new Error('STORAGE_ENTITY_BRANCH_NAMESPACE');
    return decodeRadixBranchRecord(decodeBuffer(value), parsed.path, 'entity');
  });
  for (const { key, value } of leaves) {
    const parsed = parseLiveEntityLeafKey(key);
    if (NAMESPACE_BY_TAG.get(parsed.namespaceTag) !== namespace) throw new Error('STORAGE_ENTITY_LEAF_NAMESPACE');
    records.push(decodeLeaf(decodeBuffer(value), parsed.payload));
  }
  return records;
};

export const hydrateEntityTrees = async (
  db: RuntimeDbLike,
  entityId: string,
  descriptors: readonly StorageEntityTreeDescriptor[],
): Promise<Map<EntityCollectionNamespace, EntityTree>> => {
  const trees = new Map<EntityCollectionNamespace, EntityTree>();
  const loaded = await Promise.all(descriptors.map(async descriptor =>
    ({ descriptor, records: await readTreeRecords(db, entityId, descriptor.namespace) })));
  for (const { descriptor, records } of loaded) {
    const tree = PersistentEntityCollectionMap.fromNodeRecords(
      records,
      descriptor.namespace === 'paybookEntries' ? 'paybookHashlock' : 'text',
    );
    if (tree.rootHash() !== descriptor.rootHash || tree.size !== descriptor.leafCount) {
      throw new Error(`STORAGE_ENTITY_TREE_ROOT_MISMATCH:${descriptor.namespace}`);
    }
    trees.set(descriptor.namespace, tree);
  }
  return trees;
};

export const entityTreeStorageKeys = async (
  db: RuntimeDbLike,
  entityId: string,
): Promise<Buffer[]> => {
  const keys: Buffer[] = [];
  for (const tag of [KEY_LIVE_ENTITY_BRANCH, KEY_LIVE_ENTITY_LEAF] as const) {
    for await (const key of iterateKeys(db, { prefix: keyLiveEntityTreePrefix(tag, entityId) })) {
      keys.push(key);
    }
  }
  return keys;
};
