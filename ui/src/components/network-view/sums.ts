/** The money of accounts by what it is: the numbers beside the table. Every one is a sum of the core's own figures. */

import type { Delta } from '@xln/core/node/api/public/runtime-module';
import type { MergedRuntimeGraphAccount } from '@xln/frontend/lib/network3d/runtimeGraphProjection';
import { accountParts } from '@xln/frontend/lib/network3d/model/accountParts';
import { deriveShown, type Replicas } from './crowd';
import type { Amounts } from './money';

export type Sums = { reserves: bigint; collateral: bigint; owed: bigint; unused: bigint; held: bigint; debts: bigint; /** Limits nobody can reach, counted instead of added: a sum of them says nothing. */ endless: number };
const NOTHING: Sums = { reserves: 0n, collateral: 0n, owed: 0n, unused: 0n, held: 0n, debts: 0n, endless: 0 };

export type Figure = { token: number; source: string; sums: Sums };

/** Only a confirmed unit can be shared. Keep other values with their participant or account. */
function figures(amounts: Amounts) {
	const rows = new Map<string, Figure>();
	const balance = (id: string, token: number): Sums => {
		const source = amounts.hasUnit(token) ? '' : id;
		const key = `${token}:${source}`;
		const existing = rows.get(key);
		if (existing) return existing.sums;
		const sums = { ...NOTHING };
		rows.set(key, { token, source, sums });
		return sums;
	};
	const addDeltas = (id: string, deltas: Iterable<readonly [number, Delta]>, network: boolean): void => {
		for (const [token, delta] of deltas) {
			const sums = balance(id, token);
			const { left, right } = accountParts(deriveShown(delta, true), delta);
			for (const { kind, held, amount } of [...left, ...right]) {
				if (network && kind === 'credit' && !held && amounts.unlimited(amount, token)) { sums.endless += 1; continue; }
				sums[kind === 'credit' ? 'unused' : kind] += amount;
				if (held) sums.held += amount;
			}
		}
	};
	const list = (): Figure[] => [...rows.values()]
		.filter(({ sums }) => Object.values(sums).some(amount => amount > 0))
		.sort((a, b) => a.token - b.token);
	return { balance, addDeltas, list };
}

export function sumAccounts(accounts: readonly MergedRuntimeGraphAccount[], amounts: Amounts): Figure[] {
	const rows = figures(amounts);
	for (const { accountId, selected } of accounts) rows.addDeltas(accountId, selected.account.state.deltas, false);
	return rows.list();
}

export const reservesOf = (reserves: unknown): Array<[number, bigint]> =>
	(reserves instanceof Map ? [...reserves] : Object.entries((reserves ?? {}) as Record<string, unknown>))
		.map(([token, amount]): [number, bigint] => [Number(token), typeof amount === 'bigint' ? amount : 0n]).filter(([, amount]) => amount !== 0n);

export type Debt = { creditor: string; tokenId: number; remaining: bigint; queueIndex?: number };
export const debtsOf = (state: unknown): Debt[] => ((state as { debts?: Debt[] } | null | undefined)?.debts ?? []).filter(({ remaining }) => remaining > 0n);

export type AggregatedDebtEdge = {
	debtorId: string;
	creditorId: string;
	tokenId: number;
	remaining: bigint;
	firstQueueIndex: number;
};

/** Local pure copy of `collectGraphDebtEdges` from `graph3d-debts.ts` so `network-view` never imports `three`. */
export const collectGraphDebtEdges = (
	replicas: ReadonlyMap<string, { entityId?: string; state?: unknown }>,
): AggregatedDebtEdge[] => {
	const byKey = new Map<string, AggregatedDebtEdge>();
	for (const [replicaKey, replica] of replicas.entries()) {
		const debtorId = String(replica.entityId || replicaKey.split(':')[0] || '').trim().toLowerCase();
		if (!debtorId) continue;
		for (const debt of debtsOf(replica.state)) {
			const creditor = debt.creditor.trim().toLowerCase();
			if (!creditor || debt.tokenId <= 0) continue;
			const key = `${debtorId}:${creditor}:${debt.tokenId}`;
			const qIdx = Number.isFinite(debt.queueIndex) ? Number(debt.queueIndex) : 0;
			const existing = byKey.get(key);
			if (existing) {
				existing.remaining += debt.remaining;
				existing.firstQueueIndex = Math.min(existing.firstQueueIndex, qIdx);
			} else {
				byKey.set(key, { debtorId, creditorId: creditor, tokenId: debt.tokenId, remaining: debt.remaining, firstQueueIndex: qIdx });
			}
		}
	}
	return [...byKey.values()].sort((a, b) => a.firstQueueIndex - b.firstQueueIndex || a.tokenId - b.tokenId);
};

/** Every currency of the whole network. */
export function sumNetwork(replicas: Replicas, amounts: Amounts): Figure[] {
	const rows = figures(amounts);
	for (const [key, { entityId, state }] of replicas) {
		const id = entityId || key;
		for (const [token, amount] of reservesOf(state?.reserves)) rows.balance(id, token).reserves += amount;
		for (const { tokenId, remaining } of debtsOf(state)) rows.balance(id, tokenId).debts += remaining;
		for (const account of state?.accounts?.values() ?? []) rows.addDeltas(id, account.state.deltas, true);
	}
	return rows.list();
}
