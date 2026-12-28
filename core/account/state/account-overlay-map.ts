/**
 * Typed Account-collection draft over the shared Patricia overlay engine.
 * Handlers see only `AccountCollectionDraft`; the Account machine owns prepare/discard.
 * Human-audit importance: 100/100 — this is the collection mutation boundary.
 */
import {
  beginRadixOverlay,
  discardRadixOverlay,
  prepareRadixOverlay,
  type RadixOverlayOwner,
  type RadixOverlayView,
} from '../../protocol/state/radix-overlay';
import {
  PersistentAccountStateMap,
  ACCOUNT_STATE_COLLECTION,
  type AccountStateCollection,
  type AccountStateMapKey,
} from './persistent-state-map';

const ACCOUNT_COLLECTION_DRAFT = Symbol('ACCOUNT_COLLECTION_DRAFT');

/** Handler-facing view. Its type cannot publish, discard, or access a committed root. */
export interface AccountCollectionDraft<K extends AccountStateMapKey, V>
  extends AccountStateCollection<K, Readonly<V>> {
  readonly [ACCOUNT_COLLECTION_DRAFT]: true;
  edit(key: K, update: (previous: Readonly<V>) => V): void;
  put(key: K, value: V): void;
  del(key: K): boolean;
  /** Finality-only root replacement; unlike Map.clear(), this is O(1) in RAM. */
  reset(): void;
}

class AccountCollectionOverlay<K extends AccountStateMapKey, V> implements AccountCollectionDraft<K, V> {
  readonly [ACCOUNT_COLLECTION_DRAFT] = true as const;
  readonly [ACCOUNT_STATE_COLLECTION] = true as const;
  readonly #base: PersistentAccountStateMap<K, V>;
  readonly #radixOwner: RadixOverlayOwner<K, V>;
  readonly #view: RadixOverlayView<K, V>;

  constructor(base: PersistentAccountStateMap<K, V>) {
    this.#base = base;
    this.#radixOwner = beginRadixOverlay(base.radixValuesForOverlay());
    this.#view = this.#radixOwner.view;
  }

  prepare(): PersistentAccountStateMap<K, V> {
    const { values } = prepareRadixOverlay(this.#radixOwner);
    // Untouched collection: keep the committed wrapper itself. A fresh wrapper
    // over the same values broke every identity-keyed root memo downstream.
    return values === this.#base.radixValuesForOverlay()
      ? this.#base
      : PersistentAccountStateMap.fromRadixValues(this.#base.namespace, values);
  }

  discard(): void {
    discardRadixOverlay(this.#radixOwner);
  }

  get size(): number { return this.#view.size; }
  get(key: K): Readonly<V> | undefined { return this.#view.get(key); }
  has(key: K): boolean { return this.#view.has(key); }
  edit(key: K, update: (previous: Readonly<V>) => V): void {
    this.#view.edit(key, update);
  }
  put(key: K, value: V): void { this.#view.put(key, value); }
  del(key: K): boolean { return this.#view.del(key); }
  reset(): void { this.#view.reset(); }

  *entries(): MapIterator<[K, Readonly<V>]> {
    for (const [key, value] of this.#view.entries()) yield [key, value];
  }
  *keys(): MapIterator<K> { for (const [key] of this.entries()) yield key; }
  *values(): MapIterator<Readonly<V>> { for (const [, value] of this.entries()) yield value; }
  [Symbol.iterator](): MapIterator<[K, Readonly<V>]> { return this.entries(); }
  forEach(
    callback: (value: Readonly<V>, key: K, map: ReadonlyMap<K, Readonly<V>>) => void,
    thisArg?: unknown,
  ): void {
    for (const [key, value] of this.entries()) callback.call(thisArg, value, key, this);
  }
}

const requireOverlay = <K extends AccountStateMapKey, V>(
  draft: AccountCollectionDraft<K, V>,
): AccountCollectionOverlay<K, V> => {
  if (!(draft instanceof AccountCollectionOverlay)) throw new Error('ACCOUNT_COLLECTION_OVERLAY_OWNER_INVALID');
  return draft;
};

export const beginAccountCollectionOverlay = <K extends AccountStateMapKey, V>(
  base: PersistentAccountStateMap<K, V>,
): AccountCollectionDraft<K, V> => new AccountCollectionOverlay(base);

/** Account-machine-only; handler modules must not import this function. */
export const prepareAccountCollectionOverlay = <K extends AccountStateMapKey, V>(
  draft: AccountCollectionDraft<K, V>,
): PersistentAccountStateMap<K, V> => requireOverlay(draft).prepare();

/** Account-machine-only; rejection consumes the draft without touching its base. */
export const discardAccountCollectionOverlay = (draft: AccountCollectionDraft<AccountStateMapKey, unknown>): void =>
  requireOverlay(draft).discard();

/** Draft collections own their own lifecycle and must stay opaque to object CoW. */
export const isAccountCollectionDraft = (
  value: unknown,
): value is AccountCollectionDraft<AccountStateMapKey, unknown> =>
  typeof value === 'object' && value !== null && ACCOUNT_COLLECTION_DRAFT in value;
