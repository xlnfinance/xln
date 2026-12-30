import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useApp } from '../../runtime/store';
import type { AccountView } from '../../runtime/views';
import { Icon } from '../Icons';
import { roundUsdText, USD_UNIT, usdText, valueAt, type Position } from '../rcpan/position';
import { barAssets, barDebt, barMoney, closedBar, length, longStep, nextScale, notches, openedBar, type Part } from './scale';
import { useOnRuler, useUnitsPerPixel, useWidth } from './ruler';
import { SimulateDispute, type DisputeScope } from './DisputeSimulation';
import { MoneyTerm } from '../MoneyTerm';
import { MONEY_WORDS } from '../money-words';
import type { Wait } from './waits';
import './visual-value.css';

/** The total, an Account, and a token or a place outside Accounts. */
export type ValueSize = 'total' | 'account' | 'token';
type Format = (amount: bigint) => string;

/** Height of the bar, of a short notch and of a long one. */
const SIZE: Record<ValueSize, readonly [number, number, number]> = { total: [20, 5, 12], account: [12, 3, 7], token: [8, 2, 5] };

/**
 * One position in dollars on the ruler of the screen: you owe to the left of zero, secured and at risk to the right, with notches at round amounts.
 * Every money bar of the wallet is this one. Unused credit is a thin line after it, whole and in the same scale, if
 * the settings ask for it, and only on an Account: the tokens of an Account share its limit.
 */
export function ValueBar({ plain = false, ...bar }: BarProps & { plain?: boolean }) {
  const plainBars = useApp(s => s.plainBars);
  return plain && !plainBars ? <span className="vv-bar" /> : <MoneyBar {...bar} />;
}

type BarProps = { position: Position; size?: ValueSize; waits?: readonly Wait[] | undefined };

/** Where the stripes of every wait lie. What becomes collateral lies next to the collateral, and what leaves lies at the end. */
export function waitSpans(waits: readonly Wait[], parts: readonly Part[], perPixel: bigint) {
  const used = new Map<string, number>();
  return waits.flatMap(({ part: kind, amount, still }) => {
    if (kind === 'all') return [{ left: parts[0]?.from ?? 0, width: (parts.at(-1)?.to ?? 0) - (parts[0]?.from ?? 0), still }];
    const part = parts.find(entry => entry.kind === kind);
    const taken = used.get(kind) ?? 0;
    const width = part ? Math.min(part.to - part.from - taken, Math.max(2, length(amount, perPixel))) : 0;
    if (!part || width <= 0) return [];
    used.set(kind, taken + width);
    return [{ left: kind === 'secured' ? part.to - taken - width : part.from + taken, width, still }];
  });
}

const useCredit = (position: Position, size: ValueSize) => useApp(s => s.creditBars) && size === 'account' ? valueAt(position.parts, 5) : 0n;

/** The money that has just come in: a number that names the event, and its amount. */
function useGain(assets: bigint) {
  const before = useRef(assets);
  const [gain, setGain] = useState({ id: 0, amount: 0n });
  useEffect(() => {
    const amount = assets - before.current;
    // From nothing it is the wallet that loads, or a bar that is all new anyway.
    if (amount !== 0n) setGain(({ id }) => ({ id: id + 1, amount: before.current > 0n && amount > 0n ? amount : 0n }));
    before.current = assets;
  }, [assets]);
  return gain;
}

function MoneyBar({ position, size = 'token', waits = [] }: BarProps) {
  const { root, width } = useWidth();
  const perPixel = useUnitsPerPixel();
  const unused = useCredit(position, size);
  useOnRuler(barAssets(position) + unused, width, barDebt(position));
  const most = useApp(s => s.barDebt);
  const [height, short, long] = SIZE[size];
  const parts = closedBar(position, perPixel);
  // Zero stands at one place on all bars. Only a pinned scale can leave a debt no room, and then its left end is cut.
  const zero = Math.min(most > 0n ? Math.max(2, length(most, perPixel)) : 0, width);
  const end = Math.max(0, parts.at(-1)?.to ?? 0);
  const owed = -Math.min(0, parts[0]?.from ?? 0);
  const [left, right] = [Math.min(owed, zero), Math.min(end, width - zero)];
  const shown = left + right;
  const gain = useGain(barAssets(position) - position.holdIn);
  const gained = Math.min(right, length(gain.amount, perPixel));
  const cuts = [...notches(perPixel, right), ...notches(perPixel, left).map(notch => ({ ...notch, x: -notch.x }))];
  const cut = (tall: boolean) => cuts.filter(notch => notch.long === tall)
    .map(notch => `M${Math.round(notch.x) - (tall ? 1 : 0)} ${height}v${-(tall ? long : short)}h${tall ? 2 : 1}V${height}z`).join('');
  const held = length(position.holdOut, perPixel);
  const mine = parts.findLast(part => part.kind !== 'owe')?.to ?? 0;
  const arriving = length(position.holdIn, perPixel);
  const credit = length(unused, perPixel);
  const free = Math.max(0, width - zero - right);
  return (
    <span ref={root} className="vv-bar" data-size={size} data-usd={length(barMoney(position) - position.holdIn, USD_UNIT)} data-cut={end > right + 0.01 ? 'right' : owed > left + 0.01 ? 'left' : undefined} style={{ paddingLeft: zero - left }} aria-hidden="true">
      {shown > 0 ? <span className="vv-money" style={{ width: shown }}>
          <svg width={shown} height={height} viewBox={`${-left} 0 ${shown} ${height}`}>
            {parts.map(part => <rect key={part.kind} className={`vv-${part.kind}`} x={part.from} y={0} width={part.to - part.from} height={height} />)}
            {held > 0 ? <line className="vv-hold" x1={Math.max(0, mine - Math.max(2, held))} x2={mine} y1={height / 2} y2={height / 2} strokeWidth={height} /> : null}
            <path className="vv-notch" d={cut(false) + cut(true)} />
          </svg>
          {waitSpans(waits, parts, perPixel).map(({ still, ...span }, i) => <i key={i} className="vv-wait" data-still={still || undefined} style={{ width: span.width, left: span.left + left }} />)}
          {gained > 0 ? <i key={`gain-${gain.id}`} className="vv-gain" style={{ width: gained }} /> : null}
        </span> : null}
      {arriving > 0 ? <span className="vv-arriving" style={{ width: Math.min(free, Math.max(4, arriving)) }} /> : null}
      {credit > 0 ? <span className="vv-credit" data-cut={credit > free + 1 || undefined} style={{ width: Math.min(free, credit) }} /> : null}
    </span>
  );
}

/** The place of a bar whose money the bars below it draw. It keeps its say on the ruler, so opening a row moves no other bar. */
function YieldedBar({ position, size }: { position: Position; size: ValueSize }) {
  const { root, width } = useWidth();
  useOnRuler(barAssets(position) + useCredit(position, size), width, barDebt(position));
  return <span ref={root} className="vv-bar" />;
}

/** The whole line between two sides: both limits, zero and the mark of the balance. */
export function LineBar({ position, format }: { position: Position; format: Format }) {
  const { root, width } = useWidth();
  const line = openedBar(position, width);
  if (!line) return null;
  const apart = 72;
  return (
    <span ref={root} className="vv-line" aria-hidden="true">
      <span className="vv-track">
        {line.parts.map((part, i) => (
          <i key={i} className={`vv-${part.kind}`} style={{ left: part.from, width: Math.max(part.kind === 'room' ? 0 : 2, part.to - part.from) }} />
        ))}
        {line.zero > 0 ? <i className="vv-zero" style={{ left: Math.min(width - 1, line.zero) }} /> : null}
        <i className="vv-mark" style={{ left: Math.min(width - 2, Math.max(0, line.balance - 1)) }} />
      </span>
      <span className="vv-ends num">
        <span>{format(line.low)}</span>
        {line.zero > apart && line.zero < width - apart ? <span style={{ left: line.zero }}>{format(0n)}</span> : null}
        <span>{format(line.high)}</span>
      </span>
    </span>
  );
}

/** Says how long a round sum is on every bar of this screen. A press makes all of them shorter or longer. */
export function ValueLegend() {
  const usdPerPx = useApp(s => s.usdPerPx);
  const setUsdPerPx = useApp(s => s.setUsdPerPx);
  const scaleMode = useApp(s => s.scaleMode);
  const setScaleMode = useApp(s => s.setScaleMode);
  const perPixel = useUnitsPerPixel();
  const step = longStep(perPixel);
  const text = roundUsdText(step);
  return (
    <span className="vv-legend" role="group" aria-label={`Scale of all bars on this screen: this length is ${text}`} data-testid="value-legend">
      <i style={{ width: length(step, perPixel) }} />
      <span className="num" data-testid="value-legend-sum">{text}</span>
      {/* Magnifiers, not + and −: beside a sum those read as a way to add money. */}
      <span className="vv-steps">
        <button type="button" aria-label="Shorter bars" title="Shorter bars" onClick={() => setUsdPerPx(nextScale(usdPerPx, true))} data-testid="value-legend-wider"><Icon name="zoomOut" size={14} /></button>
        <button type="button" aria-label="Longer bars" title="Longer bars" onClick={() => setUsdPerPx(nextScale(usdPerPx, false))} data-testid="value-legend-finer"><Icon name="zoomIn" size={14} /></button>
        {scaleMode === 'fixed' ? <button type="button" onClick={() => setScaleMode('auto')} data-testid="value-legend-fit">Fit</button> : null}
      </span>
    </span>
  );
}

/** The same length over the bars of a further list, so that nobody takes them for bars of another scale. */
function ValueScale() {
  const perPixel = useUnitsPerPixel();
  const step = longStep(perPixel);
  return <span className="vv-legend" data-repeated aria-hidden="true"><i style={{ width: length(step, perPixel) }} /><span className="num">{roundUsdText(step)}</span></span>;
}

/** The title of a list of balances. The first list of a screen carries the legend, over the start of its bars, and further lists repeat its mark. */
export function ValueHead({ title, sum, legend = false, scale = false }: { title: ReactNode; sum?: string; legend?: boolean; scale?: boolean }) {
  return (
    <div className="vv-group">
      <h2>{title}{sum ? <span className="num">{sum}</span> : null}</h2>
      {legend ? <ValueLegend /> : scale ? <ValueScale /> : null}
    </div>
  );
}

const KEY = [['secured', MONEY_WORDS.collateralized], ['risk', MONEY_WORDS.unsecured], ['owe', 'You owe'], ['room', 'Unused credit'], ['moving', 'On its way']] as const;

/** What the colours of the bars mean. */
export function ValueKey({ secured = MONEY_WORDS.collateralized, moving = true }: { secured?: string; moving?: boolean }) {
  const creditBars = useApp(s => s.creditBars);
  const shown = KEY.filter(([kind]) => (moving || kind !== 'moving') && (creditBars || kind !== 'room')).map(([kind, label]) => [kind, kind === 'secured' ? secured : label] as const);
  return <div className="vv-key">{shown.map(([kind, label]) => <span key={kind}><i className={`vv-${kind}`} />{label}</span>)}</div>;
}

type Fact = { label: string; amount: bigint; kind?: 'secured' | 'risk' };

/** What a position says in words: for the opened state and for a screen reader. */
function facts(row: Position, plain: boolean): Fact[] {
  const some = (label: string, amount: bigint) => (amount > 0n ? [{ label, amount }] : []);
  const onItsWay = [...some('On its way out', row.holdOut), ...some('On its way in', row.holdIn)];
  return plain ? [{ label: 'Secured', amount: row.signed, kind: 'secured' }, ...onItsWay] : [
    { label: MONEY_WORDS.collateralized, amount: valueAt(row.parts, 1), kind: 'secured' },
    { label: MONEY_WORDS.unsecured, amount: valueAt(row.parts, 2), kind: 'risk' },
    { label: 'Can send', amount: row.out },
    { label: 'Can receive', amount: row.incoming },
    ...some('You owe', valueAt(row.parts, 3)),
    ...onItsWay,
  ];
}

/** Rows that a person opened stay open for the visit. */
const remembered = new Set<string>();

export type VisualValueProps = {
  /** Whose balance it is: an Account, a token, "Total balance". */
  name: string;
  /** The amount as the screen writes it. */
  value: string;
  /** The same amount in the other unit, small under it: tokens under dollars. */
  under?: string | null;
  /** The row above has just written this same sum, so here it is only said to a screen reader. */
  written?: boolean;
  /** The position in dollars, from `position.ts`. Null when the token has no rate: then there is no bar. */
  position: Position | null;
  /** The same position in units of the token, when the opened state speaks in the token. */
  native?: { position: Position; format: Format; unit?: string | undefined } | undefined;
  /** With a shared credit limit the sum that can come in is an estimate, and unknown while the limit is not loaded. */
  receive?: 'exact' | 'estimate' | 'unknown';
  size?: ValueSize;
  /** What this money waits for: stripes on the part that it is about, and a line of words. */
  waits?: readonly Wait[];
  /** Money without credit or debt: Reserve and External on-chain. Its bar can be switched off in Settings. */
  plain?: boolean;
  /** When the row draws its own bar. The same money is drawn once, so a row whose tokens have bars below it yields to them. */
  ownBar?: 'always' | 'closed' | 'never';
  /** The identicon or the logo. */
  picture?: ReactNode;
  /** Beside the name: a chip. */
  tag?: ReactNode;
  /** The second line, such as "Open". */
  sub?: ReactNode;
  /** In the opened state under the numbers: the tokens of an Account, each a VisualValue. */
  children?: ReactNode;
  /** Sentences after them, such as the credit limit. */
  notes?: readonly string[];
  /** The Accounts behind this balance, for "Simulate dispute". Plain money has none and says so. */
  dispute?: DisputeScope | undefined;
  /** Buttons at the end of the opened state. */
  actions?: ReactNode;
  /** A key under which the wallet remembers for the visit that this row is open. */
  remember?: string;
  open?: boolean | undefined;
  onToggle?: (() => void) | undefined;
  testId?: string | undefined;
  amountTestId?: string;
};

/** A balance and its bar as one unit. It is closed until a person presses it, and then it says everything. */
export function VisualValue({
  name, value, under, written = false, position, native, size = 'token', waits = [], receive = 'exact', plain = false, ownBar = 'always', picture, tag, sub, children, notes = [], dispute, actions, remember, open, onToggle, testId, amountTestId,
}: VisualValueProps) {
  const id = useId();
  const [ownOpen, setOwnOpen] = useState(() => remember !== undefined && remembered.has(remember));
  const expanded = open ?? ownOpen;
  const only = dispute?.accounts.length === 1 ? dispute.accounts[0] : undefined;
  const side = only && { label: only.label, isHub: only.isHub, disputed: only.disputed };
  const spoken = native?.position ?? position;
  const format = native?.format ?? usdText;
  const write = ({ label, amount }: Fact) => label !== 'Can receive' ? format(amount)
    : receive === 'unknown' ? '—' : (receive === 'estimate' && amount > 0n ? '≤ ' : '') + format(amount);
  const said = spoken ? facts(spoken, plain) : [];
  const drawn = ownBar === 'always' || (ownBar === 'closed' && !expanded);
  // A row that yields its bar to its tokens yields their words too, and keeps what is about the whole of it.
  const told = waits.filter(wait => wait.text && (drawn || wait.part === 'all')).map(wait => wait.text);
  const toggle = () => {
    if (remember !== undefined) remembered[ownOpen ? 'delete' : 'add'](remember);
    setOwnOpen(!ownOpen);
  };
  return (
    <div className="vv" data-size={size} data-picture={picture ? '' : undefined} data-open={expanded || undefined}>
      <button
        type="button"
        className="vv-press"
        data-waits={told.length > 0 || undefined}
        aria-expanded={expanded}
        aria-controls={expanded ? id : undefined}
        aria-label={[`${name}: ${[value, under].filter(Boolean).join(', ')}`, ...said.filter(fact => fact.amount !== 0n).map(fact => `${fact.label} ${write(fact)}`), ...told].join('. ')}
        data-testid={testId}
        onClick={onToggle ?? toggle}
      >
        <span className="vv-who">
          {picture ? <span className="vv-picture">{picture}</span> : null}
          <span className="vv-name">
            <span>{name}{tag}</span>
            {sub ? <span className="vv-sub">{sub}</span> : null}
          </span>
        </span>
        <span className="vv-amount num" data-zero={spoken?.signed === 0n || undefined} data-testid={amountTestId}>{written ? null : value}{under && !written ? <span className="vv-under">{under}</span> : null}</span>
        {!position ? <span className="vv-bar" />
          : drawn ? <ValueBar position={position} size={size} plain={plain} waits={waits} />
            : <YieldedBar position={position} size={size} />}
        {told.length > 0 ? <span className="vv-told" data-testid="value-waits">{told.map(text => <span key={text}>{text}</span>)}</span> : null}
        <span className="vv-arrow"><Icon name="chevronDown" size={18} /></span>
      </button>
      {expanded ? (
        <div id={id} className="vv-state" data-testid={testId && `${testId}-state`}>
          <div className="vv-facts">
            {native?.unit ? <p>In {native.unit}</p> : null}
            <dl>
              {said.map(fact => (
                <div key={fact.label}>
                  <dt>{fact.kind && !plain ? <MoneyTerm word={fact.kind === 'risk' ? 'unsecured' : 'collateralized'} other={side} /> : fact.label}</dt>
                  <dd className="num" data-kind={fact.kind} data-zero={fact.amount === 0n || undefined}>{write(fact)}</dd>
                </div>
              ))}
            </dl>
            {position ? null : <p>No price</p>}
          </div>
          {children}
          {notes.length > 0 || actions || dispute || plain ? (
            <div className="vv-more">
              {notes.map(note => <p key={note}>{note}</p>)}
              {plain ? <p data-testid="dispute-untouched">A dispute does not touch this money: it is held for you alone, and there is no other side.</p> : null}
              {dispute ? <SimulateDispute scope={dispute} actions={actions} /> : actions ? <div className="vv-actions">{actions}</div> : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** The limits of one token. How much of them is used stands above as "Unsecured" and "You owe". */
export const limitNotes = ({ label, disputed, creditorPolicy }: AccountView, row: Position, format: Format): string[] => disputed ? [] : [
  row.peerLimit > 0n ? `${label} may owe you up to ${format(row.peerLimit)}${(creditorPolicy?.usdCreditLimitMinor ?? null) === null ? '' : ', inside the one limit for all tokens'}.` : '',
  row.ownLimit > 0n ? `You may owe ${label} up to ${format(row.ownLimit)}.` : '',
].filter(Boolean);

/** The credit limits of a line in words. They are permissions, so they stand only in the opened state. */
export function creditNotes(who: string, row: Position, format: Format, together?: string | null): string[] {
  const used = (part: number) => (valueAt(row.parts, part) > 0n ? ` ${format(valueAt(row.parts, part))} is used.` : '');
  return [
    together ? `${who} may owe you up to ${together} in all tokens together.${used(2)}`
      : row.peerLimit > 0n ? `${who} may owe you up to ${format(row.peerLimit)}.${used(2)}` : '',
    row.ownLimit > 0n ? `You may owe ${who} up to ${format(row.ownLimit)}.${used(3)}` : '',
  ].filter(Boolean);
}
