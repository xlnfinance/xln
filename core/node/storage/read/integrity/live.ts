/**
 * Verifies the disposable live projection directly from its typed graphs.
 * Account manifests and Book headers commit their Patricia child roots; every
 * graph row must belong to one declared owner. No second document Merkle exists.
 * Key checks: typed graph ownership, branch roots, leaves, and static references.
 * Human-audit importance: 100/100 — corrupt recovery bytes must fail closed.
 */
import { iterateKeys } from '../../database/level';
import {
  KEY_LIVE_ACCOUNT_BRANCH,
  KEY_LIVE_ACCOUNT_FIELD,
  KEY_LIVE_ACCOUNT_LEAF,
  KEY_LIVE_ENTITY,
  KEY_LIVE_ENTITY_BRANCH,
  KEY_LIVE_ENTITY_FIELD,
  KEY_LIVE_ENTITY_LEAF,
  KEY_LIVE_BOOK_BRANCH,
  KEY_LIVE_BOOK_LEAF,
  decodeEntityId,
  keyLiveAccount,
  keyLiveAccountPrefix,
  keyLiveBook,
  keyLiveBookPrefix,
  keyLiveEntity,
  parseLiveAccountKey,
  parseLiveBookKey,
} from '../../keys';
import { readAccountStorageLayout } from '../../schema/account-layout';
import { readEntityStorageLayout } from '../../schema/entity/layout';
import {
  assertStorageAccountDocBinding,
  assertStorageEntityDocBinding,
} from '../../schema/authoritative-schema';
import type { RuntimeDbLike } from '../../types';
import { readStorageBookGraph } from '../book-graph';
import { accountDeclaredRows, entityDeclaredRows, graphRowOwner } from './snapshot-graph';

const LIVE_ROOTS = { entity: keyLiveEntity, account: keyLiveAccount, book: keyLiveBook };

/** The families of child rows, each with the name its owner error carries. */
const LIVE_GRAPH_ROWS = [
  [KEY_LIVE_ACCOUNT_BRANCH, 'ACCOUNT_GRAPH'],
  [KEY_LIVE_ACCOUNT_LEAF, 'ACCOUNT_GRAPH'],
  [KEY_LIVE_ENTITY_BRANCH, 'ENTITY_GRAPH'],
  [KEY_LIVE_ENTITY_LEAF, 'ENTITY_GRAPH'],
  [KEY_LIVE_ENTITY_FIELD, 'ENTITY_FIELD'],
  [KEY_LIVE_ACCOUNT_FIELD, 'ACCOUNT_FIELD'],
  [KEY_LIVE_BOOK_BRANCH, 'BOOK_GRAPH'],
  [KEY_LIVE_BOOK_LEAF, 'BOOK_GRAPH'],
] as const;

/** Verify all roots first, then reject every graph row without a typed root. */
export const verifyLiveStorageIntegrity = async (db: RuntimeDbLike): Promise<void> => {
  const owners = new Map<string, ReturnType<typeof entityDeclaredRows>>();
  for await (const key of iterateKeys(db, { prefix: Buffer.from([KEY_LIVE_ENTITY]) })) {
    if (key.length !== 33) throw new Error(`STORAGE_LIVE_ENTITY_KEY_INVALID:${key.toString('hex')}`);
    const entityId = decodeEntityId(key.subarray(1));
    const stored = await readEntityStorageLayout(db, entityId, key);
    if (!stored) throw new Error(`STORAGE_LIVE_ENTITY_MISSING:${key.toString('hex')}`);
    assertStorageEntityDocBinding(stored.doc, entityId, 'startup-integrity');
    owners.set(key.toString('hex'), entityDeclaredRows(stored.rootValue));
  }

  for await (const key of iterateKeys(db, { prefix: keyLiveAccountPrefix() })) {
    const { entityId, counterpartyId } = parseLiveAccountKey(key);
    const stored = await readAccountStorageLayout(db, entityId, counterpartyId, key);
    if (!stored) throw new Error(`STORAGE_LIVE_ACCOUNT_MISSING:${key.toString('hex')}`);
    assertStorageAccountDocBinding(stored.doc, entityId, counterpartyId, 'startup-integrity');
    owners.set(key.toString('hex'), accountDeclaredRows(stored.rootValue));
  }

  for await (const key of iterateKeys(db, { prefix: keyLiveBookPrefix() })) {
    const { entityId, pairId } = parseLiveBookKey(key);
    if (!await readStorageBookGraph(db, entityId, pairId)) {
      throw new Error(`STORAGE_BOOK_GRAPH_MISSING:${entityId}:${pairId}`);
    }
    owners.set(key.toString('hex'), {});
  }

  // Verification owns a stable projection. The owner map above contains only
  // roots that were read and validated in this pass; child rows need membership
  // and declaration checks, not another DB read of that same root per child.
  for (const [tag, name] of LIVE_GRAPH_ROWS) {
    for await (const key of iterateKeys(db, { prefix: Buffer.from([tag]) })) {
      const row = graphRowOwner(LIVE_ROOTS, key);
      const owner = row.key.toString('hex');
      const declared = owners.get(owner);
      if (
        !declared
        || (row.fieldTag !== undefined && !declared.fieldTags?.has(row.fieldTag))
        || (row.namespaceTag !== undefined && !declared.namespaceTags?.has(row.namespaceTag))
      ) {
        throw new Error(`STORAGE_${name}_OWNER_MISSING:${owner}`);
      }
    }
  }
};
