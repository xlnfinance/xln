import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { prepareDom } from '../testing/dom';

const hub = `0x${'ab'.repeat(32)}`;

test('a receipt names the other side by its ID, short on screen and whole in the copy', async () => {
	prepareDom();
	const { PaymentReceiptView, receiptParty } = await import('./PaymentReceipt');
	const html = renderToStaticMarkup(<PaymentReceiptView receipt={{
		id: 'receipt-1', runtimeId: 'runtime', height: 7, name: 'HtlcFinalized', observedAt: 1, elapsedMs: null,
		data: { toEntity: hub, tokenId: 1, amount: '5', hashlock: '0x01' },
	}} />);
	expect(html).toMatch(/data-testid="receipt-party-id"><button[^>]*>0xababab…abab</);
	expect(receiptParty('Paid 5 USDC to', 'Shop', hub)).toEqual(['Paid 5 USDC to Shop', `Entity ID: ${hub}`]);
	expect(receiptParty('Paid 5 USDC to', '', '')).toEqual(['Paid 5 USDC to —']);
});
