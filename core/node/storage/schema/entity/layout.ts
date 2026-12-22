/**
 * Canonical Entity checkpoint layout.
 *
 * The root is a small static manifest. Scalar fields live at permanent tagged
 * keys and large values are deterministic chunks. Growing Entity collections
 * are the exact in-memory Patricia nodes, never a recursively rebuilt document
 * tree. One outer Runtime WAL batch atomically installs every row.
 */
import type { EntityState } from '../../../../entity/types';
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
import { ENTITY_COLLECTION_NAMESPACES, entityTreeCodec, entityTreeFromState } from './graph-codec';
import {
  STORAGE_ENTITY_FIELD_BY_TAG,
  STORAGE_ENTITY_FIELD_TAG,
  type StorageEntityField,
} from './field-tags';

import {
  decodeTaggedManifest,
  encodeTaggedField,
  readTaggedField,
  taggedLayoutChanges,
  taggedLayoutKeys,
  type TaggedLayoutChanges,
} from '../tagged-field-layout';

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

export const decodeEntityGraphManifest = (value: Buffer) => decodeTaggedManifest(value, {
  ...LAYOUT,
  isScalarTag: tag => {
    const field = STORAGE_ENTITY_FIELD_BY_TAG.get(tag);
    return field !== undefined && !TREE_FIELDS.has(field);
  },
  namespaces: ENTITY_COLLECTION_NAMESPACES,
});

export const prepareEntityStorageLayout = (
  entityId: string,
  rootKey: Buffer,
  state: EntityState,
  previous?: EntityState,
): TaggedLayoutChanges => taggedLayoutChanges({
  ...LAYOUT,
  rootKey,
  fields: encodedEntityFields(entityId, state),
  priorFields: previous ? encodedEntityFields(entityId, previous) : [],
  trees: entityTreeCodec.descriptors(namespace => entityTreeFromState(state, namespace)),
  treeChanges: entityTreeCodec.changes(
    [entityId],
    namespace => entityTreeFromState(state, namespace),
    previous && (namespace => entityTreeFromState(previous, namespace)),
  ),
});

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
  manifest.fields.forEach(({ tag }, index) => {
    raw[STORAGE_ENTITY_FIELD_BY_TAG.get(tag)!] = values[index];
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
