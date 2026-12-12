import { buildPersistentBookOrderMap } from '../../../books/swap/book-overlay';
import { computeBookCommitmentHash, verifyAndWarmBookCommitment } from '../../../books/swap/commitment';
import type { BookOrderState, BookState, Side } from '../../../books/swap/core';
import {
  decodeBookPricePage,
  type BookPricePage,
  type BookPricePageTree,
} from '../../../books/swap/pages/page';
import {
  decodeBookPricePageKey,
  encodeBookPricePageKey,
  type BookPricePageKey,
} from '../../../books/swap/pages/key';
import type {
  PersistentRadixBranchRecord,
  PersistentRadixNodeRecord,
} from '../../../protocol/state/persistent-radix-value-map';
import { radixMerklePathSlots } from '../../../protocol/state/radix-merkle';
import { exactKeys, isRecord } from '../../../support/boundary-guards';
import {
  appendRadixTreeChanges,
  boundedStorageRow,
  decodeRadixBranchRecord,
  MAX_STORAGE_TREE_ROW_BYTES,
  type RadixStorageRow,
} from './radix-graph-codec';
import {
  keyLiveBookBranch,
  keyLiveBookLeaf,
  keyLiveBookTreePrefix,
  KEY_LIVE_BOOK_BRANCH,
  KEY_LIVE_BOOK_LEAF,
  parseLiveBookBranchKey,
  parseLiveBookLeafKey,
} from '../keys';

export const MAX_STORAGE_RECORD_BYTES = MAX_STORAGE_TREE_ROW_BYTES;

export type StorageBookHeader = Readonly<{
  params: BookState['params'];
  bidRootHash: string;
  bidLeafCount: number;
  askRootHash: string;
  askLeafCount: number;
  nextSeq: number;
  tradeCount: number;
  tradeQtySum: bigint;
  lastTradePriceTicks: bigint;
  lastAcceptedUsdAskPriceTicks: bigint;
  eventHash: bigint;
  commitmentHash: string;
}>;

export type StorageBookGraphRow = RadixStorageRow;
export type StorageBookGraphChanges = Readonly<{
  puts: readonly StorageBookGraphRow[];
  dels: readonly Buffer[];
}>;

const integer = (value: unknown, code: string): number => {
  if (!Number.isSafeInteger(value) || Number(value) < 0) throw new Error(code);
  return Number(value);
};

const bigintValue = (value: unknown, code: string): bigint => {
  if (typeof value !== 'bigint' || value < 0n) throw new Error(code);
  return value;
};

const hash = (value: unknown, code: string): string => {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{64}$/.test(value)) throw new Error(code);
  return value;
};

const checksum = (value: unknown, code: string): string => {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{32}$/.test(value)) throw new Error(code);
  return value;
};

const boundedRow = (key: Buffer, value: unknown): StorageBookGraphRow =>
  boundedStorageRow(key, value, (bytes, keyHex) => `STORAGE_RECORD_BYTES_EXCEEDED:${keyHex}:${bytes}`);

export const projectStorageBookHeader = (book: BookState): StorageBookHeader => ({
  params: Object.freeze({ ...book.params }),
  bidRootHash: book.bidPages.rootHash(),
  bidLeafCount: book.bidPages.size,
  askRootHash: book.askPages.rootHash(),
  askLeafCount: book.askPages.size,
  nextSeq: book.nextSeq,
  tradeCount: book.tradeCount,
  tradeQtySum: book.tradeQtySum,
  lastTradePriceTicks: book.lastTradePriceTicks,
  lastAcceptedUsdAskPriceTicks: book.lastAcceptedUsdAskPriceTicks,
  eventHash: book.eventHash,
  commitmentHash: computeBookCommitmentHash(book),
});

const branchValue = (record: PersistentRadixBranchRecord) => ({
  children: record.children,
});

function* treeRows(
  entityId: string,
  pairId: string,
  side: Side,
  tree: BookPricePageTree,
): Generator<StorageBookGraphRow> {
  for (const record of tree.nodeRecords()) {
    yield record.kind === 'branch'
      ? boundedRow(keyLiveBookBranch(entityId, pairId, side, record.path), branchValue(record))
      : boundedRow(keyLiveBookLeaf(entityId, pairId, side, record.keyBytes), record.value);
  }
}

/** Cold snapshot stream of the exact RAM graph; ordinary frames persist only dirty paths. */
export function* projectStorageBookGraphRows(
  entityId: string,
  pairId: string,
  book: BookState,
): Generator<StorageBookGraphRow> {
  yield* treeRows(entityId, pairId, 0, book.bidPages);
  yield* treeRows(entityId, pairId, 1, book.askPages);
}

function* treeKeys(
  entityId: string,
  pairId: string,
  side: Side,
  tree: BookPricePageTree,
): Generator<Buffer> {
  for (const record of tree.nodeRecords()) {
    yield record.kind === 'branch'
      ? keyLiveBookBranch(entityId, pairId, side, record.path)
      : keyLiveBookLeaf(entityId, pairId, side, record.keyBytes);
  }
}

export function* projectStorageBookGraphKeys(
  entityId: string,
  pairId: string,
  book: BookState,
): Generator<Buffer> {
  yield* treeKeys(entityId, pairId, 0, book.bidPages);
  yield* treeKeys(entityId, pairId, 1, book.askPages);
}

/** One committed Book transition becomes only changed leaves and parent paths. */
export const projectStorageBookGraphChanges = (
  entityId: string,
  pairId: string,
  next: BookState,
  previous: BookState,
): StorageBookGraphChanges => {
  const puts: StorageBookGraphRow[] = [];
  const dels: Buffer[] = [];
  for (const [side, nextTree, previousTree] of [
    [0 as const, next.bidPages, previous.bidPages],
    [1 as const, next.askPages, previous.askPages],
  ] as const) {
    appendRadixTreeChanges<PersistentRadixNodeRecord<BookPricePageKey, BookPricePage>, BookPricePageTree>({
      puts,
      dels,
      nextTree,
      previousTree,
      encodePut: node => node.kind === 'branch'
        ? boundedRow(keyLiveBookBranch(entityId, pairId, side, node.path), branchValue(node))
        : boundedRow(keyLiveBookLeaf(entityId, pairId, side, node.keyBytes), node.value),
      encodeDelKey: ref => ref.kind === 'branch'
        ? keyLiveBookBranch(entityId, pairId, side, ref.path)
        : keyLiveBookLeaf(entityId, pairId, side, ref.keyBytes ?? (() => {
            throw new Error('STORAGE_BOOK_TREE_LEAF_KEY_MISSING');
          })()),
    });
  }
  return { puts, dels };
};

export const decodeStorageBookHeader = (value: unknown): StorageBookHeader => {
  const code = 'STORAGE_BOOK_HEADER_INVALID';
  if (!isRecord(value)) throw new Error(code);
  exactKeys(value, [
    'params', 'bidRootHash', 'bidLeafCount', 'askRootHash', 'askLeafCount', 'nextSeq',
    'tradeCount', 'tradeQtySum', 'lastTradePriceTicks', 'lastAcceptedUsdAskPriceTicks',
    'eventHash', 'commitmentHash',
  ], code);
  const params = value['params'];
  if (!isRecord(params)) throw new Error(`${code}_PARAMS`);
  exactKeys(params, ['bucketWidthTicks', 'maxOrders', 'stpPolicy'], `${code}_PARAMS`);
  const stpPolicy = params['stpPolicy'];
  if (stpPolicy !== 0 && stpPolicy !== 1) throw new Error(`${code}_STP_POLICY`);
  return {
    params: {
      bucketWidthTicks: bigintValue(params['bucketWidthTicks'], `${code}_BUCKET_WIDTH`),
      maxOrders: integer(params['maxOrders'], `${code}_MAX_ORDERS`),
      stpPolicy,
    },
    bidRootHash: hash(value['bidRootHash'], `${code}_BID_ROOT`),
    bidLeafCount: integer(value['bidLeafCount'], `${code}_BID_COUNT`),
    askRootHash: hash(value['askRootHash'], `${code}_ASK_ROOT`),
    askLeafCount: integer(value['askLeafCount'], `${code}_ASK_COUNT`),
    nextSeq: integer(value['nextSeq'], `${code}_NEXT_SEQ`),
    tradeCount: integer(value['tradeCount'], `${code}_TRADE_COUNT`),
    tradeQtySum: bigintValue(value['tradeQtySum'], `${code}_TRADE_QTY`),
    lastTradePriceTicks: bigintValue(value['lastTradePriceTicks'], `${code}_LAST_TRADE_PRICE`),
    lastAcceptedUsdAskPriceTicks: bigintValue(value['lastAcceptedUsdAskPriceTicks'], `${code}_LAST_USD_ASK`),
    eventHash: bigintValue(value['eventHash'], `${code}_EVENT_HASH`),
    commitmentHash: checksum(value['commitmentHash'], `${code}_COMMITMENT`),
  };
};

const collectLocators = (side: Side, tree: BookPricePageTree): BookOrderState[] => {
  const orders: BookOrderState[] = [];
  for (const [key, page] of tree) for (let slot = page.headSlot; slot < page.nextSlot; slot += 1) {
    const entry = page.slots[slot];
    if (entry) orders.push({ ...entry, side, priceTicks: key.priceTicks, pageSequence: key.pageSequence, pageSlot: slot });
  }
  return orders;
};

export const hydrateStorageBook = (
  header: StorageBookHeader,
  bidPages: BookPricePageTree,
  askPages: BookPricePageTree,
): BookState => {
  if (bidPages.rootHash() !== header.bidRootHash || bidPages.size !== header.bidLeafCount) {
    throw new Error('STORAGE_BOOK_BID_ROOT_MISMATCH');
  }
  if (askPages.rootHash() !== header.askRootHash || askPages.size !== header.askLeafCount) {
    throw new Error('STORAGE_BOOK_ASK_ROOT_MISMATCH');
  }
  const locators = [...collectLocators(0, bidPages), ...collectLocators(1, askPages)];
  const book: BookState = {
    params: header.params,
    orders: buildPersistentBookOrderMap(locators.map(order => [order.orderId, order] as const)),
    bidPages,
    askPages,
    nextSeq: header.nextSeq,
    tradeCount: header.tradeCount,
    tradeQtySum: header.tradeQtySum,
    lastTradePriceTicks: header.lastTradePriceTicks,
    lastAcceptedUsdAskPriceTicks: header.lastAcceptedUsdAskPriceTicks,
    eventHash: header.eventHash,
    commitmentHash: header.commitmentHash,
  };
  verifyAndWarmBookCommitment(book, 'STORAGE_BOOK_COMMITMENT');
  return book;
};

export const bookTreePrefixes = (entityId: string, pairId: string, side: Side) => ({
  branches: keyLiveBookTreePrefix(KEY_LIVE_BOOK_BRANCH, entityId, pairId, side),
  leaves: keyLiveBookTreePrefix(KEY_LIVE_BOOK_LEAF, entityId, pairId, side),
});

export const branchRecordFromStorage = (key: Buffer, value: unknown): PersistentRadixBranchRecord => {
  const parsed = parseLiveBookBranchKey(key);
  return decodeRadixBranchRecord(value, parsed.path, 'book');
};

export const leafRecordFromStorage = (key: Buffer, value: unknown): PersistentRadixNodeRecord<ReturnType<typeof decodeBookPricePageKey>, ReturnType<typeof decodeBookPricePage>> => {
  const parsed = parseLiveBookLeafKey(key);
  const pageKey = decodeBookPricePageKey(parsed.payload);
  return {
    kind: 'leaf',
    path: radixMerklePathSlots(encodeBookPricePageKey(pageKey), 16),
    key: pageKey,
    keyBytes: Uint8Array.from(parsed.payload),
    value: decodeBookPricePage(value),
  };
};
