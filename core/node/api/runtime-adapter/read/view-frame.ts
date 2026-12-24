import { toEntityId } from '../../../../protocol/identity';
import { evaluateAccountCreditorPolicy } from '../../../../account/credit-policy';
import { getConfirmedObservers, mayReceive, waitsForFirstState } from '../../../../entity/consensus/authority/board-seats';
import { getMemberSyncDueAt } from '../../../../entity/consensus/authority/member-sync';
import type { EntityReplica } from '../../../../entity/types';

import type { StorageHead } from '../../../storage/types';
import { compareAscii } from '../../../../support/collections/sorted-map-index';
import { RuntimeAdapterError } from '../errors';
import type { RuntimeAdapterEntitySummary, RuntimeAdapterReadQuery } from '../types';
import {
  assertRequestedHeightAvailable,
  envHeight,
  findReplica,
  isHubState,
  jurisdictionSummary,
  listEntitySummaries,
  loadViewPageForHeight,
  readAtHeight,
  readBestHead,
  readBoundedLimit,
  readEntityIdParam,
  type RuntimeAdapterResolveContext,
} from './context';
import {
  compactViewPageForRemote,
  type RuntimeAdapterAccountViewPage,
  type RuntimeAdapterPortableBookPage,
  type RuntimeAdapterEntityCoreView,
} from './compact-view';

// The view-frame projection (entity list plus one active Entity page) at the
// live or a stored height, and the history batch of view-frames over heights.

type RuntimeAdapterViewEntityFrame = {
  summary: RuntimeAdapterEntitySummary;
  core: RuntimeAdapterEntityCoreView;
  accounts: RuntimeAdapterAccountViewPage;
  books: RuntimeAdapterPortableBookPage;
};

export type RuntimeAdapterViewFrame = {
  head: StorageHead;
  height: number;
  entities: RuntimeAdapterEntitySummary[];
  activeEntityId: string | null;
  activeEntity: RuntimeAdapterViewEntityFrame | null;
};

export type RuntimeAdapterHistoryFrameBatch = {
  requestedHeights: number[];
  frames: RuntimeAdapterViewFrame[];
  unavailable: Array<{
    height: number;
    code: string;
    message: string;
  }>;
};

const readHeightBatch = (query?: RuntimeAdapterReadQuery): number[] => {
  const raw = query?.heights;
  const values = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',').map((part) => part.trim()).filter(Boolean)
      : [];
  if (values.length === 0) throw new RuntimeAdapterError('E_BAD_QUERY', 'heights must contain at least one height');
  if (values.length > 128) throw new RuntimeAdapterError('E_BAD_QUERY', 'heights batch is capped at 128');
  const heights: number[] = [];
  const seen = new Set<number>();
  for (const value of values) {
    const height = Number(value);
    if (!Number.isFinite(height) || height < 1 || !Number.isInteger(height)) {
      throw new RuntimeAdapterError('E_BAD_QUERY', 'heights must be positive integers');
    }
    if (seen.has(height)) continue;
    seen.add(height);
    heights.push(height);
  }
  return heights;
};

const scoreDefaultLiveEntity = (replica: EntityReplica): number => {
  const accountCount = Math.max(0, Math.floor(Number(replica.state?.accounts?.size ?? 0)));
  const bookCount = Math.max(0, Math.floor(Number(replica.state?.orderbookExt?.books?.size ?? 0)));
  const hubScore = isHubState(replica.state) ? 1 : 0;
  const height = Math.max(0, Math.floor(Number(replica.state?.height ?? 0)));
  return accountCount * 1_000_000 + bookCount * 1_000 + hubScore * 100 + Math.min(height, 99);
};

const chooseDefaultActiveEntityId = (
  ctx: RuntimeAdapterResolveContext,
  entities: RuntimeAdapterEntitySummary[],
): string | null => {
  if (entities.length === 0) return null;

  const available = new Set(entities.map((entity) => toEntityId(entity.entityId)).filter(Boolean));
  let best: { entityId: string; score: number } | null = null;
  for (const replica of ctx.env.state.eReplicas?.values?.() ?? []) {
    const entityId = toEntityId(replica.entityId);
    if (!entityId || !available.has(entityId)) continue;
    const score = scoreDefaultLiveEntity(replica);
    if (
      !best ||
      score > best.score ||
      (score === best.score && compareAscii(entityId, best.entityId) < 0)
    ) {
      best = { entityId, score };
    }
  }
  return best?.entityId ?? entities[0]?.entityId ?? null;
};

export const projectViewFrame = async (
  ctx: RuntimeAdapterResolveContext,
  query?: RuntimeAdapterReadQuery,
): Promise<RuntimeAdapterViewFrame> => {
  const requestedHeight = readAtHeight(query);
  const currentEnvHeight = envHeight(ctx.env);
  const isCurrentHeight = requestedHeight === null || requestedHeight === currentEnvHeight;
  let head: Awaited<ReturnType<typeof readBestHead>>;
  if (isCurrentHeight) {
    head = await readBestHead(ctx);
  } else {
    if (!ctx.readHead || requestedHeight === null) {
      throw new RuntimeAdapterError('E_INTERNAL', 'storage head reader is required for historical reads');
    }
    const persistedHead = await ctx.readHead();
    if (!persistedHead) {
      throw new RuntimeAdapterError('E_NOT_FOUND', `storage head not found at height ${requestedHeight}`);
    }
    assertRequestedHeightAvailable(requestedHeight, persistedHead, 'view-frame');
    head = persistedHead;
  }
  const height = requestedHeight ?? currentEnvHeight;
  const heightQuery = requestedHeight !== null && height > 0 ? { ...query, atHeight: height } : query;
  const requestedEntityId = readEntityIdParam(query?.entityId, 'E_BAD_QUERY', 'entityId');
  const entities = await listEntitySummaries(ctx, heightQuery, {
    allowPartial: !isCurrentHeight || Boolean(requestedEntityId),
  });
  const activeEntityId = requestedEntityId || chooseDefaultActiveEntityId(ctx, entities);
  if (!activeEntityId) {
    return { head, height, entities, activeEntityId: null, activeEntity: null };
  }

  const accountQuery: RuntimeAdapterReadQuery = {
    ...heightQuery,
    limit: readBoundedLimit(query?.accountsLimit, query?.limit ?? 10),
  };
  const accountsCursor = query?.accountsCursor ?? query?.cursor;
  if (accountsCursor) accountQuery.cursor = accountsCursor;
  const bookQuery: RuntimeAdapterReadQuery = {
    ...heightQuery,
    limit: readBoundedLimit(query?.booksLimit, query?.limit ?? 10),
  };
  if (query?.booksCursor) bookQuery.cursor = query.booksCursor;

  const storedQuery: RuntimeAdapterReadQuery = {
    ...heightQuery,
  };
  if (accountQuery.limit !== undefined) {
    storedQuery.limit = accountQuery.limit;
    storedQuery.accountsLimit = accountQuery.limit;
  }
  if (accountQuery.cursor) storedQuery.accountsCursor = accountQuery.cursor;
  if (query?.accountId) storedQuery.accountId = query.accountId;
  if (query?.accountsPage !== undefined) storedQuery.accountsPage = query.accountsPage;
  if (bookQuery.limit !== undefined) storedQuery.booksLimit = bookQuery.limit;
  if (bookQuery.cursor) storedQuery.booksCursor = bookQuery.cursor;
  if (query?.booksPage !== undefined) storedQuery.booksPage = query.booksPage;
  const stored = await loadViewPageForHeight(ctx, activeEntityId, height, isCurrentHeight, storedQuery);
  const liveReplica = isCurrentHeight ? findReplica(ctx.env, activeEntityId) : undefined;
  // A seat that lost its place on the board is held too, but it asks nobody any more.
  const asksOtherSeats = liveReplica != null && getMemberSyncDueAt(ctx.env, liveReplica) !== null;
  const confirmedObservers = liveReplica ? getConfirmedObservers(liveReplica, ctx.env.state.timestamp) : [];
  const leftBoard = liveReplica != null && !waitsForFirstState(liveReplica) && !mayReceive(ctx.env, liveReplica, liveReplica.signerId);
  const compactStored = compactViewPageForRemote(
    activeEntityId,
    stored,
    {},
    liveReplica ? (counterpartyId) => evaluateAccountCreditorPolicy(liveReplica.state, counterpartyId) : undefined,
  );
  const storedJurisdiction = jurisdictionSummary(compactStored.core.config?.jurisdiction);
  const summary = entities.find((entity) => toEntityId(entity.entityId) === activeEntityId) ?? {
    entityId: activeEntityId,
    label: String(compactStored.core.profile?.name || '').trim() || activeEntityId,
    height: Math.max(0, Math.floor(Number(compactStored.core.height ?? height))),
    ...(compactStored.core.profile?.isHub === true ? { isHub: true } : {}),
    ...(storedJurisdiction ? { jurisdiction: storedJurisdiction } : {}),
  };

  return {
    head,
    height,
    entities,
    activeEntityId,
    activeEntity: {
      summary,
      core: {
        ...compactStored.core,
        ...(asksOtherSeats ? { asksOtherSeats } : {}),
        ...(confirmedObservers.length > 0 ? { confirmedObservers } : {}),
        ...(leftBoard ? { leftBoard } : {}),
      },
      accounts: compactStored.accounts,
      books: compactStored.books,
    },
  };
};

export const projectHistoryFrameBatch = async (
  ctx: RuntimeAdapterResolveContext,
  query?: RuntimeAdapterReadQuery,
): Promise<RuntimeAdapterHistoryFrameBatch> => {
  const requestedHeights = readHeightBatch(query);
  const frames: RuntimeAdapterViewFrame[] = [];
  const unavailable: RuntimeAdapterHistoryFrameBatch['unavailable'] = [];
  const baseQuery: RuntimeAdapterReadQuery = { ...(query ?? {}) };
  delete baseQuery.heights;
  for (const height of requestedHeights) {
    try {
      frames.push(await projectViewFrame(ctx, { ...baseQuery, atHeight: height }));
    } catch (error) {
      // Storage reports an unretained height as null, which the projection
      // types as E_NOT_FOUND. Any other failure is real and propagates; text
      // matching used to turn unrelated storage errors into "unavailable".
      if (error instanceof RuntimeAdapterError && error.code === 'E_NOT_FOUND') {
        unavailable.push({ height, code: error.code, message: error.message });
        continue;
      }
      throw error;
    }
  }

  return { requestedHeights, frames, unavailable };
};
