/**
 * Canonical Entity checkpoint layout.
 *
 * The root is a small static manifest. Scalar fields live at permanent tagged
 * keys and large values are deterministic chunks. Growing Entity collections
 * are the exact in-memory Patricia nodes, never a recursively rebuilt document
 * tree. One outer Runtime WAL batch atomically installs every row.
 */
import type { EntityState } from '../../../../entity/types';
import type { PersistentEntityCollectionMap } from '../../../../entity/state/persistent-collection-map';
import { readRawOrNull } from '../../database/level';
import {
  KEY_LIVE_ENTITY_BRANCH,
  KEY_LIVE_ENTITY_LEAF,
  STORAGE_SCHEMA_VERSION,
  keyLiveEntityField,
  keyLiveEntityFieldChunk,
  keyLiveEntityFieldPrefix,
  keyLiveEntityTreePrefix,
} from '../../keys';
import type { RuntimeDbLike, StorageEntityCoreDoc } from '../../types';
import { projectEntityScalarDoc, type StorageEntityScalarDoc } from '../../read/projections';
import { validateStorageEntityCoreDocValue } from '../schema-state-docs';
import { ENTITY_COLLECTION_NAMESPACES, entityTreeCodec, entityTreeFromState, type EntityCollectionNamespace } from './graph-codec';
import {
  STORAGE_ENTITY_FIELD_BY_TAG,
  STORAGE_ENTITY_FIELD_TAG,
  type StorageEntityField,
} from './field-tags';
import {
  readTaggedManifest,
  encodeTaggedField,
  readTaggedField,
  taggedFieldManifest,
  taggedLayoutChanges,
  taggedLayoutKeys,
  type TaggedFieldManifestEntry,
  type TaggedLayoutChanges,
} from '../nodes/tagged-field-layout';

type EntityTree = PersistentEntityCollectionMap<unknown>;

/**
 * Compact persisted baseline for one Entity: scalar field hashes/chunk counts
 * plus only the persistent collection map roots needed by `nodeChangesSince`.
 * Excludes `EntityState.accounts`, `orderbookExt`, and all scalar payloads so
 * the storage diff cache never pins full historical Entities in RAM.
 */
export type PersistedEntitySnapshot = Readonly<{
  fields: readonly TaggedFieldManifestEntry[];
  trees: Readonly<Partial<Record<EntityCollectionNamespace, EntityTree>>>;
}>;

export type EntityLayoutChanges = TaggedLayoutChanges & Readonly<{
  snapshot: PersistedEntitySnapshot;
}>;

const LAYOUT = { label: 'ENTITY', version: { schemaVersion: STORAGE_SCHEMA_VERSION } } as const;

const TREE_FIELDS = new Set<string>(ENTITY_COLLECTION_NAMESPACES);

const fieldKeys = (entityId: string) => ({
  field: (tag: number) => keyLiveEntityField(entityId, tag),
  chunk: (tag: number, index: number) => keyLiveEntityFieldChunk(entityId, tag, index),
});

const encodedEntityFields = (entityId: string, state: EntityState) => {
  const doc = projectEntityScalarDoc(state);
  const keys = fieldKeys(entityId);
  return (Object.keys(STORAGE_ENTITY_FIELD_TAG) as StorageEntityField[])
    .filter(field => !TREE_FIELDS.has(field) && Object.hasOwn(doc, field))
    .map(field => encodeTaggedField(keys, STORAGE_ENTITY_FIELD_TAG[field], doc[field as keyof StorageEntityScalarDoc]))
    .sort((left, right) => left.descriptor.tag - right.descriptor.tag);
};

export const decodeEntityGraphManifest = (value: Buffer) => readTaggedManifest(value, {
  ...LAYOUT,
  scalarField: tag => {
    const field = STORAGE_ENTITY_FIELD_BY_TAG.get(tag);
    return field === undefined || TREE_FIELDS.has(field) ? undefined : field;
  },
  namespaces: ENTITY_COLLECTION_NAMESPACES,
});

const entityTreesSnapshot = (state: EntityState): Readonly<Partial<Record<EntityCollectionNamespace, EntityTree>>> => {
  const trees: Partial<Record<EntityCollectionNamespace, EntityTree>> = {};
  for (const namespace of ENTITY_COLLECTION_NAMESPACES) {
    const tree = entityTreeFromState(state, namespace);
    if (tree !== undefined) trees[namespace] = tree;
  }
  return trees;
};

const isPersistedEntitySnapshot = (
  value: PersistedEntitySnapshot | EntityState,
): value is PersistedEntitySnapshot => !('entityId' in value);

export const snapshotEntityStorageManifest = (
  entityId: string,
  state: EntityState,
): PersistedEntitySnapshot => ({
  fields: taggedFieldManifest(encodedEntityFields(entityId, state)),
  trees: entityTreesSnapshot(state),
});

export const prepareEntityStorageLayout = (
  entityId: string,
  rootKey: Buffer,
  state: EntityState,
  previous?: PersistedEntitySnapshot | EntityState,
): EntityLayoutChanges => {
  const fields = encodedEntityFields(entityId, state);
  const snapshot: PersistedEntitySnapshot = {
    fields: taggedFieldManifest(fields),
    trees: entityTreesSnapshot(state),
  };
  const prior = previous === undefined
    ? undefined
    : isPersistedEntitySnapshot(previous)
      ? previous
      : snapshotEntityStorageManifest(entityId, previous);
  const layout = taggedLayoutChanges({
    ...LAYOUT,
    rootKey,
    fields,
    priorManifest: prior?.fields ?? [],
    priorKeys: fieldKeys(entityId),
    trees: entityTreeCodec.descriptors(namespace => snapshot.trees[namespace]),
    treeChanges: entityTreeCodec.changes(
      [entityId],
      namespace => snapshot.trees[namespace],
      prior && (namespace => prior.trees[namespace]),
    ),
  });
  return { ...layout, snapshot };
};

export const readEntityStorageLayout = async (
  db: RuntimeDbLike,
  entityId: string,
  rootKey: Buffer,
): Promise<{ doc: StorageEntityCoreDoc; rootValue: Buffer } | null> => {
  const rootValue = await readRawOrNull(db, rootKey);
  if (!rootValue) return null;
  const manifest = decodeEntityGraphManifest(rootValue);
  const raw: Record<string, unknown> = {};
  const keys = fieldKeys(entityId);
  // Field rows and collection trees are requested together.
  const [values, trees] = await Promise.all([
    Promise.all(manifest.fields.map(descriptor => readTaggedField(db, LAYOUT.label, keys, descriptor))),
    entityTreeCodec.hydrate(db, [entityId], manifest.trees),
  ]);
  manifest.fields.forEach(({ field }, index) => {
    raw[field] = values[index];
  });
  for (const [namespace, tree] of trees) {
    if (namespace === 'paybookEntries') {
      const paybook = raw['paybook'];
      if (typeof paybook !== 'object' || paybook === null || Array.isArray(paybook)) {
        throw new Error('STORAGE_ENTITY_PAYBOOK_SCALAR_MISSING');
      }
      raw['paybook'] = { ...paybook, entries: tree };
      continue;
    }
    if (namespace !== 'crontabHooks') {
      raw[namespace] = tree;
      continue;
    }
    const crontab = raw['crontabState'];
    if (typeof crontab !== 'object' || crontab === null || Array.isArray(crontab)) {
      throw new Error('STORAGE_ENTITY_CRONTAB_TASKS_MISSING');
    }
    raw['crontabState'] = { ...crontab, hooks: tree };
  }
  const validated = validateStorageEntityCoreDocValue(raw);
  return { doc: validated, rootValue };
};

export const prepareEntityStorageDelete = (
  db: RuntimeDbLike,
  entityId: string,
  rootKey: Buffer,
): Promise<Buffer[]> => taggedLayoutKeys(db, rootKey, decodeEntityGraphManifest, [
  keyLiveEntityFieldPrefix(entityId),
  keyLiveEntityTreePrefix(KEY_LIVE_ENTITY_BRANCH, entityId),
  keyLiveEntityTreePrefix(KEY_LIVE_ENTITY_LEAF, entityId),
]);
