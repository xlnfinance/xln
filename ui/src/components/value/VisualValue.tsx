import { useId, useState, type ReactNode } from 'react';
import { useApp } from '../../runtime/store';
import { Icon } from '../Icons';
import { usdText, valueAt, type Position } from '../rcpan/position';
import { legendStep, nextScale, pixel, segments, ticks } from './scale';
import { useRuler, useUnitsPerPixel } from './ruler';
import './visual-value.css';

export type ValueSize = 'row' | 'card' | 'total';
type Format = (amount: bigint) => string;

const HEIGHT: Record<ValueSize, number> = { row: 8, card: 12, total: 20 };
/** The balance mark is taller than the bar, so that it is seen on every colour. */
const OVER = 3;
const TICK_LENGTH = [0.3, 0.45, 0.7] as const;

/**
 * The picture of one position in dollars, on the ruler of the screen: secured, at risk, you owe, money on its way,
 * the mark of the balance, round tick marks, and unused credit as a thin line. Every money bar of the wallet is this one.
 */
export function ValueBar({ position, size = 'row', labels = false }: { position: Position; size?: ValueSize; labels?: boolean }) {
  const { root, scale } = useRuler(position);
  const { width } = scale;
  const height = HEIGHT[size];
  const middle = OVER + height / 2;
  const bottom = OVER + height;
  const x = (value: bigint) => pixel(scale, value);
  const inside = (at: number) => Math.min(width, Math.max(0, at));
  const parts = segments(position, scale);
  const lines = parts.filter(part => part.kind === 'room' || part.kind === 'theirs');
  // The shorter part is painted last: a cent beside a million keeps its mark.
  const money = parts.filter(part => !lines.includes(part)).toSorted((a, b) => b.to - b.from - (a.to - a.from));
  const marks = ticks(scale);
  const hold = (from: bigint, to: bigint) => {
    const [a, b] = [inside(x(from)), inside(x(to))];
    return to > from ? <line className="vv-hold" x1={a} x2={Math.max(b, a + 2)} y1={middle} y2={middle} strokeWidth={height} /> : null;
  };
  const cut = (at: number) => <path className="vv-cut" d={`M${at - 6} ${bottom + 1}l4 ${-height - 2}h2l-4 ${height + 2}zM${at - 1} ${bottom + 1}l4 ${-height - 2}h2l-4 ${height + 2}z`} />;
  const balance = x(position.signed);
  return (
    <span
      ref={root}
      className="vv-bar"
      data-size={size}
      data-left={lines.some(part => part.from < 0) || undefined}
      data-right={lines.some(part => part.to > width) || undefined}
      aria-hidden="true"
    >
      <svg width={width} height={height + 2 * OVER}>
        <rect className="vv-track" x={0} y={OVER} width={width} height={height} />
        <g className="vv-lines">
          {lines.map((part, i) => (
            <rect key={i} className={`vv-${part.kind}`} x={inside(part.from)} y={middle - 1} width={inside(part.to) - inside(part.from)} height={2} />
          ))}
        </g>
        {money.map(part => (
          <rect
            key={part.kind}
            className={`vv-${part.kind}`}
            x={inside(part.from)}
            y={part.tiny ? middle - height / 4 : OVER}
            width={inside(part.to) - inside(part.from)}
            height={part.tiny ? height / 2 : height}
          />
        ))}
        {hold(position.signed - position.holdOut, position.signed)}
        {hold(position.signed, position.signed + position.holdIn)}
        {TICK_LENGTH.map((share, level) => {
          const length = Math.round(height * share);
          return <path key={level} className="vv-tick" d={marks.filter(tick => tick.level === level).map(tick => `M${Math.round(tick.x)} ${bottom}v${-length}h1v${length}z`).join('')} />;
        })}
        {balance >= 0 && balance <= width ? <rect className="vv-mark" x={Math.min(width - 2, Math.max(0, balance - 1))} y={0} width={2} height={height + 2 * OVER} /> : null}
        {money.some(part => part.from < 0) ? cut(8) : null}
        {money.some(part => part.to > width) ? cut(width - 8) : null}
      </svg>
      {labels ? (
        <span className="vv-labels">
          {marks.filter(tick => tick.level === 2).map(tick => (
            <span key={String(tick.value)} data-side={tick.x < 24 ? 'start' : tick.x > width - 32 ? 'end' : undefined} style={{ left: tick.x }}>
              {usdText(tick.value)}
            </span>
          ))}
        </span>
      ) : null}
    </span>
  );
}

/** Says how long a round sum is on every bar of this screen. A press makes all of them longer or shorter. */
export function ValueLegend() {
  const usdPerPx = useApp(s => s.usdPerPx);
  const setUsdPerPx = useApp(s => s.setUsdPerPx);
  const scaleMode = useApp(s => s.scaleMode);
  const setScaleMode = useApp(s => s.setScaleMode);
  const perPixel = useUnitsPerPixel();
  const step = legendStep(perPixel);
  const text = usdText(step);
  return (
    <div className="vv-legend" role="group" aria-label={`Scale of all bars: this length is ${text}`} data-testid="value-legend">
      <button type="button" aria-label="Shorter bars" title="Shorter bars" onClick={() => setUsdPerPx(nextScale(usdPerPx, true))} data-testid="value-legend-wider">−</button>
      <button
        type="button"
        className="vv-piece"
        disabled={scaleMode === 'auto'}
        title={scaleMode === 'auto' ? 'All bars on this screen use this scale' : 'Fit the scale to your money again'}
        onClick={() => setScaleMode('auto')}
        data-testid="value-legend-piece"
      >
        <span className="num">{text}</span>
        <i style={{ width: Number((step * 1000n) / perPixel) / 1000 }} />
      </button>
      <button type="button" aria-label="Longer bars" title="Longer bars" onClick={() => setUsdPerPx(nextScale(usdPerPx, false))} data-testid="value-legend-finer">+</button>
    </div>
  );
}

type Fact = { label: string; amount: bigint; kind?: 'secured' | 'risk' | 'owe' };

/** What a position says in words: for the opened state and for a screen reader. */
function facts(row: Position, plain: boolean): Fact[] {
  const onItsWay = [
    { label: 'On its way out', amount: row.holdOut },
    { label: 'On its way in', amount: row.holdIn },
  ].filter(fact => fact.amount > 0n);
  if (plain) return onItsWay;
  return [
    { label: 'Secured', amount: valueAt(row.parts, 1), kind: 'secured' },
    { label: 'At risk', amount: valueAt(row.parts, 2), kind: 'risk' },
    { label: 'You owe', amount: valueAt(row.parts, 3), kind: 'owe' },
    { label: 'Can send', amount: row.out },
    { label: 'Can receive', amount: row.incoming },
    ...onItsWay,
  ];
}

export type VisualValueProps = {
  /** Whose balance it is: an Account, a token, "Total balance", "Reserve". */
  name: string;
  /** The amount as the screen writes it. */
  value: string;
  /** The position in dollars, from `position.ts`. Null when the token has no rate: then there is no bar. */
  position: Position | null;
  /** The same position in units of the token, with its format, when the opened state speaks in the token. */
  native?: { position: Position; format: Format } | undefined;
  size?: ValueSize;
  /** Money without credit or debt: Reserve and External on-chain. Its bar can be switched off in Settings. */
  plain?: boolean;
  /** The identicon or the logo. */
  picture?: ReactNode;
  /** Beside the name: a chip. */
  tag?: ReactNode;
  /** The second line, such as "Open". */
  sub?: ReactNode;
  /** Sentences for the opened state only, such as the credit limit. */
  notes?: readonly string[];
  /** More for the opened state, such as a link to the Account. */
  children?: ReactNode;
  open?: boolean | undefined;
  onToggle?: (() => void) | undefined;
  testId?: string | undefined;
};

/** A balance and its bar as one unit. It is closed until a person presses it, and then it says everything. */
export function VisualValue({
  name, value, position, native, size = 'row', plain = false, picture, tag, sub, notes = [], children, open, onToggle, testId,
}: VisualValueProps) {
  const id = useId();
  const [ownOpen, setOwnOpen] = useState(false);
  const plainBars = useApp(s => s.plainBars);
  const expanded = open ?? ownOpen;
  const spoken = native?.position ?? position;
  const format = native?.format ?? usdText;
  const said = spoken ? facts(spoken, plain) : [];
  const bar = position && (!plain || plainBars) ? position : null;
  return (
    <div className="vv" data-size={size} data-picture={picture ? '' : undefined} data-open={expanded || undefined}>
      <button
        type="button"
        className="vv-press"
        aria-expanded={expanded}
        aria-controls={expanded ? id : undefined}
        aria-label={[`${name}: ${value}`, ...said.filter(fact => fact.amount !== 0n).map(fact => `${fact.label} ${format(fact.amount)}`)].join('. ')}
        data-testid={testId}
        onClick={onToggle ?? (() => setOwnOpen(shown => !shown))}
      >
        {picture ? <span className="vv-picture">{picture}</span> : null}
        <span className="vv-who">
          <span className="vv-name">{name}{tag}</span>
          {sub ? <span className="vv-sub">{sub}</span> : null}
        </span>
        <b className="vv-amount num">{value}</b>
        <Icon name="chevronDown" size={16} />
        {bar ? <ValueBar position={bar} size={size} labels={expanded} /> : null}
      </button>
      {expanded ? (
        <div id={id} className="vv-state" data-testid={testId && `${testId}-state`}>
          <dl>
            <div><dt>Balance</dt><dd className="num">{value}</dd></div>
            {said.map(({ label, amount, kind }) => (
              <div key={label} data-zero={amount === 0n || undefined}>
                <dt>{kind ? <i className={`vv-key vv-${kind}`} /> : null}{label}</dt>
                <dd className="num">{format(amount)}</dd>
              </div>
            ))}
          </dl>
          {position ? null : <p>No price is known, so there is no bar.</p>}
          {notes.map(note => <p key={note}>{note}</p>)}
          {children}
        </div>
      ) : null}
    </div>
  );
}

/** The credit limits of a line in words. They are permissions, so they stand only in the opened state. */
export function creditNotes(who: string, row: Position, format: Format, together?: string | null): string[] {
  const used = (part: number) => (valueAt(row.parts, part) > 0n ? ` ${format(valueAt(row.parts, part))} is used.` : '');
  return [
    together ? `${who} may owe you up to ${together} in all tokens together.${used(2)}`
      : row.peerLimit > 0n ? `${who} may owe you up to ${format(row.peerLimit)}.${used(2)}` : '',
    row.ownLimit > 0n ? `You may owe ${who} up to ${format(row.ownLimit)}.${used(3)}` : '',
  ].filter(Boolean);
}
