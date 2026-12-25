import { Icon } from '../Icons';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { formatMoment, formatUsd, timeAgo } from '../../runtime/format';
import { accountSafety, formatDuration } from '../../runtime/financial/sovereignty';
import { buildDisputeFinalizeTx, buildPrepareDisputeTx, disputeView, finalizeWaitsUntil } from '../../runtime/financial/manage';
import type { AccountView, WalletView } from '../../runtime/views';
import { sendEntityTxs } from '../../runtime/tx';
import { useApp } from '../../runtime/store';
import { HoldConfirmButton } from '../HoldConfirmButton';
import { awaitsOwnReveal, GasNotice } from '../GasNotice';
import { useChainRead } from '../../runtime/hooks';
import type { JGasCheck } from '@xln/core/node/api/public/runtime-module';
import { awaitedEnd, disputeProgress } from './dispute-progress';
import { DisputeFinalization } from './DisputeFinalization';
import { MoneyTerm } from '../MoneyTerm';
import { PAYOUT_RULE } from './payout-rule';
import './manage.css';

export function DisputeControls({ account, wallet, onClose }: { account: AccountView; wallet: WalletView; onClose: () => void }) {
	const navigate = useNavigate();
	const toast = useApp(s => s.toast);
	const commandReady = useApp(s => s.commandReady);
	const commandReadyReason = useApp(s => s.commandReadyReason);
	const [busy, setBusy] = useState(false);
	const [confirmDispute, setConfirmDispute] = useState(false);
	const counterpartyId = account.counterpartyId;
	const dispute = disputeView(account.doc, account.isLeft, wallet.frame?.activeEntity?.core?.jBatchState?.batch ?? null);
	const core = wallet.frame?.activeEntity?.core;
	const waitsUntil = finalizeWaitsUntil(core, counterpartyId, dispute.timeout);
	const finalizationReady = dispute.observedOnChain && dispute.timeout > 0 && Number(core?.timestamp ?? 0) >= dispute.timeout * 1000 && waitsUntil === null;
	const gas = useChainRead<JGasCheck>('j-gas', dispute.phase === 'active' ? wallet.entityId : null).data;
	const awaited = awaitedEnd(gas, account);
	const now = Date.now();
	const progress = disputeProgress(account, wallet, now, awaited);
	const send = (txs: Parameters<typeof sendEntityTxs>[2]) => sendEntityTxs(wallet.entityId, wallet.signerId, txs);
	const run = async (label: string, work: () => Promise<void>) => {
		setBusy(true);
		try { await work(); toast(label); onClose(); navigate('/batch'); }
		catch (error) { toast(error instanceof Error ? error.message : String(error), 'danger'); }
		finally { setBusy(false); }
	};
	return (
				<div className={dispute.phase === 'active' ? 'fade-in dispute-steps' : 'fade-in'}>
					{dispute.phase !== 'closed' ? (
						<GasNotice entityId={wallet.entityId} chainId={wallet.frame?.activeEntity?.core?.config.jurisdiction?.chainId} network={wallet.jurisdiction}
							paidBy="batch" why="Without it a dispute cannot start, be answered or end." onLeave={onClose} />
					) : null}
					{progress && dispute.phase !== 'closed' ? <p className="note st-dispute" data-testid="dispute-progress">{progress}</p> : null}
					{dispute.phase === 'closed' ? (
						<p className="note" data-testid="dispute-closed">Dispute finalized. This account is permanently closed.</p>
					) : dispute.phase === 'active' ? (
						<>
							<DisputeFinalization dispute={dispute} waitsUntil={waitsUntil} isOver={now >= dispute.timeout * 1000} awaited={awaitsOwnReveal(gas?.failure) && !awaited?.unread ? undefined : awaited} finalizationReady={finalizationReady} commandReady={commandReady}
								commandReadyReason={commandReadyReason} busy={busy}
								onFinalize={() => void run('Asked to end the dispute', async () => { await send([buildDisputeFinalizeTx(counterpartyId)]); })} />
						</>
					) : dispute.phase === 'queued' ? (
						<>
							<p className="note">
								This account is frozen. Sign the J-batch; then the time to answer starts.
							</p>
							<button type="button" className="btn primary" onClick={() => { onClose(); navigate('/batch'); }} data-testid="dispute-go-batch">
								Open the J-batch
							</button>
						</>
					) : dispute.phase === 'sent' ? (
						<>
							<p className="note">
								This account stays frozen. Once the network confirms the dispute, you see here until when it can be answered and how to end it.
							</p>
						</>
					) : dispute.phase === 'preparing' ? (
						<>
							<p className="note">
								This account is frozen and your open orders are being withdrawn. The dispute joins your J-batch right after that.
							</p>
						</>
					) : (() => {
						const safety = accountSafety(account);
						const { pulls, locks } = account.doc.state;
						const expires = (pulls?.size ?? 0) + (locks?.size ?? 0) > 0;
						const totalWindowSeconds = safety.ourResponseSeconds + safety.theirResponseSeconds;
						return (
							<>
								<div className="field-head" style={{ marginBottom: 10 }}>
									<span className="note" style={{ margin: 0 }}>
										Closes this account for good. Payments stop, your open orders here are withdrawn, and the contract pays. {PAYOUT_RULE}
									</span>
									<details className="ux-help">
										<summary>?</summary>
										<ol className="note" style={{ margin: '6px 0 0', paddingLeft: 18, display: 'grid', gap: 4 }} data-testid="dispute-window-note">
											<li>The last balance you both signed goes into your J-batch. {expires ? '' : ' Nothing is sent until you sign it there.'}</li>
											<li>
												Then {account.label} has <b>{formatDuration(safety.theirResponseSeconds)}</b> to answer
												{totalWindowSeconds > safety.theirResponseSeconds
													? ` (${formatDuration(totalWindowSeconds)} for both sides together)`
													: ''}.
											</li>
											<li>After that you end the dispute and pay the network fee. The collateral is paid out, then the reserve of the side that owes. What is still missing becomes a debt.</li>
										</ol>
									</details>
								</div>
								<div className="dispute-figures" data-testid="dispute-figures">
									<div className="kv">
										<span className="k"><MoneyTerm word="collateralized" other={account} /></span>
										<span className="v num st-settled">{formatUsd(safety.securedUsd)}</span>
									</div>
									<div className="kv">
										<span className="k"><MoneyTerm word="unsecured" other={account} /></span>
										<span className="v num" style={{ color: safety.riskUsd > 0 ? 'var(--risk)' : undefined }}>
											{formatUsd(safety.riskUsd)}
										</span>
									</div>
									<div className="kv">
										<span className="k">You owe {account.label}</span>
										<span className="v num">{formatUsd(safety.owedUsd)}</span>
									</div>
									{account.frameHeight > 0 ? (
										<div className="kv stack" data-testid="dispute-state-age">
											<span className="k">
												Last balance you both signed · {formatMoment(account.doc.currentFrame.timestamp)} ({timeAgo(account.doc.currentFrame.timestamp)})
											</span>
											<span className="v">
												The dispute uses this balance. If you restored an old backup, later payments can be missing here: {account.label} can answer with
												the newer balance, and the network then pays by that one.
											</span>
										</div>
									) : null}
									<div className="kv">
										<span className="k">Their time to answer</span>
										<span className="v num">{formatDuration(safety.theirResponseSeconds)}</span>
									</div>
									{totalWindowSeconds > safety.theirResponseSeconds ? (
										<div className="kv">
											<span className="k">Both sides together</span>
											<span className="v num">{formatDuration(totalWindowSeconds)}</span>
										</div>
									) : null}
								</div>
								{expires ? (
									<p className="note" role="status" style={{ marginBottom: 12 }} data-testid="dispute-leaves-at-once">
										A payment or a swap here has a deadline. If your wallet holds its proof, the dispute is sent at once, without waiting for
										your signature on the J-batch page.
									</p>
								) : null}
								{!safety.canDisputeAlone ? (
									<p className="note st-dispute" role="alert" style={{ marginBottom: 12 }} data-testid="dispute-unsigned">
										{account.label} has not signed this account yet, so there is no signed balance to dispute with. Nothing is frozen and no money moved. Wait for{' '}
										{account.label} to answer, then try again.
									</p>
								) : null}
								{!confirmDispute ? (
									<HoldConfirmButton
										holdMs={900}
										className="btn"
										disabled={busy || !safety.canDisputeAlone}
										testId="dispute-prepare"
										holdingLabel="Keep holding to freeze this account…"
										onHoldComplete={() => {
											if (!commandReady) {
												setConfirmDispute(true);
												return;
											}
											void run('Account frozen. The dispute joins your J-batch.', async () => {
												await send([buildPrepareDisputeTx(counterpartyId)]);
											});
										}}
										onQuickClick={() => setConfirmDispute(true)}
									>
										<Icon name="shield" size={16} />
										Start a dispute…
									</HoldConfirmButton>
								) : (
									<div className="actions">
										<button type="button" className="btn primary danger" disabled={busy || !commandReady || !safety.canDisputeAlone} onClick={() => void run('Account frozen. The dispute joins your J-batch.', async () => { await send([buildPrepareDisputeTx(counterpartyId)]); })} data-testid="dispute-prepare-confirm">
											{busy ? 'Freezing…' : 'Freeze and dispute'}
										</button>
										<button type="button" className="btn ghost" disabled={busy} onClick={() => setConfirmDispute(false)}>
											Keep the account
										</button>
									</div>
								)}
							</>
						);
					})()}
				</div>
	);
}
