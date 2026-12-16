import { useTourObservations } from '../tour/observations';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { getDesktopBridge, type DesktopRecoveryStatus } from '../runtime/desktop';
import { MANAGE, PageHead } from '../components/PageHead';
import { useNavigate } from 'react-router-dom';
import { Bar } from '../components/Bars';
import { CopyId } from '../components/CopyId';
import { Icon } from '../components/Icons';
import { Watchtower } from '../components/Watchtower';
import { getAdapter, getEmbeddedEnv } from '../runtime/adapter';
import { RECOVERY_CHANGED, recordFileBackup } from '../runtime/backup-records';
import { useBackupState } from '../runtime/backup-state';
import { ErrorText } from '../components/ErrorText';
import { useApp } from '../runtime/store';
import { formatUsd, shortId, timeAgo } from '../runtime/format';
import { useWallet } from '../runtime/views';
import { accountSafety, formatDuration } from '../runtime/financial/sovereignty';
import { encryptTip } from '../runtime/recovery';
import { getXLN } from '../runtime/xln-loader';

/**
 * The certainty screen. Not balances: who holds the keys, which state is
 * enforceable right now, what is exposed to whom, and the evidence a dispute
 * would use. Everything shown is read from signed state, nothing is inferred.
 */
export function Sovereignty() {
	const navigate = useNavigate();
	const entityId = useApp(s => s.activeEntityId);
	const vaults = useApp(s => s.vaults);
	const activeVaultId = useApp(s => s.activeVaultId);
	const sessionSeeds = useApp(s => s.sessionSeeds);
	const [exporting, setExporting] = useState(false);
	const [exportError, setExportError] = useState<string | null>(null);
	const desktop = getDesktopBridge();
	const [desktopStatus, setDesktopStatus] = useState<DesktopRecoveryStatus | null>(null);
	const refreshDesktopBackup = useCallback(async () => {
		if (!desktop?.getRecoveryStatus) return;
		try {
			setDesktopStatus(await desktop.getRecoveryStatus());
		} catch {}
	}, [desktop]);
	useEffect(() => {
		void refreshDesktopBackup();
		const onUpdated = () => void refreshDesktopBackup();
		window.addEventListener(RECOVERY_CHANGED, onUpdated);
		return () => window.removeEventListener(RECOVERY_CHANGED, onUpdated);
	}, [refreshDesktopBackup]);
	const toast = useApp(s => s.toast);
	const assetsLoaded = useApp(s => s.externalWallet !== null);
	const wallet = useWallet(entityId);
	const vault = vaults.find(entry => entry.id === activeVaultId) ?? null;
	const adapter = getAdapter();
	const core = wallet.frame?.activeEntity?.core;
	const safety = useMemo(() => wallet.accounts.map(accountSafety), [wallet.accounts]);
	const totals = safety.reduce(
		(sum, entry) => ({ risk: sum.risk + entry.riskUsd, secured: sum.secured + entry.securedUsd, owed: sum.owed + entry.owedUsd }),
		{ risk: 0, secured: 0, owed: 0 },
	);
	const cosigned = safety.filter(entry => entry.frameCosigned).length;
	const alone = safety.filter(entry => entry.canDisputeAlone).length;
	const lastFrameAt = Number(core?.timestamp || 0);

	const keysWhere =
		vault?.kind === 'brainvault'
			? 'Your exact name, passphrase and level recreate these keys on any device. Your account balances come back only from a backup.'
			: vault?.kind === 'mnemonic'
				? 'Your recovery phrase recreates these keys on any device. Your account balances come back only from a backup.'
				: vault?.kind === 'remote'
					? `Held by the runtime at ${vault.remote?.wsUrl ?? '—'}. This device only reads and, with an admin key, instructs.`
					: 'A throwaway demo key kept in this browser. Test money only.';

	const seed = activeVaultId ? sessionSeeds[activeVaultId] : undefined;
	const exportEvidence = async (): Promise<void> => {
		setExportError(null);
		setExporting(true);
		try {
			const env = getEmbeddedEnv();
			if (!env || !seed) throw new Error('Unlock this wallet on this device to save a backup.');
			const bundle = await encryptTip(await getXLN(), env, seed);
			if (!bundle) throw new Error('There is no committed wallet state to back up yet.');
			const url = URL.createObjectURL(new Blob([JSON.stringify({ bundles: [bundle] })], { type: 'application/json' }));
			const anchor = document.createElement('a');
			anchor.href = url;
			const fileName = `xln-backup-${wallet.entityId.slice(2, 10)}-frame-${bundle.height}.json`;
			anchor.download = fileName;
			anchor.click();
			setTimeout(() => URL.revokeObjectURL(url), 1_000);
			useTourObservations.setState({ exported: { runtimeId: String(env.runtimeId), entityId: wallet.entityId, height: wallet.frameHeight } });
			if (activeVaultId) recordFileBackup(activeVaultId, bundle.height);
			toast(`Saved ${fileName}. Look for it in your downloads folder.`);
		} catch (error) {
			setExportError(error instanceof Error ? error.message : String(error));
		} finally { setExporting(false); }
	};

	const backup = useBackupState();
	const focusTowerInput = () => {
		const el = document.querySelector<HTMLInputElement>('[data-testid="watchtower-url"]');
		el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
		el?.focus();
	};
	return (
		<div className="screen fade-in">
			<PageHead title="Security and recovery" parent={MANAGE} />
			{backup ? (
				<div className={`notice${backup.state === 'current' ? ' calm' : ''}`} role="status" data-testid="backup-notice" style={{ justifyContent: 'space-between', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
					<span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
						<Icon name="shield" size={16} />
						<span>
							<strong>{backup.label}.</strong>
							{backup.state === 'behind' ? ' Newer changes are on this device only.' : ''}
							{backup.state === 'none' ? ' Save a backup file: with it, your name and passphrase bring the money back on any device.' : ''}
						</span>
					</span>
					<span style={{ display: 'inline-flex', gap: 8, flexWrap: 'wrap' }}>
						<button type="button" className="btn sm" onClick={focusTowerInput}>
							Add watchtower
						</button>
						<button type="button" className="btn primary sm" onClick={exportEvidence} disabled={exporting || !seed || !getEmbeddedEnv()}>
							{exporting ? 'Saving…' : 'Save backup file'}
						</button>
					</span>
				</div>
			) : null}
			<div className="two-col sovereignty-col">
				<div>
					{/* This page opens without a balance read; a total with the on-chain part missing would be wrong. */}
					{assetsLoaded ? <div className="hero" data-testid="sovereignty-hero">
						<div className="hero-pair">
							<div>
								<div className="hero-label">Backed on-chain</div>
								<div className="display num" style={{ fontSize: 40, lineHeight: 1.1 }}>
									{formatUsd(wallet.usd.onchain + wallet.usd.reserve + totals.secured)}
								</div>
							</div>
							<div>
								<div className="hero-label">At risk · unbacked</div>
								<div className="display num" style={{ fontSize: 40, lineHeight: 1.1, color: totals.risk > 0 ? 'var(--risk)' : undefined }}>
									{formatUsd(totals.risk)}
								</div>
							</div>
						</div>
						<div className="rb">
							<Bar
								segments={[
									{ usd: wallet.usd.onchain, kind: 'onchain' },
									{ usd: wallet.usd.reserve, kind: 'reserve' },
									{ usd: totals.secured, kind: 'coll' },
									{ usd: totals.risk, kind: 'risk' },
								]}
								height={8}
							/>
						</div>
						<div className="tiers">
							<span><i className="sw c-onchain" /> On-chain <b className="num">{formatUsd(wallet.usd.onchain)}</b></span>
							<span><i className="sw c-reserve" /> Reserve <b className="num">{formatUsd(wallet.usd.reserve)}</b></span>
							<span><i className="sw c-coll" /> Collateral-backed <b className="num">{formatUsd(totals.secured)}</b></span>
							<span data-testid="sovereignty-risk"><i className="sw c-risk" /> At risk <b className="num">{formatUsd(totals.risk)}</b></span>
						</div>
						<p className="note" style={{ marginTop: 10 }}>
							Green funds are enforceably backed on-chain; violet depends on counterparty credit until collateral is posted.
						</p>
						<details className="disclosure" style={{ marginTop: 6 }}>
							<summary>How on-chain recovery works</summary>
							<p className="note">
								Enforcing an account claim requires signed evidence and gas; outdated-state disputes must be answered before their deadlines.
								Keep your wallet online or add a watchtower. Unsecured promises are not guaranteed if a counterparty defaults.
							</p>
						</details>
					</div> : null}

					<div className="card" data-testid="sovereignty-keys">
						<h3 className="caps">Keys</h3>
						<div className="kv" style={{ marginTop: 8 }}>
							<span className="k">Vault</span>
							<span className="v">{vault?.name ?? '—'}</span>
						</div>
						<div className="kv">
							<span className="k">Signer</span>
							<span className="v" style={{ fontWeight: 400 }}>
								<CopyId value={wallet.signerId} label="Signer address" />
							</span>
						</div>
						<div className="kv">
							<span className="k">Entity</span>
							<span className="v" style={{ fontWeight: 400 }}>
								<CopyId value={wallet.entityId} label="Entity id" />
							</span>
						</div>
						<p className="note" style={{ marginTop: 8 }}>
							{keysWhere}
						</p>
					</div>

					<div className="card" data-testid="sovereignty-ledger">
						<h3 className="caps">Ledger</h3>
						<div className="kv" style={{ marginTop: 8 }}>
							<span className="k">Runtime</span>
							<span className="v" style={{ fontWeight: 400 }}>
								{adapter?.mode === 'remote' ? 'remote' : 'in this page'} · {adapter ? shortId(adapter.runtimeId, 8, 4) : '—'}
							</span>
						</div>
						<div className="kv">
							<span className="k">Frame</span>
							<span className="v num">
								#{wallet.frameHeight.toLocaleString('en-US')}
								{lastFrameAt > 0 ? <span className="faint"> · signed {timeAgo(lastFrameAt)}</span> : null}
							</span>
						</div>
						<div className="kv">
							<span className="k">Jurisdiction</span>
							<span className="v" style={{ fontWeight: 400 }}>
								{wallet.jurisdiction || '—'}
								{core?.config?.jurisdiction?.depositoryAddress ? <span className="mono faint"> · Depository {shortId(core.config.jurisdiction.depositoryAddress, 6, 4)}</span> : null}
							</span>
						</div>
						<div className="kv">
							<span className="k">Accounts co-signed</span>
							<span className={`v num ${cosigned === safety.length ? 'st-settled' : 'st-pending'}`}>
								{cosigned} of {safety.length}
							</span>
						</div>
						<div className="kv">
							<span className="k">Can dispute without asking</span>
							<span className={`v num ${alone === safety.length ? 'st-settled' : 'st-pending'}`}>
								{alone} of {safety.length}
							</span>
						</div>
						{safety.length > 0 ? (
							<p className="note" style={{ marginTop: 10 }} data-testid="evidence-preview">
								Inside: {safety.length} {safety.length === 1 ? 'account' : 'accounts'} ·{' '}
								{safety.map(entry => `${entry.label} at frame #${entry.frameHeight}${entry.frameCosigned ? ', co-signed' : ''}`).join(' · ')} · both parties&apos;
								signatures and Account states in an encrypted recovery snapshot.
							</p>
						) : null}
						<button type="button" className="btn quiet" style={{ marginTop: 12, marginRight: 8 }} onClick={() => window.print()} data-testid="sovereignty-print" title="This page as a printed report or PDF, for a board or an auditor">
							Print report / PDF
						</button>
						<button type="button" className="btn" style={{ marginTop: 12 }} onClick={exportEvidence} disabled={exporting || !seed || !getEmbeddedEnv()} data-testid="evidence-export">
							<Icon name="shield" size={15} />
							{exporting ? 'Saving…' : 'Save backup file'}
						</button>
						<p className="note" style={{ marginTop: 8 }}>
							The file is encrypted. Keep a current copy off this device. To restore on another device, enter {vault?.kind === 'brainvault' ? 'the same name, passphrase and level' : 'your recovery phrase'} and choose this file.
						</p>
						{exportError && <div role="alert" className="note"><ErrorText message={exportError} /></div>}
					</div>
				</div>
				<div className="aside">
					{desktop ? (
						<div className="card" data-testid="desktop-auto-backup" style={{ marginBottom: 14 }}>
							<h3 className="caps">Mac Desktop Auto-Backup</h3>
							<div className="kv" style={{ marginTop: 8 }}>
								<span className="k">Merkle bundle height</span>
								<span className="v num">#{desktopStatus?.latestHeight ?? 0}</span>
							</div>
							<div className="kv">
								<span className="k">Saved snapshots</span>
								<span className="v num">{desktopStatus?.files.length ?? 0}</span>
							</div>
							<div className="kv">
								<span className="k">Backup folder</span>
								<span className="v mono" style={{ fontWeight: 400, wordBreak: 'break-all' }}>{desktopStatus?.dir ?? 'Application Support'}</span>
							</div>
							{desktop.pickRecoveryDir ? (
								<button
									type="button"
									className="btn ghost"
									style={{ marginTop: 10 }}
									onClick={() => void desktop.pickRecoveryDir?.().then(() => refreshDesktopBackup())}
									data-testid="desktop-pick-recovery-dir"
								>
									Choose backup folder (iCloud / External)
								</button>
							) : null}
							<p className="note" style={{ marginTop: 8 }}>
								Automatically writes encrypted LevelDB Merkle recovery bundles (preserving counterparty dispute proofs across restarts).
							</p>
						</div>
					) : null}
					<Watchtower accountCount={safety.length} />
					<div className="card" data-testid="sovereignty-accounts">
						<h3 className="caps">Per counterparty</h3>
						{safety.length === 0 ? (
							<p className="note" style={{ padding: '6px 0' }}>
								No accounts yet.
							</p>
						) : null}
						{safety.map((entry, index) => (
							<button key={entry.counterpartyId} type="button" className={`row tappable${index === 0 ? ' first' : ''}`} onClick={() => navigate(`/accounts/${entry.counterpartyId}`)}>
								<span className="rt">
									<span className="avatar">{entry.label.slice(0, 1).toUpperCase()}</span>
									<span className="tx">
										<span className="t">
											{entry.label}
											{entry.isHub ? <span className="chip hub">hub</span> : null}
											{entry.disputePhase !== 'none' ? <span className="state st-dispute">{entry.disputePhase === 'closed' ? 'closed' : 'dispute'}</span> : null}
										</span>
										<span className="s">
											{entry.frameCosigned ? 'co-signed' : 'awaiting their signature'} · {entry.canDisputeAlone ? 'proof on file: you can dispute alone' : 'no proof yet'} · they answer in{' '}
											{formatDuration(entry.theirResponseSeconds)}, you in {formatDuration(entry.ourResponseSeconds)} · Tap for dispute &amp; limits →
										</span>
									</span>
									<span className="r">
										<span className={`v num ${entry.riskUsd > 0 ? 'st-inflight' : 'st-settled'}`}>{entry.riskUsd > 0 ? `${formatUsd(entry.riskUsd)} at risk` : 'nothing at risk'}</span>
										<span className="u num">{entry.owedUsd > 0 ? `you owe ${formatUsd(entry.owedUsd)}` : entry.securedUsd > 0 ? `${formatUsd(entry.securedUsd)} secured` : ''}</span>
									</span>
								</span>
								<span className="rb" style={{ display: 'block' }}>
									<Bar
										segments={[
											{ usd: entry.securedUsd, kind: 'coll' },
											{ usd: entry.riskUsd, kind: 'risk' },
											{ usd: entry.owedUsd, kind: 'debt' },
										]}
										height={4}
									/>
								</span>
								{entry.disputeTimeout > 0 ? (
									<span className="note" style={{ display: 'block', marginTop: 6 }}>
										Recorded challenge deadline · {new Date(entry.disputeTimeout * 1000).toLocaleString()}
									</span>
								) : null}
							</button>
						))}
					</div>
				</div>
			</div>
		</div>
	);
}
