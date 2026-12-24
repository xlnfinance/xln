import type { PendingBoard } from '@xln/frontend/lib/components/Entity/ownership/ownership-flow';
import { CopyId } from '../CopyId';
import { Identicon } from '../Identicon';

const when = (seconds: bigint): string => new Date(Number(seconds) * 1000).toLocaleString();

/** A board replacement that the Jurisdiction has accepted: who, how many votes, when, and the button that completes it. */
export function PendingBoardCard({ pending, signerId, disabled, busy, onComplete }: {
	pending: PendingBoard;
	signerId: string;
	disabled: boolean;
	busy: boolean;
	onComplete: () => void;
}) {
	const { board } = pending;
	const due = pending.now >= pending.readyAt;
	return (
		<div data-testid="pending-board" style={{ marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--line-2)' }}>
			<strong>A new board has been chosen</strong>
			{board ? <>
				{board.validators.map(seat => (
					<div key={seat} data-testid="pending-board-seat">
						<div className="kv">
							<span className="k identity"><Identicon id={seat} size="line" />Director{seat === signerId.toLowerCase() ? ' · you' : null}</span>
							<span className="v" style={{ fontWeight: 400 }}>
								<CopyId value={seat} label="Director" /> · votes {(board.shares[seat] ?? 0n).toString()}
							</span>
						</div>
					</div>
				))}
				<div className="kv">
					<span className="k">Votes needed for a decision</span>
					<span className="v num" data-testid="pending-board-threshold">
						{board.threshold.toString()} of {board.validators.reduce((sum, seat) => sum + (board.shares[seat] ?? 0n), 0n).toString()}
					</span>
				</div>
				<p className="note">Keep the wallets of the present board open until the new board has signed. If none of them answers, the new board waits one day and goes on from the newest state that its own devices have.</p>
			</> : (
				<p className="note">Somebody on this board is not an ordinary signer, so no wallet can run it. If it takes effect, the company stops until another board replaces it.</p>
			)}
			<div className="kv">
				<span className="k">Can take effect</span>
				<span className="v">{due ? 'now' : when(pending.readyAt)}</span>
			</div>
			<button type="button" className="btn" style={{ marginTop: 8 }} disabled={disabled || busy || !due || !board} onClick={onComplete} data-testid="pending-board-complete">
				{busy ? 'Completing…' : due ? 'Complete the replacement' : 'Waiting for the date above'}
			</button>
		</div>
	);
}
