/** Exact LevelDB projection of Entity-owned persistent Patricia collections. */
import type { EntityState } from '../../../../entity/types';
import {
  isPersistentEntityCollectionMap,
  PersistentEntityCollectionMap,
} from '../../../../entity/state/persistent-collection-map';
import { ownedTreeCodec } from '../radix-graph-codec';
import {
  KEY_LIVE_ENTITY_BRANCH,
  KEY_LIVE_ENTITY_LEAF,
  keyLiveEntityBranch,
  keyLiveEntityLeaf,
  keyLiveEntityTreePrefix,
  parseLiveEntityBranchKey,
  parseLiveEntityLeafKey,
} from '../../keys';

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

type EntityTree = PersistentEntityCollectionMap<unknown>;

const entityTree = (value: unknown, namespace: EntityCollectionNamespace): EntityTree => {
  if (!isPersistentEntityCollectionMap(value)) {
    throw new Error(`STORAGE_ENTITY_TREE_REQUIRED:${namespace}`);
  }
  return value;
};

export const entityTreeFromState = (state: EntityState, namespace: EntityCollectionNamespace): EntityTree | undefined => {
  const value =
    namespace === 'crontabHooks'
      ? state.crontabState?.hooks
      : namespace === 'paybookEntries'
        ? state.paybook.entries
        : state[namespace];
  return value === undefined ? undefined : entityTree(value, namespace);
};

export const entityTreeCodec = ownedTreeCodec<
  readonly [entityId: string], EntityCollectionNamespace, string, EntityTree
>({
  label: 'ENTITY',
  namespaces: ENTITY_COLLECTION_NAMESPACES,
  tags: ENTITY_COLLECTION_NAMESPACE_TAG,
  keys: ([entityId], tag) => ({
    branch: path => keyLiveEntityBranch(entityId, tag, path),
    leaf: keyBytes => keyLiveEntityLeaf(entityId, tag, keyBytes),
    branchPrefix: () => keyLiveEntityTreePrefix(KEY_LIVE_ENTITY_BRANCH, entityId, tag),
    leafPrefix: () => keyLiveEntityTreePrefix(KEY_LIVE_ENTITY_LEAF, entityId, tag),
  }),
  parseBranchKey: parseLiveEntityBranchKey,
  parseLeafKey: parseLiveEntityLeafKey,
  isKey: (value): value is string => typeof value === 'string',
  relink: (namespace, records) => PersistentEntityCollectionMap.fromNodeRecords(
    records,
    namespace === 'paybookEntries' ? 'paybookHashlock' : 'text',
  ),
});
