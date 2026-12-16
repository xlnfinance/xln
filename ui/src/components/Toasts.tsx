import { useEffect, useState } from 'react';
import { useReceipts } from '../runtime/financial/receipt-state';
import { formatSettlementDuration, paymentReceiptFacts } from '../runtime/financial/payment-receipt-view';
import { formatAmount } from '../runtime/format';
import { getTokenMeta } from '../runtime/token-meta';
import { useApp, type Toast } from '../runtime/store';
import { ErrorText } from './ErrorText';
import { Icon } from './Icons';

const TOAST_MS = { info: 4_000, danger: 10_000 } as const;

/** Leaves on its own, but never while someone points at it or reads its details. */
function ToastRow({ toast }: { toast: Toast }) {
	const dismissToast = useApp(s => s.dismissToast);
	const [held, setHeld] = useState(false);
	useEffect(() => {
		if (held) return;
		const timer = setTimeout(() => dismissToast(toast.id), TOAST_MS[toast.kind]);
		return () => clearTimeout(timer);
	}, [held, toast.id, toast.kind, dismissToast]);
	const danger = toast.kind === 'danger';
	return (
		<div className={`toast${danger ? ' toast-danger' : ''}`} role={danger ? 'alert' : 'status'} onMouseEnter={() => setHeld(true)} onMouseLeave={() => setHeld(false)} onFocus={() => setHeld(true)} onBlur={() => setHeld(false)}>
			<div style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{danger ? <ErrorText message={toast.text} /> : toast.text}</div>
			<button type="button" className="icon-btn" aria-label="Dismiss notification" onClick={() => dismissToast(toast.id)}>×</button>
		</div>
	);
}

export function Toasts() {
	const toasts = useApp(s => s.toasts);
	const receipt = useReceipts(s => s.latest);
	const settledReceiptId = receipt && receipt.name !== 'HtlcFailed' ? receipt.id : null;
	useEffect(() => {
		if (!settledReceiptId || typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return;
		navigator.vibrate(18);
	}, [settledReceiptId]);

	if (toasts.length === 0 && !receipt) return null;
	const isFailed = receipt?.name === 'HtlcFailed';
	const facts = receipt && !isFailed ? paymentReceiptFacts(receipt.name, receipt.data) : null;
	const meta = facts?.tokenId == null ? null : getTokenMeta(facts.tokenId);
	const amount = facts?.amount != null && meta ? `${formatAmount(facts.amount, meta.decimals, meta.decimals)} ${meta.symbol}` : 'Payment';
	const elapsedLabel = receipt && !isFailed ? formatSettlementDuration(receipt.elapsedMs) : null;
	const headline = isFailed ? 'Payment failed' : `${facts?.sent ? 'Paid' : 'Received'} ${amount}`;
	return (
		<div className="toasts" aria-live="polite">
			{receipt && <div className="toast" data-testid="payment-notification" role="status">
				<span style={{ flex: 1, minWidth: 0, display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
					<span>{headline}</span>
					{elapsedLabel ? (
						<span className="toast-speed" data-testid="toast-latency">
							<Icon name="bolt" size={11} />
							in {elapsedLabel}
						</span>
					) : null}
				</span>
				<button type="button" className="btn quiet sm" data-testid="receipt-open" onClick={() => useReceipts.getState().open()}>Receipt</button>
				<button type="button" className="icon-btn" aria-label="Dismiss payment notification" onClick={() => useReceipts.getState().dismissNotification()}>×</button>
			</div>}
			{toasts.map(toast => <ToastRow key={toast.id} toast={toast} />)}
		</div>
	);
}
