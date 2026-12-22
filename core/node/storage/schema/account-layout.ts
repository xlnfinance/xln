/**
 * Canonical Account storage node. The root commits permanent field rows plus
 * the roots of the real in-memory Patricia maps. Never recursively graphify
 * the envelope: that creates a second tree and makes checkpoints O(Account).
 * Static field keys let a checkpoint overwrite exactly the changed values.
 */
import { record } from '../../../support/boundary-guards';
import { readRawOrNull } from '../database/level';
import type { RuntimeDbLike, StorageAccountDoc } from '../types';
import type { AccountReplica, AccountState } from '../../../types/account';
import {
  STORAGE_ACCOUNT_FIELD_BY_TAG,
  STORAGE_ACCOUNT_FIELD_TAG,
  type StorageAccountField,
} from './account-field-tags';
import {
  ACCOUNT_STATE_MAP_NAMESPACES,
  type AccountStateMapNamespace,
} from '../../../account/state/persistent-state-map';
import { accountTreeCodec, accountTreeFromReplica } from './account-graph-codec';
import { validateStorageAccountDocValue } from './schema-state-docs';
import {
  KEY_LIVE_ACCOUNT_BRANCH,
  KEY_LIVE_ACCOUNT_LEAF,
  keyLiveAccountField,
  keyLiveAccountFieldChunk,
  keyLiveAccountFieldPrefix,
  keyLiveAccountTreePrefix,
} from '../keys';
import {
  decodeTaggedManifest,
  encodeTaggedField,
  readTaggedField,
  taggedLayoutChanges,
  taggedLayoutKeys,
  type TaggedLayoutChanges,
} from './tagged-field-layout';

const LAYOUT = { label: 'ACCOUNT', version: { version: 4 } } as const;

const fieldKeys = (entityId: string, counterpartyId: string) => ({
  field: (tag: number) => keyLiveAccountField(entityId, counterpartyId, tag),
  chunk: (tag: number, index: number) => keyLiveAccountFieldChunk(entityId, counterpartyId, tag, index),
});

const TREE_FIELDS = new Set<StorageAccountField>([
  'state.deltas', 'state.locks', 'state.swapOffers', 'state.pulls',
  'state.subcontracts', 'state.lendingIntents', 'state.requestedRebalance',
  'state.requestedRebalanceFeeState', 'state.rebalanceFeePolicies',
  'pendingWithdrawals',
]);

const isStateField = (field: StorageAccountField): field is `state.${keyof AccountState & string}` =>
  field.startsWith('state.');

const stateFieldName = (field: `state.${keyof AccountState & string}`): keyof AccountState =>
  field.slice('state.'.length) as keyof AccountState;

const hasAccountField = (doc: StorageAccountDoc, field: StorageAccountField): boolean =>
  isStateField(field)
    ? Object.hasOwn(doc.state, stateFieldName(field))
    : Object.hasOwn(doc, field);

const scalarShadow = (doc: StorageAccountDoc): unknown => {
  const { policy: _policy, submittedAtByToken: _submitted, ...rebalance } = doc.shadow.rebalance;
  return { ...doc.shadow, rebalance };
};

const accountFieldValue = (doc: StorageAccountDoc, field: StorageAccountField): unknown => {
  if (field === 'shadow') return scalarShadow(doc);
  return isStateField(field)
    ? doc.state[stateFieldName(field)]
    : doc[field as keyof AccountReplica];
};

const assertKnownFields = (doc: StorageAccountDoc): void => {
  for (const field of Object.getOwnPropertyNames(doc)) {
    if (field !== 'state' && !(field in STORAGE_ACCOUNT_FIELD_TAG)) {
      throw new Error(`STORAGE_ACCOUNT_FIELD_UNKNOWN:${field}`);
    }
  }
  for (const field of Object.getOwnPropertyNames(doc.state)) {
    if (!(`state.${field}` in STORAGE_ACCOUNT_FIELD_TAG)) {
      throw new Error(`STORAGE_ACCOUNT_STATE_FIELD_UNKNOWN:${field}`);
    }
  }
};

const encodedAccountFields = (entityId: string, counterpartyId: string, doc: StorageAccountDoc) => {
  assertKnownFields(doc);
  const keys = fieldKeys(entityId, counterpartyId);
  return (Object.keys(STORAGE_ACCOUNT_FIELD_TAG) as StorageAccountField[])
    .filter(field => !TREE_FIELDS.has(field) && hasAccountField(doc, field))
    .map(field => encodeTaggedField(keys, STORAGE_ACCOUNT_FIELD_TAG[field], accountFieldValue(doc, field)))
    .sort((left, right) => left.descriptor.tag - right.descriptor.tag);
};

export const decodeAccountGraphManifest = (value: Buffer) => decodeTaggedManifest(value, {
  ...LAYOUT,
  isScalarTag: tag => {
    const field = STORAGE_ACCOUNT_FIELD_BY_TAG.get(tag);
    return field !== undefined && !TREE_FIELDS.has(field);
  },
  namespaces: ACCOUNT_STATE_MAP_NAMESPACES,
});

export const prepareAccountStorageLayout = (
  entityId: string,
  counterpartyId: string,
  rootKey: Buffer,
  doc: StorageAccountDoc,
  previous?: StorageAccountDoc,
): TaggedLayoutChanges => taggedLayoutChanges({
  ...LAYOUT,
  rootKey,
  fields: encodedAccountFields(entityId, counterpartyId, doc),
  priorFields: previous ? encodedAccountFields(entityId, counterpartyId, previous) : [],
  trees: accountTreeCodec.descriptors(namespace => accountTreeFromReplica(doc, namespace)),
  treeChanges: accountTreeCodec.changes(
    [entityId, counterpartyId],
    namespace => accountTreeFromReplica(doc, namespace),
    previous && (namespace => accountTreeFromReplica(previous, namespace)),
  ),
});

export const prepareAccountStorageDelete = (
  db: RuntimeDbLike,
  entityId: string,
  counterpartyId: string,
  rootKey: Buffer,
): Promise<Buffer[]> => taggedLayoutKeys(db, rootKey, decodeAccountGraphManifest, [
  keyLiveAccountFieldPrefix(entityId, counterpartyId),
  keyLiveAccountTreePrefix(KEY_LIVE_ACCOUNT_BRANCH, entityId, counterpartyId),
  keyLiveAccountTreePrefix(KEY_LIVE_ACCOUNT_LEAF, entityId, counterpartyId),
]);

const installTree = (
  state: Record<string, unknown>,
  replica: Record<string, unknown>,
  namespace: AccountStateMapNamespace,
  tree: unknown,
): void => {
  if (namespace === 'pendingWithdrawals') {
    replica['pendingWithdrawals'] = tree;
    return;
  }
  if (namespace === 'rebalanceShadowPolicy' || namespace === 'rebalanceShadowSubmitted') {
    const shadow = record(replica['shadow'], 'STORAGE_ACCOUNT_SHADOW_INVALID');
    const rebalance = record(shadow['rebalance'], 'STORAGE_ACCOUNT_SHADOW_REBALANCE_INVALID');
    replica['shadow'] = {
      ...shadow,
      rebalance: {
        ...rebalance,
        [namespace === 'rebalanceShadowPolicy' ? 'policy' : 'submittedAtByToken']: tree,
      },
    };
    return;
  }
  state[namespace] = tree;
};

export const readAccountStorageLayout = async (
  db: RuntimeDbLike,
  entityId: string,
  counterpartyId: string,
  rootKey: Buffer,
): Promise<{ doc: StorageAccountDoc; rootValue: Buffer } | null> => {
  const rootValue = await readRawOrNull(db, rootKey);
  if (!rootValue) return null;
  const manifest = decodeAccountGraphManifest(rootValue);
  const keys = fieldKeys(entityId, counterpartyId);
  const replica: Record<string, unknown> = {};
  const state: Record<string, unknown> = {};
  // Field rows and state trees are requested together.
  const [values, trees] = await Promise.all([
    Promise.all(manifest.fields.map(descriptor => readTaggedField(db, LAYOUT.label, keys, descriptor))),
    accountTreeCodec.hydrate(db, [entityId, counterpartyId], manifest.trees),
  ]);
  manifest.fields.forEach(({ tag }, index) => {
    const field = STORAGE_ACCOUNT_FIELD_BY_TAG.get(tag)!;
    if (isStateField(field)) state[stateFieldName(field)] = values[index];
    else replica[field] = values[index];
  });
  for (const [namespace, tree] of trees) installTree(state, replica, namespace, tree);
  return { doc: validateStorageAccountDocValue({ ...replica, state }), rootValue };
};
