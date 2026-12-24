import { getAdapter } from '../runtime/adapter';
import { useTourObservations } from '../tour/observations';
import { asTokenDecimals } from '@xln/core/account/tx/units';
import { Profile } from '../components/settings/Profile';
import { Charter } from '../components/ownership/Charter';
import { Formation } from '../components/Formation';
import { MANAGE, PageHead } from '../components/PageHead';
import { useCallback, useEffect, useState, useRef } from 'react';
import { CopyId } from '../components/CopyId';
import { ErrorText } from '../components/ErrorText';
import { useApp } from '../runtime/store';
import { formatMoney, shortId } from '../runtime/format';
import { useViewFrame, useWallet } from '../runtime/views';
import {
	completeBoardReplacement,
	isNumbered,
	proposeBoard,
	readCorporatePassport,
	readTakeoverStatus,
	releaseShares,
	releaseState,
	shareTokens,
	companiesHeld,
	takeoverTargets,
	type CorporatePassport,
	type EntityShareTokenProjection,
	type TakeoverStatus,
} from '../runtime/financial/ownership';
import { BoardDraftEditor } from '../components/ownership/BoardDraftEditor';
import { GasNote } from '../components/ownership/GasNote';
import { PendingBoardCard } from '../components/ownership/PendingBoardCard';
import { BoardroomPanel } from '../components/ownership/BoardroomPanel';
import { Observers } from '../components/ownership/Observers';
import { membersWithFullState, parseBoardDraft, type BoardDirectorDraft } from '../runtime/financial/boardroom';
import {
	BOARD_CHANGE_IS_FINAL,
	canInitiateControlCampaign,
	classifyShareholderRole,
	formatBps,
	SCHEDULE_13D_ACTIVIST_BPS,
} from '../runtime/financial/ownership-activation';

const SHARE_DECIMALS = asTokenDecimals(0);
function CorporatePassportCard({ passport, canDiscuss }: { passport: CorporatePassport; canDiscuss: boolean }) {
	const ctrl = passport.controlCapTable;
	const earlierBoards = [
		{ hash: passport.previousBoardHash, until: passport.previousBoardValidUntil },
		{ hash: passport.previousBoardHash2, until: passport.previousBoardValidUntil2 },
	].filter(board => board.until > passport.currentUnix);
	const div = passport.dividendCapTable;
	return (
		<div className="card" data-testid="corporate-passport">
			<div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
				<h3 className="caps" style={{ margin: 0 }}>Corporate Passport · #{passport.entityNumber.toString()}</h3>
				<span className="chip hub">
					{passport.isFoundation ? 'F · Foundation #1' : `Epoch ${passport.boardEpoch.toString()}`}
				</span>
			</div>

			<div className="kv" style={{ marginTop: 10 }}>
				<span className="k">CONTROL share distribution</span>
				<span className="v num">{formatBps(ctrl.circulatingBps)} circulating</span>
			</div>
			<div
				aria-label="CONTROL cap table distribution"
				style={{ display: 'flex', height: 8, borderRadius: 4, overflow: 'hidden', background: 'rgba(255,255,255,0.08)', margin: '6px 0 8px' }}
			>
				<div style={{ width: `${ctrl.circulatingBps / 100}%`, background: 'var(--accent)' }} title="External circulating (voting)" />
				<div style={{ width: `${ctrl.ownReserveBps / 100}%`, background: 'var(--secondary, #1c3557)' }} title="Issuer own Depository reserve (non-voting)" />
				<div style={{ width: `${ctrl.treasuryBps / 100}%`, background: 'var(--line-2)' }} title="Entity treasury (non-voting)" />
			</div>
			<div className="kv">
				<span className="k">External circulating (voting)</span>
				<span className="v num" data-testid="control-circulating">{formatMoney(ctrl.externalCirculating, SHARE_DECIMALS, 0)} ({formatBps(ctrl.circulatingBps)})</span>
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
					{ctrl.antiDilutionLocked ? 'Further C release requires a circulating C majority' : 'Fixed supply · no external C yet'}
				</span>
			</div>
			<div className="kv">
				<span className="k">DIVIDEND circulating</span>
				<span className="v num" data-testid="dividend-circulating">{formatMoney(div.externalCirculating, SHARE_DECIMALS, 0)} ({formatBps(div.circulatingBps)})</span>
			</div>
			<Charter terms={passport} />
			{canDiscuss && <>
				<button type="button" className="btn ghost" data-testid="charter-discuss" onClick={() => document.getElementById('board-resolution')?.focus()}>
					Discuss a charter change
				</button>
				<p className="note" style={{ marginTop: 8 }}>A resolution records the board’s decision. Registry rules stay in effect. A <a href="https://delcode.delaware.gov/title8/c001/sc08/index.html#242" target="_blank" rel="noreferrer">Delaware amendment</a> needs a separate legal process.</p>
			</>}
			{earlierBoards.map(({ hash, until }) => (
				<div className="kv" key={hash} data-testid="earlier-board">
					<span className="k">Earlier board <span className="mono">{shortId(hash, 8, 4)}</span></span>
					<span className="v" style={{ fontWeight: 400 }}>valid in disputes until {new Date(Number(until) * 1000).toLocaleString()}</span>
				</div>
			))}
		</div>
	);
}

/**
 * Who owns this entity: its CONTROL and DIVIDEND share tokens on the
 * EntityRegistry, the treasury release that moves them into the Depository,
 * and the replacement of another organization's board by its shareholders.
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
	const gasBalance = useApp(s => s.externalWallet)?.native ?? null;
	const depository = String(core?.config?.jurisdiction?.depositoryAddress || '').toLowerCase();
	// A numbered Entity cannot authorize commands until its registration is certified locally.
	const boardReady = Number(core?.height ?? 0) > 0;
	const canActOnBoard = !numbered || boardReady;
	const [shares, setShares] = useState<readonly EntityShareTokenProjection[]>([]);
	const [lastPassport, setPassport] = useState<CorporatePassport | null>(null);
	const passport = numbered && lastPassport?.entityNumber === BigInt(wallet.entityId) ? lastPassport : null;
	const [sharesError, setSharesError] = useState('');
	const [busy, setBusy] = useState<string | null>(null);
	const [targetId, setTargetId] = useState('');
	const [takeoverStatus, setStatus] = useState<TakeoverStatus | null>(null);
	const [customTakeoverOpen, setCustomTakeoverOpen] = useState(false);
	const [takeoverDirectors, setTakeoverDirectors] = useState<BoardDirectorDraft[]>([]);
	const [takeoverThreshold, setTakeoverThreshold] = useState('1');
	const previousStatus = useRef<TakeoverStatus | null>(null);
	const sharesRequestId = useRef(0);
	const status = takeoverStatus?.targetEntityId === targetId ? takeoverStatus : null;
	const [held, setHeld] = useState<{ owner: string; companies: readonly string[]; error: string }>({ owner: '', companies: [], error: '' });
	const ownHeld = held.owner === wallet.entityId ? held : null;
	const targets = takeoverTargets(wallet.entityId, wallet.signerId, wallet.names, ownHeld?.companies ?? []);
	const targetIsDirector = targets.some(company => company.director && company.entityId === targetId);
	// The registry elects anybody. A person who may lack the full state gets a warning here, never a refusal.
	const target = useViewFrame(targetIsDirector ? targetId : null).data?.activeEntity?.core;
	const prepared = target && !target.leftBoard ? membersWithFullState(target) : [];
	const proposed = customTakeoverOpen ? takeoverDirectors.map(director => director.address.trim().toLowerCase()) : [wallet.signerId];
	const unprepared = targetId && (target || !targetIsDirector) ? proposed.filter(address => /^0x[0-9a-f]{40}$/.test(address) && !prepared.includes(address)) : [];
	const validators = core?.config?.validators ?? [];
	const onBoard = boardReady && !core?.leftBoard && validators.some(validator => validator.toLowerCase() === wallet.signerId);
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
			setShares([]);
			setPassport(null);
			setSharesError(error instanceof Error ? error.message : String(error));
		}
	}, [numbered, wallet.entityId, wallet.signerId, core?.reserves]);

	useEffect(() => {
		void refreshShares();
	}, [refreshShares, height]);
	const reserves = core?.reserves;
	useEffect(() => {
		if (!reserves?.size || !wallet.entityId || !wallet.signerId) return;
		let current = true;
		const owner = wallet.entityId;
		void companiesHeld(owner, wallet.signerId, reserves).then(
			companies => { if (current) setHeld({ owner, companies, error: '' }); },
			error => { if (current) setHeld({ owner, companies: [], error: error instanceof Error ? error.message : String(error) }); },
		);
		return () => { current = false; };
	}, [reserves, wallet.entityId, wallet.signerId]);
	const waitingForBoard = Boolean(passport?.pendingBoard && passport.pendingBoard.now < passport.pendingBoard.readyAt);
	useEffect(() => {
		if (!waitingForBoard) return;
		const timer = setInterval(() => void refreshShares(), 15_000);
		return () => clearInterval(timer);
	}, [refreshShares, waitingForBoard]);
	useEffect(() => {
		setTargetId('');
		setStatus(null);
		previousStatus.current = null;
		setCustomTakeoverOpen(false);
		setTakeoverDirectors(wallet.signerId ? [{ address: wallet.signerId, weight: '1' }] : []);
		setTakeoverThreshold('1');
		useTourObservations.setState({ takeover: undefined });
	}, [wallet.entityId, wallet.signerId]);

	const statusVotingBps = status?.votingShareBps ?? 0;
	const seatRole = status ? classifyShareholderRole(statusVotingBps, targetIsDirector) : null;
	const canInitiateCampaign = status ? canInitiateControlCampaign(statusVotingBps, targetIsDirector) : true;

  const refreshTakeover = async (): Promise<void> => {
    const next = await readTakeoverStatus(wallet.entityId, wallet.signerId, targetId);
    useTourObservations.setState({ takeover: { runtimeId: getAdapter()?.runtimeId ?? '', entityId: wallet.entityId, targetId,
      controlMajority: next.controlMajority, pendingBoard: next.pendingBoard } });
    const old = previousStatus.current;
    if (old?.targetEntityId === targetId && old.currentBoardHash !== next.currentBoardHash &&
      old.pendingBoard?.boardHash === next.currentBoardHash) {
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
			{numbered && <section className="card organization" data-testid="organization-identity">
				<div className="formation-summary">
					<span className="caps">Registered organization · #{BigInt(wallet.entityId).toString()}</span>
					<span className="chip hub">{validators.length === 1 ? 'Single signer' : 'Multi-signer'}</span>
				</div>
				<h2 data-testid="organization-name">{wallet.name}</h2>
				{boardReady && <details key={wallet.entityId}>
					<summary>Edit public profile</summary>
					<Profile />
				</details>}
			</section>}
			{core?.isProposer && (numbered || targets.length > 0) ? (
				<GasNote signerId={wallet.signerId} balance={gasBalance} chainId={core.config?.jurisdiction?.chainId} />
			) : null}
			<Formation key={wallet.entityId} />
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
							<span className="v">{numbered ? 'Registered on the EntityRegistry' : 'Self-issued (its id is the hash of its board)'}</span>
						</div>
						<div className="kv">
							<span className="k">Threshold</span>
							<span className="v num">
								{threshold.toString()} of {votingWeight.toString()} voting weight
							</span>
						</div>
						{validators.length === 1 ? (
							<p className="note" style={{ marginTop: 8 }}>
								One signer controls this entity. Check that you can restore your BrainVault and backup before relying on it.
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
								? 'A registered entity has a number in the Jurisdiction; its CONTROL shares decide the board and its DIVIDEND shares carry the economics.'
								: 'This is a personal wallet: its board is fixed. To issue shares or change owners, create an organization above.'}
						</p>
					</div>

					<BoardroomPanel
						key={wallet.entityId}
						wallet={wallet}
						core={core}
						numbered={numbered}
						pendingBoard={passport?.pendingBoard ?? null}
						boardReady={canActOnBoard}
						commandReady={commandReady}
						busy={busy}
						onRun={run}
					/>
					{numbered && core ? (
						<Observers
							key={`observers-${wallet.entityId}`}
							entityId={wallet.entityId}
							signerId={wallet.signerId}
							directors={validators.map(validator => validator.toLowerCase())}
							observers={core.observers ?? []}
							confirmed={core.confirmedObservers ?? []}
							canDecide={onBoard}
							commandReady={commandReady}
							busy={busy}
							onRun={run}
						/>
					) : null}
					{numbered ? (
						<div className="card" data-testid="shares">
							<h3 className="caps">Shares</h3>
							{sharesError ? (
								<div className="note" style={{ color: 'var(--debt)' }}>
									{sharesError.includes('LOCAL_RUNTIME') ? 'Share balances are read from the Jurisdiction by a local runtime only.' : <ErrorText message={sharesError} />}
								</div>
							) : null}
							{shares.map(share => (
								<div key={share.shareClass} className="kv">
									<span className="k">{share.shareClass === 'control' ? 'CONTROL' : 'DIVIDEND'} in reserve</span>
									<span className="v num" data-testid={`shares-${share.shareClass}`}>{share.internalTokenId === null ? 'in treasury' : formatMoney(share.reserve, SHARE_DECIMALS, 0)}</span>
								</div>
							))}
							<div className="kv">
								<span className="k">Release</span>
								<span className="v" style={{ fontWeight: 400 }}>
									{release.pendingNonce !== null ? 'waiting for the chain' : release.confirmedNonce > 0n ? 'done' : 'not released yet'}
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
									!boardReady || !passport ||
									Boolean(passport?.controlCapTable.antiDilutionLocked && passport.controlCapTable.inTreasury > 0n) ||
									Boolean(passport && passport.controlCapTable.inTreasury === 0n && passport.dividendCapTable.inTreasury === 0n)
								}
								onClick={() => passport && void run('release', 'Treasury release submitted to the board', () => releaseShares(wallet.entityId, wallet.signerId, depository, passport))}
								data-testid="release-shares"
							>
								{!boardReady
									? 'Syncing registered board…'
									: busy === 'release'
										? 'Submitting…'
										: !passport ? 'Checking treasury…'
										: passport.controlCapTable.antiDilutionLocked && passport.controlCapTable.inTreasury > 0n
											? 'Anti-dilution locked · CONTROL majority required'
											: passport && passport.controlCapTable.inTreasury === 0n && passport.dividendCapTable.inTreasury === 0n
												? 'Treasury empty'
												: release.anyPending
													? 'Governance action pending…'
													: 'Release treasury shares to the Depository'}
							</button>
							<p className="note" style={{ marginTop: 8 }}>
								Move the remaining C and D shares to this organization’s reserve. The first release puts 100 billion of each in its balance. The board can distribute them from there.
							</p>
						</div>
					) : null}
					{numbered && passport ? <CorporatePassportCard passport={passport} canDiscuss={onBoard} /> : null}
				</div>
				<div className="aside">
					<div className="card" data-testid="takeover">
						<h3 className="caps">Shareholder control</h3>
						{ownHeld?.error ? <div className="note st-dispute" role="alert">This wallet could not read which shares it holds. <ErrorText message={ownHeld.error} /></div> : null}
						{targets.length === 0 ? (
							<p className="note" style={{ marginTop: 8 }}>
								No organization to show. One appears here when this wallet holds its CONTROL shares in the reserve, or when your signer is on its board.
							</p>
						) : (
							<>
								<div className="field" style={{ marginTop: 8 }}>
									<span className="field-label">Target</span>
									<div className="mode-grid">
										{targets.map(target => (
											<button key={target.entityId} type="button" data-testid="takeover-target" data-entity-id={target.entityId} className={`mode-card${targetId === target.entityId ? ' active' : ''}`} onClick={() => { setTargetId(target.entityId); setStatus(null); useTourObservations.setState({ takeover: undefined }); }}>
												<span className="t">{target.name}</span>
												<span className="s">{shortId(target.entityId, 8, 4)}</span>
											</button>
										))}
									</div>
								</div>
								{status ? (
									<>
										<div className="kv">
											<span className="k">Governance standing</span>
											<span className="v" data-testid="takeover-seat-role">
												{seatRole === 'majority'
													? 'Majority >50% CONTROL'
													: seatRole === 'activist'
														? 'Holds at least 5%'
														: seatRole === 'director'
															? 'Board Director'
															: seatRole === 'minority'
																? 'Minority <5% · Co-sign only'
																: 'Observer'}
											</span>
										</div>
										<div aria-label="Control coalition threshold" style={{ display: 'flex', height: 6, borderRadius: 3, overflow: 'hidden', background: 'rgba(255,255,255,0.08)', margin: '6px 0 8px' }}>
											<div
												style={{
													width: `${Math.min(100, statusVotingBps / 100)}%`,
													background: statusVotingBps > 5_000 ? 'var(--coll)' : statusVotingBps >= SCHEDULE_13D_ACTIVIST_BPS ? 'var(--accent)' : 'var(--line-2)',
												}}
												title={`Coalition ${formatBps(statusVotingBps)}`}
											/>
										</div>
										<div className="kv">
											<span className="k">Your voting share</span>
											<span className="v num">
												{formatBps(status.votingShareBps)} of {formatMoney(status.externalCirculating, SHARE_DECIMALS, 0)} circulating
											</span>
										</div>
										{status.pendingBoard ? (
											<PendingBoardCard
												pending={status.pendingBoard}
												signerId={wallet.signerId}
												disabled={busy !== null || !commandReady || !canActOnBoard}
												busy={busy === 'activate'}
												onComplete={() => void run('activate', 'The new board takes over as soon as the chain confirms it', () => completeBoardReplacement(wallet.entityId, wallet.signerId, targetId))}
											/>
										) : <p className="note" data-testid="takeover-no-pending">No replacement of this board is under way.</p>}
									</>
								) : null}
								{customTakeoverOpen ? null : <p className="note" style={{ marginTop: 8 }}>{BOARD_CHANGE_IS_FINAL}</p>}
								<div style={{ display: 'grid', gap: 8, marginTop: 10 }}>
									<button type="button" className="btn ghost" disabled={!targetId || busy !== null} onClick={() => void run('status', 'Target checked', refreshTakeover)}>
										{busy === 'status' ? 'Reading…' : 'Check the target'}
									</button>
									<button
										type="button"
										className="btn"
										disabled={!targetId || busy !== null || !commandReady || !canActOnBoard || !canInitiateCampaign}
										onClick={() => void run('propose', 'The new board is proposed', () => proposeBoard(wallet.entityId, wallet.signerId, targetId, { threshold: 1n, validators: [wallet.signerId], shares: { [wallet.signerId]: 1n } }))}
										data-testid="takeover-propose"
									>
										{!canActOnBoard ? 'Syncing registered board…' : busy === 'propose' ? 'Proposing…' : 'Propose a board with only me'}
									</button>
									<button type="button" className="btn ghost" disabled={!targetId} onClick={() => setCustomTakeoverOpen(open => !open)}>
										{customTakeoverOpen ? 'Hide the new board' : 'Propose a board with several people'}
									</button>
								</div>
								{customTakeoverOpen && targetId ? (
									<BoardDraftEditor
										title="New board"
										submitLabel={busy === 'propose-custom' ? 'Proposing…' : 'Propose this board'}
										submitTestId="takeover-propose-custom"
										directors={takeoverDirectors}
										thresholdText={takeoverThreshold}
										disabled={!commandReady || !canActOnBoard || busy !== null || !canInitiateCampaign}
										onDirectorsChange={setTakeoverDirectors}
										onThresholdChange={setTakeoverThreshold}
										onSubmit={() =>
											void run('propose-custom', 'The new board is proposed', async () => {
												await proposeBoard(wallet.entityId, wallet.signerId, targetId, parseBoardDraft(takeoverDirectors, takeoverThreshold));
												setCustomTakeoverOpen(false);
											})}
									/>
								) : null}
								{unprepared.length > 0 ? (
									<p className="note st-dispute" role="alert" data-testid="takeover-unprepared">
										Your wallet does not know whether {unprepared.map(signer => shortId(signer, 10, 6)).join(', ')} {unprepared.length === 1 ? 'has' : 'have'} the full state of this organization. A new board without it cannot sign until a device of the old board sends it. It is safer when the present board makes them observers first.
									</p>
								) : null}
								<p className="note" style={{ marginTop: 8 }}>
									{status && !canInitiateCampaign
										? 'Hold at least 5% of circulating CONTROL or a board seat to initiate a board change. Smaller holders can co-sign active proposals.'
										: 'Initiating requires at least 5% of CONTROL or a director seat; activation requires >50% circulating CONTROL after the registry delay.'}
								</p>
							</>
						)}
					</div>
				</div>
			</div>
		</div>
	);
}
