import { accountBarRowsUsd, type EvaluatedGraphState, type GraphAccount, type GraphAccountBarPart } from './scenarios';

export type Vec3 = Readonly<{ x: number; y: number; z: number }>;

export type ReserveShape = 'stick' | 'ingots' | 'sphere';

export const SLOTS = [
	'left:credit:free',
	'left:credit:held',
	'left:collateral:free',
	'left:collateral:held',
	'left:owed:free',
	'left:owed:held',
	'right:owed:held',
	'right:owed:free',
	'right:collateral:held',
	'right:collateral:free',
	'right:credit:held',
	'right:credit:free',
] as const;

export type SlotName = (typeof SLOTS)[number];
export const MARKER_AT = 6;

export const slotIndexOf = (
	side: 'left' | 'right',
	kind: 'credit' | 'collateral' | 'owed' | 'debt',
	held: boolean,
): number => {
	const mapped = kind === 'debt' ? 'owed' : kind;
	const name = `${side}:${mapped}:${held ? 'held' : 'free'}` as SlotName;
	const idx = SLOTS.indexOf(name);
	if (idx < 0) throw new Error(`UNKNOWN_SLOT:${name}`);
	return idx;
};

export type BarRow = {
	id: string;
	tokenId: number;
	/** Exactly 12 world lengths aligned with `SLOTS`. */
	lengths: readonly number[];
	/** Exactly 12 flags: segment was shortened to fit available span. */
	cut: readonly boolean[];
	/** Unused credit was shortened to fit available span. */
	short?: boolean;
	/** Debt bar (rendered solid red). */
	debt?: boolean;
	/** Symbol tag when hover/selected or multi-currency. */
	symbol?: string;
};

export type Column = {
	id: string;
	tokenId: number;
	kind: 'reserve' | 'debt';
	/** World heights. For debt: FIFO order, queue head at index 0 (bottom). */
	segments: readonly number[];
	cut: boolean;
};

export type LabelTone = 'ink' | 'muted' | 'secured' | 'debt' | 'owed';
export type LabelLine = { text: string; tone: LabelTone; strong?: boolean };

export type Label = {
	lines: readonly LabelLine[];
	tone: 'ink' | 'secured' | 'debt';
	rank: number;
	always: boolean;
};

export type EntityPiece = {
	id: string;
	role: 'hub' | 'person' | 'crowd' | 'treasury' | 'board';
	plane: number;
	pos: Vec3;
	radius: number;
	columns: readonly Column[];
	reserveKnown: boolean;
	debtsKnown: boolean;
	/** Signer copies at newest height (true = current, false = behind). */
	copies: readonly boolean[];
	disputing: boolean;
	halted: boolean;
	active: boolean;
	/** Optional runtime ownership ring color (when Colour by node is on). */
	ring: string | null;
	label: Label;
};

export type AccountPiece = {
	id: string;
	leftId: string;
	rightId: string;
	rows: readonly BarRow[];
	state: 'open' | 'dispute' | 'closed';
	indebted: boolean;
	disagrees: boolean;
	active: boolean;
	/** Optional label shown when active / selected / hovered or small graph. */
	label: Label;
	/** Show label even when not hovered/selected. */
	speak: boolean;
};

export type PlanePiece = {
	id: string;
	label: string;
	y: number;
	x: number;
	z: number;
	width: number;
	depth: number;
};

export type GraphState = {
	key: string;
	split: boolean;
	reserves: ReserveShape;
	planes: readonly PlanePiece[];
	entities: readonly EntityPiece[];
	accounts: readonly AccountPiece[];
	links: ReadonlyArray<readonly [string, string]>;
};

export const emptyLengths = (): number[] => Array(SLOTS.length).fill(0);
export const emptyCuts = (): boolean[] => Array(SLOTS.length).fill(false);

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const clamp01 = (t: number): number => Math.max(0, Math.min(1, t));

const tweenNumbers = (from: readonly number[], to: readonly number[], t: number): number[] => {
	const len = Math.max(from.length, to.length);
	return Array.from({ length: len }, (_, i) => lerp(from[i] ?? 0, to[i] ?? 0, t));
};

/**
 * Linearly interpolate 12 bar lengths and column heights between two GraphStates
 * sharing the same `key`. Structure, labels, flags, and cuts switch immediately
 * so numeric readouts always match the recorded frame.
 */
export const tweenState = (from: GraphState, to: GraphState, rawT: number): GraphState => {
	const t = clamp01(rawT);
	if (t >= 1 || from.key !== to.key) return to;
	if (t <= 0) return from;
	const prevEntities = new Map(from.entities.map(e => [e.id, e]));
	const prevAccounts = new Map(from.accounts.map(a => [a.id, a]));
	return {
		...to,
		entities: to.entities.map(entity => {
			const old = prevEntities.get(entity.id);
			if (!old) return entity;
			const oldCols = new Map(old.columns.map(c => [c.id, c]));
			return {
				...entity,
				pos: {
					x: lerp(old.pos.x, entity.pos.x, t),
					y: lerp(old.pos.y, entity.pos.y, t),
					z: lerp(old.pos.z, entity.pos.z, t),
				},
				columns: entity.columns.map(col => {
					const oldCol = oldCols.get(col.id);
					if (!oldCol) return { ...col, segments: col.segments.map(s => s * t) };
					return { ...col, segments: tweenNumbers(oldCol.segments, col.segments, t) };
				}),
			};
		}),
		accounts: to.accounts.map(account => {
			const old = prevAccounts.get(account.id);
			if (!old) return account;
			const oldRows = new Map(old.rows.map(r => [r.id, r]));
			return {
				...account,
				rows: account.rows.map(row => {
					const oldRow = oldRows.get(row.id);
					if (!oldRow) return { ...row, lengths: row.lengths.map(v => v * t) };
					return { ...row, lengths: tweenNumbers(oldRow.lengths, row.lengths, t) };
				}),
			};
		}),
	};
};

const formatCompact = (value: number): string => {
	const abs = Math.abs(value);
	const sign = value < 0 ? '-' : '';
	if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
	if (abs >= 1_000) return `${sign}$${Math.round(abs / 1_000)}k`;
	return `${sign}$${Math.round(abs)}`;
};

/**
 * Project a drawn scenario (`EvaluatedGraphState`) onto the shared Canvas 2D
 * contract using linear scales (money-based, never distorted by unlimited credit
 * or `pow(0.72)`). Pass scenario-wide maxima so bars/columns never rescale frame to frame.
 */
export const scenarioToGraphState = (
	state: EvaluatedGraphState,
	options: {
		key: string;
		selectedId: string | null;
		reserves?: ReserveShape;
		maxEntityMoney?: number;
		maxBarMoney?: number;
	},
): GraphState => {
	const reserves = options.reserves ?? 'stick';
	const hasDualPlanes = state.entities.some(e => e.plane === 1);
	const planeY = (plane: number): number => (hasDualPlanes ? (plane === 1 ? -1.45 : 1.35) : -0.85);
	const xs = state.entities.map(e => e.pos.x);
	const zs = state.entities.map(e => e.pos.z);
	const cx = xs.length ? (Math.min(...xs) + Math.max(...xs)) / 2 : 0;
	const cz = zs.length ? (Math.min(...zs) + Math.max(...zs)) / 2 : 0;
	const spanX = xs.length ? Math.max(8, Math.max(...xs) - Math.min(...xs) + 3.6) : 10;
	const spanZ = zs.length ? Math.max(8, Math.max(...zs) - Math.min(...zs) + 3.6) : 10;

	const planes: PlanePiece[] = hasDualPlanes
		? [
				{ id: 'plane-0', label: 'EVM JURISDICTION', y: planeY(0), x: cx, z: cz, width: spanX, depth: spanZ },
				{ id: 'plane-1', label: 'TRON JURISDICTION', y: planeY(1), x: cx, z: cz, width: spanX, depth: spanZ },
			]
		: [{ id: 'plane-0', label: '', y: planeY(0), x: cx, z: cz, width: spanX, depth: spanZ }];

	// Linear column scale across all entities (scenario-wide when supplied, never pow(0.72)).
	const maxEntityMoney = Math.max(1, options.maxEntityMoney ?? 0, ...state.entities.map(e => Math.max(e.reserveUsd, e.debtUsd)));
	const colScale = 1.9 / maxEntityMoney;

	// Linear bar scale based on money (collateral + owed + held), excluding unused credit spikes.
	const entityPos = new Map(state.entities.map(e => [e.id, e.pos]));
	const rowMoneyMax = (acc: GraphAccount): number => {
		const rows = accountBarRowsUsd(acc);
		return Math.max(
			0,
			...rows.map(r =>
				[...r.left, ...r.right]
					.filter((p: GraphAccountBarPart) => p.held || p.kind !== 'credit')
					.reduce((s, p) => s + p.amountUsd, 0),
			),
		);
	};
	const maxBarMoney = Math.max(1, options.maxBarMoney ?? 0, ...state.accounts.map(rowMoneyMax));
	const worldPerUsd = 1.65 / maxBarMoney;

	const entities: EntityPiece[] = state.entities.map(e => {
		const baseR = e.role === 'hub' ? 0.34 : e.role === 'treasury' ? 0.24 : 0.2;
		const cols: Column[] = [];
		if (e.reserveUsd > 0) {
			cols.push({
				id: `${e.id}:res:0`,
				tokenId: 0,
				kind: 'reserve',
				segments: [e.reserveUsd * colScale],
				cut: false,
			});
		}
		if (e.debtUsd > 0) {
			cols.push({
				id: `${e.id}:debt:0`,
				tokenId: 0,
				kind: 'debt',
				segments: [e.debtUsd * colScale],
				cut: false,
			});
		}
		const metric = e.debtUsd > 0
			? `DEBT ${formatCompact(e.debtUsd)}`
			: e.reserveUnknown
				? '—'
				: formatCompact(e.reserveUsd);
		const lines: LabelLine[] = [{ text: e.label, tone: 'ink', strong: true }];
		if (e.role === 'hub' || e.debtUsd > 0 || options.selectedId === e.id) {
			lines.push({ text: metric, tone: e.debtUsd > 0 ? 'debt' : e.reserveUnknown ? 'muted' : 'secured' });
		}
		return {
			id: e.id,
			role: e.role === 'user' ? 'person' : e.role,
			plane: e.plane,
			pos: e.pos,
			radius: baseR,
			columns: cols,
			reserveKnown: !e.reserveUnknown,
			debtsKnown: true,
			copies: [],
			disputing: Boolean(e.disputing),
			halted: Boolean(e.halted),
			active: true,
			ring: null,
			label: {
				lines,
				tone: e.debtUsd > 0 ? 'debt' : 'ink',
				rank: e.role === 'hub' ? 0 : 1,
				always: e.role === 'hub' || options.selectedId === e.id,
			},
		};
	});

	const accounts: AccountPiece[] = state.accounts.map(acc => {
		const a = entityPos.get(acc.leftId);
		const b = entityPos.get(acc.rightId);
		const dist = a && b ? Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z) : 1;
		const usableSpan = Math.max(0.55, dist - 0.92);
		const parsedRows = accountBarRowsUsd(acc);
		const rows: BarRow[] = parsedRows.map((row, idx) => {
			const lengths = emptyLengths();
			const cut = emptyCuts();
			for (const p of row.left) {
				const slot = slotIndexOf('left', p.kind, p.held);
				lengths[slot] = (lengths[slot] ?? 0) + p.amountUsd * worldPerUsd;
			}
			for (const p of row.right) {
				const slot = slotIndexOf('right', p.kind, p.held);
				lengths[slot] = (lengths[slot] ?? 0) + p.amountUsd * worldPerUsd;
			}
			const isFreeCredit = (i: number) => i === 0 || i === 11;
			const moneySum = lengths.reduce((s, v, i) => (isFreeCredit(i) ? s : s + v), 0);
			if (moneySum > usableSpan) {
				const factor = usableSpan / moneySum;
				for (let i = 0; i < lengths.length; i += 1) {
					if (isFreeCredit(i)) {
						if ((lengths[i] ?? 0) > 0) cut[i] = true;
						lengths[i] = 0;
					} else if ((lengths[i] ?? 0) > 0) {
						lengths[i] = (lengths[i] ?? 0) * factor;
						cut[i] = true;
					}
				}
			} else {
				const freeRoom = Math.max(0, usableSpan - moneySum);
				const freeSum = (lengths[0] ?? 0) + (lengths[11] ?? 0);
				if (freeSum > freeRoom && freeSum > 0) {
					const factor = freeRoom / freeSum;
					lengths[0] = (lengths[0] ?? 0) * factor;
					lengths[11] = (lengths[11] ?? 0) * factor;
					cut[0] = lengths[0] > 0;
					cut[11] = lengths[11] > 0;
				}
			}
			const short = cut[0] === true || cut[11] === true;
			return {
				id: `${acc.id}:${idx}:${row.symbol}`,
				tokenId: idx,
				lengths,
				cut,
				short,
				debt: acc.status === 'debt',
				symbol: row.symbol,
			};
		});
		return {
			id: acc.id,
			leftId: acc.leftId,
			rightId: acc.rightId,
			rows,
			state: acc.status === 'dispute' ? 'dispute' : acc.status === 'retired' ? 'closed' : 'open',
			indebted: acc.status === 'debt',
			disagrees: false,
			active: true,
			speak: options.selectedId === acc.id,
			label: {
				lines: [{ text: acc.label, tone: acc.status === 'dispute' || acc.status === 'debt' ? 'debt' : 'ink' }],
				tone: acc.status === 'dispute' || acc.status === 'debt' ? 'debt' : 'ink',
				rank: 2,
				always: options.selectedId === acc.id,
			},
		};
	});

	return {
		key: options.key,
		split: false,
		reserves,
		planes,
		entities,
		accounts,
		links: [],
	};
};
