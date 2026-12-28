import { bytesEqual, bytesToHex } from '../../support/bytes/hex-bytes';
import { createStructuredLogger } from '../../support/logger';
import { EMPTY_RADIX_MERKLE_ROOT, radixMerklePathSlots } from './radix-merkle';
import {
  deleteRadixNode,
  ensureRadixRootBranch,
  leafValueHash,
  makeRadixBranch,
  makeRadixLeaf,
  ownRadixKey,
  putRadixNode,
  radixCommonPrefixLength,
  sealRadixNode,
  type OwnedRadixKey,
  type PersistentRadixValueMapOptions,
  type RadixFoldMutation,
  type RadixValueBranch,
  type RadixValueLeaf,
  type RadixValueNode,
} from './persistent-radix-value-ops';

export type { PersistentRadixValueMapOptions, RadixFoldMutation } from './persistent-radix-value-ops';

type NodeKind = 'branch' | 'leaf';
type NodeRef = Readonly<{ kind: NodeKind; path: readonly number[] }>;

export type PersistentRadixBranchRecord = Readonly<{
  kind: 'branch';
  path: readonly number[];
  children: readonly Readonly<{
    slot: number;
    kind: NodeKind;
    path: readonly number[];
    edgeHash: string;
  }>[];
}>;

type PersistentRadixLeafRecord<K, V> = Readonly<{
  kind: 'leaf';
  path: readonly number[];
  key: K;
  keyBytes: Uint8Array;
  value: V;
}>;

export type PersistentRadixNodeRecord<K, V> =
  | PersistentRadixBranchRecord
  | PersistentRadixLeafRecord<K, V>;

export type PersistentRadixNodeCommitment = Readonly<{
  kind: NodeKind;
  path: readonly number[];
  hash: string;
}>;

type PersistentRadixNodeRef =
  | Readonly<{ kind: 'branch'; path: readonly number[] }>
  | Readonly<{ kind: 'leaf'; path: readonly number[]; keyBytes: Uint8Array }>;

export type PersistentRadixNodeChanges<K, V> = Readonly<{
  puts: readonly PersistentRadixNodeRecord<K, V>[];
  dels: readonly PersistentRadixNodeRef[];
}>;

const radixLog = createStructuredLogger('persistent-radix');

const prefixNode = <K, V>(
  node: RadixValueNode<K, V> | null,
  prefix: readonly number[],
): RadixValueNode<K, V> | null => {
  if (!node) return null;
  const shared = radixCommonPrefixLength(node.path, prefix);
  if (shared === prefix.length) return node;
  const slot = prefix[shared];
  if (node.kind === 'leaf' || shared < node.path.length || slot === undefined) return null;
  return prefixNode(node.children[slot] ?? null, prefix);
};

const isNode = <T>(child: T | undefined): child is T => child !== undefined;

const firstLeaf = <K, V>(node: RadixValueNode<K, V> | null | undefined): RadixValueLeaf<K, V> | undefined =>
  node?.kind === 'branch' ? firstLeaf(node.children.find(isNode)) : node ?? undefined;

const lastLeaf = <K, V>(node: RadixValueNode<K, V> | null | undefined): RadixValueLeaf<K, V> | undefined =>
  node?.kind === 'branch' ? lastLeaf(node.children.findLast(isNode)) : node ?? undefined;

const leafEntry = <K, V>(leaf: RadixValueLeaf<K, V> | undefined): [K, V] | undefined =>
  leaf && [leaf.key, leaf.value];

/**
 * Leaves in canonical raw-key order, or its reverse. O(visited), never O(n log n):
 * branch slots already encode the order and fanout is bounded by the radix.
 */
function* iterateLeaves<K, V>(node: RadixValueNode<K, V> | null, reverse = false): Generator<RadixValueLeaf<K, V>> {
  if (!node) return;
  if (node.kind === 'leaf') {
    yield node;
    return;
  }
  const { children } = node;
  for (let index = 0; index < children.length; index += 1) {
    const child = children[reverse ? children.length - 1 - index : index];
    if (child) yield* iterateLeaves(child, reverse);
  }
}

/** A node and everything below it, parents first. */
function* iterateNodes<K, V>(node: RadixValueNode<K, V>): Generator<RadixValueNode<K, V>> {
  yield node;
  if (node.kind === 'branch') for (const child of node.children) if (child) yield* iterateNodes(child);
}

const samePath = (left: readonly number[], right: readonly number[]): boolean =>
  left.length === right.length && radixCommonPrefixLength(left, right) === left.length;

const pathStartsWith = (path: readonly number[], prefix: readonly number[]): boolean =>
  radixCommonPrefixLength(path, prefix) === prefix.length;

const nodePathKey = ({ kind, path }: NodeRef): string => `${kind}:${path.join('.')}`;

const compareNodeOrder = (left: NodeRef, right: NodeRef): number => {
  const shared = radixCommonPrefixLength(left.path, right.path);
  const leftSlot = left.path[shared];
  const rightSlot = right.path[shared];
  if (leftSlot !== undefined && rightSlot !== undefined) return leftSlot - rightSlot;
  if (left.path.length !== right.path.length) return left.path.length - right.path.length;
  return left.kind < right.kind ? -1 : left.kind > right.kind ? 1 : 0;
};

const indexNodeRecords = <K, V>(
  records: Iterable<PersistentRadixNodeRecord<K, V>>,
): Map<string, PersistentRadixNodeRecord<K, V>> => {
  const indexed = new Map<string, PersistentRadixNodeRecord<K, V>>();
  for (const record of records) {
    let previous = -1;
    for (const { slot } of record.kind === 'branch' ? record.children : []) {
      if (!Number.isSafeInteger(slot) || slot <= previous) {
        throw new Error(`PERSISTENT_RADIX_BRANCH_CHILD_ORDER_INVALID:${record.path.join('.')}`);
      }
      previous = slot;
    }
    const key = nodePathKey(record);
    if (indexed.has(key)) throw new Error(`PERSISTENT_RADIX_NODE_DUPLICATE:${key}`);
    indexed.set(key, record);
  }
  return indexed;
};

/**
 * Relink and seal the graph under one persisted branch.
 * A child path strictly extends its parent path and slots are unique, so no
 * record can be reached twice and no cycle can exist.
 */
const linkBranch = <K, V>(
  record: PersistentRadixBranchRecord,
  indexed: ReadonlyMap<string, PersistentRadixNodeRecord<K, V>>,
  options: PersistentRadixValueMapOptions<K, V>,
): RadixValueBranch<K, V> => {
  const recordKey = nodePathKey(record);
  const branch = makeRadixBranch(options, [...record.path], record.children.map((child): RadixValueNode<K, V> => {
    if (
      child.path.length <= record.path.length
      || !pathStartsWith(child.path, record.path)
      || child.path[record.path.length] !== child.slot
    ) {
      throw new Error(`PERSISTENT_RADIX_CHILD_PATH_INVALID:${recordKey}:${child.slot}`);
    }
    const target = indexed.get(nodePathKey(child));
    if (!target) throw new Error(`PERSISTENT_RADIX_CHILD_MISSING:${recordKey}:${child.slot}`);
    if (target.kind === 'branch') return linkBranch(target, indexed, options);
    const leaf = makeRadixLeaf(options, ownRadixKey(options, target.key), target.value);
    if (!samePath(leaf.path, target.path) || !bytesEqual(leaf.keyBytes, target.keyBytes)) {
      throw new Error(`PERSISTENT_RADIX_LEAF_KEY_MISMATCH:${nodePathKey(target)}`);
    }
    return leaf;
  }));
  sealRadixNode(options, branch);
  for (const child of record.children) {
    if (branch.edgeHashes[child.slot] !== child.edgeHash) {
      throw new Error(`PERSISTENT_RADIX_EDGE_HASH_MISMATCH:${record.path.join('.')}:${child.slot}`);
    }
  }
  return branch;
};

const nodeRecord = <K, V>(node: RadixValueNode<K, V>): PersistentRadixNodeRecord<K, V> =>
  node.kind === 'leaf'
    ? { ...leafRef(node), key: node.key, value: node.value }
    : {
        kind: 'branch',
        path: [...node.path],
        children: node.children.flatMap((child, slot) => {
          if (!child) return [];
          const edgeHash = node.edgeHashes[slot];
          if (!edgeHash) throw new Error(`PERSISTENT_RADIX_EDGE_HASH_MISSING:${slot}`);
          return { slot, kind: child.kind, path: [...child.path], edgeHash };
        }),
      };

const leafRef = <K, V>(leaf: RadixValueLeaf<K, V>) =>
  ({ kind: 'leaf', path: [...leaf.path], keyBytes: Uint8Array.from(leaf.keyBytes) }) as const;

const nodeRef = <K, V>(node: RadixValueNode<K, V>): PersistentRadixNodeRef =>
  node.kind === 'leaf' ? leafRef(node) : { kind: 'branch', path: [...node.path] };

/** What a node holds under one slot of the branch path `length` slots long; a longer node sits in one slot whole. */
const nodeUnderSlot = <K, V>(
  node: RadixValueNode<K, V>,
  length: number,
  slot: number,
): RadixValueNode<K, V> | null => {
  if (node.path.length > length) return node.path[length] === slot ? node : null;
  return node.kind === 'branch' ? node.children[slot] ?? null : null;
};

/**
 * Lockstep dual-tree structural diff between sealed trees: skips shared/equal
 * subtrees in O(1) and aligns compressed branch splits/collapses in O(dirty nodes).
 */
const diffRadixSubtrees = <K, V>(
  options: PersistentRadixValueMapOptions<K, V>,
  next: RadixValueNode<K, V> | null,
  prev: RadixValueNode<K, V> | null,
  puts: PersistentRadixNodeRecord<K, V>[],
  dels: PersistentRadixNodeRef[],
): void => {
  if (next === prev) return;
  if (next && prev) {
    const shared = radixCommonPrefixLength(next.path, prev.path);
    if (next.kind === 'leaf' && prev.kind === 'leaf' && samePath(next.path, prev.path)) {
      if (next.hash !== prev.hash || options.storageValueEqual?.(next.value, prev.value) === false) {
        puts.push(nodeRecord(next));
      }
      return;
    }
    // A branch at the shared path holds the other node, or its split, below itself.
    // A leaf that ends exactly there is under no slot: the two only replace each other.
    const leafEndsThere = [next, prev].some(node => node.kind === 'leaf' && node.path.length === shared);
    const nextCovers = !leafEndsThere && next.path.length === shared;
    const prevCovers = !leafEndsThere && prev.path.length === shared;
    if (nextCovers || prevCovers) {
      const hashesEqual = nextCovers && prevCovers && next.hash === prev.hash;
      if (hashesEqual && !options.storageValueEqual) return;
      if (!nextCovers) dels.push(nodeRef(prev));
      else if (!hashesEqual) puts.push(nodeRecord(next));
      for (let slot = 0; slot < options.radix; slot += 1) {
        diffRadixSubtrees(options, nodeUnderSlot(next, shared, slot), nodeUnderSlot(prev, shared, slot), puts, dels);
      }
      return;
    }
  }
  if (next) for (const node of iterateNodes(next)) puts.push(nodeRecord(node));
  if (prev) for (const node of iterateNodes(prev)) dels.push(nodeRef(node));
};

/** Overlay-first value store. Mutations do not hash; rootHash seals dirty nodes once. */
export class PersistentRadixValueMap<K, V> implements ReadonlyMap<K, V> {
  readonly #root: RadixValueBranch<K, V> | null;
  readonly #leafCount: number;
  readonly #options: PersistentRadixValueMapOptions<K, V>;

  private constructor(
    root: RadixValueBranch<K, V> | null,
    leafCount: number,
    options: PersistentRadixValueMapOptions<K, V>,
  ) {
    this.#root = root;
    this.#leafCount = leafCount;
    this.#options = options;
  }

  static empty<K, V>(
    options: PersistentRadixValueMapOptions<K, V>,
  ): PersistentRadixValueMap<K, V> {
    return new PersistentRadixValueMap(null, 0, options);
  }

  /** Cold hydration only. Later updates stay path-copy; this never rebuilds. */
  static fromMap<K, V>(
    source: Iterable<readonly [K, V]>,
    options: PersistentRadixValueMapOptions<K, V>,
  ): PersistentRadixValueMap<K, V> {
    let node: RadixValueNode<K, V> | null = null;
    let leaves = 0;
    for (const [key, value] of source) {
      const leaf = makeRadixLeaf(options, ownRadixKey(options, key), value);
      const put: ReturnType<typeof putRadixNode<K, V>> = putRadixNode(options, node, leaf);
      if (!put.inserted) throw new Error(`PERSISTENT_RADIX_DUPLICATE_KEY:${bytesToHex(leaf.keyBytes)}`);
      node = put.node;
      leaves += 1;
    }
    radixLog.debug('from_map', { leaves, radix: options.radix });
    return new PersistentRadixValueMap(ensureRadixRootBranch(options, node), leaves, options);
  }

  /** Cold storage boundary: validate and relink the exact persisted graph. */
  static fromNodeRecords<K, V>(
    records: Iterable<PersistentRadixNodeRecord<K, V>>,
    options: PersistentRadixValueMapOptions<K, V>,
  ): PersistentRadixValueMap<K, V> {
    const empty = PersistentRadixValueMap.empty(options);
    empty.#requireNodeStorage();
    const indexed = indexNodeRecords(records);
    if (indexed.size === 0) return empty;
    const rootRecord = indexed.get(nodePathKey({ kind: 'branch', path: [] }));
    if (rootRecord?.kind !== 'branch') throw new Error('PERSISTENT_RADIX_ROOT_MISSING');
    const root = linkBranch(rootRecord, indexed, options);
    const linked = [...iterateNodes(root)];
    if (linked.length !== indexed.size) throw new Error('PERSISTENT_RADIX_NODE_ORPHAN');
    return new PersistentRadixValueMap(root, linked.filter(node => node.kind === 'leaf').length, options);
  }

  #requireCommitment(): void {
    if (this.#options.commitment === false) throw new Error('PERSISTENT_RADIX_COMMITMENT_DISABLED');
  }

  #requireNodeStorage(): void {
    if (this.#options.commitment === false) throw new Error('PERSISTENT_RADIX_NODE_STORAGE_REQUIRES_COMMITMENT');
  }

  get size(): number {
    return this.#leafCount;
  }

  #lookupLeaf(key: K): RadixValueLeaf<K, V> | undefined {
    const keyBytes = this.#options.keyBytes(key);
    const { radix } = this.#options;
    const bits = radix === 16 ? 4 : Math.log2(radix);
    let node: RadixValueNode<K, V> | null = this.#root;
    // Only branch slots select a candidate. The full leaf key also checks
    // every compressed prefix and the length, including on a miss.
    while (node?.kind === 'branch') {
      const bit: number = node.path.length * bits;
      const byte = keyBytes[bit >>> 3];
      if (byte === undefined) return undefined;
      const slot = (byte >>> (8 - bits - (bit & 7))) & (radix - 1);
      node = node.children[slot] ?? null;
    }
    return node && bytesEqual(node.keyBytes, keyBytes) ? node : undefined;
  }

  get(key: K): V | undefined {
    return this.#lookupLeaf(key)?.value;
  }

  /** Presence-preserving lookup for collections whose value domain includes undefined. */
  getEntry(key: K): readonly [K, V] | undefined {
    const leaf = this.#lookupLeaf(key);
    return leaf ? [leaf.key, leaf.value] : undefined;
  }

  /**
   * Membership is leaf presence. `get !== undefined` is wrong: an explicit
   * undefined leaf is a stored value, not a missing key.
   */
  has(key: K): boolean {
    return this.#lookupLeaf(key) !== undefined;
  }

  /** Exact committed value digest, reusing the leaf seal's RAM cache. */
  valueHashAt(key: K): string | undefined {
    this.#requireCommitment();
    const leaf = this.#lookupLeaf(key);
    return leaf && leafValueHash(this.#options, leaf);
  }

  /** Overlay boundary: snapshot the key object and its canonical bytes once. */
  prepareKey(key: K): OwnedRadixKey<K> {
    return ownRadixKey(this.#options, key);
  }

  /** Path-copy every mutation in order. Does not hash; call rootHash at the Runtime boundary. */
  foldMutations(
    mutations: Iterable<RadixFoldMutation<K, V>>,
    reset = false,
    ownValue: PersistentRadixValueMapOptions<K, V>['ownValue'] = this.#options.ownValue,
  ): PersistentRadixValueMap<K, V> {
    const options = ownValue === this.#options.ownValue ? this.#options : { ...this.#options, ownValue };
    let node: RadixValueNode<K, V> | null = reset ? null : this.#root;
    let leafCount = reset ? 0 : this.#leafCount;
    for (const mutation of mutations) {
      const { key, keyBytes } = mutation;
      const owned = keyBytes ? { key, keyBytes } : ownRadixKey(options, key);
      if (mutation.kind === 'put') {
        const put: ReturnType<typeof putRadixNode<K, V>> = putRadixNode(options, node, makeRadixLeaf(options, owned, mutation.value));
        node = put.node;
        if (put.inserted) leafCount += 1;
      } else if (node) {
        const rest: RadixValueNode<K, V> | null = deleteRadixNode(node, radixMerklePathSlots(owned.keyBytes, options.radix), owned.keyBytes);
        if (rest !== node) leafCount -= 1;
        node = rest;
      }
    }
    if (node === this.#root) return this;
    return new PersistentRadixValueMap(ensureRadixRootBranch(options, node), leafCount, this.#options);
  }

  updated(key: K, value: V): PersistentRadixValueMap<K, V> {
    return this.foldMutations([{ kind: 'put', key, value }]);
  }

  removed(key: K): PersistentRadixValueMap<K, V> {
    return this.foldMutations([{ kind: 'delete', key }]);
  }

  emptied(): PersistentRadixValueMap<K, V> {
    return this.#root === null
      ? this
      : new PersistentRadixValueMap(null, 0, this.#options);
  }

  /** Overlay-facing alias: mutations never hash; first read seals dirty nodes. */
  get hash(): string {
    return this.rootHash();
  }

  rootHash(): string {
    this.#requireCommitment();
    return this.#root ? sealRadixNode(this.#options, this.#root) : EMPTY_RADIX_MERKLE_ROOT;
  }

  /** O(path): exact committed Patricia node covering one slot prefix. */
  nodeCommitmentAtPath(prefix: readonly number[]): PersistentRadixNodeCommitment | null {
    this.#requireCommitment();
    if (prefix.some(slot => !Number.isSafeInteger(slot) || slot < 0 || slot >= this.#options.radix)) {
      throw new Error('PERSISTENT_RADIX_PREFIX_SLOT_INVALID');
    }
    const node = prefixNode(this.#root, prefix);
    return node && { kind: node.kind, path: [...node.path], hash: sealRadixNode(this.#options, node) };
  }

  /**
   * Physical DB projection of this exact RAM Patricia graph.
   *
   * This is intentionally a node stream, never a flat key/value rebuild:
   * branch records retain the same compressed paths and child integrity edges
   * that make path-copy updates O(dirty path). Full traversal is reserved for
   * cold snapshots; ordinary frames use `nodeChangesSince` below.
   */
  *nodeRecords(): Generator<PersistentRadixNodeRecord<K, V>> {
    this.#requireNodeStorage();
    if (!this.#root) return;
    this.rootHash();
    for (const node of iterateNodes(this.#root)) yield nodeRecord(node);
  }

  /**
   * Exact physical mutations between two persistent roots.
   * Shared subtrees are skipped by object identity; a one-leaf update emits
   * only that leaf and its compressed parent chain, never all market pages.
   */
  nodeChangesSince(previous: PersistentRadixValueMap<K, V>): PersistentRadixNodeChanges<K, V> {
    if (this.#options !== previous.#options) {
      throw new Error('PERSISTENT_RADIX_NODE_DIFF_OPTIONS_MISMATCH');
    }
    this.#requireNodeStorage();
    this.rootHash();
    previous.rootHash();
    const puts: PersistentRadixNodeRecord<K, V>[] = [];
    const dels: PersistentRadixNodeRef[] = [];
    diffRadixSubtrees(this.#options, this.#root, previous.#root, puts, dels);
    puts.sort(compareNodeOrder);
    dels.sort(compareNodeOrder);
    // Replacement keeps the physical `(kind,path)` key as a put. A del at that
    // same key would delete the node we just wrote.
    const putKeys = new Set(puts.map(nodePathKey));
    for (const key of dels.map(nodePathKey)) {
      if (putKeys.has(key)) throw new Error(`PERSISTENT_RADIX_NODE_DIFF_OVERLAP:${key}`);
    }
    return { puts, dels };
  }

  #subtree(prefixBytes: Uint8Array): RadixValueNode<K, V> | null {
    if (prefixBytes.length === 0) throw new Error('PERSISTENT_RADIX_PREFIX_EMPTY');
    return prefixNode(this.#root, radixMerklePathSlots(prefixBytes, this.#options.radix));
  }

  firstEntry(): [K, V] | undefined {
    return leafEntry(firstLeaf(this.#root));
  }

  lastEntry(): [K, V] | undefined {
    return leafEntry(lastLeaf(this.#root));
  }

  firstEntryWithPrefix(prefixBytes: Uint8Array): [K, V] | undefined {
    return leafEntry(firstLeaf(this.#subtree(prefixBytes)));
  }

  lastEntryWithPrefix(prefixBytes: Uint8Array): [K, V] | undefined {
    return leafEntry(lastLeaf(this.#subtree(prefixBytes)));
  }

  *entriesWithPrefix(prefixBytes: Uint8Array): MapIterator<[K, V]> {
    for (const leaf of iterateLeaves(this.#subtree(prefixBytes))) yield [leaf.key, leaf.value];
  }

  *entries(): MapIterator<[K, V]> {
    for (const leaf of iterateLeaves(this.#root)) yield [leaf.key, leaf.value];
  }

  *reverseEntries(): MapIterator<[K, V]> {
    for (const leaf of iterateLeaves(this.#root, true)) yield [leaf.key, leaf.value];
  }

  *keys(): MapIterator<K> {
    for (const [key] of this.entries()) yield key;
  }

  *values(): MapIterator<V> {
    for (const [, value] of this.entries()) yield value;
  }

  [Symbol.iterator](): MapIterator<[K, V]> {
    return this.entries();
  }

  forEach(callback: (value: V, key: K, map: ReadonlyMap<K, V>) => void, thisArg?: unknown): void {
    for (const [key, value] of this.entries()) callback.call(thisArg, value, key, this);
  }
}
