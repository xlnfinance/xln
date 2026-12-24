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
import { Identicon } from '../components/Identicon';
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
				<h3 className="caps" style={{ margin: 0 }}>Shares and charter · #{passport.entityNumber.toString()}</h3>
				<span className="note">
					{passport.isFoundation ? 'Foundation' : `Board epoch ${passport.boardEpoch.toString()}`}
				</span>
			</div>

			<div className="kv" style={{ marginTop: 10 }}>
				<span className="k">Who holds CONTROL</span>
			</div>
			<div
				aria-label="Who holds CONTROL"
				style={{ display: 'flex', height: 8, borderRadius: 4, overflow: 'hidden', background: 'rgba(255,255,255,0.08)', margin: '6px 0 8px' }}
			>
				<div style={{ width: `${ctrl.circulatingBps / 100}%`, background: 'var(--accent)' }} title="Held by others, can vote" />
				<div style={{ width: `${ctrl.ownReserveBps / 100}%`, background: 'var(--secondary, #1c3557)' }} title="In the reserve of the organization, no vote" />
				<div style={{ width: `${ctrl.treasuryBps / 100}%`, background: 'var(--line-2)' }} title="In the treasury, no vote" />
			</div>
			<div className="kv">
				<span className="k">Held by others, can vote</span>
				<span className="v num" data-testid="control-circulating">{formatMoney(ctrl.externalCirculating, SHARE_DECIMALS, 0)} ({formatBps(ctrl.circulatingBps)})</span>
			</div>
			<div className="kv">
				<span className="k">In the reserve of the organization, no vote</span>
				<span className="v num">{formatMoney(ctrl.ownReserve, SHARE_DECIMALS, 0)} ({formatBps(ctrl.ownReserveBps)})</span>
			</div>
			<div className="kv">
				<span className="k">In the treasury, no vote</span>
				<span className="v num">{formatMoney(ctrl.inTreasury, SHARE_DECIMALS, 0)} ({formatBps(ctrl.treasuryBps)})</span>
			</div>
			<div className="kv">
				<span className="k">Giving out more CONTROL</span>
				<span className="v" style={{ fontWeight: 400 }}>
					{ctrl.antiDilutionLocked ? 'Only if holders of most of the CONTROL shares agree' : 'Free: nobody else holds CONTROL yet'}
				</span>
			</div>
			<div className="kv">
				<span className="k">DIVIDEND held by others</span>
				<span className="v num" data-testid="dividend-circulating">{formatMoney(div.externalCirculating, SHARE_DECIMALS, 0)} ({formatBps(div.circulatingBps)})</span>
			</div>
			<Charter terms={passport} />
			{canDiscuss && <>
				<button type="button" className="btn ghost" data-testid="charter-discuss" onClick={() => document.getElementById('board-resolution')?.focus()}>
					Discuss a charter change
				</button>
				<p className="note" style={{ marginTop: 8 }}>A resolution only records what the board decided. The rules in the registry stay. A <a href="https://delcode.delaware.gov/title8/c001/sc08/index.html#242" target="_blank" rel="noreferrer">Delaware amendment</a> needs its own legal process.</p>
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
					<span className="note">{validators.length === 1 ? 'One signer' : `${validators.length} signers`}</span>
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
							<span className="k">Entity ID</span>
							<span className="v" style={{ fontWeight: 400 }}>
								<CopyId value={wallet.entityId} label="Entity ID" />
							</span>
						</div>
						<div className="kv">
							<span className="k">Votes needed</span>
							<span className="v num">
								{threshold.toString()} of {votingWeight.toString()} votes
							</span>
						</div>
						{validators.length === 1 ? (
							<p className="note" style={{ marginTop: 8 }}>
								One signer controls this entity. Check that you can restore your keys and your backup before you put money in.
							</p>
						) : null}
						{validators.map(validator => (
							<div key={validator} className="kv">
								<span className="k identity"><Identicon id={validator} size="line" />Signer</span>
								<span className="v mono" style={{ fontWeight: 400 }}>
									<CopyId value={validator} label="Board signer" /> · votes {(core?.config?.shares[validator] ?? 0n).toString()}
									{validator.toLowerCase() === wallet.signerId ? ' · you' : null}
								</span>
							</div>
						))}
						<p className="note" style={{ marginTop: 10 }}>
							{numbered
								? 'This organization has a number on the network. Its CONTROL shares decide who is on the board. Its DIVIDEND shares carry the economic rights.'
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
								<div className="note issue">
									{sharesError.includes('LOCAL_RUNTIME') ? 'Share balances are known only when the wallet runs in this browser.' : <ErrorText message={sharesError} />}
								</div>
							) : null}
							{shares.map(share => (
								<div key={share.shareClass} className="kv">
									<span className="k">{share.shareClass === 'control' ? 'CONTROL' : 'DIVIDEND'} in reserve</span>
									<span className="v num" data-testid={`shares-${share.shareClass}`}>{share.internalTokenId === null ? 'in treasury' : formatMoney(share.reserve, SHARE_DECIMALS, 0)}</span>
								</div>
							))}
							<div className="kv">
								<span className="k">Shares moved to the reserve</span>
								<span className="v" style={{ fontWeight: 400 }}>
									{release.pendingNonce !== null ? 'waiting for the network' : release.confirmedNonce > 0n ? 'yes' : 'not yet'}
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
								onClick={() => passport && void run('release', 'Sent to the board', () => releaseShares(wallet.entityId, wallet.signerId, depository, passport))}
								data-testid="release-shares"
							>
								{!boardReady
									? 'Reading the board from the network…'
									: busy === 'release'
										? 'Sending…'
										: !passport ? 'Reading the treasury…'
										: passport.controlCapTable.antiDilutionLocked && passport.controlCapTable.inTreasury > 0n
											? 'Blocked: holders of most of the CONTROL shares must agree'
											: passport && passport.controlCapTable.inTreasury === 0n && passport.dividendCapTable.inTreasury === 0n
												? 'No shares left in the treasury'
												: release.anyPending
													? 'Waiting for an earlier step…'
													: 'Move the shares to the reserve'}
							</button>
							<p className="note" style={{ marginTop: 8 }}>
								This moves the CONTROL and DIVIDEND shares that are left in the treasury to the reserve of the organization: 100 billion of each the first time. The board gives them out from there.
							</p>
						</div>
					) : null}
					{numbered && passport ? <CorporatePassportCard passport={passport} canDiscuss={onBoard} /> : null}
				</div>
				<div className="aside">
					<div className="card" data-testid="takeover">
						<h3 className="caps">Shareholder control</h3>
						{ownHeld?.error ? <div className="note issue" role="alert">This wallet could not read which shares it holds. <ErrorText message={ownHeld.error} /></div> : null}
						{targets.length === 0 ? (
							<p className="note" style={{ marginTop: 8 }}>
								No organization to show. One appears here when this wallet holds its CONTROL shares in the reserve, or when your signer is on its board.
							</p>
						) : (
							<>
								<div className="field" style={{ marginTop: 8 }}>
									<span className="field-label">Organization</span>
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
											<span className="k">Your position</span>
											<span className="v" data-testid="takeover-seat-role">
												{seatRole === 'majority'
													? 'More than half of CONTROL'
													: seatRole === 'activist'
														? 'At least 5% of CONTROL'
														: seatRole === 'director'
															? 'Director'
															: seatRole === 'minority'
																? 'Less than 5%: you can only co-sign'
																: 'Observer'}
											</span>
										</div>
										<div aria-label="Your voting share" style={{ display: 'flex', height: 6, borderRadius: 3, overflow: 'hidden', background: 'rgba(255,255,255,0.08)', margin: '6px 0 8px' }}>
											<div
												style={{
													width: `${Math.min(100, statusVotingBps / 100)}%`,
													background: statusVotingBps >= SCHEDULE_13D_ACTIVIST_BPS ? 'var(--accent)' : 'var(--line-2)',
												}}
												title={formatBps(statusVotingBps)}
											/>
										</div>
										<div className="kv">
											<span className="k">Your voting share</span>
											<span className="v num">
												{formatBps(status.votingShareBps)} of {formatMoney(status.externalCirculating, SHARE_DECIMALS, 0)} that can vote
											</span>
										</div>
										{status.pendingBoard ? (
											<PendingBoardCard
												pending={status.pendingBoard}
												signerId={wallet.signerId}
												disabled={busy !== null || !commandReady || !canActOnBoard}
												busy={busy === 'activate'}
												onComplete={() => void run('activate', 'The new board takes over as soon as the network confirms it', () => completeBoardReplacement(wallet.entityId, wallet.signerId, targetId))}
											/>
										) : <p className="note" data-testid="takeover-no-pending">No replacement of this board is under way.</p>}
									</>
								) : null}
								{customTakeoverOpen ? null : <p className="note" style={{ marginTop: 8 }}>{BOARD_CHANGE_IS_FINAL}</p>}
								<div style={{ display: 'grid', gap: 8, marginTop: 10 }}>
									<button type="button" className="btn ghost" disabled={!targetId || busy !== null} onClick={() => void run('status', 'This is its newest state', refreshTakeover)}>
										{busy === 'status' ? 'Reading…' : 'Read its state again'}
									</button>
									<button
										type="button"
										className="btn"
										disabled={!targetId || busy !== null || !commandReady || !canActOnBoard || !canInitiateCampaign}
										onClick={() => void run('propose', 'The new board is proposed', () => proposeBoard(wallet.entityId, wallet.signerId, targetId, { threshold: 1n, validators: [wallet.signerId], shares: { [wallet.signerId]: 1n } }))}
										data-testid="takeover-propose"
									>
										{!canActOnBoard ? 'Reading the board from the network…' : busy === 'propose' ? 'Proposing…' : 'Propose a board with only me'}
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
									<p className="note issue" role="alert" data-testid="takeover-unprepared">
										Your wallet does not know whether {unprepared.map(signer => shortId(signer, 10, 6)).join(', ')} {unprepared.length === 1 ? 'has' : 'have'} the full state of this organization. A new board without it cannot sign until a device of the old board sends it. It is safer when the present board makes them observers first.
									</p>
								) : null}
								<p className="note" style={{ marginTop: 8 }}>
									{status && !canInitiateCampaign
										? 'To propose a new board you need 5% of the CONTROL shares that can vote, or a seat on the board. With less you can co-sign a proposal.'
										: 'A proposal needs 5% of the CONTROL shares that can vote, or a seat on the board. The new board takes over after the waiting period if more than half of those shares agree.'}
								</p>
							</>
						)}
					</div>
				</div>
			</div>
		</div>
	);
}
