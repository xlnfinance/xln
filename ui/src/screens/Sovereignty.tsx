import { useCallback, useEffect, useMemo, useState } from 'react';
import { getDesktopBridge, type DesktopRecoveryStatus } from '../runtime/desktop';
import { PageHead } from '../components/PageHead';
import { ValueBar } from '../components/value/VisualValue';
import { SimulateDispute } from '../components/value/DisputeSimulation';
import { EVERYWHERE, useBalancePosition } from '../components/home/money';
import { CopyId } from '../components/CopyId';
import { Icon } from '../components/Icons';
import { StartDispute } from '../components/account/StartDispute';
import { Watchtower } from '../components/Watchtower';
import { PostQuantumShield } from '../components/PostQuantumShield';
import { getAdapter } from '../runtime/adapter';
import { RECOVERY_CHANGED } from '../runtime/backup-records';
import { useBackupFile } from '../runtime/backup-file';
import { useBackupState } from '../runtime/backup-state';
import { BackupFileCheck } from '../components/home/BackupFileCheck';
import { useApp } from '../runtime/store';
import { formatUsd, shortId, timeAgo } from '../runtime/format';
import { useWallet } from '../runtime/views';
import { MoneyTerm } from '../components/MoneyTerm';
import { accountSafety } from '../runtime/financial/sovereignty';
import { positiveSavingsUsd, walletLendingBalance, walletPositionUsd } from '../runtime/financial/lending-balance';
import { usdOf } from '../runtime/financial/prices';
import { useI18n } from '../i18n/useI18n';

/**
 * The certainty screen. Not balances: who holds the keys, which state is
 * enforceable right now, what is exposed to whom, and the evidence a dispute
 * would use. Everything shown is read from signed state, nothing is inferred.
 */
export function Sovereignty() {
	const { t } = useI18n();
	const entityId = useApp(s => s.activeEntityId);
	const vaults = useApp(s => s.vaults);
	const activeVaultId = useApp(s => s.activeVaultId);
	const desktop = getDesktopBridge();
	const [desktopStatus, setDesktopStatus] = useState<DesktopRecoveryStatus | null>(null);
	const refreshDesktopBackup = useCallback(async () => {
		if (!desktop?.getRecoveryStatus) return;
		try {
			setDesktopStatus(await desktop.getRecoveryStatus());
		} catch (error) {
			useApp.getState().toast(error instanceof Error ? error.message : 'Could not read desktop backup status', 'danger');
		}
	}, [desktop]);
	useEffect(() => {
		void refreshDesktopBackup();
		const onUpdated = () => void refreshDesktopBackup();
		window.addEventListener(RECOVERY_CHANGED, onUpdated);
		return () => window.removeEventListener(RECOVERY_CHANGED, onUpdated);
	}, [refreshDesktopBackup]);
	const assetsLoaded = useApp(s => s.externalWallet !== null);
	const wallet = useWallet(entityId);
	const lending = useMemo(() => walletLendingBalance(wallet), [wallet]);
	const everything = useBalancePosition(wallet, lending, undefined, EVERYWHERE);
	const vault = vaults.find(entry => entry.id === activeVaultId) ?? null;
	const adapter = getAdapter();
	const core = wallet.frame?.activeEntity?.core;
	const safety = useMemo(() => wallet.accounts.map(accountSafety), [wallet.accounts]);
	const totals = safety.reduce(
		(sum, entry) => ({ risk: sum.risk + entry.riskUsd, secured: sum.secured + entry.securedUsd, owed: sum.owed + entry.owedUsd }),
		{ risk: 0, secured: 0, owed: 0 },
	);
	const position = walletPositionUsd(wallet, usdOf);
	const savingsUsd = positiveSavingsUsd(wallet, usdOf);
	const unsecuredUsd = position.unsecured;
	const cosigned = safety.filter(entry => entry.frameCosigned).length;
	const alone = safety.filter(entry => entry.canDisputeAlone).length;
	const lastFrameAt = Number(core?.timestamp || 0);

	const keysWhere =
		vault?.kind === 'brainvault'
			? 'Your exact name, passphrase and level recreate these keys on any device. Your account balances come back only from a backup.'
			: vault?.kind === 'remote'
				? `The keys are on the machine at ${vault.remote?.wsUrl ?? '—'}. This device only reads and, with an admin key, gives orders.`
				: 'Your recovery phrase recreates these keys on any device. You find it in Settings. Your account balances come back only from a backup.';

	const backupFile = useBackupFile(wallet);

	const backup = useBackupState();
	const [towerReady, setTowerReady] = useState(false);
	const focusTowerInput = () => {
		const el = document.querySelector<HTMLInputElement>('[data-testid="watchtower-url"]');
		el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
		el?.focus();
	};
	return (
		<div className="screen fade-in">
			<PageHead title={t('sovereignty.title')} />
			<StartDispute wallet={wallet} />
			{backup ? (
				<div className={`notice backup-notice${backup.state === 'current' || backup.state === 'first' ? ' calm' : ''}`} role="status" data-testid="backup-notice">
					<Icon name="shield" size={16} />
					<span>
						<strong>{backup.state === 'none' && towerReady ? 'The tower is ready, but it keeps no backup yet' : backup.label}.</strong>
						{backup.state === 'behind' ? ' Newer changes are on this device only.' : ''}
						{backup.state === 'first' ? ' Keep this wallet open until the tower confirms it, usually within seconds.' : ''}
						{backup.state === 'none' ? ' Your keys alone do not bring back the balances of your accounts.' : ''}
					</span>
					<div>
						<button type="button" className="btn" onClick={focusTowerInput}>
							Add watchtower
						</button>
						<button type="button" className="btn primary" onClick={() => void backupFile.save()} disabled={backupFile.saving || !backupFile.ready}>
							{backupFile.saving ? 'Saving…' : 'Save backup file'}
						</button>
					</div>
					<BackupFileCheck backup={backupFile} />
				</div>
			) : null}
			<div className="two-col sovereignty-col">
				<div>
					{/* This page opens without a balance read; a total with the on-chain part missing would be wrong. */}
					{assetsLoaded ? <div className="card" data-testid="sovereignty-hero">
						<div className="hero-pair">
							<div>
								<div className="hero-label"><MoneyTerm word="network" /></div>
								<div className="display num" style={{ fontSize: 40, lineHeight: 1.1 }}>
									{formatUsd(wallet.usd.onchain + wallet.usd.reserve + totals.secured)}
								</div>
							</div>
							<div>
								<div className="hero-label"><MoneyTerm word="unsecured" /></div>
								<div className="display num" style={{ fontSize: 40, lineHeight: 1.1, color: unsecuredUsd > 0 ? 'var(--risk)' : undefined }}>
									{formatUsd(unsecuredUsd)}
								</div>
							</div>
						</div>
						<div className="rb">
							<ValueBar position={everything} size="total" />
						</div>
						<div className="tiers">
							<span><i className="sw c-coll" /> External on-chain <b className="num">{formatUsd(wallet.usd.onchain)}</b></span>
							<span><i className="sw c-coll" /> Reserve <b className="num">{formatUsd(wallet.usd.reserve)}</b></span>
							<span><i className="sw c-coll" /> <MoneyTerm word="collateralized" /> <b className="num">{formatUsd(totals.secured)}</b></span>
							<span data-testid="sovereignty-risk"><i className="sw c-risk" /> <MoneyTerm word="unsecured" /> <b className="num">{formatUsd(unsecuredUsd)}</b>{savingsUsd > 0 ? <span className="faint"> (incl. {formatUsd(savingsUsd)} savings)</span> : null}</span>
						</div>
						<p className="note" style={{ marginTop: 10 }}>
							Green money is yours on the network even if the other side disappears. Violet money is a promise of the other side until collateral covers it.
						</p>
						<SimulateDispute scope={{ wallet, accounts: wallet.accounts, total: wallet.accountsPage?.totalItems }} />
						<details className="disclosure" style={{ marginTop: 6 }}>
							<summary>How you get your money if a hub fails</summary>
							<p className="note">
								You start a dispute with the last balance that you both signed, and pay the Jurisdiction fee. If the other side shows an older balance, answer it before the deadline: keep this wallet online or add a watchtower. The unsecured part can be lost if the other side never pays.
							</p>
						</details>
					</div> : null}

					<div className="card" data-testid="sovereignty-keys">
						<h3 className="caps">Keys</h3>
						<div className="kv" style={{ marginTop: 8 }}>
							<span className="k">Wallet</span>
							<span className="v">{vault?.name ?? '—'}</span>
						</div>
						<div className="kv">
							<span className="k">Your own address</span>
							<span className="v" style={{ fontWeight: 400 }}>
								<CopyId value={wallet.signerId} label="Address" />
							</span>
						</div>
						<div className="kv">
							<span className="k">Entity ID</span>
							<span className="v" style={{ fontWeight: 400 }}>
								<CopyId value={wallet.entityId} label="Entity ID" />
							</span>
						</div>
						<p className="note" style={{ marginTop: 8 }}>
							{keysWhere}
						</p>
					</div>

					<div className="card" data-testid="sovereignty-ledger">
						<h3 className="caps">Signed records</h3>
						<div className="kv" style={{ marginTop: 8 }}>
							<span className="k">Where the wallet runs</span>
							<span className="v" style={{ fontWeight: 400 }}>
								{adapter?.mode === 'remote' ? 'on another machine' : 'in this browser'} · {adapter ? shortId(adapter.runtimeId, 8, 4) : '—'}
							</span>
						</div>
						<div className="kv">
							<span className="k">Newest state</span>
							<span className="v num">
								#{wallet.frameHeight.toLocaleString('en-US')}
								{lastFrameAt > 0 ? <span className="faint"> · signed {timeAgo(lastFrameAt)}</span> : null}
							</span>
						</div>
						<div className="kv">
							<span className="k">Jurisdiction</span>
							<span className="v" style={{ fontWeight: 400 }}>
								{wallet.jurisdiction || '—'}
								{core?.config?.jurisdiction?.depositoryAddress ? <span className="mono faint"> · xln contract {shortId(core.config.jurisdiction.depositoryAddress, 6, 4)}</span> : null}
							</span>
						</div>
						<div className="kv">
							<span className="k">Accounts that both sides signed</span>
							<span className="v num">
								{cosigned} of {safety.length}
							</span>
						</div>
						<div className="kv">
							<span className="k">Accounts you can dispute alone</span>
							<span className="v num">
								{alone} of {safety.length}
							</span>
						</div>
						{safety.length > 0 ? (
							<p className="note" style={{ marginTop: 10 }} data-testid="evidence-preview">
								The backup file holds {safety.length} {safety.length === 1 ? 'account' : 'accounts'}:{' '}
								{safety.map(entry => `${entry.label} at page ${entry.frameHeight}, ${entry.frameCosigned ? 'signed by both' : 'waiting for their signature'}`).join(' · ')}.
							</p>
						) : null}
						<button type="button" className="btn quiet" style={{ marginTop: 12, marginRight: 8 }} onClick={() => window.print()} data-testid="sovereignty-print" title="This page on paper or as a PDF, for a board or an auditor">
							Print report / PDF
						</button>
						<button type="button" className="btn" style={{ marginTop: 12 }} onClick={() => void backupFile.save()} disabled={backupFile.saving || !backupFile.ready} data-testid="evidence-export">
							<Icon name="shield" size={15} />
							{backupFile.saving ? 'Saving…' : 'Save backup file'}
						</button>
						<p className="note" style={{ marginTop: 8 }}>
							The file is encrypted. Keep a current copy off this device. To restore on another device, enter {vault?.kind === 'brainvault' ? 'the same name, passphrase and level' : 'your recovery phrase'} and choose this file.
						</p>
					</div>
				</div>
				<div className="aside">
					{desktop ? (
						<div className="card" data-testid="desktop-auto-backup" style={{ marginBottom: 14 }}>
							<h3 className="caps">Automatic backup of the Mac app</h3>
							<div className="kv" style={{ marginTop: 8 }}>
								<span className="k">Newest state saved</span>
								<span className="v num">#{desktopStatus?.latestHeight ?? 0}</span>
							</div>
							<div className="kv">
								<span className="k">Copies kept</span>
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
									Choose the backup folder
								</button>
							) : null}
							<p className="note" style={{ marginTop: 8 }}>
								The app saves encrypted copies by itself, with the proofs that you need in a dispute. The folder can be in iCloud or on another disk.
							</p>
						</div>
					) : null}
					<Watchtower accountCount={safety.length} onCovered={setTowerReady} />
					<PostQuantumShield />
				</div>
			</div>
		</div>
	);
}
