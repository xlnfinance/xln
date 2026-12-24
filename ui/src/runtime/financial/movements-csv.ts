import { amountInputText } from '../format';
import type { TokenCatalogEntry } from '../token-meta';
import type { Movement } from './movement-projection';
import { tokenCatalogMeta } from './swap-assets/metadata';

const quoted = (value: string): string => `"${value.replace(/"/g, '""')}"`;
/**
 * Titles, notes and names can come from other people. A spreadsheet runs a cell that starts with one of these
 * characters as a formula, also behind quotes; an apostrophe in front keeps it text.
 */
const textCell = (value: string): string => quoted(/^\s*[=+\-@]|^[\t\r\n]/.test(value) ? `'${value}` : value);

export function movementsCsv(movements: Movement[], catalog: readonly TokenCatalogEntry[]): string {
	const symbolCell = (tokenId: number | null | undefined): string => textCell(tokenId == null ? '' : tokenCatalogMeta(catalog, tokenId).symbol);
	/** Plain digits with a point: with thousands separators a spreadsheet reads text and cannot add it up. */
	const amountCell = (tokenId: number | null | undefined, amount: bigint | null | undefined): string => {
		if (tokenId == null || amount == null) return '';
		const text = amountInputText(amount < 0n ? -amount : amount, tokenCatalogMeta(catalog, tokenId).decimals);
		return amount < 0n ? `-${text}` : text;
	};
	return [
		['date', 'title', 'direction', 'amount', 'token', 'quote_amount', 'quote_token', 'fee', 'fee_token', 'note', 'counterparty', 'via', 'state', 'detail', 'frame', 'hash', 'transaction'].join(','),
		...movements.map(movement => [
			textCell(movement.timestamp ? new Date(movement.timestamp).toISOString() : ''),
			textCell(movement.title),
			textCell(movement.direction),
			amountCell(movement.tokenId, movement.amount),
			symbolCell(movement.tokenId),
			amountCell(movement.quoteTokenId, movement.quoteAmount),
			symbolCell(movement.quoteTokenId),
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
