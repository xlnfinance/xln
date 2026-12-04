import type { AccountEdge, EntityNode, EntityRole, JurisdictionId, ScenarioDef } from './types';

function node(
	id: string,
	label: string,
	role: EntityRole,
	jurisdiction: JurisdictionId,
	x: number,
	z: number,
	reserveUsd: number,
	hankoThreshold = '1/1',
	isWatchtower = false,
): EntityNode {
	return { id, label, role, jurisdiction, x, z, hankoThreshold, reserveUsd, online: true, ...(isWatchtower ? { isWatchtower: true } : {}) };
}

function acct(
	id: string,
	leftId: string,
	rightId: string,
	jurisdiction: JurisdictionId,
	collateral: number,
	delta: number,
	leftCreditLimit: number,
	rightCreditLimit: number,
	frameHeight: number,
): AccountEdge {
	return {
		id,
		leftId,
		rightId,
		jurisdiction,
		asset: jurisdiction === 'tron' ? 'USDT-TRC20' : 'USDT',
		collateral,
		leftCreditLimit,
		rightCreditLimit,
		delta,
		frameHeight,
		disputed: false,
		exited: false,
		clauses: [],
	};
}

export const SCENARIOS: readonly ScenarioDef[] = [
	{
		id: 'bilateral-rcpan',
		index: 1,
		shortTitle: 'Bilateral RCPAN',
		title: 'Bilateral Payment & RCPAN Invariant',
		subtitle: 'Exact −leftCredit ≤ Δ ≤ collateral + rightCredit with zero L1 gas.',
		entities: [
			node('alice', 'Alice', 'user', 'ethereum', -3.2, 0.4, 12_000),
			node('bob', 'Bob', 'merchant', 'ethereum', 3.2, -0.4, 8_000),
			node('hub-ref', 'Clearing Hub', 'hub', 'ethereum', 0.0, -2.5, 90_000, '2/3'),
		],
		accounts: [acct('acc-alice-bob', 'alice', 'bob', 'ethereum', 10_000, 8_000, 2_000, 2_000, 4)],
		steps: [
			{ title: 'Collateral Anchored', badge: 'J → A', caption: 'Depository.sol locks $10,000 bilateral collateral. Δ sits at +$8,000 inside [−$2k, +$12k] RCPAN bounds.', actions: [{ type: 'caption' }] },
			{ title: 'Secured Payment ($3.5k)', badge: 'OFF-CHAIN', caption: 'Alice pays Bob $3,500 off-chain. Signed Hanko frame h=5 shifts Δ to +$4,500 strictly within secured collateral.', actions: [{ type: 'pay', fromId: 'alice', toId: 'bob', amount: 3_500 }] },
			{ title: 'Credit Envelope ($5.5k)', badge: 'CREDIT', caption: 'Alice sends $5,500 more. Δ crosses 0 to −$1,000, entering Bob’s $2,000 unsecured credit limit seamlessly.', actions: [{ type: 'pay', fromId: 'alice', toId: 'bob', amount: 5_500 }] },
			{ title: 'Instant Netting ($2.5k)', badge: 'REBALANCE', caption: 'Bob pays Alice $2,500 back. Δ rebounds to +$1,500 inside secured collateral — zero on-chain gas.', actions: [{ type: 'pay', fromId: 'bob', toId: 'alice', amount: 2_500 }] },
		],
	},
	{
		id: 'multihop-htlc',
		index: 2,
		shortTitle: 'Multi-Hop HTLC',
		title: 'Multi-Hop Hub Routing',
		subtitle: 'Alice → Hub Alpha → Hub Beta → Atelier Watch via HTLC hashlock & preimage reveal.',
		entities: [
			node('alice', 'Alice', 'user', 'ethereum', -4.2, 0.9, 15_000),
			node('hub-a', 'Hub Alpha', 'hub', 'ethereum', -1.4, -1.0, 140_000, '2/3'),
			node('hub-b', 'Hub Beta', 'hub', 'ethereum', 1.5, -0.9, 125_000, '2/3'),
			node('merch', 'Atelier Watch', 'merchant', 'ethereum', 4.2, 0.9, 22_000),
		],
		accounts: [
			acct('acc-a-ha', 'alice', 'hub-a', 'ethereum', 8_000, 6_500, 1_000, 1_000, 8),
			acct('acc-ha-hb', 'hub-a', 'hub-b', 'ethereum', 20_000, 12_000, 5_000, 5_000, 19),
			acct('acc-hb-m', 'hub-b', 'merch', 'ethereum', 10_000, 7_500, 2_000, 2_000, 14),
		],
		steps: [
			{ title: '3-Hop Clearing Corridor', badge: 'TOPOLOGY', caption: 'Alice has no direct account with Atelier Watch; Hub Alpha and Hub Beta bridge bilateral liquidity with zero custody.', actions: [{ type: 'caption' }] },
			{ title: 'HTLC Lock & Reveal ($2.4k)', badge: 'HTLC', caption: 'Gold hashlock propagates Alice → Hub Alpha → Hub Beta → Merchant; emerald preimage shifts Δ across all 3 edges atomically.', actions: [{ type: 'pay', fromId: 'alice', toId: 'merch', amount: 2_400 }] },
			{ title: 'Repeat Settlement ($1.8k)', badge: 'NET-ZERO', caption: 'Second $1,800 payment clears in milliseconds. Intermediate hubs remain strictly value-conserved across every hop.', actions: [{ type: 'pay', fromId: 'alice', toId: 'merch', amount: 1_800 }] },
			{ title: 'Reverse Return ($900)', badge: 'RETURN', caption: 'Merchant issues a $900 refund back to Alice along the same 3-hop path, restoring bilateral hub liquidity.', actions: [{ type: 'pay', fromId: 'merch', toId: 'alice', amount: 900 }] },
		],
	},
	{
		id: 'cross-j-swap',
		index: 3,
		shortTitle: 'Cross-J Swap',
		title: 'Cross-J Atomic Swap (EVM ↔ TRON)',
		subtitle: 'Ethereum USDT ↔ TRON USDT-TRC20 via ClauseEvaluator Pull + HashLadder.',
		entities: [
			node('desk-eth', 'ETH Treasury', 'exchange', 'ethereum', -3.2, -1.4, 240_000, '3/5'),
			node('mm-eth', 'Solver (EVM)', 'hub', 'ethereum', 2.2, -1.4, 180_000, '2/3'),
			node('mm-trn', 'Solver (TVM)', 'hub', 'tron', 2.2, 1.6, 180_000, '2/3'),
			node('trader', 'TRON Trader', 'user', 'tron', -3.2, 1.6, 45_000),
		],
		accounts: [
			acct('acc-eth-swap', 'desk-eth', 'mm-eth', 'ethereum', 20_000, 14_000, 4_000, 4_000, 11),
			acct('acc-trn-swap', 'mm-trn', 'trader', 'tron', 20_000, 11_000, 4_000, 4_000, 9),
		],
		steps: [
			{ title: 'Dual-Jurisdiction Strata', badge: 'EVM ↔ TVM', caption: 'Ethereum and TRON J-planes operate independently, each anchored by Depository.sol and ClauseEvaluator.sol.', actions: [{ type: 'caption' }] },
			{ title: 'HashLadder Swap ($4.5k)', badge: 'ATOMIC', caption: 'ClauseEvaluator Pull binds EVM USDT and TRON USDT-TRC20 to one HashLadder secret — both legs settle atomically.', actions: [{ type: 'swap', ethEdgeId: 'acc-eth-swap', tronEdgeId: 'acc-trn-swap', amount: 4_500 }] },
			{ title: 'Batch Rebalance ($3.0k)', badge: 'PULL', caption: 'Second $3,000 cross-plane swap completes with zero custodial bridge, wrapped token, or cross-J fungible collateral.', actions: [{ type: 'swap', ethEdgeId: 'acc-eth-swap', tronEdgeId: 'acc-trn-swap', amount: 3_000 }] },
			{ title: 'Continuous Netting ($2.0k)', badge: 'SETTLED', caption: 'Final $2,000 tranche clears across both strata while keeping both Accounts strictly inside collateral bounds.', actions: [{ type: 'swap', ethEdgeId: 'acc-eth-swap', tronEdgeId: 'acc-trn-swap', amount: 2_000 }] },
		],
	},
	{
		id: 'merchant-credit',
		index: 4,
		shortTitle: 'Zero-Prefund Credit',
		title: 'Zero-Prefund Merchant Credit',
		subtitle: 'Merchant receives instantly with $0 upfront capital by extending explicit credit to a Hub.',
		entities: [
			node('buyer-1', 'Customer A', 'user', 'ethereum', -3.8, 1.2, 6_000),
			node('buyer-2', 'Customer B', 'user', 'ethereum', -3.8, -1.2, 5_500),
			node('hub-m', 'Acquiring Hub', 'hub', 'ethereum', -0.2, 0.0, 150_000, '2/3'),
			node('shop', 'Zero-Prefund Cafe', 'merchant', 'ethereum', 3.6, 0.0, 0),
		],
		accounts: [
			acct('acc-b1-hub', 'buyer-1', 'hub-m', 'ethereum', 4_000, 3_500, 500, 500, 6),
			acct('acc-b2-hub', 'buyer-2', 'hub-m', 'ethereum', 4_000, 3_200, 500, 500, 5),
			acct('acc-hub-shop', 'hub-m', 'shop', 'ethereum', 0, 0, 0, 0, 1),
		],
		steps: [
			{ title: 'Zero Capital Onboarding', badge: '$0 LOCKED', caption: 'Zero-Prefund Cafe opens a bilateral account with Acquiring Hub at $0 collateral and $0 credit limit.', actions: [{ type: 'caption' }] },
			{ title: 'Merchant Extends $5k Credit', badge: 'CREDIT LIMIT', caption: 'Merchant signs leftCreditLimit = $5,000 for Hub (dashed amber bar), immediately unlocking $5,000 receive capacity.', actions: [{ type: 'credit-limit', edgeId: 'acc-hub-shop', leftCreditLimit: 5_000, rightCreditLimit: 0 }] },
			{ title: 'Customer A Pays $1,400', badge: 'INSTANT', caption: 'Customer A settles $1,400 via Hub. Δ moves to −$1,400 inside the amber credit envelope with zero merchant capital.', actions: [{ type: 'pay', fromId: 'buyer-1', toId: 'shop', amount: 1_400 }] },
			{ title: 'Customer B Pays $1,900', badge: 'VOLUME', caption: 'Second sale brings Merchant receivable to $3,300 (Δ = −$3,300), ready for periodic Depository settlement.', actions: [{ type: 'pay', fromId: 'buyer-2', toId: 'shop', amount: 1_900 }] },
		],
	},
	{
		id: 'watchtower-rescue',
		index: 5,
		shortTitle: 'Watchtower Rescue',
		title: 'Cheater Dispute & Watchtower Rescue',
		subtitle: 'Stale frame broadcast to Court.sol countered by Watchtower Hanko proof within 5M gas.',
		entities: [
			node('alice', 'Alice', 'user', 'ethereum', -3.2, 0.7, 18_000),
			node('rogue', 'Rogue Counterparty', 'bank', 'ethereum', 3.0, 0.7, 25_000),
			node('tower', 'Watchtower', 'hub', 'ethereum', -0.1, -2.2, 60_000, '2/3', true),
		],
		accounts: [
			acct('acc-alice-rogue', 'alice', 'rogue', 'ethereum', 12_000, 9_800, 1_000, 1_000, 48),
			acct('acc-alice-tower', 'alice', 'tower', 'ethereum', 2_000, 1_000, 0, 0, 16),
		],
		steps: [
			{ title: 'Honest Frame h=48', badge: 'PROTECTED', caption: 'Alice holds $9,800 of $12,000 bilateral collateral at Hanko height h=48; Watchtower mirrors the encrypted proof.', actions: [{ type: 'caption' }] },
			{ title: 'Alice Goes Offline', badge: 'OFFLINE', caption: 'Alice disconnects. Rogue Counterparty sees a window to replay an obsolete state frame on-chain.', actions: [{ type: 'set-online', entityId: 'alice', online: false }] },
			{ title: 'Stale Cheat → Watchtower Rescue', badge: 'COURT.SOL', caption: 'Crimson beam: Rogue submits stale h=12 to Court.sol. Watchtower counters with Hanko h=48 — Depository enforces honest Δ (1.84M / 5M gas).', actions: [{ type: 'dispute', edgeId: 'acc-alice-rogue', kind: 'cheat-rescue', staleHeight: 12 }] },
			{ title: 'Funds Enforced On-Chain', badge: 'RESCUED', caption: 'Alice reconnects with 100% of $9,800 collateral preserved on Depository.sol. The cheat failed deterministically.', actions: [{ type: 'set-online', entityId: 'alice', online: true }] },
		],
	},
	{
		id: 'sovereign-exit',
		index: 6,
		shortTitle: 'Sovereign Hub Exit',
		title: 'Sovereign Hub Exit (5M Gas)',
		subtitle: 'Hub vanishes — users unilaterally exit to Depository.sol with signed proofs, zero lost funds.',
		entities: [
			node('alice', 'Alice', 'user', 'ethereum', -3.7, -1.1, 9_000),
			node('carol', 'Carol', 'user', 'ethereum', -3.7, 1.5, 11_000),
			node('dave', 'Dave (TVM)', 'merchant', 'tron', 3.7, 1.2, 14_000),
			node('hub-x', 'Clearing Hub X', 'hub', 'ethereum', 0.1, 0.0, 180_000, '2/3'),
		],
		accounts: [
			acct('acc-alice-hub', 'alice', 'hub-x', 'ethereum', 10_000, 7_200, 500, 500, 34),
			acct('acc-carol-hub', 'carol', 'hub-x', 'ethereum', 12_000, 8_600, 500, 500, 29),
			acct('acc-dave-hub', 'dave', 'hub-x', 'tron', 15_000, 11_400, 1_000, 1_000, 41),
		],
		steps: [
			{ title: 'Live Sovereign Network', badge: 'ACTIVE', caption: 'Alice, Carol, and Dave transact via Clearing Hub X while retaining signed bilateral Hanko frames locally.', actions: [{ type: 'caption' }] },
			{ title: 'Hub X Vanishes', badge: 'OFFLINE', caption: 'Clearing Hub X goes dark permanently. Users retain cryptographic ownership of every dollar of locked collateral.', actions: [{ type: 'set-online', entityId: 'hub-x', online: false }] },
			{ title: 'EVM Unilateral Exits', badge: 'EXIT <5M', caption: 'Alice ($7,200) and Carol ($8,600) submit signed frames to Ethereum Depository.sol — finalized under 5M gas each.', actions: [{ type: 'dispute', edgeId: 'acc-alice-hub', kind: 'sovereign-exit' }, { type: 'dispute', edgeId: 'acc-carol-hub', kind: 'sovereign-exit' }] },
			{ title: 'TRON Exit & Full Recovery', badge: 'ZERO LOSS', caption: 'Dave unilaterally exits $11,400 on TRON Depository.sol. Every sovereign participant recovered 100% with zero hub help.', actions: [{ type: 'dispute', edgeId: 'acc-dave-hub', kind: 'sovereign-exit' }] },
		],
	},
];

export function getScenarioById(id: string): ScenarioDef {
	const found = SCENARIOS.find(s => s.id === id);
	if (found) return found;
	const first = SCENARIOS[0];
	if (!first) throw new Error('SCENARIOS_EMPTY');
	return first;
}
