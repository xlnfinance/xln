import { CATALOG_TOKENS } from '@xln/core/jurisdiction/machine/config/default-tokens';
import type { Delta, EnvSnapshot, RuntimeAdapterGraphFrame, RuntimeReplica } from '@xln/core/node/api/public/runtime-module';
import type { ScenarioNarrationBeat } from '@xln/core/scenarios/harness/narration';
import { getXLN } from '../../runtime/xln-loader';
import { canonicalPair } from './engine';
import type {
	AccountEdge, ActiveClause, AnimationPulse, DisputeBeam, EntityNode, EntityRole,
	JurisdictionId, RealScenarioMeta, UniverseState,
} from './types';

export const REAL_SCENARIOS: readonly RealScenarioMeta[] = [
	{ id: 'ahb', index: 1, shortTitle: 'Alice-Hub-Bob', description: 'Bilateral consensus, payments, settlement, rollback & dispute' },
	{ id: 'lock-ahb', index: 2, shortTitle: 'HTLC A→H→B', description: 'Onion-routed multi-hop HTLC with preimage reveal & fees' },
	{ id: 'swap', index: 3, shortTitle: 'Swap Book', description: 'Bilateral orderbook with limit orders, partial fills & cancel' },
	{ id: 'settle', index: 4, shortTitle: 'Settlement', description: 'Bilateral settlement proposal, negotiation & on-chain batch' },
	{ id: 'dispute-lifecycle', index: 5, shortTitle: 'Dispute', description: 'Unilateral dispute start, challenge window & finalization' },
	{ id: 'bank-default', index: 6, shortTitle: 'Bank Default', description: 'Failed bank unilateral exits, collateral payout & debt queue' },
	{ id: 'swap-market', index: 7, shortTitle: 'Swap Market', description: 'Eight traders settling across three bilateral orderbooks' },
	{ id: 'grid', index: 8, shortTitle: 'Grid', description: 'Multi-entity topology & bilateral consensus grid' },
];

export type RealRecording = {
	readonly key: string;
	readonly frames: readonly EnvSnapshot[];
	readonly narration: readonly ScenarioNarrationBeat[];
};

type SnapshotLike = Pick<EnvSnapshot, 'state' | 'description' | 'gossip' | 'meta'>;

export async function runRealBrowserScenario(key: string): Promise<RealRecording> {
	const xln = await getXLN();
	const env = xln.createEmptyEnv(`universe:${key}`);
	const recording = await xln.recordScenario(key, env);
	return { key: recording.key, frames: recording.frames, narration: recording.narration };
}

export function tokenAmountToUsd(tokenId: number, raw: bigint): number {
	const meta = CATALOG_TOKENS[tokenId - 1];
	const decimals = meta ? Number(meta.decimals) : 6;
	const usdMicros = meta ? meta.usdMicros : 1_000_000n;
	const scale = 10n ** BigInt(Math.max(0, Math.min(24, decimals)));
	const usd = Number((raw * usdMicros) / scale) / 1_000_000;
	return Number.isFinite(usd) ? Math.round(usd * 100) / 100 : 0;
}

function sumReservesUsd(reserves: ReadonlyMap<number, bigint> | undefined): number {
	if (!reserves) return 0;
	let total = 0;
	for (const [tokenId, amount] of reserves.entries()) total += tokenAmountToUsd(tokenId, amount);
	return Math.round(total);
}

function inferJurisdiction(name?: string, chainId?: number | string): JurisdictionId {
	const norm = String(name ?? '').toLowerCase();
	return norm.includes('tron') || norm === 'rpc2' || Number(chainId) === 31338 ? 'tron' : 'ethereum';
}

function inferRole(label: string, isHub: boolean): EntityRole {
	const low = label.toLowerCase();
	if (isHub || low.includes('hub')) return 'hub';
	if (low.includes('bank')) return 'bank';
	if (low.includes('exchange') || low.includes('desk') || low.includes('market') || low.includes('maker')) return 'exchange';
	if (low.includes('merchant') || low.includes('shop') || low.includes('cafe')) return 'merchant';
	return 'user';
}

function shortEntityLabel(entityId: string, rawName?: string): string {
	const clean = String(rawName ?? '').trim();
	if (clean) return clean;
	const hex = entityId.toLowerCase();
	if (hex.startsWith('0x') && hex.length > 10) {
		const trimmed = hex.slice(2).replace(/^0+/, '');
		if (trimmed.length > 0 && trimmed.length <= 4) return `Entity #${parseInt(trimmed, 16)}`;
		return `${hex.slice(0, 6)}…${hex.slice(-4)}`;
	}
	return entityId;
}

function pickPrimaryDelta(deltas: ReadonlyMap<number, Delta>) {
	let bestId = 1;
	let bestScore = -1;
	let best: Delta | null = null;
	for (const [tokenId, d] of deltas.entries()) {
		const mag = Math.abs(tokenAmountToUsd(tokenId, d.collateral))
			+ Math.abs(tokenAmountToUsd(tokenId, d.ondelta + d.offdelta))
			+ Math.abs(tokenAmountToUsd(tokenId, d.leftCreditLimit))
			+ Math.abs(tokenAmountToUsd(tokenId, d.rightCreditLimit));
		if (mag > bestScore) { bestScore = mag; bestId = tokenId; best = d; }
	}
	const asset = CATALOG_TOKENS[bestId - 1]?.symbol ?? `T${bestId}`;
	if (!best) return { asset, collateral: 0, delta: 0, leftCreditLimit: 0, rightCreditLimit: 0 };
	return {
		asset,
		collateral: Math.max(0, tokenAmountToUsd(bestId, best.collateral)),
		delta: tokenAmountToUsd(bestId, best.ondelta + best.offdelta),
		leftCreditLimit: Math.max(0, tokenAmountToUsd(bestId, best.leftCreditLimit)),
		rightCreditLimit: Math.max(0, tokenAmountToUsd(bestId, best.rightCreditLimit)),
	};
}

function assignLayout(raw: readonly Omit<EntityNode, 'x' | 'z'>[], authored: ReadonlyMap<string, { x: number; z: number }>): readonly EntityNode[] {
	const hubs = raw.filter(e => e.role === 'hub');
	const peers = raw.filter(e => e.role !== 'hub');
	const clamp = (v: number, lim: number): number => Math.max(-lim, Math.min(lim, v));
	const posMap = new Map<string, { x: number; z: number }>();

	hubs.forEach((h, i) => {
		const a = authored.get(h.id);
		if (a) { posMap.set(h.id, { x: clamp(a.x, 4.8), z: clamp(a.z, 3.0) }); return; }
		const x = hubs.length === 1 ? 0 : ((i / (hubs.length - 1)) - 0.5) * Math.min(4.2, hubs.length * 1.9);
		posMap.set(h.id, { x, z: hubs.length > 2 ? (i % 2 === 0 ? -0.7 : 0.7) : -0.35 });
	});
	peers.forEach((p, i) => {
		const a = authored.get(p.id);
		if (a) { posMap.set(p.id, { x: clamp(a.x, 4.8), z: clamp(a.z, 3.0) }); return; }
		const angle = Math.PI * 0.85 + (i / Math.max(1, peers.length)) * Math.PI * 2;
		const [rx, rz] = peers.length <= 3 ? [3.5, 1.8] : [4.25, 2.55];
		posMap.set(p.id, { x: Math.cos(angle) * rx, z: Math.sin(angle) * rz });
	});
	return raw.map(e => ({ ...e, ...(posMap.get(e.id) ?? { x: 0, z: 0 }) }));
}

function buildDiffEffects(accounts: readonly AccountEdge[], prevState: UniverseState | null, baseSeq: number) {
	const prevMap = new Map((prevState?.accounts ?? []).map(a => [a.id, a]));
	const pulses: AnimationPulse[] = [];
	const beams: DisputeBeam[] = [];
	let seq = baseSeq;

	for (const edge of accounts) {
		const prev = prevMap.get(edge.id);
		const diff = prev ? edge.delta - prev.delta : 0;
		if (Math.abs(diff) > 0.005) {
			const [fromId, toId] = diff < 0 ? [edge.leftId, edge.rightId] : [edge.rightId, edge.leftId];
			const amt = Math.round(Math.abs(diff) * 100) / 100;
			seq += 2;
			pulses.push(
				{ id: `rt-l-${seq - 1}`, kind: 'htlc-lock', edgeId: edge.id, fromId, toId, progress: 0, delaySec: 0, durationSec: 0.7, amountUsd: amt, label: `Δ ${amt >= 1000 ? `$${(amt / 1000).toFixed(1)}k` : `$${amt}`}`, color: 'gold' },
				{ id: `rt-r-${seq}`, kind: 'preimage-reveal', edgeId: edge.id, fromId: toId, toId: fromId, progress: 0, delaySec: 0.45, durationSec: 0.65, amountUsd: amt, label: `h=${edge.frameHeight}`, color: 'emerald' },
			);
		}
		if (edge.disputed && (!prev || !prev.disputed)) {
			seq += 1;
			beams.push({
				id: `rt-b-${seq}`, edgeId: edge.id, jurisdiction: edge.jurisdiction, kind: 'cheat-rescue',
				progress: 0, durationSec: 3.0, staleHeight: Math.max(1, edge.frameHeight - 1),
				honestHeight: edge.frameHeight, gasUsed: 1_920_000, resolved: true,
			});
		}
	}
	return { pulses, beams };
}

function resolveCaption(snapshot: SnapshotLike, narration: readonly ScenarioNarrationBeat[], frameIndex: number): string {
	const h = snapshot.state.height;
	const beat = [...narration].reverse().find(b => b.height <= h);
	if (beat) {
		const detail = beat.what ?? beat.why ?? '';
		return detail ? `${beat.title} — ${detail}` : beat.title;
	}
	const title = snapshot.meta?.title ?? snapshot.description;
	return title ? `R-Frame #${h} · ${title}` : `Committed Runtime Frame #${h} (#${frameIndex + 1})`;
}

export function projectEnvSnapshotToUniverse(
	snapshot: SnapshotLike,
	prevState: UniverseState | null,
	narration: readonly ScenarioNarrationBeat[],
	scenarioId: string,
	frameIndex: number,
): UniverseState {
	const profiles = new Map((snapshot.gossip?.profiles ?? []).map(p => [String(p.entityId).toLowerCase(), p]));
	const byEntity = new Map<string, ReturnType<typeof snapshot.state.eReplicas.values> extends IterableIterator<infer R> ? R : never>();
	for (const rep of snapshot.state.eReplicas.values()) {
		const eid = String(rep.entityId).toLowerCase();
		const prev = byEntity.get(eid);
		if (!prev || (rep.isProposer && !prev.isProposer) || rep.state.height > prev.state.height) byEntity.set(eid, rep);
	}

	const authored = new Map<string, { x: number; z: number }>();
	const rawNodes: Array<Omit<EntityNode, 'x' | 'z'>> = [];
	for (const [eid, rep] of [...byEntity.entries()].sort(([a], [b]) => a.localeCompare(b))) {
		const prof = profiles.get(eid);
		const label = shortEntityLabel(eid, prof?.name || rep.state.profile?.name);
		const isHub = Boolean(prof?.metadata?.['isHub'] === true || rep.state.profile?.isHub === true || rep.state.orderbookExt?.hubProfile);
		const jCfg = rep.state.config?.jurisdiction;
		const validators = rep.state.config?.validators?.length ?? 1;
		const threshold = Number(rep.state.config?.threshold ?? 1n);
		if (rep.position && Number.isFinite(rep.position.x) && Number.isFinite(rep.position.z)) authored.set(eid, { x: rep.position.x, z: rep.position.z });
		rawNodes.push({
			id: eid, label, role: inferRole(label, isHub), jurisdiction: inferJurisdiction(rep.position?.jurisdiction || jCfg?.name, jCfg?.chainId),
			hankoThreshold: `${Math.max(1, threshold)}/${Math.max(1, validators)}`, reserveUsd: sumReservesUsd(rep.state.reserves), online: true,
		});
	}

	const accountById = new Map<string, AccountEdge>();
	for (const rep of byEntity.values()) {
		for (const acc of rep.state.accounts.values()) {
			const [leftId, rightId] = canonicalPair(String(acc.state.leftEntity).toLowerCase(), String(acc.state.rightEntity).toLowerCase());
			const key = `${leftId}:${rightId}`;
			const prev = accountById.get(key);
			if (prev && prev.frameHeight > acc.currentHeight) continue;
			const p = pickPrimaryDelta(acc.state.deltas);
			const jCfg = rep.state.config?.jurisdiction;
			const clauses: ActiveClause[] = [
				...[...acc.state.locks.values()].map(l => ({ id: l.lockId, kind: 'htlc' as const, label: 'HTLC Lock', amountUsd: tokenAmountToUsd(l.tokenId, l.amount), hashPreview: `${l.hashlock.slice(0, 10)}…` })),
				...(acc.state.pulls ? [...acc.state.pulls.values()].map(u => ({ id: u.pullId, kind: 'pull' as const, label: 'ClauseEvaluator Pull', amountUsd: tokenAmountToUsd(u.tokenId, u.amount), hashPreview: `${u.fullHash.slice(0, 10)}…` })) : []),
				...[...acc.state.swapOffers.values()].map(o => ({ id: o.offerId, kind: 'hashladder' as const, label: 'Swap Order', amountUsd: tokenAmountToUsd(o.giveTokenId, o.giveAmount), hashPreview: `tick:${o.priceTicks.toString()}` })),
				...(acc.activeDispute ? [{ id: `disp-${key}`, kind: 'dispute' as const, label: 'Court.sol Dispute', amountUsd: Math.abs(p.delta), hashPreview: `nonce:${acc.activeDispute.initialNonce}`, gasLimit: 5_000_000 }] : []),
			];
			accountById.set(key, {
				id: key, leftId, rightId, jurisdiction: inferJurisdiction(jCfg?.name, jCfg?.chainId), asset: p.asset,
				collateral: p.collateral, leftCreditLimit: p.leftCreditLimit, rightCreditLimit: p.rightCreditLimit,
				delta: p.delta, frameHeight: acc.currentHeight, disputed: Boolean(acc.activeDispute || acc.status === 'disputed'), exited: false, clauses: clauses.slice(0, 4),
			});
		}
	}

	const entities = assignLayout(rawNodes, authored);
	const accounts = [...accountById.values()].sort((a, b) => a.id.localeCompare(b.id));
	const seq = (prevState?.seq ?? 1) + 1;
	const { pulses, beams } = buildDiffEffects(accounts, prevState, seq);
	return {
		scenarioId, stepIndex: frameIndex, caption: resolveCaption(snapshot, narration, frameIndex),
		entities, accounts, pulses, beams, bridges: [], clockSec: prevState?.clockSec ?? 0, seq: seq + pulses.length + beams.length, lastError: null,
	};
}

export function projectLiveEnvToUniverse(env: RuntimeReplica, prevState: UniverseState | null): UniverseState {
	return projectEnvSnapshotToUniverse(
		{ state: env.state, description: `Live Embedded Runtime · Frame #${env.state.height}`, gossip: { profiles: env.gossip.getProfiles() } },
		prevState, [], 'live-network', env.state.height,
	);
}

export function projectGraphFrameToUniverse(frame: RuntimeAdapterGraphFrame, prevState: UniverseState | null): UniverseState {
	const rawNodes: Array<Omit<EntityNode, 'x' | 'z'>> = [];
	const accountById = new Map<string, AccountEdge>();
	for (const entry of frame.entities) {
		const eid = entry.summary.entityId.toLowerCase();
		const label = shortEntityLabel(eid, entry.summary.label || entry.core?.profile?.name);
		const isHub = Boolean(entry.summary.isHub || entry.core?.isHub || entry.core?.profile?.isHub);
		const jurisdiction = inferJurisdiction(entry.summary.jurisdiction?.name, entry.summary.jurisdiction?.chainId);
		rawNodes.push({ id: eid, label, role: inferRole(label, isHub), jurisdiction, hankoThreshold: isHub ? '2/3' : '1/1', reserveUsd: sumReservesUsd(entry.core?.reserves), online: true });
		for (const acc of entry.accounts.items) {
			const [leftId, rightId] = canonicalPair(acc.leftEntity.toLowerCase(), acc.rightEntity.toLowerCase());
			const key = `${leftId}:${rightId}`;
			const existing = accountById.get(key);
			if (existing && existing.frameHeight > acc.currentHeight) continue;
			const p = pickPrimaryDelta(acc.deltas);
			const clauses: ActiveClause[] = acc.activeDispute
				? [{ id: `disp-${key}`, kind: 'dispute', label: 'Court.sol Dispute', amountUsd: Math.abs(p.delta), hashPreview: `nonce:${acc.activeDispute.initialNonce}`, gasLimit: 5_000_000 }]
				: acc.currentFrame.accountTxs.map((tx, idx) => ({
					id: `tx-${key}-${idx}`, kind: tx.type.includes('swap') ? 'hashladder' : 'htlc', label: tx.type,
					amountUsd: tx.amount !== undefined && tx.tokenId !== undefined ? tokenAmountToUsd(tx.tokenId, tx.amount) : 0, hashPreview: `h=${acc.currentHeight}`,
				}));
			accountById.set(key, {
				id: key, leftId, rightId, jurisdiction, asset: p.asset, collateral: p.collateral,
				leftCreditLimit: p.leftCreditLimit, rightCreditLimit: p.rightCreditLimit, delta: p.delta,
				frameHeight: acc.currentHeight, disputed: Boolean(acc.activeDispute || acc.status === 'disputed'), exited: false, clauses: clauses.slice(0, 4),
			});
		}
	}
	const entities = assignLayout(rawNodes.sort((a, b) => a.id.localeCompare(b.id)), new Map());
	const accounts = [...accountById.values()].sort((a, b) => a.id.localeCompare(b.id));
	const seq = (prevState?.seq ?? 1) + 1;
	const { pulses, beams } = buildDiffEffects(accounts, prevState, seq);
	return {
		scenarioId: 'live-network', stepIndex: frame.height,
		caption: `Live Runtime ${frame.runtimeId || 'node'} · Committed Frame #${frame.height} (${entities.length} Entities, ${accounts.length} Accounts)`,
		entities, accounts, pulses, beams, bridges: [], clockSec: prevState?.clockSec ?? 0, seq: seq + pulses.length + beams.length, lastError: null,
	};
}
