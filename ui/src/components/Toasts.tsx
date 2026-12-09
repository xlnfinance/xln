import { useEffect } from 'react';
import { useReceipts } from '../runtime/financial/receipt-state';
import { formatSettlementDuration, paymentReceiptFacts } from '../runtime/financial/payment-receipt-view';
import { formatAmount } from '../runtime/format';
import { getTokenMeta } from '../runtime/token-meta';
import { useApp } from '../runtime/store';
import { explainWalletError } from '@xln/frontend/lib/utils/ui/walletError';
import { Icon } from './Icons';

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
			{toasts.map(toast => (
				<div key={toast.id} className={`toast${toast.kind === 'danger' ? ' toast-danger' : ''}`} role={toast.kind === 'danger' ? 'alert' : 'status'} style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
					<span style={{ flex: 1, minWidth: 0 }}>{toast.kind === 'danger' ? explainWalletError(toast.text) : toast.text}</span>
					<button type="button" className="icon-btn" aria-label="Dismiss notification" onClick={() => useApp.getState().dismissToast(toast.id)}>×</button>
				</div>
			))}
		</div>
	);
}
