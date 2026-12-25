import { expect, spyOn, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import type { Movement } from '../runtime/financial/movements';
import { prepareDom } from '../testing/dom';
import { context, done, owner, wallet } from '../tour/fixtures';

const g = globalThis as Record<string, unknown>;
prepareDom();

const movement = (id: string): Movement => ({
	id, kind: 'payment', title: 'Payment', state: 'settled', tone: 'settled', direction: 'out', technical: false,
	events: [], note: '', detail: '', amount: null, tokenId: null, timestamp: 1, height: 1,
}) as unknown as Movement;

/** Whether the guide counts its fifth step as done on this screen. */
async function receiptFound(wide: boolean, openedId?: string): Promise<boolean> {
	const { useApp } = await import('../runtime/store');
	const views = await import('../runtime/views');
	const movements = await import('../runtime/financial/movements');
	const { ActivityScreen } = await import('./Activity');
	const before = g['window'];
	g['window'] = { matchMedia: () => ({ matches: wide }) };
	Object.assign(useApp.getInitialState(), { activeEntityId: owner });
	const spies = [
		spyOn(views, 'useWallet').mockReturnValue(wallet()),
		spyOn(movements, 'useMovements').mockReturnValue({
			movements: [movement('latest'), movement('older')], loading: false, error: null, refresh: () => {},
			nextBeforeHeight: null, unavailableThroughHeight: 0, partial: false,
		}),
	];
	try {
		const html = renderToStaticMarkup(
			<MemoryRouter initialEntries={[{ pathname: '/activity', state: openedId ? { movementId: openedId } : null }]}><ActivityScreen /></MemoryRouter>);
		const has = (id: string): boolean => html.includes(`data-testid="${id}"`);
		expect(has('activity-receipt')).toBe(Boolean(openedId));
		return done('history', context({ pathname: '/activity', dom: { has, value: () => '', text: () => '' } }));
	} finally {
		for (const spy of spies) spy.mockRestore();
		Object.assign(useApp.getInitialState(), { activeEntityId: null });
		if (before === undefined) delete g['window'];
		else g['window'] = before;
	}
}

test('a receipt is on the screen only when the person opened it, and then the guide counts it', async () => {
	expect(await receiptFound(true)).toBe(false);
	expect(await receiptFound(true, 'older')).toBe(true);
	expect(await receiptFound(true, 'latest')).toBe(true);
	expect(await receiptFound(false)).toBe(false);
	expect(await receiptFound(false, 'latest')).toBe(true);
});

test('the on-chain history stands beside the movements, and on a phone a switch leads to it', async () => {
	const { useApp } = await import('../runtime/store');
	const views = await import('../runtime/views');
	const movements = await import('../runtime/financial/movements');
	const { ActivityScreen } = await import('./Activity');
	const processed = {
		...movement('processed'), kind: 'onchain', technical: true, txHash: `0x${'ab'.repeat(32)}`, counterpartyId: null,
		events: [{ rawType: 'HankoBatchProcessed', subtitle: 'system/info, J#77', status: 'recorded' }],
	} as unknown as Movement;
	const before = g['window'];
	Object.assign(useApp.getInitialState(), { activeEntityId: owner });
	const spies = [
		spyOn(views, 'useWallet').mockReturnValue(wallet()),
		spyOn(movements, 'useMovements').mockReturnValue({
			movements: [movement('latest'), processed], loading: false, error: null, refresh: () => {},
			nextBeforeHeight: null, unavailableThroughHeight: 0, partial: false,
		}),
	];
	const html = (wide: boolean): string => {
		g['window'] = { matchMedia: () => ({ matches: wide }) };
		return renderToStaticMarkup(<MemoryRouter initialEntries={['/activity']}><ActivityScreen /></MemoryRouter>);
	};
	try {
		const wide = html(true);
		expect(wide.match(/data-testid="activity-row"/g)).toHaveLength(1);
		expect(wide.match(/data-testid="onchain-row"/g)).toHaveLength(1);
		expect(wide).toContain('Testnet · block 77');
		expect(wide).not.toContain('activity-side-chain');
		const phone = html(false);
		expect(phone).toContain('activity-side-chain');
		expect(phone).not.toContain('onchain-row');
	} finally {
		for (const spy of spies) spy.mockRestore();
		Object.assign(useApp.getInitialState(), { activeEntityId: null });
		if (before === undefined) delete g['window'];
		else g['window'] = before;
	}
});
