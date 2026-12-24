import { amountInputText } from '../format';
import type { TokenMeta } from '../token-meta';
import type { Movement } from './movement-projection';

const quoted = (value: string): string => `"${value.replace(/"/g, '""')}"`;
/**
 * Titles, notes and names can come from other people. A spreadsheet runs a cell that starts with one of these
 * characters as a formula, also behind quotes; an apostrophe in front keeps it text.
 */
const textCell = (value: string): string => quoted(/^\s*[=+\-@]|^[\t\r\n]/.test(value) ? `'${value}` : value);

/** `metaOf` names a token of the given network. A swap between networks has two of them, and one id can mean two tokens. */
export function movementsCsv(movements: Movement[], metaOf: (tokenId: number, network: string | undefined) => TokenMeta): string {
	const symbolCell = (tokenId: number | null | undefined, network?: string): string => textCell(tokenId == null ? '' : metaOf(tokenId, network).symbol);
	/** Plain digits with a point: with thousands separators a spreadsheet reads text and cannot add it up. */
	const amountCell = (tokenId: number | null | undefined, amount: bigint | null | undefined, network?: string): string => {
		if (tokenId == null || amount == null) return '';
		const text = amountInputText(amount < 0n ? -amount : amount, metaOf(tokenId, network).decimals);
		return amount < 0n ? `-${text}` : text;
	};
	return [
		['date', 'title', 'direction', 'amount', 'token', 'quote_amount', 'quote_token', 'fee', 'fee_token', 'note', 'counterparty', 'via', 'state', 'detail', 'frame', 'hash', 'transaction'].join(','),
		...movements.map(movement => [
			textCell(movement.timestamp ? new Date(movement.timestamp).toISOString() : ''),
			textCell(movement.title),
			textCell(movement.direction),
			amountCell(movement.tokenId, movement.amount, movement.network),
			symbolCell(movement.tokenId, movement.network),
			amountCell(movement.quoteTokenId, movement.quoteAmount, movement.quoteNetwork),
			symbolCell(movement.quoteTokenId, movement.quoteNetwork),
			amountCell(movement.fee?.tokenId, movement.fee?.amount),
			symbolCell(movement.fee?.tokenId),
			textCell(movement.note),
			textCell(movement.address ?? movement.counterpartyId ?? ''),
			textCell(movement.viaId ?? ''),
			textCell(movement.state),
			textCell(movement.detail),
			String(movement.height),
			textCell(movement.hash ?? ''),
			textCell(movement.txHash ?? ''),
		].join(',')),
	].join('\n');
}
