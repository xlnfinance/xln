import { Icon } from '../Icons';
import { useApp } from '../../runtime/store';
import { useSubmission } from '../../runtime/hooks';
import { sendEntityTxs } from '../../runtime/tx';
import { formatExactMoney } from '../../runtime/format';
import type { AccountView, WalletView } from '../../runtime/views';
import {
	buildSettleApproveTx,
	buildSettleRejectTx,
	describeSettlementOp,
	formatSettlementAmount,
	settlementView,
	unverifiedSettlementTokenIds,
} from '../../runtime/financial/manage';

/**
 * Settlement workspace on this account: who proposed, who signed, and what the
 * wallet can do: sign when it is our turn, or clear it while nobody has signed.
 * Execution and the on-chain batch follow automatically once both hankos are in.
 */
export function SettlementCard({ account, wallet }: { account: AccountView; wallet: WalletView }) {
	const toast = useApp(s => s.toast);
	const commandReady = useApp(s => s.commandReady);
	const tokenCatalog = useApp(s => s.tokenCatalog);
	const { busy, submit } = useSubmission<'sign' | 'cancel'>();
	const view = settlementView(account.doc, account.isLeft);
	if (!view) return null;

	const unverifiedTokens = unverifiedSettlementTokenIds(view.ops, tokenCatalog);
	const metadataVerified = unverifiedTokens.length === 0;
	const moneyOf = (tokenId: number, amount: bigint): string =>
		formatSettlementAmount(tokenId, amount, tokenCatalog, formatExactMoney);

	const sign = async (): Promise<void> => {
		const signerId = wallet.signerId;
		if (!signerId) return;
		if (!metadataVerified) {
			toast(`Token metadata unavailable from Depository for token(s): ${unverifiedTokens.join(', ')}`, 'danger');
			return;
		}
		await submit('sign', async () => {
			await sendEntityTxs(wallet.entityId, signerId, [buildSettleApproveTx(account.counterpartyId, view.workspaceHash)]);
			toast('Settlement signed');
		});
	};
	const cancel = async (): Promise<void> => {
		const signerId = wallet.signerId;
		if (!signerId) return;
		await submit('cancel', async () => {
			await sendEntityTxs(wallet.entityId, signerId, [buildSettleRejectTx(account.counterpartyId)]);
			toast(`Asked ${account.label} to clear the settlement`);
		});
	};
	const blocked = busy !== null || view.stepPending || !wallet.signerId || !commandReady;

	return (
		<div className="card" style={{ marginBottom: 14 }} data-testid="settlement-card" data-phase={view.phase}>
			<div className="sect" style={{ marginTop: 0 }}>
				<h3 className="caps">Settlement</h3>
				<span className={`state ${view.phase === 'awaiting_you' ? 'st-pending' : view.phase === 'submitted' || view.phase === 'ready' ? 'st-inflight' : 'st-settled'}`}>
					{view.label}
				</span>
			</div>
			{view.ops.map((op, index) => (
				<div key={index} className="kv">
					<span className="k">{op.type}</span>
					<span className="v" style={{ fontWeight: 400 }}>
						{describeSettlementOp(op, moneyOf, view.proposedByUs, account.isLeft)}
					</span>
				</div>
			))}
			{view.hiddenOps > 0 ? (
				<p className="note" role="alert" style={{ marginTop: 8 }}>
					This settlement has {view.hiddenOps} more steps than this screen can show, so it cannot be signed here.
				</p>
			) : null}
			<div className="kv">
				<span className="k">Signatures</span>
				<span className="v" style={{ fontWeight: 400 }}>
					you {view.signedByUs ? '✓' : '·'} · {account.label} {view.signedByThem ? '✓' : '·'}
				</span>
			</div>
			<div className="kv">
				<span className="k">Submits to Jurisdiction</span>
				<span className="v" style={{ fontWeight: 400 }}>
					{view.weExecute ? 'you' : account.label}
				</span>
			</div>
			{view.memo ? (
				<p className="note" style={{ marginTop: 8 }}>
					{view.memo}
				</p>
			) : null}
			{!metadataVerified ? (
				<p className="note" role="alert" style={{ marginTop: 8 }}>
					Token metadata unavailable from Depository for token(s): {unverifiedTokens.join(', ')}. Signing is disabled until token decimals are verified.
				</p>
			) : null}
			{/* `submitted` means it is in our batch, sent or not; a `ready` one waits until an unsent batch has left. */}
			{(view.phase === 'ready' || view.phase === 'submitted') && view.weExecute ? (
				<p className="note" style={{ marginTop: 8 }}>
					It goes out in your Depository batch. If a batch is waiting on Home, press Sign &amp; send there.
				</p>
			) : null}
			{view.stepPending ? (
				<p className="note" role="status" style={{ marginTop: 8 }} data-testid="settlement-waits">
					{account.label} has not answered your last step yet. Your money stays in this account until both sides sign.
					{account.disputed ? '' : ` If ${account.label} does not come back, press Dispute to get your money without it.`}
				</p>
			) : null}
			{view.phase === 'awaiting_you' || (view.cancellable && !account.disputed) ? (
				<div className="actions" style={{ marginTop: 12 }}>
					{view.phase === 'awaiting_you' ? (
						<button type="button" className="btn primary" disabled={blocked || !metadataVerified || view.hiddenOps > 0} onClick={() => void sign()} data-testid="settlement-sign">
							<Icon name="check" size={15} />
							{busy === 'sign' ? 'Signing…' : 'Sign settlement'}
						</button>
					) : null}
					{view.cancellable && !account.disputed ? (
						<button type="button" className="btn ghost" disabled={blocked} onClick={() => void cancel()} data-testid="settlement-cancel">
							{busy === 'cancel' ? 'Cancelling…' : view.proposedByUs ? 'Cancel settlement' : 'Refuse settlement'}
						</button>
					) : null}
				</div>
			) : null}
		</div>
	);
}
