/** Persistent radix-16 storage for potentially large Entity string-keyed collections. */

import { computeIntegrityDigest } from '../../support/bytes/integrity-checksum';
import { hexToBytes } from '../../support/bytes/hex-bytes';
import { countOp, OP_COUNTERS_ENABLED } from '../../support/performance/op-counters';
import { getPerfMs } from '../../support/time';
import { encodeCanonicalConsensusBytes } from '../../protocol/serialization/binary-codec';
import { CandidateMap, ImmutableMap } from '../../protocol/state/overlay-map';
import { encodeRawRadixTextKey } from '../../protocol/state/radix-merkle';
import {
  PersistentRadixValueMap,
  type PersistentRadixNodeChanges,
  type PersistentRadixNodeRecord,
  type PersistentRadixValueMapOptions,
  type RadixFoldMutation,
} from '../../protocol/state/persistent-radix-value-map';

const MAX_ENTITY_COLLECTION_LEAF_BYTES = 10_000;

export type EntityCollectionKeyCodec = 'text' | 'paybookHashlock';

const encodePaybookHashlockKey = (value: string): Uint8Array => {
  if (!/^0x[0-9a-f]{64}$/.test(value)) {
    throw new Error(`PAYBOOK_HASHLOCK_KEY_INVALID:${value}`);
  }
  return hexToBytes(value);
};

const valueHash = <Value>(value: Value): string => {
  const encoded = encodeCanonicalConsensusBytes(value);
  if (encoded.byteLength > MAX_ENTITY_COLLECTION_LEAF_BYTES) {
    throw new Error(
      `ENTITY_COLLECTION_LEAF_TOO_LARGE:${encoded.byteLength}:${MAX_ENTITY_COLLECTION_LEAF_BYTES}`,
    );
  }
  return computeIntegrityDigest(encoded);
};

const sealEntityCollectionValue = <Value>(value: Value): Value => {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Map || value instanceof Set) {
    throw new Error('ENTITY_COLLECTION_LEAF_NESTED_COLLECTION_FORBIDDEN');
  }
  const copy = Array.isArray(value)
    ? value.map(entry => sealEntityCollectionValue(entry))
    : Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [key, sealEntityCollectionValue(entry)]),
      );
  return Object.freeze(copy) as Value;
};

const collectionOptions = (
  keyBytes: (key: string) => Uint8Array,
): PersistentRadixValueMapOptions<string, unknown> => ({
  radix: 16,
  ownKey: key => key,
  keyBytes,
  valueHash,
  // A leaf and every nested record are immutable behind the committed root.
  // Candidate mutation must first fork this one bounded (<10 KiB) leaf.
  ownValue: sealEntityCollectionValue,
});

/** Singletons: a node diff requires both roots to share one options object. */
const COLLECTION_OPTIONS = {
  text: collectionOptions(encodeRawRadixTextKey),
  paybookHashlock: collectionOptions(encodePaybookHashlockKey),
};

const options = <Value>(keyCodec: EntityCollectionKeyCodec): PersistentRadixValueMapOptions<string, Value> =>
  COLLECTION_OPTIONS[keyCodec] as PersistentRadixValueMapOptions<string, Value>;

/** Committed map: raw keys and typed values in leaves; hashes exist only on branches. */
export class PersistentEntityCollectionMap<Value> extends ImmutableMap<string, Value> {
  protected get immutableCode(): string { return 'PERSISTENT_ENTITY_COLLECTION_IMMUTABLE'; }
  readonly #values: PersistentRadixValueMap<string, Value>;
  readonly #keyCodec: EntityCollectionKeyCodec;

  private constructor(
    values: PersistentRadixValueMap<string, Value>,
    keyCodec: EntityCollectionKeyCodec,
  ) {
    super();
    this.#values = values;
    this.#keyCodec = keyCodec;
  }

  static empty<Value>(keyCodec: EntityCollectionKeyCodec = 'text'): PersistentEntityCollectionMap<Value> {
    return new PersistentEntityCollectionMap<Value>(PersistentRadixValueMap.empty(options<Value>(keyCodec)), keyCodec);
  }

  static from<Value>(
    source: ReadonlyMap<string, Value>,
    keyCodec?: EntityCollectionKeyCodec,
  ): PersistentEntityCollectionMap<Value> {
    const committed = source instanceof EntityCollectionCandidateMap ? source.snapshotCandidate() : source;
    if (committed instanceof PersistentEntityCollectionMap) {
      if (keyCodec !== undefined) committed.#requireKeyCodec(keyCodec);
      return committed;
    }
    const resolvedCodec = keyCodec ?? 'text';
    return new PersistentEntityCollectionMap<Value>(
      PersistentRadixValueMap.fromMap(committed, options<Value>(resolvedCodec)),
      resolvedCodec,
    );
  }

  /** Cold storage boundary: relink the persisted graph without rebuilding it. */
  static fromNodeRecords<Value>(
    records: Iterable<PersistentRadixNodeRecord<string, Value>>,
    keyCodec: EntityCollectionKeyCodec = 'text',
  ): PersistentEntityCollectionMap<Value> {
    return new PersistentEntityCollectionMap<Value>(
      PersistentRadixValueMap.fromNodeRecords(records, options<Value>(keyCodec)),
      keyCodec,
    );
  }

  updated(key: string, value: Value): PersistentEntityCollectionMap<Value> {
    return new PersistentEntityCollectionMap(this.#values.updated(key, value), this.#keyCodec);
  }

  removed(key: string): PersistentEntityCollectionMap<Value> {
    return new PersistentEntityCollectionMap(this.#values.removed(key), this.#keyCodec);
  }

  foldDirty(mutations: Iterable<RadixFoldMutation<string, Value>>): PersistentEntityCollectionMap<Value> {
    return new PersistentEntityCollectionMap(this.#values.foldMutations(mutations), this.#keyCodec);
  }

  rootHash(): string { return this.#values.rootHash(); }

  /** Independent O(n) oracle for checkpoint-time cache validation. */
  coldRootHash(): string {
    return PersistentRadixValueMap.fromMap(this.#values, options<Value>(this.#keyCodec)).rootHash();
  }

  /** Full traversal is reserved for a first checkpoint or cold snapshot. */
  nodeRecords(): Generator<PersistentRadixNodeRecord<string, Value>> {
    return this.#values.nodeRecords();
  }

  /** Exact dirty Patricia paths since the previously materialized root. */
  nodeChangesSince(
    previous: PersistentEntityCollectionMap<Value>,
  ): PersistentRadixNodeChanges<string, Value> {
    previous.#requireKeyCodec(this.#keyCodec);
    return this.#values.nodeChangesSince(previous.#values);
  }

  get size(): number { return this.#values.size; }
  get(key: string): Value | undefined { return this.#values.get(key); }
  has(key: string): boolean { return this.#values.has(key); }
  entries(): MapIterator<[string, Value]> { return this.#values.entries(); }

  #requireKeyCodec(expected: EntityCollectionKeyCodec): void {
    if (this.#keyCodec !== expected) throw new Error(`ENTITY_COLLECTION_KEY_CODEC:${this.#keyCodec}:${expected}`);
  }
}

export const isPersistentEntityCollectionMap = (
  value: unknown,
): value is PersistentEntityCollectionMap<unknown> =>
  value instanceof PersistentEntityCollectionMap;

/** RAM-only dirty-key overlay. Rejection drops it; certification path-copies only changed branches. */
export class EntityCollectionCandidateMap<Value>
  extends CandidateMap<string, Value, PersistentEntityCollectionMap<Value>> {
  protected get sealedCode(): string { return 'ENTITY_COLLECTION_CANDIDATE_SEALED'; }

  constructor(
    source: ReadonlyMap<string, Value>,
    forkValue: (value: Value) => Value,
    keyCodec?: EntityCollectionKeyCodec,
  ) {
    super(PersistentEntityCollectionMap.from(source, keyCodec), forkValue);
  }

  rootHash(): string { return this.snapshotCandidate().rootHash(); }

  protected fold(): PersistentEntityCollectionMap<Value> {
    const startedAt = OP_COUNTERS_ENABLED ? getPerfMs() : 0;
    const mutations = this.mutations();
    const folded = this.base.foldDirty(mutations);
    countOp('entity.collection.fold', mutations.length, OP_COUNTERS_ENABLED ? Math.round((getPerfMs() - startedAt) * 1_000) : 0);
    return folded;
  }
}

/** Entity handlers must state write intent before mutating a growing leaf. */
export const getEntityCollectionValueForWrite = <Value>(
  source: Map<string, Value>,
  key: string,
): Value | undefined => {
  if (!(source instanceof EntityCollectionCandidateMap)) {
    throw new Error('ENTITY_COLLECTION_WRITE_OUTSIDE_CANDIDATE');
  }
  return source.getForWrite(key);
};

/** Own a missing optional collection; never replace a committed Patricia map with a plain Map. */
export const ensureEntityCollectionCandidate = <Value>(
  source: Map<string, Value> | undefined,
  forkValue: (value: Value) => Value,
): EntityCollectionCandidateMap<Value> => {
  if (source instanceof EntityCollectionCandidateMap) return source;
  if (source === undefined) return new EntityCollectionCandidateMap(PersistentEntityCollectionMap.empty<Value>(), forkValue);
  throw new Error('ENTITY_COLLECTION_WRITE_OUTSIDE_CANDIDATE');
};

export const entityCollectionCommitment = <Value>(
  source: ReadonlyMap<string, Value>,
  cold = false,
  keyCodec?: EntityCollectionKeyCodec,
): Readonly<{
  radix: 16;
  leafCount: number;
  root: string;
}> => {
  const persistent = PersistentEntityCollectionMap.from(source, keyCodec);
  const startedAt = OP_COUNTERS_ENABLED ? getPerfMs() : 0;
  const root = cold ? persistent.coldRootHash() : persistent.rootHash();
  countOp('entity.collection.seal', persistent.size, OP_COUNTERS_ENABLED ? Math.round((getPerfMs() - startedAt) * 1_000) : 0);
  return {
    radix: 16,
    leafCount: persistent.size,
    root,
  };
};
