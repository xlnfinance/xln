import { useState } from 'react';
import { CopyId } from './CopyId';
import { GasNotice } from './GasNotice';
import { Sheet } from './Sheet';
import { MovementDetail } from './history/MovementDetail';
import { useApp } from '../runtime/store';
import { formatAmount, formatExactMoney } from '../runtime/format';
import { getTokenMeta } from '../runtime/token-meta';
import { foreignRecipient, isUnknownEntity, nativeGasAsset, networkAddress, type MoveIntent } from '../runtime/financial/move';
import { directTransferMovement, useDirectTransfers } from '../runtime/financial/direct-transfers';
import { displayEntityName, type WalletView } from '../runtime/views';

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
			{movement?.detail ? <p className="note" role={transfer?.state === 'sent' ? 'status' : 'alert'}>{movement.detail}</p> : null}
			<button type="button" className="btn primary" onClick={onClose} data-testid="withdraw-done">Done</button>
		</>
	);
}

/** Everything a person must check before money leaves for somebody else. A direct transfer leaves at once and shows its receipt here. */
export function WithdrawSheet({ wallet, intent, busy, onConfirm, onClose }: {
	wallet: WalletView;
	intent: MoveIntent;
	busy: boolean;
	/** Resolves with the transaction of a direct transfer; null when nothing was sent. */
	onConfirm: () => Promise<string | null>;
	onClose: (sent: boolean) => void;
}) {
	const [sent, setSent] = useState<string | null>(null);
	// The form behind the sheet resets after a send; the receipt keeps following the reviewed address.
	const [reviewed] = useState(intent);
	const native = useApp(s => s.externalWallet?.native ?? null);
	const meta = getTokenMeta(reviewed.tokenId);
	const jurisdiction = wallet.frame?.activeEntity?.core?.config.jurisdiction;
	const chainId = jurisdiction?.chainId;
	const gas = nativeGasAsset(chainId, jurisdiction?.depositoryAddress);
	const entity = foreignRecipient(wallet.entityId, reviewed);
	const direct = reviewed.from === 'external' && reviewed.to === 'external';
	if (sent) return (
		<Sheet title="Transfer" testId="withdraw-receipt" onClose={() => onClose(true)}>
			<DirectTransferReceipt wallet={wallet} txHash={sent} onClose={() => onClose(true)} />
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
			{direct ? (
				<>
					<div className="kv">
						<span className="k">Jurisdiction fee</span>
						<span className="v">Paid in {gas.symbol}; exact cost known after sending{native === null ? '' : ` · you have ${formatAmount(native, gas.decimals, 6)} ${gas.symbol}`}</span>
					</div>
					<GasNotice entityId={wallet.entityId} chainId={chainId} depository={jurisdiction?.depositoryAddress} network={wallet.jurisdiction} paidBy="signer" onLeave={() => onClose(false)} />
				</>
			) : null}
			{entity && isUnknownEntity(wallet, entity) ? <UnknownEntityNote /> : null}
			<p className="note"><b>This cannot be undone.</b> Check that the {entity ? 'entity ID' : 'address'} is right and that it is in {wallet.jurisdiction || 'this jurisdiction'}.</p>
			<button type="button" className="btn primary" disabled={busy} onClick={() => void onConfirm().then(setSent)} data-testid="withdraw-confirm">
				{direct ? (busy ? 'Signing…' : `Send ${formatExactMoney(reviewed.amount, meta.decimals)} ${meta.symbol}`) : busy ? 'Adding…' : 'Add to J-batch'}
			</button>
		</Sheet>
	);
}
