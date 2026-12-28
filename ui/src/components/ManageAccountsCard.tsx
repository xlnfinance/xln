import { useEffect, useMemo, useRef, useState } from 'react';
import { formatUsd } from '../runtime/format';
import { walletLendingBalance } from '../runtime/financial/lending-balance';
import { claimsUsd } from '../runtime/financial/prices';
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
import { AccountCard } from './home/AccountCard';
import { Loading } from './Loading';
import { ValueHead } from './value/VisualValue';

const FILTER_LABELS: Array<{ key: AccountFilter; label: string }> = [
	{ key: 'all', label: 'All' },
	{ key: 'attention', label: 'Needs you' },
	{ key: 'settling', label: 'Settling' },
	{ key: 'disputed', label: 'In dispute' },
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

export function ManageAccountsCard({ wallet }: { wallet: WalletView }) {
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

	const sum = wallet.usd.receivable - wallet.usd.owed + claimsUsd(walletLendingBalance(wallet));

	return (
		<section className="accounts-list" aria-label="All Accounts">
			<div className="accounts-find">
				<input
					type="search"
					className="input boxed"
					value={query}
					onChange={event => setQuery(event.target.value)}
					placeholder="Name or 0x address"
					aria-label="Filter accounts"
					data-testid="manage-accounts-search"
				/>
				<div className="chips">
					{FILTER_LABELS.map(item => (
						<button key={item.key} type="button" className={filter === item.key ? 'active' : ''} onClick={() => setFilter(item.key)}>
							{item.label} {item.key === 'all' ? <span data-testid="manage-accounts-count">{countBadge}</span> : counts[item.key] || ''}
						</button>
					))}
				</div>
			</div>
			<ValueHead
				title={totalItems > wallet.accounts.length ? `All Accounts (first ${wallet.accounts.length} of ${totalItems})` : 'All Accounts'}
				sum={formatUsd(sum)}
				legend
			/>
			{visible.length > 0 ? (
				<div className="hold-card">
					{visible.map(account => (
						<div key={account.counterpartyId} data-testid="manage-account-row">
							<AccountCard wallet={wallet} core={wallet.frame?.activeEntity?.core} account={account} sums shows={() => false} />
						</div>
					))}
				</div>
			) : null}
			{visible.length === 0 && !wallet.loading && !lookup.loading ? (
				<p className="note" style={{ padding: '8px 0' }}>
					{totalItems === 0 ? 'No Accounts yet.' : 'No loaded account matches that filter.'}
				</p>
			) : null}
			{lookup.loading ? <Loading label="Looking up the account…" /> : null}
			{activeCursor ? (
				<button
					type="button"
					className="btn"
					disabled={loadingMore}
					onClick={() => void loadMore()}
					data-testid="manage-accounts-load-more"
				>
					{`Load ${MANAGE_ACCOUNTS_PAGE_SIZE} more (${totalItems - merged.length} left)`}
				</button>
			) : null}
		</section>
	);
}
