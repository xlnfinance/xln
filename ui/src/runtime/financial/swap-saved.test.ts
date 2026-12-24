import { expect, spyOn, test } from 'bun:test';
import * as core from '@xln/core/runtime';
import { notifyRuntimeFrameCommitted } from '@xln/core/runtime/frame/notifications';
import type { RuntimeAdapter } from '@xln/core/node/api/runtime-adapter/types';
import type { RuntimeInput, XLNModule } from '@xln/core/node/api/public/runtime-module';
import type { SwapCommandPlan } from '@xln/core/runtime/swap-cmd/swap-command-plan';

const g = globalThis as Record<string, unknown>;
g['__XLN_UI_DIAGNOSTICS__'] ??= false;
g['document'] ??= { querySelectorAll: () => [],
	documentElement: { dataset: {}, style: { setProperty: () => {}, removeProperty: () => {} } },
	head: { appendChild: () => {} },
	querySelector: () => null,
	createElement: () => ({ rel: '', href: '' }),
};
g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };

const order = (offerId: string): RuntimeInput => ({
	runtimeTxs: [],
	entityInputs: [{
		entityId: `0x${'1'.repeat(64)}`,
		signerId: `0x${'3'.repeat(40)}`,
		entityTxs: [{
			type: 'placeSwapOffer',
			data: {
				counterpartyEntityId: `0x${'2'.repeat(64)}`, offerId, giveTokenId: 2, giveTokenDecimals: 18, giveAmount: 10_000_000n,
				wantTokenId: 1, wantTokenDecimals: 18, wantAmount: 25_000_000n, maxFee: 0n, minNetReceive: 25_000_000n,
			},
		}],
	}],
});

test('an order counts as placed when the frame that holds it is saved: a reload before that loses it', async () => {
	const host = await import('../adapter');
	const loader = await import('../xln-loader');
	const { submitSwapPlan } = await import('./swap');
	const env = core.createEmptyEnv(null);
	const adapter = {
		mode: 'embedded', commandReady: true, commandReadyReason: null, onChange: () => () => {},
		send: async (input: RuntimeInput) => {
			core.enqueueRuntimeInput(env, input);
			return { height: env.state.height };
		},
	} as unknown as RuntimeAdapter;
	const spies = [
		spyOn(host, 'getAdapter').mockReturnValue(adapter),
		spyOn(host, 'requireAdapter').mockReturnValue(adapter),
		spyOn(host, 'getEmbeddedEnv').mockReturnValue(env),
		spyOn(loader, 'getXLN').mockResolvedValue(core as unknown as XLNModule),
	];
	try {
		let placed = false;
		const plan = { mode: 'same', offerId: 'mine', runtimeInput: order('mine') } as unknown as SwapCommandPlan;
		const placing = submitSwapPlan(plan).then(() => { placed = true; });
		await Bun.sleep(60);
		expect(env.runtimeMempool.entityInputs).toHaveLength(1);
		expect(placed).toBe(false);
		notifyRuntimeFrameCommitted(env, order('another'));
		await Bun.sleep(60);
		expect(placed).toBe(false);
		notifyRuntimeFrameCommitted(env, env.runtimeMempool);
		await placing;
		expect(placed).toBe(true);
		expect(env.infrastructure?.runtimeFrameCommitCallbacks?.size).toBe(0);
	} finally {
		for (const spy of spies) spy.mockRestore();
	}
});
