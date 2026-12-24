import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { formatMoment, formatUsd, timeAgo } from '../../runtime/format';
import { accountSafety, formatDuration } from '../../runtime/financial/sovereignty';
import { buildDisputeFinalizeTx, buildPrepareDisputeTx, disputeView, finalizeWaitsUntil } from '../../runtime/financial/manage';
import type { AccountView, WalletView } from '../../runtime/views';
import { sendEntityTxs } from '../../runtime/tx';
import { useApp } from '../../runtime/store';
import { HoldConfirmButton } from '../HoldConfirmButton';
import { GasNotice } from '../GasNotice';
import { DisputeFinalization } from './DisputeFinalization';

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
	const send = (txs: Parameters<typeof sendEntityTxs>[2]) => sendEntityTxs(wallet.entityId, wallet.signerId, txs);
	const run = async (label: string, work: () => Promise<void>) => {
		setBusy(true);
		try { await work(); toast(label); onClose(); }
		catch (error) { toast(error instanceof Error ? error.message : String(error), 'danger'); }
		finally { setBusy(false); }
	};
	return (
				<div className="fade-in">
					{dispute.phase !== 'closed' ? (
						<GasNotice entityId={wallet.entityId} chainId={wallet.frame?.activeEntity?.core?.config.jurisdiction?.chainId} network={wallet.jurisdiction}
							paidBy="batch" why="Without it a dispute cannot start, be answered or end." onLeave={onClose} />
					) : null}
					{dispute.phase === 'closed' ? (
						<p className="note" data-testid="dispute-closed">Dispute finalized. This account is permanently closed.</p>
					) : dispute.phase === 'active' ? (
						<>
							<p className="state st-dispute" style={{ marginBottom: 10 }}>
								Dispute {dispute.observedOnChain ? 'in Jurisdiction' : 'queued'} · started by {dispute.startedByUs ? 'you' : account.label}
							</p>
							<DisputeFinalization dispute={dispute} waitsUntil={waitsUntil} finalizationReady={finalizationReady} commandReady={commandReady}
								commandReadyReason={commandReadyReason} busy={busy}
								onFinalize={() => void run('Finalization requested. This page shows whether it is queued or must wait.', async () => { await send([buildDisputeFinalizeTx(counterpartyId)]); })} />
						</>
					) : dispute.phase === 'queued' ? (
						<>
							<p className="state st-dispute" style={{ marginBottom: 10 }}>
								Dispute start queued
							</p>
							<p className="note">
								This account is frozen and the Jurisdiction dispute start sits in your batch. Sign and send the batch from Home; the Jurisdiction then opens the challenge
								window.
							</p>
							<button type="button" className="btn primary" onClick={() => { onClose(); navigate('/'); }} data-testid="dispute-go-batch">
								Go to batch &amp; sign
							</button>
						</>
					) : dispute.phase === 'sent' ? (
						<>
							<p className="state st-dispute" style={{ marginBottom: 10 }}>
								Dispute start sent
							</p>
							<p className="note">
								The batch with the dispute start went to the Jurisdiction. The account stays frozen; the challenge window and the finalize step appear once the
								runtime observes DisputeStarted.
							</p>
						</>
					) : dispute.phase === 'preparing' ? (
						<>
							<p className="state st-dispute" style={{ marginBottom: 10 }}>
								Preparing the dispute
							</p>
							<p className="note">
								Traffic on this account is frozen and open orders are being withdrawn. The Jurisdiction dispute start joins your batch as soon as the evidence is
								stable.
							</p>
						</>
					) : (() => {
						const safety = accountSafety(account);
						const totalWindowSeconds = safety.ourResponseSeconds + safety.theirResponseSeconds;
						return (
							<>
								<div className="field-head" style={{ marginBottom: 10 }}>
									<span className="note" style={{ margin: 0 }}>
										Freezes account, pulls hub orders, and stages Jurisdiction exit. Permanent.
									</span>
									<details className="ux-help">
										<summary>?</summary>
										<ol className="note" style={{ margin: '6px 0 0', paddingLeft: 18, display: 'grid', gap: 4 }} data-testid="dispute-window-note">
											<li>Confirming queues the latest mutually signed page into your Home batch.</li>
											<li>
												{account.label} has <b>{formatDuration(safety.theirResponseSeconds)}</b> to answer
												{totalWindowSeconds > safety.theirResponseSeconds
													? ` (${formatDuration(totalWindowSeconds)} total window)`
													: ''}.
											</li>
											<li>At timeout, finalize with gas: collateral and available debtor reserve pay out; unpaid excess becomes debt.</li>
										</ol>
									</details>
								</div>
								<div className="dispute-figures" data-testid="dispute-figures">
									<div className="kv">
										<span className="k">Enforceable in Jurisdiction</span>
										<span className="v num st-settled">{formatUsd(safety.securedUsd)}</span>
									</div>
									<div className="kv">
										<span className="k">At risk · lost if {account.label} never pays</span>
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
												Last state you both signed · {formatMoment(account.doc.currentFrame.timestamp)} ({timeAgo(account.doc.currentFrame.timestamp)})
											</span>
											<span className="v">
												The dispute uses this state. If you restored an old backup, later payments can be missing here: {account.label} can answer with
												the newer state, and the Jurisdiction then pays by that one.
											</span>
										</div>
									) : null}
									<div className="kv">
										<span className="k">Their answer window</span>
										<span className="v num">{formatDuration(safety.theirResponseSeconds)}</span>
									</div>
									{totalWindowSeconds > safety.theirResponseSeconds ? (
										<div className="kv">
											<span className="k">Total challenge window</span>
											<span className="v num">{formatDuration(totalWindowSeconds)}</span>
										</div>
									) : null}
								</div>
								{!safety.canDisputeAlone ? (
									<p className="note st-dispute" role="alert" style={{ marginBottom: 12 }} data-testid="dispute-unsigned">
										{account.label} has not signed this account yet, so there is no signed page to take to the Jurisdiction. Nothing is frozen and no money moved. Wait for{' '}
										{account.label} to answer, then try again.
									</p>
								) : null}
								{!confirmDispute ? (
									<HoldConfirmButton
										holdMs={900}
										className="btn danger"
										disabled={busy || !safety.canDisputeAlone}
										testId="dispute-prepare"
										holdingLabel="Holding · Freeze & queue dispute…"
										onHoldComplete={() => {
											if (!commandReady) {
												setConfirmDispute(true);
												return;
											}
											void run('Dispute queued in your Home batch', async () => {
												await send([buildPrepareDisputeTx(counterpartyId)]);
											});
										}}
										onQuickClick={() => setConfirmDispute(true)}
									>
										Dispute this account…
									</HoldConfirmButton>
								) : (
									<div className="actions">
										<button type="button" className="btn primary danger" disabled={busy || !commandReady || !safety.canDisputeAlone} onClick={() => void run('Dispute queued in your Home batch', async () => { await send([buildPrepareDisputeTx(counterpartyId)]); })} data-testid="dispute-prepare-confirm">
											{busy ? 'Preparing…' : 'Yes, freeze & queue dispute'}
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
