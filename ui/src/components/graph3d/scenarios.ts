export type GraphScenarioId = 'bank-run' | 'multihop-pay' | 'cross-j-swap' | 'bank-ma';

export type Vec3 = Readonly<{ x: number; y: number; z: number }>;

export type EntityRole = 'hub' | 'user' | 'board' | 'treasury';

export type AccountStatus = 'open' | 'locked' | 'dispute' | 'debt' | 'retired';

export type GraphEntity = Readonly<{
	id: string;
	label: string;
	sublabel: string;
	role: EntityRole;
	plane: number; // 0 = EVM primary plane, 1 = TRON secondary plane
	pos: Vec3;
	reserveUsd: number;
	reserveUnknown?: boolean | undefined;
	debtUsd: number;
	controlSharesPct?: number | undefined;
	halted?: boolean | undefined;
	disputing?: boolean | undefined;
	retiredGraceDays?: number | undefined;
}>;

export type GraphEntitySeed = Omit<GraphEntity, 'debtUsd'> & { debtUsd?: number };

export type GraphAccountTokenRow = Readonly<{
	symbol: string;
	leftCreditUnusedUsd: number;
	leftCollateralUsd: number;
	rightOwesLeftUsd: number;
	leftOwesRightUsd: number;
	rightCollateralUsd: number;
	rightCreditUnusedUsd: number;
	leftHoldUsd: number;
	rightHoldUsd: number;
}>;

export type GraphAccountBarPart = Readonly<{
	kind: 'credit' | 'collateral' | 'owed' | 'debt';
	side: 'left' | 'right';
	held: boolean;
	amountUsd: number;
}>;

export type GraphAccount = Readonly<{
	id: string;
	leftId: string;
	rightId: string;
	label: string;
	collateralUsd: number;
	creditLimitUsd: number;
	deltaUsd: number; // positive favors rightId, negative favors leftId
	status: AccountStatus;
	htlcUsd?: number;
	tokens?: readonly GraphAccountTokenRow[] | undefined;
}>;

/**
 * Derive ordered left-to-right RCPAN segments for one Account row:
 *   unused credit · left collateral · right owes left  |Δ|  left owes right · right collateral · unused credit
 * Matches frontend/src/lib/network3d/model/accountParts.ts so payments slide Δ instead of flying sticks.
 */
export function accountBarRowsUsd(account: GraphAccount): Array<{
	symbol: string;
	left: GraphAccountBarPart[];
	right: GraphAccountBarPart[];
	totalUsd: number;
}> {
	const splitHold = (
		side: 'left' | 'right',
		entries: Array<[GraphAccountBarPart['kind'], number]>,
		hold: number,
	): GraphAccountBarPart[] => {
		let rem = Math.max(0, hold);
		const out: GraphAccountBarPart[] = [];
		for (const [kind, amount] of entries) {
			if (amount <= 0) continue;
			const heldAmt = Math.min(amount, rem);
			rem -= heldAmt;
			if (heldAmt > 0) out.push({ kind, side, held: true, amountUsd: heldAmt });
			const freeAmt = amount - heldAmt;
			if (freeAmt > 0) out.push({ kind, side, held: false, amountUsd: freeAmt });
		}
		return out;
	};

	if (account.tokens && account.tokens.length > 0) {
		return account.tokens.map(row => {
			const left = splitHold('left', [
				['owed', row.rightOwesLeftUsd],
				['collateral', row.leftCollateralUsd],
				['credit', row.leftCreditUnusedUsd],
			], row.leftHoldUsd).reverse();
			const right = splitHold('right', [
				['owed', row.leftOwesRightUsd],
				['collateral', row.rightCollateralUsd],
				['credit', row.rightCreditUnusedUsd],
			], row.rightHoldUsd);
			const totalUsd = [...left, ...right].reduce((sum, p) => sum + p.amountUsd, 0);
			return { symbol: row.symbol, left, right, totalUsd };
		}).filter(row => row.totalUsd > 0);
	}

	const collateral = Math.max(0, account.collateralUsd);
	const credit = Math.max(0, account.creditLimitUsd);
	const hold = Math.max(0, account.htlcUsd ?? 0);
	const delta = account.deltaUsd;
	const owedKind: GraphAccountBarPart['kind'] = account.status === 'debt' ? 'debt' : 'owed';

	// Positive delta favors rightId; negative delta favors leftId.
	let leftCollateral = 0;
	let rightCollateral = 0;
	let rightOwesLeft = 0;
	let leftOwesRight = 0;

	if (delta <= 0) {
		const leftClaim = -delta;
		leftCollateral = Math.min(collateral, leftClaim);
		rightCollateral = Math.max(0, collateral - leftCollateral);
		rightOwesLeft = Math.max(0, leftClaim - collateral);
	} else {
		rightCollateral = Math.min(collateral, delta);
		leftCollateral = Math.max(0, collateral - rightCollateral);
		leftOwesRight = Math.max(0, delta - collateral);
	}
	const leftCreditUnused = Math.max(0, credit - leftOwesRight);
	const rightCreditUnused = Math.max(0, credit - rightOwesLeft);
	const leftHold = delta <= 0 ? hold : 0;
	const rightHold = delta > 0 ? hold : 0;

	const left = splitHold('left', [
		[owedKind, rightOwesLeft],
		['collateral', leftCollateral],
		['credit', leftCreditUnused],
	], leftHold).reverse();
	const right = splitHold('right', [
		[owedKind, leftOwesRight],
		['collateral', rightCollateral],
		['credit', rightCreditUnused],
	], rightHold);
	const totalUsd = [...left, ...right].reduce((sum, p) => sum + p.amountUsd, 0);
	return totalUsd > 0 ? [{ symbol: 'USD', left, right, totalUsd }] : [];
}

export type GraphFlow = Readonly<{
	id: string;
	fromId: string;
	toId: string;
	amountUsd: number;
	kind: 'payment' | 'htlc' | 'dispute' | 'debt' | 'control' | 'rebalance';
	label: string;
}>;

export type GraphKeyframe = Readonly<{
	t: number; // normalized timeline 0..100
	chapter: string;
	title: string;
	caption: string;
	entities: Record<string, Partial<Pick<GraphEntity, 'reserveUsd' | 'debtUsd' | 'controlSharesPct' | 'halted' | 'disputing' | 'retiredGraceDays' | 'sublabel'>>>;
	accounts: Record<string, Partial<Pick<GraphAccount, 'collateralUsd' | 'creditLimitUsd' | 'deltaUsd' | 'status' | 'htlcUsd'>>>;
	flows: readonly GraphFlow[];
}>;

export type GraphScenario = Readonly<{
	id: GraphScenarioId;
	shortLabel: string;
	title: string;
	summary: string;
	entities: readonly GraphEntitySeed[];
	accounts: readonly GraphAccount[];
	keyframes: readonly GraphKeyframe[];
}>;

export type EvaluatedGraphState = Readonly<{
	entities: GraphEntity[];
	accounts: GraphAccount[];
	flows: readonly GraphFlow[];
	chapter: string;
	title: string;
	caption: string;
	totalReserveUsd: number;
	totalCollateralUsd: number;
	totalDebtUsd: number;
	disputeCount: number;
}>;

function ringPositions(count: number, radius: number, cx: number, cy: number, cz: number, startAngle: number, arcSpan: number): Vec3[] {
	const points: Vec3[] = [];
	for (let i = 0; i < count; i += 1) {
		const ratio = count === 1 ? 0.5 : i / (count - 1);
		const angle = startAngle + ratio * arcSpan;
		points.push({
			x: cx + Math.cos(angle) * radius,
			y: cy,
			z: cz + Math.sin(angle) * radius,
		});
	}
	return points;
}

function makeBankRunScenario(): GraphScenario {
	const h1Users = ringPositions(5, 3.0, -2.55, 0, 0, Math.PI * 0.58, Math.PI * 0.84);
	const h2Users = ringPositions(5, 3.0, 2.55, 0, 0, -Math.PI * 0.42, Math.PI * 0.84);
	const entities: GraphEntitySeed[] = [
		{ id: 'H1', label: 'H1', sublabel: 'Hub · Under-reserved', role: 'hub', plane: 0, pos: { x: -2.2, y: 0.25, z: 0 }, reserveUsd: 900_000 },
		{ id: 'H2', label: 'H2', sublabel: 'Hub · Fully reserved', role: 'hub', plane: 0, pos: { x: 2.2, y: 0.25, z: 0 }, reserveUsd: 1_850_000 },
		...h1Users.map((pos, i): GraphEntity => ({
			id: `U${i + 1}`,
			label: `U${i + 1}`,
			sublabel: i < 2 ? 'Collateralized' : i < 4 ? 'Credit line' : 'High exposure',
			role: 'user',
			plane: 0,
			pos: { x: pos.x, y: -0.05 + (i % 2) * 0.14, z: pos.z },
			reserveUsd: 120_000 - i * 10_000,
			debtUsd: 0,
		})),
		...h2Users.map((pos, i): GraphEntity => ({
			id: `U${i + 6}`,
			label: `U${i + 6}`,
			sublabel: 'Solvent depositor',
			role: 'user',
			plane: 0,
			pos: { x: pos.x, y: -0.05 + (i % 2) * 0.14, z: pos.z },
			reserveUsd: 140_000 + i * 5_000,
			debtUsd: 0,
		})),
	];

	const accounts: GraphAccount[] = [
		{ id: 'H1-H2', leftId: 'H1', rightId: 'H2', label: 'Inter-hub H1–H2', collateralUsd: 600_000, creditLimitUsd: 400_000, deltaUsd: 0, status: 'open' },
		{ id: 'U1-H1', leftId: 'U1', rightId: 'H1', label: 'U1 · H1', collateralUsd: 250_000, creditLimitUsd: 50_000, deltaUsd: -180_000, status: 'open' },
		{ id: 'U2-H1', leftId: 'U2', rightId: 'H1', label: 'U2 · H1', collateralUsd: 200_000, creditLimitUsd: 80_000, deltaUsd: -140_000, status: 'open' },
		{ id: 'U3-H1', leftId: 'U3', rightId: 'H1', label: 'U3 · H1', collateralUsd: 120_000, creditLimitUsd: 280_000, deltaUsd: -240_000, status: 'open' },
		{ id: 'U4-H1', leftId: 'U4', rightId: 'H1', label: 'U4 · H1', collateralUsd: 90_000, creditLimitUsd: 300_000, deltaUsd: -260_000, status: 'open' },
		{ id: 'U5-H1', leftId: 'U5', rightId: 'H1', label: 'U5 · H1', collateralUsd: 60_000, creditLimitUsd: 420_000, deltaUsd: -380_000, status: 'open' },
		...Array.from({ length: 5 }, (_, i): GraphAccount => ({
			id: `U${i + 6}-H2`,
			leftId: `U${i + 6}`,
			rightId: 'H2',
			label: `U${i + 6} · H2`,
			collateralUsd: 260_000,
			creditLimitUsd: 100_000,
			deltaUsd: -120_000 - i * 10_000,
			status: 'open',
		})),
	];

	const keyframes: GraphKeyframe[] = [
		{
			t: 0,
			chapter: '01 · STEADY',
			title: 'Bilateral equilibrium',
			caption: 'Two Hubs serve ten depositors. Each Account tracks exact collateral, credit limit, and net delta independently.',
			entities: {},
			accounts: {},
			flows: [
				{ id: 'f1', fromId: 'U1', toId: 'H1', amountUsd: 18_000, kind: 'payment', label: 'Pay' },
				{ id: 'f2', fromId: 'H1', toId: 'H2', amountUsd: 42_000, kind: 'rebalance', label: 'Settle' },
				{ id: 'f3', fromId: 'H2', toId: 'U8', amountUsd: 24_000, kind: 'payment', label: 'Pay' },
			],
		},
		{
			t: 24,
			chapter: '02 · SHOCK',
			title: 'H1 reserve drains to 280k',
			caption: 'An external liquidity shock hits H1 free Depository reserve. U1–U5 still hold cryptographically signed Account proofs.',
			entities: {
				H1: { reserveUsd: 280_000, sublabel: 'Hub · Liquidity shock' },
			},
			accounts: {
				'H1-H2': { deltaUsd: 190_000 },
				'U5-H1': { deltaUsd: -440_000 },
			},
			flows: [
				{ id: 'f4', fromId: 'H1', toId: 'H2', amountUsd: 190_000, kind: 'payment', label: 'Outflow' },
				{ id: 'f5', fromId: 'U3', toId: 'H1', amountUsd: 35_000, kind: 'dispute', label: 'Exit req' },
			],
		},
		{
			t: 52,
			chapter: '03 · DISPUTE',
			title: 'Depositors open on-chain disputes',
			caption: 'U1–U5 freeze bilateral Accounts on the Jurisdiction. Collateral pays immediately; U1 & U2 exit 100% whole.',
			entities: {
				H1: { reserveUsd: 120_000, disputing: true, sublabel: 'Hub · Under dispute' },
				U1: { reserveUsd: 300_000, sublabel: 'Exited · 100% paid' },
				U2: { reserveUsd: 250_000, sublabel: 'Exited · 100% paid' },
				U3: { disputing: true, sublabel: 'Dispute pending' },
				U4: { disputing: true, sublabel: 'Dispute pending' },
				U5: { disputing: true, sublabel: 'Dispute pending' },
			},
			accounts: {
				'U1-H1': { status: 'locked', collateralUsd: 0, deltaUsd: 0 },
				'U2-H1': { status: 'locked', collateralUsd: 0, deltaUsd: 0 },
				'U3-H1': { status: 'dispute' },
				'U4-H1': { status: 'dispute' },
				'U5-H1': { status: 'dispute' },
			},
			flows: [
				{ id: 'f6', fromId: 'H1', toId: 'U1', amountUsd: 180_000, kind: 'dispute', label: 'Collateral' },
				{ id: 'f7', fromId: 'H1', toId: 'U2', amountUsd: 140_000, kind: 'dispute', label: 'Collateral' },
				{ id: 'f8', fromId: 'H1', toId: 'U3', amountUsd: 120_000, kind: 'dispute', label: 'Claim' },
			],
		},
		{
			t: 78,
			chapter: '04 · CASCADE',
			title: 'Unsecured credit converts to FIFO Debt',
			caption: 'H1 reserve hits zero. Shortfalls on U3, U4, and U5 record immutable FIFO Debt entries; H1 voluntary outflows freeze.',
			entities: {
				H1: { reserveUsd: 0, debtUsd: 590_000, halted: true, disputing: true, sublabel: 'Hub · FIFO Debt freeze' },
				U3: { reserveUsd: 220_000, debtUsd: 0, disputing: false, sublabel: 'Claim #1 · Partial' },
				U4: { reserveUsd: 170_000, debtUsd: 0, disputing: false, sublabel: 'Claim #2 · Debt owed' },
				U5: { reserveUsd: 140_000, debtUsd: 0, disputing: false, sublabel: 'Claim #3 · Debt owed' },
			},
			accounts: {
				'U3-H1': { status: 'debt', collateralUsd: 0, deltaUsd: -120_000 },
				'U4-H1': { status: 'debt', collateralUsd: 0, deltaUsd: -170_000 },
				'U5-H1': { status: 'debt', collateralUsd: 0, deltaUsd: -300_000 },
				'H1-H2': { status: 'locked', deltaUsd: 190_000 },
			},
			flows: [
				{ id: 'f9', fromId: 'H1', toId: 'U3', amountUsd: 120_000, kind: 'debt', label: 'FIFO #1' },
				{ id: 'f10', fromId: 'H1', toId: 'U4', amountUsd: 170_000, kind: 'debt', label: 'FIFO #2' },
				{ id: 'f11', fromId: 'H1', toId: 'U5', amountUsd: 300_000, kind: 'debt', label: 'FIFO #3' },
			],
		},
		{
			t: 100,
			chapter: '05 · CONTAINED',
			title: 'Contagion stops at H2 boundary',
			caption: 'H2 and depositors U6–U10 never share a pooled bank vault with H1. All five H2 depositors remain 100% liquid and solvent.',
			entities: {
				H1: { reserveUsd: 0, debtUsd: 590_000, halted: true, disputing: false, sublabel: 'Frozen · FIFO enforced' },
				H2: { reserveUsd: 1_850_000, sublabel: 'Hub · Isolated & solvent' },
				U6: { sublabel: '100% solvent' },
				U7: { sublabel: '100% solvent' },
				U8: { sublabel: '100% solvent' },
				U9: { sublabel: '100% solvent' },
				U10: { sublabel: '100% solvent' },
			},
			accounts: {
				'U3-H1': { status: 'debt', collateralUsd: 0, deltaUsd: -120_000 },
				'U4-H1': { status: 'debt', collateralUsd: 0, deltaUsd: -170_000 },
				'U5-H1': { status: 'debt', collateralUsd: 0, deltaUsd: -300_000 },
				'H1-H2': { status: 'locked', deltaUsd: 190_000 },
			},
			flows: [
				{ id: 'f12', fromId: 'U6', toId: 'H2', amountUsd: 12_000, kind: 'payment', label: 'Normal' },
				{ id: 'f13', fromId: 'H2', toId: 'U10', amountUsd: 12_000, kind: 'payment', label: 'Normal' },
			],
		},
	];

	return {
		id: 'bank-run',
		shortLabel: 'Bank Run',
		title: '2 Hubs · 10 Users Bank Run Cascade',
		summary: 'Under-reserved H1 defaults into FIFO Debt while H2 and all collateralized Accounts stay strictly isolated.',
		entities,
		accounts,
		keyframes,
	};
}

function makeMultihopScenario(): GraphScenario {
	const entities: GraphEntitySeed[] = [
		{ id: 'A', label: 'Alice', sublabel: 'Sender Entity', role: 'user', plane: 0, pos: { x: -4.4, y: 0, z: 0.4 }, reserveUsd: 200_000 },
		{ id: 'H1', label: 'H1', sublabel: 'Routing Hub', role: 'hub', plane: 0, pos: { x: -1.5, y: 0.35, z: -0.7 }, reserveUsd: 1_200_000 },
		{ id: 'H2', label: 'H2', sublabel: 'Exit Hub', role: 'hub', plane: 0, pos: { x: 1.5, y: 0.35, z: 0.7 }, reserveUsd: 1_400_000 },
		{ id: 'B', label: 'Bob', sublabel: 'Recipient Entity', role: 'user', plane: 0, pos: { x: 4.4, y: 0, z: -0.4 }, reserveUsd: 80_000 },
	];
	const accounts: GraphAccount[] = [
		{ id: 'A-H1', leftId: 'A', rightId: 'H1', label: 'Alice · H1', collateralUsd: 300_000, creditLimitUsd: 50_000, deltaUsd: -150_000, status: 'open' },
		{ id: 'H1-H2', leftId: 'H1', rightId: 'H2', label: 'H1 · H2', collateralUsd: 500_000, creditLimitUsd: 250_000, deltaUsd: 0, status: 'open' },
		{ id: 'H2-B', leftId: 'H2', rightId: 'B', label: 'H2 · Bob', collateralUsd: 220_000, creditLimitUsd: 100_000, deltaUsd: 40_000, status: 'open' },
	];
	return {
		id: 'multihop-pay',
		shortLabel: 'Multi-Hop',
		title: 'Atomic 3-Hop HTLC Payment & Rebalance',
		summary: 'Hash-locked conditional value cascades Alice → H1 → H2 → Bob, settles atomically on secret reveal, and rebalances.',
		entities,
		accounts,
		keyframes: [
			{
				t: 0, chapter: '01 · ROUTE', title: 'Path discovered across H1 & H2',
				caption: 'Alice computes a minimum-fee route across bilateral Hub capacity with zero on-chain settlement.',
				entities: {}, accounts: {},
				flows: [{ id: 'm1', fromId: 'A', toId: 'H1', amountUsd: 50_000, kind: 'payment', label: 'Quote' }],
			},
			{
				t: 35, chapter: '02 · LOCK', title: 'HTLC locks propagate forward',
				caption: 'All three Accounts lock 50k USDC under the same SHA-256 hashlock with strictly decreasing timelocks.',
				entities: {},
				accounts: {
					'A-H1': { status: 'locked', htlcUsd: 50_000 },
					'H1-H2': { status: 'locked', htlcUsd: 50_000 },
					'H2-B': { status: 'locked', htlcUsd: 50_000 },
				},
				flows: [
					{ id: 'm2', fromId: 'A', toId: 'H1', amountUsd: 50_000, kind: 'htlc', label: 'Lock T+3' },
					{ id: 'm3', fromId: 'H1', toId: 'H2', amountUsd: 50_000, kind: 'htlc', label: 'Lock T+2' },
					{ id: 'm4', fromId: 'H2', toId: 'B', amountUsd: 50_000, kind: 'htlc', label: 'Lock T+1' },
				],
			},
			{
				t: 70, chapter: '03 · REVEAL', title: 'Preimage settles backward',
				caption: 'Bob releases the secret preimage. Off-chain deltas update atomically in reverse order.',
				entities: { A: { reserveUsd: 150_000 }, B: { reserveUsd: 130_000 } },
				accounts: {
					'A-H1': { status: 'open', htlcUsd: 0, deltaUsd: -100_000 },
					'H1-H2': { status: 'open', htlcUsd: 0, deltaUsd: 50_000 },
					'H2-B': { status: 'open', htlcUsd: 0, deltaUsd: 90_000 },
				},
				flows: [
					{ id: 'm5', fromId: 'B', toId: 'H2', amountUsd: 50_000, kind: 'payment', label: 'Preimage' },
					{ id: 'm6', fromId: 'H2', toId: 'H1', amountUsd: 50_000, kind: 'payment', label: 'Preimage' },
					{ id: 'm7', fromId: 'H1', toId: 'A', amountUsd: 50_000, kind: 'payment', label: 'Receipt' },
				],
			},
			{
				t: 100, chapter: '04 · REBALANCE', title: 'Inter-hub delta normalized',
				caption: 'H1 and H2 batch-net the inter-hub shift while Alice and Bob hold finalized bilateral proofs.',
				entities: { A: { reserveUsd: 150_000 }, B: { reserveUsd: 130_000 } },
				accounts: {
					'A-H1': { status: 'open', htlcUsd: 0, deltaUsd: -100_000 },
					'H1-H2': { status: 'open', htlcUsd: 0, deltaUsd: 0 },
					'H2-B': { status: 'open', htlcUsd: 0, deltaUsd: 90_000 },
				},
				flows: [{ id: 'm8', fromId: 'H1', toId: 'H2', amountUsd: 50_000, kind: 'rebalance', label: 'Net 0' }],
			},
		],
	};
}

function makeCrossJScenario(): GraphScenario {
	const entities: GraphEntitySeed[] = [
		{ id: 'U-E', label: 'User · EVM', sublabel: 'Upper J-Plane', role: 'user', plane: 0, pos: { x: -3.2, y: 1.55, z: 0.4 }, reserveUsd: 180_000 },
		{ id: 'H-E', label: 'Hub · EVM', sublabel: 'USDC Market', role: 'hub', plane: 0, pos: { x: 1.8, y: 1.55, z: -0.3 }, reserveUsd: 1_500_000 },
		{ id: 'U-T', label: 'User · TRON', sublabel: 'Lower J-Plane', role: 'user', plane: 1, pos: { x: -3.2, y: -1.45, z: 0.4 }, reserveUsd: 140_000 },
		{ id: 'H-T', label: 'Hub · TRON', sublabel: 'TRX/USDT Market', role: 'hub', plane: 1, pos: { x: 1.8, y: -1.45, z: -0.3 }, reserveUsd: 1_300_000 },
	];
	const accounts: GraphAccount[] = [
		{ id: 'UE-HE', leftId: 'U-E', rightId: 'H-E', label: 'EVM Account', collateralUsd: 240_000, creditLimitUsd: 60_000, deltaUsd: -90_000, status: 'open' },
		{ id: 'UT-HT', leftId: 'U-T', rightId: 'H-T', label: 'TRON Account', collateralUsd: 210_000, creditLimitUsd: 60_000, deltaUsd: -30_000, status: 'open' },
		{ id: 'HE-HT', leftId: 'H-E', rightId: 'H-T', label: 'Cross-J Beam', collateralUsd: 400_000, creditLimitUsd: 200_000, deltaUsd: 0, status: 'open' },
	];
	return {
		id: 'cross-j-swap',
		shortLabel: 'Cross-J',
		title: 'Cross-Jurisdiction Atomic Swap (EVM ↔ TRON)',
		summary: 'Dual Jurisdiction planes synchronize an atomic swap with one shared hashlock and zero custodial bridge pool.',
		entities,
		accounts,
		keyframes: [
			{
				t: 0, chapter: '01 · PLANES', title: 'Separate Jurisdiction planes',
				caption: 'User holds independent Accounts on EVM (upper) and TRON (lower). No pooled bridge holds customer funds.',
				entities: {}, accounts: {},
				flows: [{ id: 'c1', fromId: 'H-E', toId: 'H-T', amountUsd: 25_000, kind: 'rebalance', label: 'Quote' }],
			},
			{
				t: 40, chapter: '02 · LOCK BOTH', title: 'Two-leg HTLC beam engaged',
				caption: 'EVM leg locks USDC and TRON leg locks USDT under the same cryptographic condition.',
				entities: {},
				accounts: {
					'UE-HE': { status: 'locked', htlcUsd: 40_000 },
					'UT-HT': { status: 'locked', htlcUsd: 40_000 },
					'HE-HT': { status: 'locked', htlcUsd: 40_000 },
				},
				flows: [
					{ id: 'c2', fromId: 'U-E', toId: 'H-E', amountUsd: 40_000, kind: 'htlc', label: 'Lock USDC' },
					{ id: 'c3', fromId: 'H-T', toId: 'U-T', amountUsd: 40_000, kind: 'htlc', label: 'Lock USDT' },
				],
			},
			{
				t: 80, chapter: '03 · SETTLE', title: 'All-or-nothing atomic release',
				caption: 'Secret reveal unlocks both sides simultaneously; if either leg stalls, both expire back to their owners.',
				entities: { 'U-E': { reserveUsd: 140_000 }, 'U-T': { reserveUsd: 180_000 } },
				accounts: {
					'UE-HE': { status: 'open', htlcUsd: 0, deltaUsd: -50_000 },
					'UT-HT': { status: 'open', htlcUsd: 0, deltaUsd: -70_000 },
					'HE-HT': { status: 'open', htlcUsd: 0, deltaUsd: 40_000 },
				},
				flows: [
					{ id: 'c4', fromId: 'U-E', toId: 'H-E', amountUsd: 40_000, kind: 'payment', label: 'Final' },
					{ id: 'c5', fromId: 'H-T', toId: 'U-T', amountUsd: 40_000, kind: 'payment', label: 'Final' },
				],
			},
			{
				t: 100, chapter: '04 · COMPLETE', title: 'Finalized across both planes',
				caption: 'Both bilateral Account states advance cleanly with zero counterparty bridge exposure.',
				entities: { 'U-E': { reserveUsd: 140_000 }, 'U-T': { reserveUsd: 180_000 } },
				accounts: {
					'UE-HE': { status: 'open', htlcUsd: 0, deltaUsd: -50_000 },
					'UT-HT': { status: 'open', htlcUsd: 0, deltaUsd: -70_000 },
					'HE-HT': { status: 'open', htlcUsd: 0, deltaUsd: 40_000 },
				},
				flows: [],
			},
		],
	};
}

function makeBankMAScenario(): GraphScenario {
	const entities: GraphEntitySeed[] = [
		{ id: 'BA', label: 'Bank A', sublabel: 'Acquirer · 0% C', role: 'hub', plane: 0, pos: { x: -2.9, y: 0.45, z: 0 }, reserveUsd: 2_600_000, controlSharesPct: 0 },
		{ id: 'BB', label: 'Bank B', sublabel: 'Target Entity #42', role: 'hub', plane: 0, pos: { x: 1.4, y: 0.25, z: 0 }, reserveUsd: 1_200_000, controlSharesPct: 100 },
		{ id: 'TR', label: 'Treasury', sublabel: 'Statutory Class C/D', role: 'treasury', plane: 0, pos: { x: 1.4, y: 2.0, z: -1.1 }, reserveUsd: 0, controlSharesPct: 40 },
		{ id: 'D1', label: 'Dep 1', sublabel: 'Online depositor', role: 'user', plane: 0, pos: { x: 3.9, y: -0.1, z: -1.3 }, reserveUsd: 220_000 },
		{ id: 'D2', label: 'Dep 2', sublabel: 'Offline depositor', role: 'user', plane: 0, pos: { x: 3.9, y: -0.1, z: 1.3 }, reserveUsd: 190_000 },
	];
	const accounts: GraphAccount[] = [
		{ id: 'BA-BB', leftId: 'BA', rightId: 'BB', label: 'Share Acquisition', collateralUsd: 650_000, creditLimitUsd: 0, deltaUsd: 0, status: 'open' },
		{ id: 'BB-TR', leftId: 'BB', rightId: 'TR', label: 'Treasury Lock', collateralUsd: 400_000, creditLimitUsd: 0, deltaUsd: 0, status: 'locked' },
		{ id: 'BB-D1', leftId: 'BB', rightId: 'D1', label: 'Dep 1 · Bank B', collateralUsd: 220_000, creditLimitUsd: 50_000, deltaUsd: 140_000, status: 'open' },
		{ id: 'BB-D2', leftId: 'BB', rightId: 'D2', label: 'Dep 2 · Bank B', collateralUsd: 190_000, creditLimitUsd: 50_000, deltaUsd: 130_000, status: 'open' },
	];
	return {
		id: 'bank-ma',
		shortLabel: 'Bank M&A',
		title: 'Bank A Acquires Bank B (Class C Takeover)',
		summary: 'Bank A acquires >50% circulating Class C shares, queues a 1-day CONTROL rotation, and protects offline depositors.',
		entities,
		accounts,
		keyframes: [
			{
				t: 0, chapter: '01 · PRE-DEAL', title: 'Founders hold circulating Class C',
				caption: 'Bank B serves Dep 1 and Dep 2. Remaining treasury Class C shares lock after external circulation begins.',
				entities: {}, accounts: {},
				flows: [{ id: 'g1', fromId: 'BA', toId: 'BB', amountUsd: 100_000, kind: 'control', label: 'Bid' }],
			},
			{
				t: 33, chapter: '02 · ACQUIRE', title: 'Bank A reaches 55% circulating C',
				caption: 'Snapshot votes read at t-1 prevent flash-loan capture. Secondary treasury releases wait for controlDelay.',
				entities: {
					BA: { controlSharesPct: 55, sublabel: 'Acquirer · 55% C' },
					BB: { sublabel: 'Proposal queued (1d)' },
				},
				accounts: { 'BA-BB': { status: 'locked', deltaUsd: 420_000 } },
				flows: [{ id: 'g2', fromId: 'BA', toId: 'BB', amountUsd: 420_000, kind: 'control', label: 'CONTROL >50%' }],
			},
			{
				t: 67, chapter: '03 · ROTATE', title: 'Board rotates with retired grace halo',
				caption: 'New Board activates after 1d controlDelay. Entity #42 persists, so Accounts, lending, and orderbooks never break.',
				entities: {
					BA: { controlSharesPct: 55, sublabel: 'Parent · Active' },
					BB: { retiredGraceDays: 7, sublabel: 'Rotated · 7d grace' },
					D1: { sublabel: 'Re-signed proof' },
					D2: { sublabel: 'Offline · Protected' },
				},
				accounts: {
					'BA-BB': { status: 'open', deltaUsd: 420_000 },
					'BB-D1': { status: 'open' },
					'BB-D2': { status: 'locked' },
				},
				flows: [
					{ id: 'g3', fromId: 'BB', toId: 'D1', amountUsd: 220_000, kind: 'rebalance', label: 'Refresh sig' },
				],
			},
			{
				t: 100, chapter: '04 · PROTECTED', title: 'Offline depositor counter-dispute intact',
				caption: 'Even after 7d grace, an offline depositor can counter an old dispute using the retired Board proof.',
				entities: {
					BA: { controlSharesPct: 55, sublabel: 'Parent · Solvent' },
					BB: { retiredGraceDays: 0, sublabel: 'Subsidiary · Active' },
					D2: { sublabel: 'Counter-proof valid' },
				},
				accounts: {
					'BB-D2': { status: 'open' },
				},
				flows: [
					{ id: 'g4', fromId: 'D2', toId: 'BB', amountUsd: 130_000, kind: 'dispute', label: 'Counter OK' },
				],
			},
		],
	};
}

export const GRAPH_SCENARIOS: readonly GraphScenario[] = [
	makeBankRunScenario(),
	makeMultihopScenario(),
	makeCrossJScenario(),
	makeBankMAScenario(),
];

export function getGraphScenario(id: GraphScenarioId): GraphScenario {
	const found = GRAPH_SCENARIOS.find(s => s.id === id) ?? GRAPH_SCENARIOS[0];
	if (!found) throw new Error(`GRAPH_SCENARIO_MISSING:${id}`);
	return found;
}

const lerp = (a: number, b: number, f: number): number => a + (b - a) * f;

export function evaluateScenario(scenario: GraphScenario, progress: number): EvaluatedGraphState {
	const t = Math.max(0, Math.min(100, progress));
	const firstFrame = scenario.keyframes[0];
	const lastFrame = scenario.keyframes[scenario.keyframes.length - 1];
	if (!firstFrame || !lastFrame) {
		throw new Error(`GRAPH_SCENARIO_KEYFRAMES_EMPTY:${scenario.id}`);
	}
	let prev = firstFrame;
	let next = lastFrame;
	for (let i = 0; i < scenario.keyframes.length; i += 1) {
		const frame = scenario.keyframes[i];
		if (!frame) continue;
		if (frame.t <= t) prev = frame;
		if (frame.t >= t) {
			next = frame;
			break;
		}
	}
	const span = next.t - prev.t;
	const local = span > 0 ? Math.max(0, Math.min(1, (t - prev.t) / span)) : 0;

	const entities: GraphEntity[] = scenario.entities.map(base => {
		const a = prev.entities[base.id];
		const b = next.entities[base.id];
		const baseDebt = base.debtUsd ?? 0;
		return {
			...base,
			reserveUsd: Math.round(lerp(a?.reserveUsd ?? base.reserveUsd, b?.reserveUsd ?? a?.reserveUsd ?? base.reserveUsd, local)),
			debtUsd: Math.round(lerp(a?.debtUsd ?? baseDebt, b?.debtUsd ?? a?.debtUsd ?? baseDebt, local)),
			controlSharesPct:
				base.controlSharesPct !== undefined || a?.controlSharesPct !== undefined || b?.controlSharesPct !== undefined
					? Math.round(lerp(a?.controlSharesPct ?? base.controlSharesPct ?? 0, b?.controlSharesPct ?? a?.controlSharesPct ?? base.controlSharesPct ?? 0, local))
					: undefined,
			halted: (local > 0.5 ? b?.halted : a?.halted) ?? a?.halted ?? base.halted,
			disputing: (local > 0.5 ? b?.disputing : a?.disputing) ?? a?.disputing ?? base.disputing,
			retiredGraceDays: (local > 0.5 ? b?.retiredGraceDays : a?.retiredGraceDays) ?? a?.retiredGraceDays ?? base.retiredGraceDays,
			sublabel: (local > 0.5 ? b?.sublabel : a?.sublabel) ?? a?.sublabel ?? base.sublabel,
		};
	});

	// Give every bar in the bank-run scenario live debt magnitude during debt status
	// so FIFO Debt bars scale viscerally next to Reserves and collateral.
	const accounts: GraphAccount[] = scenario.accounts.map(base => {
		const a = prev.accounts[base.id];
		const b = next.accounts[base.id];
		return {
			...base,
			collateralUsd: Math.round(lerp(a?.collateralUsd ?? base.collateralUsd, b?.collateralUsd ?? a?.collateralUsd ?? base.collateralUsd, local)),
			creditLimitUsd: Math.round(lerp(a?.creditLimitUsd ?? base.creditLimitUsd, b?.creditLimitUsd ?? a?.creditLimitUsd ?? base.creditLimitUsd, local)),
			deltaUsd: Math.round(lerp(a?.deltaUsd ?? base.deltaUsd, b?.deltaUsd ?? a?.deltaUsd ?? base.deltaUsd, local)),
			htlcUsd: Math.round(lerp(a?.htlcUsd ?? base.htlcUsd ?? 0, b?.htlcUsd ?? a?.htlcUsd ?? base.htlcUsd ?? 0, local)),
			status: (local > 0.5 ? b?.status : a?.status) ?? a?.status ?? base.status,
		};
	});

	const active = local >= 0.85 ? next : prev;
	return {
		entities,
		accounts,
		flows: active.flows,
		chapter: active.chapter,
		title: active.title,
		caption: active.caption,
		totalReserveUsd: entities.reduce((sum, e) => sum + e.reserveUsd, 0),
		totalCollateralUsd: accounts.reduce((sum, a) => sum + a.collateralUsd, 0),
		totalDebtUsd: entities.reduce((sum, e) => sum + e.debtUsd, 0),
		disputeCount: accounts.filter(a => a.status === 'dispute' || a.status === 'debt').length,
	};
}

export type Camera3D = Readonly<{
	yaw: number;
	pitch: number;
	distance: number;
}>;

export type ProjectedPoint = Readonly<{
	x: number;
	y: number;
	depth: number;
	scale: number;
}>;

const ZERO_TARGET: Vec3 = { x: 0, y: 0, z: 0 };

/** Geometric centroid of a node set, used as the stable orbit pivot. */
export function computeGraphCentroid(entities: readonly Pick<GraphEntity, 'pos'>[]): Vec3 {
	if (entities.length === 0) return ZERO_TARGET;
	let x = 0;
	let y = 0;
	let z = 0;
	for (const entity of entities) {
		x += entity.pos.x;
		y += entity.pos.y;
		z += entity.pos.z;
	}
	const inv = 1 / entities.length;
	return { x: x * inv, y: y * inv, z: z * inv };
}

/**
 * Computes a fitted camera distance so every node (including max radius + label
 * padding) stays inside the unobstructed viewport rectangle `freeWidth × freeHeight`.
 */
export function fitCameraDistance(
	entities: readonly Pick<GraphEntity, 'pos'>[],
	camera: Pick<Camera3D, 'yaw' | 'pitch'>,
	target: Vec3,
	freeWidth: number,
	freeHeight: number,
	pad = 62,
): number {
	const w = Math.max(1, freeWidth);
	const h = Math.max(1, freeHeight);
	const halfW = Math.max(24, w * 0.5 - pad);
	const halfH = Math.max(24, h * 0.5 - pad);
	const fov = Math.min(w, h) * 0.92;
	const cosY = Math.cos(camera.yaw);
	const sinY = Math.sin(camera.yaw);
	const cosP = Math.cos(camera.pitch);
	const sinP = Math.sin(camera.pitch);

	let required = 4.5;
	for (const entity of entities) {
		const dx = entity.pos.x - target.x;
		const dy = entity.pos.y - target.y;
		const dz = entity.pos.z - target.z;
		const rx = dx * cosY - dz * sinY;
		const rz = dx * sinY + dz * cosY;
		const ry = dy * cosP - rz * sinP;
		const k = dy * sinP + rz * cosP;
		const distX = (Math.abs(rx) * fov) / halfW - k;
		const distY = (Math.abs(ry) * fov) / halfH - k;
		required = Math.max(required, distX, distY);
	}
	return Math.max(4.5, Math.min(20, required));
}

export function projectPoint3D(
	point: Vec3,
	camera: Camera3D,
	width: number,
	height: number,
	target: Vec3 = ZERO_TARGET,
): ProjectedPoint {
	const cosY = Math.cos(camera.yaw);
	const sinY = Math.sin(camera.yaw);
	const cosP = Math.cos(camera.pitch);
	const sinP = Math.sin(camera.pitch);

	const dx = point.x - target.x;
	const dy = point.y - target.y;
	const dz = point.z - target.z;
	const rx = dx * cosY - dz * sinY;
	const rz = dx * sinY + dz * cosY;
	const ry = dy * cosP - rz * sinP;
	const depth = dy * sinP + rz * cosP + camera.distance;
	const safeDepth = Math.max(0.8, depth);
	const fov = Math.min(width, height) * 0.92;
	const scale = fov / safeDepth;
	return {
		x: width * 0.5 + rx * scale,
		y: height * 0.5 - ry * scale,
		depth: safeDepth,
		scale,
	};
}

export function formatUsdCompact(value: number): string {
	const abs = Math.abs(value);
	const sign = value < 0 ? '-' : '';
	if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
	if (abs >= 1_000) return `${sign}$${Math.round(abs / 1_000)}k`;
	return `${sign}$${Math.round(abs)}`;
}
