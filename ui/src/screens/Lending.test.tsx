import { afterAll, expect, spyOn, test } from 'bun:test';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';

const g = globalThis as Record<string, unknown>;
g['__XLN_UI_DIAGNOSTICS__'] ??= false;
g['document'] ??= { querySelectorAll: () => [],
	documentElement: { dataset: {}, style: { setProperty: () => {}, removeProperty: () => {} } },
	head: { appendChild: () => {} },
	querySelector: () => null,
	createElement: () => ({ rel: '', href: '' }),
};
g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };

const depositoryAddress = `0x${'dd'.repeat(20)}`;
const show = async (wallet: object, assets: object | null) => {
	const { useApp } = await import('../runtime/store');
	const views = await import('../runtime/views');
	const { Lending } = await import('./Lending');
	const fixtures = await import('../tour/fixtures');
	const core = { config: { jurisdiction: { depositoryAddress, chainId: 31337 }, validators: ['signer'] } };
	const own = { ...fixtures.wallet({ accounts: [fixtures.account({ label: 'H1' })] }), frame: { activeEntity: { core } }, ...wallet };
	const spy = spyOn(views, 'useWallet').mockReturnValue(own as unknown as ReturnType<typeof views.useWallet>);
	// Static markup reads the initial store state.
	Object.assign(useApp.getInitialState(), assets
		? { externalWallet: assets, tokenCatalog: [{ tokenId: 1, symbol: 'USDC', name: 'Dollar', decimals: asTokenDecimals(6) }] }
		: { externalWallet: null, tokenCatalog: [] });
	try {
		return renderToStaticMarkup(<MemoryRouter><Lending /></MemoryRouter>).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
	} finally {
		spy.mockRestore();
	}
};
afterAll(async () => {
	const { useApp } = await import('../runtime/store');
	Object.assign(useApp.getInitialState(), { externalWallet: null, tokenCatalog: [] });
});

test('lending waits for the names of the assets instead of printing token numbers and raw units', async () => {
	const reading = await show({}, null);
	expect(reading).not.toMatch(/Token #|base units/);
	expect(reading).toContain('Reading the currencies of the network…');
	const known = await show({}, { depository: depositoryAddress, chainId: 31337 });
	expect(known).toContain('Amount to lend');
	expect(known).toContain('USDC');
	expect(known).not.toContain('Reading the currencies of the network…');
	// Nothing reads assets for a wallet that only watches, so it must not wait for them.
	expect(await show({ signerId: '' }, null)).toContain('Amount to lend');
});
