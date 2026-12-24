import { useMemo } from 'react';
import { isRebalancePolicyMemo } from '@xln/core/extensions/rebalance/policy';
import type { RuntimeAdapterActivityPage } from '@xln/core/node/api/public/runtime-module';
import { useAdapterRead } from '../runtime/hooks';
import { formatSettlementDuration, originatedRecipient, paymentReceiptFacts } from '../runtime/financial/payment-receipt-view';
import { CopyId } from './CopyId';
import { Icon } from './Icons';
import { Sheet } from './Sheet';
import { useApp } from '../runtime/store';
import { useReceipts, type PaymentReceipt } from '../runtime/financial/receipt-state';
import { formatClock, formatExactMoney } from '../runtime/format';
import { downloadJson } from './history/export';
import { getTokenMeta } from '../runtime/token-meta';
import { displayEntityName, useWallet } from '../runtime/views';
import { Identicon } from './Identicon';

export function PaymentReceiptSheet() {
	const receipt = useReceipts(s => s.opened);
	return receipt && <PaymentReceiptView receipt={receipt} />;
}

/** Anybody can choose any name, so the copy that is kept as proof also carries the whole ID. */
export const receiptParty = (label: string, name: string, id: string): string[] => id ? [`${label} ${name}`, `Entity ID: ${id}`] : [`${label} —`];

/**
 * The receipt for a terminal HTLC event. Shown from the durable frame log the
 * runtime committed, never from an optimistic local guess.
 */
export function PaymentReceiptView({ receipt }: { receipt: PaymentReceipt }) {
	const dismiss = useReceipts(s => s.close);
	const entityId = useApp(s => s.activeEntityId);
	// Same name source as Home: the entity's own view frame.
	const { names } = useWallet(entityId);
	const proMode = useApp(s => s.proMode);

	const hash = String(receipt.data['hashlock'] ?? receipt.data['lockId'] ?? '');
	const query = useMemo(() => ({ entityId: entityId ?? '', q: hash, types: ['payment'], limit: 100, scanLimit: 1000 }), [entityId, hash]);
	const history = useAdapterRead<RuntimeAdapterActivityPage>(hash ? 'activity' : null, query);
	const recipient = originatedRecipient(history.data?.events ?? [], entityId ?? '', hash);
	const feeAmount = history.data?.events.find(event => event.rawType === 'HtlcInitiated' && event.hash?.toLowerCase() === hash.toLowerCase())?.feeAmount;

	const data = receipt.data;
	const isFailed = receipt.name === 'HtlcFailed';
	const { sent, counterparty: observedAccount, tokenId, amount, settledAtMs } = paymentReceiptFacts(receipt.name, data);
	const counterparty = recipient ?? observedAccount;
	const partyLabel = sent ? recipient ? 'to' : 'via account' : 'from account';
	const meta = tokenId === null ? null : getTokenMeta(tokenId);
	const money = (value: bigint | null): string => value !== null && meta ? `${formatExactMoney(value, meta.decimals)} ${meta.symbol}` : 'Not recorded';
	const amountLabel = money(amount);
	const fee = sent && feeAmount !== undefined ? BigInt(feeAmount) : null;
	const durationLabel = isFailed ? null : formatSettlementDuration(receipt.elapsedMs);
	const written = String(data['description'] || '').trim();
	const description = isRebalancePolicyMemo(written) ? '' : written;
	const clock = settledAtMs === null ? '' : formatClock(settledAtMs);
	const proof = String(data['hashlock'] || data['lockId'] || '');

	return (
		<Sheet onClose={dismiss} testId="payment-receipt">
			<div className="rcpt">
				<div className={isFailed ? 'ok bad' : 'ok'}>
					<Icon name={isFailed ? 'close' : 'check'} size={26} />
				</div>
				<div className="caps" data-testid="receipt-kicker">
					{isFailed ? 'Payment failed' : sent ? 'Paid' : 'Received'}
				</div>
				<div className="a num" data-testid="receipt-amount">
					{amountLabel}
				</div>
				<div className="to" data-testid="receipt-title">
					{partyLabel} {counterparty ? <><Identicon id={counterparty} size="line" /> {displayEntityName(names, counterparty)}</> : '—'}
					{description ? ` · ${description}` : ''}
				</div>
				{durationLabel ? (
					<div className="note" data-testid="receipt-latency">{sent ? 'Paid' : 'Received'} in {durationLabel}</div>
				) : null}
			</div>
			<div>
				<div className="kv">
					<span className="k">{isFailed ? 'Failed' : 'Settled'}</span>
					<span className="v mono">{clock || 'Time not recorded'}</span>
				</div>
				{counterparty ? (
					<div className="kv">
						<span className="k">Entity ID</span>
						<span className="v" data-testid="receipt-party-id"><CopyId value={counterparty} label="Entity ID" head={8} tail={4} /></span>
					</div>
				) : null}
				{sent ? (
					<>
						<div className="kv">
							<span className="k">Fee</span>
							<span className="v num" data-testid="receipt-fee">{fee === 0n ? 'Free' : money(fee)}</span>
						</div>
						<div className="kv">
							<span className="k">Total paid</span>
							<span className="v num" data-testid="receipt-total">{money(fee !== null && amount !== null ? amount + fee : null)}</span>
						</div>
					</>
				) : null}
				{proof ? (
					<div className="kv">
						<span className="k">Payment ID</span>
						<span className="v">
							<CopyId value={proof} label="Payment ID" head={10} tail={4} />
						</span>
					</div>
				) : null}
				{proMode ? (
					<div className="kv">
						<span className="k">Frame</span>
						<span className="v num">#{receipt.height.toLocaleString('en-US')}</span>
					</div>
				) : null}
			</div>
			<button type="button" className="btn primary" onClick={dismiss} data-testid="receipt-done">
				Done
			</button>
			<div className="rcpt-more">
				<button
					type="button"
					className="btn quiet"
					data-testid="receipt-copy"
					onClick={() => {
						const lines = [
							...receiptParty(`${sent ? 'Paid' : 'Received'} ${amountLabel} ${partyLabel}`, displayEntityName(names, counterparty), counterparty),
							description ? `For: ${description}` : '',
							sent ? `Fee: ${money(fee)}` : '',
							clock ? `Settled: ${clock}` : '',
							`Frame: #${receipt.height}`,
							proof ? `Payment ID: ${proof}` : '',
							'Payment receipt · xln',
						].filter(Boolean);
						void navigator.clipboard?.writeText(lines.join('\n'));
					}}
				>
					Copy receipt
				</button>
				<button
					type="button"
					className="btn quiet"
					data-testid="receipt-download"
					title="The receipt with its frame, proof and every event, as a file for your books"
					onClick={() => downloadJson(`xln-receipt-frame-${receipt.height}.json`, { kind: sent ? 'paid' : 'received', amount: amount?.toString() ?? null, tokenId, counterparty, description: description || undefined, fee: fee?.toString() ?? null, settledAt: clock || undefined, frame: receipt.height, proof: proof || undefined, event: receipt.name, data })}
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
