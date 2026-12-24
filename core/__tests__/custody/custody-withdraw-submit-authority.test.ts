import { expect, test } from 'bun:test';
import { xlnWithdrawal } from '../../../custody/static/funds.js';

test('the reviewed token and visible amount override pasted invoice defaults', () => {
  const target = '0x' + 'ab'.repeat(32);
  const invoice = target + '?token=3&amount=121';
  const link = 'https://xln.finance/app#pay/' + encodeURIComponent(invoice);
  for (const destination of [invoice, link, target]) {
    expect(xlnWithdrawal(destination, '0.35', 1)).toEqual({
      targetEntityId: target,
      amount: '0.35',
      tokenId: 1,
    });
  }
  expect(() => xlnWithdrawal('invalid', '0.35', 1)).toThrow('Enter a valid xln invoice');
});
