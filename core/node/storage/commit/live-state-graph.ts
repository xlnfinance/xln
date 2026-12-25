/**
 * Plans the physical live-state graph without inventing a second Merkle tree.
 * Account manifests own their typed child roots; Book headers own page roots;
 * Entity manifests own bounded fields plus exact persistent collection roots.
 * Human-audit importance: 100/100 — these rows are the recovery checkpoint.
 */
import type { EntityState } from '../../../entity/types';
import {
  prepareAccountStorageDelete,
  prepareAccountStorageLayout,
  type PersistedAccountSnapshot,
} from '../schema/account-layout';
import {
  prepareEntityStorageDelete,
  prepareEntityStorageLayout,
  type PersistedEntitySnapshot,
} from '../schema/entity/layout';
import { liveKeyForRef } from '../schema/doc-refs';
import type {
  RuntimeDbLike,
  StorageDoc,
  StorageDocRef,
} from '../types';

export type PreparedLiveStateGraph = Readonly<{
  puts: readonly Readonly<{ key: Buffer; value: Buffer }>[];
  dels: readonly Buffer[];
  accountCachePuts: readonly (readonly [string, PersistedAccountSnapshot])[];
  accountCacheDels: readonly string[];
  entityCachePuts: readonly (readonly [string, PersistedEntitySnapshot])[];
  entityCacheDels: readonly string[];
}>;

const accountCacheKey = (entityId: string, counterpartyId: string): string =>
  `${entityId.trim().toLowerCase()}\u0000${counterpartyId.trim().toLowerCase()}`;

/**
 * One materialization writes exactly the direct typed rows selected by the
 * accumulated overlay. Book rows are planned by `prepareStorageBookGraphWrite`
 * because its header and Patricia pages must enter the same outer WAL batch.
 */
export const prepareLiveStateGraph = async (options: {
  db: RuntimeDbLike;
  puts: readonly StorageDoc[];
  entityStates: readonly EntityState[];
  dels: readonly StorageDocRef[];
  previousAccounts?: ReadonlyMap<string, PersistedAccountSnapshot>;
  previousEntities?: ReadonlyMap<string, PersistedEntitySnapshot>;
}): Promise<PreparedLiveStateGraph> => {
  const effectivePuts = new Map<string, StorageDoc>();
  for (const doc of options.puts) {
    effectivePuts.set(liveKeyForRef(doc).toString('hex'), doc);
  }
  const effectiveDels = new Map<string, StorageDocRef>();
  for (const ref of options.dels) {
    const key = liveKeyForRef(ref).toString('hex');
    effectivePuts.delete(key);
    effectiveDels.set(key, ref);
  }

  const puts: Array<{ key: Buffer; value: Buffer }> = [];
  const dels: Buffer[] = [];
  const accountCachePuts: Array<readonly [string, PersistedAccountSnapshot]> = [];
  const accountCacheDels: string[] = [];
  const entityCachePuts: Array<readonly [string, PersistedEntitySnapshot]> = [];
  const entityCacheDels: string[] = [];

  for (const state of options.entityStates) {
    const entityId = state.entityId.trim().toLowerCase();
    const layout = prepareEntityStorageLayout(
      entityId,
      liveKeyForRef({ family: 'entity', entityId }),
      state,
      options.previousEntities?.get(entityId),
    );
    puts.push(...layout.puts);
    dels.push(...layout.dels);
    entityCachePuts.push([entityId, layout.snapshot]);
  }

  for (const doc of effectivePuts.values()) {
    if (doc.family === 'book') continue;
    if (doc.family === 'entity') {
      throw new Error(`STORAGE_ENTITY_DOC_BLOB_FORBIDDEN:${doc.entityId}`);
    }
    const cacheKey = accountCacheKey(doc.entityId, doc.counterpartyId);
    const layout = prepareAccountStorageLayout(
      doc.entityId,
      doc.counterpartyId,
      liveKeyForRef(doc),
      doc.value,
      options.previousAccounts?.get(cacheKey),
    );
    puts.push(...layout.puts);
    dels.push(...layout.dels);
    accountCachePuts.push([cacheKey, layout.snapshot]);
  }

  for (const ref of effectiveDels.values()) {
    if (ref.family === 'book') continue;
    if (ref.family === 'entity') {
      entityCacheDels.push(ref.entityId.trim().toLowerCase());
      dels.push(...await prepareEntityStorageDelete(
        options.db,
        ref.entityId,
        liveKeyForRef(ref),
      ));
      continue;
    }
    const cacheKey = accountCacheKey(ref.entityId, ref.counterpartyId);
    accountCacheDels.push(cacheKey);
    dels.push(...await prepareAccountStorageDelete(
      options.db,
      ref.entityId,
      ref.counterpartyId,
      liveKeyForRef(ref),
    ));
  }

  return {
    puts,
    dels,
    accountCachePuts,
    accountCacheDels,
    entityCachePuts,
    entityCacheDels,
  };
};
