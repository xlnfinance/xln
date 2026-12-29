import { Fragment, useEffect, useMemo, useState } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { ActivityRow } from '../components/history/ActivityRow';
import { HistoryError } from '../components/history/HistoryError';
import { OnChain, useChainHistory } from '../components/history/OnChain';
import { MovementDetail } from '../components/history/MovementDetail';
import { SwapHistory } from '../components/history/SwapHistory';
import { exportCsv } from '../components/history/export';
import { Icon } from '../components/Icons';
import { Loading } from '../components/Loading';
import { PageHead } from '../components/PageHead';
import { Picker, type Choice } from '../components/Picker';
import { accountChoices, tokenChoices } from '../components/choices';
import { Sheet } from '../components/Sheet';
import { KINDS, NO_FILTERS, STATES, TIMES, dayTitle, matches, readFilters, timeRange, writeFilters, type ActivityFilters } from '../runtime/financial/activity-filters';
import { USER_ACTIVITY_TYPES, useMovements } from '../runtime/financial/movements';
import { usdOf } from '../runtime/financial/prices';
import { formatUsd } from '../runtime/format';
import { useApp } from '../runtime/store';
import { useWallet } from '../runtime/views';
import { useI18n } from '../i18n/useI18n';
import '../styles/activity.css';

const PAGE = 200;

export function ActivityScreen() {
  const entityId = useApp(s => s.activeEntityId);
  return <EntityActivity key={entityId ?? 'none'} entityId={entityId} />;
}

function Filter<Id extends string | number>({ label, ...picker }: {
  label: string; choices: readonly Choice<Id>[]; value: Id; onChange: (id: Id) => void; testId: string; disabled?: boolean;
}) {
  return <div className="field"><span className="field-label">{label}</span><Picker label={label} className="picker input boxed" {...picker} /></div>;
}
const named = <Id extends string>(list: ReadonlyArray<{ id: Id; label: string }>): Choice<Id>[] => list.map(({ id, label }) => ({ id, name: label, mark: null }));

function EntityActivity({ entityId }: { entityId: string | null }) {
  const { t } = useI18n();
  const wallet = useWallet(entityId);
  const proMode = useApp(s => s.proMode);
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const filters = useMemo(() => readFilters(params), [params]);
  const [selectedId, setSelectedId] = useState<string | null>(() =>
    typeof location.state?.movementId === 'string' ? location.state.movementId : null);
  // A page, not a ceiling: the books outlive any fixed number of rows.
  const [cursors, setCursors] = useState<Array<number | null>>([null]);
  const [search, setSearch] = useState(filters.q);
  const change = (next: Partial<ActivityFilters>): void => {
    setCursors([null]);
    // Replaced, not added: Back leaves the page instead of undoing one filter after the other.
    setParams(writeFilters({ ...filters, ...next }), { replace: true, state: location.state });
  };
  // The address moves by itself too: Back, a link, the menu.
  useEffect(() => setSearch(filters.q), [filters.q]);
  useEffect(() => {
    const words = search.trim();
    if (words === filters.q) return;
    const timer = window.setTimeout(() => change({ q: words }), 150);
    return () => window.clearTimeout(timer);
  });

  const now = new Date();
  const today = now.toDateString();
  const time = useMemo(() => timeRange(filters, new Date(today)), [filters.time, filters.from, filters.until, today]);
  const query = useMemo(() => {
    const beforeHeight = cursors.at(-1) ?? null;
    return {
      ...(beforeHeight !== null ? { beforeHeight } : {}),
      ...(filters.q ? { q: filters.q } : {}),
      ...time,
      scanLimit: 1000,
    };
  }, [cursors, filters.q, time]);
  // A link with Technical in it opens the same list in Simple; the choice itself belongs to Pro.
  const kinds = proMode || filters.kind === 'technical' ? KINDS : KINDS.filter(kind => !kind.technical);
  const orders = filters.kind === 'orders';
  const types = KINDS.find(kind => kind.id === filters.kind)?.types ?? USER_ACTIVITY_TYPES;
  const accountIds = useMemo(() => wallet.accounts.map(account => account.counterpartyId), [wallet.accounts]);
  const { movements: loaded, loading, marksLoading, error, marksError, refresh, nextBeforeHeight, partial } = useMovements(orders ? null : entityId, types, PAGE, accountIds, query);
  const more = nextBeforeHeight !== null;
  const movements = useMemo(() => loaded.filter(movement => matches(movement, filters)), [loaded, filters]);
  const [desktop, setDesktop] = useState(() => window.matchMedia('(min-width: 1101px)').matches);
  useEffect(() => {
    const media = window.matchMedia('(min-width: 1101px)');
    const changed = () => setDesktop(media.matches);
    media.addEventListener('change', changed);
    return () => media.removeEventListener('change', changed);
  }, []);
  const chain = useChainHistory(orders ? null : entityId, wallet, accountIds, filters, time);
  const [side, setSide] = useState<'accounts' | 'chain'>('accounts');
  const opened = orders ? undefined : movements.find(movement => movement.id === selectedId) ?? chain.rows.find(row => row.id === selectedId);
  const receipt = opened && entityId ? <MovementDetail movement={opened} names={wallet.names} entityId={entityId} /> : null;

  // What came in and what went out, for whoever closes the till. With Time on Today it is the day.
  const sums = useMemo(() => {
    const sum = (direction: 'in' | 'out'): number => movements.reduce((usd, { kind, tone, amount, tokenId, direction: way }) =>
      kind === 'payment' && tone === 'settled' && way === direction && amount !== null && tokenId !== null ? usd + usdOf(tokenId, amount) : usd, 0);
    return { received: sum('in'), sent: sum('out') };
  }, [movements]);
  const filtered = writeFilters(filters).size > 0;
  const paged = more || cursors.length > 1;
  const onChain = <OnChain history={chain} names={wallet.names} selectedId={opened?.id ?? null} filtered={filtered} onOpen={setSelectedId} />;

  return (
    <div className="screen fade-in activity-page">
      <PageHead
        title={t('activity.title')}
        actions={
          !orders && movements.length > 0 ? (
            <button type="button" className="btn" onClick={() => exportCsv(movements)} data-testid="activity-export" title="Every movement shown here, with its proof, for your books">
              <Icon name="download" size={14} />
              Export CSV
            </button>
          ) : null
        }
      />
      <section className="activity-filters" aria-label="Filters">
        <label className="wide">
          <span>Search</span>
          <input
            className="input boxed" type="search" placeholder="Name, address or transaction" value={search} disabled={orders}
            onChange={event => setSearch(event.target.value)} data-testid="activity-search"
          />
        </label>
        <Filter label="Time" choices={named(TIMES)} value={filters.time} onChange={time => change({ time })} testId="activity-time" disabled={orders} />
        <Filter
          label="Account" choices={[{ id: '', name: 'All Accounts', mark: null }, ...accountChoices(wallet.accounts)]}
          value={filters.account} onChange={account => change({ account })} testId="activity-account" disabled={orders}
        />
        {filters.time === 'own' && !orders ? (
          <>
            <label><span>From</span><input className="input boxed" type="date" value={filters.from} onChange={event => change({ from: event.target.value })} /></label>
            <label><span>Until</span><input className="input boxed" type="date" value={filters.until} onChange={event => change({ until: event.target.value })} /></label>
          </>
        ) : null}
        <Filter
          label="Token" choices={[{ id: 0, name: 'All tokens', mark: null }, ...tokenChoices(wallet.totals.map(({ tokenId }) => tokenId))]}
          value={Number(filters.token)} onChange={token => change({ token: token === 0 ? '' : String(token) })} testId="activity-token" disabled={orders}
        />
        <Filter label="Kind" choices={named(kinds)} value={filters.kind} onChange={kind => change({ kind })} testId="activity-kind" />
        <Filter label="State" choices={named(STATES)} value={filters.state} onChange={state => change({ state })} testId="activity-state" disabled={orders} />
        <fieldset disabled={orders}>
          <legend>Amount in $, from and to</legend>
          <input className="input boxed num" inputMode="decimal" placeholder="0" aria-label="Amount from" value={filters.min} onChange={event => change({ min: event.target.value })} data-testid="activity-min" />
          <input className="input boxed num" inputMode="decimal" placeholder="Any" aria-label="Amount to" value={filters.max} onChange={event => change({ max: event.target.value })} data-testid="activity-max" />
        </fieldset>
      </section>
      <div className="activity-sum">
        {orders ? null : (
          <p className="num" data-testid="activity-today">
            {movements.length.toLocaleString('en-US')} {movements.length === 1 ? 'movement' : 'movements'}{paged ? ' on this page' : ''}. Payments in {formatUsd(sums.received)}, out {formatUsd(sums.sent)}.
          </p>
        )}
        {filtered ? <button type="button" className="more" onClick={() => { setSearch(''); change(NO_FILTERS); }} data-testid="activity-clear">Clear all filters</button> : null}
      </div>
      {orders && entityId ? <SwapHistory key={entityId} entityId={entityId} accountIds={accountIds} names={wallet.names} /> : null}
      {orders ? null : (
        <div className={desktop ? 'two-col activity' : undefined}>
          {desktop ? null : (
            <div className="segc" role="group" aria-label="Which history">
              <button type="button" aria-pressed={side === 'accounts'} onClick={() => setSide('accounts')} data-testid="activity-side-accounts">Accounts</button>
              <button type="button" aria-pressed={side === 'chain'} onClick={() => setSide('chain')} data-testid="activity-side-chain">On-chain</button>
            </div>
          )}
          {!desktop && side === 'chain' ? onChain : <div>
            {cursors.length > 1 && (
              <button type="button" className="btn" onClick={() => setCursors(value => value.slice(0, -1))}>Newer records</button>
            )}
            {movements.length > 0 ? (
              <div className="dtable activity-table">
                {movements.map((movement, index) => {
                  const day = movement.timestamp ? dayTitle(movement.timestamp, now) : 'Without a time';
                  const before = movements[index - 1];
                  const first = !before || (before.timestamp ? dayTitle(before.timestamp, now) : 'Without a time') !== day;
                  return (
                    <Fragment key={movement.id}>
                      {first ? <h2>{day}</h2> : null}
                      <ActivityRow byDay movement={movement} names={wallet.names} selected={movement.id === opened?.id} onClick={() => setSelectedId(movement.id)} />
                    </Fragment>
                  );
                })}
              </div>
            ) : loading || (filters.state !== 'all' && marksLoading) ? <Loading rows={8} label="Loading activity…" /> : error ? null : (
              <p className="activity-none note">
                {!more && partial ? 'Earlier activity is unavailable on this device.'
                  : more ? 'Nothing in these records. Earlier ones may still have it.'
                    : filtered ? 'No movement passes these filters.' : 'No activity yet.'}
              </p>
            )}
            {movements.length > 0 && !more && partial && !loading && !error ? <p className="note">Earlier activity is unavailable on this device.</p> : null}
            {more && (
              <button
                type="button"
                className="btn"
                onClick={() => { if (nextBeforeHeight !== null) setCursors(value => [...value, nextBeforeHeight]); }}
                disabled={loading || Boolean(error)}
                data-testid="activity-more"
              >
                Earlier records
              </button>
            )}
            {(error || marksError) && <HistoryError message={error ?? marksError ?? ''} retry={refresh} />}
          </div>}
          {desktop ? (
            <div className="aside">
              {receipt ? <div className="card activity-receipt">
                <button type="button" className="icon-btn" aria-label="Close the receipt" onClick={() => setSelectedId(null)}><Icon name="close" size={16} /></button>
                {receipt}
              </div> : onChain}
            </div>
          ) : null}
        </div>
      )}
      {receipt && !desktop ? <Sheet title="Receipt" onClose={() => setSelectedId(null)}>{receipt}</Sheet> : null}
    </div>
  );
}
