import type { AccountView, WalletAccountPage } from '../views';

export type AccountFilter = 'all' | 'attention' | 'settling' | 'disputed' | 'hubs';

export const MANAGE_ACCOUNTS_PAGE_SIZE = 50;

export const accountPageQuery = (accountsPage: number) => ({ accountsPage, accountsLimit: MANAGE_ACCOUNTS_PAGE_SIZE });

/** Keep page positions stable across frames, replacing even a page that became empty. */
export function replaceAccountPage(
	previous: ReadonlyMap<number, WalletAccountPage>,
	index: number,
	page: WalletAccountPage | null,
): ReadonlyMap<number, WalletAccountPage> {
	if ((previous.get(index) ?? null) === page) return previous;
	const pages = new Map(previous);
	if (page) pages.set(index, page);
	else pages.delete(index);
	return pages;
}

const ENTITY_ID_HEX_RE = /^0x[0-9a-f]{64}$/i;

export const normalizeEntityQuery = (raw: string): string => raw.trim().toLowerCase();

export const isFullEntityIdQuery = (raw: string): boolean => ENTITY_ID_HEX_RE.test(normalizeEntityQuery(raw));

export const hasOpenDispute = (account: Pick<AccountView, 'dispute'>): boolean =>
	account.dispute !== 'none' && account.dispute !== 'closed';

const matchesAccountFilter = (account: AccountView, filter: AccountFilter): boolean => {
	if (filter === 'all') return true;
	if (filter === 'attention') {
		return account.settlement === 'awaiting_you' || hasOpenDispute(account);
	}
	if (filter === 'settling') return account.settlement !== 'none';
	if (filter === 'disputed') return hasOpenDispute(account);
	return account.isHub;
};

const matchesAccountQuery = (account: AccountView, normalizedQuery: string): boolean => {
	if (!normalizedQuery) return true;
	return (
		account.label.toLowerCase().includes(normalizedQuery) ||
		account.counterpartyId.toLowerCase().includes(normalizedQuery)
	);
};

/**
 * Merge live base-page accounts with paginated tail pages and an optional O(1)
 * counterparty lookup. Base-page items supersede older paginated copies.
 */
export function mergeAccountViews(
	base: readonly AccountView[],
	extra: readonly AccountView[],
	lookup: AccountView | null,
): AccountView[] {
	const merged = new Map<string, AccountView>();
	for (const account of extra) merged.set(account.counterpartyId.toLowerCase(), account);
	if (lookup) merged.set(lookup.counterpartyId.toLowerCase(), lookup);
	for (const account of base) merged.set(account.counterpartyId.toLowerCase(), account);
	return [...merged.values()].sort((a, b) => {
		if (a.isHub !== b.isHub) return a.isHub ? -1 : 1;
		const byLabel = a.label.localeCompare(b.label);
		return byLabel !== 0 ? byLabel : a.counterpartyId.localeCompare(b.counterpartyId);
	});
}

export function filterAccountViews(
	accounts: readonly AccountView[],
	filter: AccountFilter,
	query: string,
): AccountView[] {
	const normalized = normalizeEntityQuery(query);
	return accounts.filter(account => matchesAccountFilter(account, filter) && matchesAccountQuery(account, normalized));
}

export function accountStatusCounts(accounts: readonly AccountView[]): Record<AccountFilter, number> {
	let attention = 0;
	let settling = 0;
	let disputed = 0;
	let hubs = 0;
	for (const account of accounts) {
		if (account.settlement !== 'none') settling += 1;
		if (hasOpenDispute(account)) disputed += 1;
		if (matchesAccountFilter(account, 'attention')) attention += 1;
		if (account.isHub) hubs += 1;
	}
	return { all: accounts.length, attention, settling, disputed, hubs };
}
