/** Pure adapter from a recorded/live Moment to the shared Canvas 2D GraphState contract. */

import { accountParts } from '@xln/frontend/lib/network3d/model/accountParts';
import { runtimeTimelineColor } from '@xln/frontend/lib/network3d/timeline/runtimeGraphTimeline';
import {
	emptyCuts,
	emptyLengths,
	slotIndexOf,
	type AccountPiece,
	type BarRow,
	type Column,
	type EntityPiece,
	type GraphState,
	type LabelLine,
	type PlanePiece,
} from '../graph3d/state';
import { boardsOf, disagreement, linksOf, shownAccount, shownAs, type Composition } from './composition';
import { deriveShown, oneRowEach, pileUp } from './crowd';
import { BALL_RADIUS, CLEARANCE, HUB_RING, fitRow } from './lengths';
import type { Focus } from './movement';
import { must } from './must';
import type { Moment, Step } from './playback';
import type { ViewSettings } from './settings';
import { collectGraphDebtEdges, debtsOf, reservesOf, sumNetwork } from './sums';

/** Maps `arrange.ts` coordinates into the architectural Monochrome world scale. */
export const WORLD = 3.4 / 55;
/** Vertical separation between jurisdiction planes so ISO & TOP views never collide. */
export const PLANE_STEP_Y = 1.2;

export type Hud = {
	primaryToken: number;
	extraCurrencies: number;
	reserve: bigint | null;
	collateral: bigint | null;
	unsecured: bigint | null;
	held: bigint | null;
	debt: bigint | null;
	disputes: number;
};

const ZERO_SUMS = { reserves: 0n, collateral: 0n, owed: 0n, held: 0n, debts: 0n };

/** Exact bigint HUD totals in the primary token, never merging different currencies or fabricating 0 for unknown state. */
export const hudOf = (moment: Moment, preferredToken = 1): Hud => {
	const figures = sumNetwork(moment.replicas, moment.amounts);
	const tokens = [...new Set(figures.map(f => f.token))].sort((a, b) => a - b);
	const primaryToken = tokens.includes(preferredToken) ? preferredToken : (tokens[0] ?? preferredToken);
	const nodes = moment.graph.nodes;
	const hasUnit = nodes.length > 0 && moment.amounts.hasUnit(primaryToken);
	const primary = figures.find(f => f.token === primaryToken && f.source === '')?.sums ?? null;
	const hasNonEmptySource = figures.some(f => f.token === primaryToken && f.source !== '');
	const sums = hasUnit ? (primary ?? (hasNonEmptySource ? null : ZERO_SUMS)) : null;

	const allReservesKnown = nodes.length > 0 && nodes.every(n => {
		const core = n.selected.core as { reserves?: unknown } | null | undefined;
		return core !== null && core !== undefined && core.reserves !== undefined && core.reserves !== null;
	});
	const allDebtsKnown = nodes.length > 0 && nodes.every(n => {
		const core = n.selected.core as { debts?: unknown } | null | undefined;
		return core !== null && core !== undefined && Array.isArray(core.debts);
	});
	const disputes = moment.graph.accounts.filter(({ selected }) => Boolean(selected.account.activeDispute)).length;

	return {
		primaryToken,
		extraCurrencies: Math.max(0, tokens.length - 1),
		reserve: sums !== null && allReservesKnown ? sums.reserves : null,
		collateral: sums !== null ? sums.collateral : null,
		unsecured: sums !== null ? sums.owed : null,
		held: sums !== null ? sums.held : null,
		debt: sums !== null && allDebtsKnown ? sums.debts : null,
		disputes,
	};
};

const sumParts = (parts: readonly ReturnType<typeof accountParts>['left'][number][], pred: (p: ReturnType<typeof accountParts>['left'][number]) => boolean): bigint =>
	parts.filter(pred).reduce((s, p) => s + p.amount, 0n);

const entityWorldPos = (x: number, y: number, planeIdx: number): { x: number; y: number; z: number } => ({
	x: x * WORLD,
	y: -planeIdx * PLANE_STEP_Y + 0.25,
	z: -y * WORLD,
});

export const momentToGraphState = (input: {
	recordingId: string;
	composition: Composition;
	moment: Moment;
	step: Step;
	focus: Focus;
	notes: ReadonlyMap<string, string>;
	settings: ViewSettings;
	selected: string | null;
	hovered?: string | null;
}): GraphState => {
	const { recordingId, composition, moment, step, focus, notes, settings, selected, hovered = null } = input;
	const here = composition.standees.filter(({ id }) => (composition.arrivals.get(id) ?? 0) <= step.position);
	const standing = new Map(here.map(s => [s.id, s]));
	const networkNames = [...new Set(here.map(s => s.network))];
	const planeIndex = new Map(networkNames.map((name, i) => [name, i]));

	const moved = new Set(
		(focus.accounts.size > 0 ? [...focus.accounts] : step.accounts).map(acc => shownAccount(composition, acc)),
	);
	const movedEnds = new Set([...moved].flatMap(id => id.split(':')));

	const piled = pileUp(moment.replicas, composition.crowd.piles);
	const peopleShown = moved.size <= 3 ? new Set(here.filter(s => s.look === 'person').map(s => s.id)) : new Set<string>();
	const replicas = composition.crowded
		? oneRowEach(
				piled,
				composition.reserveToken,
				new Set([selected, hovered, ...[...moved].filter(id => id.split(':').some(end => peopleShown.has(end)))].filter((id): id is string => id !== null)),
			)
		: piled;

	const boards = boardsOf(moment);
	const ownersById = new Map(moment.graph.nodes.map(n => [n.entityId, n.selected.runtimeId]));
	const nodeCoreById = new Map<string, { reserveKnown: boolean; debtsKnown: boolean; state: unknown }>();
	for (const { entityId, state } of replicas.values()) {
		const id = String(entityId).toLowerCase();
		const hasCore = state !== null && state !== undefined;
		const reserveKnown = hasCore && (state.reserves instanceof Map || (typeof state.reserves === 'object' && state.reserves !== null));
		const debtsKnown = hasCore && Array.isArray((state as { debts?: unknown }).debts);
		nodeCoreById.set(id, { reserveKnown, debtsKnown, state });
	}

	const debtEdges = collectGraphDebtEdges(replicas).map(edge => ({
		...edge,
		id: [edge.debtorId, edge.creditorId].sort().join(':'),
	}));
	const disputingEntities = new Set<string>();
	const accountEntries = new Map<string, {
		id: string;
		leftId: string;
		rightId: string;
		deltas: ReadonlyMap<number, Parameters<typeof deriveShown>[0]>;
		disputed: boolean;
		closed: boolean;
		disagrees: boolean;
	}>();
	const disagreeMap = new Map<string, boolean>();
	for (const a of moment.graph.accounts) {
		const key = shownAccount(composition, a.accountId);
		disagreeMap.set(key, (disagreeMap.get(key) ?? false) || disagreement(a));
	}

	for (const [key, replica] of replicas) {
		const holderId = String(replica.entityId || key.split(':')[0]).toLowerCase();
		const holder = standing.get(holderId);
		if (!holder) continue;
		for (const [peerKey, account] of replica.state?.accounts ?? []) {
			const peerId = String(peerKey).toLowerCase();
			const peer = standing.get(peerId);
			if (!peer) continue;
			const [left, right] = holder.id < peer.id ? [holder, peer] : [peer, holder];
			const id = `${left.id}:${right.id}`;
			const disputed = Boolean(account.activeDispute);
			const closed = account.status === 'disputed' && !account.activeDispute;
			if (disputed) {
				disputingEntities.add(left.id);
				disputingEntities.add(right.id);
			}
			const existing = accountEntries.get(id);
			if (existing) {
				existing.disputed ||= disputed;
				existing.closed ||= closed;
			} else {
				accountEntries.set(id, {
					id,
					leftId: left.id,
					rightId: right.id,
					deltas: account.state.deltas,
					disputed,
					closed,
					disagrees: disagreeMap.get(id) === true,
				});
			}
		}
	}
	for (const debt of debtEdges) {
		if (!accountEntries.has(debt.id) && standing.has(debt.debtorId) && standing.has(debt.creditorId)) {
			const [leftId, rightId] = debt.id.split(':') as [string, string];
			accountEntries.set(debt.id, {
				id: debt.id,
				leftId,
				rightId,
				deltas: new Map(),
				disputed: false,
				closed: false,
				disagrees: false,
			});
		}
	}

	// Build jurisdiction planes: non-overlapping in BOTH ISO and TOP via X offset + Y step.
	const planes: PlanePiece[] = networkNames.map((name, idx) => {
		const members = here.filter(s => s.network === name);
		const xs = members.map(s => s.spot.x * WORLD);
		const zs = members.map(s => -s.spot.y * WORLD);
		const pad = 1.65;
		const minX = Math.min(...xs) - pad;
		const maxX = Math.max(...xs) + pad;
		const minZ = Math.min(...zs) - pad;
		const maxZ = Math.max(...zs) + pad;
		return {
			id: `plane:${name}`,
			label: networkNames.length > 1 ? name : '',
			y: -idx * PLANE_STEP_Y - 0.85,
			x: (minX + maxX) * 0.5,
			z: (minZ + maxZ) * 0.5,
			width: Math.max(4.5, maxX - minX),
			depth: Math.max(3.6, maxZ - minZ),
		};
	});

	// Compute recording-wide linear column height factor using unscaled natural units so columns grow/shrink honestly across steps.
	const naturalUnit = (tok: number): number =>
		composition.scale.naturalPerMinor.get(tok) ?? composition.scale.lengthPerMinor.get(tok) ?? 0;
	let stepMaxColRaw = 0;
	for (const s of here) {
		const info = nodeCoreById.get(s.id);
		if (!info) continue;
		const res = reservesOf((info.state as { reserves?: unknown } | undefined)?.reserves);
		for (const [tok, amt] of res) {
			if (amt > 0n) stepMaxColRaw = Math.max(stepMaxColRaw, Number(amt) * naturalUnit(tok));
		}
		const debts = debtsOf(info.state);
		const debtTotals = new Map<number, bigint>();
		for (const d of debts) debtTotals.set(d.tokenId, (debtTotals.get(d.tokenId) ?? 0n) + d.remaining);
		for (const [tok, sum] of debtTotals) {
			stepMaxColRaw = Math.max(stepMaxColRaw, Number(sum) * naturalUnit(tok));
		}
	}
	const effectiveMaxCol = Math.max(composition.scale.maxColumnNatural, stepMaxColRaw);
	const colScale = effectiveMaxCol > 0 ? 1.85 / effectiveMaxCol : 0;

	// Entities.
	const entities: EntityPiece[] = here.map(standee => {
		const planeIdx = planeIndex.get(standee.network) ?? 0;
		const info = nodeCoreById.get(standee.id);
		const reserveKnown = info?.reserveKnown ?? false;
		const debtsKnown = info?.debtsKnown ?? false;
		const columns: Column[] = [];

		if (reserveKnown) {
			const res = reservesOf((info?.state as { reserves?: unknown } | undefined)?.reserves)
				.filter(([, amt]) => amt > 0n)
				.sort(([a], [b]) => a - b)
				.slice(0, 3);
			for (const [tokenId, amount] of res) {
				const h = Number(amount) * naturalUnit(tokenId) * colScale;
				if (h > 0) {
					columns.push({
						id: `${standee.id}:res:${tokenId}`,
						tokenId,
						kind: 'reserve',
						segments: [h],
						cut: false,
					});
				}
			}
		}

		if (debtsKnown) {
			const sortedDebts = debtsOf(info?.state)
				.slice()
				.sort((a, b) => (a.queueIndex ?? 0) - (b.queueIndex ?? 0) || a.tokenId - b.tokenId);
			const byToken = new Map<number, number[]>();
			for (const debt of sortedDebts) {
				const h = Number(debt.remaining) * naturalUnit(debt.tokenId) * colScale;
				if (h <= 0) continue;
				const list = byToken.get(debt.tokenId) ?? [];
				list.push(h);
				byToken.set(debt.tokenId, list);
			}
			for (const [tokenId, segments] of [...byToken.entries()].slice(0, 2)) {
				columns.push({
					id: `${standee.id}:debt:${tokenId}`,
					tokenId,
					kind: 'debt',
					segments,
					cut: false,
				});
			}
		}

		const displayName = composition.names.get(standee.id) ?? standee.name;
		const lines: LabelLine[] = [{ text: displayName, tone: 'ink', strong: true }];
		const note = notes.get(standee.id);
		const reservePrimary = reserveKnown
			? reservesOf((info?.state as { reserves?: unknown } | undefined)?.reserves).find(([tok]) => tok === composition.reserveToken)?.[1] ?? 0n
			: null;
		const totalDebtCount = debtsKnown ? debtsOf(info?.state).length : 0;

		if (note) {
			lines.push({ text: note, tone: 'muted' });
		} else if (standee.look === 'hub' && totalDebtCount > 0 && debtsKnown) {
			const allDebts = debtsOf(info?.state);
			const primaryDebtToken = allDebts.some(d => d.tokenId === composition.reserveToken)
				? composition.reserveToken
				: must(allDebts[0], 'debt').tokenId;
			const totalDebt = allDebts
				.filter(d => d.tokenId === primaryDebtToken)
				.reduce((sum, d) => sum + d.remaining, 0n);
			lines.push({ text: `Debt ${moment.amounts.shortAmount(totalDebt, primaryDebtToken)}`, tone: 'debt' });
		} else if (selected === standee.id || hovered === standee.id) {
			if (!reserveKnown) lines.push({ text: 'Reserve —', tone: 'muted' });
			else if (reservePrimary !== null) lines.push({ text: moment.amounts.shortAmount(reservePrimary, composition.reserveToken), tone: reservePrimary > 0n ? 'secured' : 'muted' });
		}
		if (reserveKnown) {
			const extraRes = reservesOf((info?.state as { reserves?: unknown } | undefined)?.reserves).filter(([, amt]) => amt > 0n).length - 3;
			if (extraRes > 0 && lines.length < 2) lines.push({ text: `+${extraRes} more reserve${extraRes === 1 ? '' : 's'}`, tone: 'muted' });
		}

		const runtimeId = ownersById.get(standee.id);
		const active = moved.size === 0 || movedEnds.has(standee.id) || step.entities.some(id => shownAs(composition, id) === standee.id) || selected === standee.id || hovered === standee.id;
		const radius = standee.look === 'hub' ? BALL_RADIUS.hub * HUB_RING * WORLD * 0.68 : BALL_RADIUS.person * WORLD * 0.68;

		return {
			id: standee.id,
			role: standee.look,
			plane: planeIdx,
			pos: entityWorldPos(standee.spot.x, standee.spot.y, planeIdx),
			radius,
			columns,
			reserveKnown,
			debtsKnown,
			copies: boards.get(standee.id) ?? [],
			disputing: disputingEntities.has(standee.id),
			halted: false,
			active,
			ring: settings.owners && runtimeId ? runtimeTimelineColor(runtimeId) : null,
			label: {
				lines: lines.slice(0, 2),
				tone: totalDebtCount > 0 ? 'debt' : 'ink',
				rank: standee.look === 'hub' ? 0 : standee.look === 'crowd' ? 1 : 2,
				always: standee.look === 'hub' || selected === standee.id || hovered === standee.id || Boolean(note) || here.length <= 12,
			},
		};
	});

	// Accounts.
	const entityById = new Map(entities.map(e => [e.id, e]));
	const accounts: AccountPiece[] = [];
	const talkative = accountEntries.size <= 5;
	for (const entry of accountEntries.values()) {
		const left = entityById.get(entry.leftId);
		const right = entityById.get(entry.rightId);
		if (!left || !right) continue;
		const leftName = composition.names.get(entry.leftId) ?? entry.leftId.slice(0, 6);
		const rightName = composition.names.get(entry.rightId) ?? entry.rightId.slice(0, 6);
		const dist = Math.hypot(right.pos.x - left.pos.x, right.pos.y - left.pos.y, right.pos.z - left.pos.z);
		const room = Math.max(0.45, dist - left.radius - right.radius - CLEARANCE * WORLD * 1.4);

		const rows: BarRow[] = [];
		const labelLines: LabelLine[] = [];

		const candidateRows: Array<{ row: BarRow; hasMoney: boolean; lines: LabelLine[] }> = [];

		for (const [tokenId, delta] of [...entry.deltas].sort(([a], [b]) => a - b)) {
			const derived = deriveShown(delta, true);
			const grouped = accountParts(derived, delta);
			const allParts = [...grouped.left, ...grouped.right];
			if (allParts.length === 0) continue;

			const hasMoney = allParts.some(p => p.held || p.kind !== 'credit');
			const baseScale = (composition.scale.lengthPerMinor.get(tokenId) ?? 0) * WORLD;
			// Crowd rows aggregate many users — cap scale by real MONEY only so unlimited credit never collapses proportions.
			const moneyPartsAmount = allParts
				.filter(p => p.held || p.kind !== 'credit')
				.reduce((s, p) => s + p.amount, 0n);
			const crowdCap = (left.role === 'crowd' || right.role === 'crowd') && moneyPartsAmount > 0n
				? room / Number(moneyPartsAmount)
				: Infinity;
			const scaleRaw = Math.min(baseScale, crowdCap);
			const measured = fitRow(allParts, scaleRaw, room, 0.045);
			const lengths = emptyLengths();
			const cut = emptyCuts();

			for (const m of measured) {
				const slot = slotIndexOf(m.part.side, m.part.kind, m.part.held);
				lengths[slot] = (lengths[slot] ?? 0) + m.length;
				if (m.cut || (crowdCap < baseScale && (m.part.held || m.part.kind !== 'credit'))) cut[slot] = true;
			}
			const lines: LabelLine[] = [];
			const rightOwesLeft = sumParts(grouped.left, p => p.kind === 'owed');
			const leftOwesRight = sumParts(grouped.right, p => p.kind === 'owed');
			const secured = sumParts(allParts, p => p.kind === 'collateral');
			const held = sumParts(allParts, p => p.held);
			if (rightOwesLeft > 0n) {
				lines.push({ text: `${rightName} owes ${leftName} ${moment.amounts.shortAmount(rightOwesLeft, tokenId)}`, tone: 'owed', strong: true });
			}
			if (leftOwesRight > 0n) {
				lines.push({ text: `${leftName} owes ${rightName} ${moment.amounts.shortAmount(leftOwesRight, tokenId)}`, tone: 'owed', strong: true });
			}
			if (secured > 0n && lines.length < 2) {
				lines.push({ text: `${moment.amounts.shortAmount(secured, tokenId)} secured`, tone: 'secured' });
			}
			if (held > 0n && lines.length < 2) {
				lines.push({ text: `${moment.amounts.shortAmount(held, tokenId)} on hold`, tone: 'muted' });
			}
			if (composition.scale.ownScale.has(tokenId) && lines.length < 2) {
				lines.push({ text: `${moment.amounts.tokenOf(tokenId).symbol} on own scale`, tone: 'muted' });
			}
			candidateRows.push({
				hasMoney,
				lines,
				row: {
					id: `${entry.id}:${tokenId}`,
					tokenId,
					lengths,
					cut,
					short: measured.some(m => m.short === true),
					symbol: moment.amounts.tokenOf(tokenId).symbol,
				},
			});
		}

		// Match scene.ts: show only money-bearing rows, or one empty-credit glass row if open.
		const filledRows = candidateRows.filter(c => c.hasMoney);
		const chosenRows = filledRows.length > 0 ? filledRows : entry.closed ? [] : candidateRows.slice(0, 1);
		for (const chosen of chosenRows) {
			rows.push(chosen.row);
			for (const line of chosen.lines) {
				if (labelLines.length < 2) labelLines.push(line);
			}
		}

		const owedEdges = debtEdges.filter(d => d.id === entry.id);
		for (const debt of owedEdges) {
			const debtorName = composition.names.get(debt.debtorId) ?? debt.debtorId.slice(0, 6);
			const creditorName = composition.names.get(debt.creditorId) ?? debt.creditorId.slice(0, 6);
			const len = Math.max(0.14, Math.min(room, Number(debt.remaining) * (composition.scale.lengthPerMinor.get(debt.tokenId) ?? 0) * WORLD));
			const lengths = emptyLengths();
			const cut = emptyCuts();
			const side = debt.debtorId === entry.leftId ? 'right' : 'left';
			const slot = slotIndexOf(side, 'owed', false);
			lengths[slot] = len;
			if (Number(debt.remaining) * (composition.scale.lengthPerMinor.get(debt.tokenId) ?? 0) * WORLD > room) cut[slot] = true;
			rows.push({
				id: `${entry.id}:debt:${debt.debtorId}:${debt.tokenId}`,
				tokenId: debt.tokenId,
				lengths,
				cut,
				debt: true,
				symbol: moment.amounts.tokenOf(debt.tokenId).symbol,
			});
			if (labelLines.length < 2) {
				labelLines.push({ text: `${debtorName} owes ${creditorName} ${moment.amounts.shortAmount(debt.remaining, debt.tokenId)}`, tone: 'debt', strong: true });
			}
		}

		if (entry.disputed) {
			labelLines.unshift({ text: 'In dispute', tone: 'debt', strong: true });
		} else if (entry.closed && owedEdges.length === 0 && labelLines.length === 0) {
			labelLines.push({ text: 'Account closed', tone: 'muted' });
		}
		if (labelLines.length === 0) {
			const newsEntry = [...focus.news.entries()].find(([rawId]) => shownAccount(composition, rawId) === entry.id);
			if (newsEntry) labelLines.push({ text: newsEntry[1], tone: 'muted' });
		}

		const active = moved.size === 0 || moved.has(entry.id) || entry.disputed || entry.disagrees || selected === entry.id || hovered === entry.id;
		const speak = selected === entry.id || hovered === entry.id || entry.disputed || (talkative && labelLines.length > 0) || (moved.has(entry.id) && moved.size <= 3 && labelLines.length > 0);
		accounts.push({
			id: entry.id,
			leftId: entry.leftId,
			rightId: entry.rightId,
			rows,
			state: entry.disputed ? 'dispute' : entry.closed ? 'closed' : 'open',
			indebted: owedEdges.length > 0,
			disagrees: entry.disagrees,
			active,
			speak,
			label: {
				lines: labelLines.slice(0, 2),
				tone: entry.disputed || owedEdges.length > 0 ? 'debt' : 'ink',
				rank: selected === entry.id || hovered === entry.id ? 0 : entry.disputed ? 1 : 3,
				always: selected === entry.id || hovered === entry.id || entry.disputed,
			},
		});
	}

	return {
		key: `${recordingId}|${composition.standees.map(s => s.id).join(',')}`,
		split: settings.bars === 'spread',
		reserves: settings.reserves,
		planes,
		entities,
		accounts,
		links: linksOf(here, moved),
	};
};
