import { afterAll, expect, spyOn, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { owner, wallet } from '../tour/fixtures';

const g = globalThis as Record<string, unknown>;
g['__XLN_UI_DIAGNOSTICS__'] ??= false;
g['document'] ??= {
	documentElement: { dataset: {}, style: { setProperty: () => {}, removeProperty: () => {} } },
	head: { appendChild: () => {} },
	querySelector: () => null,
	createElement: () => ({ rel: '', href: '' }),
};
(g['document'] as { querySelectorAll?: unknown }).querySelectorAll ??= () => [];
g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };

const { useApp } = await import('../runtime/store');
const { useTour } = await import('../tour/progress');
const views = await import('../runtime/views');
const { Tour } = await import('./Tour');

/** Static markup reads the initial state of the stores. */
const guide = (openingFirstHub: string[]): string => {
	Object.assign(useApp.getInitialState(), { openingFirstHub });
	Object.assign(useTour.getInitialState(), { active: true });
	const spy = spyOn(views, 'useWallet').mockReturnValue(wallet());
	try {
		return renderToStaticMarkup(<MemoryRouter><Tour /></MemoryRouter>);
	} finally {
		spy.mockRestore();
	}
};
afterAll(() => {
	Object.assign(useApp.getInitialState(), { openingFirstHub: [] });
	Object.assign(useTour.getInitialState(), { active: false });
});

test('the guide waits for the hub that is being connected instead of asking for a second one', () => {
	const connecting = guide([owner]);
	expect(connecting).not.toContain('Press Connect another account');
	expect(connecting).toContain('data-target=""');
	expect(connecting).toContain('Your account with the hub is being opened.');
	// Without a hub on the way the person has to open an account.
	expect(guide([])).toContain('Press Connect another account');
});
