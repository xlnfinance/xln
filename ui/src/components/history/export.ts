import { formatMoney } from '../../runtime/format';
import { getTokenMeta } from '../../runtime/token-meta';
import type { Movement } from '../../runtime/financial/movements';
/** A statement for the books: one line per movement, with the frame that carries it. */
export function exportCsv(movements: Movement[]): void {
	const cell = (value: string | number | null | undefined): string => `"${String(value ?? '').replace(/"/g, '""')}"`;
	const lines = [
		['date', 'title', 'direction', 'amount', 'token', 'quote_amount', 'quote_token', 'fee', 'fee_token', 'note', 'counterparty', 'via', 'state', 'detail', 'frame', 'hash', 'transaction'].join(','),
		...movements.map(movement => {
			const meta = movement.tokenId !== null ? getTokenMeta(movement.tokenId) : null;
			return [
				movement.timestamp ? new Date(movement.timestamp).toISOString() : '',
				movement.title,
				movement.direction,
				movement.amount !== null && meta ? formatMoney(movement.amount, meta.decimals, meta.decimals) : '',
				meta?.symbol ?? '',
				movement.quoteAmount != null && movement.quoteTokenId != null ? formatMoney(movement.quoteAmount, getTokenMeta(movement.quoteTokenId).decimals, getTokenMeta(movement.quoteTokenId).decimals) : '',
				movement.quoteTokenId != null ? getTokenMeta(movement.quoteTokenId).symbol : '',
				movement.fee ? formatMoney(movement.fee.amount, getTokenMeta(movement.fee.tokenId).decimals, getTokenMeta(movement.fee.tokenId).decimals) : '',
				movement.fee ? getTokenMeta(movement.fee.tokenId).symbol : '',
				movement.note,
				movement.address ?? movement.counterpartyId ?? '',
				movement.viaId ?? '',
				movement.state,
				movement.detail,
				movement.height,
				movement.hash ?? '',
				movement.txHash ?? '',
			].map(cell).join(',');
		}),
	];
	download(`xln-activity-${new Date().toISOString().slice(0, 10)}.csv`, new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' }));
}

function download(name: string, blob: Blob): void {
	const url = URL.createObjectURL(blob);
	const link = document.createElement('a');
	link.href = url;
	link.download = name;
	link.click();
	setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

/** One record with its proof, amounts written as integers. */
export function downloadJson(name: string, record: object): void {
	const text = JSON.stringify(record, (_key, value) => (typeof value === 'bigint' ? String(value) : value), 2);
	download(name, new Blob([text], { type: 'application/json' }));
}
