import { useState } from 'react';
import type { ConsensusConfig, Proposal } from '@xln/core/entity/types';
import {
	MAX_VOTE_COMMENT_CHARS,
	membersWithFullState,
	parseBoardDraft,
	projectBoardroomProposals,
	submitBoardResolution,
	submitBoardVote,
	type BoardDirectorDraft,
} from '../../runtime/financial/boardroom';
import { completeBoardReplacement, proposeBoard } from '../../runtime/financial/ownership';
import { draftWords } from '../../runtime/financial/board-draft-text';
import { jurisdictionRef } from '../../runtime/financial/swap';
import type { PendingBoard } from '@xln/frontend/lib/components/Entity/ownership/ownership-flow';
import { shortId } from '../../runtime/format';
import { useApp } from '../../runtime/store';
import type { WalletView } from '../../runtime/views';
import { ErrorText } from '../ErrorText';
import { batchWords } from '../PendingBatch';
import { ConnectDevices } from './BoardConsent';
import { boardDeviceStatus } from '../wallet-screen';
import { BoardDraftEditor } from './BoardDraftEditor';
import { PendingBoardCard } from './PendingBoardCard';

type BoardCoreView = {
	height: number;
	config: ConsensusConfig;
	proposals: Map<string, Proposal>;
	observers?: string[] | undefined;
	asksOtherSeats?: boolean;
	confirmedObservers?: string[];
	leftBoard?: boolean;
};

type BoardroomPanelProps = {
	wallet: WalletView;
	core: BoardCoreView | undefined;
	numbered: boolean;
	pendingBoard: PendingBoard | null;
	boardReady: boolean;
	commandReady: boolean;
	busy: string | null;
	onRun: (key: string, label: string, work: () => Promise<void>) => Promise<void>;
};

const normalize = (value: string): string => value.trim().toLowerCase();

function draftsFromConfig(config: ConsensusConfig | undefined): BoardDirectorDraft[] {
	if (!config || config.validators.length === 0) return [];
	return config.validators.map(address => ({
		address: normalize(address),
		weight: (config.shares[address] ?? config.shares[normalize(address)] ?? 1n).toString(),
	}));
}

/** Delaware-style Boardroom inside Ownership: seat badge, EntityState resolutions, Yes/No/Abstain votes, and Board Rotation. */
export function BoardroomPanel({
	wallet,
	core,
	numbered,
	pendingBoard,
	boardReady,
	commandReady,
	busy,
	onRun,
}: BoardroomPanelProps) {
	const { entityId, signerId } = wallet;
	const tokenCatalog = useApp(s => s.tokenCatalog);
	const batch = wallet.frame?.activeEntity?.core?.jBatchState?.batch;
	const prepared = batch ? batchWords(batch, wallet) : '';
	const config = core?.config;
	const proposals = projectBoardroomProposals(core?.proposals, config, signerId, draftWords({ ...wallet, stack: jurisdictionRef(wallet.frame) }, tokenCatalog, prepared));
	const me = normalize(signerId);
	const myWeight = config
		? config.validators.some(v => normalize(v) === me)
			? (config.shares[me] ?? config.shares[signerId] ?? 0n)
			: 0n
		: 0n;
	const isDirector = myWeight > 0n && !core?.leftBoard;
	const otherSeats = (config?.validators ?? []).map(normalize).filter(seat => seat !== me);
	const creator = normalize(config?.validators[0] ?? '') === me;
	const pending = !boardReady && otherSeats.length > 0 ? boardDeviceStatus(core?.height, creator) : null;
	const onlyObservers = (core?.observers ?? []).filter(observer => observer !== me && !otherSeats.includes(observer));
	const totalWeight = config
		? config.validators.reduce((sum, v) => sum + (config.shares[v] ?? config.shares[normalize(v)] ?? 0n), 0n)
		: 0n;

	const [resolutionText, setResolutionText] = useState('');
	const [voteComments, setVoteComments] = useState<Record<string, string>>({});
	/** Votes that left this page and are not in the committed proposal yet. A second one would reach a proposal that may be closed. */
	const [votesSent, setVotesSent] = useState<ReadonlySet<string>>(new Set());
	const [rotationOpen, setRotationOpen] = useState(false);
	// What the person changed so far. The rest follows the present board, which a new decision may change meanwhile.
	const [draftDirectors, setDraftDirectors] = useState<BoardDirectorDraft[]>();
	const [draftThreshold, setDraftThreshold] = useState<string>();
	const directors = draftDirectors ?? draftsFromConfig(config);
	const thresholdText = draftThreshold ?? (config?.threshold ?? 1n).toString();

	const castVote = (proposalId: string, choice: 'yes' | 'no' | 'abstain'): void => {
		const comment = voteComments[proposalId] ?? '';
		void onRun(`vote-${proposalId}-${choice}`, `Your vote is sent: ${choice}`, async () => {
			await submitBoardVote(entityId, signerId, proposalId, choice, comment);
			setVotesSent(sent => new Set(sent).add(proposalId));
			setVoteComments(prev => ({ ...prev, [proposalId]: '' }));
		});
	};

	return (
		<div className="card" data-testid="boardroom-panel">
			<div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
				<h3 className="caps" style={{ margin: 0 }}>Decisions of the board</h3>
				<span className="note" data-testid="boardroom-seat-role">
					{isDirector
						? `Director · ${myWeight.toString()} / ${totalWeight.toString()} votes (quorum ${(config?.threshold ?? 0n).toString()})`
						: core?.leftBoard ? 'No longer on the board' : boardReady ? 'Observer · no vote' : 'Not connected yet'}
				</span>
			</div>

			{core?.asksOtherSeats && (
				<p className="note" style={{ marginTop: 8 }} role="status" data-testid="boardroom-asking-note">
					Asking the other devices for missed decisions. This takes up to a minute. After a change of the board it can take a day, if nobody of the old board answers.
				</p>
			)}

			{!isDirector ? (
				<p className="note" style={{ marginTop: 8 }} data-testid="boardroom-observer-note">
					{core?.leftBoard
						? 'The network names a new board without you. This device keeps what it has and gets nothing new from this organization.'
						: boardReady
							? 'You follow this organization: this device has the full state and gets every new decision, until the board takes you off its list. You have no vote until you are elected.'
							: pending ? `${pending.title}. ${pending.note}` : 'Keep this wallet open.'}
				</p>
			) : !boardReady ? (
				<>
					<p className="note" style={{ marginTop: 8 }} data-testid="boardroom-syncing-note">
						{pending ? `${pending.title}. ${pending.note}` : 'The network is confirming this board. You can vote as soon as it is confirmed.'}
					</p>
				</>
			) : (
				<div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 8, marginTop: 12 }}>
					<input
						type="text"
						value={resolutionText}
						maxLength={MAX_VOTE_COMMENT_CHARS}
						onChange={event => setResolutionText(event.target.value)}
						placeholder="What should the board decide?"
						aria-label="Board resolution statement"
						id="board-resolution" data-testid="boardroom-resolution-input"
						style={{ padding: '8px 12px', borderRadius: 8, border: '1px solid var(--line-2)', background: 'var(--bg-2)', color: 'var(--ink)', fontSize: 13 }}
					/>
					<button
						type="button"
						className="btn"
						disabled={!commandReady || !boardReady || busy !== null || !resolutionText.trim()}
						data-testid="boardroom-propose-resolution"
						onClick={() =>
							void onRun('propose-resolution', 'The board has your proposal', async () => {
								await submitBoardResolution(entityId, signerId, resolutionText);
								setResolutionText('');
							})}
					>
						{busy === 'propose-resolution' ? 'Sending…' : 'Propose'}
					</button>
				</div>
			)}

			{isDirector && (boardReady || (pending && creator)) ? <ConnectDevices entityId={entityId} board={core} observers={onlyObservers} started={boardReady} /> : null}

			<div style={{ marginTop: 12 }} data-testid="boardroom-proposals-list">
				{proposals.length === 0 ? (
					<p className="note" style={{ margin: 0 }}>
						No open decisions. A decision takes effect and leaves this list as soon as enough votes agree.
					</p>
				) : (
					proposals.map(proposal => (
						<div key={proposal.id} style={{ padding: '12px 0', borderTop: '1px solid var(--line-2)' }} data-testid="boardroom-proposal-row">
							<div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
								<div style={{ display: 'grid', gap: 4, minWidth: 0, overflowWrap: 'anywhere' }} data-testid="boardroom-draft-text">
									{proposal.steps.map((step, index) => <strong key={index} style={{ fontSize: 13 }}>{step}</strong>)}
								</div>
								<span className="mono faint" style={{ fontSize: 11 }}>{shortId(proposal.id, 6, 4)}</span>
							</div>
							<div aria-label="Proposal vote tally bar" style={{ display: 'flex', height: 6, borderRadius: 2, overflow: 'hidden', background: 'rgba(255,255,255,0.08)', margin: '6px 0' }}>
								<div style={{ width: `${proposal.yesPct}%`, background: 'var(--accent)' }} title={`Yes ${proposal.yesWeight.toString()}`} />
								<div style={{ width: `${proposal.noPct}%`, background: 'var(--ink-3)' }} title={`No ${proposal.noWeight.toString()}`} />
								<div style={{ width: `${proposal.abstainPct}%`, background: 'var(--line-2)' }} title={`Abstain ${proposal.abstainWeight.toString()}`} />
							</div>
							<div className="num faint" style={{ fontSize: 12 }}>
								Yes {proposal.yesWeight.toString()} · No {proposal.noWeight.toString()} · Abstain {proposal.abstainWeight.toString()} · needed {proposal.threshold.toString()} of {proposal.totalWeight.toString()}
							</div>
							{proposal.votes.length > 0 ? (
								<div style={{ display: 'grid', gap: 4, marginTop: 6 }}>
									{proposal.votes.map(vote => (
										<div key={vote.voter} className="faint" style={{ fontSize: 11 }}>
											<span className="mono">{shortId(vote.voter, 6, 4)}</span> ({vote.weight.toString()}) → <strong>{vote.choice.toUpperCase()}</strong>
											{vote.comment ? ` · “${vote.comment}”` : ''}
										</div>
									))}
								</div>
							) : null}
							{proposal.refused !== undefined ? (
								<div className="note" style={{ marginTop: 6 }} data-testid="boardroom-refused">
									Approved, but it could not run. Nothing was done, and this request is closed. Ask again if you still want it.
									<ErrorText message={proposal.refused} />
								</div>
							) : null}
							{isDirector && proposal.myVote === null && proposal.refused === undefined ? (
								<div style={{ display: 'grid', gap: 6, marginTop: 8 }}>
									<input
										type="text"
										maxLength={MAX_VOTE_COMMENT_CHARS}
										value={voteComments[proposal.id] ?? ''}
										onChange={event => setVoteComments(prev => ({ ...prev, [proposal.id]: event.target.value }))}
										placeholder="Why you vote so · optional"
										aria-label="Why you vote so"
										style={{ padding: '6px 8px', borderRadius: 8, border: '1px solid var(--line-2)', background: 'var(--bg-2)', color: 'var(--ink)', fontSize: 12 }}
									/>
									<div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
										<button type="button" className="btn" disabled={!commandReady || !boardReady || busy !== null || votesSent.has(proposal.id)} onClick={() => castVote(proposal.id, 'yes')} data-testid="vote-yes">Approve</button>
										<button type="button" className="btn danger" disabled={!commandReady || !boardReady || busy !== null || votesSent.has(proposal.id)} onClick={() => castVote(proposal.id, 'no')} data-testid="vote-no">Reject</button>
										<button type="button" className="btn ghost" disabled={!commandReady || !boardReady || busy !== null || votesSent.has(proposal.id)} onClick={() => castVote(proposal.id, 'abstain')} data-testid="vote-abstain">Abstain</button>
									</div>
								</div>
							) : proposal.myVote ? (
								<div className="faint" style={{ fontSize: 12, marginTop: 6 }}>Your vote: <strong>{proposal.myVote.toUpperCase()}</strong></div>
							) : null}
						</div>
					))
				)}
			</div>

			{pendingBoard && config ? (
				<PendingBoardCard
					pending={pendingBoard}
					signerId={signerId}
					disabled={!isDirector || !commandReady || !boardReady || busy !== null}
					busy={busy === 'complete-board'}
					onComplete={() => void onRun('complete-board', 'The new board takes over as soon as the network confirms it', () => completeBoardReplacement(entityId, signerId, entityId))}
				/>
			) : numbered && isDirector && config ? (
				<div style={{ marginTop: 12 }}>
					<button type="button" className="btn ghost" disabled={!boardReady} onClick={() => setRotationOpen(open => !open)} data-testid="boardroom-toggle-rotation">
						{!boardReady ? 'Reading the board from the network…' : rotationOpen ? 'Hide the new board' : 'Replace the board'}
					</button>
					{rotationOpen && boardReady ? (
						<BoardDraftEditor
							title="New board"
							submitLabel={busy === 'rotate-board' ? 'Proposing…' : 'Propose this board'}
							submitTestId="boardroom-rotate-board"
							directors={directors}
							thresholdText={thresholdText}
							disabled={!commandReady || !boardReady || busy !== null}
							candidates={membersWithFullState({ config, confirmedObservers: core?.confirmedObservers ?? [] })}
							onDirectorsChange={setDraftDirectors}
							onThresholdChange={setDraftThreshold}
							onSubmit={() =>
								void onRun('rotate-board', 'The new board is proposed', async () => {
									await proposeBoard(entityId, signerId, entityId, parseBoardDraft(directors, thresholdText));
									setDraftDirectors(undefined);
									setDraftThreshold(undefined);
									setRotationOpen(false);
								})}
						/>
					) : null}
				</div>
			) : null}
		</div>
	);
}
