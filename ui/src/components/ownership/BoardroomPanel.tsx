import { useEffect, useState } from 'react';
import type { ConsensusConfig, Proposal } from '@xln/core/entity/types';
import {
	MAX_VOTE_COMMENT_CHARS,
	parseBoardDraft,
	projectBoardroomProposals,
	submitBoardResolution,
	submitBoardVote,
	type BoardDirectorDraft,
} from '../../runtime/financial/boardroom';
import { completeBoardReplacement, proposeBoard } from '../../runtime/financial/ownership';
import type { PendingBoard } from '@xln/frontend/lib/components/Entity/ownership/ownership-flow';
import { shortId } from '../../runtime/format';
import { ConnectDevices } from './BoardConsent';
import { boardDeviceStatus } from '../wallet-screen';
import { BoardDraftEditor } from './BoardDraftEditor';
import { PendingBoardCard } from './PendingBoardCard';

type BoardCoreView = {
	height: number;
	config: ConsensusConfig;
	proposals: Map<string, Proposal>;
	asksOtherSeats?: boolean;
};

type BoardroomPanelProps = {
	entityId: string;
	signerId: string;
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
	entityId,
	signerId,
	core,
	numbered,
	pendingBoard,
	boardReady,
	commandReady,
	busy,
	onRun,
}: BoardroomPanelProps) {
	const config = core?.config;
	const proposals = projectBoardroomProposals(core?.proposals, config, signerId);
	const me = normalize(signerId);
	const myWeight = config
		? config.validators.some(v => normalize(v) === me)
			? (config.shares[me] ?? config.shares[signerId] ?? 0n)
			: 0n
		: 0n;
	const isDirector = myWeight > 0n;
	const otherSeats = (config?.validators ?? []).map(normalize).filter(seat => seat !== me);
	const creator = normalize(config?.validators[0] ?? '') === me;
	const pending = !boardReady && otherSeats.length > 0 ? boardDeviceStatus(core?.height, creator) : null;
	const totalWeight = config
		? config.validators.reduce((sum, v) => sum + (config.shares[v] ?? config.shares[normalize(v)] ?? 0n), 0n)
		: 0n;

	const [resolutionText, setResolutionText] = useState('');
	const [voteComments, setVoteComments] = useState<Record<string, string>>({});
	const [rotationOpen, setRotationOpen] = useState(false);
	const [directors, setDirectors] = useState<BoardDirectorDraft[]>(() => draftsFromConfig(config));
	const [thresholdText, setThresholdText] = useState(() => (config?.threshold ?? 1n).toString());

	useEffect(() => {
		setDirectors(draftsFromConfig(config));
		setThresholdText((config?.threshold ?? 1n).toString());
	}, [entityId, config]);

	const castVote = (proposalId: string, choice: 'yes' | 'no' | 'abstain'): void => {
		const comment = voteComments[proposalId] ?? '';
		void onRun(`vote-${proposalId}-${choice}`, `Board vote recorded (${choice.toUpperCase()})`, async () => {
			await submitBoardVote(entityId, signerId, proposalId, choice, comment);
			setVoteComments(prev => ({ ...prev, [proposalId]: '' }));
		});
	};

	return (
		<div className="card" data-testid="boardroom-panel">
			<div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
				<h3 className="caps" style={{ margin: 0 }}>Boardroom &amp; Resolutions</h3>
				<span className="chip hub" data-testid="boardroom-seat-role">
					{isDirector
						? `Director · ${myWeight.toString()} / ${totalWeight.toString()} votes (quorum ${(config?.threshold ?? 0n).toString()})`
						: 'Observer · Read-only books'}
				</span>
			</div>

			{core?.asksOtherSeats && (
				<p className="note" style={{ marginTop: 8 }} role="status" data-testid="boardroom-asking-note">
					Asking the other directors’ devices for missed decisions. This takes up to a minute.
				</p>
			)}

			{!isDirector ? (
				<p className="note" style={{ marginTop: 8 }} data-testid="boardroom-observer-note">
					You are not on this board. You see its books and its decisions, but you cannot vote.
				</p>
			) : !boardReady ? (
				<>
					<p className="note" style={{ marginTop: 8 }} data-testid="boardroom-syncing-note">
						{pending ? `${pending.title}. ${pending.note}` : 'The chain is confirming this board. You can vote as soon as it is confirmed.'}
					</p>
				</>
			) : (
				<div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 8, marginTop: 10 }}>
					<input
						type="text"
						value={resolutionText}
						maxLength={MAX_VOTE_COMMENT_CHARS}
						onChange={event => setResolutionText(event.target.value)}
						placeholder="Describe the decision for a vote…"
						aria-label="Board resolution statement"
						id="board-resolution" data-testid="boardroom-resolution-input"
						style={{ padding: '8px 10px', borderRadius: 8, border: '1px solid var(--line-2)', background: 'var(--bg-2)', color: 'var(--ink)', fontSize: 13 }}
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
						{busy === 'propose-resolution' ? 'Submitting…' : 'Propose'}
					</button>
				</div>
			)}

			{isDirector && (boardReady || (pending && creator)) ? <ConnectDevices entityId={entityId} board={core} started={boardReady} /> : null}

			<div style={{ marginTop: 12 }} data-testid="boardroom-proposals-list">
				{proposals.length === 0 ? (
					<p className="note" style={{ margin: 0 }}>
						No open decisions. A decision takes effect and leaves this list as soon as enough votes agree.
					</p>
				) : (
					proposals.map(proposal => (
						<div key={proposal.id} style={{ padding: '10px 0', borderTop: '1px solid var(--line-2)' }} data-testid="boardroom-proposal-row">
							<div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
								<strong style={{ fontSize: 13 }}>{proposal.summary}</strong>
								<span className="mono faint" style={{ fontSize: 11 }}>{shortId(proposal.id, 6, 4)}</span>
							</div>
							<div aria-label="Proposal vote tally bar" style={{ display: 'flex', height: 6, borderRadius: 3, overflow: 'hidden', background: 'rgba(255,255,255,0.08)', margin: '6px 0' }}>
								<div style={{ width: `${proposal.yesPct}%`, background: 'var(--coll)' }} title={`Yes ${proposal.yesWeight.toString()}`} />
								<div style={{ width: `${proposal.noPct}%`, background: 'var(--debt)' }} title={`No ${proposal.noWeight.toString()}`} />
								<div style={{ width: `${proposal.abstainPct}%`, background: 'var(--line-2)' }} title={`Abstain ${proposal.abstainWeight.toString()}`} />
							</div>
							<div className="num faint" style={{ fontSize: 12 }}>
								Yes {proposal.yesWeight.toString()} · No {proposal.noWeight.toString()} · Abstain {proposal.abstainWeight.toString()} · Quorum {proposal.threshold.toString()} of {proposal.totalWeight.toString()}
							</div>
							{proposal.votes.length > 0 ? (
								<div style={{ display: 'grid', gap: 3, marginTop: 6 }}>
									{proposal.votes.map(vote => (
										<div key={vote.voter} className="faint" style={{ fontSize: 11 }}>
											<span className="mono">{shortId(vote.voter, 6, 4)}</span> ({vote.weight.toString()}) → <strong>{vote.choice.toUpperCase()}</strong>
											{vote.comment ? ` · “${vote.comment}”` : ''}
										</div>
									))}
								</div>
							) : null}
							{isDirector && proposal.myVote === null ? (
								<div style={{ display: 'grid', gap: 6, marginTop: 8 }}>
									<input
										type="text"
										maxLength={MAX_VOTE_COMMENT_CHARS}
										value={voteComments[proposal.id] ?? ''}
										onChange={event => setVoteComments(prev => ({ ...prev, [proposal.id]: event.target.value }))}
										placeholder="Optional vote rationale (max 280 chars)…"
										aria-label="Vote rationale"
										style={{ padding: '6px 9px', borderRadius: 8, border: '1px solid var(--line-2)', background: 'var(--bg-2)', color: 'var(--ink)', fontSize: 12 }}
									/>
									<div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
										<button type="button" className="btn" disabled={!commandReady || !boardReady || busy !== null} onClick={() => castVote(proposal.id, 'yes')} data-testid="vote-yes">Approve (Yes)</button>
										<button type="button" className="btn danger" disabled={!commandReady || !boardReady || busy !== null} onClick={() => castVote(proposal.id, 'no')} data-testid="vote-no">Reject (No)</button>
										<button type="button" className="btn ghost" disabled={!commandReady || !boardReady || busy !== null} onClick={() => castVote(proposal.id, 'abstain')} data-testid="vote-abstain">Abstain</button>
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
					onComplete={() => void onRun('complete-board', 'The new board takes over as soon as the chain confirms it', () => completeBoardReplacement(entityId, signerId, entityId))}
				/>
			) : numbered && isDirector && config ? (
				<div style={{ marginTop: 10 }}>
					<button type="button" className="btn ghost" disabled={!boardReady} onClick={() => setRotationOpen(open => !open)} data-testid="boardroom-toggle-rotation">
						{!boardReady ? 'Syncing registered board…' : rotationOpen ? 'Hide the new board' : 'Replace the board'}
					</button>
					{rotationOpen && boardReady ? (
						<BoardDraftEditor
							title="New board"
							submitLabel={busy === 'rotate-board' ? 'Proposing…' : 'Propose this board'}
							submitTestId="boardroom-rotate-board"
							directors={directors}
							thresholdText={thresholdText}
							disabled={!commandReady || !boardReady || busy !== null}
							onDirectorsChange={setDirectors}
							onThresholdChange={setThresholdText}
							onSubmit={() =>
								void onRun('rotate-board', 'The new board is proposed', async () => {
									await proposeBoard(entityId, signerId, entityId, parseBoardDraft(directors, thresholdText));
									setRotationOpen(false);
								})}
						/>
					) : null}
				</div>
			) : null}
		</div>
	);
}
