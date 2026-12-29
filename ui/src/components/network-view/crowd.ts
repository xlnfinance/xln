/**
 * A picture holds a few dozen participants, a network thousands. Those with the same neighbours
 * on the same network play the same part, so the busiest of them stand apart and the rest become
 * one pile. The pile's account is the plain sum of its members' accounts, part by part: what one
 * member owes is never set off against what another one is owed.
 */

import type { Delta } from '@xln/core/node/api/public/runtime-module';
import { createDefaultDelta } from '@xln/core/account/state/delta';
import { deriveDelta } from '@xln/core/account/utils';
import type { MergedRuntimeGraph } from '@xln/frontend/lib/network3d/runtimeGraphProjection';
import type { GraphReplicaLike } from '@xln/frontend/lib/view/panels/graph3d/graph3d-helpers';
import { must } from './must';

export type Replicas = ReadonlyMap<string, GraphReplicaLike>;
export type Member = { id: string; name: string; hub: boolean; network: string; peers: string[] };
export type Pile = { id: string; members: string[]; peers: string[]; network: string };
export type Crowd = { alone: Member[]; piles: Pile[] };

/** On a crowded table: so many people of one hub stand apart, fewer on a phone; makers with several accounts each are one pile. */
const MOST_ALONE = { one: 16, onPhone: 7, several: 1 } as const;
export const CROWDED = 12;

export const membersOf = (graph: MergedRuntimeGraph): Member[] => {
	const peers = new Map<string, Set<string>>();
	const network = new Map(graph.nodes.map(({ entityId, selected }) => [entityId, selected.jurisdiction]));
	for (const { selected: { leftEntityId, rightEntityId } } of graph.accounts) {
		for (const [own, other] of [[leftEntityId, rightEntityId], [rightEntityId, leftEntityId]] as const) {
			peers.set(own, (peers.get(own) ?? new Set()).add(other));
			// A participant whose own Runtime is not in the recording is known by its account alone.
			if (!network.has(own)) network.set(own, network.get(other) ?? '');
		}
	}
	const known = new Map(graph.nodes.map(({ entityId, selected }) => [entityId, selected]));
	// An account lives on one network: whoever opened it with a hub there belongs there, wherever it was registered.
	for (const [id, others] of peers) {
		const places = new Set([...others].filter(peer => known.get(peer)?.isHub).map(peer => network.get(peer) ?? ''));
		if (!known.get(id)?.isHub && places.size === 1) network.set(id, must([...places][0], 'network'));
	}
	// A scenario may not say who its hubs are; then it is whoever holds three accounts or more, unless that is almost everybody.
	const busy = [...peers].filter(([, others]) => others.size >= 3).map(([id]) => id);
	const unsaid = new Set(graph.nodes.some(({ selected }) => selected.isHub) || busy.length > network.size / 2 ? [] : busy);
	return [...network].map(([id, place]) => ({
		id, name: known.get(id)?.label ?? id, hub: known.get(id)?.isHub || unsaid.has(id) || known.get(id)?.label === 'Hub', network: place, peers: [...(peers.get(id) ?? [])].sort(),
	}));
};

/** `activity`: how often a participant's money moved; the busiest stay apart. `open`: piles taken apart by hand. */
export const gatherCrowd = (
	members: readonly Member[], activity: ReadonlyMap<string, number>, open: ReadonlySet<string>,
	phone = false, individuals: ReadonlySet<string> = new Set(),
): Crowd => {
	const alike = new Map<string, Member[]>();
	const alone: Member[] = [];
	for (const member of members) {
		if (member.hub || member.peers.length === 0 || individuals.has(member.id)) { alone.push(member); continue; }
		// Makers and a custodian may bank with the same hubs; they are still not alike.
		const key = `${member.network}|${member.peers.length > 1 ? member.name.split(' ')[0] : ''}|${member.peers.join()}`;
		alike.set(key, [...(alike.get(key) ?? []), member]);
	}
	const piles: Pile[] = [];
	for (const group of alike.values()) {
		const { peers, network, name } = must(group[0], 'pile');
		const most = members.length <= CROWDED ? members.length : peers.length === 1 ? (phone ? MOST_ALONE.onPhone : MOST_ALONE.one) : MOST_ALONE.several;
		// Colons part the two ends of an account; after `0x…` in the order, so the hub is always its Left.
		const id = `zz-${network}-${peers.length > 1 ? name.split(' ')[0] : ''}-${peers.map(peer => peer.slice(2, 10)).join('-')}`.replaceAll(':', '-').toLowerCase();
		if (group.length <= most || open.has(id)) { alone.push(...group); continue; }
		const busiest = [...group].sort((a, b) => (activity.get(b.id) ?? 0) - (activity.get(a.id) ?? 0) || (a.name < b.name ? -1 : 1));
		const apart = most > 1 ? most - 1 : 0;
		alone.push(...busiest.slice(0, apart));
		piles.push({ id, peers, network, members: busiest.slice(apart).map(member => member.id) });
	}
	return { alone, piles };
};

type Derived = ReturnType<typeof deriveDelta>;
type Share = { delta: Delta; peerIsLeft: boolean };
/** Many accounts in one currency, as the table's one account of the pile. */
type SummedDelta = Delta & { shares: Share[] };
const isSummed = (delta: Delta): delta is SummedDelta => 'shares' in delta;

const PARTS = ['outOwnCredit', 'outCollateral', 'outPeerCredit', 'inOwnCredit', 'inCollateral', 'inPeerCredit'] as const;

/** The canonical derivation of an account, or the sum of the pile's, always as its Left sees it. */
export const deriveShown = (delta: Delta, isLeft: boolean): Derived => {
	if (!isSummed(delta)) return deriveDelta(delta, isLeft);
	if (!isLeft) throw new Error('CROWD_ACCOUNT_IS_READ_FROM_LEFT');
	const sum = Object.fromEntries(PARTS.map(part => [part, 0n])) as Record<(typeof PARTS)[number], bigint>;
	for (const { delta: own, peerIsLeft } of delta.shares) {
		const derived = deriveDelta(own, peerIsLeft);
		for (const part of PARTS) sum[part] += derived[part];
	}
	return sum as Derived;
};

type AccountView = NonNullable<NonNullable<GraphReplicaLike['state']>['accounts']> extends ReadonlyMap<string, infer View> ? View : never;

const sumAccounts = (peer: string, accounts: ReadonlyArray<readonly [string, AccountView]>): AccountView => {
	const deltas = new Map<number, SummedDelta>();
	for (const [member, account] of accounts) {
		const peerIsLeft = peer < member;
		for (const [token, delta] of account.state.deltas) {
			const sum = deltas.get(token) ?? { ...createDefaultDelta(token), shares: [] };
			sum.leftHold += peerIsLeft ? delta.leftHold : delta.rightHold;
			sum.rightHold += peerIsLeft ? delta.rightHold : delta.leftHold;
			sum.shares.push({ delta, peerIsLeft });
			deltas.set(token, sum);
		}
	}
	const activeDispute = accounts.find(([, account]) => account.activeDispute)?.[1].activeDispute;
	return { state: { deltas }, ...(activeDispute ? { activeDispute } : {}) };
};

/** On a crowded table an account is one row, the currency of the table, unless it is in question. The inspector lists everything. */
export const oneRowEach = (replicas: Replicas, token: number, inQuestion: ReadonlySet<string>): Replicas => new Map([...replicas].map(([key, replica]) => {
	const holder = String(replica.entityId).toLowerCase();
	const accounts = new Map([...(replica.state?.accounts ?? [])].map(([peer, account]) => {
		const { deltas } = account.state;
		const main = deltas.has(token) ? token : [...deltas.keys()][0];
		const kept = inQuestion.has([holder, peer].sort().join(':')) ? deltas : new Map([...deltas].filter(([id]) => id === main));
		return [peer, { ...account, state: { ...account.state, deltas: kept } }] as const;
	}));
	return [key, { ...replica, state: { ...replica.state, accounts } } as GraphReplicaLike];
}));

/** The same network with every pile in place of its members. */
export const pileUp = (replicas: Replicas, piles: readonly Pile[]): Replicas => {
	if (piles.length === 0) return replicas;
	const pileOf = new Map(piles.flatMap(pile => pile.members.map((member): [string, Pile] => [member, pile])));
	const shares = new Map(piles.map(pile => [pile.id, new Map(pile.peers.map(peer => [peer, [] as Array<readonly [string, AccountView]>]))]));
	const shown = new Map<string, GraphReplicaLike>();
	for (const [key, replica] of replicas) {
		const holder = String(replica.entityId).toLowerCase();
		const own = pileOf.get(holder);
		const accounts = new Map<string, AccountView>();
		for (const [peer, account] of replica.state?.accounts ?? []) {
			const pile = own ?? pileOf.get(peer);
			if (!pile) accounts.set(peer, account);
			else must(shares.get(pile.id)?.get(own ? peer : holder), 'pile account').push([own ? holder : peer, account]);
		}
		if (!own) shown.set(key, { ...replica, state: { ...replica.state, accounts } } as GraphReplicaLike);
	}
	for (const pile of piles) {
		const accounts = new Map([...must(shares.get(pile.id), 'pile')].filter(([, own]) => own.length > 0).map(([peer, own]) => [peer, sumAccounts(peer, own)]));
		shown.set(`${pile.id}:pile`, { entityId: pile.id, signerId: 'pile', state: { accounts } });
	}
	return shown;
};
