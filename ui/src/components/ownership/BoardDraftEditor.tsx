import { BOARD_CHANGE_IS_FINAL } from '../../runtime/financial/ownership-activation';
import { MAX_BOARD_DIRECTORS, type BoardDirectorDraft } from '../../runtime/financial/boardroom';
import { shortId } from '../../runtime/format';

type BoardDraftEditorProps = {
	title: string;
	directors: BoardDirectorDraft[];
	thresholdText: string;
	disabled: boolean;
	onDirectorsChange: (next: BoardDirectorDraft[]) => void;
	onThresholdChange: (next: string) => void;
	keepFirst?: boolean;
	/** The people whom this board can elect. Without the list any signer address can be typed. */
	candidates?: readonly string[];
} & (
  | { onSubmit: () => void; submitLabel: string; submitTestId: string }
  | { onSubmit?: never; submitLabel?: never; submitTestId?: never }
);

/** Editable 1..15 director cap-weighted board builder shared by Board Self-Rotation and §228 Takeovers. */
export function BoardDraftEditor({
	title,
	onSubmit,
	submitLabel,
	submitTestId,
	keepFirst = false,
	candidates,
	directors,
	thresholdText,
	disabled,
	onDirectorsChange,
	onThresholdChange,
}: BoardDraftEditorProps) {
	const totalWeight = directors.reduce((sum, item) => {
		try {
			const w = BigInt(item.weight.trim() || '0');
			return w > 0n ? sum + w : sum;
		} catch {
			return sum;
		}
	}, 0n);

	const free = candidates?.filter(signer => !directors.some(director => director.address === signer));

	const updateDirector = (index: number, patch: Partial<BoardDirectorDraft>): void => {
		onDirectorsChange(directors.map((entry, idx) => (idx === index ? { ...entry, ...patch } : entry)));
	};

	const addDirector = (): void => {
		if (directors.length >= MAX_BOARD_DIRECTORS) return;
		onDirectorsChange([...directors, { address: '', weight: '1' }]);
	};

	const removeDirector = (index: number): void => {
		if (directors.length <= 1) return;
		onDirectorsChange(directors.filter((_, idx) => idx !== index));
	};

	return (
		<div style={{ marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--line-2)' }}>
			<div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
				<span className="field-label" style={{ margin: 0 }}>{title}</span>
				<span className="faint num" style={{ fontSize: 12 }}>
					{directors.length}/{MAX_BOARD_DIRECTORS} seats · {totalWeight.toString()} total weight
				</span>
			</div>
			<div style={{ display: 'grid', gap: 6, marginTop: 8 }}>
				{directors.map((director, idx) => (
					<div key={idx} style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 68px auto', gap: 6, alignItems: 'center' }}>
						{free ? (
							<select
								value={director.address}
								onChange={event => updateDirector(idx, { address: event.target.value })}
								aria-label={`Director ${idx + 1} address`}
								className="mono"
								style={{ minWidth: 0, padding: '7px 9px', borderRadius: 8, border: '1px solid var(--line-2)', background: 'var(--bg-2)', color: 'var(--ink)', fontSize: 12 }}
							>
								{director.address ? null : <option value="">Choose a person</option>}
								{[director.address, ...free].filter(Boolean).map(signer => <option key={signer} value={signer}>{shortId(signer, 10, 6)}</option>)}
							</select>
						) : (
							<input
								type="text"
								value={director.address}
								readOnly={keepFirst && idx === 0}
								onChange={event => updateDirector(idx, { address: event.target.value })}
								placeholder="0x director signer address"
								aria-label={`Director ${idx + 1} address`}
								className="mono"
								style={{ minWidth: 0, padding: '7px 9px', borderRadius: 8, border: '1px solid var(--line-2)', background: 'var(--bg-2)', color: 'var(--ink)', fontSize: 12 }}
							/>
						)}
						<input
							type="text"
							value={director.weight}
							onChange={event => updateDirector(idx, { weight: event.target.value })}
							placeholder="Weight"
							aria-label={`Director ${idx + 1} weight`}
							className="num"
							style={{ minWidth: 0, padding: '7px 9px', borderRadius: 8, border: '1px solid var(--line-2)', background: 'var(--bg-2)', color: 'var(--ink)', fontSize: 12 }}
						/>
						{directors.length > 1 && (!keepFirst || idx !== 0) ? (
							<button type="button" className="btn ghost" style={{ padding: '6px 9px' }} onClick={() => removeDirector(idx)} aria-label={`Remove director ${idx + 1}`}>
								×
							</button>
						) : <span />}
					</div>
				))}
			</div>
			{onSubmit ? <p className="note" style={{ marginTop: 8 }}>{BOARD_CHANGE_IS_FINAL}</p> : null}
			<div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 8, flexWrap: 'wrap' }}>
				<label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
					<span className="faint">Quorum threshold</span>
					<input
						type="text"
						value={thresholdText}
						onChange={event => onThresholdChange(event.target.value)}
						className="num"
						aria-label="Quorum threshold"
						style={{ width: 76, padding: '6px 8px', borderRadius: 8, border: '1px solid var(--line-2)', background: 'var(--bg-2)', color: 'var(--ink)', fontSize: 12 }}
					/>
				</label>
				{directors.length < MAX_BOARD_DIRECTORS && free?.length !== 0 ? (
					<button type="button" className="btn ghost" onClick={addDirector}>
						+ Add seat
					</button>
				) : null}
				{onSubmit && <button type="button" className="btn" disabled={disabled} onClick={onSubmit} data-testid={submitTestId}>
					{submitLabel}
				</button>}
			</div>
			{candidates ? (
				<p className="note" style={{ marginTop: 8 }}>
					You can choose directors and observers whose device has the full state. Somebody else has to become an observer first, below.
				</p>
			) : null}
		</div>
	);
}
