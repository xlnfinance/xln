import { describe, expect, test } from 'bun:test';
import {
	addAccount,
	addEntity,
	buildScenarioState,
	canonicalPair,
	edgeCapacity,
	executePayment,
	executeSwap,
	findPaymentRoute,
	isWithinRcpan,
	MAX_DISPUTE_GAS,
	rcpanBounds,
	shiftEdgeDelta,
	stepAnimations,
	triggerDispute,
} from './engine';
import { getScenarioById, SCENARIOS } from './scenarios';

describe('XLN Universe deterministic engine', () => {
	test('enforces exact RCPAN bounds and lexicographic canonical pair ordering', () => {
		expect(canonicalPair('zebra', 'alice')).toEqual(['alice', 'zebra']);
		const sc = getScenarioById('bilateral-rcpan');
		const state = buildScenarioState(sc, 0);
		const edge = state.accounts[0];
		expect(edge).toBeDefined();
		if (!edge) return;

		const bounds = rcpanBounds(edge);
		expect(bounds.minDelta).toBe(-2_000);
		expect(bounds.maxDelta).toBe(12_000);
		expect(isWithinRcpan(edge, -2_000)).toBe(true);
		expect(isWithinRcpan(edge, 12_000)).toBe(true);
		expect(isWithinRcpan(edge, -2_001)).toBe(false);
		expect(isWithinRcpan(edge, 12_001)).toBe(false);

		// Capacity from left->right is delta + leftCreditLimit = 8_000 + 2_000 = 10_000
		expect(edgeCapacity(edge, 'alice', 'bob')).toBe(10_000);
		// Capacity from right->left is collateral + rightCreditLimit - delta = 12_000 - 8_000 = 4_000
		expect(edgeCapacity(edge, 'bob', 'alice')).toBe(4_000);
		expect(shiftEdgeDelta(edge, 'alice', 'bob', 10_001)).toBeNull();
		const shifted = shiftEdgeDelta(edge, 'alice', 'bob', 10_000);
		expect(shifted?.delta).toBe(-2_000);
		expect(shifted?.frameHeight).toBe(edge.frameHeight + 1);
	});

	test('routes multi-hop HTLC payment along shortest capacity path and conserves value across hubs', () => {
		const sc = getScenarioById('multihop-htlc');
		const s0 = buildScenarioState(sc, 0);
		const route = findPaymentRoute(s0, 'alice', 'merch', 2_400);
		expect(route?.length).toBe(3);

		const s1 = executePayment(s0, 'alice', 'merch', 2_400);
		expect(s1.lastError).toBeNull();
		const e1 = s1.accounts.find(a => a.id === 'acc-a-ha');
		const e2 = s1.accounts.find(a => a.id === 'acc-ha-hb');
		const e3 = s1.accounts.find(a => a.id === 'acc-hb-m');
		expect(e1?.delta).toBe(6_500 - 2_400);
		expect(e2?.delta).toBe(12_000 - 2_400);
		expect(e3?.delta).toBe(7_500 - 2_400);
		// 3 lock pulses + 3 preimage reveal pulses
		expect(s1.pulses.length).toBe(6);

		// Hub Alpha net position change: received +2400 from Alice, sent -2400 to Hub Beta => exact 0 net change
		const hubAlphaNetChange = (6_500 - (e1?.delta ?? 0)) - (12_000 - (e2?.delta ?? 0));
		expect(hubAlphaNetChange).toBe(0);

		// Rejects payment exceeding bottleneck capacity
		const fail = executePayment(s0, 'alice', 'merch', 50_000);
		expect(fail.lastError).not.toBeNull();
	});

	test('executes Cross-J Atomic Swap across Ethereum and TRON via ClauseEvaluator Pull + HashLadder', () => {
		const sc = getScenarioById('cross-j-swap');
		const s0 = buildScenarioState(sc, 0);
		const s1 = executeSwap(s0, 'acc-eth-swap', 'acc-trn-swap', 4_500);
		expect(s1.lastError).toBeNull();
		const ethEdge = s1.accounts.find(a => a.id === 'acc-eth-swap');
		const tronEdge = s1.accounts.find(a => a.id === 'acc-trn-swap');
		expect(ethEdge?.jurisdiction).toBe('ethereum');
		expect(tronEdge?.jurisdiction).toBe('tron');
		expect(ethEdge?.delta).toBe(14_000 - 4_500);
		expect(tronEdge?.delta).toBe(11_000 + 4_500);
		expect(s1.bridges.length).toBe(1);
		expect(s1.pulses.length).toBe(4);
		expect(ethEdge?.clauses[0]?.kind).toBe('hashladder');
	});

	test('supports zero-prefund merchant credit acceptance inside explicit credit envelope', () => {
		const sc = getScenarioById('merchant-credit');
		const s0 = buildScenarioState(sc, 0);
		// Before credit limit, merchant cannot receive
		expect(findPaymentRoute(s0, 'buyer-1', 'shop', 1_400)).toBeNull();
		// After step 1 (credit extended), step 2 & 3 succeed with $0 collateral
		const s3 = buildScenarioState(sc, 3);
		const shopEdge = s3.accounts.find(a => a.id === 'acc-hub-shop');
		expect(shopEdge?.collateral).toBe(0);
		expect(shopEdge?.leftCreditLimit).toBe(5_000);
		expect(shopEdge?.delta).toBe(-3_300);
		expect(shopEdge ? isWithinRcpan(shopEdge, shopEdge.delta) : false).toBe(true);
	});

	test('enforces Watchtower rescue and Sovereign Hub Exit strictly within 5M gas', () => {
		const rescueSc = getScenarioById('watchtower-rescue');
		const r2 = buildScenarioState(rescueSc, 2);
		expect(r2.beams.length).toBe(1);
		const beam = r2.beams[0];
		expect(beam?.kind).toBe('cheat-rescue');
		expect(beam?.staleHeight).toBe(12);
		expect(beam?.honestHeight).toBe(48);
		expect(beam?.gasUsed ?? Infinity).toBeLessThanOrEqual(MAX_DISPUTE_GAS);
		expect(beam?.watchtowerId).toBe('tower');

		const exitSc = getScenarioById('sovereign-exit');
		const e3 = buildScenarioState(exitSc, 3);
		expect(e3.entities.find(e => e.id === 'hub-x')?.online).toBe(false);
		expect(e3.accounts.every(a => a.exited)).toBe(true);
		expect(e3.beams[0]?.gasUsed ?? Infinity).toBeLessThanOrEqual(MAX_DISPUTE_GAS);
	});

	test('sandbox entity/account creation, dispute, animation decay, and deterministic scrubbing across all 6 scenarios', () => {
		expect(SCENARIOS.length).toBe(6);
		for (const sc of SCENARIOS) {
			for (let step = 0; step < sc.steps.length; step++) {
				const a = buildScenarioState(sc, step);
				const b = buildScenarioState(sc, step);
				expect(a.lastError).toBeNull();
				expect(a.accounts.map(x => x.delta)).toEqual(b.accounts.map(x => x.delta));
				for (const edge of a.accounts) {
					expect(edge.leftId < edge.rightId).toBe(true);
					expect(isWithinRcpan(edge, edge.delta)).toBe(true);
				}
			}
		}

		let st = buildScenarioState(getScenarioById('bilateral-rcpan'), 0);
		st = addEntity(st, { label: 'Zurich Bank', role: 'bank', jurisdiction: 'tron', x: 1.5, z: 2.0 });
		const newId = st.entities[st.entities.length - 1]?.id ?? '';
		st = addAccount(st, 'alice', newId, { collateral: 10_000, leftCreditLimit: 1_000, rightCreditLimit: 1_000 });
		expect(st.lastError).toBeNull();
		const newEdge = st.accounts[st.accounts.length - 1];
		expect(newEdge).toBeDefined();
		if (newEdge) {
			st = triggerDispute(st, newEdge.id, 'cheat-rescue');
			expect(st.beams.length).toBe(1);
			// Animations settle cleanly after advancing time
			for (let i = 0; i < 60; i++) st = stepAnimations(st, 0.08);
			expect(st.beams.length).toBe(0);
		}
	});
});
