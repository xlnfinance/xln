/** The money of accounts by what it is: the numbers beside the table. Every one is a sum of the core's own figures. */

import type { Delta } from '@xln/core/node/api/public/runtime-module';
import { accountParts } from '@xln/frontend/lib/network3d/model/accountParts';
import { deriveShown, type Replicas } from './crowd';
import { unlimited } from './money';

export type Sums = { reserves: bigint; collateral: bigint; owed: bigint; unused: bigint; held: bigint; debts: bigint; /** Limits nobody can reach, counted instead of added: a sum of them says nothing. */ endless: number };
const NOTHING: Sums = { reserves: 0n, collateral: 0n, owed: 0n, unused: 0n, held: 0n, debts: 0n, endless: 0 };

export const sumDeltas = (deltas: Iterable<readonly [number, Delta]>, into: Map<number, Sums> = new Map(), whole = false): Map<number, Sums> => {
	for (const [token, delta] of deltas) {
		const sums = { ...(into.get(token) ?? NOTHING) };
		const { left, right } = accountParts(deriveShown(delta, true), delta);
		for (const { kind, held, amount } of [...left, ...right]) {
			if (whole && kind === 'credit' && !held && unlimited(amount, token)) { sums.endless += 1; continue; }
			sums[kind === 'credit' ? 'unused' : kind] += amount;
			if (held) sums.held += amount;
		}
		into.set(token, sums);
	}
	return into;
};

export const reservesOf = (reserves: unknown): Array<[number, bigint]> =>
	(reserves instanceof Map ? [...reserves] : Object.entries((reserves ?? {}) as Record<string, unknown>))
		.map(([token, amount]): [number, bigint] => [Number(token), typeof amount === 'bigint' ? amount : 0n]).filter(([, amount]) => amount !== 0n);

export type Debt = { creditor: string; tokenId: number; remaining: bigint };
export const debtsOf = (state: unknown): Debt[] => ((state as { debts?: Debt[] } | null | undefined)?.debts ?? []).filter(({ remaining }) => remaining > 0n);

/** Every currency of the whole network. */
export const sumNetwork = (replicas: Replicas): Map<number, Sums> => {
	const sums = new Map<number, Sums>();
	const add = (token: number, part: 'reserves' | 'debts', amount: bigint): void => {
		const now = { ...(sums.get(token) ?? NOTHING) };
		now[part] += amount;
		sums.set(token, now);
	};
	for (const { state } of replicas.values()) {
		for (const [token, amount] of reservesOf(state?.reserves)) add(token, 'reserves', amount);
		for (const { tokenId, remaining } of debtsOf(state)) add(tokenId, 'debts', remaining);
		for (const account of state?.accounts?.values() ?? []) sumDeltas(account.state.deltas, sums, true);
	}
	return new Map([...sums].filter(([, parts]) => Object.values(parts).some(amount => amount > 0)).sort(([a], [b]) => a - b));
};
