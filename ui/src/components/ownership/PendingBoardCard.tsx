import { seatsThatCanSign, type PendingBoard } from '@xln/frontend/lib/components/Entity/ownership/ownership-flow';
import { CopyId } from '../CopyId';

const when = (seconds: bigint): string => new Date(Number(seconds) * 1000).toLocaleString();

/** Note next to a seat whose person cannot sign yet. */
export const SEAT_WITHOUT_DEVICE = 'New director: this person’s device cannot take part yet.';

/** A board replacement that the Jurisdiction has accepted: who, how many votes, when, and the button that completes it. */
export function PendingBoardCard({ pending, currentValidators, signerId, disabled, busy, onComplete }: {
	pending: PendingBoard;
	currentValidators: readonly string[];
	signerId: string;
	disabled: boolean;
	busy: boolean;
	onComplete: () => void;
}) {
	const { board } = pending;
	const due = pending.now >= pending.readyAt;
	const signing = board ? seatsThatCanSign(board, currentValidators) : null;
	return (
		<div data-testid="pending-board" style={{ marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--line-2)' }}>
			<strong>A new board has been chosen</strong>
			{board ? <>
				{board.validators.map(seat => (
					<div key={seat} data-testid="pending-board-seat">
						<div className="kv">
							<span className="k">Director{seat === signerId.toLowerCase() ? <span className="chip hub" style={{ marginLeft: 6 }}>you</span> : null}</span>
							<span className="v" style={{ fontWeight: 400 }}>
								<CopyId value={seat} label="Director" /> · votes {(board.shares[seat] ?? 0n).toString()}
							</span>
						</div>
						{signing?.waiting.includes(seat) ? <p className="note" style={{ margin: 0 }}>{SEAT_WITHOUT_DEVICE}</p> : null}
					</div>
				))}
				<div className="kv">
					<span className="k">Votes needed for a decision</span>
					<span className="v num" data-testid="pending-board-threshold">
						{board.threshold.toString()} of {board.validators.reduce((sum, seat) => sum + (board.shares[seat] ?? 0n), 0n).toString()}
					</span>
				</div>
			</> : (
				<p className="note">Somebody on this board is not an ordinary signer, so no wallet can run it. If it takes effect, the company stops until another board replaces it.</p>
			)}
			<div className="kv">
				<span className="k">Can take effect</span>
				<span className="v">{due ? 'now' : when(pending.readyAt)}</span>
			</div>
			{signing && !signing.enough ? (
				<p className="note">The directors who can take part do not have enough votes on this board, so completing the replacement would stop the company.</p>
			) : null}
			<button type="button" className="btn" style={{ marginTop: 8 }} disabled={disabled || busy || !due || !signing?.enough} onClick={onComplete} data-testid="pending-board-complete">
				{busy ? 'Completing…' : due ? 'Complete the replacement' : 'Waiting for the date above'}
			</button>
		</div>
	);
}
