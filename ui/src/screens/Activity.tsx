import { useLocation } from 'react-router-dom';
import { HistoryError } from '../components/history/HistoryError';
import { SwapHistory } from '../components/history/SwapHistory';
import { useEffect, useMemo, useState } from 'react';
import { Sheet } from '../components/Sheet';
import { ActivityHead, ActivityRow } from '../components/history/ActivityRow';
import { Icon } from '../components/Icons';
import { PageHead } from '../components/PageHead';
import { MovementDetail } from '../components/history/MovementDetail';
import { exportCsv } from '../components/history/export';
import { useApp } from '../runtime/store';
import { formatUsd } from '../runtime/format';
import { useWallet } from '../runtime/views';
import { usdOf } from '../runtime/financial/prices';
import { USER_ACTIVITY_TYPES, useMovements } from '../runtime/financial/movements';
import { Loading } from '../components/Loading';

const FILTERS: Array<{ id: string; label: string; types: string[] }> = [
	{ id: 'all', label: 'All', types: USER_ACTIVITY_TYPES },
	{ id: 'payments', label: 'Payments', types: ['payment', 'htlc'] },
	{ id: 'swaps', label: 'Swaps', types: [] },
	{ id: 'cross-swaps', label: 'Across networks', types: ['cross_swap'] },
	{ id: 'lending', label: 'Savings and loans', types: ['lending'] },
	{ id: 'onchain', label: 'Jurisdiction', types: ['settlement', 'j_event', 'j_batch'] },
];
/** Batches, secrets, limits and other protocol records: they moved no money by themselves. */
const TECHNICAL_FILTER = { id: 'technical', label: 'Technical', types: USER_ACTIVITY_TYPES };

const PAGE = 200;

export function ActivityScreen() {
	const entityId = useApp(s => s.activeEntityId);
	return <EntityActivity key={entityId ?? 'none'} entityId={entityId} />;
}

function EntityActivity({ entityId }: { entityId: string | null }) {
	const wallet = useWallet(entityId);
	const [filter, setFilter] = useState('all');
	const location = useLocation();
	const [selectedId, setSelectedId] = useState<string | null>(() =>
		typeof location.state?.movementId === 'string' ? location.state.movementId : null);
	const [search, setSearch] = useState('');
	const [debouncedSearch, setDebouncedSearch] = useState('');
	useEffect(() => {
		const trimmed = search.trim();
		if (!trimmed) {
			setDebouncedSearch('');
			return;
		}
		const timer = window.setTimeout(() => setDebouncedSearch(trimmed), 150);
		return () => window.clearTimeout(timer);
	}, [search]);
	// A page, not a ceiling: the books outlive any fixed number of rows.
	const [cursors, setCursors] = useState<Array<number | null>>([null]);
	const [from, setFrom] = useState('');
	const [to, setTo] = useState('');
	const limit = PAGE;
	const filters = useMemo(() => {
		const beforeHeight = cursors.at(-1) ?? null;
		return {
			...(beforeHeight !== null ? { beforeHeight } : {}),
			...(debouncedSearch ? { q: debouncedSearch } : {}),
			// Day filters: from the start of the first day to the end of the last, in local time.
			...(from ? { fromTimestamp: new Date(`${from}T00:00:00`).getTime() } : {}),
			...(to ? { toTimestamp: new Date(`${to}T23:59:59.999`).getTime() } : {}),
			scanLimit: 1000,
		};
	}, [cursors, debouncedSearch, from, to]);
	const proMode = useApp(s => s.proMode);
	const shownFilters = proMode ? [...FILTERS, TECHNICAL_FILTER] : FILTERS;
	const types = shownFilters.find(entry => entry.id === filter)?.types ?? USER_ACTIVITY_TYPES;
	const accountIds = useMemo(() => wallet.accounts.map(account => account.counterpartyId), [wallet.accounts]);
	const { movements: loaded, loading, error, refresh, nextBeforeHeight, partial } = useMovements(filter === 'swaps' ? null : entityId, types, limit, accountIds, filters);
	const more = nextBeforeHeight !== null;
	const movements = useMemo(() => loaded.filter(movement => movement.technical === (filter === 'technical')), [loaded, filter]);
	// Desktop shows the latest movement's receipt until the user picks another; on a phone the sheet opens only on tap.
	const [desktop, setDesktop] = useState(() => window.matchMedia('(min-width: 1101px)').matches);
	useEffect(() => {
		const media = window.matchMedia('(min-width: 1101px)');
		const changed = () => setDesktop(media.matches);
		media.addEventListener('change', changed);
		return () => media.removeEventListener('change', changed);
	}, []);
	const selected = filter === 'swaps' ? null : movements.find(movement => movement.id === selectedId) ?? (desktop ? (movements[0] ?? null) : null);

	// The day at a glance, for whoever closes the till: what came in and what went out.
	const today = useMemo(() => {
		const startOfDay = new Date();
		startOfDay.setHours(0, 0, 0, 0);
		let received = 0;
		let sent = 0;
		let count = 0;
		for (const movement of movements) {
			if (movement.kind !== 'payment' || movement.tone !== 'settled' || !movement.timestamp || movement.timestamp < startOfDay.getTime() || movement.amount === null || movement.tokenId === null) continue;
			const usd = usdOf(movement.tokenId, movement.amount);
			if (movement.direction === 'in') received += usd;
			else if (movement.direction === 'out') sent += usd;
			count += 1;
		}
		return { received, sent, count };
	}, [movements]);

	const searching = search.trim();

	return (
		<div className="screen fade-in">
			<PageHead
				title="Activity"
				eyebrow={`Wallet${wallet.jurisdiction ? ` · ${wallet.jurisdiction}` : ''}`}
				sub={
					filter === 'swaps' ? null : today.count > 0 ? (
						<span className="num" data-testid="activity-today">
							Payments today on this page · in {formatUsd(today.received)} · out {formatUsd(today.sent)}
						</span>
					) : loading ? null : (
						`${movements.length} ${movements.length === 1 ? 'movement' : 'movements'} on this page`
					)
				}
				actions={
					filter !== 'swaps' && movements.length > 0 ? (
						<button type="button" className="btn sm" onClick={() => exportCsv(movements)} data-testid="activity-export" title="Every movement shown here, with its proof, for your books">
							<Icon name="download" size={14} />
							Export CSV
						</button>
					) : null
				}
			/>
			<div className="tabs">
				{shownFilters.map(entry => (
					<button
						key={entry.id}
						type="button"
						className={filter === entry.id ? 'active' : ''}
						aria-pressed={filter === entry.id}
						onClick={() => {
							setFilter(entry.id);
							setCursors([null]);
						}}
					>
						{entry.label}
					</button>
				))}
			</div>
			<div className="two-col activity">
				<div>
					{filter !== 'swaps' && (
						<div className="toolbar">
							<input
								className="input boxed"
								type="search"
								placeholder="Search stored history"
								value={search}
								onChange={event => {
									setSearch(event.target.value);
									setCursors([null]);
								}}
								data-testid="activity-search"
							/>
							<label className="toolbar-date">
								<span>From</span>
								<input className="input boxed" type="date" value={from} onChange={event => { setFrom(event.target.value); setCursors([null]); }} />
							</label>
							<label className="toolbar-date">
								<span>Until</span>
								<input className="input boxed" type="date" value={to} onChange={event => { setTo(event.target.value); setCursors([null]); }} />
							</label>
						</div>
					)}
					{filter !== 'swaps' && cursors.length > 1 && (
						<button type="button" className="btn quiet sm" onClick={() => setCursors(value => value.slice(0, -1))}>
							Newer records
						</button>
					)}
					{filter === 'swaps' && entityId ? <SwapHistory key={entityId} entityId={entityId} accountIds={accountIds} names={wallet.names} /> : null}
					{filter !== 'swaps' && (
						<div className="dtable">
							{movements.length > 0 ? <ActivityHead /> : null}
							{movements.map(movement => (
								<ActivityRow key={movement.id} movement={movement} names={wallet.names} selected={movement.id === selected?.id} onClick={() => setSelectedId(movement.id)} />
							))}
						</div>
					)}
					{filter !== 'swaps' && loading && movements.length === 0 && <Loading rows={8} label="Loading activity…" />}
					{filter !== 'swaps' && !more && partial && !loading && !error ? (
						<p className="note faint" style={{ padding: '18px 0' }}>Earlier activity is unavailable on this device.</p>
					) : filter !== 'swaps' && movements.length === 0 && !loading && !error && (
						<p className="note" style={{ padding: '18px 0' }}>
							{searching ? `Nothing loaded matches "${searching}".` : more ? 'No matching activity on this page.' : 'No matching activity.'}
						</p>
					)}
					{filter !== 'swaps' && more && (
						<div style={{ padding: '14px 0' }}>
							<button
								type="button"
								className="btn sm"
								onClick={() => { if (nextBeforeHeight !== null) setCursors(value => [...value, nextBeforeHeight]); }}
								disabled={loading || Boolean(error)}
								data-testid="activity-more"
							>
								Earlier records
							</button>
							<span className="faint" style={{ fontSize: 12, marginLeft: 12 }}>
								{searching
									? `Searching the ${movements.length.toLocaleString('en-US')} movements on this page.`
									: `Showing the ${movements.length.toLocaleString('en-US')} movements on this page.`}
							</span>
						</div>
					)}
					{error && <HistoryError message={error} retry={refresh} />}
				</div>
				{filter !== 'swaps' && (
					<div className="aside desktop-only">
						<div className="card activity-receipt">
							{selected && entityId ? <MovementDetail movement={selected} names={wallet.names} entityId={entityId} /> : <p className="note">Select a movement to see its receipt.</p>}
						</div>
					</div>
				)}
			</div>
			{selected && entityId && !desktop && (
				<div className="mobile-only">
					<Sheet title="Receipt" onClose={() => setSelectedId(null)}>
						<MovementDetail movement={selected} names={wallet.names} entityId={entityId} />
					</Sheet>
				</div>
			)}
		</div>
	);
}
