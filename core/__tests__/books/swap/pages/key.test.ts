import { describe, expect, test } from 'bun:test';
import {
  decodeBookPricePageKey,
  encodeBookPricePageKey,
  encodeBookPricePrefix,
} from '../../../../books/swap/pages/key';

describe('book price page key codec', () => {
  test('round-trips valid priceTicks and pageSequence', () => {
    const encoded = encodeBookPricePageKey({ priceTicks: 123456n, pageSequence: 7 });
    expect(decodeBookPricePageKey(encoded)).toEqual({ priceTicks: 123456n, pageSequence: 7 });
  });

  test('rejects non-bigint priceTicks, invalid key/pageSequence, and non-Uint8Array buffers', () => {
    expect(() => encodeBookPricePrefix(100 as unknown as bigint)).toThrow(/BOOK_PAGE_PRICE_INVALID/);
    expect(() => encodeBookPricePageKey(null as unknown as { priceTicks: bigint; pageSequence: number })).toThrow(
      'BOOK_PAGE_KEY_INVALID',
    );
    expect(() => encodeBookPricePageKey({ priceTicks: 10n, pageSequence: Symbol('s') as unknown as number })).toThrow(
      /BOOK_PAGE_SEQUENCE_INVALID/,
    );
    expect(() => decodeBookPricePageKey([1, 1, 0, 0] as unknown as Uint8Array)).toThrow(
      'BOOK_PAGE_KEY_BYTES_INVALID',
    );
  });
});
