import { useEffect, useState } from 'react';
import { WORK_PRESETS, expectedWorkMs, formatWait, measureRound, workLabel, type BrainvaultWork } from '../../runtime/brainvault';
import type { WalletDraft } from './CreateWallet';

type RoundTime = number | 'measuring' | 'unknown';

/** Measured once when the form opens, so every level shows its wait before anyone commits to it. */
export function useRoundTime(inBrowser: boolean): RoundTime {
  const [roundMs, setRoundMs] = useState<RoundTime>(inBrowser ? 'measuring' : 'unknown');
  useEffect(() => {
    if (!inBrowser) return undefined;
    const abort = new AbortController();
    measureRound(abort.signal).then(setRoundMs, () => {
      // The same workers derive the wallet: their failure is reported there, with its cause.
      if (!abort.signal.aborted) setRoundMs('unknown');
    });
    return () => abort.abort();
  }, [inBrowser]);
  return roundMs;
}

const waitLabel = (work: BrainvaultWork, roundMs: RoundTime): string =>
  typeof roundMs === 'number' ? `about ${formatWait(expectedWorkMs(work, roundMs))}` : roundMs === 'measuring' ? '…' : '';

type Props = {
  work: BrainvaultWork | null;
  draft: WalletDraft;
  onDraft: (patch: Partial<WalletDraft>) => void;
  roundMs: RoundTime;
};

export function WorkLevels({ work, draft, onDraft, roundMs }: Props) {
  const digits = (value: string): string => value.replace(/[^\d]/g, '');
  const activePresetIndex = WORK_PRESETS.findIndex(preset => preset.shardCount === work?.shardCount);
  const sliderIndex = activePresetIndex >= 0 ? activePresetIndex : Math.min(1, Math.max(0, WORK_PRESETS.length - 1));
  const selectPreset = (index: number): void => {
    const preset = WORK_PRESETS[index];
    if (preset) onDraft({ shards: String(preset.shardCount) });
  };
  return (
    <div className="security-slider-box" data-testid="create-advanced">
      <div className="security-slider-head">
        <span className="field-label" data-testid="create-level">
          Security level · {work ? workLabel(work) : 'Check settings'}
        </span>
        {work && roundMs !== 'unknown' && (
          <span className="security-slider-wait muted" aria-live="polite">{waitLabel(work, roundMs)}</span>
        )}
      </div>
      <input
        type="range"
        className="security-range"
        data-testid="create-level-slider"
        min={0}
        max={Math.max(0, WORK_PRESETS.length - 1)}
        step={1}
        value={sliderIndex}
        aria-label="Security level"
        onChange={event => selectPreset(Number(event.target.value))}
      />
      <div className="gate-factors">
        {WORK_PRESETS.map((preset, index) => (
          <button
            key={preset.shardCount}
            type="button"
            data-testid={`create-level-${preset.shardCount}`}
            className={`gate-factor${work?.shardCount === preset.shardCount ? ' active' : ''}`}
            aria-pressed={work?.shardCount === preset.shardCount}
            onClick={() => selectPreset(index)}
          >
            <span className="gate-factor-tier">{preset.tier}</span>
            <span className="gate-factor-shards">
              {waitLabel({ ...preset, multiplier: work?.multiplier ?? 1 }, roundMs)}
            </span>
          </button>
        ))}
      </div>
      {!work && <p className="note issue" role="alert">Use at least 1 shard and a multiplier from 1 to 7.</p>}
      <details className="disclosure security-custom">
        <summary>Custom shards / memory</summary>
        <p className="note">Higher levels take longer to unlock. Restore with the original level.</p>
        <div className="field-row">
          <label className="field">
            <span className="field-label">Exact shards</span>
            <input
              className="input num"
              inputMode="numeric"
              placeholder={String(work?.shardCount ?? '')}
              value={draft.shards}
              onChange={event => onDraft({ shards: digits(event.target.value) })}
            />
          </label>
          <label className="field">
            <span className="field-label">Memory multiplier</span>
            <input
              className="input num"
              inputMode="numeric"
              value={draft.multiplier}
              onChange={event => onDraft({ multiplier: digits(event.target.value) })}
            />
          </label>
        </div>
        <p className="note">One shard is {((work?.multiplier ?? 1) * 256).toLocaleString('en-US')} MiB of Argon2id work.</p>
      </details>
    </div>
  );
}
