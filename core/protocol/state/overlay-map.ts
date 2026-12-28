import type { RadixFoldMutation } from './persistent-radix-value-map';

/** Everything a read-only Map view derives from its own `entries()`. */
export abstract class MapView<K, V> implements ReadonlyMap<K, V> {
  abstract get size(): number;
  abstract get(key: K): V | undefined;
  abstract has(key: K): boolean;
  abstract entries(): MapIterator<[K, V]>;

  *keys(): MapIterator<K> { for (const [key] of this.entries()) yield key; }
  *values(): MapIterator<V> { for (const [, value] of this.entries()) yield value; }
  [Symbol.iterator](): MapIterator<[K, V]> { return this.entries(); }
  forEach(callback: (value: V, key: K, map: this) => void, thisArg?: unknown): void {
    for (const [key, value] of this.entries()) callback.call(thisArg, value, key, this);
  }
}

/** A committed Map: every mutator throws `immutableCode`. */
export abstract class ImmutableMap<K, V> extends MapView<K, V> implements Map<K, V> {
  readonly [Symbol.toStringTag] = 'Map';
  protected abstract get immutableCode(): string;

  set(_key: K, _value: V): never { return this.#refuse(); }
  delete(_key: K): never { return this.#refuse(); }
  clear(): never { return this.#refuse(); }
  getOrInsert(_key: K, _defaultValue: V): never { return this.#refuse(); }
  getOrInsertComputed(_key: K, _callback: (key: K) => V): never { return this.#refuse(); }

  #refuse(): never { throw new Error(this.immutableCode); }
}

/**
 * The one RAM overlay over an immutable base. It holds only dirty keys, so a
 * rejected candidate is dropped and an accepted one folds in O(dirty). Reads
 * never allocate or claim a value. Iteration follows the base, then additions.
 */
export class OverlayMap<K, V, Base extends ReadonlyMap<K, V> = ReadonlyMap<K, V>>
  extends MapView<K, V> implements Map<K, V> {
  readonly [Symbol.toStringTag] = 'Map';
  // Private, so that a serialized candidate never shows its base or its dirty keys.
  readonly #base: Base;
  readonly #changes = new Map<K, V>();
  readonly #deleted = new Set<K>();
  readonly #forkValue: (value: V) => V;
  /** Maintained on every mutation: `size` is read per placed order and must not walk the overlay. */
  #size: number;

  constructor(base: Base, forkValue: (value: V) => V = value => value) {
    super();
    this.#base = base;
    this.#forkValue = forkValue;
    this.#size = base.size;
  }

  protected get base(): Base { return this.#base; }
  protected get changes(): Map<K, V> { return this.#changes; }
  protected get deleted(): Set<K> { return this.#deleted; }

  get size(): number { return this.#size; }

  /** Overlays nest per book command, so a lookup walks the layers in a loop. */
  get(key: K): V | undefined {
    let layer: ReadonlyMap<K, V> = this;
    while (layer instanceof OverlayMap) {
      if (layer.#deleted.has(key)) return undefined;
      if (layer.#changes.has(key)) return layer.#changes.get(key);
      layer = layer.#base;
    }
    return layer.get(key);
  }

  has(key: K): boolean {
    let layer: ReadonlyMap<K, V> = this;
    while (layer instanceof OverlayMap) {
      if (layer.#deleted.has(key)) return false;
      if (layer.#changes.has(key)) return true;
      layer = layer.#base;
    }
    return layer.has(key);
  }

  /** Claim one exact value for mutation; ordinary reads never dirty the base. */
  getForWrite(key: K): V | undefined {
    this.beforeWrite(key);
    const current = this.get(key);
    if (current === undefined) return undefined;
    if (this.#changes.has(key) && !(typeof current === 'object' && Object.isFrozen(current))) return current;
    const forked = this.#forkValue(current);
    this.#changes.set(key, forked);
    return forked;
  }

  set(key: K, value: V): this {
    this.beforeWrite(key);
    if (!this.has(key)) this.#size += 1;
    this.#deleted.delete(key);
    this.#changes.set(key, value);
    return this;
  }

  delete(key: K): boolean {
    this.beforeWrite(key);
    const inBase = this.#base.has(key);
    const existed = this.#changes.delete(key) || (inBase && !this.#deleted.has(key));
    if (existed) this.#size -= 1;
    if (inBase) this.#deleted.add(key);
    return existed;
  }

  clear(): void { for (const key of [...this.keys()]) this.delete(key); }

  getOrInsert(key: K, defaultValue: V): V { return this.getOrInsertComputed(key, () => defaultValue); }
  getOrInsertComputed(key: K, callback: (key: K) => V): V {
    if (!this.has(key)) this.set(key, callback(key));
    return this.get(key) as V;
  }

  *entries(): MapIterator<[K, V]> {
    for (const [key, value] of this.#base) {
      if (this.#deleted.has(key)) continue;
      yield [key, this.#changes.has(key) ? this.#changes.get(key) as V : value];
    }
    for (const [key, value] of this.#changes) if (!this.#base.has(key)) yield [key, value];
  }

  /** A loop, because older browsers have no `some` on an iterator. */
  someKey(predicate: (key: K) => boolean): boolean {
    for (const key of this.keys()) if (predicate(key)) return true;
    return false;
  }

  /** Keys whose visible value can no longer use a commitment of the base. */
  dirtyKeys(): ReadonlySet<K> { return new Set([...this.#changes.keys(), ...this.#deleted]); }

  /** True when no write reached this overlay: its visible content is the base content. */
  isClean(): boolean { return this.#changes.size === 0 && this.#deleted.size === 0; }

  stats(): Readonly<{ base: number; changed: number; deleted: number }> {
    return { base: this.#base.size, changed: this.#changes.size, deleted: this.#deleted.size };
  }

  /** The dirty delta as one Patricia fold. */
  mutations(): RadixFoldMutation<K, V>[] {
    return [
      ...Array.from(this.#deleted, key => ({ kind: 'delete' as const, key })),
      ...Array.from(this.#changes, ([key, value]) => ({ kind: 'put' as const, key, value })),
    ];
  }

  /** Runs before every write, with the key the caller passed to the overlay. */
  protected beforeWrite(_key: K): void {}
}

/** An overlay that folds into a persistent root exactly once; `snapshotCandidate` previews that root. */
export abstract class CandidateMap<K, V, Committed extends ReadonlyMap<K, V>> extends OverlayMap<K, V, Committed> {
  #projection: Committed | undefined;
  #sealed = false;

  protected abstract get sealedCode(): string;
  protected abstract fold(): Committed;

  override get(key: K): V | undefined {
    this.requireActive();
    return super.get(key);
  }

  override clear(): void {
    this.requireActive();
    super.clear();
  }

  override getOrInsertComputed(key: K, callback: (key: K) => V): V {
    this.requireActive();
    return super.getOrInsertComputed(key, callback);
  }

  snapshotCandidate(): Committed {
    this.requireActive();
    return this.#projection ??= this.fold();
  }

  sealCandidate(): Committed {
    const committed = this.snapshotCandidate();
    this.#sealed = true;
    return committed;
  }

  /** A claimed value may change in place, so every write boundary drops the preview. */
  dropCachedProjection(): void {
    this.requireActive();
    this.#projection = undefined;
  }

  protected override beforeWrite(_key: K): void { this.dropCachedProjection(); }

  protected requireActive(): void {
    if (this.#sealed) throw new Error(this.sealedCode);
  }
}
