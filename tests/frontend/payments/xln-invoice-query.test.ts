import { expect, test } from 'bun:test';
import { parseXlnInvoice } from '../../../frontend/src/lib/utils/xlnInvoice';

const entity = `0x${'ab'.repeat(32)}`;
const query = 'desc=Lunch?&amount=5&token=1';

for (const link of [`${entity}?${query}`, `@alice?${query}`, `xln://@alice?${query}`]) {
  test(`a raw question mark in the note keeps the amount and token: ${link.slice(0, 14)}`, () => {
    expect(parseXlnInvoice(link)).toMatchObject({ description: 'Lunch?', amount: '5', tokenId: 1 });
  });
}
