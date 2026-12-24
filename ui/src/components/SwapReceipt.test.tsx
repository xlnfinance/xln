import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { isSwapReceipt, swapReceiptView, type SwapReceiptEvent } from '../runtime/financial/swap-receipt-view';
import { prepareDom } from '../testing/dom';

const hub = `0x${'ab'.repeat(32)}`;
const meta = (symbol: string, decimals: number) => ({ symbol, name: symbol, decimals: asTokenDecimals(decimals), color: '' });
const [usdc, weth] = [meta('USDC', 6), meta('WETH', 18)];
const fill = (data: Record<string, unknown>): SwapReceiptEvent => ({
	runtimeId: 'runtime', height: 9, name: 'SwapFilled',
	data: {
		entityId: 'me', makerEntityId: 'me', counterpartyId: hub, offerId: 'swap-1', giveTokenId: 1, wantTokenId: 2,
		giveAmount: '25000000', wantAmount: '10000000000000000', feeAmount: '10000000000000', remainingGiveAmount: '0', closed: true, ...data,
	},
});
const rows = (event: SwapReceiptEvent) => Object.fromEntries(swapReceiptView(event, usdc, weth).rows);

test('the receipt of a trade says what was given, got and paid, and what still waits', () => {
	expect(swapReceiptView(fill({}), usdc, weth)).toMatchObject({ title: 'Swapped', got: '0.00999 WETH', gave: '25.00 USDC', orderId: 'swap-1', counterpartyId: hub });
	expect(rows(fill({}))).toEqual({ 'You gave': '25.00 USDC', 'You got': '0.00999 WETH', Price: '2,500.0000 USDC for 1 WETH', Fee: '0.00001 WETH' });
	const partial = fill({ remainingGiveAmount: '5000000', closed: false });
	expect(swapReceiptView(partial, usdc, weth).title).toBe('Swapped in part');
	expect(rows(partial)['Still waits in the order']).toBe('5.00 USDC');
	expect(rows(fill({ remainingGiveAmount: '5000000' }))['Not swapped, free again']).toBe('5.00 USDC');
	expect(rows(fill({ feeAmount: '0' }))['Fee']).toBe('Free');
});

test('a swap across networks has a receipt only when it traded, and its fee is never invented', () => {
	const cross = (targetAmount: string) => ({
		runtimeId: 'runtime', height: 9, name: 'CrossSwapClosed' as const,
		data: {
			orderId: 'x1', counterpartyId: hub, sourceTokenId: 1, sourceAmount: '25000000', targetTokenId: 2, targetAmount,
			sourceJurisdiction: `stack:1:0x${'11'.repeat(20)}`, targetJurisdiction: `stack:2:0x${'22'.repeat(20)}`,
		},
	});
	const traded = cross('10000000000000000');
	if (!isSwapReceipt(traded)) throw new Error('RECEIPT_MISSING');
	expect(rows(traded)).toMatchObject({ 'You got': '0.01 WETH', Fee: 'Not recorded' });
	expect(rows(traded)['Price']).toMatch(/^(2,500\.0000 USDC for 1 WETH|0\.0004 WETH for 1 USDC)$/);
	expect(isSwapReceipt(cross('0'))).toBe(false);
	expect(isSwapReceipt({ ...fill({}), name: 'SwapClosed' })).toBe(false);
});

test('the sheet names the hub by its ID and leads to the order in Activity', async () => {
	prepareDom();
	const { SwapReceipt } = await import('./SwapReceipt');
	const html = renderToStaticMarkup(<MemoryRouter><SwapReceipt receipt={fill({})} /></MemoryRouter>);
	expect(html).toContain('data-testid="swap-receipt"');
	expect(html).toMatch(/>0xababab…abab</);
	expect(html).toContain('href="/activity?q=swap-1"');
});
