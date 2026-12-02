import { getAdapter } from '../runtime/adapter';
import { useTourObservations } from '../tour/observations';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { Formation } from '../components/Formation';
import { MANAGE, PageHead } from '../components/PageHead';
import { useCallback, useEffect, useState, useRef } from 'react';
import { CopyId } from '../components/CopyId';
import { useApp } from '../runtime/store';
import { formatMoney, shortId } from '../runtime/format';
import { useWallet } from '../runtime/views';
import {
	activateTakeover,
	isNumbered,
	proposeTakeover,
	readCorporatePassport,
	readTakeoverStatus,
	releaseShares,
	releaseState,
	shareTokens,
	takeoverTargets,
	type CorporatePassport,
	type EntityShareTokenProjection,
	type TakeoverStatus,
} from '../runtime/financial/ownership';
import {
	formatBps,
	formatDelaySeconds,
	takeoverActivationReady,
} from '../runtime/financial/ownership-activation';

const SHARE_DECIMALS = asTokenDecimals(0);
const ZERO_HASH_RE = /^0x0+$/;
const formatUnix = (seconds: bigint): string => seconds > 0n ? new Date(Number(seconds) * 1000).toLocaleString() : '—';

function graceSlotLabel(hash: string, validUntil: bigint, nowUnix: bigint): string {
	if (ZERO_HASH_RE.test(hash)) return 'empty';
	const state = validUntil > nowUnix ? `active until ${formatUnix(validUntil)}` : 'expired';
	return `${shortId(hash, 8, 4)} · ${state}`;
}

function CorporatePassportCard({ passport }: { passport: CorporatePassport }) {
	const ctrl = passport.controlCapTable;
	const div = passport.dividendCapTable;
	return (
		<div className="card" data-testid="corporate-passport" style={{ marginTop: 14 }}>
			<div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
				<h3 className="caps" style={{ margin: 0 }}>Corporate Passport · #{passport.entityNumber.toString()}</h3>
				<span className="chip hub">
					{passport.isFoundation ? 'Entity #1 · Foundation Apex' : `Epoch ${passport.boardEpoch.toString()}`}
				</span>
			</div>

			<div className="kv" style={{ marginTop: 10 }}>
				<span className="k">CONTROL Cap Table (DGCL §160(c))</span>
				<span className="v num">{formatBps(ctrl.circulatingBps)} circulating</span>
			</div>
			<div
				aria-label="CONTROL cap table distribution"
				style={{ display: 'flex', height: 8, borderRadius: 4, overflow: 'hidden', background: 'rgba(255,255,255,0.08)', margin: '6px 0 8px' }}
			>
				<div style={{ width: `${ctrl.circulatingBps / 100}%`, background: 'var(--accent, #5eead4)' }} title="External circulating (voting)" />
				<div style={{ width: `${ctrl.ownReserveBps / 100}%`, background: 'var(--warn, #f59e0b)' }} title="Issuer own Depository reserve (non-voting)" />
				<div style={{ width: `${ctrl.treasuryBps / 100}%`, background: 'rgba(255,255,255,0.22)' }} title="Entity treasury (non-voting)" />
			</div>
			<div className="kv">
				<span className="k">External circulating (voting)</span>
				<span className="v num">{formatMoney(ctrl.externalCirculating, SHARE_DECIMALS, 0)} ({formatBps(ctrl.circulatingBps)})</span>
			</div>
			<div className="kv">
				<span className="k">Issuer own reserve (non-voting)</span>
				<span className="v num">{formatMoney(ctrl.ownReserve, SHARE_DECIMALS, 0)} ({formatBps(ctrl.ownReserveBps)})</span>
			</div>
			<div className="kv">
				<span className="k">Entity treasury (non-voting)</span>
				<span className="v num">{formatMoney(ctrl.inTreasury, SHARE_DECIMALS, 0)} ({formatBps(ctrl.treasuryBps)})</span>
			</div>
			<div className="kv">
				<span className="k">Anti-dilution gate</span>
				<span className="v" style={{ fontWeight: 400 }}>
					{ctrl.antiDilutionLocked ? 'Locked · >50% CONTROL required for new issuance' : 'Open · pre-circulation initial issuance'}
				</span>
			</div>
			<div className="kv">
				<span className="k">DIVIDEND circulating</span>
				<span className="v num">{formatMoney(div.externalCirculating, SHARE_DECIMALS, 0)} ({formatBps(div.circulatingBps)})</span>
			</div>
			<div className="kv">
				<span className="k">Charter delays</span>
				<span className="v num">
					CTRL {formatDelaySeconds(passport.controlDelay)} · DIV {formatDelaySeconds(passport.dividendDelay)} · FDN {formatDelaySeconds(passport.foundationDelay)}
				</span>
			</div>
			<div className="kv">
				<span className="k">Historical grace slots</span>
				<span className="v mono" style={{ fontWeight: 400 }}>
					1: {graceSlotLabel(passport.previousBoardHash, passport.previousBoardValidUntil, passport.currentUnix)} · 2: {graceSlotLabel(passport.previousBoardHash2, passport.previousBoardValidUntil2, passport.currentUnix)}
				</span>
			</div>
		</div>
	);
}

/**
 * Who owns this entity: its CONTROL and DIVIDEND share tokens on the
 * EntityProvider, the treasury release that mints them into the Depository,
 * and a takeover of another entity this signer already validates.
 */
export function Ownership() {
	const entityId = useApp(s => s.activeEntityId);
	const toast = useApp(s => s.toast);
	const commandReady = useApp(s => s.commandReady);
	const height = useApp(s => s.height);
	const wallet = useWallet(entityId);
	const numbered = isNumbered(wallet.entityId);
	const release = releaseState(wallet.frame);
	const core = wallet.frame?.activeEntity?.core;
	const depository = String(core?.config?.jurisdiction?.depositoryAddress || '').toLowerCase();
	// A numbered Entity cannot authorize commands until its registration is certified locally.
	const boardReady = Number(core?.height ?? 0) > 0;
	const [shares, setShares] = useState<readonly EntityShareTokenProjection[]>([]);
	const [passport, setPassport] = useState<CorporatePassport | null>(null);
	const [sharesError, setSharesError] = useState('');
	const [busy, setBusy] = useState<string | null>(null);
	const [targetId, setTargetId] = useState('');
	const [takeoverStatus, setStatus] = useState<TakeoverStatus | null>(null);
	const previousStatus = useRef<TakeoverStatus | null>(null);
	const sharesRequestId = useRef(0);
	const status = takeoverStatus?.targetEntityId === targetId ? takeoverStatus : null;
	const activationReady = takeoverActivationReady(status);
	const targets = takeoverTargets(wallet.entityId, wallet.signerId, wallet.names);
	const validators = core?.config?.validators ?? [];
	const threshold = core?.config?.threshold ?? 0n;
	const votingWeight = validators.reduce((sum, validator) => sum + (core?.config?.shares[validator] ?? 0n), 0n);

	const refreshShares = useCallback(async () => {
		const reqId = ++sharesRequestId.current;
		if (!numbered || !wallet.entityId || !wallet.signerId) {
			setPassport(null);
			setShares([]);
			return;
		}
		try {
			const [tokens, nextPassport] = await Promise.all([
				shareTokens(wallet.entityId, wallet.signerId, core?.reserves ?? new Map()),
				readCorporatePassport(wallet.entityId, wallet.signerId),
			]);
			if (reqId !== sharesRequestId.current) return;
      setShares(tokens);
      setPassport(nextPassport);
      useTourObservations.setState({ shareTokens: { runtimeId: getAdapter()?.runtimeId ?? '', entityId: wallet.entityId, ids: tokens.flatMap(token => token.internalTokenId === null ? [] : [token.internalTokenId]) } });
			setSharesError('');
		} catch (error) {
			if (reqId !== sharesRequestId.current) return;
			setSharesError(error instanceof Error ? error.message : String(error));
		}
	}, [numbered, wallet.entityId, wallet.signerId, core?.reserves]);

	useEffect(() => {
		void refreshShares();
	}, [refreshShares, height]);
	useEffect(() => { setTargetId(''); setStatus(null); previousStatus.current = null; useTourObservations.setState({ takeover: undefined }); }, [wallet.entityId]);

  const refreshTakeover = async (): Promise<void> => {
    const next = await readTakeoverStatus(wallet.entityId, wallet.signerId, targetId);
    useTourObservations.setState({ takeover: { runtimeId: getAdapter()?.runtimeId ?? '', entityId: wallet.entityId, targetId,
      controlMajority: next.controlMajority, proposedBoardHash: next.proposedBoardHash, activateAt: next.activateAt, currentUnix: next.currentUnix } });
    const old = previousStatus.current;
    if (old?.targetEntityId === targetId && old.currentBoardHash !== next.currentBoardHash &&
      old.proposedBoardHash === next.currentBoardHash) {
      useTourObservations.setState({ governance: { runtimeId: getAdapter()?.runtimeId ?? '', entityId: wallet.entityId, targetId, oldHash: old.currentBoardHash, newHash: next.currentBoardHash } });
    }
    previousStatus.current = next;
    setStatus(next);
  };

	const run = async (key: string, label: string, work: () => Promise<void>): Promise<void> => {
		setBusy(key);
		try {
			await work();
			toast(label);
		} catch (error) {
			toast(error instanceof Error ? error.message : String(error), 'danger');
		} finally {
			setBusy(null);
		}
	};

	return (
		<div className="screen fade-in">
			<PageHead
				title="Ownership"
				parent={MANAGE}
			/>
			<Formation />
			<div className="two-col">
				<div>
					<div className="card" data-testid="board">
						<h3 className="caps">Board</h3>
						<div className="kv" style={{ marginTop: 8 }}>
							<span className="k">Entity</span>
							<span className="v" style={{ fontWeight: 400 }}>
								<CopyId value={wallet.entityId} label="Entity id" />
							</span>
						</div>
						<div className="kv">
							<span className="k">Kind</span>
							<span className="v">{numbered ? 'Registered on the EntityProvider' : 'Self-issued (its id is the hash of its board)'}</span>
						</div>
						<div className="kv">
							<span className="k">Threshold</span>
							<span className="v num">
								{threshold.toString()} of {votingWeight.toString()} voting weight
							</span>
						</div>
						{validators.length === 1 ? (
							<p className="note" style={{ marginTop: 8 }}>
								This entity has one signing key. Losing it can prevent access. Keep your recovery phrase safe; a backup cannot replace a lost signing key.
							</p>
						) : null}
						{validators.map(validator => (
							<div key={validator} className="kv">
								<span className="k">Signer</span>
								<span className="v mono" style={{ fontWeight: 400 }}>
									<CopyId value={validator} label="Board signer" /> · weight {(core?.config?.shares[validator] ?? 0n).toString()}
									{validator.toLowerCase() === wallet.signerId ? <span className="chip hub" style={{ marginLeft: 6 }}>you</span> : null}
								</span>
							</div>
						))}
						<p className="note" style={{ marginTop: 10 }}>
							{numbered
								? 'A registered entity has a number on-chain; its CONTROL shares decide the board and its DIVIDEND shares carry the economics.'
								: 'A lazy entity is identified by the hash of its board. Register it on the EntityProvider to issue shares or change owners.'}
						</p>
					</div>

					{numbered ? (
						<div className="card" data-testid="shares">
							<h3 className="caps">Shares</h3>
							{sharesError ? (
								<p className="note" style={{ color: 'var(--debt)' }}>
									{sharesError.includes('LOCAL_RUNTIME') ? 'Share balances are read from the chain by a local runtime only.' : sharesError}
								</p>
							) : null}
							{shares.map(share => (
								<div key={share.shareClass} className="kv">
									<span className="k">{share.shareClass === 'control' ? 'CONTROL' : 'DIVIDEND'} in reserve</span>
									<span className="v num" data-testid={`shares-${share.shareClass}`}>{share.internalTokenId === null ? 'not issued' : formatMoney(share.reserve, SHARE_DECIMALS, 0)}</span>
								</div>
							))}
							<div className="kv">
								<span className="k">Release</span>
								<span className="v" style={{ fontWeight: 400 }}>
									{release.pendingNonce !== null ? `pending · nonce ${release.pendingNonce.toString()}` : `confirmed nonce ${release.confirmedNonce.toString()}`}
								</span>
							</div>
							<button
								type="button"
								className="btn"
								style={{ marginTop: 10 }}
								disabled={
									busy !== null ||
									!commandReady ||
									release.anyPending ||
									!depository ||
									!boardReady ||
									Boolean(passport?.controlCapTable.antiDilutionLocked) ||
									Boolean(passport && passport.controlCapTable.inTreasury === 0n && passport.dividendCapTable.inTreasury === 0n)
								}
								onClick={() => void run('release', 'Share issuance submitted to the board', () => releaseShares(wallet.entityId, wallet.signerId, depository))}
								data-testid="release-shares"
							>
								{!boardReady
									? 'Syncing registered board…'
									: busy === 'release'
										? 'Submitting…'
										: passport?.controlCapTable.antiDilutionLocked
											? 'Anti-dilution locked · CONTROL majority required'
											: passport && passport.controlCapTable.inTreasury === 0n && passport.dividendCapTable.inTreasury === 0n
												? 'Treasury empty'
												: release.anyPending
													? 'Governance action pending…'
													: 'Release treasury shares to the Depository'}
							</button>
							<p className="note" style={{ marginTop: 8 }}>
								Mints the full CONTROL and DIVIDEND supply into this entity's Depository reserve. From there they move like any other token.
							</p>
						</div>
					) : null}
					{numbered && passport ? <CorporatePassportCard passport={passport} /> : null}
				</div>
				<div className="aside">
					<div className="card" data-testid="takeover">
						<h3 className="caps">Take control of another entity</h3>
						{targets.length === 0 ? (
							<p className="note" style={{ marginTop: 8 }}>
								Nothing to take over: no other entity in this runtime lists your signer on its board.
							</p>
						) : (
							<>
								<div className="field" style={{ marginTop: 8 }}>
									<span className="field-label">Target</span>
									<div className="mode-grid">
										{targets.map(target => (
											<button key={target.entityId} type="button" className={`mode-card${targetId === target.entityId ? ' active' : ''}`} onClick={() => { setTargetId(target.entityId); setStatus(null); useTourObservations.setState({ takeover: undefined }); }}>
												<span className="t">{target.name}</span>
												<span className="s">{shortId(target.entityId, 8, 4)}</span>
											</button>
										))}
									</div>
								</div>
								{status ? (
									<>
										<div className="kv">
											<span className="k">Current board</span>
											<span className="v mono" style={{ fontWeight: 400 }}>
												<CopyId value={status.currentBoardHash} label="Current board hash" />
											</span>
										</div>
										<div className="kv">
											<span className="k">Proposed board</span>
											<span className="v mono" style={{ fontWeight: 400 }}>
												{/^0x0+$/.test(status.proposedBoardHash) ? 'none' : <CopyId value={status.proposedBoardHash} label="Proposed board hash" />}
											</span>
										</div>
										<div className="kv">
											<span className="k">Activation time</span>
											<span className="v num">
												{formatUnix(status.activateAt)} · chain now {formatUnix(status.currentUnix)}
											</span>
										</div>
										{status.externalCirculating !== undefined ? (
											<div className="kv">
												<span className="k">Your voting share</span>
												<span className="v num">
													{formatBps(status.votingShareBps ?? 0)} of {formatMoney(status.externalCirculating, SHARE_DECIMALS, 0)} circulating
												</span>
											</div>
										) : null}
									</>
								) : null}
								<div style={{ display: 'grid', gap: 8, marginTop: 10 }}>
									<button type="button" className="btn ghost" disabled={!targetId || busy !== null} onClick={() => void run('status', 'Takeover status refreshed', refreshTakeover)}>
										{busy === 'status' ? 'Reading…' : 'Read status'}
									</button>
									<button type="button" className="btn" disabled={!targetId || busy !== null || !commandReady} onClick={() => void run('propose', 'CONTROL board proposal submitted', () => proposeTakeover(wallet.entityId, wallet.signerId, targetId))} data-testid="takeover-propose">
										{busy === 'propose' ? 'Proposing…' : 'Propose a board with only me'}
									</button>
										<button type="button" className="btn danger" disabled={!targetId || busy !== null || !commandReady || !activationReady} onClick={() => void run('activate', 'Board activation and handover submitted', () => activateTakeover(wallet.entityId, wallet.signerId, targetId))} data-testid="takeover-activate">
										{busy === 'activate' ? 'Activating…' : 'Activate after the delay'}
									</button>
								</div>
								<p className="note" style={{ marginTop: 8 }}>
										The proposal needs a CONTROL majority on-chain and waits out the activation delay before the handover. Read status again after the deadline to enable activation.
								</p>
							</>
						)}
					</div>
				</div>
			</div>
		</div>
	);
}
