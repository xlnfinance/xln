import { useState } from 'react';
import { askObserver, submitObservers, withObserver } from '../../runtime/financial/boardroom';
import { CopyId } from '../CopyId';
import { DeviceInvitation } from './BoardConsent';

type ObserversProps = {
	entityId: string;
	signerId: string;
	directors: readonly string[];
	observers: readonly string[];
	confirmed: readonly string[];
	/** A director of a board that already signs. Everybody else only reads the list. */
	canDecide: boolean;
	commandReady: boolean;
	busy: string | null;
	onRun: (key: string, label: string, work: () => Promise<void>) => Promise<void>;
};

/** Who follows the organization without a vote. A future director starts here: after the election that device needs nothing from the old board. */
export function Observers({ entityId, signerId, directors, observers, confirmed, canDecide, commandReady, busy, onRun }: ObserversProps) {
	const [address, setAddress] = useState('');
	const disabled = !commandReady || busy !== null;
	const statusOf = (observer: string): string => {
		if (observer === signerId) return 'You';
		if (directors.includes(observer)) return 'Director now';
		if (!canDecide) return 'Observer';
		return confirmed.includes(observer) ? 'Has the full state' : 'Not confirmed yet';
	};
	if (!canDecide && observers.length === 0) return null;
	return (
		<div className="card" data-testid="observers">
			<h3 className="caps" style={{ margin: 0 }}>Observers</h3>
			<p className="note" style={{ marginTop: 8 }}>
				An observer’s device has the full state of this organization and gets every new decision, but signs nothing.
				Whoever should join the board starts as an observer.
			</p>
			{observers.map(observer => (
				<div key={observer} className="board-review" data-testid="observer">
					<div className="kv">
						<span className="k"><CopyId value={observer} label="Observer" /></span>
						<span className="v" style={{ fontWeight: 400 }} data-testid="observer-status">{statusOf(observer)}</span>
					</div>
					{/* It closes once the device has confirmed the full state. A person who loses the device needs it again. */}
					{canDecide && !directors.includes(observer) ? <details open={!confirmed.includes(observer)}>
						<summary>Connect the device</summary>
						<p className="note">
							Connect the device of this person once. If it is connected already, open its wallet and check again.
						</p>
						<DeviceInvitation entityId={entityId} signerId={observer} />
						<button
							type="button"
							className="btn ghost"
							disabled={disabled}
							data-testid="observer-check"
							onClick={() => void onRun('observer-check', 'Asked the other device', () => askObserver(entityId, signerId, observer))}
						>
							Check again
						</button>
					</details> : null}
					{canDecide ? (
						<button
							type="button"
							className="btn quiet sm"
							disabled={disabled}
							data-testid="observer-remove"
							onClick={() => void onRun('observers', 'Sent to the board', () =>
								submitObservers(entityId, signerId, observers.filter(entry => entry !== observer)))}
						>
							Remove
						</button>
					) : null}
				</div>
			))}
			{canDecide ? (
				<div className="board-review">
					<label className="field">
						Signer address of a new observer
						<input
							type="text"
							className="input boxed mono"
							placeholder="0x…"
							spellCheck={false}
							autoComplete="off"
							value={address}
							onChange={event => setAddress(event.target.value)}
							data-testid="observer-address"
						/>
					</label>
					<p className="note" style={{ margin: 0 }}>
						People find this address in their own wallet under Ownership → Board → Signer.
						An observer can read everything. After a removal the device gets nothing new, but it keeps what it has.
					</p>
					<button
						type="button"
						className="btn"
						disabled={disabled || !address.trim()}
						data-testid="observer-add"
						onClick={() => void onRun('observers', 'Sent to the board', async () => {
							await submitObservers(entityId, signerId, withObserver(observers, address));
							setAddress('');
						})}
					>
						{busy === 'observers' ? 'Submitting…' : 'Make an observer'}
					</button>
				</div>
			) : null}
		</div>
	);
}
