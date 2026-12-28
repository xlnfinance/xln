import {
  commitBookOverlay,
  forkBookState,
  isBookOverlay,
  type BookState,
  type OrderbookExtState,
} from '../../books/swap';
import { ImmutableMap, OverlayMap } from '../../protocol/state/overlay-map';
import { PersistentRadixValueMap, type RadixFoldMutation } from '../../protocol/state/persistent-radix-value-map';
import { encodeRawRadixTextKey } from '../../protocol/state/radix-merkle';
import { EntityCollectionCandidateMap } from './persistent-collection-map';
import { EntityAccountCandidateMap, type EntityAccountMap, type PersistentEntityAccountMap } from './persistent-account-map';

export { EntityAccountCandidateMap };

export const commitEntityAccountCandidate = (accounts: EntityAccountMap): PersistentEntityAccountMap =>
  accounts instanceof EntityAccountCandidateMap ? accounts.sealCandidate() : accounts;

type OrderedRow<V> = Readonly<{ order: number; value: V }>;

const orderedRowOptions = {
  radix: 16,
  ownKey: (key: string): string => key,
  keyBytes: encodeRawRadixTextKey,
  valueHash: (): string => { throw new Error('ENTITY_CANDIDATE_MAP_HASH_FORBIDDEN'); },
  ownValue: <Row>(row: Row): Row => row,
  commitment: false,
} as const;

/** Committed orderbook table: a frame path-copies only its dirty rows, and iteration keeps insertion order. */
class OrderedRows<V> extends ImmutableMap<string, V> {
  protected get immutableCode(): string { return 'ENTITY_CANDIDATE_MAP_SEALED'; }
  readonly #rows: PersistentRadixValueMap<string, OrderedRow<V>>;
  readonly #nextOrder: number;

  private constructor(rows: PersistentRadixValueMap<string, OrderedRow<V>>, nextOrder: number) {
    super();
    this.#rows = rows;
    this.#nextOrder = nextOrder;
  }

  static from<V>(source: ReadonlyMap<string, V>): OrderedRows<V> {
    if (source instanceof EntityCandidateMap) return source.commit();
    if (source instanceof OrderedRows) return source;
    const rows = Array.from(source, ([key, value], order) => [key, { order, value }] as const);
    return new OrderedRows(PersistentRadixValueMap.fromMap<string, OrderedRow<V>>(rows, orderedRowOptions), rows.length);
  }

  fold(mutations: readonly RadixFoldMutation<string, V>[]): OrderedRows<V> {
    let nextOrder = this.#nextOrder;
    const rows = this.#rows.foldMutations(mutations.map(mutation => {
      if (mutation.kind === 'delete') return mutation;
      const { kind, key, value } = mutation;
      return { kind, key, value: { order: this.#rows.get(key)?.order ?? nextOrder++, value } };
    }));
    return new OrderedRows(rows, nextOrder);
  }

  get size(): number { return this.#rows.size; }
  get(key: string): V | undefined { return this.#rows.get(key)?.value; }
  has(key: string): boolean { return this.#rows.has(key); }
  *entries(): MapIterator<[string, V]> {
    const rows = [...this.#rows.entries()].sort(([, left], [, right]) => left.order - right.order);
    for (const [key, { value }] of rows) yield [key, value];
  }
}

/** Overlay over one orderbook table with a row per market or referrer. */
export class EntityCandidateMap<V> extends OverlayMap<string, V, OrderedRows<V>> {
  constructor(source: ReadonlyMap<string, V>, forkValue: (value: V) => V) {
    super(OrderedRows.from(source), forkValue);
  }

  commit(): OrderedRows<V> { return this.isClean() ? this.base : this.base.fold(this.mutations()); }
}

/**
 * Symbol-keyed so canonical/binary encoders and structuredClone never see it:
 * the committed base an orderbook candidate was forked from. A candidate that
 * received no write commits back to that exact base object, so the Entity
 * State-root memo (reference shell) stays warm across mempool-only inputs.
 */
const ORDERBOOK_CANDIDATE_BASE = Symbol('orderbookCandidateBase');
type OrderbookCandidate = OrderbookExtState & { [ORDERBOOK_CANDIDATE_BASE]?: OrderbookExtState };

export const createEntityOrderbookCandidate = (source: OrderbookExtState): OrderbookExtState => ({
  books: new EntityCandidateMap(source.books, forkBookState),
  // One row per resting order, so this index alone needs a persistent root.
  orderPairs: new EntityCollectionCandidateMap(source.orderPairs, pairs => [...pairs]),
  pairDimensions: new EntityCandidateMap(source.pairDimensions, dimensions => ({ ...dimensions })),
  referrals: new EntityCandidateMap(source.referrals, referral => ({ ...referral })),
  hubProfile: source.hubProfile,
  [ORDERBOOK_CANDIDATE_BASE]: source,
} as OrderbookCandidate);

const commitBookTransition = (book: BookState): BookState => {
  let committed = book;
  while (isBookOverlay(committed)) committed = commitBookOverlay(committed);
  return committed;
};

export const commitEntityOrderbookCandidate = (source: OrderbookExtState): OrderbookExtState => {
  const { books, orderPairs, pairDimensions, referrals, hubProfile } = source;
  if (
    !(books instanceof EntityCandidateMap)
    || !(orderPairs instanceof EntityCollectionCandidateMap)
    || !(pairDimensions instanceof EntityCandidateMap)
    || !(referrals instanceof EntityCandidateMap)
  ) return source; // Already committed: idempotent.
  const base = (source as OrderbookCandidate)[ORDERBOOK_CANDIDATE_BASE];
  if (
    base?.hubProfile === hubProfile
    && [books, orderPairs, pairDimensions, referrals].every(map => map.isClean())
  ) return base;
  for (const pairId of books.dirtyKeys()) {
    const book = books.get(pairId);
    if (book) books.set(pairId, commitBookTransition(book));
  }
  return {
    books: books.commit(),
    orderPairs: orderPairs.sealCandidate(),
    pairDimensions: pairDimensions.commit(),
    referrals: referrals.commit(),
    hubProfile,
  };
};
