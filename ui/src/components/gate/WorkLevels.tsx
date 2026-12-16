import { useEffect, useState } from 'react';
import { WORK_PRESETS, expectedWorkMs, formatWait, measureRound, type BrainvaultWork } from '../../runtime/brainvault';
import type { WalletDraft } from './CreateWallet';

type RoundTime = number | 'measuring' | 'unknown';

/** Measured once when the form opens, so every level shows its wait before anyone commits to it. */
export function useRoundTime(): RoundTime {
  const [roundMs, setRoundMs] = useState<RoundTime>('measuring');
  useEffect(() => {
    const abort = new AbortController();
    measureRound(abort.signal).then(setRoundMs, () => {
      // The same workers derive the wallet: their failure is reported there, with its cause.
      if (!abort.signal.aborted) setRoundMs('unknown');
    });
    return () => abort.abort();
  }, []);
  return roundMs;
}

const waitLabel = (work: BrainvaultWork, roundMs: RoundTime): string =>
  typeof roundMs === 'number' ? `about ${formatWait(expectedWorkMs(work, roundMs))}` : roundMs === 'measuring' ? '…' : '';

export function waitSentence(work: BrainvaultWork, roundMs: RoundTime): string {
  if (roundMs === 'measuring') return 'Measuring how long it takes on this device…';
  if (roundMs === 'unknown') return 'This device could not measure how long it takes.';
  return `It takes ${waitLabel(work, roundMs)} on this device.`;
}

type Props = {
  work: BrainvaultWork | null;
  draft: WalletDraft;
  onDraft: (patch: Partial<WalletDraft>) => void;
  roundMs: RoundTime;
};

export function WorkLevels({ work, draft, onDraft, roundMs }: Props) {
  const digits = (value: string): string => value.replace(/[^\d]/g, '');
  return (
    <details className="disclosure" data-testid="create-advanced">
      <summary>Change security level</summary>
      <p className="note">
        A higher level makes guessing your passphrase slower for a thief, and makes opening this wallet on a new device
        slower for you. The shard count sets how much work each attempt takes. To open an existing wallet, use its original level.
      </p>
      <div className="gate-factors">
        {WORK_PRESETS.map(preset => (
          <button
            key={preset.shardCount}
            type="button"
            className={`gate-factor${work?.shardCount === preset.shardCount ? ' active' : ''}`}
            aria-pressed={work?.shardCount === preset.shardCount}
            onClick={() => onDraft({ shards: String(preset.shardCount) })}
          >
            <span className="gate-factor-tier">{preset.tier}</span>
            <span className="gate-factor-shards">
              {waitLabel({ ...preset, multiplier: work?.multiplier ?? 1 }, roundMs)}
            </span>
          </button>
        ))}
      </div>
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
  );
}
