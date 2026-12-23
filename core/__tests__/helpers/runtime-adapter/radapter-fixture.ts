import type { BookState } from '../../../books/swap';
import { DEFAULT_SPREAD_DISTRIBUTION } from '../../../books/swap/types';
import type { OrderbookExtState } from '../../../books/swap/types';
import {
  decodeRuntimeAdapterBrowserMessage,
  decodeRuntimeAdapterMessage,
} from '../../../node/api/runtime-adapter/codec';
import { projectAccountDoc, projectEntityReplicaCoreView } from '../../../node/storage/read/projections';
import type { RuntimeReplica } from '../../../runtime/types';

/** Identities, codec and paged view loader that the adapter suites read through. */
export const entityId = `0x${'aa'.repeat(32)}`;

export const counterpartyId = `0x${'bb'.repeat(32)}`;

export const adapterAuthChallenge = `0x${'41'.repeat(32)}`;

export const decodeTestRuntimeAdapterMessage = <T>(raw: unknown): T =>
  (typeof raw === 'string'
    ? decodeRuntimeAdapterBrowserMessage(raw)
    : decodeRuntimeAdapterMessage(raw)) as unknown as T;

export const makeOrderbookExt = (books: Map<string, BookState>): OrderbookExtState => ({
  books,
  orderPairs: new Map(),
  pairDimensions: new Map(),
  referrals: new Map(),
  hubProfile: {
    entityId,
    name: 'Adapter Test Hub',
    spreadDistribution: DEFAULT_SPREAD_DISTRIBUTION,
    referenceTokenId: 1,
    minTradeSize: 0n,
    supportedPairs: Array.from(books.keys()),
  },
});

const compareAscii = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

const readTestPageLimit = (raw: unknown, defaultValue = 10): number => {
  const numeric = Number(raw ?? defaultValue);
  return Math.max(1, Math.min(500, Number.isFinite(numeric) ? Math.floor(numeric) : defaultValue));
};

export const makeTestViewPageLoader =
  (env: RuntimeReplica) =>
  async (
    requestedEntityId: string,
    height: number,
    query?: {
      limit?: number;
      cursor?: string;
      accountsLimit?: number;
      accountsCursor?: string;
      booksLimit?: number;
      booksCursor?: string;
      sortDir?: 'asc' | 'desc';
    },
  ) => {
    const normalizedEntityId = String(requestedEntityId).toLowerCase();
    const replica = Array.from(env.state.eReplicas.values()).find(
      item => String(item.entityId).toLowerCase() === normalizedEntityId,
    );
    if (!replica || height !== env.state.height) return null;
    const accountLimit = readTestPageLimit(query?.accountsLimit ?? query?.limit, 10);
    const accountCursor = String(query?.accountsCursor ?? query?.cursor ?? '').toLowerCase();
    const accountDirection = query?.sortDir === 'desc' ? 'desc' : 'asc';
    const accountIds = Array.from(replica.state.accounts.keys())
      .map(id => String(id).toLowerCase())
      .sort((left, right) => (accountDirection === 'desc' ? compareAscii(right, left) : compareAscii(left, right)))
      .filter(id => !accountCursor || (accountDirection === 'desc' ? id < accountCursor : id > accountCursor));
    const visibleAccountIds = accountIds.slice(0, accountLimit);
    const bookLimit = readTestPageLimit(query?.booksLimit ?? query?.limit, 10);
    const bookCursor = String(query?.booksCursor ?? '').trim();
    const bookPairs = Array.from(replica.state.orderbookExt?.books?.entries?.() ?? [])
      .map(([pairId, book]) => [String(pairId), book] as [string, BookState])
      .sort((left, right) => compareAscii(left[0], right[0]));
    const bookOffset = bookCursor ? Math.max(0, bookPairs.findIndex(([pairId]) => pairId === bookCursor) + 1) : 0;
    const visibleBooks = bookPairs.slice(bookOffset, bookOffset + bookLimit);
    return {
      core: projectEntityReplicaCoreView(replica.state, replica),
      accounts: {
        items: visibleAccountIds.map(id => {
          const account = replica.state.accounts.get(id);
          if (!account) throw new Error(`TEST_ACCOUNT_MISSING: ${id}`);
          return projectAccountDoc(account);
        }),
        nextCursor: accountIds.length > accountLimit ? (visibleAccountIds[visibleAccountIds.length - 1] ?? null) : null,
      },
      books: {
        items: visibleBooks.map(([pairId, book]) => ({ pairId, book })),
        nextCursor:
          bookOffset + bookLimit < bookPairs.length ? (visibleBooks[visibleBooks.length - 1]?.[0] ?? null) : null,
      },
    };
  };
