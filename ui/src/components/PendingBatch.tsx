import type { ReactNode } from 'react';
import { requestBatchSpeedUp } from '../runtime/financial/batch-fees';
import { requireAdapter } from '../runtime/adapter';
import { BatchFeeWarning } from './BatchFeeWarning';
import { GasNoticeView } from './GasNotice';
import { Link, useLocation } from 'react-router-dom';
import { useChainRead, useSubmission } from '../runtime/hooks';
import type { JBatch, JFeeQuote, JGasCheck } from '@xln/core/node/api/public/runtime-module';
import { Icon, type IconName } from './Icons';
import { useApp } from '../runtime/store';
import { sendEntityTxs } from '../runtime/tx';
import { formatFee, formatMoney } from '../runtime/format';
import { getTokenMeta } from '../runtime/token-meta';
import { buildPendingBatchState, canBroadcastPendingBatch } from '@xln/frontend/lib/components/Entity/move/pending-batch';
import { nativeGasAsset, reservePreview, reserveWarning } from '../runtime/financial/move';
import { displayEntityName, type WalletView } from '../runtime/views';
import { releaseFundingDrafts } from '../runtime/financial/funding-submission';

/** One operation: what it is, with whom, and line by line what it does and with how much. */
type Item = { key: string; icon: IconName; title: string; lines: Array<{ note: string; amount?: string }> };

const normalizeId = (value: unknown): string => String(value || '').trim().toLowerCase();
/** A reserve-to-wallet recipient is an address left-padded to 32 bytes; the signer must see the address itself. */
const walletAddress = (value: unknown): string => {
	const hex = normalizeId(value);
	return hex.length === 66 && /^0x0{24}/.test(hex) ? `0x${hex.slice(26)}` : hex;
};

/** Every queued operation, in the order in which the contract carries it out. */
export function batchItems(batch: JBatch, { entityId: self, names, accounts }: Pick<WalletView, 'entityId' | 'names' | 'accounts'>): Item[] {
	const money = (tokenId: number, amount: bigint): string => {
		const meta = getTokenMeta(tokenId);
		return `${formatMoney(amount < 0n ? -amount : amount, meta.decimals)} ${meta.symbol}`;
	};
	const who = (id: unknown): string => displayEntityName(names, String(id || ''));
	/** What the last balance that both sides signed says about an account. */
	const balance = (id: unknown): Item['lines'] =>
		(accounts.find(account => account.counterpartyId === normalizeId(id))?.tokens ?? []).filter(token => token.signed !== 0n)
			.map(token => ({ note: token.signed > 0n ? 'Your balance there' : 'You owe there', amount: money(token.tokenId, token.signed) }));
	const items: Item[] = [];
	(batch.externalTokenToReserve ?? []).forEach((op, index) => items.push({
		key: `e2r-${index}`, icon: 'receive',
		title: normalizeId(op.entity) === self || !op.entity ? 'Deposit to your reserve' : `Deposit to the reserve of ${who(op.entity)}`,
		lines: [{ note: 'From your address on the network', amount: money(op.internalTokenId, op.amount) }],
	}));
	(batch.reserveToReserve ?? []).forEach((op, index) => items.push({
		key: `r2r-${index}`, icon: 'pay', title: `Payment to ${who(op.receivingEntity)}`,
		// A shortened id can be imitated, so without a name the whole one is shown.
		lines: [{ note: `From your reserve to ${names.has(normalizeId(op.receivingEntity)) ? 'theirs' : op.receivingEntity}`, amount: money(op.tokenId, op.amount) }],
	}));
	(batch.collateralToReserve ?? []).forEach((op, index) => items.push({
		key: `c2r-${index}`, icon: 'receive', title: `Move out of your account with ${who(op.counterparty)}`,
		lines: [{ note: 'To your reserve', amount: money(op.tokenId, op.amount) }],
	}));
	(batch.settlements ?? []).forEach((op, index) => {
		const isLeft = normalizeId(op.leftEntity) === self;
		const other = who(isLeft ? op.rightEntity : op.leftEntity);
		items.push({
			key: `settle-${index}`, icon: 'swap', title: `Settlement with ${other}`,
			lines: [
				...op.diffs.flatMap(({ tokenId, leftDiff, rightDiff, collateralDiff, ondeltaDiff }) => {
					const [own, theirs, share] = isLeft ? [leftDiff, rightDiff, ondeltaDiff] : [rightDiff, leftDiff, collateralDiff - ondeltaDiff];
					// Money that only changes its place leaves what a side owns as it was. The rest is a payment.
					const paid = own + share;
					return ([
						[own, own > 0n ? 'From the account to your reserve' : 'From your reserve into the account'],
						[theirs, theirs > 0n ? `From the account to the reserve of ${other}` : `From the reserve of ${other} into the account`],
						[paid, paid > 0n ? `${other} pays you` : `You pay ${other}`],
					] as const).filter(([amount]) => amount !== 0n).map(([amount, note]) => ({ note, amount: money(tokenId, amount) }));
				}),
				...(op.forgiveDebts ?? []).map(debt => ({
					note: `${debt.leftIsDebtor === isLeft ? `${other} forgives your debt` : `You forgive the debt of ${other}`} in ${getTokenMeta(debt.tokenId).symbol}`,
				})),
			],
		});
	});
	(batch.disputeStarts ?? []).forEach((op, index) => items.push({
		key: `ds-${index}`, icon: 'shield', title: `Dispute start with ${who(op.counterentity)}`,
		lines: [{ note: `The network gets the last balance you both signed. Then ${who(op.counterentity)} has time to answer.` }, ...balance(op.counterentity)],
	}));
	(batch.counterDisputes ?? []).forEach((op, index) => items.push({
		key: `cd-${index}`, icon: 'shield', title: `Dispute answer to ${who(op.counterentity)}`,
		lines: [{ note: 'The network gets a newer balance you both signed, and then pays by that one.' }, ...balance(op.counterentity)],
	}));
	(batch.revealSecrets ?? []).forEach((_, index) => items.push({
		key: `rs-${index}`, icon: 'lock', title: 'Claim a locked payment', lines: [{ note: 'The network gets the secret that unlocks it.' }],
	}));
	(batch.hashLadderRegistrations ?? []).forEach((_, index) => items.push({
		key: `hl-${index}`, icon: 'swap', title: 'Cross-network swap', lines: [{ note: 'The network gets the proof of how much was swapped.' }],
	}));
	(batch.disputeFinalizations ?? []).forEach((op, index) => items.push({
		key: `df-${index}`, icon: 'shield', title: `Dispute end with ${who(op.counterentity)}`,
		lines: [{ note: 'The collateral is paid out, then the reserve of the side that owes. What is still missing becomes a debt.' }, ...balance(op.counterentity)],
	}));
	(batch.reserveToCollateral ?? []).forEach((op, index) => {
		for (const pair of op.pairs ?? []) items.push({
			key: `r2c-${index}-${pair.entity}`, icon: 'arrow',
			title: `Move into ${normalizeId(op.receivingEntity) === self ? 'your account' : `the account of ${who(op.receivingEntity)}`} with ${who(pair.entity)}`,
			lines: [{ note: 'From your reserve, as collateral', amount: money(op.tokenId, pair.amount) }],
		});
	});
	(batch.reserveToExternalToken ?? []).forEach((op, index) => items.push({
		key: `r2e-${index}`, icon: 'pay', title: 'Withdrawal',
		lines: [{ note: `From your reserve to ${walletAddress(op.receivingEntity)}`, amount: money(op.tokenId, op.amount) }],
	}));
	return items;
}

/** The same operations as one sentence, for a proposal that a board votes on. */
export const batchWords = (...batch: Parameters<typeof batchItems>): string =>
	batchItems(...batch).map(({ title, lines }) => `${title} (${lines.map(({ note, amount }) => (amount ? `${note}: ${amount}` : note)).join(' ')})`).join('; ');

/** One side of the queue: what still waits for the signature, or what is on its way. `acts` is a batch that only the person can move on. */
function BatchCard({ title, note, count, batch, wallet, acts, children }: {
	title: string; note: ReactNode; count: number; batch: JBatch; wallet: WalletView; acts: boolean; children: ReactNode;
}) {
	return (
		<section className={`card batch${acts ? ' acts' : ''}`}>
			<header>
				<Icon name={acts ? 'sign' : 'activity'} size={18} />
				<div>
					<h3>{title} <span>{count} {count === 1 ? 'operation' : 'operations'}</span></h3>
					{note}
				</div>
			</header>
			<ul>
				{batchItems(batch, wallet).map(item => (
					<li key={item.key}>
						<Icon name={item.icon} size={16} />
						<div>
							<b>{item.title}</b>
							{item.lines.map(({ note: what, amount }, index) => <p key={index}><span>{what}</span>{amount ? <strong className="num">{amount}</strong> : null}</p>)}
						</div>
					</li>
				))}
			</ul>
			{children}
		</section>
	);
}

/** What the network accepts in one transaction: an answer in a dispute, a start or an end of one, and moves never share it, and every end goes alone. */
export const goesInParts = (batch: JBatch): boolean =>
	Number(batch.counterDisputes.length + batch.hashLadderRegistrations.length + batch.revealSecrets.length > 0) +
	Math.max(Math.min(batch.disputeStarts.length, 1), batch.disputeFinalizations.length) +
	Number(batch.externalTokenToReserve.length + batch.reserveToReserve.length + batch.reserveToCollateral.length +
		batch.collateralToReserve.length + batch.settlements.length + batch.reserveToExternalToken.length > 0) > 1;

type Action = 'clear' | 'broadcast' | 'rebroadcast' | 'sign-again' | 'remove-sent';

/** The queued on-chain batches: the one on its way first, because the one that waits for the signature goes out after it. */
export function PendingBatch({ wallet }: { wallet: WalletView }) {
	const { pathname } = useLocation();
	const toast = useApp(s => s.toast);
	const commandReady = useApp(s => s.commandReady);
	const { busy, submit } = useSubmission<Action>();
	const state = wallet.frame?.activeEntity?.core?.jBatchState;
	const pending = buildPendingBatchState(state);
	const { mode, draftCount, sentCount } = pending;
	const clearBlocked = Boolean(state?.sentBatch) || (state?.recoveryBatches?.length ?? 0) > 0;
	// The network took another batch in place of this one, so it can never arrive. Only a person can tell whether that
	// batch did the same work, and until then everything else waits.
	const replaced = state?.sentBatch?.terminalFailure ? state.sentBatch : null;
	const feeRead = useChainRead<JFeeQuote>('j-fee', sentCount > 0 && !replaced ? wallet.entityId : null);
	const gasRead = useChainRead<JGasCheck>('j-gas', replaced ? null : wallet.entityId);
	// The network said no, for good or at every attempt, so only the person can go on: sign it again or take it away.
	const failure = gasRead.data?.failure;
	const refused = sentCount > 0 && Boolean(failure?.final || failure?.refused);
	if (!mode || !state) return null;
	const { batch: draft, sentBatch } = state;
	const chainId = wallet.frame?.activeEntity?.core?.config?.jurisdiction?.chainId;
	const speedUpCost = feeRead.data ? formatFee(BigInt(feeRead.data.ceilingFeeWei), nativeGasAsset(chainId)) : '';
	const warning = mode === 'draft' ? reserveWarning(reservePreview(wallet)) : null;
	const canSign = commandReady && canBroadcastPendingBatch(pending, warning);
	const holdsDispute = [draft.disputeStarts, draft.counterDisputes, draft.disputeFinalizations, draft.revealSecrets, draft.hashLadderRegistrations]
		.some(steps => steps.length > 0);

	const run = async (action: Action): Promise<void> => {
		const signerId = wallet.signerId;
		if (!signerId || (action === 'clear' && clearBlocked) || (action === 'broadcast' && !canSign)) return;
		await submit(action, async () => {
			if (action === 'rebroadcast' && feeRead.data) {
				const sent = await requestBatchSpeedUp({ adapter: requireAdapter(), entityId: wallet.entityId, signerId,
					quote: feeRead.data, cost: speedUpCost, confirm: message => window.confirm(message),
					rebroadcast: gasBumpBps => sendEntityTxs(wallet.entityId, signerId, [{ type: 'j_rebroadcast', data: { gasBumpBps } }]) });
				if (!sent) return;
			} else await sendEntityTxs(wallet.entityId, signerId, [
				action === 'clear' ? { type: 'j_clear_batch', data: { reason: 'global-batch-bar-clear' } }
					: action === 'sign-again' || action === 'remove-sent'
						? { type: 'j_abort_sent_batch', data: { reason: action, requeueToCurrent: action === 'sign-again' } }
					: action === 'broadcast' ? { type: 'j_broadcast', data: {} } : { type: 'j_rebroadcast', data: {} },
			]);
			if (action === 'clear' || action === 'remove-sent') releaseFundingDrafts(wallet.entityId);

			toast(
				action === 'clear'
					? holdsDispute ? 'Batch cleared. The steps of the dispute stay.' : 'Batch cleared'
					: action === 'broadcast'
						? 'Sent. Waiting for the network to confirm.'
						: action === 'sign-again'
							? 'Signed and sent again'
							: action === 'remove-sent'
								? 'Batch removed'
								: 'Sent again with a higher fee',
			);
		});
	};

	const gas = replaced ? null : <GasNoticeView read={gasRead} entityId={wallet.entityId} chainId={chainId} network={wallet.jurisdiction} paidBy="batch" />;
	return (
		<div className="batches" data-testid="pending-batch" data-mode={mode}>
			{sentCount > 0 && sentBatch ? (
				<BatchCard title={replaced || refused ? 'Batch not carried out' : 'Batch sent'} count={sentCount} batch={sentBatch.batch} wallet={wallet} acts={Boolean(replaced || refused)}
					note={replaced || refused ? null : <p>Waiting for the network to confirm. Re-send only if it stalls.</p>}>
					{replaced ? (
						<p role="alert" className="note issue" data-testid="batch-replaced">
							The network carried out another batch of this wallet instead of this one, most likely sent from another device. This one can no
							longer arrive, so none of it was done, and new batches wait until you decide. Look in Activity first. If the other batch already did
							all that is listed here, remove this one. If it already moved a part of this money, remove this one too and send only the rest,
							because signing it again would move that part twice. Otherwise sign it again.
						</p>
					) : gas}
					<BatchFeeWarning read={feeRead} />
					<div className="batch-actions">
						{replaced || refused ? (
							<>
								<button type="button" className="btn primary" disabled={busy !== null || !commandReady} onClick={() => void run('sign-again')} data-testid="batch-sign-again">
									{busy === 'sign-again' ? 'Signing…' : 'Sign again'}
								</button>
								<button type="button" className="btn ghost" disabled={busy !== null || !commandReady} onClick={() => void run('remove-sent')} data-testid="batch-remove-sent">
									{busy === 'remove-sent' ? 'Removing…' : 'Remove'}
								</button>
							</>
						) : (
							<button type="button" className="btn ghost" disabled={busy !== null || !commandReady || feeRead.loading || Boolean(feeRead.error)} onClick={() => void run('rebroadcast')}>
								{busy === 'rebroadcast' ? 'Signing…' : feeRead.data ? `Speed up · up to ${speedUpCost}` : 'Re-send'}
							</button>
						)}
					</div>
				</BatchCard>
			) : null}
			{draftCount > 0 ? (
				<BatchCard title="Batch not sent yet" count={draftCount} batch={draft} wallet={wallet} acts
					note={<p>Nothing here has reached the network yet. Until you sign, you can add more.{goesInParts(draft)
						? ' It goes out in several transactions, one after the other, because dispute steps and moves never share one. Keep this wallet open until the last one is confirmed.' : ''}</p>}>
					{warning ? <p role="alert" className="note issue">{warning}</p> : null}
					{sentCount > 0 ? null : gas}
					<div className="batch-actions">
						<button type="button" className="btn primary" disabled={busy !== null || !canSign} onClick={() => void run('broadcast')} data-testid="batch-broadcast">
							<Icon name="check" size={15} />
							{busy === 'broadcast' ? 'Signing…' : 'Sign and send'}
						</button>
						{pathname === '/move' ? null : <Link className="btn ghost" to="/move" data-testid="batch-add"><Icon name="plus" size={15} />Add more</Link>}
						<button type="button" className="btn ghost" disabled={busy !== null || clearBlocked || !commandReady} onClick={() => void run('clear')}>
							Clear
						</button>
					</div>
					{sentCount > 0 ? <p className="note">You can sign or clear this batch once the other one is confirmed.</p> : null}
					{draft.reserveToExternalToken.length > 0 ? <p className="note">A withdrawal cannot be undone.</p> : null}
					{holdsDispute ? <p className="note">Clear removes everything except the steps of an open dispute.</p> : null}
				</BatchCard>
			) : null}
		</div>
	);
}
