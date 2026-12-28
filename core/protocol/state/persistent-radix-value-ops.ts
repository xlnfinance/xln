/**
 * Patricia node ops: own keys/values, path-copy, lazy seal.
 * Hash work exists only at the root/storage boundary.
 */
import { bytesEqual } from '../../support/bytes/hex-bytes';
import {
  computeRadixMerkleBranchHashFromSlots,
  computeRadixMerkleEdgeHash,
  computeRadixMerkleLeafHashFromHex,
  radixMerklePathSlots,
  type RadixMerkleRadix,
} from './radix-merkle';

export type PersistentRadixValueMapOptions<K, V> = Readonly<{
  radix: RadixMerkleRadix;
  /** Own an immutable key for a leaf/DB record. Not a Merkle seal. */
  ownKey(key: K): K;
  keyBytes(key: K): Uint8Array;
  valueHash(value: V): string;
  /** Own an immutable value for a leaf. Not a Merkle seal. */
  ownValue(value: V): V;
  /** Derived indexes may reuse the path-copy trie without paying for a second commitment. */
  commitment?: boolean;
  /**
   * Optional storage-only equality check for leaf fields excluded from `valueHash`
   * (e.g., pendingWithdrawal signature). When provided and false on equal leaf hashes,
   * `nodeChangesSince` still emits the leaf put so LevelDB stays exact.
   */
  storageValueEqual?: (left: V, right: V) => boolean;
}>;

/** An owned key with its canonical bytes; the type of a key that needs no second encoding. */
export type OwnedRadixKey<K> = Readonly<{ key: K; keyBytes: Uint8Array }>;

/** `keyBytes` is present only when the key is already owned. */
export type RadixFoldMutation<K, V> = Readonly<{ key: K; keyBytes?: Uint8Array }> & (
  | Readonly<{ kind: 'put'; value: V }>
  | Readonly<{ kind: 'delete' }>
);

/** Mutable `.hash` is a derived RAM cache. Disk records never store it on this node. */
export interface RadixValueLeaf<K, V> extends OwnedRadixKey<K> {
  readonly kind: 'leaf';
  readonly path: readonly number[];
  readonly value: V;
  /** Derived RAM cache of options.valueHash(value); never serialized. */
  valueHash?: string;
  hash?: string;
}

export type RadixValueBranch<K, V> = {
  readonly kind: 'branch';
  readonly path: readonly number[];
  /** Slot-indexed fanout: canonical order is structural, never sorted at runtime. */
  readonly children: readonly (RadixValueNode<K, V> | undefined)[];
  /** Parent-owned child commitments. Missing means this slot is not sealed yet. */
  readonly edgeHashes: (string | undefined)[];
  hash?: string;
};

export type RadixValueNode<K, V> = RadixValueLeaf<K, V> | RadixValueBranch<K, V>;

export const radixCommonPrefixLength = (left: readonly number[], right: readonly number[]): number => {
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && left[index] === right[index]) index += 1;
  return index;
};

export const ownRadixKey = <K, V>(options: PersistentRadixValueMapOptions<K, V>, key: K): OwnedRadixKey<K> => {
  const owned = options.ownKey(key);
  const keyBytes = Uint8Array.from(options.keyBytes(owned));
  if (keyBytes.length === 0) throw new Error('PERSISTENT_RADIX_KEY_EMPTY');
  return { key: owned, keyBytes };
};

export const makeRadixLeaf = <K, V>(
  options: PersistentRadixValueMapOptions<K, V>,
  { key, keyBytes }: OwnedRadixKey<K>,
  value: V,
): RadixValueLeaf<K, V> => ({
  kind: 'leaf',
  key,
  keyBytes,
  path: radixMerklePathSlots(keyBytes, options.radix),
  value: options.ownValue(value),
});

export const makeRadixBranch = <K, V>(
  options: PersistentRadixValueMapOptions<K, V>,
  path: readonly number[],
  nodes: readonly RadixValueNode<K, V>[],
): RadixValueBranch<K, V> => {
  const children: Array<RadixValueNode<K, V> | undefined> = Array(options.radix);
  for (const child of nodes) {
    const slot = child.path[path.length];
    if (slot === undefined) throw new Error('PERSISTENT_RADIX_KEY_PREFIX_COLLISION');
    children[slot] = child;
  }
  return { kind: 'branch', path, children, edgeHashes: Array(options.radix) };
};

const replaceRadixBranchChild = <K, V>(
  branch: RadixValueBranch<K, V>,
  slot: number,
  child: RadixValueNode<K, V> | undefined,
): RadixValueBranch<K, V> => {
  const children = branch.children.slice();
  children[slot] = child;
  const edgeHashes = branch.edgeHashes.slice();
  edgeHashes[slot] = undefined;
  return { kind: 'branch', path: branch.path, children, edgeHashes };
};

export const putRadixNode = <K, V>(
  options: PersistentRadixValueMapOptions<K, V>,
  node: RadixValueNode<K, V> | null,
  leaf: RadixValueLeaf<K, V>,
): Readonly<{ node: RadixValueNode<K, V>; inserted: boolean }> => {
  if (!node) return { node: leaf, inserted: true };
  if (node.kind === 'leaf' && bytesEqual(node.keyBytes, leaf.keyBytes)) {
    return { node: node.value === leaf.value ? node : leaf, inserted: false };
  }
  const shared = radixCommonPrefixLength(node.path, leaf.path);
  if (node.kind === 'leaf' || shared < node.path.length) {
    return { node: makeRadixBranch(options, node.path.slice(0, shared), [node, leaf]), inserted: true };
  }
  const slot = leaf.path[shared];
  if (slot === undefined) throw new Error('PERSISTENT_RADIX_KEY_PREFIX_COLLISION');
  const previous = node.children[slot] ?? null;
  const updated = putRadixNode(options, previous, leaf);
  return updated.node === previous
    ? { node, inserted: false }
    : { node: replaceRadixBranchChild(node, slot, updated.node), inserted: updated.inserted };
};

/** Returns the same node when the key is absent. */
export const deleteRadixNode = <K, V>(
  node: RadixValueNode<K, V>,
  path: readonly number[],
  keyBytes: Uint8Array,
): RadixValueNode<K, V> | null => {
  if (node.kind === 'leaf') return bytesEqual(node.keyBytes, keyBytes) ? null : node;
  // Only the slots select a candidate; the full leaf key checks every compressed prefix.
  const slot = path[node.path.length];
  const previous = slot === undefined ? undefined : node.children[slot];
  if (slot === undefined || !previous) return node;
  const updated = deleteRadixNode(previous, path, keyBytes);
  if (updated === previous) return node;
  let remainingCount = 0;
  let survivor: RadixValueNode<K, V> | null = null;
  for (let index = 0; index < node.children.length; index += 1) {
    const entry = index === slot ? updated : node.children[index];
    if (!entry) continue;
    remainingCount += 1;
    survivor = entry;
  }
  return remainingCount > 1 ? replaceRadixBranchChild(node, slot, updated ?? undefined) : survivor;
};

/** A committed root is always a branch at the empty path, also for a single leaf. */
export const ensureRadixRootBranch = <K, V>(
  options: PersistentRadixValueMapOptions<K, V>,
  node: RadixValueNode<K, V> | null,
): RadixValueBranch<K, V> | null => {
  if (!node) return null;
  if (node.kind === 'branch' && node.path.length === 0) return node;
  return makeRadixBranch(options, [], [node]);
};

export const leafValueHash = <K, V>(
  options: PersistentRadixValueMapOptions<K, V>,
  leaf: RadixValueLeaf<K, V>,
): string => (leaf.valueHash ??= options.valueHash(leaf.value));

export const sealRadixNode = <K, V>(
  options: PersistentRadixValueMapOptions<K, V>,
  node: RadixValueNode<K, V>,
): string => {
  if (node.hash !== undefined) return node.hash;
  if (node.kind === 'leaf') {
    node.hash = computeRadixMerkleLeafHashFromHex(node.keyBytes, leafValueHash(options, node));
    return node.hash;
  }
  for (let slot = 0; slot < node.children.length; slot += 1) {
    const child = node.children[slot];
    if (!child) continue;
    const childHash = sealRadixNode(options, child);
    if (node.edgeHashes[slot] === undefined) {
      node.edgeHashes[slot] = computeRadixMerkleEdgeHash(
        options.radix,
        node.path,
        child.kind,
        child.path,
        childHash,
      );
    }
  }
  node.hash = computeRadixMerkleBranchHashFromSlots(options.radix, node.edgeHashes);
  return node.hash;
};
