import { exactKeys, isRecord } from '../../../support/boundary-guards';
import { computeIntegrityDigest } from '../../../support/bytes/integrity-checksum';
import {
  PersistentRadixValueMap,
  type PersistentRadixNodeRecord,
} from '../../../protocol/state/persistent-radix-value-map';
import {
  decodeBookPricePageKey,
  encodeBookPricePageKey,
  encodeBookPricePrefix,
  MAX_BOOK_PRICE_PAGE_SEQUENCE,
  type BookPricePageKey,
} from './key';

export const BOOK_PRICE_PAGE_CAPACITY = 16;
export class BookPageSequenceExhaustedError extends Error {
  readonly code = 'BOOK_PAGE_SEQUENCE_EXHAUSTED';
  constructor() {
    super('BOOK_PAGE_SEQUENCE_EXHAUSTED');
    this.name = 'BookPageSequenceExhaustedError';
  }
}
const MAX_BOOK_PAGE_ORDER_ID_BYTES = 323;
const MAX_BOOK_PAGE_OWNER_ID_BYTES = 66;
export const MAX_BOOK_PAGE_QTY_LOTS = 10n ** 24n;

export type BookPricePageEntry = Readonly<{
  orderId: string;
  ownerId: string;
  qtyLots: bigint;
  seq: number;
}>;

export type BookPricePage = Readonly<{
  headSlot: number;
  nextSlot: number;
  liveCount: number;
  totalQtyLots: bigint;
  slots: readonly (BookPricePageEntry | null)[];
}>;

export type BookPricePageTree = PersistentRadixValueMap<BookPricePageKey, BookPricePage>;

export type BookPricePageLocation = Readonly<{
  key: BookPricePageKey;
  slot: number;
}>;

const UTF8 = new TextEncoder();

const writeUint16 = (out: Uint8Array, offset: number, value: number): number => {
  out[offset] = value >>> 8;
  out[offset + 1] = value & 0xff;
  return offset + 2;
};

const positiveBigintLength = (value: bigint): number => {
  if (value === 0n) return 1;
  let bytes = 0;
  for (let v = value; v > 0n; v >>= 8n) bytes += 1;
  return bytes;
};

const writeFramedPositiveBigint = (out: Uint8Array, offset: number, value: bigint, length: number): number => {
  let cursor = writeUint16(out, offset, length);
  let v = value;
  for (let i = cursor + length - 1; i >= cursor; i -= 1) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return cursor + length;
};

const writeFramedUtf8 = (out: Uint8Array, offset: number, text: string): number => {
  const { written } = UTF8.encodeInto(text, out.subarray(offset + 2));
  writeUint16(out, offset, written);
  return offset + 2 + written;
};

const pageHash = (page: BookPricePage): string => {
  const totalQtyLen = positiveBigintLength(page.totalQtyLots);
  let maxBytes = 8 + totalQtyLen;
  for (const entry of page.slots) {
    if (entry === null) {
      maxBytes += 1;
    } else {
      maxBytes += 9
        + entry.orderId.length * 3
        + entry.ownerId.length * 3
        + positiveBigintLength(entry.qtyLots)
        + positiveBigintLength(BigInt(entry.seq));
    }
  }
  const out = new Uint8Array(maxBytes);
  let offset = writeUint16(out, 0, page.headSlot);
  offset = writeUint16(out, offset, page.nextSlot);
  offset = writeUint16(out, offset, page.liveCount);
  offset = writeFramedPositiveBigint(out, offset, page.totalQtyLots, totalQtyLen);
  for (const entry of page.slots) {
    if (entry === null) {
      out[offset] = 0;
      offset += 1;
      continue;
    }
    out[offset] = 1;
    offset = writeFramedUtf8(out, offset + 1, entry.orderId);
    offset = writeFramedUtf8(out, offset, entry.ownerId);
    offset = writeFramedPositiveBigint(out, offset, entry.qtyLots, positiveBigintLength(entry.qtyLots));
    const seq = BigInt(entry.seq);
    offset = writeFramedPositiveBigint(out, offset, seq, positiveBigintLength(seq));
  }
  return computeIntegrityDigest(out.subarray(0, offset));
};

const sealEntry = (entry: BookPricePageEntry): BookPricePageEntry => Object.freeze({ ...entry });

const decodePageEntry = (value: unknown, slot: number): BookPricePageEntry | null => {
  if (value === null) return null;
  if (!isRecord(value)) throw new Error(`BOOK_PAGE_ENTRY_INVALID:${slot}`);
  exactKeys(value, ['orderId', 'ownerId', 'qtyLots', 'seq'], `BOOK_PAGE_ENTRY_${slot}`);
  const orderId = value['orderId'];
  const ownerId = value['ownerId'];
  const qtyLots = value['qtyLots'];
  const seq = value['seq'];
  if (
    typeof orderId !== 'string' || typeof ownerId !== 'string' ||
    typeof qtyLots !== 'bigint' || !Number.isSafeInteger(seq)
  ) {
    throw new Error(`BOOK_PAGE_ENTRY_TYPE_INVALID:${slot}`);
  }
  const entry = { orderId, ownerId, qtyLots, seq: Number(seq) };
  requireEntry(entry);
  return entry;
};

const decodePageInteger = (value: unknown, code: string): number => {
  if (!Number.isSafeInteger(value) || Number(value) < 0 || Number(value) > BOOK_PRICE_PAGE_CAPACITY) {
    throw new Error(code);
  }
  return Number(value);
};

const validatePageAggregate = (page: BookPricePage): void => {
  const live = page.slots.filter(entry => entry !== null);
  const total = live.reduce((sum, entry) => sum + entry.qtyLots, 0n);
  const first = page.slots.findIndex(entry => entry !== null);
  if (
    page.liveCount === 0 || page.liveCount !== live.length ||
    page.totalQtyLots !== total || first !== page.headSlot ||
    page.nextSlot <= page.headSlot ||
    page.slots.slice(page.nextSlot).some(entry => entry !== null)
  ) throw new Error('BOOK_PAGE_AGGREGATE_INVALID');
  const ids = new Set(live.map(entry => entry.orderId));
  if (ids.size !== live.length) throw new Error('BOOK_PAGE_DUPLICATE_ORDER_ID');
};

export const decodeBookPricePage = (value: unknown): BookPricePage => {
  if (!isRecord(value)) throw new Error('BOOK_PAGE_INVALID');
  exactKeys(value, ['headSlot', 'nextSlot', 'liveCount', 'totalQtyLots', 'slots'], 'BOOK_PAGE');
  if (!Array.isArray(value['slots']) || value['slots'].length !== BOOK_PRICE_PAGE_CAPACITY) {
    throw new Error('BOOK_PAGE_SLOTS_INVALID');
  }
  const page: BookPricePage = {
    headSlot: decodePageInteger(value['headSlot'], 'BOOK_PAGE_HEAD_INVALID'),
    nextSlot: decodePageInteger(value['nextSlot'], 'BOOK_PAGE_NEXT_INVALID'),
    liveCount: decodePageInteger(value['liveCount'], 'BOOK_PAGE_LIVE_INVALID'),
    totalQtyLots: typeof value['totalQtyLots'] === 'bigint'
      ? value['totalQtyLots']
      : (() => { throw new Error('BOOK_PAGE_TOTAL_INVALID'); })(),
    slots: value['slots'].map(decodePageEntry),
  };
  validatePageAggregate(page);
  return page;
};

const sealPage = (page: BookPricePage): BookPricePage => {
  const decoded = decodeBookPricePage(page);
  return Object.freeze({
    ...decoded,
    slots: Object.freeze(decoded.slots.map(entry => entry === null ? null : sealEntry(entry))),
  });
};

/** One options identity is shared by creation, hydration and path-copy diffs. */
const BOOK_PRICE_PAGE_MAP_OPTIONS = Object.freeze({
  radix: 16 as const,
  ownKey: (key: BookPricePageKey): BookPricePageKey => Object.freeze({ ...key }),
  keyBytes: encodeBookPricePageKey,
  valueHash: pageHash,
  ownValue: sealPage,
});

const emptyPage = (): BookPricePage => ({
  headSlot: 0,
  nextSlot: 0,
  liveCount: 0,
  totalQtyLots: 0n,
  slots: Array<BookPricePageEntry | null>(BOOK_PRICE_PAGE_CAPACITY).fill(null),
});

export const createBookPricePageTree = (): BookPricePageTree =>
  PersistentRadixValueMap.empty(BOOK_PRICE_PAGE_MAP_OPTIONS);

/** Cold storage hydration relinks persisted Patricia nodes without rebuilding from a flat Map. */
export const hydrateBookPricePageTree = (
  records: Iterable<PersistentRadixNodeRecord<BookPricePageKey, BookPricePage>>,
): BookPricePageTree => PersistentRadixValueMap.fromNodeRecords(records, BOOK_PRICE_PAGE_MAP_OPTIONS);

const pageKeyHex = (key: BookPricePageKey): string =>
  `0x${Array.from(encodeBookPricePageKey(key), byte => byte.toString(16).padStart(2, '0')).join('')}`;

/** Disk/network projection. Values remain bounded independently to <10 KiB. */
export const projectBookPricePageTree = (
  tree: BookPricePageTree,
): ReadonlyMap<string, BookPricePage> => new Map(
  Array.from(tree.entries(), ([key, page]) => [pageKeyHex(key), page]),
);

/** Exact boundary reconstruction; no class/private-field bytes cross storage. */
export const decodeBookPricePageTree = (value: unknown, code: string): BookPricePageTree => {
  if (!(value instanceof Map)) throw new Error(`${code}_MAP_INVALID`);
  const entries: Array<readonly [BookPricePageKey, BookPricePage]> = [];
  for (const [rawKey, rawPage] of value.entries()) {
    if (typeof rawKey !== 'string' || !/^0x(?:[0-9a-f]{2})+$/.test(rawKey)) {
      throw new Error(`${code}_KEY_INVALID`);
    }
    const hexBytes = rawKey.slice(2).match(/../g);
    if (!hexBytes) throw new Error(`${code}_KEY_INVALID`);
    const bytes = Uint8Array.from(hexBytes.map(hex => Number.parseInt(hex, 16)));
    const key = decodeBookPricePageKey(bytes);
    if (pageKeyHex(key) !== rawKey) throw new Error(`${code}_KEY_NON_CANONICAL`);
    entries.push([key, decodeBookPricePage(rawPage)]);
  }
  return PersistentRadixValueMap.fromMap(entries, BOOK_PRICE_PAGE_MAP_OPTIONS);
};

const requireBoundedText = (value: string, maximum: number, code: string): void => {
  const length = UTF8.encode(value).byteLength;
  if (length === 0 || length > maximum) throw new Error(`${code}:${length}`);
};

const requireEntry = (entry: BookPricePageEntry): void => {
  requireBoundedText(entry.orderId, MAX_BOOK_PAGE_ORDER_ID_BYTES, 'BOOK_PAGE_ORDER_ID_BYTES_INVALID');
  requireBoundedText(entry.ownerId, MAX_BOOK_PAGE_OWNER_ID_BYTES, 'BOOK_PAGE_OWNER_ID_BYTES_INVALID');
  if (entry.qtyLots <= 0n || entry.qtyLots > MAX_BOOK_PAGE_QTY_LOTS) {
    throw new Error('BOOK_PAGE_ORDER_QTY_INVALID');
  }
  if (!Number.isSafeInteger(entry.seq) || entry.seq < 0) throw new Error('BOOK_PAGE_ORDER_SEQ_INVALID');
};

const appendToPage = (
  page: BookPricePage,
  entry: BookPricePageEntry,
): Readonly<{ page: BookPricePage; slot: number }> => {
  if (page.nextSlot >= BOOK_PRICE_PAGE_CAPACITY) throw new Error('BOOK_PAGE_FULL');
  const slot = page.nextSlot;
  const slots = [...page.slots];
  slots[slot] = entry;
  return {
    slot,
    page: {
      headSlot: page.liveCount === 0 ? slot : page.headSlot,
      nextSlot: slot + 1,
      liveCount: page.liveCount + 1,
      totalQtyLots: page.totalQtyLots + entry.qtyLots,
      slots,
    },
  };
};

const compactPageForAppend = (
  page: BookPricePage,
  entry: BookPricePageEntry,
): Readonly<{ page: BookPricePage; slot: number; relocated: ReadonlyArray<{ orderId: string; slot: number }> }> => {
  const slots = Array<BookPricePageEntry | null>(BOOK_PRICE_PAGE_CAPACITY).fill(null);
  const relocated: Array<{ orderId: string; slot: number }> = [];
  let cursor = 0;
  for (let oldSlot = page.headSlot; oldSlot < page.nextSlot; oldSlot += 1) {
    const live = page.slots[oldSlot];
    if (live === null || live === undefined) continue;
    slots[cursor] = live;
    if (cursor !== oldSlot) relocated.push({ orderId: live.orderId, slot: cursor });
    cursor += 1;
  }
  slots[cursor] = entry;
  return {
    slot: cursor,
    relocated,
    page: {
      headSlot: 0,
      nextSlot: cursor + 1,
      liveCount: cursor + 1,
      totalQtyLots: page.totalQtyLots + entry.qtyLots,
      slots,
    },
  };
};

export const appendBookPricePageOrder = (
  tree: BookPricePageTree,
  priceTicks: bigint,
  entry: BookPricePageEntry,
): Readonly<{
  tree: BookPricePageTree;
  location: BookPricePageLocation;
  relocated?: ReadonlyArray<{ orderId: string; slot: number }>;
}> => {
  requireEntry(entry);
  const tail = tree.lastEntryWithPrefix(encodeBookPricePrefix(priceTicks));
  if (tail && tail[1].nextSlot === BOOK_PRICE_PAGE_CAPACITY && tail[1].liveCount < BOOK_PRICE_PAGE_CAPACITY) {
    const compacted = compactPageForAppend(tail[1], entry);
    return {
      tree: tree.updated(tail[0], compacted.page),
      location: { key: tail[0], slot: compacted.slot },
      relocated: compacted.relocated,
    };
  }
  const sequence = tail?.[1].nextSlot === BOOK_PRICE_PAGE_CAPACITY
    ? tail[0].pageSequence + 1
    : tail?.[0].pageSequence ?? 0;
  if (sequence > MAX_BOOK_PRICE_PAGE_SEQUENCE) throw new BookPageSequenceExhaustedError();
  const key = { priceTicks, pageSequence: sequence };
  const appended = appendToPage(tail?.[0].pageSequence === sequence ? tail[1] : emptyPage(), entry);
  return {
    tree: tree.updated(key, appended.page),
    location: { key, slot: appended.slot },
  };
};

const nextHead = (slots: readonly (BookPricePageEntry | null)[], start: number): number => {
  let slot = start;
  while (slot < slots.length && slots[slot] === null) slot += 1;
  return slot;
};

export const removeBookPricePageOrder = (
  tree: BookPricePageTree,
  location: BookPricePageLocation,
  orderId: string,
): BookPricePageTree => {
  const page = tree.get(location.key);
  const entry = page?.slots[location.slot];
  if (!page || !entry || entry.orderId !== orderId) throw new Error('BOOK_PAGE_LOCATION_MISMATCH');
  const slots = [...page.slots];
  slots[location.slot] = null;
  const liveCount = page.liveCount - 1;
  if (liveCount === 0) return tree.removed(location.key);
  return tree.updated(location.key, {
    ...page,
    headSlot: location.slot === page.headSlot ? nextHead(slots, location.slot + 1) : page.headSlot,
    liveCount,
    totalQtyLots: page.totalQtyLots - entry.qtyLots,
    slots,
  });
};

export const reduceBookPricePageOrder = (
  tree: BookPricePageTree,
  location: BookPricePageLocation,
  orderId: string,
  nextQtyLots: bigint,
): BookPricePageTree => {
  if (nextQtyLots <= 0n || nextQtyLots > MAX_BOOK_PAGE_QTY_LOTS) {
    throw new Error('BOOK_PAGE_ORDER_QTY_INVALID');
  }
  const page = tree.get(location.key);
  const entry = page?.slots[location.slot];
  if (!page || !entry || entry.orderId !== orderId) throw new Error('BOOK_PAGE_LOCATION_MISMATCH');
  if (nextQtyLots >= entry.qtyLots) throw new Error('BOOK_PAGE_REDUCTION_INVALID');
  const slots = [...page.slots];
  slots[location.slot] = { ...entry, qtyLots: nextQtyLots };
  return tree.updated(location.key, {
    ...page,
    totalQtyLots: page.totalQtyLots - entry.qtyLots + nextQtyLots,
    slots,
  });
};

export const getBestBookPricePage = (
  tree: BookPricePageTree,
  direction: 'lowest' | 'highest',
): readonly [BookPricePageKey, BookPricePage] | undefined => {
  if (direction === 'lowest') return tree.firstEntry();
  const highest = tree.lastEntry();
  if (!highest) return undefined;
  return highest[0].pageSequence === 0
    ? highest
    : tree.firstEntryWithPrefix(encodeBookPricePrefix(highest[0].priceTicks));
};
