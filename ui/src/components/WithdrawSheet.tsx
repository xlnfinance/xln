import { useState } from 'react';
import { CopyId } from './CopyId';
import { GasNotice } from './GasNotice';
import { Sheet } from './Sheet';
import { MovementDetail } from './history/MovementDetail';
import { useApp } from '../runtime/store';
import { formatAmount, formatExactMoney } from '../runtime/format';
import { getTokenMeta } from '../runtime/token-meta';
import { foreignRecipient, isUnknownEntity, nativeGasAsset, networkAddress, type MoveIntent, type SentMove } from '../runtime/financial/move';
import { directTransferMovement, useDirectTransfers } from '../runtime/financial/direct-transfers';
import { useMovements } from '../runtime/financial/movements';
import { displayEntityName, type WalletView } from '../runtime/views';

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

/** One wrong character gives another valid entity ID, and nobody can return money sent to it. */
export function UnknownEntityNote() {
	return <p className="note" role="alert" style={{ color: 'var(--dispute)' }} data-testid="unknown-entity">This wallet has never seen this entity ID. If it is wrong, your money is lost. Compare every character with the ID that the receiver gave you.</p>;
}

/** A direct transfer has its transaction from the first moment; the chain only has to confirm it. */
function DirectTransferReceipt({ wallet, txHash, onClose }: { wallet: WalletView; txHash: string; onClose: () => void }) {
	const transfer = useDirectTransfers(wallet.entityId).find(entry => entry.txHash === txHash);
	const movement = transfer ? directTransferMovement(transfer) : null;
	return (
		<>
			{movement ? <MovementDetail movement={movement} names={wallet.names} entityId={wallet.entityId} /> : (
				<>
					<div className="kv"><span className="k">Transaction</span><span className="v"><CopyId value={txHash} label="Transaction hash" /></span></div>
					<p className="note" role="alert">Your transfer was sent, but this device could not save it for Activity. Copy the transaction hash and do not send it again.</p>
				</>
			)}
			{transfer?.state === 'sent' ? <p className="note" role="status">Waiting for the network to confirm. Do not send it again: this transfer stays in Activity.</p> : null}
			{movement?.detail ? <p className="note" role="alert">{movement.detail}</p> : null}
			<button type="button" className="btn primary" onClick={onClose} data-testid="withdraw-done">Done</button>
		</>
	);
}

/** Everything a person must check before money leaves for somebody else, then the receipt of what left to an address. */
export function WithdrawSheet({ wallet, intent, busy, onConfirm, onClose }: {
	wallet: WalletView;
	intent: MoveIntent;
	busy: boolean;
	/** Resolves once the money is on its way, with the transaction of a direct transfer; null when nothing was sent. */
	onConfirm: () => Promise<SentMove | null>;
	onClose: (sent: boolean) => void;
}) {
	const [sent, setSent] = useState<(SentMove & { height: number }) | null>(null);
	// The form behind the sheet resets after a send; the receipt keeps following the reviewed address.
	const [reviewed] = useState(intent);
	const native = useApp(s => s.externalWallet?.native ?? null);
	const meta = getTokenMeta(reviewed.tokenId);
	const chainId = wallet.frame?.activeEntity?.core?.config.jurisdiction?.chainId;
	const gas = nativeGasAsset(chainId);
	const entity = foreignRecipient(wallet.entityId, reviewed);
	const confirm = async (): Promise<void> => {
		// The screen goes Home after a transfer to an entity; only an address has a receipt here.
		if (entity) {
			await onConfirm();
			return;
		}
		const height = useApp.getState().height;
		const move = await onConfirm();
		if (move) setSent({ ...move, height });
	};
	const direct = reviewed.from === 'external' && reviewed.to === 'external';
	if (sent) return (
		<Sheet title={direct ? 'Transfer' : 'Withdrawal'} testId="withdraw-receipt" onClose={() => onClose(true)}>
			{sent.txHash
				? <DirectTransferReceipt wallet={wallet} txHash={sent.txHash} onClose={() => onClose(true)} />
				: <WithdrawReceipt wallet={wallet} recipient={reviewed.externalRecipient} sentAtHeight={sent.height} onClose={() => onClose(true)} />}
		</Sheet>
	);
	return (
		<Sheet title={direct || entity ? 'Review transfer' : 'Review withdrawal'} testId="withdraw-review" onClose={() => onClose(false)}>
			<div className="kv"><span className="k">Amount</span><span className="v num">{formatExactMoney(reviewed.amount, meta.decimals)} {meta.symbol}</span></div>
			{entity ? (
				<>
					<div className="kv"><span className="k">To</span><span className="v">{reviewed.to === 'reserve' ? 'Reserve' : 'Account'} of {displayEntityName(wallet.names, entity)}</span></div>
					<div className="kv stack"><span className="k">Entity ID</span><span className="v" style={{ overflowWrap: 'anywhere' }}><CopyId value={entity} label="Entity ID" full /></span></div>
					{reviewed.to === 'account' ? <div className="kv"><span className="k">Account with</span><span className="v">{displayEntityName(wallet.names, reviewed.targetHubId)}</span></div> : null}
				</>
			) : (
				<div className="kv stack"><span className="k">To address</span><span className="v" style={{ overflowWrap: 'anywhere' }}><CopyId value={networkAddress(reviewed.externalRecipient, chainId)} label="Address" full /></span></div>
			)}
			<div className="kv"><span className="k">Jurisdiction</span><span className="v">{wallet.jurisdiction || 'Unknown'}</span></div>
			<div className="kv">
				<span className="k">Gas</span>
				<span className="v">Paid in {gas.symbol}; exact cost known after sending{native === null ? '' : ` · you have ${formatAmount(native, gas.decimals, 6)} ${gas.symbol}`}</span>
			</div>
			<GasNotice entityId={wallet.entityId} chainId={chainId} network={wallet.jurisdiction} paidBy={direct ? 'signer' : 'batch'} onLeave={() => onClose(false)} />
			{entity && isUnknownEntity(wallet, entity) ? <UnknownEntityNote /> : null}
			<p className="note"><b>This cannot be undone.</b> Check that the {entity ? 'entity ID' : 'address'} is right and that it is in {wallet.jurisdiction || 'this jurisdiction'}.</p>
			<button type="button" className="btn primary" disabled={busy} onClick={() => void confirm()} data-testid="withdraw-confirm">
				{busy ? 'Signing…' : `${direct || entity ? 'Send' : 'Withdraw'} ${formatExactMoney(reviewed.amount, meta.decimals)} ${meta.symbol}`}
			</button>
		</Sheet>
	);
}
