import type {
	AccountEdge, ActiveClause, AnimationPulse, CrossJBridge, DisputeBeam, EntityNode,
	EntityRole, JurisdictionId, RcpanBounds, RouteHop, ScenarioAction, ScenarioDef, UniverseState,
} from './types';

export const MAX_DISPUTE_GAS = 5_000_000;

export function canonicalPair(a: string, b: string): readonly [string, string] {
	return a < b ? [a, b] : [b, a];
}

export function rcpanBounds(edge: AccountEdge): RcpanBounds {
	const minDelta = -edge.leftCreditLimit;
	const maxDelta = edge.collateral + edge.rightCreditLimit;
	const span = Math.max(1, maxDelta - minDelta);
	const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));
	return {
		minDelta, maxDelta, span,
		normalizedDelta: clamp01((edge.delta - minDelta) / span),
		collateralStart: clamp01((0 - minDelta) / span),
		collateralEnd: clamp01((edge.collateral - minDelta) / span),
	};
}

export function isWithinRcpan(edge: AccountEdge, candidateDelta: number): boolean {
	return candidateDelta >= -edge.leftCreditLimit && candidateDelta <= edge.collateral + edge.rightCreditLimit;
}

export function edgeCapacity(edge: AccountEdge, fromId: string, toId: string): number {
	if (edge.disputed || edge.exited) return 0;
	if (fromId === edge.leftId && toId === edge.rightId) return Math.max(0, edge.delta + edge.leftCreditLimit);
	if (fromId === edge.rightId && toId === edge.leftId) return Math.max(0, edge.collateral + edge.rightCreditLimit - edge.delta);
	return 0;
}

export function shiftEdgeDelta(edge: AccountEdge, fromId: string, toId: string, amount: number): AccountEdge | null {
	if (amount <= 0 || edge.disputed || edge.exited) return null;
	const move = fromId === edge.leftId && toId === edge.rightId ? -amount : fromId === edge.rightId && toId === edge.leftId ? amount : 0;
	if (move === 0 || !isWithinRcpan(edge, edge.delta + move)) return null;
	return { ...edge, delta: edge.delta + move, frameHeight: edge.frameHeight + 1 };
}

export function findPaymentRoute(
	state: UniverseState,
	fromId: string,
	toId: string,
	amount: number,
	jurisdiction?: JurisdictionId,
): readonly RouteHop[] | null {
	if (fromId === toId || amount <= 0) return null;
	const online = new Set(state.entities.filter(e => e.online).map(e => e.id));
	if (!online.has(fromId) || !online.has(toId)) return null;
	const visited = new Set<string>([fromId]);
	const queue: Array<{ nodeId: string; path: readonly RouteHop[] }> = [{ nodeId: fromId, path: [] }];
	while (queue.length > 0) {
		const cur = queue.shift();
		if (!cur) break;
		for (const edge of state.accounts) {
			if (jurisdiction && edge.jurisdiction !== jurisdiction) continue;
			const nextId = edge.leftId === cur.nodeId ? edge.rightId : edge.rightId === cur.nodeId ? edge.leftId : null;
			if (!nextId || visited.has(nextId) || !online.has(nextId) || edgeCapacity(edge, cur.nodeId, nextId) < amount) continue;
			const path: readonly RouteHop[] = [...cur.path, { edgeId: edge.id, fromId: cur.nodeId, toId: nextId }];
			if (nextId === toId) return path;
			visited.add(nextId);
			queue.push({ nodeId: nextId, path });
		}
	}
	return null;
}

export function addEntity(
	state: UniverseState,
	params: { label: string; role: EntityRole; jurisdiction: JurisdictionId; x: number; z: number },
): UniverseState {
	const seq = state.seq + 1;
	const hankoThreshold = params.role === 'hub' ? '2/3' : params.role === 'exchange' || params.role === 'bank' ? '3/5' : '1/1';
	const reserveUsd = params.role === 'hub' ? 25_000 : params.role === 'exchange' || params.role === 'bank' ? 40_000 : 5_000;
	const entity: EntityNode = {
		id: `${params.role.slice(0, 3)}-${String(seq).padStart(2, '0')}`,
		label: params.label, role: params.role, jurisdiction: params.jurisdiction,
		x: params.x, z: params.z, hankoThreshold, reserveUsd, online: true,
	};
	return { ...state, seq, entities: [...state.entities, entity], caption: `Registered ${entity.label} (${entity.role.toUpperCase()}) on ${entity.jurisdiction.toUpperCase()} (${hankoThreshold}).`, lastError: null };
}

export function addAccount(
	state: UniverseState,
	aId: string,
	bId: string,
	config: { collateral: number; leftCreditLimit: number; rightCreditLimit: number; initialDelta?: number },
): UniverseState {
	if (aId === bId) return { ...state, lastError: 'Cannot open an account with the same entity.' };
	const [leftId, rightId] = canonicalPair(aId, bId);
	const left = state.entities.find(e => e.id === leftId);
	const right = state.entities.find(e => e.id === rightId);
	if (!left || !right) return { ...state, lastError: 'Missing entity for account.' };
	if (state.accounts.some(a => a.leftId === leftId && a.rightId === rightId && !a.exited)) {
		return { ...state, lastError: 'An active account already connects these entities.' };
	}
	const seq = state.seq + 1;
	const delta = config.initialDelta ?? Math.round(config.collateral / 2);
	const edge: AccountEdge = {
		id: `acc-${leftId}-${rightId}-${seq}`, leftId, rightId,
		jurisdiction: left.jurisdiction, asset: left.jurisdiction === 'tron' ? 'USDT-TRC20' : 'USDT',
		collateral: Math.max(0, config.collateral), leftCreditLimit: Math.max(0, config.leftCreditLimit), rightCreditLimit: Math.max(0, config.rightCreditLimit),
		delta, frameHeight: 1, disputed: false, exited: false, clauses: [],
	};
	if (!isWithinRcpan(edge, delta)) return { ...state, lastError: 'Initial delta violates RCPAN bounds.' };
	return { ...state, seq, accounts: [...state.accounts, edge], caption: `Opened bilateral Account ${left.label} ↔ ${right.label} (collateral $${edge.collateral.toLocaleString()}).`, lastError: null };
}

export function executePayment(state: UniverseState, fromId: string, toId: string, amount: number, customLabel?: string): UniverseState {
	const route = findPaymentRoute(state, fromId, toId, amount);
	if (!route || route.length === 0) {
		return { ...state, lastError: `No online RCPAN route from ${fromId} to ${toId} for $${amount.toLocaleString()}.` };
	}
	let seq = state.seq;
	const hashTag = `0x${(((seq + 17) * 2654435761) >>> 0).toString(16).padStart(8, '0')}`;
	const nextAccounts = state.accounts.map(edge => {
		const hop = route.find(h => h.edgeId === edge.id);
		if (!hop) return edge;
		const shifted = shiftEdgeDelta(edge, hop.fromId, hop.toId, amount);
		if (!shifted) return edge;
		const clause: ActiveClause = { id: `htlc-${seq}-${edge.id}`, kind: 'htlc', label: route.length > 1 ? `HTLC ${hashTag}` : `Bilateral Δ ${hashTag}`, amountUsd: amount, hashPreview: hashTag };
		return { ...shifted, clauses: [clause, ...shifted.clauses.slice(0, 2)] };
	});
	const pulses: AnimationPulse[] = [];
	const hopDur = 0.65;
	route.forEach((hop, idx) => {
		seq += 1;
		pulses.push({ id: `p-l-${seq}`, kind: 'htlc-lock', edgeId: hop.edgeId, fromId: hop.fromId, toId: hop.toId, progress: 0, delaySec: idx * hopDur * 0.72, durationSec: hopDur, amountUsd: amount, label: `HTLC $${amount.toLocaleString()}`, color: 'gold' });
	});
	const revStart = route.length * hopDur * 0.78;
	[...route].reverse().forEach((hop, idx) => {
		seq += 1;
		pulses.push({ id: `p-r-${seq}`, kind: 'preimage-reveal', edgeId: hop.edgeId, fromId: hop.toId, toId: hop.fromId, progress: 0, delaySec: revStart + idx * hopDur * 0.62, durationSec: hopDur * 0.85, amountUsd: amount, label: `Preimage ${hashTag}`, color: 'emerald' });
	});
	const sender = state.entities.find(e => e.id === fromId)?.label ?? fromId;
	const receiver = state.entities.find(e => e.id === toId)?.label ?? toId;
	return {
		...state,
		seq,
		accounts: nextAccounts,
		pulses: [...state.pulses, ...pulses],
		caption: customLabel ?? `Settled $${amount.toLocaleString()} (${sender} → ${receiver}) across ${route.length} hop${route.length > 1 ? 's' : ''}.`,
		lastError: null,
	};
}

export function executeSwap(state: UniverseState, edgeAId: string, edgeBId: string, amount: number, customLabel?: string): UniverseState {
	const edgeA = state.accounts.find(a => a.id === edgeAId);
	const edgeB = state.accounts.find(a => a.id === edgeBId);
	if (!edgeA || !edgeB) return { ...state, lastError: 'Swap requires two active accounts.' };
	const aFrom = edgeCapacity(edgeA, edgeA.leftId, edgeA.rightId) >= amount ? edgeA.leftId : edgeA.rightId;
	const aTo = aFrom === edgeA.leftId ? edgeA.rightId : edgeA.leftId;
	const bFrom = edgeCapacity(edgeB, edgeB.rightId, edgeB.leftId) >= amount ? edgeB.rightId : edgeB.leftId;
	const bTo = bFrom === edgeB.leftId ? edgeB.rightId : edgeB.leftId;
	const shiftedA = shiftEdgeDelta(edgeA, aFrom, aTo, amount);
	const shiftedB = shiftEdgeDelta(edgeB, bFrom, bTo, amount);
	if (!shiftedA || !shiftedB) return { ...state, lastError: `Insufficient RCPAN capacity for $${amount.toLocaleString()} swap.` };

	const seq = state.seq + 4;
	const hashTag = `HL#${seq.toString(16).toUpperCase()}`;
	const clause: ActiveClause = { id: `swap-${seq}`, kind: 'hashladder', label: `ClauseEvaluator Pull · ${hashTag}`, amountUsd: amount, hashPreview: hashTag };
	const nextAccounts = state.accounts.map(edge =>
		edge.id === edgeA.id ? { ...shiftedA, clauses: [clause, ...shiftedA.clauses.slice(0, 2)] } : edge.id === edgeB.id ? { ...shiftedB, clauses: [clause, ...shiftedB.clauses.slice(0, 2)] } : edge,
	);
	const swapPulses: readonly AnimationPulse[] = [
		{ id: `sw-a1-${seq}`, kind: 'swap-leg', edgeId: edgeA.id, fromId: aFrom, toId: aTo, progress: 0, delaySec: 0, durationSec: 0.9, amountUsd: amount, label: `ETH $${amount.toLocaleString()}`, color: 'gold' },
		{ id: `sw-b1-${seq}`, kind: 'swap-leg', edgeId: edgeB.id, fromId: bFrom, toId: bTo, progress: 0, delaySec: 0.08, durationSec: 0.9, amountUsd: amount, label: `TRON $${amount.toLocaleString()}`, color: 'gold' },
		{ id: `sw-a2-${seq}`, kind: 'hashladder-sync', edgeId: edgeA.id, fromId: aTo, toId: aFrom, progress: 0, delaySec: 0.95, durationSec: 0.75, amountUsd: amount, label: 'HashLadder Reveal', color: 'emerald' },
		{ id: `sw-b2-${seq}`, kind: 'hashladder-sync', edgeId: edgeB.id, fromId: bTo, toId: bFrom, progress: 0, delaySec: 0.95, durationSec: 0.75, amountUsd: amount, label: 'HashLadder Reveal', color: 'emerald' },
	];
	const bridge: CrossJBridge = { id: `br-${seq}`, fromEntityId: aTo, toEntityId: bFrom, progress: 0, durationSec: 2.1, label: `ClauseEvaluator Pull · ${hashTag}` };
	return {
		...state,
		seq,
		accounts: nextAccounts,
		pulses: [...state.pulses, ...swapPulses],
		bridges: [...state.bridges, bridge],
		caption: customLabel ?? `Atomic Cross-J Swap settled $${amount.toLocaleString()} via ClauseEvaluator Pull + HashLadder.`,
		lastError: null,
	};
}

export function triggerDispute(state: UniverseState, edgeId: string, kind: 'cheat-rescue' | 'sovereign-exit', staleHeight?: number): UniverseState {
	const edge = state.accounts.find(a => a.id === edgeId);
	if (!edge) return { ...state, lastError: 'Account not found for dispute.' };
	const seq = state.seq + 1;
	const honestHeight = Math.max(edge.frameHeight, 12);
	const submittedStale = staleHeight ?? Math.max(1, honestHeight - 24);
	const gasUsed = kind === 'cheat-rescue' ? 1_840_000 : 2_420_000;
	const watchtower = state.entities.find(e => e.isWatchtower && e.online);
	const clause: ActiveClause = {
		id: `disp-${seq}`,
		kind: kind === 'cheat-rescue' ? 'dispute' : 'exit',
		label: kind === 'cheat-rescue' ? `Court.sol Counter-Proof h=${honestHeight}` : `Depository.sol Exit h=${honestHeight}`,
		amountUsd: Math.abs(edge.delta),
		hashPreview: `gas:${(gasUsed / 1_000_000).toFixed(2)}M`,
		gasLimit: MAX_DISPUTE_GAS,
	};
	const nextAccounts = state.accounts.map(a =>
		a.id === edgeId ? { ...a, disputed: kind === 'cheat-rescue', exited: kind === 'sovereign-exit', clauses: [clause, ...a.clauses.slice(0, 2)] } : a,
	);
	const beam: DisputeBeam = {
		id: `beam-${seq}`, edgeId, jurisdiction: edge.jurisdiction, kind, progress: 0,
		durationSec: kind === 'cheat-rescue' ? 3.2 : 2.6, staleHeight: submittedStale, honestHeight, gasUsed,
		...(watchtower ? { watchtowerId: watchtower.id } : {}), resolved: true,
	};
	const caption = kind === 'cheat-rescue'
		? `Stale h=${submittedStale} hit Court.sol — Watchtower countered with Hanko h=${honestHeight} (${(gasUsed / 1_000_000).toFixed(2)}M / 5M gas).`
		: `Sovereign Exit finalized on Depository.sol at h=${honestHeight} (${(gasUsed / 1_000_000).toFixed(2)}M / 5M gas). Zero funds lost.`;
	return { ...state, seq, accounts: nextAccounts, beams: [...state.beams, beam], caption, lastError: null };
}

export function stepAnimations(state: UniverseState, dtSec: number): UniverseState {
	const dt = Math.min(0.1, Math.max(0, dtSec));
	return {
		...state,
		clockSec: state.clockSec + dt,
		pulses: state.pulses
			.map(p => (p.delaySec > 0 ? { ...p, delaySec: Math.max(0, p.delaySec - dt) } : { ...p, progress: p.progress + dt / Math.max(0.05, p.durationSec) }))
			.filter(p => p.progress < 1.04),
		beams: state.beams.map(b => ({ ...b, progress: b.progress + dt / Math.max(0.1, b.durationSec) })).filter(b => b.progress < 1.15),
		bridges: state.bridges.map(br => ({ ...br, progress: br.progress + dt / Math.max(0.1, br.durationSec) })).filter(br => br.progress < 1.05),
	};
}

function applyAction(state: UniverseState, action: ScenarioAction): UniverseState {
	switch (action.type) {
		case 'caption': return state;
		case 'fund': return { ...state, entities: state.entities.map(e => (e.id === action.entityId ? { ...e, reserveUsd: e.reserveUsd + action.amount } : e)) };
		case 'open-account': return state.accounts.some(a => a.id === action.edge.id) ? state : { ...state, accounts: [...state.accounts, action.edge] };
		case 'credit-limit': return { ...state, accounts: state.accounts.map(a => (a.id === action.edgeId ? { ...a, leftCreditLimit: action.leftCreditLimit, rightCreditLimit: action.rightCreditLimit, frameHeight: a.frameHeight + 1 } : a)) };
		case 'set-online': return { ...state, entities: state.entities.map(e => (e.id === action.entityId ? { ...e, online: action.online } : e)) };
		case 'pay': return executePayment(state, action.fromId, action.toId, action.amount, action.label);
		case 'swap': return executeSwap(state, action.ethEdgeId, action.tronEdgeId, action.amount, action.label);
		case 'dispute': return triggerDispute(state, action.edgeId, action.kind, action.staleHeight);
	}
}

export function buildScenarioState(scenario: ScenarioDef, targetStepIndex: number): UniverseState {
	const clamped = Math.max(0, Math.min(scenario.steps.length - 1, targetStepIndex));
	let state: UniverseState = {
		scenarioId: scenario.id,
		stepIndex: 0,
		caption: scenario.steps[0]?.caption ?? scenario.subtitle,
		entities: scenario.entities.map(e => ({ ...e })),
		accounts: scenario.accounts.map(a => ({ ...a, clauses: [...a.clauses] })),
		pulses: [],
		beams: [],
		bridges: [],
		clockSec: 0,
		seq: 1,
		lastError: null,
	};
	for (let i = 0; i <= clamped; i++) {
		const step = scenario.steps[i];
		if (!step) break;
		for (const action of step.actions) state = applyAction(state, action);
		state = {
			...state,
			stepIndex: i,
			caption: step.caption,
			pulses: i === clamped ? state.pulses : [],
			beams: i === clamped ? state.beams : [],
			bridges: i === clamped ? state.bridges : [],
		};
	}
	return state;
}
