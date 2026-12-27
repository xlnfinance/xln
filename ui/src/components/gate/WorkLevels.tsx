import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { WORK_PRESETS, expectedWorkMs, formatWait, measureRound, workLabel, type BrainvaultWork } from '../../runtime/brainvault';
import type { WalletDraft } from './CreateWallet';

type RoundTime = number | 'measuring' | 'unknown';

/** Measured once, when the person starts with the form: a page that is only looked at makes no device hot. */
export function useRoundTime(started: boolean): RoundTime {
  const [roundMs, setRoundMs] = useState<RoundTime>('unknown');
  const measuredRef = useRef<number | null>(null);
  useEffect(() => {
    if (!started || measuredRef.current !== null) return undefined;
    const abort = new AbortController();
    setRoundMs('measuring');
    measureRound(abort.signal).then(
      value => {
        if (abort.signal.aborted) return;
        measuredRef.current = value;
        setRoundMs(value);
      },
      () => {
        if (!abort.signal.aborted) setRoundMs('unknown');
      },
    );
    return () => {
      abort.abort();
      if (measuredRef.current === null) setRoundMs('unknown');
    };
  }, [started]);
  return roundMs;
}

const waitLabel = (work: BrainvaultWork, roundMs: RoundTime, onNode: boolean): string => {
  if (onNode) return '';
  if (typeof roundMs === 'number') return `about ${formatWait(expectedWorkMs(work, roundMs))}`;
  if (roundMs === 'measuring') return '…';
  return work.shardCount === 1 && (work.multiplier ?? 1) === 1 ? 'fast' : '';
};

const BARS = 44;
const LAST = WORK_PRESETS.length - 1;
/** In percent of the ramp. */
const barHeight = (at: number): number => 10 + 90 * at ** 1.7;

/** The place of any shard count on the slider, from 0 to 1. The levels grow by multiples, so the steps between them do too. */
export function levelPlace(shardCount: number): number {
  const above = WORK_PRESETS.findIndex(preset => preset.shardCount >= shardCount);
  const upper = WORK_PRESETS[above];
  const lower = WORK_PRESETS[above - 1];
  if (!upper) return 1;
  if (!lower) return 0;
  return (above - 1 + Math.log(shardCount / lower.shardCount) / Math.log(upper.shardCount / lower.shardCount)) / LAST;
}

/** What the wait buys, against one shard: a guesser must repeat every shard for every guess. */
function levelMeaning({ shardCount, multiplier = 1, doNotFund }: BrainvaultWork): string {
  if (doNotFund) return 'Test only. Do not put money in this wallet.';
  return `${(shardCount * multiplier).toLocaleString('en-US')}× harder to guess. Opens only with this level.`;
}

type Props = {
  work: BrainvaultWork | null;
  draft: WalletDraft;
  onDraft: (patch: Partial<WalletDraft>) => void;
  roundMs: RoundTime;
  onNode: boolean;
};

/** A ramp that fills with ink: further right is stronger, and takes longer. */
export function WorkLevels({ work, draft, onDraft, roundMs, onNode }: Props) {
  const digits = (value: string): string => value.replace(/[^\d]/g, '');
  const place = work ? levelPlace(work.shardCount) : 0;
  const [tier, ...size] = work ? workLabel(work).split(' · ') : ['Check the numbers'];
  return (
    <div className="level">
      <div className="level-ramp">
        <div className="level-bars" aria-hidden="true">
          {Array.from({ length: BARS }, (_, index) => {
            const at = index / (BARS - 1);
            return <i key={index} data-lit={at <= place || undefined}
              style={{ width: `${2 + 3 * at}px`, height: `${barHeight(at)}%`, '--at': index } as CSSProperties} />;
          })}
        </div>
        <input
          type="range"
          style={{ '--rise': `${Math.min(52, 14 + barHeight(place) * 0.42)}px` } as CSSProperties}
          data-testid="create-level-slider"
          min={0}
          max={LAST}
          step={1}
          value={Math.round(place * LAST)}
          aria-label="Security level"
          aria-valuetext={work ? `${workLabel(work)} ${waitLabel(work, roundMs, onNode)}`.trim() : undefined}
          onChange={event => {
            const preset = WORK_PRESETS[Number(event.target.value)];
            if (preset) onDraft({ shards: String(preset.shardCount) });
          }}
        />
      </div>
      <details className="level-exact" data-testid="create-advanced">
        <summary title="Exact shards and memory">
          <span data-testid="create-level"><b>{tier}</b>{size.map(part => ` · ${part}`)}</span>
          <span className="level-wait" aria-live="polite">{work ? waitLabel(work, roundMs, onNode) : ''}</span>
        </summary>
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
      {work
        ? <p className="note">{levelMeaning(work)}</p>
        : <p className="note issue" role="alert">Use at least 1 shard and a multiplier from 1 to 7.</p>}
    </div>
  );
}
