import { MAX_BOARD_DIRECTORS, type BoardDirectorDraft } from '../../runtime/financial/boardroom-view';
import type { FormationForm } from '../../runtime/financial/formation';
import { CopyId } from '../CopyId';

const positiveWeight = (raw: string): bigint => {
  try {
    const value = BigInt(raw.trim() || '0');
    return value > 0n ? value : 0n;
  } catch {
    return 0n;
  }
};

const totalWeightOf = (seats: readonly BoardDirectorDraft[]): bigint =>
  seats.reduce((sum, item) => sum + positiveWeight(item.weight), 0n);

type Votes = Pick<FormationForm, 'directors' | 'quorum'>;

/** Seat and quorum changes are one edit so they invalidate the previous invitation together. */
export function FormationSeats({ form, testnet, edit }: {
  form: Votes & { signerId: string };
  testnet: boolean;
  edit: (change: Partial<Votes>) => void;
}) {
  const { directors, quorum, signerId } = form;
  const totalWeight = totalWeightOf(directors);
  const majorityWeight = totalWeight > 0n ? totalWeight / 2n + 1n : 1n;

  const updateSeat = (index: number, patch: Partial<BoardDirectorDraft>): void => {
    edit({ directors: directors.map((entry, idx) => (idx === index ? { ...entry, ...patch } : entry)) });
  };

  const addSigner = (): void => {
    if (!testnet || directors.length >= MAX_BOARD_DIRECTORS) return;
    const next = [...directors, { address: '', weight: '1' }];
    const nextTotal = totalWeightOf(next);
    // Keep unanimous threshold tracking naturally when the user hasn't picked a custom lower threshold.
    edit({ directors: next, quorum: positiveWeight(quorum) === totalWeight ? nextTotal.toString() : quorum });
  };

  const removeSigner = (index: number): void => {
    if (index === 0 || directors.length <= 1) return;
    const next = directors.filter((_, idx) => idx !== index);
    const nextTotal = totalWeightOf(next);
    edit({ directors: next, quorum: positiveWeight(quorum) > nextTotal && nextTotal > 0n ? nextTotal.toString() : quorum });
  };

  return (
    <>
      <div className="formation-panel-head">
        <span className="field-label">Signers and their votes</span>
        <span className="faint num" style={{ fontSize: 12 }}>
          {directors.length}/{MAX_BOARD_DIRECTORS} · {totalWeight.toString()} total
        </span>
      </div>

      <div className="formation-seat-list">
        {directors.map((seat, idx) => (
          <div
            key={idx}
            className="formation-seat-row"
            data-testid={idx === 0 ? 'formation-signer' : undefined}
            data-signer-id={idx === 0 ? signerId : undefined}
          >
            {idx === 0 ? (
              <div className="formation-self-seat">
                <span className="note">You</span>
                <CopyId value={signerId} label="Your signer address" />
              </div>
            ) : (
              <input
                type="text"
                className="input boxed mono"
                placeholder="0x… co-signer address"
                spellCheck={false}
                autoComplete="off"
                data-testid={idx === 1 ? 'formation-cosigner' : undefined}
                aria-label={`Director ${idx + 1} address`}
                value={seat.address}
                onChange={event => updateSeat(idx, { address: event.target.value.trim() })}
              />
            )}
            <input
              type="text"
              inputMode="numeric"
              className="input boxed num formation-weight-input"
              aria-label={`Director ${idx + 1} votes`}
              placeholder="Votes"
              value={seat.weight}
              onChange={event => updateSeat(idx, { weight: event.target.value })}
            />
            {idx > 0 ? (
              <button
                type="button"
                className="btn ghost formation-remove-btn"
                aria-label={`Remove director ${idx + 1}`}
                onClick={() => removeSigner(idx)}
              >
                ×
              </button>
            ) : (
              <span aria-hidden="true" />
            )}
          </div>
        ))}
      </div>

      <div className="formation-controls-bar">
        {testnet && directors.length < MAX_BOARD_DIRECTORS && (
          <button
            type="button"
            className="btn ghost sm"
            data-testid="formation-add-signer"
            onClick={addSigner}
          >
            + Add co-signer
          </button>
        )}
        <div className="formation-quorum-controls">
          <label className="formation-threshold-label">
            <span>Votes needed</span>
            <input
              type="text"
              inputMode="numeric"
              className="input boxed num formation-weight-input"
              aria-label="Votes needed"
              data-testid="formation-quorum"
              value={quorum}
              onChange={event => edit({ quorum: event.target.value })}
            />
          </label>
          {directors.length > 1 && totalWeight > 0n && (
            <div className="formation-preset-chips">
              <button
                type="button"
                className="btn ghost sm"
                onClick={() => edit({ quorum: majorityWeight.toString() })}
              >
                Majority ({majorityWeight.toString()})
              </button>
              <button
                type="button"
                className="btn ghost sm"
                onClick={() => edit({ quorum: totalWeight.toString() })}
              >
                All ({totalWeight.toString()})
              </button>
            </div>
          )}
        </div>
      </div>
    </>
  );
}
