import { createStructuredLogger } from '../../support/logger';

import {
  EMPTY_RADIX_MERKLE_ROOT,
} from './radix-merkle';
import {
  buildRadixValueTree,
  type PersistentRadixValueMapOptions,
  type RadixFoldMutation,
  type RadixValueBranch,
  type RadixValueLeaf,
  type RadixValueNode,
} from './persistent-radix-value-build';
import {
  deleteRadixNode,
  ensureRadixRootBranch,
  foldPreparedRadixMutations,
  foldRadixMutations,
  makeRadixBranch,
  makeRadixLeaf,
  putRadixNode,
  radixBytesEqual,
  radixBytesKey,
  radixPathSlots,
  radixPathStartsWith,
  sealRadixNode,
  type PreparedRadixFoldMutation,
} from './persistent-radix-value-ops';

export type {
  PersistentRadixValueMapOptions,
  RadixFoldMutation,
} from './persistent-radix-value-build';

type ValueLeaf<K, V> = RadixValueLeaf<K, V>;
type ValueBranch<K, V> = RadixValueBranch<K, V>;
type ValueNode<K, V> = RadixValueNode<K, V>;

export type PersistentRadixBranchRecord = Readonly<{
  kind: 'branch';
  path: readonly number[];
  children: readonly Readonly<{
    slot: number;
    kind: 'branch' | 'leaf';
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
  kind: 'branch' | 'leaf';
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

const radix16SlotAt = (keyBytes: Uint8Array, depth: number): number | undefined => {
  const byte = keyBytes[depth >>> 1];
  if (byte === undefined) return undefined;
  return (depth & 1) === 0 ? byte >>> 4 : byte & 0x0f;
};

const radix16PathMatches = (
  keyBytes: Uint8Array,
  nodePath: readonly number[],
  start: number,
): boolean => {
  for (let index = start; index < nodePath.length; index += 1) {
    if (radix16SlotAt(keyBytes, index) !== nodePath[index]) return false;
  }
  return true;
};

const getLeafRadix16 = <K, V>(
  node: ValueNode<K, V> | null,
  keyBytes: Uint8Array,
  matched = 0,
): ValueLeaf<K, V> | undefined => {
  if (!node || !radix16PathMatches(keyBytes, node.path, matched)) return undefined;
  if (node.kind === 'leaf') return radixBytesEqual(node.keyBytes, keyBytes) ? node : undefined;
  const slot = radix16SlotAt(keyBytes, node.path.length);
  return slot === undefined
    ? undefined
    : getLeafRadix16(node.children[slot] ?? null, keyBytes, node.path.length + 1);
};

// Descent already matched every slot up to the parent's path plus the child
// slot; only the child's compressed extension needs comparing.
const getLeaf = <K, V>(
  node: ValueNode<K, V> | null,
  path: readonly number[],
  keyBytes: Uint8Array,
  matched = 0,
): ValueLeaf<K, V> | undefined => {
  if (!node || !radixPathStartsWith(path, node.path, matched)) return undefined;
  if (node.kind === 'leaf') return radixBytesEqual(node.keyBytes, keyBytes) ? node : undefined;
  const slot = path[node.path.length];
  return slot === undefined
    ? undefined
    : getLeaf(node.children[slot] ?? null, path, keyBytes, node.path.length + 1);
};

const prefixNode = <K, V>(
  node: ValueNode<K, V> | null,
  prefix: readonly number[],
): ValueNode<K, V> | null => {
  if (!node) return null;
  let shared = 0;
  const limit = Math.min(node.path.length, prefix.length);
  while (shared < limit && node.path[shared] === prefix[shared]) shared += 1;
  if (shared < Math.min(node.path.length, prefix.length)) return null;
  if (prefix.length <= node.path.length) return node;
  if (node.kind === 'leaf') return null;
  const slot = prefix[node.path.length];
  return slot === undefined ? null : prefixNode(node.children[slot] ?? null, prefix);
};

const extremeLeaf = <K, V>(
  node: ValueNode<K, V> | null,
  direction: 'first' | 'last',
): ValueLeaf<K, V> | undefined => {
  if (!node) return undefined;
  if (node.kind === 'leaf') return node;
  if (direction === 'first') {
    for (const child of node.children) {
      if (child) return extremeLeaf(child, direction);
    }
  } else {
    for (let slot = node.children.length - 1; slot >= 0; slot -= 1) {
      const child = node.children[slot];
      if (child) return extremeLeaf(child, direction);
    }
  }
  return undefined;
};

function* iterateLeaves<K, V>(node: ValueNode<K, V> | null): Generator<ValueLeaf<K, V>> {
  if (!node) return;
  if (node.kind === 'leaf') {
    yield node;
    return;
  }
  // Explicit iteration is O(n), but never O(n log n): branch slots already
  // encode canonical raw-key order and fanout is bounded by the radix.
  for (const child of node.children) if (child) yield* iterateLeaves(child);
}

function* iterateLeavesReverse<K, V>(node: ValueNode<K, V> | null): Generator<ValueLeaf<K, V>> {
  if (!node) return;
  if (node.kind === 'leaf') {
    yield node;
    return;
  }
  // Fanout is bounded (16 or 256). Reverse traversal visits only the required
  // Patricia branches and never materializes or globally sorts all leaves.
  for (let slot = node.children.length - 1; slot >= 0; slot -= 1) {
    const child = node.children[slot];
    if (child) yield* iterateLeavesReverse(child);
  }
}

const samePath = (left: readonly number[], right: readonly number[]): boolean =>
  left.length === right.length && left.every((slot, index) => slot === right[index]);

const nodePathKey = (kind: 'branch' | 'leaf', path: readonly number[]): string =>
  `${kind}:${path.join('.')}`;

const compareNodePaths = (left: readonly number[], right: readonly number[]): number => {
  const limit = Math.min(left.length, right.length);
  for (let index = 0; index < limit; index += 1) {
    const leftSlot = left[index];
    const rightSlot = right[index];
    if (leftSlot === undefined || rightSlot === undefined) break;
    if (leftSlot !== rightSlot) return leftSlot - rightSlot;
  }
  return left.length - right.length;
};

const compareNodeOrder = (
  left: Readonly<{ kind: 'branch' | 'leaf'; path: readonly number[] }>,
  right: Readonly<{ kind: 'branch' | 'leaf'; path: readonly number[] }>,
): number => {
  const pathOrder = compareNodePaths(left.path, right.path);
  return pathOrder !== 0 ? pathOrder : left.kind.localeCompare(right.kind);
};

const childrenInSlotOrder = <K, V>(branch: ValueBranch<K, V>): readonly ValueNode<K, V>[] =>
  branch.children.filter((child): child is ValueNode<K, V> => child !== undefined);

const assertCanonicalBranchRecord = (record: PersistentRadixBranchRecord): void => {
  let previous = -1;
  for (const child of record.children) {
    if (!Number.isSafeInteger(child.slot) || child.slot <= previous) {
      throw new Error(`PERSISTENT_RADIX_BRANCH_CHILD_ORDER_INVALID:${record.path.join('.')}`);
    }
    previous = child.slot;
  }
};

const indexNodeRecords = <K, V>(
  records: Iterable<PersistentRadixNodeRecord<K, V>>,
): Map<string, PersistentRadixNodeRecord<K, V>> => {
  const indexed = new Map<string, PersistentRadixNodeRecord<K, V>>();
  for (const record of records) {
    if (record.kind === 'branch') assertCanonicalBranchRecord(record);
    const key = nodePathKey(record.kind, record.path);
    if (indexed.has(key)) throw new Error(`PERSISTENT_RADIX_NODE_DUPLICATE:${key}`);
    indexed.set(key, record);
  }
  return indexed;
};

const assertBranchRecordMatches = <K, V>(
  record: PersistentRadixBranchRecord,
  branch: ValueBranch<K, V>,
): void => {
  for (const child of record.children) {
    if (branch.edgeHashes[child.slot] !== child.edgeHash) {
      throw new Error(`PERSISTENT_RADIX_EDGE_HASH_MISMATCH:${record.path.join('.')}:${child.slot}`);
    }
  }
};

const relinkNodeRecords = <K, V>(
  indexed: ReadonlyMap<string, PersistentRadixNodeRecord<K, V>>,
  options: PersistentRadixValueMapOptions<K, V>,
): Readonly<{ root: ValueBranch<K, V>; leafCount: number }> => {
  const linked = new Map<string, ValueNode<K, V>>();
  const visiting = new Set<string>();
  let leafCount = 0;
  const link = (record: PersistentRadixNodeRecord<K, V>): ValueNode<K, V> => {
    const recordKey = nodePathKey(record.kind, record.path);
    const cached = linked.get(recordKey);
    if (cached) return cached;
    if (visiting.has(recordKey)) throw new Error(`PERSISTENT_RADIX_NODE_CYCLE:${recordKey}`);
    visiting.add(recordKey);
    let node: ValueNode<K, V>;
    if (record.kind === 'leaf') {
      node = makeRadixLeaf(options, record.key, record.value);
      if (!samePath(node.path, record.path) || !radixBytesEqual(node.keyBytes, record.keyBytes)) {
        throw new Error(`PERSISTENT_RADIX_LEAF_KEY_MISMATCH:${recordKey}`);
      }
      leafCount += 1;
    } else {
      const children = record.children.map(child => {
        if (
          child.path.length <= record.path.length
          || !radixPathStartsWith(child.path, record.path)
          || child.path[record.path.length] !== child.slot
        ) {
          throw new Error(`PERSISTENT_RADIX_CHILD_PATH_INVALID:${recordKey}:${child.slot}`);
        }
        const target = indexed.get(nodePathKey(child.kind, child.path));
        if (!target || target.kind !== child.kind || !samePath(target.path, child.path)) {
          throw new Error(`PERSISTENT_RADIX_CHILD_MISSING:${recordKey}:${child.slot}`);
        }
        return link(target);
      });
      node = makeRadixBranch(options, record.path, children);
    }
    visiting.delete(recordKey);
    linked.set(recordKey, node);
    return node;
  };
  const rootRecord = indexed.get(nodePathKey('branch', []));
  if (!rootRecord || rootRecord.kind !== 'branch') throw new Error('PERSISTENT_RADIX_ROOT_MISSING');
  const root = link(rootRecord);
  if (root.kind !== 'branch') throw new Error('PERSISTENT_RADIX_ROOT_INVALID');
  if (linked.size !== indexed.size) throw new Error('PERSISTENT_RADIX_NODE_ORPHAN');
  return { root, leafCount };
};

const verifyPersistedBranchRecords = <K, V>(
  node: ValueNode<K, V>,
  indexed: ReadonlyMap<string, PersistentRadixNodeRecord<K, V>>,
): void => {
  if (node.kind === 'leaf') return;
  const record = indexed.get(nodePathKey('branch', node.path));
  if (!record || record.kind !== 'branch') {
    throw new Error(`PERSISTENT_RADIX_BRANCH_RECORD_MISSING:${node.path.join('.')}`);
  }
  assertBranchRecordMatches(record, node);
  for (const child of childrenInSlotOrder(node)) verifyPersistedBranchRecords(child, indexed);
};

const branchRecord = <K, V>(branch: ValueBranch<K, V>): PersistentRadixBranchRecord => ({
  kind: 'branch',
  path: [...branch.path],
  children: branch.children.flatMap((child, slot) => {
    if (!child) return [];
    const edgeHash = branch.edgeHashes[slot];
    if (!edgeHash) throw new Error(`PERSISTENT_RADIX_EDGE_HASH_MISSING:${slot}`);
    return {
      slot,
      kind: child.kind,
      path: [...child.path],
      edgeHash,
    };
  }),
});

const nodeRecord = <K, V>(node: ValueNode<K, V>): PersistentRadixNodeRecord<K, V> =>
  node.kind === 'branch'
    ? branchRecord(node)
    : {
        kind: 'leaf',
        path: [...node.path],
        key: node.key,
        keyBytes: Uint8Array.from(node.keyBytes),
        value: node.value,
      };

const collectAllNodePuts = <K, V>(
  node: ValueNode<K, V>,
  output: PersistentRadixNodeRecord<K, V>[],
): void => {
  output.push(nodeRecord(node));
  if (node.kind === 'branch') {
    for (const child of childrenInSlotOrder(node)) collectAllNodePuts(child, output);
  }
};

const collectAllNodeDels = <K, V>(
  node: ValueNode<K, V>,
  output: PersistentRadixNodeRef[],
): void => {
  output.push(node.kind === 'branch'
    ? { kind: 'branch', path: [...node.path] }
    : { kind: 'leaf', path: [...node.path], keyBytes: Uint8Array.from(node.keyBytes) });
  if (node.kind === 'branch') {
    for (const child of childrenInSlotOrder(node)) collectAllNodeDels(child, output);
  }
};

/**
 * Lockstep dual-tree structural diff between sealed trees: skips shared/equal
 * subtrees in O(1) and aligns compressed branch splits/collapses in O(dirty nodes).
 */
const diffRadixSubtrees = <K, V>(
  next: ValueNode<K, V> | null,
  prev: ValueNode<K, V> | null,
  puts: PersistentRadixNodeRecord<K, V>[],
  dels: PersistentRadixNodeRef[],
  storageValueEqual?: (left: V, right: V) => boolean,
): void => {
  if (next === prev) return;
  if (!prev) {
    if (next) collectAllNodePuts(next, puts);
    return;
  }
  if (!next) {
    collectAllNodeDels(prev, dels);
    return;
  }
  if (next.kind === prev.kind && samePath(next.path, prev.path)) {
    const hashesEqual = next.hash !== undefined && prev.hash !== undefined && next.hash === prev.hash;
    if (next.kind === 'leaf' && prev.kind === 'leaf') {
      if (hashesEqual && (!storageValueEqual || storageValueEqual(next.value, prev.value))) return;
      puts.push(nodeRecord(next));
      return;
    }
    if (next.kind === 'branch' && prev.kind === 'branch') {
      if (hashesEqual && !storageValueEqual) return;
      if (!hashesEqual) puts.push(nodeRecord(next));
      for (let slot = 0; slot < next.children.length; slot += 1) {
        diffRadixSubtrees(
          next.children[slot] ?? null,
          prev.children[slot] ?? null,
          puts,
          dels,
          storageValueEqual,
        );
      }
      return;
    }
  }
  if (next.kind === 'branch' && next.path.length < prev.path.length && radixPathStartsWith(prev.path, next.path)) {
    puts.push(nodeRecord(next));
    const targetSlot = prev.path[next.path.length];
    if (targetSlot === undefined) throw new Error('PERSISTENT_RADIX_DIFF_SLOT_MISSING');
    for (let slot = 0; slot < next.children.length; slot += 1) {
      const child = next.children[slot];
      if (slot === targetSlot) diffRadixSubtrees(child ?? null, prev, puts, dels, storageValueEqual);
      else if (child) collectAllNodePuts(child, puts);
    }
    return;
  }
  if (prev.kind === 'branch' && prev.path.length < next.path.length && radixPathStartsWith(next.path, prev.path)) {
    dels.push({ kind: 'branch', path: [...prev.path] });
    const targetSlot = next.path[prev.path.length];
    if (targetSlot === undefined) throw new Error('PERSISTENT_RADIX_DIFF_SLOT_MISSING');
    for (let slot = 0; slot < prev.children.length; slot += 1) {
      const child = prev.children[slot];
      if (slot === targetSlot) diffRadixSubtrees(next, child ?? null, puts, dels, storageValueEqual);
      else if (child) collectAllNodeDels(child, dels);
    }
    return;
  }
  collectAllNodePuts(next, puts);
  collectAllNodeDels(prev, dels);
};

/** Overlay-first value store. Mutations do not hash; rootHash seals dirty nodes once. */
export class PersistentRadixValueMap<K, V> implements ReadonlyMap<K, V> {
  readonly #root: ValueBranch<K, V> | null;
  #hash: string | undefined;
  readonly #leafCount: number;
  readonly #options: PersistentRadixValueMapOptions<K, V>;

  private constructor(
    root: ValueBranch<K, V> | null,
    leafCount: number,
    options: PersistentRadixValueMapOptions<K, V>,
  ) {
    this.#root = root;
    this.#leafCount = leafCount;
    this.#options = options;
    if (root === null && options.commitment !== false) this.#hash = EMPTY_RADIX_MERKLE_ROOT;
    else if (root?.hash !== undefined) this.#hash = root.hash;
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
    const leaves: ValueLeaf<K, V>[] = [];
    const seen = new Set<string>();
    for (const [key, value] of source) {
      const leaf = makeRadixLeaf(options, key, value);
      const hex = radixBytesKey(leaf.keyBytes);
      if (seen.has(hex)) throw new Error(`PERSISTENT_RADIX_DUPLICATE_KEY:${hex}`);
      seen.add(hex);
      leaves.push(leaf);
    }
    radixLog.debug('from_map', { leaves: leaves.length, radix: options.radix });
    const built = leaves.length === 0
      ? null
      : buildRadixValueTree(
          leaves,
          (path, nodes) => makeRadixBranch(options, path, nodes),
        );
    return new PersistentRadixValueMap(
      ensureRadixRootBranch(options, built),
      leaves.length,
      options,
    );
  }

  /** Cold storage boundary: validate and relink the exact persisted graph. */
  static fromNodeRecords<K, V>(
    records: Iterable<PersistentRadixNodeRecord<K, V>>,
    options: PersistentRadixValueMapOptions<K, V>,
  ): PersistentRadixValueMap<K, V> {
    if (options.commitment === false) {
      throw new Error('PERSISTENT_RADIX_NODE_STORAGE_REQUIRES_COMMITMENT');
    }
    const indexed = indexNodeRecords(records);
    if (indexed.size === 0) return PersistentRadixValueMap.empty(options);
    const linked = relinkNodeRecords(indexed, options);
    const hydrated = new PersistentRadixValueMap(linked.root, linked.leafCount, options);
    hydrated.rootHash();
    verifyPersistedBranchRecords(linked.root, indexed);
    return hydrated;
  }

  get size(): number {
    return this.#leafCount;
  }

  #lookupLeaf(key: K): ValueLeaf<K, V> | undefined {
    const keyBytes = this.#options.keyBytes(key);
    return this.#options.radix === 16
      ? getLeafRadix16(this.#root, keyBytes)
      : getLeaf(this.#root, radixPathSlots(keyBytes, this.#options.radix), keyBytes);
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
    if (this.#options.commitment === false) {
      throw new Error('PERSISTENT_RADIX_COMMITMENT_DISABLED');
    }
    const leaf = this.#lookupLeaf(key);
    if (!leaf) return undefined;
    if (leaf.valueHash === undefined) {
      leaf.valueHash = this.#options.valueHash(leaf.value);
    }
    return leaf.valueHash;
  }

  encodeKey(key: K): Uint8Array {
    const keyBytes = Uint8Array.from(this.#options.keyBytes(key));
    if (keyBytes.length === 0) throw new Error('PERSISTENT_RADIX_KEY_EMPTY');
    return keyBytes;
  }

  /** Overlay boundary: snapshot the key object and its canonical bytes once. */
  prepareKey(key: K): Readonly<{ key: K; keyBytes: Uint8Array }> {
    const owned = this.#options.ownKey(key);
    return { key: owned, keyBytes: this.encodeKey(owned) };
  }

  /** Overlay-only fast fold for already-owned, deduplicated, keyBytes-sorted entries. */
  foldPreparedMutations(
    sortedMutations: readonly PreparedRadixFoldMutation<K, V>[],
    reset = false,
  ): PersistentRadixValueMap<K, V> {
    const folded = foldPreparedRadixMutations(
      this.#options,
      this.#root,
      this.#leafCount,
      sortedMutations,
      reset,
    );
    if (folded.root === this.#root && folded.leafCount === this.#leafCount) return this;
    radixLog.debug('fold', { leaves: folded.leafCount, reset });
    return new PersistentRadixValueMap(folded.root, folded.leafCount, this.#options);
  }

  /** One-shot overlay fold. Does not hash; call rootHash at the Runtime boundary. */
  foldMutations(
    mutations: Iterable<RadixFoldMutation<K, V>>,
    reset = false,
    ownValue: PersistentRadixValueMapOptions<K, V>['ownValue'] = this.#options.ownValue,
  ): PersistentRadixValueMap<K, V> {
    const folded = foldRadixMutations(
      ownValue === this.#options.ownValue ? this.#options : { ...this.#options, ownValue },
      this.#root,
      this.#leafCount,
      [...mutations],
      reset,
    );
    if (folded.root === this.#root && folded.leafCount === this.#leafCount) return this;
    radixLog.debug('fold', { leaves: folded.leafCount, reset });
    return new PersistentRadixValueMap(folded.root, folded.leafCount, this.#options);
  }

  updated(key: K, value: V): PersistentRadixValueMap<K, V> {
    const result = putRadixNode(this.#options, this.#root, makeRadixLeaf(
      this.#options,
      key,
      value,
    ));
    return result.node === this.#root
      ? this
      : new PersistentRadixValueMap(
          ensureRadixRootBranch(this.#options, result.node),
          this.#leafCount + (result.inserted ? 1 : 0),
          this.#options,
        );
  }

  removed(key: K): PersistentRadixValueMap<K, V> {
    const keyBytes = this.#options.keyBytes(key);
    const result = deleteRadixNode(
      this.#options,
      this.#root,
      radixPathSlots(keyBytes, this.#options.radix),
      radixBytesKey(keyBytes),
    );
    return result.deleted
      ? new PersistentRadixValueMap(
          ensureRadixRootBranch(this.#options, result.node),
          this.#leafCount - 1,
          this.#options,
        )
      : this;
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
    if (this.#options.commitment === false) {
      throw new Error('PERSISTENT_RADIX_COMMITMENT_DISABLED');
    }
    if (this.#hash !== undefined) return this.#hash;
    if (!this.#root) {
      this.#hash = EMPTY_RADIX_MERKLE_ROOT;
      return this.#hash;
    }
    this.#hash = sealRadixNode(this.#options, this.#root);
    return this.#hash;
  }

  /** O(path): exact committed Patricia node covering one slot prefix. */
  nodeCommitmentAtPath(prefix: readonly number[]): PersistentRadixNodeCommitment | null {
    if (this.#options.commitment === false) {
      throw new Error('PERSISTENT_RADIX_COMMITMENT_DISABLED');
    }
    if (prefix.some(slot => !Number.isSafeInteger(slot) || slot < 0 || slot >= this.#options.radix)) {
      throw new Error('PERSISTENT_RADIX_PREFIX_SLOT_INVALID');
    }
    const node = prefixNode(this.#root, prefix);
    if (!node) return null;
    return {
      kind: node.kind,
      path: [...node.path],
      hash: sealRadixNode(this.#options, node),
    };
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
    if (this.#options.commitment === false) {
      throw new Error('PERSISTENT_RADIX_NODE_STORAGE_REQUIRES_COMMITMENT');
    }
    this.rootHash();
    const visit = function* (
      node: ValueNode<K, V> | null,
    ): Generator<PersistentRadixNodeRecord<K, V>> {
      if (!node) return;
      yield nodeRecord(node);
      if (node.kind === 'branch') {
        for (const child of childrenInSlotOrder(node)) yield* visit(child);
      }
    };
    yield* visit(this.#root);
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
    if (this.#options.commitment === false) {
      throw new Error('PERSISTENT_RADIX_NODE_STORAGE_REQUIRES_COMMITMENT');
    }
    this.rootHash();
    previous.rootHash();
    if (this.#root === previous.#root) return { puts: [], dels: [] };
    const puts: PersistentRadixNodeRecord<K, V>[] = [];
    const dels: PersistentRadixNodeRef[] = [];
    diffRadixSubtrees(this.#root, previous.#root, puts, dels, this.#options.storageValueEqual);
    puts.sort(compareNodeOrder);
    dels.sort(compareNodeOrder);
    // Replacement keeps the physical `(kind,path)` key as a put. A del at that
    // same key would delete the node we just wrote.
    const putKeys = new Set(puts.map(record => nodePathKey(record.kind, record.path)));
    for (const record of dels) {
      const key = nodePathKey(record.kind, record.path);
      if (putKeys.has(key)) throw new Error(`PERSISTENT_RADIX_NODE_DIFF_OVERLAP:${key}`);
    }
    return { puts, dels };
  }

  firstEntry(): [K, V] | undefined {
    const leaf = extremeLeaf(this.#root, 'first');
    return leaf ? [leaf.key, leaf.value] : undefined;
  }

  lastEntry(): [K, V] | undefined {
    const leaf = extremeLeaf(this.#root, 'last');
    return leaf ? [leaf.key, leaf.value] : undefined;
  }

  firstEntryWithPrefix(prefixBytes: Uint8Array): [K, V] | undefined {
    if (prefixBytes.length === 0) throw new Error('PERSISTENT_RADIX_PREFIX_EMPTY');
    const leaf = extremeLeaf(
      prefixNode(this.#root, radixPathSlots(prefixBytes, this.#options.radix)),
      'first',
    );
    return leaf ? [leaf.key, leaf.value] : undefined;
  }

  lastEntryWithPrefix(prefixBytes: Uint8Array): [K, V] | undefined {
    if (prefixBytes.length === 0) throw new Error('PERSISTENT_RADIX_PREFIX_EMPTY');
    const leaf = extremeLeaf(
      prefixNode(this.#root, radixPathSlots(prefixBytes, this.#options.radix)),
      'last',
    );
    return leaf ? [leaf.key, leaf.value] : undefined;
  }

  *entriesWithPrefix(prefixBytes: Uint8Array): MapIterator<[K, V]> {
    if (prefixBytes.length === 0) throw new Error('PERSISTENT_RADIX_PREFIX_EMPTY');
    const node = prefixNode(this.#root, radixPathSlots(prefixBytes, this.#options.radix));
    for (const leaf of iterateLeaves(node)) yield [leaf.key, leaf.value];
  }

  *entries(): MapIterator<[K, V]> {
    for (const leaf of iterateLeaves(this.#root)) yield [leaf.key, leaf.value];
  }

  *reverseEntries(): MapIterator<[K, V]> {
    for (const leaf of iterateLeavesReverse(this.#root)) yield [leaf.key, leaf.value];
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
