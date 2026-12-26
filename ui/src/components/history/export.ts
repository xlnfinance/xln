import { movementsCsv } from '../../runtime/financial/movements-csv';
import { networkTokenMeta } from '../../runtime/financial/swap-assets/catalog';
import type { Movement } from '../../runtime/financial/movements';

/** A statement for the books: one line per movement, with the frame that carries it. */
export function exportCsv(movements: Movement[]): void {
	download(`xln-activity-${new Date().toLocaleDateString('en-CA')}.csv`, new Blob([movementsCsv(movements, networkTokenMeta)], { type: 'text/csv;charset=utf-8' }));
}

function download(name: string, blob: Blob): void {
	const url = URL.createObjectURL(blob);
	const link = document.createElement('a');
	link.href = url;
	link.download = name;
	// Not revoked: a phone asks the person first and reads the file only after the answer.
	link.click();
}

/** One record with its proof, amounts written as integers. */
export function downloadJson(name: string, record: object): void {
	const text = JSON.stringify(record, (_key, value) => (typeof value === 'bigint' ? String(value) : value), 2);
	download(name, new Blob([text], { type: 'application/json' }));
}
