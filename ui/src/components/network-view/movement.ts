/** What a step did, in one sentence: read off the balances before and after it, both derived by the core. */

import { deriveDelta } from '@xln/core/account/utils';
import { spokenAmount } from './money';
import type { Moment, Step } from './playback';

type Change = { left: string; right: string; token: number; toLeft: bigint; hold: bigint; limit: boolean; opened: boolean };
/** What one end of an account gained; negative when it paid. */
type Gain = { id: string; other: string; token: number; amount: bigint };
type Said = { title: string; subtitle: string };

const size = (amount: bigint): bigint => (amount < 0n ? -amount : amount);
const count = (many: number, one: string, more: string): string => `${many} ${many === 1 ? one : more}`;

const changesOf = (accounts: readonly string[], before: Moment | null, now: Moment): Change[] => {
	const at = (moment: Moment | null, id: string) => moment?.graph.accounts.find(({ accountId }) => accountId === id)?.selected.account.state.deltas;
	return accounts.flatMap(id => {
		const [left = '', right = ''] = id.split(':');
		const earlier = at(before, id);
		return [...(at(now, id) ?? [])].map(([token, delta]): Change => {
			const old = earlier?.get(token);
			return {
				left, right, token, toLeft: deriveDelta(delta, true).delta - (old ? deriveDelta(old, true).delta : 0n),
				hold: delta.leftHold + delta.rightHold - (old ? old.leftHold + old.rightHold : 0n),
				limit: delta.leftCreditLimit !== old?.leftCreditLimit || delta.rightCreditLimit !== old.rightCreditLimit, opened: !earlier,
			};
		});
	});
};

/** Every currency on its own: amounts of different money have no sum. */
const totals = (parts: ReadonlyArray<{ token: number; amount: bigint }>): string => {
	const sums = new Map<number, bigint>();
	for (const { token, amount } of parts) sums.set(token, (sums.get(token) ?? 0n) + size(amount));
	return [...sums].filter(([, sum]) => sum > 0n).sort(([a], [b]) => a - b).map(([token, sum]) => spokenAmount(sum, token)).join(', ');
};
const accountsIn = (changes: readonly Change[]): number => new Set(changes.map(({ left, right }) => `${left}:${right}`)).size;

/** One person or two, and everything they gained and paid in this step. */
const sayPeople = (gains: readonly Gain[], name: (id: string) => string, network: (id: string) => string): Said | null => {
	const [paid, got] = [gains.filter(({ amount }) => amount < 0n), gains.filter(({ amount }) => amount > 0n)];
	const [from, to] = [paid[0], got[0]];
	if (paid.length === 1 && got.length === 1 && from && to) {
		const [gave, received] = [spokenAmount(size(from.amount), from.token), spokenAmount(to.amount, to.token)];
		if (from.id === to.id) return { title: `${name(from.id)} swaps ${gave} for ${received}`, subtitle: `Both halves change in the account with ${name(from.other)} at once` };
		if (network(from.other) !== network(to.other) && name(from.id) === name(to.id)) return { title: `${name(from.id)} swaps ${gave} for ${received}`, subtitle: `Pays on ${network(from.other)}, receives on ${network(to.other)}: both halves happen, or neither` };
		if (from.token === to.token) return { title: `${name(from.id)} pays ${name(to.id)} ${received}`, subtitle: from.other === to.other ? `Through ${name(from.other)}; nothing goes on-chain` : 'Nothing goes on-chain' };
	}
	if (gains.length === 1) {
		const [{ id, other, token, amount }] = gains as [Gain];
		return { title: amount > 0n ? `${name(id)} receives ${spokenAmount(amount, token)}` : `${name(id)} pays ${spokenAmount(size(amount), token)}`, subtitle: `In the account with ${name(other)}` };
	}
	if (got.length > 0) return { title: `${count(new Set(got.map(({ id }) => id)).size, 'person receives', 'people receive')} money`, subtitle: `${totals(got)} in all; nothing goes on-chain` };
	if (paid.length > 0) return { title: `${count(new Set(paid.map(({ id }) => id)).size, 'person pays', 'people pay')}`, subtitle: `${totals(paid)} on the way` };
	return null;
};

const gainsOf = (changes: readonly Change[], people: ReadonlySet<string>): Gain[] => changes.filter(({ toLeft }) => toLeft !== 0n).flatMap(({ left, right, token, toLeft }): Gain[] => [
	...(people.has(left) ? [{ id: left, other: right, token, amount: toLeft }] : []), ...(people.has(right) ? [{ id: right, other: left, token, amount: -toLeft }] : []),
]);

/** What to write under a name: "+125,000 USDC". Only for money that went from one to another; a deposit is one's own money moved. */
export const notesOf = (step: Step, before: Moment | null, now: Moment, people: ReadonlySet<string>): Map<string, string> => {
	const notes = new Map<string, string>();
	if (step.news !== 'money' || !before) return notes;
	for (const { id, token, amount } of gainsOf(changesOf(step.moved, before, now), people)) {
		notes.set(id, [notes.get(id), `${amount > 0n ? '+' : '−'}${spokenAmount(size(amount), token)}`].filter(Boolean).join(' '));
	}
	return notes;
};

export const sayMovement = (step: Step, before: Moment | null, now: Moment, names: ReadonlyMap<string, string>, people: ReadonlySet<string>): Said | null => {
	if (step.accounts.length === 0 || step.news === 'dispute') return null;
	const name = (id: string): string => names.get(id) ?? id.slice(0, 8);
	/** An account lives where its hub does. */
	const network = (id: string): string => now.graph.nodes.find(({ entityId }) => entityId === id)?.selected.jurisdiction ?? '';
	const changes = changesOf(step.accounts, before, now);
	const moved = changes.filter(({ toLeft }) => toLeft !== 0n);
	const said = sayPeople(gainsOf(changes, people), name, network);
	if (said) return said;
	if (moved.length > 0) return { title: `${count(accountsIn(moved), 'balance changes', 'balances change')}`, subtitle: totals(moved.map(({ token, toLeft }) => ({ token, amount: toLeft }))) };
	const [first] = changes;
	const held = changes.filter(({ hold }) => hold > 0n);
	const between = (some: readonly Change[]): string => (some[0] && accountsIn(some) === 1 ? `between ${name(some[0].left)} and ${name(some[0].right)}` : `in ${accountsIn(some)} accounts`);
	if (held.length > 0) return { title: `Money is set aside ${between(held)}`, subtitle: `On hold: ${totals(held.map(({ token, hold }) => ({ token, amount: hold })))}` };
	if (changes.some(({ hold }) => hold < 0n)) return { title: 'Money set aside is free again', subtitle: totals(changes.filter(({ hold }) => hold < 0n).map(({ token, hold }) => ({ token, amount: hold }))) };
	const opened = changes.filter(({ opened: isNew }) => isNew);
	if (opened.length > 0) return { title: accountsIn(opened) === 1 ? `An account opens ${between(opened)}` : `${accountsIn(opened)} accounts open`, subtitle: '' };
	const limits = changes.filter(({ limit }) => limit);
	return first && limits.length > 0 ? { title: `New credit limit ${between(limits)}`, subtitle: '' } : null;
};
