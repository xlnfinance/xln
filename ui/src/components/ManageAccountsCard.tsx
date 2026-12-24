import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Row } from './Row';
import { asTokenId } from '@xln/core/protocol/units';
import { formatMoney, formatUsd } from '../runtime/format';
import { hasDollarRate, usdOf } from '../runtime/financial/prices';
import { getTokenMeta } from '../runtime/token-meta';
import { getAdapter } from '../runtime/adapter';
import { projectAccountView, type AccountView, type WalletAccountPage, type WalletView } from '../runtime/views';
import {
	accountStatusCounts,
	filterAccountViews,
	isFullEntityIdQuery,
	MANAGE_ACCOUNTS_PAGE_SIZE,
	mergeAccountViews,
	normalizeEntityQuery,
	type AccountFilter,
} from '../runtime/financial/manage-accounts';
import { Loading } from './Loading';
import { Identicon } from './Identicon';

const FILTER_LABELS: Array<{ key: AccountFilter; label: string }> = [
	{ key: 'all', label: 'All' },
	{ key: 'attention', label: 'Action' },
	{ key: 'settling', label: 'Settling' },
	{ key: 'disputed', label: 'Disputed' },
	{ key: 'hubs', label: 'Hubs' },
];

function projectAccountPageItems(page: WalletAccountPage | null | undefined, wallet: WalletView): AccountView[] {
	if (!page?.items?.length || !wallet.entityId) return [];
	const jBatch = wallet.frame?.activeEntity?.core?.jBatchState?.batch ?? null;
	const out: AccountView[] = [];
	for (const doc of page.items) {
		const projected = projectAccountView(doc, wallet.entityId, wallet.names, wallet.hubs, jBatch);
		if (projected) out.push(projected);
	}
	return out;
}

function AccountDirectoryRow({ account, onOpen }: { account: AccountView; onOpen: () => void }) {
	const stateText =
		account.dispute === 'closed'
			? 'Closed'
			: account.dispute !== 'none'
				? 'In dispute'
				: account.settlement !== 'none'
					? 'Settlement waits'
					: account.frameHeight === 0
						? 'Opening'
						: 'Open';
	const priced = account.tokens.filter(token => token.signed !== 0n && hasDollarRate(asTokenId(token.tokenId)));
	const other = account.tokens.filter(token => token.signed !== 0n && !priced.includes(token));
	const balance = [
		...(priced.length > 0 || other.length === 0 ? [formatUsd(priced.reduce((sum, token) => sum + usdOf(token.tokenId, token.signed), 0))] : []),
		...other.map(token => `${formatMoney(token.signed, getTokenMeta(token.tokenId).decimals)} ${getTokenMeta(token.tokenId).symbol}`),
	];
	return (
		<Row
			testId="manage-account-row"
			onOpen={onOpen}
			lead={<Identicon id={account.counterpartyId} />}
			title={
				<>
					{account.label}
					{account.isHub ? <span className="chip hub">hub</span> : null}
				</>
			}
			note={stateText}
			value={<span className="num">{balance.join(' · ')}</span>}
		/>
	);
}

export function ManageAccountsCard({ wallet }: { wallet: WalletView }) {
	const navigate = useNavigate();
	const [filter, setFilter] = useState<AccountFilter>('all');
	const [query, setQuery] = useState('');
	const [extra, setExtra] = useState<AccountView[]>([]);
	const [pagedCursor, setPagedCursor] = useState<string | null | undefined>(undefined);
	const [loadingMore, setLoadingMore] = useState(false);
	const [lookup, setLookup] = useState<{ key: string; account: AccountView | null; loading: boolean }>({
		key: '',
		account: null,
		loading: false,
	});

	useEffect(() => {
		setExtra([]);
		setPagedCursor(undefined);
		setLookup({ key: '', account: null, loading: false });
	}, [wallet.entityId]);

	const walletRef = useRef(wallet);
	walletRef.current = wallet;
	const activeCursor = pagedCursor === undefined ? (wallet.accountsPage?.nextCursor ?? null) : pagedCursor;
	const merged = useMemo(() => mergeAccountViews(wallet.accounts, extra, lookup.account), [wallet.accounts, extra, lookup.account]);
	const counts = useMemo(() => accountStatusCounts(merged), [merged]);
	const visible = useMemo(() => filterAccountViews(merged, filter, query), [merged, filter, query]);
	const normalizedQuery = normalizeEntityQuery(query);
	const exactIdQuery = isFullEntityIdQuery(normalizedQuery);
	const alreadyInBase = useMemo(
		() => exactIdQuery && [...wallet.accounts, ...extra].some(item => item.counterpartyId.toLowerCase() === normalizedQuery),
		[exactIdQuery, extra, normalizedQuery, wallet.accounts],
	);

	useEffect(() => {
		const adapter = getAdapter();
		if (!exactIdQuery || alreadyInBase || !wallet.entityId || !adapter) {
			setLookup(prev => (prev.key || prev.loading ? { key: '', account: null, loading: false } : prev));
			return;
		}
		let cancelled = false;
		setLookup(prev => (prev.key === normalizedQuery && prev.loading ? prev : { key: normalizedQuery, account: null, loading: true }));
		adapter
			.read<WalletAccountPage>(`entity/${wallet.entityId}/accounts`, { accountId: normalizedQuery, accountsLimit: 1 })
			.then(page => {
				if (cancelled) return;
				const match = projectAccountPageItems(page, walletRef.current)[0] ?? null;
				setLookup({ key: normalizedQuery, account: match, loading: false });
			})
			.catch(() => {
				if (!cancelled) setLookup({ key: normalizedQuery, account: null, loading: false });
			});
		return () => {
			cancelled = true;
		};
	}, [alreadyInBase, exactIdQuery, normalizedQuery, wallet.entityId]);

	const loadMore = async () => {
		const adapter = getAdapter();
		if (!adapter || !wallet.entityId || !activeCursor || loadingMore) return;
		setLoadingMore(true);
		try {
			const page = await adapter.read<WalletAccountPage>(`entity/${wallet.entityId}/accounts`, {
				accountsLimit: MANAGE_ACCOUNTS_PAGE_SIZE,
				accountsCursor: activeCursor,
			});
			setExtra(prev => [...prev, ...projectAccountPageItems(page, wallet)]);
			setPagedCursor(page?.nextCursor ?? null);
		} finally {
			setLoadingMore(false);
		}
	};

	const totalItems = Math.max(wallet.accountsPage?.totalItems ?? 0, merged.length);
	const countBadge = totalItems > merged.length ? `${merged.length} / ${totalItems.toLocaleString('en-US')}` : totalItems.toLocaleString('en-US');

	return (
		<div className="card">
			<div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
				<h3 className="caps" style={{ margin: 0 }}>With hubs and people</h3>
				<span className="note" data-testid="manage-accounts-count">{countBadge}</span>
			</div>
			<div style={{ marginTop: 10 }}>
				<input
					type="search"
					className="input boxed"
					value={query}
					onChange={event => setQuery(event.target.value)}
					placeholder="Search a name or paste an ID"
					aria-label="Filter accounts"
					data-testid="manage-accounts-search"
					style={{ width: '100%' }}
				/>
			</div>
			<div className="chips" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 10 }}>
				{FILTER_LABELS.map(item => (
					<button key={item.key} type="button" className={filter === item.key ? 'active' : ''} onClick={() => setFilter(item.key)}>
						{item.label} {item.key !== 'all' && counts[item.key] > 0 ? `(${counts[item.key]})` : ''}
					</button>
				))}
			</div>
			{visible.map(account => (
				<AccountDirectoryRow
					key={account.counterpartyId}
					account={account}
					onOpen={() => navigate(`/accounts/${account.counterpartyId}`)}
				/>
			))}
			{visible.length === 0 && !wallet.loading && !lookup.loading ? (
				<p className="note" style={{ padding: '8px 0' }}>
					{totalItems === 0 ? 'No accounts yet. Open one from Home.' : 'No loaded account matches that filter.'}
				</p>
			) : null}
			{lookup.loading ? <Loading label="Looking up the account…" /> : null}
			{activeCursor ? (
				<button
					type="button"
					className="btn sm quiet"
					style={{ marginTop: 10, width: '100%' }}
					disabled={loadingMore}
					onClick={() => void loadMore()}
					data-testid="manage-accounts-load-more"
				>
					{`Load ${MANAGE_ACCOUNTS_PAGE_SIZE} more (${totalItems - merged.length} left)`}
				</button>
			) : null}
		</div>
	);
}
