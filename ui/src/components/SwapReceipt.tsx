import { Link } from 'react-router-dom';
import { NO_FILTERS, writeFilters } from '../runtime/financial/activity-filters';
import { useReceipts } from '../runtime/financial/receipt-state';
import { networkTokenMeta, useNetworkTokens } from '../runtime/financial/swap-assets/catalog';
import { swapReceiptSides, swapReceiptView, type SwapReceiptEvent } from '../runtime/financial/swap-receipt-view';
import { useApp } from '../runtime/store';
import { displayEntityName, useWallet } from '../runtime/views';
import { CopyId } from './CopyId';
import { Identicon } from './Identicon';
import { ReceiptFrame } from './ReceiptFrame';

/** The receipt of one committed trade, from the same record as its notice. */
export function SwapReceipt({ receipt }: { receipt: SwapReceiptEvent }) {
	const close = useReceipts(s => s.close);
	const { names } = useWallet(useApp(s => s.activeEntityId));
	const { gave, bought } = swapReceiptSides(receipt);
	useNetworkTokens(gave.network);
	useNetworkTokens(bought.network);
	const view = swapReceiptView(receipt, networkTokenMeta(gave.tokenId, gave.network), networkTokenMeta(bought.tokenId, bought.network));
	const hub = displayEntityName(names, view.counterpartyId);
	return (
		<ReceiptFrame
			testId="swap-receipt"
			kicker={view.title}
			amount={view.got}
			title={`for ${view.gave}`}
			height={receipt.height}
			onClose={close}
			lines={[
				`${view.title}: ${view.gave} → ${view.got}`,
				...view.rows.map(([label, value]) => `${label}: ${value}`),
				`With: ${hub}`,
				`Entity ID: ${view.counterpartyId}`,
				`Order: ${view.orderId}`,
				`Frame: #${receipt.height}`,
				'Swap receipt · xln',
			]}
			record={{ kind: 'swap', ...Object.fromEntries(view.rows), with: view.counterpartyId, order: view.orderId, frame: receipt.height, event: receipt.name, data: receipt.data }}
			more={<Link className="btn quiet" to={`/activity?${writeFilters({ ...NO_FILTERS, q: view.orderId })}`} onClick={close} data-testid="receipt-activity">Show in Activity</Link>}
		>
			{view.rows.map(([label, value]) => (
				<div className="kv" key={label}>
					<span className="k">{label}</span>
					<span className="v num">{value}</span>
				</div>
			))}
			<div className="kv">
				<span className="k">With</span>
				<span className="v"><Identicon id={view.counterpartyId} size="line" /> {hub} <CopyId value={view.counterpartyId} label="Entity ID" head={8} tail={4} /></span>
			</div>
		</ReceiptFrame>
	);
}
