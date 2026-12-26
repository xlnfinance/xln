import { formatMoney, movementParty, shortId } from '../format';
import { getTokenMeta } from '../token-meta';
import { matches, NO_FILTERS, type ActivityFilters } from './activity-filters';
import { humanTitle, type Movement } from './movement-projection';
import { feeText } from './prices';

/** One transaction of the network that touched this Entity, or one J-batch that did not get there. */
export type BatchRow = Movement & {
	batch: { network: string; block: number | null; nonce: number | null; lines: string[]; items: Movement[] };
};

const OWN = 'HankoBatchProcessed';
/** What names this Entity as a party. Secrets and swap fills reach every Entity, so alone they prove nothing about it. */
const TOUCHES = new Set([
	OWN, 'AccountSettled', 'ReserveUpdated', 'DisputeStarted', 'CounterDisputeRegistered', 'DisputeFinalized', 'DebtCreated', 'DebtEnforced', 'DebtForgiven',
]);
/** Steps that have no money row of their own. */
const STEPS: Record<string, string> = {
	SecretRevealed: 'Locked payment claimed with its secret',
	HashLadderRevealRegistered: 'Filled part of a swap across Jurisdictions recorded',
};
/** Said only when no row names the money, for example because its command stands in earlier records. */
const BARE: Record<string, string> = { AccountSettled: 'Money moved between an Account and a Reserve', ReserveUpdated: 'Your Reserve changed' };

const rawOf = (movement: Movement): string => movement.events[0]?.rawType ?? '';
/** The chain records write their block only into this line. */
const blockOf = (movement: Movement): number | null => {
	const block = /J#(\d+)/.exec(movement.events[0]?.subtitle ?? '')?.[1];
	return block === undefined ? null : Number(block);
};

function itemLine(item: Movement, names: ReadonlyMap<string, string>): string {
	const money = item.amount === null || item.tokenId === null ? ''
		: `${formatMoney(item.amount, getTokenMeta(item.tokenId).decimals)} ${getTokenMeta(item.tokenId).symbol}`;
	const fee = item.fee && item.fee.amount > 0n ? `fee ${feeText(item.fee.tokenId, item.fee.amount)}` : '';
	return [item.title, movementParty(item, names), money, fee].filter(Boolean).join(', ');
}

type Row = Pick<Movement, 'id' | 'title' | 'tone' | 'state' | 'detail' | 'height' | 'timestamp' | 'txHash' | 'events'> & BatchRow['batch'];
export const batchRow = ({ network, block, nonce, lines, items, ...row }: Row): BatchRow => ({
	...row, kind: 'onchain', direction: 'neutral', counterpartyId: null, viaId: null, hopOnly: false, tokenId: null, amount: null, fee: null, hash: null,
	technical: false, note: lines.join('; '), batch: { network, block, nonce, lines, items },
});

/** `movements` are all the records of one page, the technical ones too: a processed batch by itself is one of those. */
export function chainBatches(movements: readonly Movement[], names: ReadonlyMap<string, string>, network: string): BatchRow[] {
	const transactions = new Map<string, Movement[]>();
	const rows: BatchRow[] = [];
	for (const movement of movements) {
		if (movement.kind !== 'onchain') continue;
		const block = blockOf(movement);
		const key = movement.txHash ?? (block === null ? null : `block ${block}`);
		if (key !== null) {
			const seen = transactions.get(key);
			if (seen) seen.push(movement);
			else transactions.set(key, [movement]);
		}
		const { status } = movement.events[0] ?? {};
		if (rawOf(movement) !== 'j_abort_sent_batch' || (status !== 'requeued' && status !== 'cleared')) continue;
		const again = status === 'requeued';
		rows.push(batchRow({
			id: `batch:${movement.id}`, title: 'Your J-batch', tone: 'failed', state: again ? 'prepared again' : 'removed',
			detail: `Taken back before the network confirmed it.${again ? ' What was in it was prepared again.' : ''}`,
			height: movement.height, timestamp: movement.timestamp, txHash: null, events: movement.events,
			network, block: null, nonce: null, lines: [], items: [],
		}));
	}
	for (const [key, records] of transactions) {
		const raws = new Set(records.map(rawOf));
		const own = raws.has(OWN);
		if (![...raws].some(raw => TOUCHES.has(raw))) continue;
		const chain = records.find(record => TOUCHES.has(rawOf(record)));
		if (!chain) throw new Error(`BATCH_WITHOUT_CHAIN_RECORD:${key}`);
		const items = records.filter(record => !record.technical);
		const steps = [...raws].flatMap(raw => (own ? STEPS[raw] : undefined) ?? (items.length === 0 ? BARE[raw] ?? [] : []));
		const lines = [...items.map(item => itemLine(item, names)), ...steps];
		rows.push(batchRow({
			id: `batch:${key}`, title: own ? 'Your J-batch' : 'On-chain transaction', tone: 'settled', state: 'done', detail: '',
			height: chain.height, timestamp: chain.timestamp, txHash: chain.txHash, events: records.flatMap(record => record.events),
			network, block: records.map(blockOf).find(block => block !== null) ?? null, nonce: null,
			lines: lines.length > 0 ? lines : [...raws].filter(raw => raw !== OWN).map(humanTitle), items,
		}));
	}
	return rows.sort((left, right) => right.timestamp - left.timestamp || right.height - left.height || right.id.localeCompare(left.id));
}

/** The words beside a batch: what was in it, where and which transaction. */
export const batchPlace = ({ batch, txHash }: BatchRow): string => [
	batch.network, batch.block === null ? '' : `block ${batch.block.toLocaleString('en-US')}`, batch.nonce === null ? '' : `batch ${batch.nonce}`,
	txHash ? shortId(txHash) : '',
].filter(Boolean).join(' · ');

/** The filters of the page. The kind has no say here, and money, tokens and Accounts are those of the things inside. */
export function batchMatches(row: BatchRow, filters: ActivityFilters): boolean {
	const words = filters.q.trim().toLowerCase();
	const inside = row.batch.items.flatMap(item => [item.counterpartyId, item.address, item.note]);
	if (words && ![row.title, row.note, row.state, row.txHash, ...inside].some(text => text?.toLowerCase().includes(words))) return false;
	if (!matches(row, { ...NO_FILTERS, state: filters.state })) return false;
	const { account, token, min, max } = filters;
	if (!account && !token && !min && !max) return true;
	return row.batch.items.some(item => matches(item, { ...NO_FILTERS, account, token, min, max }));
}
