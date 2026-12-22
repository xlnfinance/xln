/**
 * Audits every retained Patricia row, including rows unreachable from a root.
 * Snapshots are operator recovery authority, so orphan or unknown graph bytes
 * must fail verification instead of hiding outside normal graph traversal.
 * Human-audit importance: 98/100 — prevents incomplete/corrupt recovery roots.
 */
import {
  KEY_BOUNDED_VALUE_CHUNK,
  KEY_LIVE_ACCOUNT_BRANCH,
  KEY_LIVE_ACCOUNT_FIELD,
  KEY_LIVE_ACCOUNT_LEAF,
  KEY_LIVE_BOOK_BRANCH,
  KEY_LIVE_BOOK_LEAF,
  KEY_LIVE_ENTITY_BRANCH,
  KEY_LIVE_ENTITY_FIELD,
  KEY_LIVE_ENTITY_LEAF,
  KEY_CERTIFIED_BOARD_NODE,
  KEY_ACCOUNT_J_CLAIM_NODE,
  keySnapshotAccount,
  keySnapshotAccountPrefix,
  keySnapshotBook,
  keySnapshotBookPrefix,
  keySnapshotGraphPrefix,
  keySnapshotEntityPrefix,
  parseLiveAccountBranchKey,
  parseLiveAccountFieldKey,
  parseLiveAccountLeafKey,
  parseLiveBookBranchKey,
  parseLiveBookLeafKey,
  parseLiveBookKey,
  parseLiveEntityBranchKey,
  parseLiveEntityFieldKey,
  parseLiveEntityLeafKey,
  parseCertifiedBoardPathNodeKey,
  parseAccountJClaimPathNodeKey,
  parseBoundedValueChunkKey,
  parseSnapshotAccountKey,
  parseSnapshotGraphKey,
  parseSnapshotEntityKey,
} from '../../keys';
import {
  createSnapshotRuntimeMachineGraphView,
  isRuntimeMachineGraphPhysicalKey,
} from '../../database/snapshot-graph-view';
import { readBoundedChunkCount } from '../../codec/bounded-value';
import { decodeValidatedBuffer } from '../../codec/codec';
import { readRequiredRaw, iterateKeys } from '../../database/level';
import { ACCOUNT_TREE_NAMESPACE_TAG } from '../../schema/account-graph-codec';
import { decodeAccountGraphManifest } from '../../schema/account-layout';
import { decodeStorageBookHeader } from '../../schema/book-graph-codec';
import { ENTITY_COLLECTION_NAMESPACE_TAG } from '../../schema/entity/graph-codec';
import { decodeEntityGraphManifest } from '../../schema/entity/layout';
import {
  validatePersistedAccountJClaimPathNode,
  validatePersistedCertifiedBoardPathNode,
} from '../../schema/authoritative-schema';
import { hashCertifiedBoardNode } from '../../../../jurisdiction/machine/board-registry';
import { hashAccountJClaimNode } from '../../../../account/j-claims/j-claim-accumulator';
import type { RuntimeDbLike, RuntimeMachineGraphRoot } from '../../types';
import { readRuntimeMachineGraph } from '../../wal/runtime-machine-graph';

const ownerKey = (key: Buffer): string => key.toString('hex');

/** The child rows a root declares. A book header declares none by number. */
type DeclaredRows = Readonly<{ fieldTags?: ReadonlySet<number>; namespaceTags?: ReadonlySet<number> }>;

export const entityDeclaredRows = (rootValue: Buffer): DeclaredRows => {
  const manifest = decodeEntityGraphManifest(rootValue);
  return {
    fieldTags: new Set(manifest.fields.map(field => field.tag)),
    namespaceTags: new Set(manifest.trees.map(tree => ENTITY_COLLECTION_NAMESPACE_TAG[tree.namespace])),
  };
};

export const accountDeclaredRows = (rootValue: Buffer): DeclaredRows => {
  const manifest = decodeAccountGraphManifest(rootValue);
  return {
    fieldTags: new Set(manifest.fields.map(field => field.tag)),
    namespaceTags: new Set(manifest.trees.map(tree => ACCOUNT_TREE_NAMESPACE_TAG[tree.namespace])),
  };
};

const collectSnapshotOwners = async (
  db: RuntimeDbLike,
  height: number,
): Promise<ReadonlyMap<string, DeclaredRows>> => {
  const owners = new Map<string, DeclaredRows>();
  for await (const key of iterateKeys(db, { prefix: keySnapshotEntityPrefix(height) })) {
    parseSnapshotEntityKey(key);
    owners.set(ownerKey(key), entityDeclaredRows(await readRequiredRaw(db, key)));
  }
  for await (const key of iterateKeys(db, { prefix: keySnapshotAccountPrefix(height) })) {
    parseSnapshotAccountKey(key);
    owners.set(ownerKey(key), accountDeclaredRows(await readRequiredRaw(db, key)));
  }
  for await (const key of iterateKeys(db, { prefix: keySnapshotBookPrefix(height) })) {
    parseLiveBookKey(key, 9);
    decodeValidatedBuffer(await readRequiredRaw(db, key), decodeStorageBookHeader);
    owners.set(ownerKey(key), {});
  }
  return owners;
};

/** Root keys of the live projection or of one snapshot. Each family has its own first byte. */
type RootKeys = Readonly<{
  entity: (entityId: string) => Buffer;
  account: (entityId: string, counterpartyId: string) => Buffer;
  book: (entityId: string, pairId: string) => Buffer;
}>;

type GraphRowOwner = Readonly<{ key: Buffer; namespaceTag?: number; fieldTag?: number }>;

/** The root that must declare one graph row, read from the row's own key. */
export const graphRowOwner = (roots: RootKeys, liveKey: Buffer): GraphRowOwner => {
  switch (liveKey[0]) {
    case KEY_LIVE_ENTITY_FIELD: {
      const { entityId, fieldTag } = parseLiveEntityFieldKey(liveKey);
      return { key: roots.entity(entityId), fieldTag };
    }
    case KEY_LIVE_ENTITY_BRANCH:
    case KEY_LIVE_ENTITY_LEAF: {
      const parse = liveKey[0] === KEY_LIVE_ENTITY_BRANCH ? parseLiveEntityBranchKey : parseLiveEntityLeafKey;
      const { entityId, namespaceTag } = parse(liveKey);
      return { key: roots.entity(entityId), namespaceTag };
    }
    case KEY_LIVE_ACCOUNT_FIELD: {
      const { entityId, counterpartyId, fieldTag } = parseLiveAccountFieldKey(liveKey);
      return { key: roots.account(entityId, counterpartyId), fieldTag };
    }
    case KEY_LIVE_ACCOUNT_BRANCH:
    case KEY_LIVE_ACCOUNT_LEAF: {
      const parse = liveKey[0] === KEY_LIVE_ACCOUNT_BRANCH ? parseLiveAccountBranchKey : parseLiveAccountLeafKey;
      const { entityId, counterpartyId, namespaceTag } = parse(liveKey);
      return { key: roots.account(entityId, counterpartyId), namespaceTag };
    }
    case KEY_LIVE_BOOK_BRANCH:
    case KEY_LIVE_BOOK_LEAF: {
      const parse = liveKey[0] === KEY_LIVE_BOOK_BRANCH ? parseLiveBookBranchKey : parseLiveBookLeafKey;
      const { entityId, pairId } = parse(liveKey);
      return { key: roots.book(entityId, pairId) };
    }
    case KEY_CERTIFIED_BOARD_NODE:
      return { key: roots.entity(parseCertifiedBoardPathNodeKey(liveKey).ownerEntityId) };
    case KEY_ACCOUNT_J_CLAIM_NODE: {
      const { ownerEntityId, counterpartyId } = parseAccountJClaimPathNodeKey(liveKey);
      return { key: roots.account(ownerEntityId, counterpartyId) };
    }
    default:
      throw new Error(`STORAGE_SNAPSHOT_GRAPH_TAG_INVALID:${String(liveKey[0])}`);
  }
};

const validateAuxiliaryRow = (tag: number | undefined, value: Buffer): void => {
  if (tag === KEY_CERTIFIED_BOARD_NODE) {
    const row = decodeValidatedBuffer(value, validatePersistedCertifiedBoardPathNode);
    const actual = hashCertifiedBoardNode(row.node);
    if (actual !== row.hash) throw new Error(`CERTIFIED_BOARD_PATH_NODE_CORRUPT:${row.hash}:${actual}`);
  } else if (tag === KEY_ACCOUNT_J_CLAIM_NODE) {
    const row = decodeValidatedBuffer(value, validatePersistedAccountJClaimPathNode);
    const actual = hashAccountJClaimNode(row.node);
    if (actual !== row.hash) throw new Error(`ACCOUNT_J_CLAIM_PATH_NODE_CORRUPT:${row.hash}:${actual}`);
  }
};

/**
 * A copied continuation must belong to a chunked Runtime-machine row of the
 * same snapshot and lie inside the chunk count that row's manifest names;
 * anything else is orphan bytes the graph traversal would never read.
 */
const assertSnapshotMachineChunkOwned = async (
  machineView: RuntimeDbLike,
  liveKey: Buffer,
  chunkCounts: Map<string, number>,
): Promise<void> => {
  const { ownerKey, chunkIndex } = parseBoundedValueChunkKey(liveKey);
  const owner = ownerKey.toString('hex');
  const chunkCount = chunkCounts.get(owner) ?? (await readBoundedChunkCount(machineView, ownerKey));
  chunkCounts.set(owner, chunkCount);
  if (chunkIndex >= chunkCount) {
    throw new Error(`STORAGE_SNAPSHOT_GRAPH_CHUNK_ORPHAN:${liveKey.toString('hex')}`);
  }
};

/** Returns the exact graph-row count after validating every row and owner. */
export const inspectSnapshotGraphRows = async (
  db: RuntimeDbLike,
  height: number,
  runtimeMachineRoot?: RuntimeMachineGraphRoot,
): Promise<number> => {
  const machineView = createSnapshotRuntimeMachineGraphView(db, height);
  if (runtimeMachineRoot) await readRuntimeMachineGraph(machineView, runtimeMachineRoot);
  const owners = await collectSnapshotOwners(db, height);
  const roots: RootKeys = {
    entity: entityId => keySnapshotEntityPrefix(height, entityId),
    account: (entityId, counterpartyId) => keySnapshotAccount(height, entityId, counterpartyId),
    book: (entityId, pairId) => keySnapshotBook(height, entityId, pairId),
  };
  const machineChunkCounts = new Map<string, number>();
  let count = 0;
  for await (const key of iterateKeys(db, { prefix: keySnapshotGraphPrefix(height) })) {
    const parsed = parseSnapshotGraphKey(key);
    if (parsed.height !== height) throw new Error('STORAGE_SNAPSHOT_GRAPH_HEIGHT_MISMATCH');
    if (isRuntimeMachineGraphPhysicalKey(parsed.liveKey)) {
      if (!runtimeMachineRoot) {
        throw new Error('STORAGE_SNAPSHOT_RUNTIME_MACHINE_ROOT_MISSING');
      }
      if (parsed.liveKey[0] === KEY_BOUNDED_VALUE_CHUNK) {
        await assertSnapshotMachineChunkOwned(machineView, parsed.liveKey, machineChunkCounts);
      }
      count += 1;
      continue;
    }
    const ownership = graphRowOwner(roots, parsed.liveKey);
    // Only auxiliary nodes have a value check here. Account/Entity/Book values
    // are checked by their root traversal; this pass checks every row's owner,
    // including unreachable rows, without reading unused values a second time.
    if (parsed.liveKey[0] === KEY_CERTIFIED_BOARD_NODE || parsed.liveKey[0] === KEY_ACCOUNT_J_CLAIM_NODE) {
      validateAuxiliaryRow(parsed.liveKey[0], await readRequiredRaw(db, key));
    }
    const owner = owners.get(ownerKey(ownership.key));
    if (!owner) {
      throw new Error(`STORAGE_SNAPSHOT_GRAPH_OWNER_MISSING:${ownership.key.toString('hex')}`);
    }
    if (ownership.fieldTag !== undefined && !owner.fieldTags?.has(ownership.fieldTag)) {
      throw new Error(
        `STORAGE_SNAPSHOT_GRAPH_ACCOUNT_FIELD_UNDECLARED:` +
          `owner=${ownership.key.toString('hex')}:field=${ownership.fieldTag}`,
      );
    }
    if (ownership.namespaceTag !== undefined && !owner.namespaceTags?.has(ownership.namespaceTag)) {
      throw new Error(
        `STORAGE_SNAPSHOT_GRAPH_ACCOUNT_NAMESPACE_UNDECLARED:` +
          `owner=${ownership.key.toString('hex')}:namespace=${ownership.namespaceTag}`,
      );
    }
    count += 1;
  }
  return count;
};
