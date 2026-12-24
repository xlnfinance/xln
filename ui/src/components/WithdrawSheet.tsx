import { useState } from 'react';
import { CopyId } from './CopyId';
import { GasNotice } from './GasNotice';
import { Sheet } from './Sheet';
import { MovementDetail } from './history/MovementDetail';
import { useApp } from '../runtime/store';
import { formatAmount, formatExactMoney } from '../runtime/format';
import { getTokenMeta } from '../runtime/token-meta';
import { nativeGasAsset, networkAddress, type MoveIntent } from '../runtime/financial/move';
import { useMovements } from '../runtime/financial/movements';
import type { WalletView } from '../runtime/views';

const WITHDRAWAL_TYPES = ['settlement', 'j_event', 'j_batch'];

/** The sent withdrawal as its own row in the history reads it, until the chain names its transaction. */
function WithdrawReceipt({ wallet, recipient, sentAtHeight, onClose }: { wallet: WalletView; recipient: string; sentAtHeight: number; onClose: () => void }) {
	const { movements, error } = useMovements(wallet.entityId, WITHDRAWAL_TYPES, 40, []);
	const movement = movements.find(entry => entry.address === recipient.toLowerCase() && entry.height > sentAtHeight);
	return (
		<>
			{movement ? <MovementDetail movement={movement} names={wallet.names} entityId={wallet.entityId} /> : <p className="note" role="status">Recording your withdrawal…</p>}
			{movement?.txHash === null && movement.tone !== 'failed' ? (
				<p className="note" role="status">Waiting for the network to confirm. The transaction hash appears here and in Activity.</p>
			) : null}
			{error ? <p className="note" role="alert">{error}</p> : null}
			<button type="button" className="btn primary" onClick={onClose} data-testid="withdraw-done">Done</button>
		</>
	);
}

/** Everything a person must check before money leaves for an address, then the receipt of what left. */
export function WithdrawSheet({ wallet, intent, busy, onConfirm, onClose }: {
	wallet: WalletView;
	intent: MoveIntent;
	busy: boolean;
	/** Resolves true once the runtime accepted the signed withdrawal. */
	onConfirm: () => Promise<boolean>;
	onClose: (sent: boolean) => void;
}) {
	const [sentAtHeight, setSentAtHeight] = useState<number | null>(null);
	// The form behind the sheet resets after a send; the receipt keeps following the reviewed address.
	const [reviewed] = useState(intent);
	const native = useApp(s => s.externalWallet?.native ?? null);
	const meta = getTokenMeta(reviewed.tokenId);
	const chainId = wallet.frame?.activeEntity?.core?.config.jurisdiction?.chainId;
	const gas = nativeGasAsset(chainId);
	const confirm = async (): Promise<void> => {
		const height = useApp.getState().height;
		if (await onConfirm()) setSentAtHeight(height);
	};
	const direct = reviewed.from === 'external' && reviewed.to === 'external';
	if (sentAtHeight !== null) return (
		<Sheet title={direct ? 'Transfer' : 'Withdrawal'} testId="withdraw-receipt" onClose={() => onClose(true)}>
			<WithdrawReceipt wallet={wallet} recipient={reviewed.externalRecipient} sentAtHeight={sentAtHeight} onClose={() => onClose(true)} />
		</Sheet>
	);
	return (
		<Sheet title={direct ? 'Review transfer' : 'Review withdrawal'} testId="withdraw-review" onClose={() => onClose(false)}>
			<div className="kv"><span className="k">Amount</span><span className="v num">{formatExactMoney(reviewed.amount, meta.decimals)} {meta.symbol}</span></div>
			<div className="kv stack"><span className="k">To address</span><span className="v" style={{ overflowWrap: 'anywhere' }}><CopyId value={networkAddress(reviewed.externalRecipient, chainId)} label="Address" full /></span></div>
			<div className="kv"><span className="k">Jurisdiction</span><span className="v">{wallet.jurisdiction || 'Unknown'}</span></div>
			<div className="kv">
				<span className="k">Gas</span>
				<span className="v">Paid in {gas.symbol}; exact cost known after sending{native === null ? '' : ` · you have ${formatAmount(native, gas.decimals, 6)} ${gas.symbol}`}</span>
			</div>
			<GasNotice entityId={wallet.entityId} chainId={chainId} network={wallet.jurisdiction} paidBy={direct ? 'signer' : 'batch'} onLeave={() => onClose(false)} />
			<p className="note"><b>This cannot be undone.</b> Check that the address is right and that it is in {wallet.jurisdiction || 'this jurisdiction'}.</p>
			<button type="button" className="btn primary" disabled={busy} onClick={() => void confirm()} data-testid="withdraw-confirm">
				{busy ? 'Signing…' : `${direct ? 'Send' : 'Withdraw'} ${formatExactMoney(reviewed.amount, meta.decimals)} ${meta.symbol}`}
			</button>
		</Sheet>
	);
}
