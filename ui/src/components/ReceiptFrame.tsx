import type { ReactNode } from 'react';
import { useApp } from '../runtime/store';
import { downloadJson } from './history/export';
import { Icon } from './Icons';
import { Sheet } from './Sheet';

/** One look for the receipt of a payment and of a swap. `lines` are the text that "Copy receipt" writes. */
export function ReceiptFrame({ testId, failed = false, kicker, amount, title, note, height, lines, record, more, onClose, children }: {
	testId: string; failed?: boolean; kicker: string; amount: string; title: ReactNode; note?: ReactNode; height: number;
	lines: readonly string[]; record: object; more?: ReactNode; onClose: () => void; children: ReactNode;
}) {
	const proMode = useApp(s => s.proMode);
	return (
		<Sheet onClose={onClose} testId={testId}>
			<div className="rcpt">
				<div className={failed ? 'ok bad' : 'ok'}>
					<Icon name={failed ? 'close' : 'check'} size={26} />
				</div>
				<div className="caps" data-testid="receipt-kicker">{kicker}</div>
				<div className="a num" data-testid="receipt-amount">{amount}</div>
				<div className="to" data-testid="receipt-title">{title}</div>
				{note}
			</div>
			<div>
				{children}
				{proMode ? (
					<div className="kv">
						<span className="k">Frame</span>
						<span className="v num">#{height.toLocaleString('en-US')}</span>
					</div>
				) : null}
			</div>
			<button type="button" className="btn primary" onClick={onClose} data-testid="receipt-done">
				Done
			</button>
			<div className="rcpt-more">
				{more}
				<button type="button" className="btn quiet" data-testid="receipt-copy" onClick={() => void navigator.clipboard?.writeText(lines.filter(Boolean).join('\n'))}>
					Copy receipt
				</button>
				<button
					type="button"
					className="btn quiet"
					data-testid="receipt-download"
					title="The receipt with its frame, proof and every event, as a file for your books"
					onClick={() => downloadJson(`xln-receipt-frame-${height}.json`, record)}
				>
					Download
				</button>
				<button type="button" className="btn quiet" onClick={() => window.print()} data-testid="receipt-print" title="Print, or save as PDF from the print dialog">
					Print / PDF
				</button>
			</div>
		</Sheet>
	);
}
