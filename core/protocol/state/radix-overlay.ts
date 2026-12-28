/**
 * Explicit transaction overlay for one persistent Patricia collection.
 * Reads never claim values for mutation; writes accumulate by canonical key.
 * prepare() path-copies only; `.hash` / `.root` / `.nodeChanges` seal lazily.
 * Human-audit importance: 100/100 — this replaces hidden machine cloning.
 */
import { bytesToHex, compareBytes } from '../../support/bytes/hex-bytes';
import {
  PersistentRadixValueMap,
  type PersistentRadixNodeChanges,
} from './persistent-radix-value-map';
import type { OwnedRadixKey } from './persistent-radix-value-ops';

type OverlayMutation<K, V> = OwnedRadixKey<K> & (
  | Readonly<{ kind: 'put'; value: V }>
  | Readonly<{ kind: 'delete' }>
);

/** Handler-facing: it cannot prepare or discard the overlay it writes to. */
export interface RadixOverlayView<K, V> {
  readonly size: number;
  get(key: K): V | undefined;
  has(key: K): boolean;
  edit(key: K, update: (previous: V) => V): void;
  put(key: K, value: V): void;
  del(key: K): boolean;
  /** Replace the collection root with empty without enumerating live leaves. */
  reset(): void;
  entries(): IterableIterator<readonly [K, V]>;
  entriesWithPrefix(prefixBytes: Uint8Array): IterableIterator<readonly [K, V]>;
}

export type PreparedRadixOverlay<K, V> = Readonly<{
  values: PersistentRadixValueMap<K, V>;
  readonly nodeChanges: PersistentRadixNodeChanges<K, V>;
}>;

const startsWithBytes = (value: Uint8Array, prefix: Uint8Array): boolean =>
  prefix.length <= value.length && prefix.every((byte, index) => value[index] === byte);

/** The owner's side of one overlay; handlers receive only `view`. */
export class RadixOverlayOwner<K, V> implements RadixOverlayView<K, V> {
  readonly #base: PersistentRadixValueMap<K, V>;
  readonly #mutations = new Map<string, OverlayMutation<K, V>>();
  readonly #describedKeys = new Map<K, OwnedRadixKey<K> & Readonly<{ id: string }>>();
  #lifecycle: 'active' | 'prepared' | 'discarded' = 'active';
  #reset = false;

  constructor(base: PersistentRadixValueMap<K, V>) {
    this.#base = base;
  }

  get view(): RadixOverlayView<K, V> { return this; }

  #requireActive(): void {
    if (this.#lifecycle !== 'active') {
      throw new Error(`RADIX_OVERLAY_NOT_ACTIVE:${this.#lifecycle}`);
    }
  }

  #describeKey(key: K): OwnedRadixKey<K> & Readonly<{ id: string }> {
    const cached = this.#describedKeys.get(key);
    if (cached) return cached;
    const owned = this.#base.prepareKey(key);
    const described = { ...owned, id: bytesToHex(owned.keyBytes) };
    // An object key may be mutated by its caller, so only primitives are remembered.
    if (typeof key === 'number' || typeof key === 'string') this.#describedKeys.set(key, described);
    return described;
  }

  #readEntry(key: K): readonly [K, V] | undefined {
    this.#requireActive();
    if (this.#mutations.size > 0) {
      const mutation = this.#mutations.get(this.#describeKey(key).id);
      if (mutation) return mutation.kind === 'put' ? [mutation.key, mutation.value] : undefined;
    }
    return this.#reset ? undefined : this.#base.getEntry(key);
  }

  get size(): number {
    this.#requireActive();
    if (this.#reset) return [...this.#mutations.values()].filter(({ kind }) => kind === 'put').length;
    let { size } = this.#base;
    for (const { kind, key } of this.#mutations.values()) {
      if (this.#base.has(key) !== (kind === 'put')) size += kind === 'put' ? 1 : -1;
    }
    return size;
  }

  get(key: K): V | undefined {
    return this.#readEntry(key)?.[1];
  }

  has(key: K): boolean {
    return this.#readEntry(key) !== undefined;
  }

  edit(key: K, update: (previous: V) => V): void {
    const entry = this.#readEntry(key);
    if (!entry) throw new Error('RADIX_OVERLAY_EDIT_MISSING');
    const previous = entry[1];
    const next = update(previous);
    if (typeof next === 'object' && next !== null && Object.is(next, previous)) {
      throw new Error('RADIX_OVERLAY_EDIT_ALIAS');
    }
    this.put(key, next);
  }

  put(key: K, value: V): void {
    this.#requireActive();
    const { id, key: owned, keyBytes } = this.#describeKey(key);
    // Own/hash at fold, not on every coalesced write. A 1000-tx swap frame
    // overwrites the same two delta keys repeatedly; sealing each put made
    // the overlay O(txs) copies of values the fold already owns once.
    this.#mutations.set(id, { kind: 'put', key: owned, keyBytes, value });
  }

  del(key: K): boolean {
    const existed = this.has(key);
    const { id, key: owned, keyBytes } = this.#describeKey(key);
    this.#mutations.set(id, { kind: 'delete', key: owned, keyBytes });
    return existed;
  }

  reset(): void {
    this.#requireActive();
    this.#reset = true;
    this.#mutations.clear();
  }

  entries(): IterableIterator<readonly [K, V]> {
    return this.#mergeEntries();
  }

  entriesWithPrefix(prefixBytes: Uint8Array): IterableIterator<readonly [K, V]> {
    if (prefixBytes.length === 0) throw new Error('RADIX_OVERLAY_PREFIX_EMPTY');
    return this.#mergeEntries(prefixBytes);
  }

  /** Base and written entries in one canonical byte order; a write hides the base entry of the same key. */
  *#mergeEntries(prefix?: Uint8Array): IterableIterator<readonly [K, V]> {
    this.#requireActive();
    const dirty = [...this.#mutations.values()]
      .filter(({ keyBytes }) => prefix === undefined || startsWithBytes(keyBytes, prefix))
      .sort((left, right) => compareBytes(left.keyBytes, right.keyBytes));
    let next = 0;
    for (const entry of this.#baseEntries(prefix)) {
      let hidden = false;
      while (!hidden) {
        const mutation = dirty[next];
        if (!mutation) break;
        const order = compareBytes(this.#describeKey(entry[0]).keyBytes, mutation.keyBytes);
        if (order < 0) break;
        next += 1;
        hidden = order === 0;
        if (mutation.kind === 'put') {
          yield [mutation.key, mutation.value];
          this.#requireActive();
        }
      }
      if (hidden) continue;
      yield entry;
      this.#requireActive();
    }
    for (const mutation of dirty.slice(next)) {
      if (mutation.kind !== 'put') continue;
      yield [mutation.key, mutation.value];
      this.#requireActive();
    }
  }

  #baseEntries(prefix: Uint8Array | undefined): Iterable<readonly [K, V]> {
    if (this.#reset) return [];
    return prefix === undefined ? this.#base.entries() : this.#base.entriesWithPrefix(prefix);
  }

  prepare(): PreparedRadixOverlay<K, V> {
    this.#requireActive();
    const base = this.#base;
    // An overlay that never wrote republishes its base by identity: no fold,
    // and identity-keyed root memos downstream keep hitting.
    const values = base.foldMutations(this.#mutations.values(), this.#reset);
    this.#lifecycle = 'prepared';
    return Object.freeze({
      values,
      get nodeChanges() { return values.nodeChangesSince(base); },
    });
  }

  discard(): void {
    if (this.#lifecycle === 'discarded') {
      throw new Error('RADIX_OVERLAY_NOT_ACTIVE:discarded');
    }
    // Aggregate Account preparation may fail after an earlier child Patricia
    // owner was prepared. Prepared roots are still unpublished immutable
    // values, so consuming them as discarded is the only exception-safe
    // rollback; the committed base was never mutated.
    this.#lifecycle = 'discarded';
  }
}

export const beginRadixOverlay = <K, V>(
  base: PersistentRadixValueMap<K, V>,
): RadixOverlayOwner<K, V> => new RadixOverlayOwner(base);

/** Machine-only owner operation. Layer barrels must not export this to handlers. */
export const prepareRadixOverlay = <K, V>(owner: RadixOverlayOwner<K, V>): PreparedRadixOverlay<K, V> =>
  owner.prepare();

/** Machine-only owner operation. Discard is a consume, not an idempotent cleanup. */
export const discardRadixOverlay = <K, V>(owner: RadixOverlayOwner<K, V>): void => owner.discard();
