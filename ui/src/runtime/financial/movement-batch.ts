import type { RuntimeActivityEvent } from '@xln/core/node/api/public/runtime-module';
import type { Movement } from './movement-projection';

/** Records that say what became of a drafted chain batch or of a move out of an account, oldest first. */
export type BatchMarks = readonly RuntimeActivityEvent[];

const processed = (mark: RuntimeActivityEvent): boolean => mark.rawType === 'HankoBatchProcessed';
const refused = (mark: RuntimeActivityEvent): boolean => mark.rawType === 'SettlementRefused';
const MARK_STATUS = new Set(['cleared', 'requeued']);

/** The Runtime ended a move out of an account. The reason decides where the money is now. */
export function settlementRefusedDetail(reason: string): string {
	if (reason === 'workspace_exists') {
		return 'The money was not moved, because another settlement is still open on this account. It is safe in the account. If that one waits in your J-batch, sign it there. When that settlement has ended, move the money again.';
	}
	if (reason === 'already_submitted') {
		return 'The settlement was sent without the next step, so the money goes only to your reserve. It is safe there. When it arrives, move it on from your reserve.';
	}
	return 'The money was not moved, because this settlement was replaced or closed. It is safe in the account. You can move it again.';
}

export const batchMarks = (events: readonly RuntimeActivityEvent[]): BatchMarks => events
	.filter(event => event.rawType === 'JBatchQueued' || processed(event) || refused(event) || MARK_STATUS.has(event.status))
	// A frame applies chain events before it sends a new batch.
	.sort((left, right) => left.height - right.height || Number(processed(right)) - Number(processed(left)));

const markIdentity = (event: RuntimeActivityEvent): string =>
	event.id || `${event.height}:${event.rawType}:${event.txHash ?? ''}:${event.subtitle ?? ''}`;

/** Merge two batch-mark sets without duplicating identical records. */
export function mergeBatchMarks(primary: BatchMarks, secondary: BatchMarks): BatchMarks {
	const seen = new Map<string, RuntimeActivityEvent>();
	for (const event of secondary) seen.set(markIdentity(event), event);
	// At an overlap the freshly read head is authoritative for that id.
	for (const event of primary) seen.set(markIdentity(event), event);
	return batchMarks([...seen.values()]);
}

/** A queue entry can also be a retry of a batch already in flight when the move was drafted.
 * One previous batch mark, the beginning of history, or a processed first mark settles that ambiguity. */
export function needsEarlierBatchMark(marks: BatchMarks, fromHeight: number, moveHeight: number): boolean {
	if (fromHeight > moveHeight) return true;
	if (fromHeight <= 1) return false;
	const first = marks.find(mark => !refused(mark));
	return !!first && first.height >= moveHeight && (first.rawType === 'JBatchQueued' || first.status === 'cleared');
}

/** Transactions of the own batches. What they moved already has a row, the command that the person signed. */
export const ownTransactions = (marks: BatchMarks): Set<string | undefined> =>
	new Set(marks.filter(processed).map(mark => mark.txHash));

type Outcome = Pick<Movement, 'tone' | 'state' | 'txHash'> & Partial<Pick<Movement, 'detail'>>;

/** Never "not sent yet" here: a person would send the money a second time. */
export const UNKNOWN_MOVE_STATE = 'state not known here';
const UNKNOWN: Outcome = { tone: 'neutral', state: UNKNOWN_MOVE_STATE, txHash: null, detail: 'The record of its J-batch is not loaded on this page. Open Activity without a search to see how it ended.' };

/**
 * Only one batch may be on its way at a time. A move drafted while another one travels
 * waits for that one to end; the next batch sent after it carries the move.
 */
function outcome(height: number, marks: BatchMarks): Outcome {
	const last = marks.filter(mark => mark.height < height).at(-1);
	let earlier = last?.rawType === 'JBatchQueued';
	let sent = false;
	for (const mark of marks.filter(entry => entry.height >= height)) {
		if (mark.rawType === 'JBatchQueued') sent = !earlier;
		else if (earlier) earlier = false;
		else if (mark.status === 'cleared') return { tone: 'failed', state: 'cancelled', txHash: null };
		else if (mark.status === 'requeued') sent = false;
		else if (sent) return { tone: 'settled', state: 'done', txHash: mark.txHash ?? null };
	}
	return sent ? { tone: 'inflight', state: 'confirming', txHash: null } : { tone: 'pending', state: 'not sent yet', txHash: null };
}

/** An open settlement refuses a new move in the frame of its command. Every other reason ends a move that waited since an earlier frame. */
function refusal({ height, events }: Movement, marks: BatchMarks): Outcome | null {
	// Only the subtitle names the account in both records: the counterparty of a withdrawal is the address outside xln.
	for (const mark of marks.filter(entry => refused(entry) && entry.subtitle === events[0]?.subtitle && entry.height >= height)) {
		if (mark.status === 'workspace_exists' && mark.height !== height) continue;
		// A move that reached the chain before cannot be the one that ended here.
		if (outcome(height, marks.filter(entry => !refused(entry) && entry.height < mark.height)).tone === 'settled') return null;
		return {
			tone: 'failed',
			state: mark.status === 'already_submitted' ? 'stopped in reserve' : 'not moved',
			txHash: null,
			detail: settlementRefusedDetail(mark.status),
		};
	}
	return null;
}

/** A transfer recipient outside xln is an address left-padded to 32 bytes; a person must see the address itself. */
function externalAddress(value: string | null): string | null {
	return value && /^0x0{24}[0-9a-f]{40}$/i.test(value) ? `0x${value.slice(26)}` : null;
}

const MOVE_TYPES = new Set(['e2r', 'r2c', 'r2r', 'r2e']);

/** A deposit, withdrawal or reserve transfer with the fate of its batch; null for any other record. */
export function reserveMove(movement: Movement, marks: BatchMarks, known: 'all' | 'older' | 'none' = 'all'): Movement | null {
	const rawType = movement.events[0]?.rawType ?? '';
	const fromAccount = rawType === 'settle_propose' && movement.amount !== null;
	if (!fromAccount && !MOVE_TYPES.has(rawType)) return null;
	const address = externalAddress(movement.counterpartyId);
	const read = (fromAccount ? refusal(movement, marks) : null) ?? outcome(movement.height, marks.filter(mark => !refused(mark)));
	// Records that end below the newest frame prove a result, never that there is none yet.
	const ended = read.tone === 'settled' || read.tone === 'failed';
	return {
		...movement,
		...(known === 'all' || (known === 'older' && ended) ? read : UNKNOWN),
		technical: false,
		...(fromAccount ? { title: address ? 'Withdrew' : movement.direction === 'out' ? 'Sent from account' : 'Moved out of account', kind: 'onchain' as const } : {}),
		...(address ? { counterpartyId: null, address } : {}),
	};
}
