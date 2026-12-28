import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { directPaymentReceipts } from '@xln/core/node/api/runtime-adapter/read/direct-payment-receipts';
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

test('equal direct credits in one frame keep distinct payment IDs on screen and in the copy', async () => {
	prepareDom();
	const { PaymentReceiptView, receiptReference } = await import('./PaymentReceipt');
	const owner = `0x${'cd'.repeat(32)}`;
	const frame = `0x${'12'.repeat(32)}`;
	const payment = { type: 'direct_payment', data: {
		fromEntityId: hub, toEntityId: owner, route: [owner], deliveryMode: 'direct', amount: 5n, tokenId: 1,
	} };
	const rows = directPaymentReceipts({
		message: 'AccountFrameReceived', id: 1, level: 'info', category: 'system', timestamp: 1234,
		data: { entityId: owner, counterpartyId: hub, accountFrameHash: frame, accountTxs: [payment, payment] },
	});
	expect(rows).toHaveLength(2);
	for (const [index, row] of rows.entries()) {
		const receipt = {
			id: `receipt-${index}`, runtimeId: 'runtime', height: 7, name: 'DirectPaymentReceived' as const,
			observedAt: 1, elapsedMs: null, data: row.data ?? {},
		};
		const id = `${frame}:${index}`;
		expect(receiptReference(receipt)).toEqual({ hash: '', proof: id, copyLine: `Payment ID: ${id}` });
		const html = renderToStaticMarkup(<PaymentReceiptView receipt={receipt} />);
		expect(html).toContain(`${id} · tap to copy`);
		expect(html).toContain(`…12:${index}</button>`);
	}
	expect(receiptReference({ name: 'DirectPaymentReceived', data: { paymentId: 'missing-index' } }).proof).toBe('');
	expect(receiptReference({ name: 'HtlcReceived', data: { hashlock: frame, paymentId: `${frame}:0` } }).proof).toBe(frame);
});
