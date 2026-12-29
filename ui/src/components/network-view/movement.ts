/** What a step did, in one sentence: read off the balances before and after it, both derived by the core. */

import { deriveDelta } from '@xln/core/account/utils';
import { accountParts } from '@xln/frontend/lib/network3d/model/accountParts';
import type { RuntimeActivityEvent } from '@xln/core/node/api/public/runtime-module';
import type { Amounts } from './money';
import type { Moment, Step } from './playback';
import { reservesOf } from './sums';

type Change = { left: string; right: string; token: number; toLeft: bigint; hold: bigint; limit: boolean; /** The larger of the two limits now. */ upTo: bigint; /** Who may owe more than before. */ lentTo: ReadonlyArray<'left' | 'right'>; /** What each side owes without security now. */ owes: { left: bigint; right: bigint }; opened: boolean; added: boolean };
/** What one end of an account gained; negative when it paid. */
type Gain = { id: string; other: string; token: number; amount: bigint; /** What it owes the other without security after it. */ owes: bigint };
type Said = { title: string; subtitle: string };
/** `who`: the people the sentence counts or names. */
type SaidOf = Said & { who: readonly string[] };

const size = (amount: bigint): bigint => (amount < 0n ? -amount : amount);
const count = (many: number, one: string, more: string): string => `${many} ${many === 1 ? one : more}`;

const changesOf = (accounts: readonly string[], before: Moment | null, now: Moment): Change[] => {
	const at = (moment: Moment | null, id: string) => moment?.graph.accounts.find(({ accountId }) => accountId === id)?.selected.account.state.deltas;
	return accounts.flatMap(id => {
		const [left = '', right = ''] = id.split(':');
		const earlier = at(before, id);
		return [...(at(now, id) ?? [])].map(([token, delta]): Change => {
			const old = earlier?.get(token);
			const parts = accountParts(deriveDelta(delta, true), delta);
			const owed = (side: 'left' | 'right'): bigint => parts[side].filter(({ kind }) => kind === 'owed').reduce((sum, { amount }) => sum + amount, 0n);
			return {
				// What lies on one side as owed is what the other side owes it.
				owes: { left: owed('right'), right: owed('left') },
				lentTo: [...(delta.leftCreditLimit > (old?.leftCreditLimit ?? 0n) ? ['left' as const] : []), ...(delta.rightCreditLimit > (old?.rightCreditLimit ?? 0n) ? ['right' as const] : [])],
				left, right, token, toLeft: deriveDelta(delta, true).delta - (old ? deriveDelta(old, true).delta : 0n),
				hold: delta.leftHold + delta.rightHold - (old ? old.leftHold + old.rightHold : 0n),
				limit: delta.leftCreditLimit !== (old?.leftCreditLimit ?? 0n) || delta.rightCreditLimit !== (old?.rightCreditLimit ?? 0n), upTo: delta.leftCreditLimit > delta.rightCreditLimit ? delta.leftCreditLimit : delta.rightCreditLimit, opened: !earlier, added: !old,
			};
		});
	});
};

/** Every currency on its own: amounts of different money have no sum. */
const totals = ({ spokenAmount }: Amounts, parts: ReadonlyArray<{ token: number; amount: bigint }>): string => {
	const sums = new Map<number, bigint>();
	for (const { token, amount } of parts) sums.set(token, (sums.get(token) ?? 0n) + size(amount));
	return [...sums].filter(([, sum]) => sum > 0n).sort(([a], [b]) => a - b).map(([token, sum]) => spokenAmount(sum, token)).join(', ');
};
const accountsIn = (changes: readonly Change[]): number => new Set(changes.map(({ left, right }) => `${left}:${right}`)).size;

// Matching local token numbers alone cannot establish a payment or a shared total.
const separateAmounts = 'Token units are unconfirmed. See individual amounts in Figures.';

/** One person or two, and everything they gained and paid in this step. */
const sayPeople = (amounts: Amounts, gains: readonly Gain[], name: (id: string) => string, network: (id: string) => string): SaidOf | null => {
	const { spokenAmount } = amounts;
	const [paid, got] = [gains.filter(({ amount }) => amount < 0n), gains.filter(({ amount }) => amount > 0n)];
	const [from, to] = [paid[0], got[0]];
	const who = [...new Set((got.length > 0 && paid.length > 1 ? got : got.length > 1 ? got : gains).map(({ id }) => id))];
	if (paid.length === 1 && got.length === 1 && from && to) {
		const [gave, received] = [spokenAmount(size(from.amount), from.token), spokenAmount(to.amount, to.token)];
		// Whoever pays with what it does not have pays on credit, and the sentence says so.
		const onCredit = from.owes > 0n ? `On credit: it now owes ${name(from.other)} ${spokenAmount(from.owes, from.token)}. ` : '';
		if (from.id === to.id) return { who, title: `${name(from.id)} swaps ${gave} for ${received}`, subtitle: `${onCredit}Both halves change in the account with ${name(from.other)} at once` };
		if (network(from.other) !== network(to.other) && name(from.id) === name(to.id)) return { who, title: `${name(from.id)} swaps ${gave} for ${received}`, subtitle: `${onCredit}The other half is on ${network(to.other)}: both happen, or neither` };
		if (from.token === to.token) return { who, title: `${name(from.id)} pays ${name(to.id)} ${received}`, subtitle: from.other === to.other ? `Through ${name(from.other)}; nothing goes on-chain` : 'Nothing goes on-chain' };
	}
	if (gains.length === 1) {
		const [{ id, other, token, amount }] = gains as [Gain];
		return { who, title: amount > 0n ? `${name(id)} receives ${spokenAmount(amount, token)}` : `${name(id)} pays ${spokenAmount(size(amount), token)}`, subtitle: `In the account with ${name(other)}` };
	}
	if (got.length > 0) return { who, title: `${count(new Set(got.map(({ id }) => id)).size, 'person receives', 'people receive')} money`, subtitle: `${totals(amounts, got)} in all; nothing goes on-chain` };
	if (paid.length > 0) return { who, title: `${count(new Set(paid.map(({ id }) => id)).size, 'person pays', 'people pay')}`, subtitle: `${totals(amounts, paid)} on the way${new Set(paid.map(({ other }) => other)).size === 1 && from ? ` through ${name(from.other)}` : ''}` };
	return null;
};

const gainsOf = (changes: readonly Change[], people: ReadonlySet<string>): Gain[] => changes.filter(({ toLeft }) => toLeft !== 0n).flatMap(({ left, right, token, toLeft, owes }): Gain[] => [
	...(people.has(left) ? [{ id: left, other: right, token, amount: toLeft, owes: owes.left }] : []), ...(people.has(right) ? [{ id: right, other: left, token, amount: -toLeft, owes: owes.right }] : []),
]);

const reserveChanges = (step: Step, before: Moment | null, now: Moment): Array<{ id: string; token: number; amount: bigint }> => {
	const reserves = (moment: Moment | null): Map<string, Map<number, bigint>> => new Map([...(moment?.replicas.values() ?? [])].map(({ entityId, state }) => [String(entityId).toLowerCase(), new Map(reservesOf(state?.reserves))]));
	const [earlier, later] = [reserves(before), reserves(now)];
	return step.entities.flatMap(id => {
		const [old, own] = [earlier.get(id), later.get(id)];
		return [...new Set([...(old?.keys() ?? []), ...(own?.keys() ?? [])])].map(token => ({ id, token, amount: (own?.get(token) ?? 0n) - (old?.get(token) ?? 0n) }));
	}).filter(({ amount }) => amount !== 0n);
};

/** What to write under a name: "gets 125,000 USDC". Only for money that went from one to another; a deposit is one's own money moved. */
export const notesOf = (step: Step, before: Moment | null, now: Moment, people: ReadonlySet<string>): Map<string, string> => {
	const { spokenAmount } = now.amounts;
	const notes = new Map<string, string>();
	if (!before) return notes;
	// On-chain it is done; in an account it may still be on its way.
	const [gets, pays] = step.accounts.length === 0 ? ['received', 'paid'] : ['gets', 'pays'];
	const write = (id: string, token: number, amount: bigint): void => void notes.set(id, [notes.get(id), `${amount > 0n ? gets : pays} ${spokenAmount(size(amount), token)}`].filter(Boolean).join(', '));
	if (step.accounts.length === 0) for (const { id, token, amount } of reserveChanges(step, before, now)) write(id, token, amount);
	if (step.news !== 'money') return notes;
	for (const { id, token, amount } of gainsOf(changesOf(step.moved, before, now), people)) write(id, token, amount);
	return notes;
};

export type Focus = { accounts: ReadonlySet<string>; /** What it did to each of them, where the money in it does not show it. */ news: ReadonlyMap<string, string> };
/** The accounts a caption is about: those with the change that it names, not those that only signed along. */
export const focusOf = (step: Step, before: Moment | null, now: Moment): Focus => {
	const { tokenOf, unlimited, shortAmount } = now.amounts;
	const changes = step.news === 'dispute' ? [] : changesOf(step.accounts, before, now);
	const about = [
		({ toLeft }: Change) => toLeft !== 0n, ({ hold }: Change) => hold > 0n, ({ hold }: Change) => hold < 0n, ({ opened }: Change) => opened, ({ limit }: Change) => limit, ({ added }: Change) => added,
	].map(is => changes.filter(is)).find(some => some.length > 0) ?? [];
	const newsOf = (changed: readonly Change[]): string => {
		if (changed.some(({ toLeft, hold }) => toLeft !== 0n || hold > 0n)) return '';
		if (changed.some(({ hold }) => hold < 0n)) return `${totals(now.amounts, changed.map(({ token, hold }) => ({ token, amount: hold })))} free again`;
		if (changed.some(({ opened }) => opened)) return 'New account';
		const limits = changed.filter(({ limit }) => limit);
		if (limits.length === 0) return `Can hold ${changed.map(({ token }) => tokenOf(token).symbol).join(', ')}`;
		return limits.every(({ upTo, token }) => unlimited(upTo, token)) ? 'Credit without limit' : limits.length > 2 ? `New limits in ${limits.length} currencies` : `New limit: ${limits.map(({ upTo, token }) => shortAmount(upTo, token)).join(', ')}`;
	};
	const news = new Map<string, string>();
	for (const id of new Set(about.map(({ left, right }) => `${left}:${right}`))) { const words = newsOf(about.filter(({ left, right }) => `${left}:${right}` === id)); if (words) news.set(id, words); }
	return { accounts: new Set(about.map(({ left, right }) => `${left}:${right}`)), news };
};

const LENDING: Record<string, (who: string, amount: string) => Said> = {
	lending_fund: (who, amount) => ({ title: `${who} lends ${amount}`, subtitle: 'Into the pool of the bank, to earn interest' }),
	lending_disburse: (who, amount) => ({ title: `${who} takes a loan of ${amount}`, subtitle: 'From the pool into its account; it owes the pool as much, with interest' }),
	lending_repay: (who, amount) => ({ title: `${who} pays back ${amount}`, subtitle: 'Principal and interest, taken from its account' }),
	lending_close_payout: (who, amount) => ({ title: `${amount} is credited to ${who}`, subtitle: 'The loan it gave is repaid with interest, and the money is added to its balance at the bank' }),
};
const sayLending = ({ spokenAmount }: Amounts, gains: readonly Gain[], activity: readonly RuntimeActivityEvent[], name: (id: string) => string): Said | null => {
	const kind = activity.map(({ rawType }) => LENDING[rawType ?? '']).find(Boolean);
	const [only] = gains;
	return kind && only && gains.length === 1 ? kind(name(only.id), spokenAmount(size(only.amount), only.token)) : null;
};

/** Money that went from one reserve to another, came into one or left it: all of it on-chain. */
const sayReserves = (step: Step, before: Moment | null, now: Moment, name: (id: string) => string): Said | null => {
	const { amounts } = now;
	const { spokenAmount } = amounts;
	const changes = reserveChanges(step, before, now);
	const participants = new Set(changes.map(({ id }) => id)).size;
	if (participants > 1 && changes.some(({ token }) => !amounts.hasUnit(token))) {
		return { title: `${participants} reserves change`, subtitle: separateAmounts };
	}
	const [paid, got] = [changes.filter(({ amount }) => amount < 0n), changes.filter(({ amount }) => amount > 0n)];
	const [from, to] = [paid[0], got[0]];
	if (paid.length === 1 && got.length === 1 && from && to && from.token === to.token && size(from.amount) === to.amount) return { title: `${name(from.id)} pays ${name(to.id)} ${spokenAmount(to.amount, to.token)}`, subtitle: 'On-chain, from reserve to reserve' };
	const [only] = changes;
	if (only && changes.length === 1) return { title: `${name(only.id)} ${only.amount > 0n ? 'receives' : 'pays'} ${spokenAmount(size(only.amount), only.token)}`, subtitle: only.amount > 0n ? 'On-chain, into its reserve; it comes from outside this picture' : 'On-chain, out of its reserve' };
	if (got.length > 0 && paid.length === 0) return { title: `${count(new Set(got.map(({ id }) => id)).size, 'reserve grows', 'reserves grow')}`, subtitle: `On-chain: ${totals(amounts, got)}` };
	return changes.length > 0 ? { title: count(participants, 'reserve changes', 'reserves change'), subtitle: 'On-chain' } : null;
};

export const sayMovement = (step: Step, before: Moment | null, now: Moment, names: ReadonlyMap<string, string>, people: ReadonlySet<string>, activity: readonly RuntimeActivityEvent[], shown: (account: string) => string): SaidOf | null => {
	if (step.news === 'dispute') return null;
	const { spokenAmount, tokenOf, unlimited } = now.amounts;
	/** What is in brackets explains the name in the picture; a sentence does without. */
	const name = (id: string): string => names.get(id)?.replace(/ \([^)]*\)$/, '') ?? id.slice(0, 8);
	if (step.accounts.length === 0) { const reserves = sayReserves(step, before, now, name); return reserves && { ...reserves, who: [] }; }
	/** An account lives where its hub does. */
	const network = (id: string): string => now.graph.nodes.find(({ entityId }) => entityId === id)?.selected.jurisdiction ?? '';
	const changes = changesOf(step.accounts, before, now);
	const moved = changes.filter(({ toLeft }) => toLeft !== 0n);
	const affected = moved.length ? moved : changes.filter(({ hold }) => hold !== 0n);
	if (affected.some(({ token }) => !now.amounts.hasUnit(token)) && accountsIn(affected) > 1) {
		return { who: [], title: `${accountsIn(affected)} ${moved.length ? 'balances' : 'holds'} change`, subtitle: separateAmounts };
	}
	const gains = gainsOf(moved, people);
	const lent = sayLending(now.amounts, gains, activity, name);
	if (lent) return { ...lent, who: [] };
	const said = sayPeople(now.amounts, gains, name, network);
	if (said) return said;
	if (moved.length > 0) return { who: [], title: `${count(accountsIn(moved), 'balance changes', 'balances change')}`, subtitle: totals(now.amounts, moved.map(({ token, toLeft }) => ({ token, amount: toLeft }))) };
	const [first] = changes;
	const held = changes.filter(({ hold }) => hold > 0n);
	/** Two on one network: it is said once, after the second. */
	const onSame = (near: string, far: string): string => { const place = / on .+$/.exec(far)?.[0] ?? ''; return place && near.endsWith(place) ? near.slice(0, -place.length) : near; };
	const between = (some: readonly Change[]): string => {
		// Accounts drawn as one are named as one.
		const [only, ...others] = new Set(some.map(({ left, right }) => shown(`${left}:${right}`)));
		const [first = '', second = ''] = accountsIn(some) === 1 && some[0] ? [some[0].left, some[0].right] : only?.split(':') ?? [];
		return others.length === 0 ? `between ${onSame(name(first), name(second))} and ${name(second)}` : `in ${accountsIn(some)} accounts`;
	};
	/** Who lends to whom, where one account is meant. */
	const lending = (some: readonly Change[]): string | null => {
		const drawn = new Set(some.map(({ left, right }) => shown(`${left}:${right}`)));
		const ends = [...drawn][0]?.split(':') ?? [];
		/** Whoever is drawn in a group borrows and lends as that group. */
		const seen = (id: string, other: string): string => (ends.includes(id) ? id : ends.find(end => end !== other) ?? id);
		const to = new Set(some.flatMap(({ left, right, lentTo }) => lentTo.map(side => (side === 'left' ? seen(left, right) : seen(right, left)))));
		const [to1] = to;
		if (drawn.size !== 1 || to1 === undefined) return null;
		const from1 = ends.find(end => end !== to1) ?? '';
		/** "3 of 10 market makers", where not everybody of a group is meant. */
		const partOf = (id: string, said: string): { text: string; many: boolean } => {
			const [, kind = '', size = ''] = /^(.+) ×(\d+)/.exec(name(id)) ?? [];
			const acting = new Set(some.map(({ left, right }) => (seen(left, right) === id ? left : right))).size;
			return size && acting < Number(size) ? { text: `${acting} of ${size} ${kind.toLowerCase()}s${said.slice(`${kind} ×${size}`.length)}`, many: acting > 1 } : { text: said, many: size !== '' };
		};
		const [lender, borrower] = [partOf(from1, onSame(name(from1), name(to1))), partOf(to1, name(to1))];
		return to.size === 2 ? `${lender.text} and ${borrower.text} open credit to each other` : `${lender.text} ${lender.many ? 'open' : 'opens'} credit to ${borrower.text}`;
	};
	if (held.length > 0) return { who: [], title: `An amount is put on hold ${between(held)}`, subtitle: `${totals(now.amounts, held.map(({ token, hold }) => ({ token, amount: hold })))} more is on hold` };
	if (changes.some(({ hold }) => hold < 0n)) return { who: [], title: `A hold is released ${between(changes.filter(({ hold }) => hold < 0n))}`, subtitle: `${totals(now.amounts, changes.filter(({ hold }) => hold < 0n).map(({ token, hold }) => ({ token, amount: hold })))} can be used again` };
	const opened = changes.filter(({ opened: isNew }) => isNew);
	if (opened.length > 0) return { who: [], title: accountsIn(opened) === 1 ? `An account opens ${between(opened)}` : `${accountsIn(opened)} accounts open`, subtitle: opened.some(({ upTo }) => upTo > 0n) ? 'Both sides signed; there is credit in it, and no money yet' : 'Both sides signed; no money in it yet' };
	const limits = changes.filter(({ limit }) => limit);
	if (first && limits.length > 0) return { who: [], title: lending(limits) ?? `New credit limit ${between(limits)}`, subtitle: limits.every(({ upTo, token }) => unlimited(upTo, token)) ? 'Without security, and with no limit in practice' : `Up to ${[...new Set(limits.map(({ upTo, token }) => spokenAmount(upTo, token)))].slice(0, 3).join(', ')}${new Set(limits.map(({ upTo, token }) => spokenAmount(upTo, token))).size > 3 ? ` and ${new Set(limits.map(({ upTo, token }) => spokenAmount(upTo, token))).size - 3} more` : ''} without security${new Set(limits.map(({ left, right }) => `${left}:${right}`)).size > 1 ? ', in each account' : ''}` };
	const added = changes.filter(({ added: isNew }) => isNew);
	if (added.length > 0) return { who: [], title: `${accountsIn(added) === 1 ? 'The account' : 'Accounts'} ${between(added)} can hold ${[...new Set(added.map(({ token }) => tokenOf(token).symbol))].join(', ')}`, subtitle: 'Both sides signed; it is empty so far' };
	return first ? { who: [], title: `New terms are signed ${between(changes)}`, subtitle: 'No money moves' } : null;
};
