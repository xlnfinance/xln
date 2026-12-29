import { useCallback, useEffect, useMemo, useState } from 'react';
import { formatUsd } from '../runtime/format';
import { walletLendingBalance } from '../runtime/financial/lending-balance';
import { claimsUsd } from '../runtime/financial/prices';
import { useAdapterRead } from '../runtime/hooks';
import { projectAccountView, type AccountView, type WalletAccountPage, type WalletView } from '../runtime/views';
import {
	accountPageQuery,
	accountStatusCounts,
	filterAccountViews,
	isFullEntityIdQuery,
	MANAGE_ACCOUNTS_PAGE_SIZE,
	mergeAccountViews,
	normalizeEntityQuery,
	replaceAccountPage,
	type AccountFilter,
} from '../runtime/financial/manage-accounts';
import { ErrorText } from './ErrorText';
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

type PageReaderProps = {
	path: string;
	index: number;
	onPage: (index: number, page: WalletAccountPage | null) => void;
};

/** One live query per opened page. The list owns the rows so a refresh keeps focus and scroll. */
function AccountPageReader({ path, index, onPage }: PageReaderProps) {
	const { data, error, loading, refresh } = useAdapterRead<WalletAccountPage>(path, accountPageQuery(index));
	useEffect(() => onPage(index, data), [index, data, onPage]);
	useEffect(() => () => onPage(index, null), [index, onPage]);
	if (loading) return <Loading label="Loading more accounts…" />;
	return error ? (
		<div role="alert" className="note issue">
			<ErrorText message={error} />
			<button type="button" className="btn sm" onClick={refresh}>Retry page {index + 1}</button>
		</div>
	) : null;
}

export function ManageAccountsCard({ wallet }: { wallet: WalletView }) {
	return <AccountDirectory key={wallet.entityId} wallet={wallet} />;
}

function AccountDirectory({ wallet }: { wallet: WalletView }) {
	const [filter, setFilter] = useState<AccountFilter>('all');
	const [query, setQuery] = useState('');
	const [requested, setRequested] = useState(0);
	const [pages, setPages] = useState<ReadonlyMap<number, WalletAccountPage>>(() => new Map());
	const onPage = useCallback((index: number, page: WalletAccountPage | null) => {
		setPages(previous => replaceAccountPage(previous, index, page));
	}, []);

	const path = `entity/${wallet.entityId}/accounts`;
	const available = Math.max(0, (wallet.accountsPage?.pageCount ?? 0) - 1);
	const opened = Math.min(requested, available);
	const extra = useMemo(() => {
		const rows: AccountView[] = [];
		for (let index = 1; index <= opened; index++) {
			rows.push(...projectAccountPageItems(pages.get(index), wallet));
		}
		return rows;
	}, [opened, pages, wallet]);

	const accountId = normalizeEntityQuery(query);
	const needsLookup = wallet.entityId && isFullEntityIdQuery(accountId)
		&& !wallet.accounts.some(item => item.counterpartyId.toLowerCase() === accountId)
		&& !extra.some(item => item.counterpartyId.toLowerCase() === accountId);
	const lookup = useAdapterRead<WalletAccountPage>(needsLookup ? path : null, { accountId, accountsLimit: 1 });
	const merged = useMemo(() => mergeAccountViews(
		wallet.accounts, extra, projectAccountPageItems(lookup.data, wallet)[0] ?? null,
	), [wallet, extra, lookup.data]);
	const counts = useMemo(() => accountStatusCounts(merged), [merged]);
	const visible = useMemo(() => filterAccountViews(merged, filter, query), [merged, filter, query]);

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
			{visible.length === 0 && !wallet.loading && !lookup.loading && !lookup.error && pages.size === opened ? (
				<p className="note" style={{ padding: '8px 0' }}>
					{totalItems === 0 ? 'No Accounts yet.' : 'No loaded account matches that filter.'}
				</p>
			) : null}
			{lookup.loading ? <Loading label="Looking up the account…" /> : null}
			{lookup.error ? (
				<div role="alert" className="note issue">
					<ErrorText message={lookup.error} />
					<button type="button" className="btn sm" onClick={lookup.refresh}>Retry lookup</button>
				</div>
			) : null}
			{Array.from({ length: opened }, (_, i) => (
				<AccountPageReader key={i + 1} index={i + 1} path={path} onPage={onPage} />
			))}
			{opened < available && merged.length < totalItems ? (
				<button
					type="button"
					className="btn"
					disabled={pages.size !== opened}
					onClick={() => setRequested(opened + 1)}
					data-testid="manage-accounts-load-more"
				>
					{`Load ${MANAGE_ACCOUNTS_PAGE_SIZE} more (${totalItems - merged.length} left)`}
				</button>
			) : null}
		</section>
	);
}
