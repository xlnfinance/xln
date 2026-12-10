import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deriveSameOrderbookPriceBandBounds,
  resolveOrderbookPriceReference,
} from '../../../core/books/swap/price-band';

test('deriveSameOrderbookPriceBandBounds rejects non-bigint and non-positive anchors', () => {
  assert.throws(() => deriveSameOrderbookPriceBandBounds(0n), /ORDERBOOK_PRICE_BAND_ANCHOR_INVALID/);
  assert.throws(() => deriveSameOrderbookPriceBandBounds(-10n), /ORDERBOOK_PRICE_BAND_ANCHOR_INVALID/);
  assert.throws(
    () => deriveSameOrderbookPriceBandBounds(100 as unknown as bigint),
    /ORDERBOOK_PRICE_BAND_ANCHOR_INVALID/,
  );
  assert.throws(
    () => deriveSameOrderbookPriceBandBounds('100' as unknown as bigint),
    /ORDERBOOK_PRICE_BAND_ANCHOR_INVALID/,
  );
});

test('resolveOrderbookPriceReference rejects non-bigint, non-positive, or crossed quotes', () => {
  assert.throws(() => resolveOrderbookPriceReference(0n, 100n), /ORDERBOOK_PRICE_REFERENCE_BID_INVALID/);
  assert.throws(() => resolveOrderbookPriceReference(-5n, null), /ORDERBOOK_PRICE_REFERENCE_BID_INVALID/);
  assert.throws(
    () => resolveOrderbookPriceReference(100 as unknown as bigint, null),
    /ORDERBOOK_PRICE_REFERENCE_BID_INVALID/,
  );
  assert.throws(() => resolveOrderbookPriceReference(null, 0n), /ORDERBOOK_PRICE_REFERENCE_ASK_INVALID/);
  assert.throws(
    () => resolveOrderbookPriceReference(null, '100' as unknown as bigint),
    /ORDERBOOK_PRICE_REFERENCE_ASK_INVALID/,
  );
  assert.throws(() => resolveOrderbookPriceReference(200n, 100n), /ORDERBOOK_PRICE_REFERENCE_CROSSED/);
});

test('valid orderbook price references and band bounds succeed', () => {
  assert.deepEqual(resolveOrderbookPriceReference(null, null), { anchor: null, label: 'unanchored' });
  assert.deepEqual(resolveOrderbookPriceReference(100n, null), { anchor: 100n, label: 'bestBid' });
  assert.deepEqual(resolveOrderbookPriceReference(null, 120n), { anchor: 120n, label: 'bestAsk' });
  assert.deepEqual(resolveOrderbookPriceReference(100n, 120n), { anchor: 110n, label: 'midpoint' });
  const bounds = deriveSameOrderbookPriceBandBounds(10_000n);
  assert.ok(bounds.minAllowed < 10_000n && bounds.maxAllowed > 10_000n);
});
