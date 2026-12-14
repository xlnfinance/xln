/**
 * Account storage is the exact physical projection of its RAM Patricia maps.
 * Headers retain only namespace roots/counts; branch/leaf rows stay below the
 * LevelDB record budget and hydrate by relinking, never by flattening a blob.
 */
import {
  ACCOUNT_STATE_MAP_NAMESPACES,
  isPersistentAccountStateMap,
  PersistentAccountStateMap,
  type AccountStateMapKey,
  type AccountStateMapNamespace,
} from '../../../account/state/persistent-state-map';
import type { AccountReplica } from '../../../types/account';
import type { PersistentRadixNodeRecord } from '../../../protocol/state/persistent-radix-value-map';
import { radixMerklePathSlots } from '../../../protocol/state/radix-merkle';
import { decodeBuffer } from '../codec/codec';
import {
  appendRadixTreeChanges,
  boundedStorageRow,
  decodeRadixBranchRecord,
  decodeRadixLeafEnvelope,
  type RadixStorageRow,
} from './radix-graph-codec';
import { iterateKeys, readPrefixRows } from '../database/level';
import {
  KEY_LIVE_ACCOUNT_BRANCH,
  KEY_LIVE_ACCOUNT_LEAF,
  keyLiveAccountBranch,
  keyLiveAccountLeaf,
  keyLiveAccountTreePrefix,
  parseLiveAccountBranchKey,
  parseLiveAccountLeafKey,
} from '../keys';
import type { RuntimeDbLike } from '../types';

export const ACCOUNT_TREE_NAMESPACE_TAG = Object.freeze({
  deltas: 1,
  locks: 2,
  pulls: 3,
  swapOffers: 4,
  subcontracts: 5,
  lendingIntents: 6,
  requestedRebalance: 7,
  requestedRebalanceFeeState: 8,
  rebalanceFeePolicies: 9,
  pendingWithdrawals: 10,
  rebalanceShadowPolicy: 11,
  rebalanceShadowSubmitted: 12,
} as const satisfies Record<AccountStateMapNamespace, number>);

const ACCOUNT_TREE_NAMESPACE_BY_TAG = new Map<number, AccountStateMapNamespace>(
  Object.entries(ACCOUNT_TREE_NAMESPACE_TAG).map(([namespace, tag]) => [tag, namespace as AccountStateMapNamespace]),
);

export type StorageAccountTreeDescriptor = Readonly<{
  namespace: AccountStateMapNamespace;
  rootHash: string;
  leafCount: number;
}>;

type AccountTree = PersistentAccountStateMap<AccountStateMapKey, unknown>;
type AccountTreeRecord = PersistentRadixNodeRecord<AccountStateMapKey, unknown>;
type AccountTreeRow = RadixStorageRow;

const accountTree = (value: unknown, namespace: AccountStateMapNamespace): AccountTree => {
  if (!isPersistentAccountStateMap(value) || value.namespace !== namespace) {
    throw new Error(`STORAGE_ACCOUNT_TREE_REQUIRED:${namespace}`);
  }
  return value;
};

const accountTreeFromReplica = (
  account: AccountReplica,
  namespace: AccountStateMapNamespace,
): AccountTree | undefined => {
  switch (namespace) {
    case 'deltas':
      return accountTree(account.state.deltas, namespace);
    case 'locks':
      return accountTree(account.state.locks, namespace);
    case 'pulls':
      return account.state.pulls === undefined ? undefined : accountTree(account.state.pulls, namespace);
    case 'swapOffers':
      return accountTree(account.state.swapOffers, namespace);
    case 'subcontracts':
      return account.state.subcontracts === undefined ? undefined : accountTree(account.state.subcontracts, namespace);
    case 'lendingIntents':
      return account.state.lendingIntents === undefined
        ? undefined
        : accountTree(account.state.lendingIntents, namespace);
    case 'requestedRebalance':
      return accountTree(account.state.requestedRebalance, namespace);
    case 'requestedRebalanceFeeState':
      return accountTree(account.state.requestedRebalanceFeeState, namespace);
    case 'rebalanceFeePolicies':
      return account.state.rebalanceFeePolicies === undefined
        ? undefined
        : accountTree(account.state.rebalanceFeePolicies, namespace);
    case 'pendingWithdrawals':
      return accountTree(account.pendingWithdrawals, namespace);
    case 'rebalanceShadowPolicy':
      return accountTree(account.shadow.rebalance.policy, namespace);
    case 'rebalanceShadowSubmitted':
      return accountTree(account.shadow.rebalance.submittedAtByToken, namespace);
  }
};

export const projectAccountTreeDescriptors = (account: AccountReplica): StorageAccountTreeDescriptor[] =>
  ACCOUNT_STATE_MAP_NAMESPACES.flatMap(namespace => {
    const tree = accountTreeFromReplica(account, namespace);
    return tree ? [{ namespace, rootHash: tree.rootHash(), leafCount: tree.size }] : [];
  });

const boundedRow = (key: Buffer, value: unknown): AccountTreeRow =>
  boundedStorageRow(key, value, (bytes, keyHex) => `STORAGE_ACCOUNT_TREE_ROW_TOO_LARGE:${bytes}:${keyHex}`);

const rowForRecord = (
  entityId: string,
  counterpartyId: string,
  namespace: AccountStateMapNamespace,
  record: AccountTreeRecord,
): AccountTreeRow => {
  const tag = ACCOUNT_TREE_NAMESPACE_TAG[namespace];
  return record.kind === 'branch'
    ? boundedRow(keyLiveAccountBranch(entityId, counterpartyId, tag, record.path), { children: record.children })
    : boundedRow(keyLiveAccountLeaf(entityId, counterpartyId, tag, record.keyBytes), {
        key: record.key,
        value: record.value,
      });
};

const keyForRef = (
  entityId: string,
  counterpartyId: string,
  namespace: AccountStateMapNamespace,
  record: Readonly<{ kind: 'branch' | 'leaf'; path: readonly number[]; keyBytes?: Uint8Array }>,
): Buffer =>
  record.kind === 'branch'
    ? keyLiveAccountBranch(entityId, counterpartyId, ACCOUNT_TREE_NAMESPACE_TAG[namespace], record.path)
    : keyLiveAccountLeaf(
        entityId,
        counterpartyId,
        ACCOUNT_TREE_NAMESPACE_TAG[namespace],
        record.keyBytes ??
          (() => {
            throw new Error('STORAGE_ACCOUNT_TREE_LEAF_KEY_MISSING');
          })(),
      );

export const projectAccountTreeChanges = (
  entityId: string,
  counterpartyId: string,
  next: AccountReplica,
  previous?: AccountReplica,
): Readonly<{ puts: AccountTreeRow[]; dels: Buffer[] }> => {
  const puts: AccountTreeRow[] = [];
  const dels: Buffer[] = [];
  for (const namespace of ACCOUNT_STATE_MAP_NAMESPACES) {
    appendRadixTreeChanges<AccountTreeRecord, AccountTree>({
      puts,
      dels,
      nextTree: accountTreeFromReplica(next, namespace),
      previousTree: previous ? accountTreeFromReplica(previous, namespace) : undefined,
      encodePut: node => rowForRecord(entityId, counterpartyId, namespace, node),
      encodeDelKey: ref => keyForRef(entityId, counterpartyId, namespace, ref),
    });
  }
  return { puts, dels };
};

const decodeLeaf = (value: unknown, keyBytes: Uint8Array): AccountTreeRecord => {
  const leaf = decodeRadixLeafEnvelope(value, 'ACCOUNT');
  if (typeof leaf.key !== 'string' && !Number.isSafeInteger(leaf.key)) throw new Error('STORAGE_ACCOUNT_LEAF_KEY');
  return {
    kind: 'leaf',
    path: radixMerklePathSlots(keyBytes, 16),
    key: leaf.key as AccountStateMapKey,
    keyBytes: Uint8Array.from(keyBytes),
    value: leaf.value,
  };
};

const readTreeRecords = async (
  db: RuntimeDbLike,
  entityId: string,
  counterpartyId: string,
  namespace: AccountStateMapNamespace,
): Promise<AccountTreeRecord[]> => {
  const tag = ACCOUNT_TREE_NAMESPACE_TAG[namespace];
  const [branches, leaves] = await Promise.all([
    readPrefixRows(db, keyLiveAccountTreePrefix(KEY_LIVE_ACCOUNT_BRANCH, entityId, counterpartyId, tag)),
    readPrefixRows(db, keyLiveAccountTreePrefix(KEY_LIVE_ACCOUNT_LEAF, entityId, counterpartyId, tag)),
  ]);
  const records: AccountTreeRecord[] = branches.map(({ key, value }) => {
    const parsed = parseLiveAccountBranchKey(key);
    if (ACCOUNT_TREE_NAMESPACE_BY_TAG.get(parsed.namespaceTag) !== namespace)
      throw new Error('STORAGE_ACCOUNT_BRANCH_NAMESPACE');
    return decodeRadixBranchRecord(decodeBuffer(value), parsed.path, 'account');
  });
  for (const { key, value } of leaves) {
    const parsed = parseLiveAccountLeafKey(key);
    if (ACCOUNT_TREE_NAMESPACE_BY_TAG.get(parsed.namespaceTag) !== namespace)
      throw new Error('STORAGE_ACCOUNT_LEAF_NAMESPACE');
    records.push(decodeLeaf(decodeBuffer(value), parsed.payload));
  }
  return records;
};

export const hydrateAccountTrees = async (
  db: RuntimeDbLike,
  entityId: string,
  counterpartyId: string,
  descriptors: readonly StorageAccountTreeDescriptor[],
): Promise<Map<AccountStateMapNamespace, AccountTree>> => {
  const trees = new Map<AccountStateMapNamespace, AccountTree>();
  const loaded = await Promise.all(descriptors.map(async descriptor =>
    ({ descriptor, records: await readTreeRecords(db, entityId, counterpartyId, descriptor.namespace) })));
  for (const { descriptor, records } of loaded) {
    const tree = PersistentAccountStateMap.fromNodeRecords(descriptor.namespace, records);
    if (tree.rootHash() !== descriptor.rootHash || tree.size !== descriptor.leafCount) {
      throw new Error(`STORAGE_ACCOUNT_TREE_ROOT_MISMATCH:${descriptor.namespace}`);
    }
    trees.set(descriptor.namespace, tree);
  }
  return trees;
};

export const accountTreeStorageKeys = async (
  db: RuntimeDbLike,
  entityId: string,
  counterpartyId: string,
): Promise<Buffer[]> => {
  const keys: Buffer[] = [];
  for (const tag of [KEY_LIVE_ACCOUNT_BRANCH, KEY_LIVE_ACCOUNT_LEAF] as const) {
    const prefix = keyLiveAccountTreePrefix(tag, entityId, counterpartyId);
    for await (const key of iterateKeys(db, { prefix })) keys.push(key);
  }
  return keys;
};
