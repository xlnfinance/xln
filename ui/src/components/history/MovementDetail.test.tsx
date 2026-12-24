import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { RuntimeActivityEvent } from '@xln/core/node/api/public/runtime-module';

const installBrowser = (): void => {
	const g = globalThis as Record<string, unknown>;
	g['__XLN_UI_DIAGNOSTICS__'] ??= false;
	g['document'] ??= {
		documentElement: { dataset: {}, style: { setProperty: () => {}, removeProperty: () => {} } },
		head: { appendChild: () => {} },
		querySelector: () => null,
		createElement: () => ({ rel: '', href: '' }),
	};
	g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
};

const me = `0x${'11'.repeat(32)}`;
const other = `0x${'22'.repeat(32)}`;
const event = (rawType: string, more: Partial<RuntimeActivityEvent>): RuntimeActivityEvent => ({
	id: rawType, height: 4, timestamp: 400, kind: 'onchain', type: 'j_event', source: 'runtime_log', direction: 'in', title: rawType, subtitle: '',
	status: 'committed', entityId: me, counterpartyId: other, tokenId: 1, amount: '9', txHash: '0xaa', rawType, ...more,
});

test('only the person whose transaction it was reads that the network fee was paid, and a sender is named only when known', async () => {
	installBrowser();
	const [{ MovementDetail }, { directTransferMovement }, { walletMovements }] = await Promise.all([
		import('./MovementDetail'), import('../../runtime/financial/direct-transfers'), import('../../runtime/financial/movement-projection'),
	]);
	const receipt = (movement: Parameters<typeof MovementDetail>[0]['movement'] | undefined): string => {
		if (!movement) throw new Error('MOVEMENT_MISSING');
		return renderToStaticMarkup(<MovementDetail movement={movement} names={new Map()} entityId={me} />);
	};
	const recorded = (...events: RuntimeActivityEvent[]) => receipt(walletMovements(events, me, [other]).find(row => !row.technical));
	const paid = 'Network fee, paid from your own address';
	expect(recorded(event('e2r', { source: 'runtime_input', type: 'j_batch', title: 'Deposited', status: 'queued' }))).toContain(paid);
	expect(receipt(directTransferMovement({
		txHash: '0xbb', rawTransaction: '0x', nonce: 0, entityId: me, signerId: '0x01', address: '0x02', tokenId: 1, amount: 5n, height: 4, timestamp: 400, state: 'confirmed',
	}))).toContain(paid);
	const account = recorded(event('AccountReceived', { title: 'Received in account' }), event('AccountSettled', {}));
	expect(account).not.toContain(paid);
	expect(account).toContain('<span class="k">With</span>');
	expect(recorded(event('ReserveReceived', { title: 'Received in reserve' }))).not.toContain(paid);
	const repaid = recorded(event('DebtEnforced', {}));
	expect(repaid).not.toContain(paid);
	expect(repaid).toContain('<span class="k">From</span>');
});
