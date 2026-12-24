import { expect, spyOn, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import type { Movement } from '../runtime/financial/movements';
import { context, done, owner, wallet } from '../tour/fixtures';

const g = globalThis as Record<string, unknown>;
g['__XLN_UI_DIAGNOSTICS__'] ??= false;
g['document'] ??= { querySelectorAll: () => [],
	documentElement: { dataset: {}, style: { setProperty: () => {}, removeProperty: () => {} } },
	head: { appendChild: () => {} },
	querySelector: () => null,
	createElement: () => ({ rel: '', href: '' }),
};
g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };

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
		expect(has('activity-receipt')).toBe(wide || Boolean(openedId));
		return done('history', context({ pathname: '/activity', dom: { has, value: () => '', text: () => '' } }));
	} finally {
		for (const spy of spies) spy.mockRestore();
		Object.assign(useApp.getInitialState(), { activeEntityId: null });
		if (before === undefined) delete g['window'];
		else g['window'] = before;
	}
}

test('the guide counts a receipt that the person opened, not the one a wide screen shows by itself', async () => {
	expect(await receiptFound(true)).toBe(false);
	expect(await receiptFound(true, 'older')).toBe(true);
	expect(await receiptFound(true, 'latest')).toBe(true);
	expect(await receiptFound(false)).toBe(false);
	expect(await receiptFound(false, 'latest')).toBe(true);
});
