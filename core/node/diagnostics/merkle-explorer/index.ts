/** O(1) point-read explorer over live and snapshot Schema v12 Merkle storage trees. */
import { computeIntegrityDigest } from '../../../support/bytes/integrity-checksum';
import { safeStringify } from '../../../protocol/serialization';
import { decodeBuffer } from '../../storage/codec/codec';
import {
  MAX_PHYSICAL_STORAGE_VALUE_BYTES,
  readBoundedDecodedValueWithMeta,
} from '../../storage/codec/bounded-value';
import { iterateKeys, readRawOrNull } from '../../storage/database/level';
import {
  createSnapshotAccountGraphView,
  createSnapshotBookGraphView,
  createSnapshotEntityGraphView,
  createSnapshotRuntimeMachineGraphView,
} from '../../storage/database/snapshot-graph-view';
import {
  KEY_CERTIFIED_BOARD_NODE,
  KEY_FRAME,
  KEY_LIVE_ACCOUNT,
  KEY_LIVE_ACCOUNT_BRANCH,
  KEY_LIVE_ACCOUNT_FIELD,
  KEY_LIVE_ACCOUNT_LEAF,
  KEY_LIVE_BOOK,
  KEY_LIVE_BOOK_BRANCH,
  KEY_LIVE_BOOK_LEAF,
  KEY_LIVE_ENTITY,
  KEY_LIVE_ENTITY_BRANCH,
  KEY_LIVE_ENTITY_FIELD,
  KEY_LIVE_ENTITY_LEAF,
  KEY_LIVE_REPLICA_META,
  KEY_RUNTIME_MACHINE_BRANCH,
  KEY_RUNTIME_MACHINE_LEAF,
  KEY_SNAPSHOT_GRAPH,
  KEY_SNAPSHOT_MANIFEST,
  keyCertifiedBoardNodePrefix,
  keyCertifiedBoardPathNode,
  keyFrame,
  keyLiveAccount,
  keyLiveAccountBranch,
  keyLiveAccountField,
  keyLiveAccountFieldChunk,
  keyLiveAccountLeaf,
  keyLiveAccountPrefix,
  keyLiveBook,
  keyLiveBookBranch,
  keyLiveBookLeaf,
  keyLiveBookPrefix,
  keyLiveEntity,
  keyLiveEntityBranch,
  keyLiveEntityField,
  keyLiveEntityFieldChunk,
  keyLiveEntityLeaf,
  keyLiveEntityPrefix,
  keyLiveReplicaMeta,
  keyLiveReplicaMetaPrefix,
  keyRuntimeMachineBranch,
  keyRuntimeMachineLeaf,
  keySnapshotAccount,
  keySnapshotAccountPrefix,
  keySnapshotBook,
  keySnapshotBookPrefix,
  keySnapshotEntityPrefix,
  keySnapshotGraph,
  keySnapshotManifest,
  keySnapshotReplicaMeta,
  keySnapshotReplicaMetaPrefix,
  parseBinaryPatriciaStoragePath,
  parseCertifiedBoardPathNodeKey,
  parseLiveAccountKey,
  parseLiveBookKey,
  parseSnapshotAccountKey,
  parseSnapshotEntityKey,
  parseSnapshotManifestHeight,
} from '../../storage/keys';
import { decodeAccountGraphManifest } from '../../storage/schema/account-layout';
import { ACCOUNT_TREE_NAMESPACE_TAG } from '../../storage/schema/account-graph-codec';
import { STORAGE_ACCOUNT_FIELD_BY_TAG } from '../../storage/schema/account-field-tags';
import { decodeStorageBookHeader } from '../../storage/schema/book-graph-codec';
import { decodeEntityGraphManifest } from '../../storage/schema/entity/layout';
import { ENTITY_COLLECTION_NAMESPACE_TAG } from '../../storage/schema/entity/graph-codec';
import { STORAGE_ENTITY_FIELD_BY_TAG } from '../../storage/schema/entity/field-tags';
import { decodeRadixBranchRecord } from '../../storage/schema/radix-graph-codec';
import { decodeBookPricePage, type BookPricePage } from '../../../books/swap/pages/page';
import { decodeBookPricePageKey } from '../../../books/swap/pages/key';
import { radixMerklePathSlots } from '../../../protocol/state/radix-merkle';
import {
  decodeStorageValueGraphBranch,
  decodeStorageValueGraphLeaf,
} from '../../storage/wal/runtime-machine-graph';
import {
  validatePersistedCertifiedBoardPathNode,
  validateStorageFrameRecordValue,
} from '../../storage/schema/authoritative-schema';
import type { RuntimeDbLike, StorageHead } from '../../storage/types';
import { readStorageHead } from '../../storage/read/read';
import {
  isSecretKey,
  isSensitiveKey,
  REDACTED_SECRET_SEED,
  REDACTED_VALUE,
  redactMerkleValue,
} from './redact';
import {
  makeBaseResponse,
  MerkleExplorerError,
  paginatePrefix,
  parseHexBytes,
  radixChildrenToSummaries,
  requireEntityId,
  requireSignerId,
  shortHex,
  toRawHexPreview,
  unpackPathHex,
  walkRadixAncestors,
  type MerkleBreadcrumb,
  type MerkleChildSummary,
  type MerkleExplorerNodeResponse,
  type ReadMerkleExplorerOptions,
} from './types';

export {
  MerkleExplorerError,
  type MerkleBreadcrumb,
  type MerkleChildSummary,
  type MerkleExplorerNodeResponse,
  type MerkleNodeKind,
  type ReadMerkleExplorerOptions,
} from './types';

type ExplorerCtx = Readonly<{
  db: RuntimeDbLike;
  height: number;
  liveHeight: number;
  source: 'live' | 'snapshot';
  availableSnapshots: readonly number[];
  head: StorageHead;
  cursor: string | undefined;
  limit: number;
  includeSecrets: boolean;
}>;

const MAX_RECENT_SNAPSHOTS = 50;
const MAX_DECODED_PREVIEW_BYTES = 256 * 1024;

const boundDecodedPayload = (value: unknown, logicalBytes: number, chunkCount: number): unknown => {
  const serialized = safeStringify(value);
  const serializedBytes = Buffer.byteLength(serialized, 'utf8');
  if (serializedBytes <= MAX_DECODED_PREVIEW_BYTES) return value;
  return {
    truncated: true,
    logicalBytes,
    serializedBytes,
    chunkCount,
    preview: serialized.slice(0, 8_192),
  };
};

const assertMaxParts = (parts: readonly string[], max: number, label: string): void => {
  if (parts.length > max) {
    throw new MerkleExplorerError('E_BAD_QUERY', `unexpected trailing segment in ${label}`);
  }
};

const parseStrictTag = (raw: string | undefined, label: string): number => {
  if (!raw || !/^[1-9][0-9]*$/.test(raw)) {
    throw new MerkleExplorerError('E_BAD_QUERY', `invalid ${label} field tag: ${String(raw ?? '')}`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) {
    throw new MerkleExplorerError('E_BAD_QUERY', `invalid ${label} field tag: ${raw}`);
  }
  return parsed;
};

const makeEmptyRadixRootResponse = (
  ctx: ExplorerCtx,
  params: Readonly<{
    nodeId: string;
    label: string;
    breadcrumbs: readonly MerkleBreadcrumb[];
    hash: string | null;
    tag: number;
    physicalKey: Buffer;
  }>,
): MerkleExplorerNodeResponse => makeBaseResponse(ctx, {
  nodeId: params.nodeId,
  kind: 'radix-branch',
  label: params.label,
  breadcrumbs: params.breadcrumbs,
  hash: params.hash,
  tag: params.tag,
  physicalKeyHex: `0x${params.physicalKey.toString('hex')}`,
  physicalBytes: 0,
  logicalBytes: 0,
  chunkCount: 0,
  path: [],
  leafCount: 0,
  children: [],
  nextCursor: null,
  rawHex: null,
  decoded: { childrenCount: 0, children: [] },
});

const ROOT_CRUMB: MerkleBreadcrumb = { nodeId: 'root', label: 'Root', kind: 'runtime-root', hash: null };

const physicalKeyFor = (ctx: ExplorerCtx, liveKey: Buffer): Buffer =>
  ctx.source === 'live' ? liveKey : keySnapshotGraph(ctx.height, liveKey);

const physicalTagFor = (ctx: ExplorerCtx, liveTag: number): number =>
  ctx.source === 'live' ? liveTag : KEY_SNAPSHOT_GRAPH;

const liveHeadSkewMeta = (ctx: ExplorerCtx): Record<string, unknown> =>
  ctx.source === 'live' && ctx.head.latestHeight !== ctx.height
    ? {
      materializedHeight: ctx.height,
      headHeight: ctx.head.latestHeight,
      replicaMetaHeightNote: 'live replica-meta (0x26) and certified board (0x2a) rows are updated on checkpoints at latestMaterializedHeight',
    }
    : {};

const readRecentSnapshotHeights = async (
  db: RuntimeDbLike,
  maxPublishedHeight: number,
  maxCount = MAX_RECENT_SNAPSHOTS,
): Promise<number[]> => {
  if (maxPublishedHeight <= 0) return [];
  const heights: number[] = [];
  for await (const key of iterateKeys(db, {
    gte: Buffer.from([KEY_SNAPSHOT_MANIFEST]),
    lt: keySnapshotManifest(maxPublishedHeight + 1),
    reverse: true,
    limit: maxCount,
  })) {
    heights.push(parseSnapshotManifestHeight(key));
  }
  return heights.reverse();
};

const pathSegmentName = (segment: unknown): string => {
  if (!segment || typeof segment !== 'object') return '';
  const rec = segment as Record<string, unknown>;
  return typeof rec['name'] === 'string' ? rec['name'] : typeof rec['key'] === 'string' ? rec['key'] : '';
};

const classifySecretPath = (path: readonly unknown[]): 'seed' | 'compact' | null => {
  for (const segment of path) {
    const name = pathSegmentName(segment);
    if (!name) continue;
    if (isSecretKey(name)) return 'seed';
    if (isSensitiveKey(name)) return 'compact';
  }
  return null;
};

const readFieldRowStats = async (
  viewDb: RuntimeDbLike,
  label: string,
  fieldKey: (tag: number) => Buffer,
  chunkKey: (tag: number, index: number) => Buffer,
  descriptor: Readonly<{ tag: number; byteLength: number; valueHash: string; chunkCount: number }>,
): Promise<{ rawBytes: Buffer; maxPhysicalBytes: number; logicalBytes: number }> => {
  const { tag, byteLength, valueHash, chunkCount } = descriptor;
  const keys = chunkCount === 0
    ? [fieldKey(tag)]
    : Array.from({ length: chunkCount }, (_, index) => chunkKey(tag, index));
  const parts = await Promise.all(keys.map(key => readRawOrNull(viewDb, key)));
  const buffers: Buffer[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (!part) throw new Error(`STORAGE_${label}_FIELD_ROW_MISSING:${tag}:${index}`);
    buffers.push(part);
  }
  const maxPhysicalBytes = buffers.reduce((max, buf) => Math.max(max, buf.byteLength), 0);
  const rawBytes = Buffer.concat(buffers);
  if (rawBytes.byteLength !== byteLength) {
    throw new Error(`STORAGE_${label}_FIELD_BYTES_MISMATCH:${tag}:${byteLength}:${rawBytes.byteLength}`);
  }
  if (computeIntegrityDigest(rawBytes) !== valueHash) {
    throw new Error(`STORAGE_${label}_FIELD_HASH_MISMATCH:${tag}`);
  }
  return { rawBytes, maxPhysicalBytes, logicalBytes: rawBytes.byteLength };
};

const readRootNode = async (ctx: ExplorerCtx): Promise<MerkleExplorerNodeResponse> => {
  const frameMeta = await readBoundedDecodedValueWithMeta(ctx.db, keyFrame(ctx.height));
  const frame = frameMeta ? validateStorageFrameRecordValue(frameMeta.decoded) : null;
  const children: MerkleChildSummary[] = [
    {
      nodeId: 'machine',
      label: 'Runtime machine tree (0x15/0x16)',
      kind: 'section',
      hash: frame?.runtimeMachineRoot?.rootHash ?? null,
      leafCount: frame?.runtimeMachineRoot?.leafCount ?? null,
    },
    { nodeId: 'entities', label: 'Entities (0x21/0x31)', kind: 'section', hash: frame?.canonicalStateHash ?? null },
    {
      nodeId: 'wal:frame',
      label: `WAL frame R${ctx.height} (0x10)`,
      kind: 'wal-record',
      hash: frame?.frameHash ?? null,
      byteLength: frameMeta?.encoded.byteLength ?? null,
    },
    {
      nodeId: 'replica-meta',
      label: ctx.source === 'live' && ctx.head.latestHeight !== ctx.height
        ? `Replica metadata (0x26 @ R${ctx.head.latestMaterializedHeight})`
        : 'Replica metadata (0x26/0x34)',
      kind: 'section',
      hash: frame?.replicaMetaDigest ?? null,
    },
  ];
  return makeBaseResponse(ctx, {
    nodeId: 'root',
    kind: 'runtime-root',
    label: `Runtime ${ctx.source === 'live' ? 'Live' : 'Snapshot'} R${ctx.height}`,
    breadcrumbs: [{ ...ROOT_CRUMB, hash: frame?.canonicalStateHash ?? frame?.postStateHash ?? null }],
    hash: frame?.canonicalStateHash ?? frame?.postStateHash ?? null,
    tag: 0x20,
    physicalKeyHex: '0x20',
    physicalBytes: 0,
    logicalBytes: 0,
    chunkCount: 0,
    path: null,
    leafCount: frame?.runtimeMachineRoot?.leafCount ?? null,
    children,
    nextCursor: null,
    rawHex: null,
    decoded: {
      head: ctx.head,
      ...liveHeadSkewMeta(ctx),
      frameSummary: frame ? { height: frame.height, timestamp: frame.timestamp, frameHash: frame.frameHash, postStateHash: frame.postStateHash, canonicalStateHash: frame.canonicalStateHash, runtimeMachineRoot: frame.runtimeMachineRoot } : null,
    },
  });
};

const readMachineNode = async (ctx: ExplorerCtx, parts: readonly string[]): Promise<MerkleExplorerNodeResponse> => {
  assertMaxParts(parts, 3, 'machine nodeId');
  const viewDb = ctx.source === 'live' ? ctx.db : createSnapshotRuntimeMachineGraphView(ctx.db, ctx.height);
  const mode = parts[1] ?? 'b';
  const hex = parts[2] ?? '';
  if (mode === 'b') {
    const path = unpackPathHex(hex, 'machine branch path');
    const key = keyRuntimeMachineBranch(path);
    const meta = await readBoundedDecodedValueWithMeta(viewDb, key);
    const physKey = physicalKeyFor(ctx, key);
    if (!meta) {
      if (path.length === 0) {
        const frameMeta = await readBoundedDecodedValueWithMeta(ctx.db, keyFrame(ctx.height));
        const frame = frameMeta ? validateStorageFrameRecordValue(frameMeta.decoded) : null;
        if (frame !== null && (frame.runtimeMachineRoot?.leafCount ?? 0) === 0) {
          const rootHash = frame?.runtimeMachineRoot?.rootHash ?? null;
          return makeEmptyRadixRootResponse(ctx, {
            nodeId: 'machine',
            label: 'Runtime machine root (empty)',
            breadcrumbs: [ROOT_CRUMB, { nodeId: 'machine', label: 'Machine', kind: 'radix-branch', hash: rootHash }],
            hash: rootHash,
            tag: physicalTagFor(ctx, KEY_RUNTIME_MACHINE_BRANCH),
            physicalKey: physKey,
          });
        }
      }
      throw new MerkleExplorerError('E_NOT_FOUND', `machine branch not found at path ${hex || 'root'}`);
    }
    const branch = decodeStorageValueGraphBranch(meta.decoded, path);
    const { breadcrumbs } = await walkRadixAncestors({
      baseBreadcrumbs: [ROOT_CRUMB, { nodeId: 'machine', label: 'Machine', kind: 'radix-branch', hash: null }],
      treeNodeId: 'machine',
      targetPath: path,
      readBranchChildren: async p => {
        const row = await readBoundedDecodedValueWithMeta(viewDb, keyRuntimeMachineBranch(p));
        return row ? decodeStorageValueGraphBranch(row.decoded, p).children : null;
      },
    });
    let rootHash: string | null = breadcrumbs[breadcrumbs.length - 1]?.hash ?? null;
    if (path.length === 0) {
      const frameMeta = await readBoundedDecodedValueWithMeta(ctx.db, keyFrame(ctx.height));
      rootHash = frameMeta ? validateStorageFrameRecordValue(frameMeta.decoded).runtimeMachineRoot?.rootHash ?? null : null;
    }
    return makeBaseResponse(ctx, {
      nodeId: path.length === 0 ? 'machine' : `machine:b:${hex}`,
      kind: 'radix-branch',
      label: path.length === 0 ? 'Runtime machine root branch' : `Machine branch (${path.length} nibbles)`,
      breadcrumbs: path.length === 0 ? [ROOT_CRUMB, { nodeId: 'machine', label: 'Machine', kind: 'radix-branch', hash: rootHash }] : breadcrumbs,
      hash: rootHash,
      tag: physicalTagFor(ctx, KEY_RUNTIME_MACHINE_BRANCH),
      physicalKeyHex: `0x${physKey.toString('hex')}`,
      physicalBytes: meta.maxPhysicalBytes,
      logicalBytes: meta.encoded.byteLength,
      chunkCount: meta.chunkCount,
      path,
      leafCount: null,
      children: radixChildrenToSummaries('machine', branch.children),
      nextCursor: null,
      rawHex: toRawHexPreview(meta.encoded),
      decoded: { childrenCount: branch.children.length, children: branch.children },
    });
  }
  if (mode === 'l') {
    const keyBytes = parseHexBytes(hex, 'machine leaf key');
    const key = keyRuntimeMachineLeaf(keyBytes);
    const meta = await readBoundedDecodedValueWithMeta(viewDb, key);
    if (!meta) throw new MerkleExplorerError('E_NOT_FOUND', `machine leaf not found: ${shortHex(hex)}`);
    const [graphPath, value] = decodeStorageValueGraphLeaf(keyBytes, meta.decoded);
    const secretKind = ctx.includeSecrets ? null : classifySecretPath(graphPath);
    const redactedValue = secretKind !== null
      ? { value: secretKind === 'seed' ? REDACTED_SECRET_SEED : REDACTED_VALUE, redacted: true }
      : redactMerkleValue(value, ctx.includeSecrets);
    const path = radixMerklePathSlots(keyBytes, 16);
    const { breadcrumbs, edgeHash } = await walkRadixAncestors({
      baseBreadcrumbs: [ROOT_CRUMB, { nodeId: 'machine', label: 'Machine', kind: 'radix-branch', hash: null }],
      treeNodeId: 'machine',
      targetPath: path,
      targetKind: 'leaf',
      readBranchChildren: async p => {
        const row = await readBoundedDecodedValueWithMeta(viewDb, keyRuntimeMachineBranch(p));
        return row ? decodeStorageValueGraphBranch(row.decoded, p).children : null;
      },
    });
    if (!edgeHash) {
      throw new Error(`STORAGE_MERKLE_EXPLORER_LEAF_EDGE_MISSING:machine:${shortHex(hex)}`);
    }
    const leafHash = edgeHash;
    breadcrumbs.push({ nodeId: `machine:l:${hex}`, label: 'Leaf', kind: 'radix-leaf', hash: leafHash });
    const physKey = physicalKeyFor(ctx, key);
    return makeBaseResponse(ctx, {
      nodeId: `machine:l:${hex}`,
      kind: 'radix-leaf',
      label: 'Runtime machine leaf',
      breadcrumbs,
      hash: leafHash,
      tag: physicalTagFor(ctx, KEY_RUNTIME_MACHINE_LEAF),
      physicalKeyHex: `0x${physKey.toString('hex')}`,
      physicalBytes: meta.maxPhysicalBytes,
      logicalBytes: meta.encoded.byteLength,
      chunkCount: meta.chunkCount,
      path,
      leafCount: 1,
      children: [],
      nextCursor: null,
      rawHex: redactedValue.redacted ? null : toRawHexPreview(meta.encoded),
      decoded: boundDecodedPayload({ path: graphPath, value: redactedValue.value }, meta.encoded.byteLength, meta.chunkCount),
    });
  }
  throw new MerkleExplorerError('E_BAD_QUERY', `invalid machine node mode: ${mode}`);
};

const readEntitiesList = async (ctx: ExplorerCtx): Promise<MerkleExplorerNodeResponse> => {
  const prefix = ctx.source === 'live' ? keyLiveEntityPrefix() : keySnapshotEntityPrefix(ctx.height);
  const { keys, nextCursor } = await paginatePrefix(ctx.db, prefix, ctx.cursor, ctx.limit);
  const children: MerkleChildSummary[] = keys.map(key => {
    const entityId = ctx.source === 'live'
      ? `0x${key.subarray(1, 33).toString('hex')}`
      : parseSnapshotEntityKey(key).entityId;
    return { nodeId: `entity:${entityId}`, label: `Entity ${shortHex(entityId)}`, kind: 'manifest', hash: null };
  });
  return makeBaseResponse(ctx, {
    nodeId: 'entities',
    kind: 'section',
    label: `Entities (${children.length}${nextCursor ? '+' : ''})`,
    breadcrumbs: [ROOT_CRUMB, { nodeId: 'entities', label: 'Entities', kind: 'section', hash: null }],
    hash: null,
    tag: ctx.source === 'live' ? KEY_LIVE_ENTITY : 0x31,
    physicalKeyHex: `0x${prefix.toString('hex')}`,
    physicalBytes: 0,
    logicalBytes: 0,
    chunkCount: 0,
    path: null,
    leafCount: null,
    children,
    nextCursor,
    rawHex: null,
    decoded: { count: children.length, hasMore: nextCursor !== null },
  });
};

const readEntityNode = async (ctx: ExplorerCtx, parts: readonly string[]): Promise<MerkleExplorerNodeResponse> => {
  const entityId = requireEntityId(parts[1] ?? '', 'entityId');
  const viewDb = ctx.source === 'live' ? ctx.db : createSnapshotEntityGraphView(ctx.db, ctx.height);
  const entityRootKey = keyLiveEntity(entityId);
  const entityCrumb: MerkleBreadcrumb = { nodeId: `entity:${entityId}`, label: shortHex(entityId), kind: 'manifest', hash: null };
  const baseCrumbs = [ROOT_CRUMB, { nodeId: 'entities', label: 'Entities', kind: 'section' as const, hash: null }, entityCrumb];

  if (parts.length === 2) {
    const raw = await readRawOrNull(viewDb, entityRootKey);
    if (!raw) throw new MerkleExplorerError('E_NOT_FOUND', `entity not found: ${entityId}`);
    const manifest = decodeEntityGraphManifest(raw);
    const children: MerkleChildSummary[] = [
      { nodeId: `entity:${entityId}:accounts`, label: 'Accounts (0x22/0x32)', kind: 'section', hash: null },
      { nodeId: `entity:${entityId}:books`, label: 'Orderbooks (0x23/0x33)', kind: 'section', hash: null },
      { nodeId: `entity:${entityId}:board`, label: 'Certified board (0x2a)', kind: 'section', hash: null },
      ...manifest.trees.map(tree => ({
        nodeId: `entity:${entityId}:tree:${tree.namespace}`,
        label: `tree:${tree.namespace} (${tree.leafCount} leaves)`,
        kind: 'radix-branch' as const,
        hash: tree.rootHash,
        leafCount: tree.leafCount,
      })),
      ...manifest.fields.map(field => ({
        nodeId: `entity:${entityId}:field:${field.tag}`,
        label: `field:${field.field} (tag ${field.tag})`,
        kind: 'field' as const,
        hash: field.valueHash,
        byteLength: field.byteLength,
      })),
    ];
    return makeBaseResponse(ctx, {
      nodeId: `entity:${entityId}`,
      kind: 'manifest',
      label: `Entity ${shortHex(entityId)}`,
      breadcrumbs: baseCrumbs,
      hash: computeIntegrityDigest(raw),
      tag: ctx.source === 'live' ? KEY_LIVE_ENTITY : 0x31,
      physicalKeyHex: `0x${(ctx.source === 'live' ? entityRootKey : keySnapshotEntityPrefix(ctx.height, entityId)).toString('hex')}`,
      physicalBytes: raw.byteLength,
      logicalBytes: raw.byteLength,
      chunkCount: 0,
      path: null,
      leafCount: null,
      children,
      nextCursor: null,
      rawHex: toRawHexPreview(raw),
      decoded: manifest,
    });
  }
  const sub = parts[2];
  if (sub === 'accounts') {
    assertMaxParts(parts, 3, 'entity accounts nodeId');
    return readAccountsList(ctx, entityId, baseCrumbs);
  }
  if (sub === 'books') {
    assertMaxParts(parts, 3, 'entity books nodeId');
    return readBooksList(ctx, entityId, baseCrumbs);
  }
  if (sub === 'board') return readEntityBoardNode(ctx, entityId, parts.slice(3), baseCrumbs);
  if (sub === 'field') {
    assertMaxParts(parts, 4, 'entity field nodeId');
    return readEntityFieldNode(ctx, viewDb, entityId, entityRootKey, parseStrictTag(parts[3], 'entity'), baseCrumbs);
  }
  if (sub === 'tree') return readEntityTreeNode(ctx, viewDb, entityId, parts.slice(3), baseCrumbs);
  throw new MerkleExplorerError('E_BAD_QUERY', `invalid entity subnode: ${String(sub)}`);
};

const readEntityFieldNode = async (
  ctx: ExplorerCtx,
  viewDb: RuntimeDbLike,
  entityId: string,
  entityRootKey: Buffer,
  tag: number,
  baseCrumbs: readonly MerkleBreadcrumb[],
): Promise<MerkleExplorerNodeResponse> => {
  const fieldName = STORAGE_ENTITY_FIELD_BY_TAG.get(tag);
  if (!fieldName) throw new MerkleExplorerError('E_BAD_QUERY', `unknown entity field tag: ${String(tag)}`);
  const rootRaw = await readRawOrNull(viewDb, entityRootKey);
  if (!rootRaw) throw new MerkleExplorerError('E_NOT_FOUND', `entity manifest missing: ${entityId}`);
  const descriptor = decodeEntityGraphManifest(rootRaw).fields.find(f => f.tag === tag);
  if (!descriptor) throw new MerkleExplorerError('E_NOT_FOUND', `entity field not present: ${fieldName}`);
  const stats = await readFieldRowStats(
    viewDb,
    'ENTITY',
    t => keyLiveEntityField(entityId, t),
    (t, idx) => keyLiveEntityFieldChunk(entityId, t, idx),
    descriptor,
  );
  const nameRedacted = !ctx.includeSecrets && isSecretKey(fieldName);
  const redactedValue = nameRedacted
    ? { value: REDACTED_SECRET_SEED, redacted: true }
    : redactMerkleValue(decodeBuffer(stats.rawBytes), ctx.includeSecrets);
  const liveFieldKey = descriptor.chunkCount > 0
    ? keyLiveEntityFieldChunk(entityId, tag, 0)
    : keyLiveEntityField(entityId, tag);
  const physKey = physicalKeyFor(ctx, liveFieldKey);
  const nodeId = `entity:${entityId}:field:${tag}`;
  return makeBaseResponse(ctx, {
    nodeId,
    kind: 'field',
    label: `Entity field: ${fieldName}`,
    breadcrumbs: [...baseCrumbs, { nodeId, label: fieldName, kind: 'field', hash: descriptor.valueHash }],
    hash: descriptor.valueHash,
    tag: physicalTagFor(ctx, KEY_LIVE_ENTITY_FIELD),
    physicalKeyHex: `0x${physKey.toString('hex')}`,
    physicalBytes: stats.maxPhysicalBytes,
    logicalBytes: stats.logicalBytes,
    chunkCount: descriptor.chunkCount,
    path: null,
    leafCount: null,
    children: [],
    nextCursor: null,
    rawHex: redactedValue.redacted ? null : toRawHexPreview(stats.rawBytes),
    decoded: boundDecodedPayload(redactedValue.value, stats.logicalBytes, descriptor.chunkCount),
  });
};

const readEntityTreeNode = async (
  ctx: ExplorerCtx,
  viewDb: RuntimeDbLike,
  entityId: string,
  rest: readonly string[],
  baseCrumbs: readonly MerkleBreadcrumb[],
): Promise<MerkleExplorerNodeResponse> => {
  assertMaxParts(rest, 3, 'entity tree nodeId');
  const namespace = rest[0] ?? '';
  const nsTag = Object.hasOwn(ENTITY_COLLECTION_NAMESPACE_TAG, namespace)
    ? (ENTITY_COLLECTION_NAMESPACE_TAG as Record<string, number>)[namespace]
    : undefined;
  if (typeof nsTag !== 'number') {
    throw new MerkleExplorerError('E_BAD_QUERY', `unknown entity tree namespace: ${namespace}`);
  }
  const treeNodeId = `entity:${entityId}:tree:${namespace}`;
  const treeCrumbs = [...baseCrumbs, { nodeId: treeNodeId, label: namespace, kind: 'radix-branch' as const, hash: null }];
  const mode = rest[1] ?? 'b';
  const hex = rest[2] ?? '';
  if (mode === 'b') {
    const path = unpackPathHex(hex, 'entity branch path');
    const key = keyLiveEntityBranch(entityId, nsTag, path);
    const raw = await readRawOrNull(viewDb, key);
    const physKey = physicalKeyFor(ctx, key);
    if (path.length === 0) {
      const entityRaw = await readRawOrNull(viewDb, keyLiveEntity(entityId));
      const treeMeta = entityRaw ? decodeEntityGraphManifest(entityRaw).trees.find(t => t.namespace === namespace) : undefined;
      if (!raw) {
        if (treeMeta && treeMeta.leafCount === 0) {
          return makeEmptyRadixRootResponse(ctx, {
            nodeId: treeNodeId,
            label: `${namespace} (empty)`,
            breadcrumbs: [...baseCrumbs, { nodeId: treeNodeId, label: namespace, kind: 'radix-branch', hash: treeMeta.rootHash }],
            hash: treeMeta.rootHash,
            tag: physicalTagFor(ctx, KEY_LIVE_ENTITY_BRANCH),
            physicalKey: physKey,
          });
        }
        throw new MerkleExplorerError('E_NOT_FOUND', `entity branch not found: ${namespace}`);
      }
      const branch = decodeRadixBranchRecord(decodeBuffer(raw), path, 'entity');
      const rootHash = treeMeta?.rootHash ?? null;
      return makeBaseResponse(ctx, {
        nodeId: treeNodeId,
        kind: 'radix-branch',
        label: `${namespace} branch (0 nibbles)`,
        breadcrumbs: [...baseCrumbs, { nodeId: treeNodeId, label: namespace, kind: 'radix-branch', hash: rootHash }],
        hash: rootHash,
        tag: physicalTagFor(ctx, KEY_LIVE_ENTITY_BRANCH),
        physicalKeyHex: `0x${physKey.toString('hex')}`,
        physicalBytes: raw.byteLength,
        logicalBytes: raw.byteLength,
        chunkCount: 0,
        path,
        leafCount: treeMeta?.leafCount ?? null,
        children: radixChildrenToSummaries(treeNodeId, branch.children),
        nextCursor: null,
        rawHex: toRawHexPreview(raw),
        decoded: branch,
      });
    }
    if (!raw) throw new MerkleExplorerError('E_NOT_FOUND', `entity branch not found: ${namespace}`);
    const branch = decodeRadixBranchRecord(decodeBuffer(raw), path, 'entity');
    const { breadcrumbs } = await walkRadixAncestors({
      baseBreadcrumbs: treeCrumbs,
      treeNodeId,
      targetPath: path,
      readBranchChildren: async p => {
        const row = await readRawOrNull(viewDb, keyLiveEntityBranch(entityId, nsTag, p));
        return row ? decodeRadixBranchRecord(decodeBuffer(row), p, 'entity').children : null;
      },
    });
    return makeBaseResponse(ctx, {
      nodeId: `${treeNodeId}:b:${hex}`,
      kind: 'radix-branch',
      label: `${namespace} branch (${path.length} nibbles)`,
      breadcrumbs,
      hash: breadcrumbs[breadcrumbs.length - 1]?.hash ?? null,
      tag: physicalTagFor(ctx, KEY_LIVE_ENTITY_BRANCH),
      physicalKeyHex: `0x${physKey.toString('hex')}`,
      physicalBytes: raw.byteLength,
      logicalBytes: raw.byteLength,
      chunkCount: 0,
      path,
      leafCount: null,
      children: radixChildrenToSummaries(treeNodeId, branch.children),
      nextCursor: null,
      rawHex: toRawHexPreview(raw),
      decoded: branch,
    });
  }
  if (mode === 'l') {
    const keyBytes = parseHexBytes(hex, 'entity leaf key');
    const key = keyLiveEntityLeaf(entityId, nsTag, keyBytes);
    const raw = await readRawOrNull(viewDb, key);
    if (!raw) throw new MerkleExplorerError('E_NOT_FOUND', `entity leaf not found: ${namespace}`);
    const path = radixMerklePathSlots(keyBytes, 16);
    const { breadcrumbs, edgeHash } = await walkRadixAncestors({
      baseBreadcrumbs: treeCrumbs,
      treeNodeId,
      targetPath: path,
      targetKind: 'leaf',
      readBranchChildren: async p => {
        const row = await readRawOrNull(viewDb, keyLiveEntityBranch(entityId, nsTag, p));
        return row ? decodeRadixBranchRecord(decodeBuffer(row), p, 'entity').children : null;
      },
    });
    if (!edgeHash) {
      throw new Error(`STORAGE_MERKLE_EXPLORER_LEAF_EDGE_MISSING:entity:${namespace}:${shortHex(hex)}`);
    }
    const hash = edgeHash;
    const redactedValue = redactMerkleValue(decodeBuffer(raw), ctx.includeSecrets);
    breadcrumbs.push({ nodeId: `${treeNodeId}:l:${hex}`, label: 'Leaf', kind: 'radix-leaf', hash });
    const physKey = physicalKeyFor(ctx, key);
    return makeBaseResponse(ctx, {
      nodeId: `${treeNodeId}:l:${hex}`,
      kind: 'radix-leaf',
      label: `${namespace} leaf`,
      breadcrumbs,
      hash,
      tag: physicalTagFor(ctx, KEY_LIVE_ENTITY_LEAF),
      physicalKeyHex: `0x${physKey.toString('hex')}`,
      physicalBytes: raw.byteLength,
      logicalBytes: raw.byteLength,
      chunkCount: 0,
      path,
      leafCount: 1,
      children: [],
      nextCursor: null,
      rawHex: redactedValue.redacted ? null : toRawHexPreview(raw),
      decoded: boundDecodedPayload(redactedValue.value, raw.byteLength, 0),
    });
  }
  throw new MerkleExplorerError('E_BAD_QUERY', `invalid entity tree mode: ${mode}`);
};

const readEntityBoardNode = async (
  ctx: ExplorerCtx,
  entityId: string,
  rest: readonly string[],
  baseCrumbs: readonly MerkleBreadcrumb[],
): Promise<MerkleExplorerNodeResponse> => {
  const boardNodeId = `entity:${entityId}:board`;
  const boardCrumbs = [...baseCrumbs, { nodeId: boardNodeId, label: 'Board', kind: 'section' as const, hash: null }];
  if (rest.length === 0) {
    const livePrefix = keyCertifiedBoardNodePrefix(entityId);
    const prefix = physicalKeyFor(ctx, livePrefix);
    const { keys, nextCursor } = await paginatePrefix(ctx.db, prefix, ctx.cursor, ctx.limit);
    const children: MerkleChildSummary[] = keys.map(key => {
      const liveKey = ctx.source === 'live' ? key : key.subarray(9);
      const parsed = parseCertifiedBoardPathNodeKey(liveKey);
      const pathHex = liveKey.subarray(33).toString('hex');
      const label = parsed.path.kind === 'branch'
        ? `bit ${parsed.path.bit} · ${shortHex(parsed.path.representativeKey)}`
        : `leaf · ${shortHex(parsed.path.key)}`;
      return {
        nodeId: `${boardNodeId}:n:${pathHex}`,
        label,
        kind: parsed.path.kind === 'branch' ? 'binary-branch' : 'binary-leaf',
        hash: null,
      };
    });
    return makeBaseResponse(ctx, {
      nodeId: boardNodeId,
      kind: 'section',
      label: `Certified board nodes (${children.length}${nextCursor ? '+' : ''})`,
      breadcrumbs: boardCrumbs,
      hash: null,
      tag: physicalTagFor(ctx, KEY_CERTIFIED_BOARD_NODE),
      physicalKeyHex: `0x${prefix.toString('hex')}`,
      physicalBytes: 0,
      logicalBytes: 0,
      chunkCount: 0,
      path: null,
      leafCount: null,
      children,
      nextCursor,
      rawHex: null,
      decoded: { count: children.length, hasMore: nextCursor !== null, ...liveHeadSkewMeta(ctx) },
    });
  }
  if (rest[0] === 'n') {
    assertMaxParts(rest, 2, 'certified board nodeId');
    const pathBytes = parseHexBytes(rest[1] ?? '', 'board node path');
    let binaryPath: ReturnType<typeof parseBinaryPatriciaStoragePath>;
    try {
      binaryPath = parseBinaryPatriciaStoragePath(pathBytes, 'MERKLE_EXPLORER_BOARD');
    } catch (cause) {
      throw new MerkleExplorerError('E_BAD_QUERY', `invalid board node path: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
    const liveKey = keyCertifiedBoardPathNode(entityId, binaryPath);
    const dbKey = physicalKeyFor(ctx, liveKey);
    const raw = await readRawOrNull(ctx.db, dbKey);
    if (!raw) throw new MerkleExplorerError('E_NOT_FOUND', 'certified board node not found');
    const decoded = validatePersistedCertifiedBoardPathNode(decodeBuffer(raw));
    const nodeId = `${boardNodeId}:n:${rest[1] ?? ''}`;
    const nodeKind = binaryPath.kind === 'branch' ? 'binary-branch' as const : 'binary-leaf' as const;
    const nodeLabel = binaryPath.kind === 'branch'
      ? `Board branch (bit ${binaryPath.bit})`
      : `Board leaf ${shortHex(binaryPath.key)}`;
    const crumbLabel = binaryPath.kind === 'branch' ? `bit ${binaryPath.bit}` : 'leaf';
    const leafCount = binaryPath.kind === 'branch' ? null : 1;
    return makeBaseResponse(ctx, {
      nodeId,
      kind: nodeKind,
      label: nodeLabel,
      breadcrumbs: [...boardCrumbs, { nodeId, label: crumbLabel, kind: nodeKind, hash: decoded.hash }],
      hash: decoded.hash,
      tag: physicalTagFor(ctx, KEY_CERTIFIED_BOARD_NODE),
      physicalKeyHex: `0x${dbKey.toString('hex')}`,
      physicalBytes: raw.byteLength,
      logicalBytes: raw.byteLength,
      chunkCount: 0,
      path: null,
      leafCount,
      children: [],
      nextCursor: null,
      rawHex: toRawHexPreview(raw),
      decoded: ctx.source === 'live' && ctx.head.latestHeight !== ctx.height
        ? { node: decoded, ...liveHeadSkewMeta(ctx) }
        : decoded,
    });
  }
  throw new MerkleExplorerError('E_BAD_QUERY', `invalid board node selector: ${String(rest[0])}`);
};

const readAccountsList = async (
  ctx: ExplorerCtx,
  entityId: string,
  baseCrumbs: readonly MerkleBreadcrumb[],
): Promise<MerkleExplorerNodeResponse> => {
  const prefix = ctx.source === 'live'
    ? keyLiveAccountPrefix(entityId)
    : keySnapshotAccountPrefix(ctx.height, entityId);
  const { keys, nextCursor } = await paginatePrefix(ctx.db, prefix, ctx.cursor, ctx.limit);
  const children: MerkleChildSummary[] = keys.map(key => {
    const peerId = ctx.source === 'live'
      ? parseLiveAccountKey(key).counterpartyId
      : parseSnapshotAccountKey(key).counterpartyId;
    return { nodeId: `account:${entityId}:${peerId}`, label: `Account ${shortHex(peerId)}`, kind: 'manifest', hash: null };
  });
  const nodeId = `entity:${entityId}:accounts`;
  return makeBaseResponse(ctx, {
    nodeId,
    kind: 'section',
    label: `Accounts (${children.length}${nextCursor ? '+' : ''})`,
    breadcrumbs: [...baseCrumbs, { nodeId, label: 'Accounts', kind: 'section', hash: null }],
    hash: null,
    tag: ctx.source === 'live' ? KEY_LIVE_ACCOUNT : 0x32,
    physicalKeyHex: `0x${prefix.toString('hex')}`,
    physicalBytes: 0,
    logicalBytes: 0,
    chunkCount: 0,
    path: null,
    leafCount: null,
    children,
    nextCursor,
    rawHex: null,
    decoded: { count: children.length, hasMore: nextCursor !== null },
  });
};

const readAccountNode = async (ctx: ExplorerCtx, parts: readonly string[]): Promise<MerkleExplorerNodeResponse> => {
  const entityId = requireEntityId(parts[1] ?? '', 'entityId');
  const peerId = requireEntityId(parts[2] ?? '', 'counterpartyId');
  const viewDb = ctx.source === 'live' ? ctx.db : createSnapshotAccountGraphView(ctx.db, ctx.height);
  const accountRootKey = keyLiveAccount(entityId, peerId);
  const accountNodeId = `account:${entityId}:${peerId}`;
  const baseCrumbs: MerkleBreadcrumb[] = [
    ROOT_CRUMB,
    { nodeId: 'entities', label: 'Entities', kind: 'section', hash: null },
    { nodeId: `entity:${entityId}`, label: shortHex(entityId), kind: 'manifest', hash: null },
    { nodeId: `entity:${entityId}:accounts`, label: 'Accounts', kind: 'section', hash: null },
    { nodeId: accountNodeId, label: shortHex(peerId), kind: 'manifest', hash: null },
  ];

  if (parts.length === 3) {
    const raw = await readRawOrNull(viewDb, accountRootKey);
    if (!raw) throw new MerkleExplorerError('E_NOT_FOUND', `account not found: ${entityId}:${peerId}`);
    const manifest = decodeAccountGraphManifest(raw);
    const children: MerkleChildSummary[] = [
      ...manifest.trees.map(tree => ({
        nodeId: `${accountNodeId}:tree:${tree.namespace}`,
        label: `tree:${tree.namespace} (${tree.leafCount} leaves)`,
        kind: 'radix-branch' as const,
        hash: tree.rootHash,
        leafCount: tree.leafCount,
      })),
      ...manifest.fields.map(field => ({
        nodeId: `${accountNodeId}:field:${field.tag}`,
        label: `field:${field.field} (tag ${field.tag})`,
        kind: 'field' as const,
        hash: field.valueHash,
        byteLength: field.byteLength,
      })),
    ];
    return makeBaseResponse(ctx, {
      nodeId: accountNodeId,
      kind: 'manifest',
      label: `Account ${shortHex(entityId)} ↔ ${shortHex(peerId)}`,
      breadcrumbs: baseCrumbs,
      hash: computeIntegrityDigest(raw),
      tag: ctx.source === 'live' ? KEY_LIVE_ACCOUNT : 0x32,
      physicalKeyHex: `0x${(ctx.source === 'live' ? accountRootKey : keySnapshotAccount(ctx.height, entityId, peerId)).toString('hex')}`,
      physicalBytes: raw.byteLength,
      logicalBytes: raw.byteLength,
      chunkCount: 0,
      path: null,
      leafCount: null,
      children,
      nextCursor: null,
      rawHex: toRawHexPreview(raw),
      decoded: manifest,
    });
  }
  const sub = parts[3];
  if (sub === 'field') {
    assertMaxParts(parts, 5, 'account field nodeId');
    return readAccountFieldNode(ctx, viewDb, entityId, peerId, accountRootKey, parseStrictTag(parts[4], 'account'), baseCrumbs);
  }
  if (sub === 'tree') return readAccountTreeNode(ctx, viewDb, entityId, peerId, parts.slice(4), baseCrumbs);
  throw new MerkleExplorerError('E_BAD_QUERY', `invalid account subnode: ${String(sub)}`);
};

const readAccountFieldNode = async (
  ctx: ExplorerCtx,
  viewDb: RuntimeDbLike,
  entityId: string,
  peerId: string,
  accountRootKey: Buffer,
  tag: number,
  baseCrumbs: readonly MerkleBreadcrumb[],
): Promise<MerkleExplorerNodeResponse> => {
  const fieldName = STORAGE_ACCOUNT_FIELD_BY_TAG.get(tag);
  if (!fieldName) throw new MerkleExplorerError('E_BAD_QUERY', `unknown account field tag: ${String(tag)}`);
  const rootRaw = await readRawOrNull(viewDb, accountRootKey);
  if (!rootRaw) throw new MerkleExplorerError('E_NOT_FOUND', 'account manifest missing');
  const descriptor = decodeAccountGraphManifest(rootRaw).fields.find(f => f.tag === tag);
  if (!descriptor) throw new MerkleExplorerError('E_NOT_FOUND', `account field not present: ${fieldName}`);
  const stats = await readFieldRowStats(
    viewDb,
    'ACCOUNT',
    t => keyLiveAccountField(entityId, peerId, t),
    (t, idx) => keyLiveAccountFieldChunk(entityId, peerId, t, idx),
    descriptor,
  );
  const nameRedacted = !ctx.includeSecrets && isSecretKey(fieldName);
  const redactedValue = nameRedacted
    ? { value: REDACTED_SECRET_SEED, redacted: true }
    : redactMerkleValue(decodeBuffer(stats.rawBytes), ctx.includeSecrets);
  const physKey = physicalKeyFor(
    ctx,
    descriptor.chunkCount > 0
      ? keyLiveAccountFieldChunk(entityId, peerId, tag, 0)
      : keyLiveAccountField(entityId, peerId, tag),
  );
  const nodeId = `account:${entityId}:${peerId}:field:${tag}`;
  return makeBaseResponse(ctx, {
    nodeId,
    kind: 'field',
    label: `Account field: ${fieldName}`,
    breadcrumbs: [...baseCrumbs, { nodeId, label: fieldName, kind: 'field', hash: descriptor.valueHash }],
    hash: descriptor.valueHash,
    tag: physicalTagFor(ctx, KEY_LIVE_ACCOUNT_FIELD),
    physicalKeyHex: `0x${physKey.toString('hex')}`,
    physicalBytes: stats.maxPhysicalBytes,
    logicalBytes: stats.logicalBytes,
    chunkCount: descriptor.chunkCount,
    path: null,
    leafCount: null,
    children: [],
    nextCursor: null,
    rawHex: redactedValue.redacted ? null : toRawHexPreview(stats.rawBytes),
    decoded: boundDecodedPayload(redactedValue.value, stats.logicalBytes, descriptor.chunkCount),
  });
};

const readAccountTreeNode = async (
  ctx: ExplorerCtx,
  viewDb: RuntimeDbLike,
  entityId: string,
  peerId: string,
  rest: readonly string[],
  baseCrumbs: readonly MerkleBreadcrumb[],
): Promise<MerkleExplorerNodeResponse> => {
  assertMaxParts(rest, 3, 'account tree nodeId');
  const namespace = rest[0] ?? '';
  const nsTag = Object.hasOwn(ACCOUNT_TREE_NAMESPACE_TAG, namespace)
    ? (ACCOUNT_TREE_NAMESPACE_TAG as Record<string, number>)[namespace]
    : undefined;
  if (typeof nsTag !== 'number') {
    throw new MerkleExplorerError('E_BAD_QUERY', `unknown account tree namespace: ${namespace}`);
  }
  const treeNodeId = `account:${entityId}:${peerId}:tree:${namespace}`;
  const treeCrumbs = [...baseCrumbs, { nodeId: treeNodeId, label: namespace, kind: 'radix-branch' as const, hash: null }];
  const mode = rest[1] ?? 'b';
  const hex = rest[2] ?? '';
  if (mode === 'b') {
    const path = unpackPathHex(hex, 'account branch path');
    const key = keyLiveAccountBranch(entityId, peerId, nsTag, path);
    const raw = await readRawOrNull(viewDb, key);
    const physKey = physicalKeyFor(ctx, key);
    if (path.length === 0) {
      const accountRaw = await readRawOrNull(viewDb, keyLiveAccount(entityId, peerId));
      const treeMeta = accountRaw ? decodeAccountGraphManifest(accountRaw).trees.find(t => t.namespace === namespace) : undefined;
      if (!raw) {
        if (treeMeta && treeMeta.leafCount === 0) {
          return makeEmptyRadixRootResponse(ctx, {
            nodeId: treeNodeId,
            label: `${namespace} (empty)`,
            breadcrumbs: [...baseCrumbs, { nodeId: treeNodeId, label: namespace, kind: 'radix-branch', hash: treeMeta.rootHash }],
            hash: treeMeta.rootHash,
            tag: physicalTagFor(ctx, KEY_LIVE_ACCOUNT_BRANCH),
            physicalKey: physKey,
          });
        }
        throw new MerkleExplorerError('E_NOT_FOUND', `account branch not found: ${namespace}`);
      }
      const branch = decodeRadixBranchRecord(decodeBuffer(raw), path, 'account');
      const rootHash = treeMeta?.rootHash ?? null;
      return makeBaseResponse(ctx, {
        nodeId: treeNodeId,
        kind: 'radix-branch',
        label: `${namespace} branch (0 nibbles)`,
        breadcrumbs: [...baseCrumbs, { nodeId: treeNodeId, label: namespace, kind: 'radix-branch', hash: rootHash }],
        hash: rootHash,
        tag: physicalTagFor(ctx, KEY_LIVE_ACCOUNT_BRANCH),
        physicalKeyHex: `0x${physKey.toString('hex')}`,
        physicalBytes: raw.byteLength,
        logicalBytes: raw.byteLength,
        chunkCount: 0,
        path,
        leafCount: treeMeta?.leafCount ?? null,
        children: radixChildrenToSummaries(treeNodeId, branch.children),
        nextCursor: null,
        rawHex: toRawHexPreview(raw),
        decoded: branch,
      });
    }
    if (!raw) throw new MerkleExplorerError('E_NOT_FOUND', `account branch not found: ${namespace}`);
    const branch = decodeRadixBranchRecord(decodeBuffer(raw), path, 'account');
    const { breadcrumbs } = await walkRadixAncestors({
      baseBreadcrumbs: treeCrumbs,
      treeNodeId,
      targetPath: path,
      readBranchChildren: async p => {
        const row = await readRawOrNull(viewDb, keyLiveAccountBranch(entityId, peerId, nsTag, p));
        return row ? decodeRadixBranchRecord(decodeBuffer(row), p, 'account').children : null;
      },
    });
    return makeBaseResponse(ctx, {
      nodeId: `${treeNodeId}:b:${hex}`,
      kind: 'radix-branch',
      label: `${namespace} branch (${path.length} nibbles)`,
      breadcrumbs,
      hash: breadcrumbs[breadcrumbs.length - 1]?.hash ?? null,
      tag: physicalTagFor(ctx, KEY_LIVE_ACCOUNT_BRANCH),
      physicalKeyHex: `0x${physKey.toString('hex')}`,
      physicalBytes: raw.byteLength,
      logicalBytes: raw.byteLength,
      chunkCount: 0,
      path,
      leafCount: null,
      children: radixChildrenToSummaries(treeNodeId, branch.children),
      nextCursor: null,
      rawHex: toRawHexPreview(raw),
      decoded: branch,
    });
  }
  if (mode === 'l') {
    const keyBytes = parseHexBytes(hex, 'account leaf key');
    const key = keyLiveAccountLeaf(entityId, peerId, nsTag, keyBytes);
    const raw = await readRawOrNull(viewDb, key);
    if (!raw) throw new MerkleExplorerError('E_NOT_FOUND', `account leaf not found: ${namespace}`);
    const path = radixMerklePathSlots(keyBytes, 16);
    const { breadcrumbs, edgeHash } = await walkRadixAncestors({
      baseBreadcrumbs: treeCrumbs,
      treeNodeId,
      targetPath: path,
      targetKind: 'leaf',
      readBranchChildren: async p => {
        const row = await readRawOrNull(viewDb, keyLiveAccountBranch(entityId, peerId, nsTag, p));
        return row ? decodeRadixBranchRecord(decodeBuffer(row), p, 'account').children : null;
      },
    });
    if (!edgeHash) {
      throw new Error(`STORAGE_MERKLE_EXPLORER_LEAF_EDGE_MISSING:account:${namespace}:${shortHex(hex)}`);
    }
    const hash = edgeHash;
    const redactedValue = redactMerkleValue(decodeBuffer(raw), ctx.includeSecrets);
    breadcrumbs.push({ nodeId: `${treeNodeId}:l:${hex}`, label: 'Leaf', kind: 'radix-leaf', hash });
    const physKey = physicalKeyFor(ctx, key);
    return makeBaseResponse(ctx, {
      nodeId: `${treeNodeId}:l:${hex}`,
      kind: 'radix-leaf',
      label: `${namespace} leaf`,
      breadcrumbs,
      hash,
      tag: physicalTagFor(ctx, KEY_LIVE_ACCOUNT_LEAF),
      physicalKeyHex: `0x${physKey.toString('hex')}`,
      physicalBytes: raw.byteLength,
      logicalBytes: raw.byteLength,
      chunkCount: 0,
      path,
      leafCount: 1,
      children: [],
      nextCursor: null,
      rawHex: redactedValue.redacted ? null : toRawHexPreview(raw),
      decoded: boundDecodedPayload(redactedValue.value, raw.byteLength, 0),
    });
  }
  throw new MerkleExplorerError('E_BAD_QUERY', `invalid account tree mode: ${mode}`);
};

const readBooksList = async (
  ctx: ExplorerCtx,
  entityId: string,
  baseCrumbs: readonly MerkleBreadcrumb[],
): Promise<MerkleExplorerNodeResponse> => {
  const prefix = ctx.source === 'live'
    ? keyLiveBookPrefix(entityId)
    : keySnapshotBookPrefix(ctx.height, entityId);
  const { keys, nextCursor } = await paginatePrefix(ctx.db, prefix, ctx.cursor, ctx.limit);
  const children: MerkleChildSummary[] = keys.map(key => {
    const parsed = parseLiveBookKey(key, ctx.source === 'live' ? 1 : 9);
    return {
      nodeId: `book:${entityId}:${encodeURIComponent(parsed.pairId)}`,
      label: `Book ${parsed.pairId}`,
      kind: 'manifest',
      hash: null,
    };
  });
  const nodeId = `entity:${entityId}:books`;
  return makeBaseResponse(ctx, {
    nodeId,
    kind: 'section',
    label: `Orderbooks (${children.length}${nextCursor ? '+' : ''})`,
    breadcrumbs: [...baseCrumbs, { nodeId, label: 'Books', kind: 'section', hash: null }],
    hash: null,
    tag: ctx.source === 'live' ? KEY_LIVE_BOOK : 0x33,
    physicalKeyHex: `0x${prefix.toString('hex')}`,
    physicalBytes: 0,
    logicalBytes: 0,
    chunkCount: 0,
    path: null,
    leafCount: null,
    children,
    nextCursor,
    rawHex: null,
    decoded: { count: children.length, hasMore: nextCursor !== null },
  });
};

const readBookNode = async (ctx: ExplorerCtx, parts: readonly string[]): Promise<MerkleExplorerNodeResponse> => {
  const entityId = requireEntityId(parts[1] ?? '', 'entityId');
  const encodedPairId = parts[2] ?? '';
  let pairId = '';
  try {
    pairId = decodeURIComponent(encodedPairId);
  } catch {
    throw new MerkleExplorerError('E_BAD_QUERY', 'book pairId encoding is invalid');
  }
  if (!pairId) throw new MerkleExplorerError('E_BAD_QUERY', 'book pairId is required');
  if (Buffer.byteLength(pairId, 'utf8') > 0xffff) {
    throw new MerkleExplorerError('E_BAD_QUERY', 'book pairId exceeds 65535 UTF-8 bytes');
  }
  const viewDb = ctx.source === 'live' ? ctx.db : createSnapshotBookGraphView(ctx.db, ctx.height);
  const bookNodeId = `book:${entityId}:${encodedPairId}`;
  const baseCrumbs: MerkleBreadcrumb[] = [
    ROOT_CRUMB,
    { nodeId: 'entities', label: 'Entities', kind: 'section', hash: null },
    { nodeId: `entity:${entityId}`, label: shortHex(entityId), kind: 'manifest', hash: null },
    { nodeId: `entity:${entityId}:books`, label: 'Books', kind: 'section', hash: null },
    { nodeId: bookNodeId, label: pairId, kind: 'manifest', hash: null },
  ];
  if (parts.length === 3) {
    const key = keyLiveBook(entityId, pairId);
    const raw = await readRawOrNull(viewDb, key);
    if (!raw) throw new MerkleExplorerError('E_NOT_FOUND', `book not found: ${pairId}`);
    const header = decodeStorageBookHeader(decodeBuffer(raw));
    return makeBaseResponse(ctx, {
      nodeId: bookNodeId,
      kind: 'manifest',
      label: `Orderbook ${pairId}`,
      breadcrumbs: baseCrumbs,
      hash: header.commitmentHash,
      tag: ctx.source === 'live' ? KEY_LIVE_BOOK : 0x33,
      physicalKeyHex: `0x${(ctx.source === 'live' ? key : keySnapshotBook(ctx.height, entityId, pairId)).toString('hex')}`,
      physicalBytes: raw.byteLength,
      logicalBytes: raw.byteLength,
      chunkCount: 0,
      path: null,
      leafCount: header.bidLeafCount + header.askLeafCount,
      children: [
        { nodeId: `${bookNodeId}:side:0`, label: `Bids (${header.bidLeafCount} pages)`, kind: 'radix-branch', hash: header.bidRootHash, leafCount: header.bidLeafCount },
        { nodeId: `${bookNodeId}:side:1`, label: `Asks (${header.askLeafCount} pages)`, kind: 'radix-branch', hash: header.askRootHash, leafCount: header.askLeafCount },
      ],
      nextCursor: null,
      rawHex: toRawHexPreview(raw),
      decoded: header,
    });
  }
  if (parts[3] === 'side') {
    const rawSide = parts[4] ?? '';
    if (rawSide !== '0' && rawSide !== '1') {
      throw new MerkleExplorerError('E_BAD_QUERY', 'book side must be 0 or 1');
    }
    const sideNum: 0 | 1 = rawSide === '0' ? 0 : 1;
    return readBookSideNode(ctx, viewDb, entityId, pairId, encodedPairId, sideNum, parts.slice(5), baseCrumbs);
  }
  throw new MerkleExplorerError('E_BAD_QUERY', `invalid book subnode: ${String(parts[3])}`);
};

const readBookSideNode = async (
  ctx: ExplorerCtx,
  viewDb: RuntimeDbLike,
  entityId: string,
  pairId: string,
  encodedPairId: string,
  side: 0 | 1,
  rest: readonly string[],
  baseCrumbs: readonly MerkleBreadcrumb[],
): Promise<MerkleExplorerNodeResponse> => {
  assertMaxParts(rest, 2, 'book side nodeId');
  const sideLabel = side === 0 ? 'Bids' : 'Asks';
  const sideNodeId = `book:${entityId}:${encodedPairId}:side:${side}`;
  const sideCrumbs = [...baseCrumbs, { nodeId: sideNodeId, label: sideLabel, kind: 'radix-branch' as const, hash: null }];
  const mode = rest[0] ?? 'b';
  const hex = rest[1] ?? '';
  if (mode === 'b') {
    const path = unpackPathHex(hex, 'book branch path');
    const key = keyLiveBookBranch(entityId, pairId, side, path);
    const raw = await readRawOrNull(viewDb, key);
    const physKey = physicalKeyFor(ctx, key);
    if (path.length === 0) {
      const bookRaw = await readRawOrNull(viewDb, keyLiveBook(entityId, pairId));
      const header = bookRaw ? decodeStorageBookHeader(decodeBuffer(bookRaw)) : null;
      const sideLeafCount = header ? (side === 0 ? header.bidLeafCount : header.askLeafCount) : null;
      const sideRootHash = header ? (side === 0 ? header.bidRootHash : header.askRootHash) : null;
      if (!raw) {
        if (sideLeafCount === 0) {
          return makeEmptyRadixRootResponse(ctx, {
            nodeId: sideNodeId,
            label: `${pairId} ${sideLabel} (empty)`,
            breadcrumbs: [...baseCrumbs, { nodeId: sideNodeId, label: sideLabel, kind: 'radix-branch', hash: sideRootHash }],
            hash: sideRootHash,
            tag: physicalTagFor(ctx, KEY_LIVE_BOOK_BRANCH),
            physicalKey: physKey,
          });
        }
        throw new MerkleExplorerError('E_NOT_FOUND', `book ${sideLabel} branch not found`);
      }
      const branch = decodeRadixBranchRecord(decodeBuffer(raw), path, 'book');
      return makeBaseResponse(ctx, {
        nodeId: sideNodeId,
        kind: 'radix-branch',
        label: `${pairId} ${sideLabel} branch (0 nibbles)`,
        breadcrumbs: [...baseCrumbs, { nodeId: sideNodeId, label: sideLabel, kind: 'radix-branch', hash: sideRootHash }],
        hash: sideRootHash,
        tag: physicalTagFor(ctx, KEY_LIVE_BOOK_BRANCH),
        physicalKeyHex: `0x${physKey.toString('hex')}`,
        physicalBytes: raw.byteLength,
        logicalBytes: raw.byteLength,
        chunkCount: 0,
        path,
        leafCount: sideLeafCount,
        children: radixChildrenToSummaries(sideNodeId, branch.children),
        nextCursor: null,
        rawHex: toRawHexPreview(raw),
        decoded: branch,
      });
    }
    if (!raw) throw new MerkleExplorerError('E_NOT_FOUND', `book ${sideLabel} branch not found`);
    const branch = decodeRadixBranchRecord(decodeBuffer(raw), path, 'book');
    const { breadcrumbs } = await walkRadixAncestors({
      baseBreadcrumbs: sideCrumbs,
      treeNodeId: sideNodeId,
      targetPath: path,
      readBranchChildren: async p => {
        const row = await readRawOrNull(viewDb, keyLiveBookBranch(entityId, pairId, side, p));
        return row ? decodeRadixBranchRecord(decodeBuffer(row), p, 'book').children : null;
      },
    });
    return makeBaseResponse(ctx, {
      nodeId: `${sideNodeId}:b:${hex}`,
      kind: 'radix-branch',
      label: `${pairId} ${sideLabel} branch (${path.length} nibbles)`,
      breadcrumbs,
      hash: breadcrumbs[breadcrumbs.length - 1]?.hash ?? null,
      tag: physicalTagFor(ctx, KEY_LIVE_BOOK_BRANCH),
      physicalKeyHex: `0x${physKey.toString('hex')}`,
      physicalBytes: raw.byteLength,
      logicalBytes: raw.byteLength,
      chunkCount: 0,
      path,
      leafCount: null,
      children: radixChildrenToSummaries(sideNodeId, branch.children),
      nextCursor: null,
      rawHex: toRawHexPreview(raw),
      decoded: branch,
    });
  }
  if (mode === 'l') {
    const keyBytes = parseHexBytes(hex, 'book leaf key');
    const key = keyLiveBookLeaf(entityId, pairId, side, keyBytes);
    const raw = await readRawOrNull(viewDb, key);
    if (!raw) throw new MerkleExplorerError('E_NOT_FOUND', `book ${sideLabel} leaf not found`);
    const pageKey = decodeBookPricePageKey(keyBytes);
    const page: BookPricePage = decodeBookPricePage(decodeBuffer(raw));
    const path = radixMerklePathSlots(keyBytes, 16);
    const { breadcrumbs, edgeHash } = await walkRadixAncestors({
      baseBreadcrumbs: sideCrumbs,
      treeNodeId: sideNodeId,
      targetPath: path,
      targetKind: 'leaf',
      readBranchChildren: async p => {
        const row = await readRawOrNull(viewDb, keyLiveBookBranch(entityId, pairId, side, p));
        return row ? decodeRadixBranchRecord(decodeBuffer(row), p, 'book').children : null;
      },
    });
    if (!edgeHash) {
      throw new Error(`STORAGE_MERKLE_EXPLORER_LEAF_EDGE_MISSING:book:${sideLabel}:${shortHex(hex)}`);
    }
    const hash = edgeHash;
    breadcrumbs.push({ nodeId: `${sideNodeId}:l:${hex}`, label: `price=${pageKey.priceTicks}`, kind: 'radix-leaf', hash });
    const physKey = physicalKeyFor(ctx, key);
    return makeBaseResponse(ctx, {
      nodeId: `${sideNodeId}:l:${hex}`,
      kind: 'radix-leaf',
      label: `${pairId} ${sideLabel} page (price=${pageKey.priceTicks} #${pageKey.pageSequence})`,
      breadcrumbs,
      hash,
      tag: physicalTagFor(ctx, KEY_LIVE_BOOK_LEAF),
      physicalKeyHex: `0x${physKey.toString('hex')}`,
      physicalBytes: raw.byteLength,
      logicalBytes: raw.byteLength,
      chunkCount: 0,
      path,
      leafCount: 1,
      children: [],
      nextCursor: null,
      rawHex: toRawHexPreview(raw),
      decoded: { key: pageKey, page },
    });
  }
  throw new MerkleExplorerError('E_BAD_QUERY', `invalid book side mode: ${mode}`);
};

const readWalFrameNode = async (ctx: ExplorerCtx): Promise<MerkleExplorerNodeResponse> => {
  const key = keyFrame(ctx.height);
  const meta = await readBoundedDecodedValueWithMeta(ctx.db, key);
  if (!meta) throw new MerkleExplorerError('E_NOT_FOUND', `WAL frame missing at height ${ctx.height}`);
  const frame = validateStorageFrameRecordValue(meta.decoded);
  return makeBaseResponse(ctx, {
    nodeId: 'wal:frame',
    kind: 'wal-record',
    label: `WAL frame R${ctx.height}`,
    breadcrumbs: [ROOT_CRUMB, { nodeId: 'wal:frame', label: `WAL R${ctx.height}`, kind: 'wal-record', hash: frame.frameHash }],
    hash: frame.frameHash,
    tag: KEY_FRAME,
    physicalKeyHex: `0x${key.toString('hex')}`,
    physicalBytes: meta.maxPhysicalBytes,
    logicalBytes: meta.encoded.byteLength,
    chunkCount: meta.chunkCount,
    path: null,
    leafCount: null,
    children: [],
    nextCursor: null,
    rawHex: ctx.includeSecrets ? toRawHexPreview(meta.encoded) : null,
    decoded: {
      height: frame.height,
      timestamp: frame.timestamp,
      prevFrameHash: frame.prevFrameHash,
      frameHash: frame.frameHash,
      postStateHash: frame.postStateHash,
      canonicalStateHash: frame.canonicalStateHash,
      materializedState: frame.materializedState,
      replicaMetaDigest: frame.replicaMetaDigest,
      runtimeMachineRoot: frame.runtimeMachineRoot,
      runtimeOutputCount: frame.runtimeOutputCount,
      touchedEntities: frame.touchedEntities.length,
      touchedAccounts: frame.touchedAccounts.length,
      touchedBookEntities: frame.touchedBookEntities.length,
    },
  });
};

const readReplicaMetaNode = async (ctx: ExplorerCtx, parts: readonly string[]): Promise<MerkleExplorerNodeResponse> => {
  const baseCrumbs = [ROOT_CRUMB, { nodeId: 'replica-meta', label: 'Replica meta', kind: 'section' as const, hash: null }];
  if (parts.length === 1) {
    const prefix = ctx.source === 'live' ? keyLiveReplicaMetaPrefix() : keySnapshotReplicaMetaPrefix(ctx.height);
    const { keys, nextCursor } = await paginatePrefix(ctx.db, prefix, ctx.cursor, ctx.limit);
    const offset = ctx.source === 'live' ? 1 : 9;
    const children: MerkleChildSummary[] = keys.map(key => {
      const entityId = `0x${key.subarray(offset, offset + 32).toString('hex')}`;
      const signerId = `0x${key.subarray(offset + 44, offset + 64).toString('hex')}`;
      return { nodeId: `replica-meta:${entityId}:${signerId}`, label: `${shortHex(entityId)} / ${shortHex(signerId)}`, kind: 'wal-record', hash: null };
    });
    return makeBaseResponse(ctx, {
      nodeId: 'replica-meta',
      kind: 'section',
      label: `Replica metadata (${children.length}${nextCursor ? '+' : ''})`,
      breadcrumbs: baseCrumbs,
      hash: null,
      tag: ctx.source === 'live' ? KEY_LIVE_REPLICA_META : 0x34,
      physicalKeyHex: `0x${prefix.toString('hex')}`,
      physicalBytes: 0,
      logicalBytes: 0,
      chunkCount: 0,
      path: null,
      leafCount: null,
      children,
      nextCursor,
      rawHex: null,
      decoded: { count: children.length, hasMore: nextCursor !== null, ...liveHeadSkewMeta(ctx) },
    });
  }
  assertMaxParts(parts, 3, 'replica-meta nodeId');
  const entityId = requireEntityId(parts[1] ?? '', 'entityId');
  const signerId = requireSignerId(parts[2] ?? '', 'signerId');
  const key = ctx.source === 'live'
    ? keyLiveReplicaMeta(entityId, signerId)
    : keySnapshotReplicaMeta(ctx.height, entityId, signerId);
  const raw = await readRawOrNull(ctx.db, key);
  if (!raw) throw new MerkleExplorerError('E_NOT_FOUND', `replica meta not found: ${entityId}:${signerId}`);
  const nodeId = `replica-meta:${entityId}:${signerId}`;
  const hash = computeIntegrityDigest(raw);
  const redactedValue = redactMerkleValue(decodeBuffer(raw), ctx.includeSecrets);
  return makeBaseResponse(ctx, {
    nodeId,
    kind: 'wal-record',
    label: `Replica meta ${shortHex(entityId)} / ${shortHex(signerId)}`,
    breadcrumbs: [...baseCrumbs, { nodeId, label: shortHex(entityId), kind: 'wal-record', hash }],
    hash,
    tag: ctx.source === 'live' ? KEY_LIVE_REPLICA_META : 0x34,
    physicalKeyHex: `0x${key.toString('hex')}`,
    physicalBytes: raw.byteLength,
    logicalBytes: raw.byteLength,
    chunkCount: 0,
    within10KbBudget: raw.byteLength < MAX_PHYSICAL_STORAGE_VALUE_BYTES,
    path: null,
    leafCount: null,
    children: [],
    nextCursor: null,
    rawHex: redactedValue.redacted ? null : toRawHexPreview(raw),
    decoded: ctx.source === 'live' && ctx.head.latestHeight !== ctx.height
      ? {
        meta: boundDecodedPayload(redactedValue.value, raw.byteLength, 0),
        ...liveHeadSkewMeta(ctx),
      }
      : boundDecodedPayload(redactedValue.value, raw.byteLength, 0),
  });
};

/** Resolve any single node in the live or snapshot Schema v12 Merkle graph in O(1)/O(depth). */
export const readMerkleExplorerNode = async (
  db: RuntimeDbLike,
  options: ReadMerkleExplorerOptions = {},
): Promise<MerkleExplorerNodeResponse> => {
  const head = await readStorageHead(db);
  if (!head) throw new MerkleExplorerError('E_NOT_FOUND', 'storage head not found');
  const liveHeight = head.latestMaterializedHeight > 0 ? head.latestMaterializedHeight : head.latestHeight;
  const publishedSnapshotHeight = Math.max(0, Math.floor(Number(head.latestSnapshotHeight ?? 0)));
  let height = liveHeight;
  let source: 'live' | 'snapshot' = 'live';
  const explicitSnapshotSkew = publishedSnapshotHeight > 0 &&
    options.atHeight !== undefined &&
    options.atHeight === publishedSnapshotHeight &&
    head.latestHeight > head.latestMaterializedHeight;
  if (options.atHeight !== undefined && (options.atHeight !== liveHeight || explicitSnapshotSkew)) {
    if (!Number.isSafeInteger(options.atHeight) || options.atHeight <= 0) {
      throw new MerkleExplorerError('E_BAD_QUERY', `invalid merkle explorer height: ${String(options.atHeight)}`);
    }
    if (options.atHeight > publishedSnapshotHeight) {
      throw new MerkleExplorerError(
        'E_BAD_QUERY',
        `merkle explorer height ${options.atHeight} is not published; live=${liveHeight}, publishedSnapshot=${publishedSnapshotHeight}`,
      );
    }
    const manifest = await readRawOrNull(db, keySnapshotManifest(options.atHeight));
    if (!manifest) {
      throw new MerkleExplorerError(
        'E_BAD_QUERY',
        `merkle explorer height ${options.atHeight} is not materialized; live=${liveHeight}`,
      );
    }
    height = options.atHeight;
    source = 'snapshot';
  }
  const recentSnapshots = await readRecentSnapshotHeights(db, publishedSnapshotHeight);
  const availableSnapshots = source === 'snapshot' && !recentSnapshots.includes(height)
    ? [...recentSnapshots, height].sort((a, b) => a - b)
    : recentSnapshots;
  const rawLimit = Number(options.limit);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(50, Math.floor(rawLimit))) : 25;
  const ctx: ExplorerCtx = {
    db,
    height,
    liveHeight,
    source,
    availableSnapshots,
    head,
    cursor: options.cursor?.trim() || undefined,
    limit,
    includeSecrets: options.includeSecrets === true,
  };
  const nodeId = (options.nodeId?.trim() || 'root');
  if (nodeId === 'root') return readRootNode(ctx);
  if (nodeId === 'entities') return readEntitiesList(ctx);
  if (nodeId === 'wal:frame') return readWalFrameNode(ctx);
  const parts = nodeId.split(':');
  switch (parts[0]) {
    case 'machine': return readMachineNode(ctx, parts);
    case 'entity': return readEntityNode(ctx, parts);
    case 'account': return readAccountNode(ctx, parts);
    case 'book': return readBookNode(ctx, parts);
    case 'replica-meta': return readReplicaMetaNode(ctx, parts);
    default: throw new MerkleExplorerError('E_BAD_QUERY', `unsupported merkle nodeId: ${nodeId}`);
  }
};
