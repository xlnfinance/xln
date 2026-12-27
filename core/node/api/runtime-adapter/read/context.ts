import { isValidEntityId, toEntityId, toRuntimeId, type EntityId } from '../../../../protocol/identity';
import type { BookState } from '../../../../books/swap';
import type { AccountFrame } from '../../../../types/account';
import type { EntityReplica, EntityState } from '../../../../entity/types';
import type { RuntimeEntityMetricStats, RuntimeReplica } from '../../../../runtime/types';
import { DEFAULT_ACCOUNT_MERKLE_RADIX, DEFAULT_EPOCH_MAX_BYTES, DEFAULT_RETAIN_SNAPSHOTS, DEFAULT_SNAPSHOT_PERIOD_FRAMES, STORAGE_SCHEMA_VERSION } from '../../../storage/keys';
import { projectAccountDoc, projectEntityReplicaCoreView } from '../../../storage/read/projections';
import type {
  StorageAccountDoc,
  StorageEntityCoreDoc,
  RuntimeFrame,
  StorageHead,
} from '../../../storage/types';
import { compareAscii, sortedStringMapKeys, sortedStringMapStartIndex } from '../../../../support/collections/sorted-map-index';
import type { RuntimeActivityFilters } from '../../../storage/views/activity-types';
import type { Profile } from '../../../../entity/profile';
import { RuntimeAdapterError } from '../errors';
import type {
  MerkleExplorerNodeResponse,
  ReadMerkleExplorerOptions,
} from '../../../storage/read/merkle-explorer';
import type {
  RuntimeAdapterActivityPage,
  RuntimeAdapterEntitySummary,
  RuntimeAdapterFrameReceiptResponse,
  RuntimeAdapterPaymentRoutesResponse,
  RuntimeAdapterReadQuery,
  RuntimeAdapterSwapHistoryPage,
} from '../types';

// The read context every runtime-adapter projection shares: storage/live
// readers, query bounds, the best known head, entity summaries and the live or
// stored Entity view page a projection starts from.

export type RuntimeAdapterEntityCoreDoc = StorageEntityCoreDoc & {
  signerId?: string;
  isProposer?: boolean;
  /** View-only: this seat asks the other seats for missed frames and signs nothing yet (member-sync.ts). */
  asksOtherSeats?: boolean;
  /** View-only: the observers whose devices had the state of this one within the last day (board-seats.ts). */
  confirmedObservers?: string[];
  /**
   * View-only: the chain names a board without this signer. The company sends nothing more here, so the state of this
   * device never says it.
   */
  leftBoard?: boolean;
  /** View-only: full active Paybook size. The compact map is a tail sample. */
  paybookOpen?: number;
  /** View-only counters derived after WAL commit; never part of EntityState. */
  metrics?: RuntimeEntityMetricStats;
};

export type RuntimeAdapterEntityViewPage = {
  core: RuntimeAdapterEntityCoreDoc;
  accounts: RuntimeAdapterAccountPage;
  books: RuntimeAdapterBookPage;
};

export type RuntimeAdapterResolveContext = {
  env: RuntimeReplica;
  includeVerifiedHubSigner?: boolean;
  readHead?: () => Promise<StorageHead | null>;
  readMerkleNode?: (options: ReadMerkleExplorerOptions) => Promise<MerkleExplorerNodeResponse>;
  readFrame?: (height: number) => Promise<RuntimeFrame | null>;
  listCheckpoints?: () => Promise<number[]>;
  loadEntityState?: (entityId: string, height: number) => Promise<EntityState | null>;
  loadEntityAccountDoc?: (
    entityId: string,
    counterpartyId: string,
    height: number,
  ) => Promise<StorageAccountDoc | null>;
  loadEntityViewPage?: (
    entityId: string,
    height: number,
    query?: RuntimeAdapterReadQuery,
  ) => Promise<RuntimeAdapterEntityViewPage | null>;
  listEntityIdsAtHeight?: (height: number) => Promise<string[]>;
  loadEntityViewPages?: (
    entityIds: readonly string[],
    height: number,
    query?: RuntimeAdapterReadQuery,
  ) => Promise<Map<string, RuntimeAdapterEntityViewPage> | null>;
  readActivityPage?: (
    opts: RuntimeActivityFilters & {
      beforeHeight?: number | undefined;
      limit?: number | undefined;
      scanLimit?: number | undefined;
    },
  ) => Promise<RuntimeAdapterActivityPage>;
  readAccountSwapHistoryPage?: (
    entityId: string,
    counterpartyId: string,
    options: Readonly<{
      limit?: number;
      cursor?: Readonly<{ height: number; offerId: string }>;
    }>,
  ) => Promise<RuntimeAdapterSwapHistoryPage>;
  /** Certified Account frames, newest last. Point read: aggregate views omit them. */
  readAccountFrameHistory?: (entityId: string, counterpartyId: string, limit: number) => Promise<AccountFrame[]>;
  readFrameReceipts?: (query?: RuntimeAdapterReadQuery) => Promise<RuntimeAdapterFrameReceiptResponse>;
  findPaymentRoutes?: (query?: RuntimeAdapterReadQuery) => Promise<RuntimeAdapterPaymentRoutesResponse>;
};

export type RuntimeAdapterAccountPage = {
  items: StorageAccountDoc[];
  nextCursor: string | null;
  prevCursor?: string | null;
  firstCursor?: string | null;
  lastCursor?: string | null;
  pageIndex?: number;
  pageCount?: number;
  totalItems?: number;
  limit?: number;
  summary?: RuntimeAdapterAccountPageSummary;
};

export type NativeMapView<T> = T extends ReadonlyMap<infer K, infer V> ? Map<K, V> : never;

export type RuntimeAdapterBookPage = {
  items: Array<{ pairId: string; book: BookState }>;
  nextCursor: string | null;
  prevCursor?: string | null;
  firstCursor?: string | null;
  lastCursor?: string | null;
  pageIndex?: number;
  pageCount?: number;
  totalItems?: number;
  limit?: number;
};

type RuntimeAdapterVisibleDeltaSummary = {
  counterpartyId: string;
  tokenId: number;
  delta: string;
};

export type RuntimeAdapterAccountPageSummary = {
  totalItems: number | null;
  visibleItems: number;
  limit: number;
  pageIndex: number | null;
  pageCount: number | null;
  hasMore: boolean;
  sampleIds: string[];
  pageStateHashes: string[];
  visibleTopDeltas: RuntimeAdapterVisibleDeltaSummary[];
};

/** Untrusted selectors are caller errors; committed identities still fail-stop. */
export const readEntityIdParam = (
  value: unknown,
  code: 'E_BAD_QUERY' | 'E_BAD_PATH',
  field: string,
): EntityId | '' => {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string' || !isValidEntityId(value)) {
    throw new RuntimeAdapterError(code, `${field} must be 0x + 64 lowercase hex chars`);
  }
  return value;
};

export const readBoundedLimit = (rawValue: unknown, defaultValue: number): number => {
  const raw = Number(rawValue ?? defaultValue);
  if (!Number.isFinite(raw)) throw new RuntimeAdapterError('E_BAD_QUERY', 'limit must be finite');
  return Math.max(1, Math.min(500, Math.floor(raw)));
};

export const readAtHeight = (query?: RuntimeAdapterReadQuery): number | null => {
  if (query?.atHeight === undefined) return null;
  const raw = Number(query.atHeight);
  if (!Number.isFinite(raw) || raw < 1) throw new RuntimeAdapterError('E_BAD_QUERY', 'atHeight must be a positive integer');
  return Math.floor(raw);
};

export const withDefinedProp = <K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> =>
  value === undefined ? {} : ({ [key]: value } as Record<K, V>);

export const envHeight = (env: RuntimeReplica): number => Math.max(0, Math.floor(Number(env.state.height ?? 0)));

const latestHeadHeight = (head: StorageHead): number =>
  Math.max(0, Math.floor(Number(head.latestHeight ?? 0)));

const headMaterializedHeight = (head: StorageHead): number =>
  Math.max(0, Math.floor(Number(head.latestMaterializedHeight ?? head.latestSnapshotHeight ?? 0)));

const headSnapshotHeight = (head: StorageHead): number =>
  Math.max(0, Math.floor(Number(head.latestSnapshotHeight ?? 0)));

export const assertRequestedHeightAvailable = (
  requestedHeight: number,
  head: StorageHead,
  scope: string,
): void => {
  const latestHeight = latestHeadHeight(head);
  if (requestedHeight > latestHeight) {
    throw new RuntimeAdapterError(
      'E_NOT_FOUND',
      `${scope} height unavailable: requested=${requestedHeight} latest=${latestHeight}`,
    );
  }
};

export const findReplica = (env: RuntimeReplica, entityId: string): EntityReplica | null => {
  const normalized = toEntityId(entityId);
  for (const replica of env.state.eReplicas?.values?.() ?? []) {
    if (toEntityId(replica.entityId) === normalized) return replica;
  }
  return null;
};

const labelForState = (state: EntityState): string => {
  const name = String(state.profile?.name || '').trim();
  return name || state.entityId;
};

// Financial role is committed explicitly by the Entity profile. An orderbook
// is a capability, not authority to shorten the bilateral dispute window: a
// normal User may publish books without becoming a Hub.
export const isHubState = (state: EntityState): boolean => state.profile?.isHub === true;

export const jurisdictionSummary = (jurisdiction: unknown): RuntimeAdapterEntitySummary['jurisdiction'] | undefined => {
  if (!jurisdiction || typeof jurisdiction !== 'object') return undefined;
  const value = jurisdiction as {
    name?: unknown;
    address?: unknown;
    chainId?: unknown;
    depositoryAddress?: unknown;
    entityRegistryAddress?: unknown;
  };
  const name = String(value.name ?? '').trim();
  const address = String(value.address ?? '').trim();
  const chainId = value.chainId as number | string | undefined;
  const depositoryAddress = String(value.depositoryAddress ?? '').trim();
  const entityRegistryAddress = String(value.entityRegistryAddress ?? '').trim();
  if (!name && !address && chainId === undefined && !depositoryAddress && !entityRegistryAddress) return undefined;
  return {
    ...(name ? { name } : {}),
    ...(address ? { address } : {}),
    ...(chainId !== undefined ? { chainId } : {}),
    ...(depositoryAddress ? { depositoryAddress } : {}),
    ...(entityRegistryAddress ? { entityRegistryAddress } : {}),
  };
};

const summaryFromProfile = (
  profile: Profile,
  defaultHeight: number,
): RuntimeAdapterEntitySummary | null => {
  const entityId = toEntityId(profile.entityId);
  if (!entityId) return null;
  const profileName = String(profile.name || profile.metadata?.hubName || '').trim();
  const jurisdiction = jurisdictionSummary(profile.metadata?.jurisdiction);
  const runtimeId = (profile.runtimeId ? toRuntimeId(profile.runtimeId) : '');
  return {
    entityId,
    ...(runtimeId ? { runtimeId } : {}),
    label: profileName || entityId,
    height: Math.max(0, Math.floor(Number(profile.lastUpdated || defaultHeight || 0))),
    isHub: profile.metadata?.isHub === true,
    ...withDefinedProp('swapTakerFeeBps', profile.metadata?.swapTakerFeeBps),
    ...(jurisdiction ? { jurisdiction } : {}),
  };
};

const mergeEntitySummaries = (
  summaries: RuntimeAdapterEntitySummary[],
  additions: RuntimeAdapterEntitySummary[],
): RuntimeAdapterEntitySummary[] => {
  const byEntityId = new Map<string, RuntimeAdapterEntitySummary>();
  const mergeSummary = (
    existing: RuntimeAdapterEntitySummary | undefined,
    summary: RuntimeAdapterEntitySummary,
    entityId: string,
  ): RuntimeAdapterEntitySummary => {
    const merged: RuntimeAdapterEntitySummary = {
      ...(existing ?? {}),
      ...summary,
      entityId,
    };
    if (!summary.jurisdiction && existing?.jurisdiction) merged.jurisdiction = existing.jurisdiction;
    if ((!summary.label || summary.label === entityId) && existing?.label) merged.label = existing.label;
    // The primary summary is committed local state and must win even when its
    // role is `false`. Letting a live gossip advertisement OR-in `true` would
    // let a committed User pass for a Hub when an Account opens.
    if (typeof summary.isHub === 'boolean') merged.isHub = summary.isHub;
    else if (typeof existing?.isHub === 'boolean') merged.isHub = existing.isHub;
    return merged;
  };
  for (const summary of additions) {
    const entityId = toEntityId(summary.entityId);
    if (!entityId) continue;
    byEntityId.set(entityId, { ...summary, entityId });
  }
  for (const summary of summaries) {
    const entityId = toEntityId(summary.entityId);
    if (!entityId) continue;
    byEntityId.set(entityId, mergeSummary(byEntityId.get(entityId), summary, entityId));
  }
  return Array.from(byEntityId.values()).sort((left, right) => compareAscii(left.entityId, right.entityId));
};

const listLiveGossipProfileSummaries = (ctx: RuntimeAdapterResolveContext): RuntimeAdapterEntitySummary[] => {
  const profiles = ctx.env.gossip?.getProfiles?.() ?? [];
  const height = envHeight(ctx.env);
  const summaries: RuntimeAdapterEntitySummary[] = [];
  for (const profile of profiles) {
    const summary = summaryFromProfile(profile, height);
    if (summary) summaries.push(summary);
  }
  return summaries;
};

const headFromEnv = (env: RuntimeReplica): StorageHead => {
  const storage = env.runtimeConfig?.storage;
  const height = envHeight(env);
  return {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    latestHeight: height,
    latestMaterializedHeight: height,
    latestSnapshotHeight: 0,
    snapshotPeriodFrames: Math.max(
      1,
      Number(storage?.snapshotPeriodFrames ?? DEFAULT_SNAPSHOT_PERIOD_FRAMES),
    ),
    retainSnapshots: Math.max(1, Number(storage?.retainSnapshots ?? DEFAULT_RETAIN_SNAPSHOTS)),
    epochMaxBytes: Math.max(1, Number(storage?.epochMaxBytes ?? DEFAULT_EPOCH_MAX_BYTES)),
    accountMerkleRadix: storage?.accountMerkleRadix === 256 ? 256 : DEFAULT_ACCOUNT_MERKLE_RADIX,
    epochReplayBytes: 0,
    retainedWalBytes: 0,
  };
};

export const readBestHead = async (ctx: RuntimeAdapterResolveContext): Promise<StorageHead> => {
  const inMemoryHead = headFromEnv(ctx.env);
  if (!ctx.readHead) return inMemoryHead;
  const stored = await ctx.readHead();
  if (!stored) return inMemoryHead;
  const liveHeight = envHeight(ctx.env);
  if (latestHeadHeight(stored) >= liveHeight) return stored;
  const latestHeight = Math.max(liveHeight, latestHeadHeight(stored));
  return {
    ...stored,
    latestHeight,
    latestMaterializedHeight: Math.min(latestHeight, Math.max(headMaterializedHeight(stored), headMaterializedHeight(inMemoryHead))),
    latestSnapshotHeight: Math.min(latestHeight, Math.max(headSnapshotHeight(stored), headSnapshotHeight(inMemoryHead))),
    retainedWalBytes: Math.max(
      0,
      Math.floor(Number(stored.retainedWalBytes ?? inMemoryHead.retainedWalBytes ?? 0)),
    ),
  };
};

const countVotesWanted = ({ signerId, state }: EntityReplica): number => {
  const seat = signerId.toLowerCase();
  if (!state.config?.validators.some(validator => validator.toLowerCase() === seat)) return 0;
  let wanted = 0;
  for (const { refused, votes } of state.proposals.values()) if (refused === undefined && !votes.has(seat)) wanted += 1;
  return wanted;
};

export const listLiveEntitySummaries = (
  ctx: RuntimeAdapterResolveContext,
): RuntimeAdapterEntitySummary[] => {
  const liveReplicas = Array.from(ctx.env.state.eReplicas?.values?.() ?? [])
    .map((replica) => {
      const isHub = isHubState(replica.state);
      const jurisdiction = jurisdictionSummary(replica.state.config?.jurisdiction);
      const runtimeId = (ctx.env.runtimeId ? toRuntimeId(ctx.env.runtimeId) : '');
      return {
        entityId: toEntityId(replica.entityId),
        ...(runtimeId ? { runtimeId } : {}),
        ...withDefinedProp('signerId', replica.signerId),
        label: labelForState(replica.state),
        height: Math.max(0, Math.floor(Number(replica.state.height ?? 0))),
        isHub,
        ...withDefinedProp('swapTakerFeeBps', replica.state.hubRebalanceConfig?.swapTakerFeeBps),
        ...withDefinedProp('votesWanted', countVotesWanted(replica) || undefined),
        ...(jurisdiction ? { jurisdiction } : {}),
      };
    });
  return mergeEntitySummaries(liveReplicas, listLiveGossipProfileSummaries(ctx));
};

export const listEntitySummaries = async (
  ctx: RuntimeAdapterResolveContext,
  query?: RuntimeAdapterReadQuery,
  options: { allowPartial?: boolean; forceStorageAtHeight?: boolean } = {},
): Promise<RuntimeAdapterEntitySummary[]> => {
  const height = readAtHeight(query);
  const useStorage = height !== null
    && (options.forceStorageAtHeight === true || height !== envHeight(ctx.env));
  if (useStorage) {
    if (ctx.readHead) {
      const head = await ctx.readHead();
      if (!head) throw new RuntimeAdapterError('E_NOT_FOUND', `storage head not found at height ${height}`);
      assertRequestedHeightAvailable(height, head, 'entity summary');
    }
    if (!ctx.listEntityIdsAtHeight) {
      throw new RuntimeAdapterError('E_INTERNAL', 'storage entity listing is required for historical reads');
    }
    const ids = await ctx.listEntityIdsAtHeight(height);
    const summaries: RuntimeAdapterEntitySummary[] = [];
    const requestedEntityId = readEntityIdParam(query?.entityId, 'E_BAD_QUERY', 'entityId');
    const ctxRuntimeId = (ctx.env.runtimeId ? toRuntimeId(ctx.env.runtimeId) : '');
    for (const id of ids) {
      const normalizedId = toEntityId(id);
      const loadedView = ctx.loadEntityViewPage
        ? await ctx.loadEntityViewPage(id, height, { limit: 1, accountsLimit: 1, booksLimit: 1 })
        : null;
      const loaded = !loadedView && ctx.loadEntityState ? await ctx.loadEntityState(id, height) : null;
      if (!loadedView && !loaded) {
        if (options.allowPartial && (!requestedEntityId || normalizedId !== requestedEntityId)) continue;
        throw new RuntimeAdapterError('E_NOT_FOUND', `entity summary not found at height ${height}: ${normalizedId}`);
      }
      const profileName = loadedView ? String(loadedView.core.profile?.name || '').trim() : '';
      const isHub = loadedView
        ? loadedView.core.profile?.isHub === true
        : loaded ? isHubState(loaded) : false;
      const jurisdiction = jurisdictionSummary(loadedView?.core.config?.jurisdiction ?? loaded?.config?.jurisdiction);
      summaries.push({
        entityId: normalizedId,
        ...(ctxRuntimeId ? { runtimeId: ctxRuntimeId } : {}),
        ...withDefinedProp('signerId', loadedView?.core.signerId),
        label: profileName || (loaded ? labelForState(loaded) : normalizedId),
        height: loadedView?.core.height ?? loaded?.height ?? height,
        isHub,
        ...withDefinedProp('swapTakerFeeBps', loaded?.hubRebalanceConfig?.swapTakerFeeBps ?? loadedView?.core.hubRebalanceConfig?.swapTakerFeeBps),
        ...(jurisdiction ? { jurisdiction } : {}),
      });
    }
    if (summaries.length === 0 && ids.length > 0) {
      throw new RuntimeAdapterError('E_NOT_FOUND', `entity summary not found at height ${height}`);
    }
    return summaries.sort((left, right) => compareAscii(left.entityId, right.entityId));
  }

  return listLiveEntitySummaries(ctx);
};

const readPageIndex = (rawValue: unknown): number => {
  if (rawValue === undefined || rawValue === null || rawValue === '') return -1;
  const raw = Number(rawValue);
  if (!Number.isFinite(raw) || raw < 0) throw new RuntimeAdapterError('E_BAD_QUERY', 'page index must be a non-negative integer');
  return Math.floor(raw);
};

const buildPageMeta = (
  keys: readonly string[],
  start: number,
  limit: number,
  visibleKeys: readonly string[],
): Omit<RuntimeAdapterAccountPage, 'items'> => {
  const safeLimit = Math.max(1, limit);
  return {
    nextCursor: start + safeLimit < keys.length ? visibleKeys[visibleKeys.length - 1] ?? null : null,
    prevCursor: start > 0 ? keys[Math.max(0, start - safeLimit)] ?? null : null,
    firstCursor: visibleKeys[0] ?? null,
    lastCursor: visibleKeys[visibleKeys.length - 1] ?? null,
    pageIndex: Math.floor(start / safeLimit),
    pageCount: Math.ceil(keys.length / safeLimit),
    totalItems: keys.length,
    limit: safeLimit,
  };
};

export const emptyPageMeta = (limit: number): Omit<RuntimeAdapterAccountPage, 'items'> => ({
  nextCursor: null,
  prevCursor: null,
  firstCursor: null,
  lastCursor: null,
  pageIndex: 0,
  pageCount: 0,
  totalItems: 0,
  limit,
});

const singleAccountPage = (
  accountId: string,
  account: StorageAccountDoc | null,
  limit: number,
): RuntimeAdapterAccountPage => account
  ? {
      items: [account],
      nextCursor: null,
      prevCursor: null,
      firstCursor: accountId,
      lastCursor: accountId,
      pageIndex: 0,
      pageCount: 1,
      totalItems: 1,
      limit,
    }
  : { items: [], ...emptyPageMeta(limit) };

const projectLiveAccountsPage = (
  state: EntityState,
  query?: RuntimeAdapterReadQuery,
): RuntimeAdapterAccountPage => {
  const limit = readBoundedLimit(query?.accountsLimit ?? query?.limit, 10);
  const accountId = readEntityIdParam(query?.accountId, 'E_BAD_QUERY', 'accountId');
  if (accountId) {
    const account = state.accounts.get(accountId);
    return singleAccountPage(
      accountId,
      account ? projectAccountDoc(account) : null,
      limit,
    );
  }
  const cursor = readEntityIdParam(query?.accountsCursor ?? query?.cursor, 'E_BAD_QUERY', 'accounts cursor');
  const pageIndex = readPageIndex(query?.accountsPage);
  const orderedKeys = sortedStringMapKeys(state.accounts);
  const keys = query?.sortDir === 'desc' ? [...orderedKeys].reverse() : orderedKeys;
  const start = sortedStringMapStartIndex(keys, cursor, pageIndex, limit);
  const visibleKeys = keys.slice(start, start + limit);
  return {
    items: visibleKeys.map((id) => {
      const account = state.accounts.get(id);
      if (!account) throw new RuntimeAdapterError('E_INTERNAL', `live account index is stale: ${id}`);
      return projectAccountDoc(account);
    }),
    ...buildPageMeta(keys, start, limit, visibleKeys),
  };
};

const projectLiveBooksPage = (
  state: EntityState,
  query?: RuntimeAdapterReadQuery,
): RuntimeAdapterBookPage => {
  const limit = readBoundedLimit(query?.booksLimit ?? query?.limit, 10);
  const cursor = String(query?.booksCursor ?? query?.cursor ?? '').trim();
  const books = state.orderbookExt?.books;
  if (!books) {
    return { items: [], ...emptyPageMeta(limit) };
  }
  const pairId = String(query?.pairId ?? '').trim();
  if (pairId) {
    const book = books.get(pairId);
    return book
      ? {
          items: [{ pairId, book }],
          nextCursor: null,
          prevCursor: null,
          firstCursor: pairId,
          lastCursor: pairId,
          pageIndex: 0,
          pageCount: 1,
          totalItems: 1,
          limit,
        }
      : { items: [], ...emptyPageMeta(limit) };
  }
  const pageIndex = readPageIndex(query?.booksPage);
  const orderedKeys = sortedStringMapKeys(books as Map<string, unknown>);
  const keys = query?.sortDir === 'desc' ? [...orderedKeys].reverse() : orderedKeys;
  const start = sortedStringMapStartIndex(keys, cursor, pageIndex, limit);
  const visibleKeys = keys.slice(start, start + limit);
  return {
    items: visibleKeys.map((pairId) => {
      const book = books.get(pairId);
      if (!book) throw new RuntimeAdapterError('E_INTERNAL', `live book index is stale: ${pairId}`);
      return { pairId, book };
    }),
    ...buildPageMeta(keys, start, limit, visibleKeys),
  };
};

export const projectLiveEntityViewPage = (
  ctx: RuntimeAdapterResolveContext,
  entityId: string,
  query?: RuntimeAdapterReadQuery,
): {
  core: RuntimeAdapterEntityCoreDoc;
  accounts: RuntimeAdapterAccountPage;
  books: RuntimeAdapterBookPage;
} => {
  const replica = findReplica(ctx.env, entityId);
  if (!replica) throw new RuntimeAdapterError('E_NOT_FOUND', `entity not found: ${toEntityId(entityId)}`);
  return {
    core: projectEntityReplicaCoreView(replica.state, replica),
    accounts: projectLiveAccountsPage(replica.state, query),
    books: projectLiveBooksPage(replica.state, query),
  };
};

const loadRequiredEntityViewPage = async (
  ctx: RuntimeAdapterResolveContext,
  entityId: string,
  height: number,
  query?: RuntimeAdapterReadQuery,
): Promise<{
  core: RuntimeAdapterEntityCoreDoc;
  accounts: RuntimeAdapterAccountPage;
  books: RuntimeAdapterBookPage;
}> => {
  if (!ctx.loadEntityViewPage) {
    throw new RuntimeAdapterError('E_INTERNAL', 'storage view page loader is required for paged entity reads');
  }
  const stored = await ctx.loadEntityViewPage(entityId, height, query);
  if (!stored) throw new RuntimeAdapterError('E_NOT_FOUND', `entity view not found at height ${height}: ${toEntityId(entityId)}`);
  return stored;
};

export const loadViewPageForHeight = async (
  ctx: RuntimeAdapterResolveContext,
  entityId: string,
  height: number,
  isCurrentHeight: boolean,
  query?: RuntimeAdapterReadQuery,
): Promise<{
  core: RuntimeAdapterEntityCoreDoc;
  accounts: RuntimeAdapterAccountPage;
  books: RuntimeAdapterBookPage;
}> => {
  // Both live and persisted page readers receive the same validated selectors.
  readEntityIdParam(query?.accountId, 'E_BAD_QUERY', 'accountId');
  readEntityIdParam(query?.accountsCursor ?? query?.cursor, 'E_BAD_QUERY', 'accounts cursor');
  if (isCurrentHeight) return projectLiveEntityViewPage(ctx, entityId, query);
  return await loadRequiredEntityViewPage(ctx, entityId, height, query);
};
