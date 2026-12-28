import { originatedRecipient } from './payment-receipt-view';
import { batchMarks, hasPreMoveBatchMark, mergeBatchMarks, ownTransactions, reserveMove, type BatchMarks } from './movement-batch';

export type ExternalBatchMarks = Readonly<{
	marks: BatchMarks;
	fromHeight: number;
	toHeight: number;
	/** True when the contiguous marks window reached genesis (complete availability from height 1). */
	reachedFloor?: boolean;
	/** True only when the page itself has no search/time filter, includes all mark types, and is not single-frame truncated. */
	allowOwnFallback?: boolean;
	/** True only when the own page itself reached genesis (complete availability from height 1). */
	ownPageReachedGenesis?: boolean;
}>;
import { cancelledByOwner, closeReasonText, recordedReason, refusedTitle } from './outcomes';
import type { RuntimeActivityEvent } from '@xln/core/node/api/public/runtime-module';

export type MovementKind = 'payment' | 'swap' | 'settlement' | 'account' | 'lending' | 'onchain';
export type MovementTone = 'settled' | 'inflight' | 'pending' | 'failed' | 'neutral';

/**
 * One row the user reads as one thing that happened to their money. A single
 * HTLC payment commits as several frame entries (lock, hop notice, finalize,
 * resolve); they fold into one movement keyed by the hashlock.
 */
export type Movement = {
	id: string;
	kind: MovementKind;
	direction: 'in' | 'out' | 'neutral';
	title: string;
	/** Counterparty observed in the committed record; HTLC records identify the adjacent hop. */
	counterpartyId: string | null;
	/** First hop when it differs from the counterparty. */
	viaId: string | null;
	/** True when an HTLC record names only the adjacent hop, not the final recipient. */
	hopOnly: boolean;
	tokenId: number | null;
	amount: bigint | null;
	quoteTokenId?: number | null;
	quoteAmount?: bigint | null;
	/** Stacks of the two tokens when an order spans networks; without them both belong to the active one. */
	network?: string;
	quoteNetwork?: string;
	/** Null when the record does not name a fee: unknown, never zero. */
	fee: { tokenId: number; amount: bigint } | null;
	/** The payer's own words. */
	note: string;
	/** Chain transaction that carried a deposit or withdrawal, and the address outside xln that received it. */
	txHash: string | null;
	address?: string;
	/** Protocol records (batches, secrets, settings) that moved no money by themselves. */
	technical: boolean;
	tone: MovementTone;
	state: string;
	detail: string;
	height: number;
	timestamp: number;
	hash: string | null;
	events: RuntimeActivityEvent[];
};

export const normalizeId = (value: unknown): string => String(value || '').trim().toLowerCase();

export const amountText = (value: unknown): string => {
	if (typeof value === 'bigint') return value.toString();
	const text = String(value ?? '').trim();
	return /^-?\d+$/.test(text) ? BigInt(text).toString() : text;
};

const parseAmount = (value: unknown): bigint | null => {
	const text = amountText(value);
	if (!/^-?\d+$/.test(text)) return null;
	const parsed = BigInt(text);
	return parsed < 0n ? -parsed : parsed;
};

// Swap handlers emit a raw internal log line and a structured entry for the same frame.
const RAW_SWAP_LOG = /^(?:📊 Swap offer|📨 Swap cancel requested)/;
const DIRECT_PAYMENT_TYPES = new Set(['directPayment', 'direct_payment']);
// Opening a token lane is plumbing under a credit limit or a payment, not a movement.
const PLUMBING_TYPES = new Set(['add_delta', 'liveness', 'proposeAccountsNow']);

/** Raw event names ("FoundationBootstrapped", "reserve_updated") read as sentences ("Foundation bootstrapped"). */
export function humanTitle(raw: string): string {
	if (/\s/.test(raw)) return raw;
	const words = raw
		.replace(/_/g, ' ')
		.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
		.trim()
		.toLowerCase();
	return words ? words.charAt(0).toUpperCase() + words.slice(1) : raw;
}

const isPaymentEvent = (event: RuntimeActivityEvent): boolean =>
	event.type === 'payment' || event.type === 'htlc' || /htlc/i.test(String(event.rawType || ''));

function kindOf(event: RuntimeActivityEvent): MovementKind | null {
	if (event.kind === 'onchain') return 'onchain';
	if (isPaymentEvent(event)) return 'payment';
	if (event.type === 'swap' || event.type === 'cross_swap') return 'swap';
	if (event.type === 'settlement') return 'settlement';
	if (event.type === 'account') return 'account';
	if (event.type === 'lending') return 'lending';
	return null;
}

function feeOf(events: readonly RuntimeActivityEvent[]): Movement['fee'] {
	const named = events.find(event => event.feeAmount !== undefined && event.feeTokenId !== undefined);
	const amount = parseAmount(named?.feeAmount);
	return named?.feeTokenId !== undefined && amount !== null ? { tokenId: named.feeTokenId, amount } : null;
}

/** Money that the chain brought here without a command of this person. */
const CHAIN_MONEY = new Set(['ReserveReceived', 'AccountReceived']);

/** Collateral that the person or the wallet asked for: the request with its fee, then the transaction of the hub or the fee back. */
const COLLATERAL_DETAIL = new Map([
	['CollateralRequested', 'The hub took the fee and now locks this sum for you on the network. Until then it only owes it to you.'],
	['CollateralLocked', 'The hub locked this sum for you on the network.'],
	['rebalance_refund', 'The hub had no money to lock on the network in time, so it gave the fee back. The balance of this account is not locked there yet. The wallet or you can ask again later.'],
]);

/** A hub held this payment for the payee when their dispute began. */
const IN_DOUBT = 'This payment was on its way to them when the dispute began. The dispute may pay it: check the final proof before you pay it by hand.';

/** Records that are money or the opening of an account; every other record is technical. */
const MONEY_TITLES: Record<string, string> = {
	openAccount: 'Account opened',
	DebtCreated: 'Debt recorded',
	DebtEnforced: 'Debt repaid',
	DebtForgiven: 'Debt forgiven',
	PaymentInDoubt: 'Payment in doubt',
};

/** A signature moves nothing yet, so only the close of an order across Jurisdictions is called a swap. */
function swapTitle(event: RuntimeActivityEvent): string | null {
	if (event.type === 'cross_swap') {
		if (event.status === 'settled') return 'Swapped across Jurisdictions';
		return event.status === 'cancelled' ? 'Order across Jurisdictions closed, nothing traded' : 'Order across Jurisdictions signed';
	}
	if (event.status === 'closed') {
		return `${cancelledByOwner(event.reason) ? 'Order cancelled' : 'Order closed by the hub'}${event.quoteAmount === undefined ? '' : ', nothing traded'}`;
	}
	return event.status === 'filled' ? 'Swapped' : null;
}

function moneyTitle(event: RuntimeActivityEvent, kind: MovementKind): string | null {
	if (event.status === 'refused') return refusedTitle(event.rawType);
	if (kind === 'lending' || event.rawType === 'DisputeRecord' || CHAIN_MONEY.has(event.rawType) || COLLATERAL_DETAIL.has(event.rawType)) return String(event.title);
	if (kind === 'swap') return swapTitle(event);
	return MONEY_TITLES[event.rawType] ?? null;
}

/** Why a payment came back and what the payer can do now. A reason without an entry gets no guess. */
const PAYMENT_FAILURES = new Map<unknown, { why: string; now: string }>([
	['next_hop_offline', {
		why: 'The recipient is offline or cannot be reached.',
		now: 'Async and Trusted delivery also work while the recipient is offline.',
	}],
	['insufficient_capacity', { why: 'A hub on the way cannot carry this amount now.', now: 'Try a smaller amount or another route.' }],
	['next_hop_account_missing', { why: 'This route no longer leads to the recipient.', now: 'Choose another route.' }],
	['account_in_dispute', { why: 'The account closed for a dispute before the payment left.', now: 'Pay through another account.' }],
	['fee_below_policy', { why: 'A hub on the way now asks a higher fee.', now: 'Pay again to see the new fee.' }],
	['deadline_unsafe', { why: 'Too little time was left to pass it on safely.', now: 'Pay again.' }],
	['timeout', { why: 'It did not arrive in time.', now: 'Pay again.' }],
]);

/** A failed payment released its lock, so every text also says that the money is back. */
export function paymentFailedDetail(reason: unknown): string {
	const failure = PAYMENT_FAILURES.get(reason);
	return `${failure?.why ?? 'It did not reach the recipient.'} The money stays with you.${failure ? ` ${failure.now}` : ''}`;
}

function paymentTone(events: RuntimeActivityEvent[], settled: RuntimeActivityEvent | undefined):
	{ tone: MovementTone; state: string; detail: string; evidence?: RuntimeActivityEvent } {
	const failed = events.find(event => /fail|refused|reject|error|timeout/.test(String(event.status || '').toLowerCase()));
	if (failed) {
		// The own engine refused it, so it never left this device.
		const own = failed.status === 'refused' || failed.rawType === 'PaymentFailed';
		const detail = own ? recordedReason(failed.reason ?? 'not recorded') : paymentFailedDetail(events.find(event => event.reason)?.reason);
		return { tone: 'failed', state: 'failed', detail, evidence: failed };
	}
	if (settled) return { tone: 'settled', state: 'settled', detail: '', evidence: settled };
	return { tone: 'inflight', state: 'in flight', detail: '' };
}

function swapTone(event: RuntimeActivityEvent): { tone: MovementTone; state: string } {
	const status = String(event.status || '').toLowerCase();
	if (status === 'filled' || status === 'settled') return { tone: 'settled', state: status };
	if (status === 'placed') return { tone: 'neutral', state: 'placed' };
	if (status === 'intent') return { tone: 'neutral', state: 'signed' };
	if (status === 'cancel requested') return { tone: 'pending', state: 'cancelling' };
	if (status === 'closed') return { tone: cancelledByOwner(event.reason) ? 'neutral' : 'failed', state: 'closed' };
	if (status === 'cancelled') return { tone: 'neutral', state: 'closed' };
	if (/fail|refused|reject|abort/.test(status)) return { tone: 'failed', state: status };
	return { tone: 'pending', state: status || 'open' };
}

function settlementTone(event: RuntimeActivityEvent): { tone: MovementTone; state: string } {
	const raw = String(event.rawType || '');
	if (raw === 'settle_execute') return { tone: 'settled', state: 'executed' };
	if (raw === 'settle_reject') return { tone: 'failed', state: 'rejected' };
	return { tone: 'pending', state: raw.replace(/^settle_/, '') || 'pending' };
}

const paymentTitle = (direction: Movement['direction']): string =>
	direction === 'out' ? 'Sent' : direction === 'in' ? 'Received' : 'Routed';

function foldPayment(id: string, events: RuntimeActivityEvent[], self: string): Movement {
	// Account frame entries carry the frame's own from/to; runtime logs may be another hop's view.
	const ordered = [...events].sort((left, right) => right.height - left.height);
	const head = ordered[0];
	if (!head) throw new Error(`MOVEMENT_GROUP_EMPTY:${id}`);
	const authoritative =
		ordered.find(event => event.source === 'runtime_input' && event.direction !== 'neutral') ?? ordered.find(event => event.direction !== 'neutral') ?? head;
	const ownLogs = ordered.filter(event => self && event.source === 'runtime_log' && normalizeId(event.entityId) === self);
	const senderFinal = ownLogs.find(event => event.rawType === 'HtlcFinalized' && event.status === 'finalized' && event.direction === 'out');
	// A self-payment's initiation names this entity on both ends and projects as neutral.
	const originated = ownLogs.some(event => event.rawType === 'HtlcInitiated' &&
		(event.direction === 'out' || (event.direction === 'neutral' && normalizeId(event.counterpartyId) === self)));
	const direction = originated || senderFinal ? 'out' : authoritative.direction;
	// The runtime names the viewed entity itself as counterparty on some direct-payment entries; skip those.
	const hop =
		[authoritative, ...ordered].map(event => normalizeId(event.counterpartyId)).find(candidate => candidate && candidate !== self) ?? null;
	const hash = normalizeId(ordered.find(event => event.hash)?.hash) || null;
	const recipient = direction === 'out'
		? normalizeId(ordered.find(event => event.recipientId)?.recipientId) || originatedRecipient(ordered, self, hash ?? '')
		: null;
	const withAmount = ordered.find(event => event.amount !== undefined && event.amount !== null && event.tokenId !== undefined);
	// A forwarder can receive its inbound leg before its outbound payment settles.
	const hasOutgoingLeg = ordered.some(event => event.direction === 'out' &&
		((event.source === 'runtime_input' && event.rawType === 'htlc_lock') ||
			(event.source === 'runtime_log' && event.rawType === 'HtlcReceived')));
	const received = direction === 'in' && !hasOutgoingLeg
		? ownLogs.find(event => event.rawType === 'HtlcReceived' && event.status === 'received' && event.direction === 'in')
		: undefined;
	const directCommit = ordered.find(event => event.rawType === 'PaymentSent' ||
		(event.source === 'runtime_input' && DIRECT_PAYMENT_TYPES.has(event.rawType) && event.status === 'committed'));
	const { tone, state, detail, evidence } = paymentTone(ordered, senderFinal ?? received ?? directCommit);
	return {
		id,
		kind: 'payment',
		direction,
		title: paymentTitle(direction),
		counterpartyId: recipient ?? hop,
		viaId: recipient && hop && recipient !== hop ? hop : null,
		hopOnly: hash !== null && direction !== 'in' && recipient === null,
		tokenId: withAmount?.tokenId ?? null,
		amount: withAmount ? parseAmount(withAmount.amount) : null,
		// A fee belongs to whoever started the payment; the payee pays none.
		fee: direction === 'out' ? feeOf(ownLogs) : null,
		note: ordered.find(event => event.note)?.note ?? '',
		txHash: null,
		technical: false,
		tone,
		state,
		detail,
		height: evidence?.height ?? head.height,
		timestamp: evidence?.timestamp ?? Math.max(...ordered.map(event => event.timestamp)),
		hash,
		events: ordered,
	};
}

/** Why nothing more comes of this command; empty while it runs or when its owner ended it. */
function endedBecause(event: RuntimeActivityEvent): string {
	if (event.status === 'refused') return recordedReason(event.reason ?? 'not recorded');
	return event.status === 'closed' && !cancelledByOwner(event.reason) ? closeReasonText(event.reason) : '';
}

function singleMovement(event: RuntimeActivityEvent, kind: Exclude<MovementKind, 'payment'>): Movement {
	const { tone, state } = event.status === 'refused' ? { tone: 'failed' as MovementTone, state: 'refused' }
		: kind === 'swap' ? swapTone(event)
		: kind === 'settlement' ? settlementTone(event)
			: kind === 'lending' || event.status === 'done' || CHAIN_MONEY.has(event.rawType) || event.rawType === 'CollateralLocked' ? { tone: 'settled' as MovementTone, state: 'done' }
			: event.rawType === 'CollateralRequested' ? { tone: 'inflight' as MovementTone, state: 'waiting for the hub' }
				: { tone: 'neutral' as MovementTone, state: String(event.status || 'updated') };
	const direction = event.direction === 'in' || event.direction === 'out' ? event.direction : 'neutral';
	const money = moneyTitle(event, kind);
	const explained = event.rawType === 'PaymentInDoubt' ? `${IN_DOUBT} Frame ${event.hash}` : COLLATERAL_DETAIL.get(event.rawType);
	return {
		id: event.id,
		kind,
		direction,
		title: money ?? humanTitle(String(event.title || event.type || 'Update')),
		counterpartyId: normalizeId(event.counterpartyId) || null,
		viaId: null,
		hopOnly: false,
		tokenId: event.tokenId ?? null,
		amount: event.amount !== undefined && event.amount !== null ? parseAmount(event.amount) : null,
		tone,
		state,
		quoteTokenId: event.quoteTokenId ?? null,
		quoteAmount: parseAmount(event.quoteAmount),
		...(event.network ? { network: event.network } : {}),
		...(event.quoteNetwork ? { quoteNetwork: event.quoteNetwork } : {}),
		fee: feeOf([event]),
		note: event.note ?? '',
		txHash: event.txHash ?? null,
		technical: money === null,
		detail: [endedBecause(event), event.orderId ? `Order ${event.orderId}` : ''].filter(Boolean).join(' '),
		height: event.height,
		timestamp: event.timestamp,
		hash: normalizeId(event.hash) || null,
		events: [event],
		...(explained ? { detail: explained } : {}),
	};
}

/**
 * The record of a close names only the sum that is free again. When this is all that the order gave, nothing was
 * traded, and the row may name the whole order.
 */
function namedClose(event: RuntimeActivityEvent, orders: ReadonlyMap<string | undefined, RuntimeActivityEvent>): RuntimeActivityEvent {
	const order = event.rawType === 'swap_resolve' && event.status === 'closed' ? orders.get(event.orderId) : undefined;
	return order && order.amount === event.amount ? { ...event, quoteAmount: order.quoteAmount } : event;
}

/** One order across networks and one request for collateral are one row, however many records carry it. Events arrive newest first. */
function recordKey(event: RuntimeActivityEvent): string {
	if (COLLATERAL_DETAIL.has(event.rawType)) return `collateral:${normalizeId(event.counterpartyId)}:${event.orderId}`;
	return event.type === 'cross_swap' && event.orderId ? `cross_swap:${event.orderId}` : event.id;
}

/** The newest record owns the state; an older one may still be the only place that names the amounts. */
function mergeRecord(newest: Movement | undefined, older: Movement): Movement {
	if (!newest) return older;
	const { tokenId, amount, quoteTokenId = null, quoteAmount = null, network, quoteNetwork } = newest.amount === null ? older : newest;
	return {
		...newest,
		tokenId,
		amount,
		quoteTokenId,
		quoteAmount,
		fee: newest.fee ?? older.fee,
		...(network ? { network } : {}),
		...(quoteNetwork ? { quoteNetwork } : {}),
		events: [...newest.events, ...older.events],
	};
}

const paymentIdentity = (event: RuntimeActivityEvent): string =>
	[normalizeId(event.recipientId), event.tokenId, amountText(event.amount)].join('|');

/**
 * A direct payment has no id on the wire, so its outcome belongs to the oldest open command with the same recipient,
 * token and amount. Outcome event id → command event id.
 */
function directPaymentCommands(events: readonly RuntimeActivityEvent[]): Map<string, string> {
	const open = new Map<string, string[]>();
	const commands = new Map<string, string>();
	const named = events.filter(event => event.recipientId);
	// A command refused at once ends in the frame that took it.
	named.sort((left, right) => left.height - right.height || Number(right.status === 'queued') - Number(left.status === 'queued'));
	for (const event of named) {
		const key = paymentIdentity(event);
		if (event.status === 'queued') open.set(key, [...(open.get(key) ?? []), event.id]);
		else {
			const command = open.get(key)?.shift();
			if (command) commands.set(event.id, command);
		}
	}
	return commands;
}

/**
 * Fold the runtime's activity entries for one entity into the movements a
 * wallet shows: movements on this wallet's own bilateral accounts. Routing
 * chatter (payments that neither start nor end here) and frames of other
 * entities the same runtime hosts are left out; the hub console reads those.
 */
export function walletMovements(
	events: RuntimeActivityEvent[],
	entityId: string | null,
	accountIds: readonly string[],
	externalMarks?: ExternalBatchMarks | BatchMarks | null,
): Movement[] {
	const self = normalizeId(entityId);
	const accounts = new Set(accountIds.map(normalizeId));
	const onOwnAccount = (counterpartyId: string | null): boolean => counterpartyId === null || accounts.has(counterpartyId);
	const groups = new Map<string, RuntimeActivityEvent[]>();
	const order: string[] = [];
	const singles = new Map<string, Movement>();
	const ownMarks = batchMarks(events.filter(event => !self || normalizeId(event.entityId) === self));
	const isExternalWindow = (value: ExternalBatchMarks | BatchMarks | null | undefined): value is ExternalBatchMarks =>
		value !== null && value !== undefined && !Array.isArray(value);
	const marksWindow: ExternalBatchMarks | null = isExternalWindow(externalMarks) ? externalMarks : null;
	const marksForOwnBatches: BatchMarks = externalMarks === undefined || externalMarks === null
		? ownMarks
		: mergeBatchMarks(ownMarks, marksWindow ? marksWindow.marks : (externalMarks as BatchMarks));
	const resolveMove = (single: Movement): Movement | null => {
		if (externalMarks === undefined) return reserveMove(single, ownMarks);
		if (externalMarks !== null) {
			if (!marksWindow) return reserveMove(single, externalMarks as BatchMarks);
			const inWindow = single.height >= marksWindow.fromHeight && single.height <= marksWindow.toHeight;
			const hasPriorContext = marksWindow.reachedFloor === true || hasPreMoveBatchMark(marksWindow.marks, single.height);
			if (inWindow && hasPriorContext) {
				// Use only the contiguous head-anchored window with proven pre-move batch state.
				return reserveMove(single, marksWindow.marks);
			}
		}
		if (marksWindow?.allowOwnFallback === true) {
			const ownHasPriorContext = marksWindow.ownPageReachedGenesis === true || hasPreMoveBatchMark(ownMarks, single.height);
			if (ownHasPriorContext) {
				const ownOnly = reserveMove(single, ownMarks);
				if (ownOnly && (ownOnly.tone === 'settled' || ownOnly.tone === 'failed')) return ownOnly;
			}
		}
		return reserveMove(single, null);
	};
	const ownBatches = ownTransactions(marksForOwnBatches);
	const orders = new Map(events.filter(event => event.rawType === 'placeSwapOffer').map(event => [event.orderId, event]));
	const directCommands = directPaymentCommands(events.filter(event => !self || normalizeId(event.entityId) === self));

	const push = (key: string, event: RuntimeActivityEvent): void => {
		const existing = groups.get(key);
		if (existing) existing.push(event);
		else {
			groups.set(key, [event]);
			order.push(key);
		}
	};

	for (const event of events) {
		if (RAW_SWAP_LOG.test(String(event.title || ''))) continue;
		const owner = normalizeId(event.entityId);
		if (self && owner && owner !== self) continue;
		if (PLUMBING_TYPES.has(String(event.rawType || ''))) continue;
		if (CHAIN_MONEY.has(event.rawType) && ownBatches.has(event.txHash)) continue;
		const kind = kindOf(event);
		if (!kind) continue;
		const rawType = String(event.rawType || '');
		if (kind !== 'payment') {
			// Structured frame entries only; raw runtime log lines duplicate them under internal names. The end of a
			// refused command, of a loan or a saving and of an order across networks has no other record.
			const logged = event.status === 'refused' ? refusedTitle(rawType) !== null : rawType === 'CrossSwapClosed' || rawType === 'PaymentInDoubt' || kind === 'lending';
			if ((kind !== 'onchain' && event.source !== 'runtime_input' && !logged) || PLUMBING_TYPES.has(rawType)) continue;
			const key = recordKey(event);
			const single = singleMovement(namedClose(event, orders), kind);
			const move = event.status === 'refused' ? null : resolveMove(single);
			singles.set(key, mergeRecord(singles.get(key), { ...(move ?? single), id: key }));
			continue;
		}
		if (event.hash) {
			push(`htlc:${normalizeId(event.hash)}`, event);
			continue;
		}
		if (DIRECT_PAYMENT_TYPES.has(rawType) || event.recipientId) {
			// Amount and nearby height are not identity: equal payments stay distinct.
			push(`direct:${directCommands.get(event.id) ?? event.id}`, event);
			continue;
		}
		// Resolve acknowledgements without a hashlock are consensus chatter for a lock already shown.
	}

	const folded: Movement[] = [];
	for (const key of order) {
		const bucket = groups.get(key);
		if (!bucket) continue;
		const movement = foldPayment(key, bucket, self);
		if (movement.direction === 'neutral') continue;
		if (
			!onOwnAccount(movement.viaId ?? movement.counterpartyId) &&
			!movement.events.some(event => event.recipientId) &&
			!originatedRecipient(movement.events, self, movement.hash ?? '')
		) continue;
		folded.push(movement);
	}
	return [...folded, ...singles.values()].sort((left, right) => right.timestamp - left.timestamp || right.height - left.height || right.id.localeCompare(left.id));
}
