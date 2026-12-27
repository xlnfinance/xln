import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { useApp } from '../../runtime/store';
import { getTokenMeta, type TokenCatalogEntry } from '../../runtime/token-meta';
import type { AccountView, WalletView } from '../../runtime/views';
import { formatAmount, formatMoney } from '../../runtime/format';
import { isUsdStable } from '../../runtime/financial/prices';
import { TokenMark } from '../Marks';
import { readDispute, type DisputeReading } from '../rcpan/recovery';
import { usdText, usdWeight } from '../rcpan/position';
import { useOnRuler, useUnitsPerPixel, useWidth } from './ruler';
import { laneAt, laneOf, piecesOf, STEPS, type Lane } from './simulation';
import './dispute-simulation.css';

/** Whose signed state the simulation settles. Always every token of the given Accounts (one simulation per Account). */
export type DisputeScope = Readonly<{
  wallet: Pick<WalletView, 'entityId' | 'signerId'>;
  accounts: readonly AccountView[];
  /** How many Accounts the wallet has, when a long list is loaded in parts. */
  total?: number | undefined;
  catalog?: readonly TokenCatalogEntry[] | undefined;
}>;

type Reading = Readonly<{ account: AccountView; reading: DisputeReading | null }>;

const READ_MS = 8_000;
const STEP_MS = 1_200;
const calm = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** The button of every opened balance. The simulation reads the chain only after a press. */
export function SimulateDispute({ scope, actions }: { scope: DisputeScope; actions?: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <div className="vv-actions">
        {actions}
        <button type="button" className="btn" aria-expanded={open} onClick={() => setOpen(!open)} data-testid="simulate-dispute">
          {open ? 'Hide the simulation' : 'Simulate dispute'}
        </button>
      </div>
      {open ? <Simulation scope={scope} /> : null}
    </>
  );
}

function Simulation({ scope }: { scope: DisputeScope }) {
  const [read, setRead] = useState<readonly Reading[] | null>(null);
  const [attempt, setAttempt] = useState(0);
  const live = scope.accounts.filter(account => account.dispute !== 'closed');
  // One reading for one opening: a new Account frame must not restart the picture under the eyes of a person.
  useEffect(() => {
    let current = true;
    const late = new Promise<null>(done => { window.setTimeout(() => done(null), READ_MS); });
    void Promise.all(live.map(async account => {
      const reading = await Promise.race([readDispute(scope.wallet, account).catch((error: unknown) => {
        console.warn('Simulate dispute could not read the Account', error);
        return null;
      }), late]);
      return { account, reading };
    })).then(done => { if (current) setRead(done); });
    return () => { current = false; };
  }, [attempt]);
  const failed = read?.filter(({ reading }) => reading === null) ?? [];
  return (
    <section className="ds" aria-label="Simulation of a dispute" data-testid="dispute-simulation">
      <p>A simulation of the last signed balance. It moves no money and starts no dispute.</p>
      {live.length === 0 ? <p>{scope.accounts.length > 0 ? 'This Account is already closed, so nothing is left to settle.' : 'There is no Account, so a dispute has nothing to settle.'}</p>
        : read === null ? <p role="status">Reading the Reserves of both sides…</p>
          : <Scene scope={scope} readings={read} />}
      {scope.total !== undefined && scope.total > scope.accounts.length ? <p>{`Only the ${scope.accounts.length} loaded of ${scope.total} Accounts are in this simulation.`}</p> : null}
      {failed.length > 0 ? (
        <p role="alert" data-testid="dispute-simulation-unread">
          The signed state or the Reserves of {failed.map(({ account }) => account.label).join(', ')} could not be read here, so no amounts are shown for it.{' '}
          <button type="button" className="btn" onClick={() => { setRead(null); setAttempt(attempt + 1); }}>Read again</button>
        </p>
      ) : null}
    </section>
  );
}

function useClock() {
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    let before = performance.now();
    const tick = (now: number) => {
      const passed = (now - before) / STEP_MS;
      before = now;
      setTime(time => Math.min(STEPS, time + Math.max(0, passed)));
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing]);
  const ended = time >= STEPS;
  useEffect(() => { if (ended) setPlaying(false); }, [ended]);
  return {
    time, playing, ended,
    goTo: (step: number) => { setPlaying(false); setTime(step); },
    press: () => { if (ended) setTime(0); setPlaying(!playing); },
  };
}

type Row = Readonly<{ key: string; tokenId: number; account: AccountView; lane: Lane; weight: bigint }>;
const MOMENTS = ['Now', 'Collateral', 'Reserve', 'Debt'] as const;
const some = (rows: readonly Pick<Row, 'lane'>[], read: (lane: Lane) => bigint) => rows.some(({ lane }) => read(lane) > 0n);

/** What a Reserve pays is only as sure as that Reserve, and it can be spent until the dispute ends. */
export function caption(rows: readonly Pick<Row, 'lane'>[], step: number): string {
  if (step === 0) return 'Both sides signed this balance.';
  if (step === 1) return some(rows, lane => lane.mine + lane.theirs) ? 'The collateral is split by the signed balance.' : 'No collateral is locked, so there is nothing to split.';
  if (step === 2) return some(rows, lane => lane.paid) ? 'The side that owes pays the rest from its Reserve.'
    : some(rows, lane => lane.short) ? 'The Reserve of the side that owes has nothing free, so it pays nothing.' : 'Collateral covers everything, so no Reserve has to pay.';
  if (some(rows, lane => lane.debt)) return 'What is still missing stays as a debt in the contract.';
  return some(rows, lane => lane.paid) ? 'No debt remains, as long as the Reserve that pays still holds this much when the dispute ends.' : 'No debt remains.';
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function notesOf(
  readings: readonly DisputeReading[],
  previews: readonly DisputeReading['preview'][],
  unsure: readonly string[],
): string[] {
  const sum = (read: (preview: DisputeReading['preview']) => number) => previews.reduce((total, preview) => total + read(preview), 0);
  const [payments, orders, pulls, custom] = [sum(p => p.open.payments), sum(p => p.open.orders), sum(p => p.open.pulls), sum(p => p.custom)];
  const blocks = [...new Set(readings.map(({ block }) => block))];
  return [
    payments > 0 ? `${count(payments, 'open payment moves', 'open payments move')} nothing here, because the secret is not published.` : '',
    orders > 0 ? `${count(orders, 'open order stays', 'open orders stay')} unfilled here.` : '',
    pulls > 0 ? `${count(pulls, 'cross-network swap moves', 'cross-network swaps move')} nothing here, because no fill is published.` : '',
    custom > 0 ? `${count(custom, 'other contract is', 'other contracts are')} not counted: only the chain can compute it.` : '',
    ...unsure.map(name => `${name} is not shown: its Reserve can be locked, so what it would pay is not known.`),
    blocks.length > 0 ? `Reserves as of block ${blocks.join(', ')}. They can change before a dispute ends.` : '',
  ].filter(Boolean);
}

export function formatClauseSummary(
  clause: DisputeReading['preview']['clauses'][number],
  catalog: readonly TokenCatalogEntry[],
  isLeft: boolean,
): string {
  const tokenText = (tokenId: number | undefined, raw: bigint | undefined): string => {
    if (tokenId === undefined || raw === undefined) return '';
    const oriented = isLeft ? raw : -raw;
    const meta = getTokenMeta(tokenId, catalog);
    const abs = oriented < 0n ? -oriented : oriented;
    const sign = oriented < 0n ? '−' : '+';
    if (meta.verified !== true) return `${sign}${abs} raw`;
    return `${sign}${formatAmount(abs, meta.decimals, meta.decimals)} ${meta.symbol}`;
  };
  if (clause.status === 'applied') {
    const primary = tokenText(clause.tokenId, clause.deltaApplied);
    const secondary = tokenText(clause.secondaryTokenId, clause.secondaryDeltaApplied);
    const effect = [primary, secondary].filter(Boolean).join(' / ');
    return effect ? `${clause.detail} · ${effect}` : clause.detail;
  }
  if (clause.status === 'open') {
    const potential = tokenText(clause.tokenId, clause.potentialAmount);
    return potential ? `${clause.detail} · ${potential}` : clause.detail;
  }
  return clause.detail;
}

function Scene({ scope, readings }: { scope: DisputeScope; readings: readonly Reading[] }) {
  const clock = useClock();
  const [assumeRevealed, setAssumeRevealed] = useState(false);
  const active = useApp(s => s.tokenCatalog);
  const catalog = scope.catalog ?? active;
  const known = readings.flatMap(({ account, reading }) => (reading ? [{ account, reading }] : []));
  const hasHypotheticalReveals = known.some(({ reading }) => Boolean(reading.previewIfRevealed));
  const activePreviewOf = (reading: DisputeReading) =>
    assumeRevealed && reading.previewIfRevealed ? reading.previewIfRevealed : reading.preview;
  const unsure = new Set<string>();
  const rows = known.flatMap(({ account, reading }) => [...activePreviewOf(reading).tokens].flatMap(([tokenId, result]): Row[] => {
    const lane = laneOf(result, account.isLeft);
    if (lane.mine + lane.theirs + lane.short === 0n) return [];
    if (lane.short > 0n && reading.lockable.has(tokenId)) {
      unsure.add(getTokenMeta(tokenId, catalog).symbol);
      return [];
    }
    return [{ key: `${account.counterpartyId}:${tokenId}`, tokenId, account, lane, weight: usdWeight(tokenId, catalog) }];
  }));
  const clauseEntries = known.flatMap(({ account, reading }) =>
    (activePreviewOf(reading).clauses ?? []).map((clause, index) => ({
      key: `${account.counterpartyId}:${index}`,
      accountLabel: account.label,
      isLeft: account.isLeft,
      clause,
    })),
  );
  const notes = notesOf(
    known.map(({ reading }) => reading),
    known.map(({ reading }) => activePreviewOf(reading)),
    [...unsure],
  );
  if (known.length === 0) return null;
  const step = Math.ceil(clock.time);
  return (
    <>
      {hasHypotheticalReveals ? (
        <label className="check-row ds-toggle" data-testid="dispute-simulation-reveal-toggle">
          <input
            type="checkbox"
            checked={assumeRevealed}
            onChange={event => setAssumeRevealed(event.target.checked)}
          />
          Simulate if open HTLC secrets are revealed before timeout
        </label>
      ) : null}
      {rows.length === 0 ? <p>{unsure.size > 0 ? 'No amount can be shown.' : 'Nothing is locked or owed here, so a dispute would move nothing.'}</p> : (
        <>
          <div className="ds-controls">
            {calm() ? null : <button type="button" className="btn" onClick={clock.press} data-testid="dispute-simulation-play">{clock.playing ? 'Pause' : clock.ended ? 'Replay' : 'Play'}</button>}
            <div className="ds-steps" role="group" aria-label="Steps of a dispute">
              {MOMENTS.map((name, index) => (
                <button key={name} type="button" aria-pressed={step === index} onClick={() => clock.goTo(index)} data-testid={`dispute-simulation-step-${index}`}>{name}</button>
              ))}
            </div>
          </div>
          <p className="ds-caption" role="status">{caption(rows, step)}</p>
          {rows.map(row => <LaneView key={row.key} row={row} time={clock.time} named={scope.accounts.length > 1} catalog={catalog} />)}
          {rows.length > 1 ? <Together rows={rows} time={clock.time} /> : null}
        </>
      )}
      {clauseEntries.length > 0 ? (
        <div className="ds-clauses" data-testid="dispute-simulation-clauses">
          <h4>Clauses in this Account ({clauseEntries.length})</h4>
          <ul>
            {clauseEntries.map(({ key, accountLabel, isLeft, clause }) => (
              <li key={key} data-status={clause.status}>
                <span className="ds-clause-badge">
                  {clause.status === 'applied' ? 'Applied' : clause.status === 'open' ? 'Open' : 'On-chain'}
                </span>
                <span>
                  {scope.accounts.length > 1 ? `${accountLabel} · ` : ''}
                  {formatClauseSummary(clause, catalog, isLeft)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {notes.map(note => <p key={note}>{note}</p>)}
    </>
  );
}

const signedText = (value: bigint, format: (amount: bigint) => string) => (value > 0n ? `+${format(value)}` : value < 0n ? `−${format(-value)}` : format(0n));

/** All rows in dollars, at the same moment as the rows. */
function Together({ rows, time }: { rows: readonly Row[]; time: number }) {
  const priced = rows.filter(row => row.weight > 0n);
  const sum = (read: (now: ReturnType<typeof laneAt>, lane: Lane) => bigint) =>
    priced.reduce((total, { lane, weight }) => total + read(laneAt(lane, time), lane) * weight, 0n);
  return (
    <dl className="ds-sum num" data-testid="dispute-simulation-sum">
      <div><dt>Your Reserve, all together</dt><dd>{signedText(sum(now => now.mine), usdText)}</dd></div>
      <div><dt>Owed to you as debt</dt><dd>{usdText(sum((now, lane) => (lane.weOwe ? 0n : now.debt)))}</dd></div>
      <div><dt>You owe as debt</dt><dd>{usdText(sum((now, lane) => (lane.weOwe ? now.debt : 0n)))}</dd></div>
      {priced.length < rows.length ? <p>Tokens without a price are not in these sums.</p> : null}
    </dl>
  );
}

function LaneView({ row: { lane, weight, tokenId, account }, time, named, catalog }: {
  row: Row; time: number; named: boolean; catalog: readonly TokenCatalogEntry[];
}) {
  const { root, width } = useWidth();
  const perPixel = useUnitsPerPixel();
  useOnRuler((lane.mine + lane.theirs + lane.short) * weight, width);
  const meta = getTokenMeta(tokenId, catalog);
  const resting = Number.isInteger(time);
  const stable = isUsdStable(tokenId);
  const cent = 10n ** BigInt(Math.max(0, meta.decimals - (stable ? 2 : 4)));
  const format = (value: bigint) => {
    // Between two steps the last digits would only flicker. At rest every digit is exact.
    const shown = resting ? value : value - (value % cent);
    if (meta.verified !== true) return `${value} raw`;
    return stable && shown % cent === 0n ? formatMoney(shown, meta.decimals) : formatAmount(shown, meta.decimals, meta.decimals);
  };
  const now = laneAt(lane, time);
  const debt = lane.debt === 0n ? 'Debt' : lane.weOwe ? `You owe ${account.label}` : `${account.label} owes you`;
  const lines: ReadonlyArray<[string, string, string]> = [
    ['In the Account', format(now.left), 'left'],
    ['Your Reserve', signedText(now.mine, format), 'mine'],
    [`Reserve of ${account.label}`, signedText(now.theirs, format), 'theirs'],
    [debt, time < STEPS || lane.debt > 0n ? format(now.debt) : 'None', 'debt'],
  ];
  return (
    <div className="ds-lane" data-testid={`dispute-simulation-${meta.symbol}`}>
      <h4><TokenMark tokenId={tokenId} size={20} catalog={catalog} />{named ? `${account.label} · ` : ''}{meta.symbol}</h4>
      <div className="ds-rows">
        {lines.map(([label, amount, key]) => (
          <div key={key} className="ds-row"><span>{label}</span>{weight > 0n ? <i /> : null}<b className="num" data-row={key} data-loss={key === 'debt' && now.debt > 0n ? (lane.weOwe ? 'owe' : 'risk') : undefined}>{amount}</b></div>
        ))}
        <span ref={root} className="ds-stage" aria-hidden="true">
          {weight > 0n ? piecesOf(lane, time, weight, perPixel).map(piece => (
            <i key={piece.id} className={`vv-${piece.kind}`} style={{ width: piece.width, opacity: piece.opacity, '--x': `${piece.x}px`, '--y': piece.y } as CSSProperties} />
          )) : null}
        </span>
      </div>
      {weight > 0n ? null : <p>No price, so there is no bar.</p>}
    </div>
  );
}
