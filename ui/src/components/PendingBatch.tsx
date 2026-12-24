import { requestBatchSpeedUp } from '../runtime/financial/batch-fees';
import { requireAdapter } from '../runtime/adapter';
import { BatchFeeWarning } from './BatchFeeWarning';
import { GasNoticeView } from './GasNotice';
import { useState } from 'react';
import { useChainRead, useSubmission } from '../runtime/hooks';
import type { JBatch, JFeeQuote, JGasCheck } from '@xln/core/node/api/public/runtime-module';
import { Icon } from './Icons';
import { useApp } from '../runtime/store';
import { sendEntityTxs } from '../runtime/tx';
import { formatFee, formatMoney } from '../runtime/format';
import { getTokenMeta } from '../runtime/token-meta';
import { buildPendingBatchState, canBroadcastPendingBatch } from '@xln/frontend/lib/components/Entity/move/pending-batch';
import { nativeGasAsset, reservePreview, reserveWarning } from '../runtime/financial/move';
import { displayEntityName, type WalletView } from '../runtime/views';
import { releaseFundingDrafts } from '../runtime/financial/funding-submission';

type Item = { key: string; title: string; detail: string };

const normalizeId = (value: unknown): String => String(value || '').trim().toLowerCase();
/** A reserve-to-wallet recipient is an address left-padded to 32 bytes; the signer must see the address itself. */
const walletAddress = (value: unknown): string => {
	const hex = String(normalizeId(value));
	return hex.length === 66 && /^0x0{24}/.test(hex) ? `0x${hex.slice(26)}` : hex;
};

/** One line per queued on-chain operation, in the order the Depository applies them. */
export function batchItems(batch: JBatch, self: string, names: Map<string, string>): Item[] {
	const money = (tokenId: number, amount: bigint): string => {
		const meta = getTokenMeta(tokenId);
		return `${formatMoney(amount, meta.decimals)} ${meta.symbol}`;
	};
	const who = (id: unknown): string => displayEntityName(names, String(id || ''));
	const items: Item[] = [];
	(batch.externalTokenToReserve ?? []).forEach((op, index) =>
		items.push({ key: `e2r-${index}`, title: 'Jurisdiction → Reserve', detail: `${money(op.internalTokenId, op.amount)} to ${normalizeId(op.entity) === self || !op.entity ? 'you' : who(op.entity)}` }),
	);
	(batch.reserveToReserve ?? []).forEach((op, index) =>
		items.push({ key: `r2r-${index}`, title: normalizeId(op.receivingEntity) === self ? 'Reserve ← Reserve' : 'Reserve → Reserve', detail: `${money(op.tokenId, op.amount)} to ${who(op.receivingEntity)}` }),
	);
	(batch.collateralToReserve ?? []).forEach((op, index) =>
		items.push({ key: `c2r-${index}`, title: 'Account → Reserve', detail: `${money(op.tokenId, op.amount)} from ${who(op.counterparty)}` }),
	);
	(batch.settlements ?? []).forEach((op, index) => {
		const other = normalizeId(op.leftEntity) === self ? op.rightEntity : op.leftEntity;
		items.push({ key: `settle-${index}`, title: 'Settlement', detail: `with ${who(other)} · ${op.diffs?.length ?? 0} ${op.diffs?.length === 1 ? 'token' : 'tokens'}` });
	});
	(batch.reserveToCollateral ?? []).forEach((op, index) => {
		for (const pair of op.pairs ?? []) items.push({ key: `r2c-${index}-${pair.entity}`, title: 'Reserve → Account', detail: `${money(op.tokenId, pair.amount)} with ${who(pair.entity)}` });
	});
	(batch.reserveToExternalToken ?? []).forEach((op, index) =>
		items.push({ key: `r2e-${index}`, title: 'Reserve → Jurisdiction', detail: `${money(op.tokenId, op.amount)} to ${walletAddress(op.receivingEntity)}` }),
	);
	(batch.disputeStarts ?? []).forEach((op, index) => items.push({ key: `ds-${index}`, title: 'Dispute start', detail: `against ${who(op.counterentity)}` }));
	(batch.counterDisputes ?? []).forEach((op, index) => items.push({ key: `cd-${index}`, title: 'Dispute answer', detail: `to ${who(op.counterentity)}` }));
	(batch.disputeFinalizations ?? []).forEach((op, index) => items.push({ key: `df-${index}`, title: 'Dispute finalize', detail: `with ${who(op.counterentity)}` }));
	(batch.revealSecrets ?? []).forEach((_, index) => items.push({ key: `rs-${index}`, title: 'Claim a locked payment', detail: 'jurisdiction proof' }));
	(batch.hashLadderRegistrations ?? []).forEach((_, index) => items.push({ key: `hl-${index}`, title: 'Cross-network swap', detail: 'registration' }));
	return items;
}

function BatchItems({ items }: { items: Item[] }) {
	return (
		<div>
			{items.map(item => (
				<div key={item.key} className="kv">
					<span className="k">{item.title}</span>
					<span className="v" style={{ fontWeight: 400, overflowWrap: 'anywhere' }}>
						{item.detail}
					</span>
				</div>
			))}
		</div>
	);
}

type Action = 'clear' | 'broadcast' | 'rebroadcast' | 'sign-again' | 'remove-sent';

/**
 * The entity's queued on-chain batch. A draft waits for "Sign & send"; a sent
 * batch waits for the chain.
 */
export function PendingBatch({ wallet, compact = false }: { wallet: WalletView; compact?: boolean }) {
	const toast = useApp(s => s.toast);
	const [expanded, setExpanded] = useState(!compact);
	const commandReady = useApp(s => s.commandReady);
	const { busy, submit } = useSubmission<Action>();
	const state = wallet.frame?.activeEntity?.core?.jBatchState;
	const pending = buildPendingBatchState(state);
	const { mode, previewBatch: batch, count, sentCount } = pending;
	const clearBlocked = Boolean(state?.sentBatch) || (state?.recoveryBatches?.length ?? 0) > 0;
	// The network took another batch in place of this one, so it can never arrive. Only a person can tell whether that
	// batch did the same work, and until then everything else waits.
	const replaced = state?.sentBatch?.terminalFailure ? state.sentBatch : null;
	const feeRead = useChainRead<JFeeQuote>('j-fee', sentCount > 0 && !replaced ? wallet.entityId : null);
	const gasRead = useChainRead<JGasCheck>('j-gas', replaced ? null : wallet.entityId);
	// The network said no, for good or at every attempt, so only the person can go on: sign it again or take it away.
	const failure = gasRead.data?.failure;
	const refused = sentCount > 0 && Boolean(failure?.final || failure?.refused);
	if (!mode || !batch) return null;
	const chainId = wallet.frame?.activeEntity?.core?.config?.jurisdiction?.chainId;
	const speedUpCost = feeRead.data ? formatFee(BigInt(feeRead.data.ceilingFeeWei), nativeGasAsset(chainId)) : '';
	const warning = mode === 'draft' ? reserveWarning(reservePreview(wallet)) : null;
	const canSign = commandReady && canBroadcastPendingBatch(pending, warning);
	const items = batchItems(batch, wallet.entityId, wallet.names);
	// Signing a withdrawal is final: its amount and address are never folded away.
	const withdraws = mode === 'draft' && batch.reserveToExternalToken.length > 0;
	const open = withdraws || expanded;
	const holdsDispute = [batch.disputeStarts, batch.counterDisputes, batch.disputeFinalizations, batch.revealSecrets, batch.hashLadderRegistrations]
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
						? 'Batch submitted; waiting for the Jurisdiction to confirm'
						: action === 'sign-again'
							? 'The batch is signed and sent again'
							: action === 'remove-sent'
								? 'Batch removed'
								: 'Fee replacement requested',
			);
		});
	};

	return (
		<div className="card batch" data-testid="pending-batch" data-mode={mode}>
			<div className="sect" style={{ marginTop: 0 }}>
				<h3 className="caps">
					{mode === 'draft' ? 'Depository batch' : replaced ? 'Batch not carried out' : 'Batch in jurisdiction'} · {count}
					{!open ? (
						<span className="faint" style={{ textTransform: 'none', letterSpacing: 0, marginLeft: 8 }}>
							{Array.from(new Set(items.map(item => item.title))).slice(0, 3).join(' · ')}
						</span>
					) : null}
				</h3>
				{withdraws ? null : (
					<button type="button" className="more" onClick={() => setExpanded(value => !value)}>
						{open ? 'Hide' : 'Show'}
					</button>
				)}
			</div>
			{open ? <BatchItems items={items} /> : null}
			{warning && <p role="alert" className="note st-dispute">{warning}</p>}
			{replaced ? (
				<div data-testid="batch-replaced">
					<p role="alert" className="note st-dispute">
						The network carried out another batch of this wallet instead of this one, most likely sent from another device. This one can no
						longer arrive, so none of it was done, and new batches wait until you decide. Look in Activity first. If the other batch already did
						all that is listed here, remove this one. If it already moved a part of this money, remove this one too and send only the rest,
						because signing it again would move that part twice. Otherwise sign it again.
					</p>
					{mode === 'draft' || !open ? <BatchItems items={batchItems(replaced.batch, wallet.entityId, wallet.names)} /> : null}
				</div>
			) : (
				<GasNoticeView read={gasRead} entityId={wallet.entityId} chainId={chainId} network={wallet.jurisdiction} paidBy="batch" />
			)}
			{replaced || refused ? (
				<div className="actions" style={{ marginTop: 12 }}>
					<button type="button" className="btn primary" disabled={busy !== null || !commandReady} onClick={() => void run('sign-again')} data-testid="batch-sign-again">
						{busy === 'sign-again' ? 'Signing…' : 'Sign again'}
					</button>
					<button type="button" className="btn ghost" disabled={busy !== null || !commandReady} onClick={() => void run('remove-sent')} data-testid="batch-remove-sent">
						{busy === 'remove-sent' ? 'Removing…' : 'Remove'}
					</button>
				</div>
			) : null}
			{sentCount > 0 ? <BatchFeeWarning read={feeRead} /> : null}
			<div className="actions" style={{ marginTop: 12 }}>
				{mode === 'draft' ? (
					<>
						<button type="button" className="btn primary" disabled={busy !== null || !canSign} onClick={() => void run('broadcast')} data-testid="batch-broadcast">
							<Icon name="check" size={15} />
							{busy === 'broadcast' ? 'Signing…' : 'Sign & send'}
						</button>
						<button type="button" className="btn ghost" disabled={busy !== null || clearBlocked || !commandReady} onClick={() => void run('clear')}>
							Clear
						</button>
					</>
				) : null}
				{/* A stalled sent batch blocks the draft behind it, so its fee control stays even while a draft waits. */}
				{sentCount > 0 && !replaced && !refused ? (
					<button type="button" className="btn ghost" disabled={busy !== null || !commandReady || feeRead.loading || Boolean(feeRead.error)} onClick={() => void run('rebroadcast')}>
						{busy === 'rebroadcast' ? 'Signing…' : feeRead.data ? `Speed up · up to ${speedUpCost}` : 'Re-send'}
					</button>
				) : null}
			</div>
			{mode === 'draft' || !(replaced || refused) ? (
				<p className="note" style={{ marginTop: 8 }}>
					{mode === 'draft'
						? `These go out together in one jurisdiction transaction. Nothing moves until you sign${withdraws ? '; a withdrawal cannot be undone' : ''}.${holdsDispute ? ' Clear removes everything except the steps of an open dispute.' : ''}`
						: 'Waiting for the jurisdiction to confirm. Re-send only if it stalls.'}
				</p>
			) : null}
		</div>
	);
}
