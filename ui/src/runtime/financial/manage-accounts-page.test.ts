import { expect, test } from 'bun:test';
import { createEmptyEnv } from '@xln/core/runtime';
import { resolveRuntimeAdapterRead } from '@xln/core/node/api/runtime-adapter/resolve';
import {
	addReplica, addr, entity, makeAccount, makeJurisdiction, makeState, openWritableEntityAccounts, putTestAccountDelta,
} from '../../../../core/__tests__/helpers/cross-j';
import { VIEW_FRAME_QUERY, type WalletAccountPage } from '../views';
import { accountPageQuery, replaceAccountPage } from './manage-accounts';

test('the 51st Account updates across committed views and leaves its page when removed', async () => {
	const env = createEmptyEnv('accounts-directory-51');
	env.state.height = 1;
	const owner = entity('01');
	const signer = addr('42');
	const state = makeState(owner, signer, makeJurisdiction('Ethereum', 31_337, 'dd', 'ee'));
	const accountId = (index: number) => entity(index.toString(16).padStart(2, '0'));
	for (let index = 2; index <= 52; index++) {
		const peer = accountId(index);
		openWritableEntityAccounts(state).set(peer, makeAccount(owner, peer));
	}
	addReplica(env, state, signer);
	const path = `entity/${owner}/accounts`;
	const read = (page: number) => resolveRuntimeAdapterRead<WalletAccountPage>({ env }, path, accountPageQuery(page));
	const base = await resolveRuntimeAdapterRead<WalletAccountPage>({ env }, path, VIEW_FRAME_QUERY);
	expect(base.items).toHaveLength(50);
	expect(base.totalItems).toBe(51);
	expect(base.nextCursor).toBe(accountId(51));

	const last = accountId(52);
	const before = await read(1);
	const loaded = replaceAccountPage(new Map(), 1, before);
	expect(loaded.get(1)?.items[0]?.state.rightEntity).toBe(last);
	expect(loaded.get(1)?.items[0]?.state.deltas.get(1)?.offdelta).toBe(0n);
	expect(replaceAccountPage(loaded, 1, before)).toBe(loaded);

	const updated = makeAccount(owner, last);
	const delta = updated.state.deltas.get(1);
	if (!delta) throw new Error('Missing initial Account delta');
	putTestAccountDelta(updated, { ...delta, offdelta: 27n });
	updated.currentFrame.height = 1;
	updated.currentHeight = 1;
	openWritableEntityAccounts(state).set(last, updated);
	env.state.height++;
	const refreshed = replaceAccountPage(loaded, 1, await read(1));
	expect(refreshed.size).toBe(1);
	expect(refreshed.get(1)?.items[0]?.currentFrame.height).toBe(1);
	expect(refreshed.get(1)?.items[0]?.state.deltas.get(1)?.offdelta).toBe(27n);
	expect(before.items[0]?.state.deltas.get(1)?.offdelta).toBe(0n);
	const exact = await resolveRuntimeAdapterRead<WalletAccountPage>({ env }, path, { accountId: last, accountsLimit: 1 });
	expect(exact.items[0]?.state.deltas.get(1)?.offdelta).toBe(27n);

	openWritableEntityAccounts(state).delete(last);
	env.state.height++;
	expect(replaceAccountPage(refreshed, 1, await read(1)).get(1)?.items).toEqual([]);
	expect(replaceAccountPage(refreshed, 1, null).size).toBe(0);
});
