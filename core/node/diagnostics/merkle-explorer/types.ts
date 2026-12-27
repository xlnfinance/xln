/** Shared DTO types, error type, and bounded-read helpers for the O(1) Merkle Explorer. */
import {
  packRadixMerklePath,
  unpackRadixMerklePath,
} from '../../../protocol/state/radix-merkle';
import {
  KEY_BOUNDED_VALUE_CHUNK,
  KEY_CERTIFIED_BOARD_NODE,
  KEY_ENTITY_CONTEXT_PAYLOAD,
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
  KEY_RUNTIME_OUTPUT_BODY,
  KEY_RUNTIME_OUTPUT_INDEX,
  KEY_SNAPSHOT_ACCOUNT,
  KEY_SNAPSHOT_BOOK,
  KEY_SNAPSHOT_ENTITY,
  KEY_SNAPSHOT_GRAPH,
  KEY_SNAPSHOT_MANIFEST,
  KEY_SNAPSHOT_REPLICA_META,
  prefixUpperBound,
} from '../../storage/keys';
import { MAX_PHYSICAL_STORAGE_VALUE_BYTES } from '../../storage/codec/bounded-value';
import { iterateKeys } from '../../storage/database/level';
import type { RuntimeDbLike } from '../../storage/types';

export type MerkleNodeKind =
  | 'runtime-root'
  | 'section'
  | 'manifest'
  | 'radix-branch'
  | 'radix-leaf'
  | 'binary-branch'
  | 'binary-leaf'
  | 'field'
  | 'wal-record';

export type MerkleBreadcrumb = Readonly<{
  nodeId: string;
  label: string;
  kind: MerkleNodeKind;
  hash: string | null;
}>;

export type MerkleChildSummary = Readonly<{
  nodeId: string;
  slot?: number;
  label: string;
  kind: MerkleNodeKind;
  hash: string | null;
  path?: readonly number[];
  leafCount?: number | null;
  byteLength?: number | null;
}>;

export type MerkleExplorerNodeResponse = Readonly<{
  height: number;
  liveHeight: number;
  source: 'live' | 'snapshot';
  availableSnapshots: readonly number[];
  nodeId: string;
  kind: MerkleNodeKind;
  label: string;
  breadcrumbs: readonly MerkleBreadcrumb[];
  hash: string | null;
  tag: number | null;
  tagName: string | null;
  physicalKeyHex: string | null;
  physicalBytes: number;
  logicalBytes: number;
  chunkCount: number;
  within10KbBudget: boolean;
  path: readonly number[] | null;
  leafCount: number | null;
  children: readonly MerkleChildSummary[];
  nextCursor: string | null;
  rawHex: string | null;
  decoded: unknown;
}>;

export type ReadMerkleExplorerOptions = Readonly<{
  nodeId?: string;
  atHeight?: number;
  cursor?: string;
  limit?: number;
  includeSecrets?: boolean;
}>;

export class MerkleExplorerError extends Error {
  constructor(
    readonly code: 'E_BAD_QUERY' | 'E_NOT_FOUND',
    message: string,
  ) {
    super(message);
    this.name = 'MerkleExplorerError';
  }
}

const MERKLE_TAG_NAMES: ReadonlyMap<number, string> = new Map([
  [KEY_FRAME, 'KEY_FRAME'],
  [KEY_BOUNDED_VALUE_CHUNK, 'KEY_BOUNDED_VALUE_CHUNK'],
  [KEY_SNAPSHOT_MANIFEST, 'KEY_SNAPSHOT_MANIFEST'],
  [KEY_RUNTIME_OUTPUT_INDEX, 'KEY_RUNTIME_OUTPUT_INDEX'],
  [KEY_ENTITY_CONTEXT_PAYLOAD, 'KEY_ENTITY_CONTEXT_PAYLOAD'],
  [KEY_RUNTIME_MACHINE_BRANCH, 'KEY_RUNTIME_MACHINE_BRANCH'],
  [KEY_RUNTIME_MACHINE_LEAF, 'KEY_RUNTIME_MACHINE_LEAF'],
  [KEY_RUNTIME_OUTPUT_BODY, 'KEY_RUNTIME_OUTPUT_BODY'],
  [0x20, 'KEY_HEAD'],
  [KEY_LIVE_ENTITY, 'KEY_LIVE_ENTITY'],
  [KEY_LIVE_ACCOUNT, 'KEY_LIVE_ACCOUNT'],
  [KEY_LIVE_BOOK, 'KEY_LIVE_BOOK'],
  [KEY_LIVE_ACCOUNT_FIELD, 'KEY_LIVE_ACCOUNT_FIELD'],
  [KEY_LIVE_REPLICA_META, 'KEY_LIVE_REPLICA_META'],
  [KEY_CERTIFIED_BOARD_NODE, 'KEY_CERTIFIED_BOARD_NODE'],
  [KEY_LIVE_BOOK_BRANCH, 'KEY_LIVE_BOOK_BRANCH'],
  [KEY_LIVE_BOOK_LEAF, 'KEY_LIVE_BOOK_LEAF'],
  [KEY_LIVE_ACCOUNT_BRANCH, 'KEY_LIVE_ACCOUNT_BRANCH'],
  [KEY_LIVE_ACCOUNT_LEAF, 'KEY_LIVE_ACCOUNT_LEAF'],
  [KEY_SNAPSHOT_ENTITY, 'KEY_SNAPSHOT_ENTITY'],
  [KEY_SNAPSHOT_ACCOUNT, 'KEY_SNAPSHOT_ACCOUNT'],
  [KEY_SNAPSHOT_BOOK, 'KEY_SNAPSHOT_BOOK'],
  [KEY_SNAPSHOT_REPLICA_META, 'KEY_SNAPSHOT_REPLICA_META'],
  [KEY_SNAPSHOT_GRAPH, 'KEY_SNAPSHOT_GRAPH'],
  [KEY_LIVE_ENTITY_FIELD, 'KEY_LIVE_ENTITY_FIELD'],
  [KEY_LIVE_ENTITY_BRANCH, 'KEY_LIVE_ENTITY_BRANCH'],
  [KEY_LIVE_ENTITY_LEAF, 'KEY_LIVE_ENTITY_LEAF'],
]);

const MAX_RAW_HEX_BYTES = MAX_PHYSICAL_STORAGE_VALUE_BYTES;

export const shortHex = (value: string | null | undefined, head = 8, tail = 4): string => {
  if (!value) return '—';
  return value.length <= head + tail + 3 ? value : `${value.slice(0, head)}…${value.slice(-tail)}`;
};

const packPathHex = (path: readonly number[]): string =>
  Buffer.from(packRadixMerklePath(16, [...path])).toString('hex');

export const parseHexBytes = (raw: string, field: string, allowEmpty = false): Buffer => {
  if (raw.length === 0 && allowEmpty) return Buffer.alloc(0);
  if (raw.length % 2 !== 0 || !/^[0-9a-f]+$/.test(raw)) {
    throw new MerkleExplorerError('E_BAD_QUERY', `${field} must be lowercase even-length hex`);
  }
  return Buffer.from(raw, 'hex');
};

export const unpackPathHex = (hex: string, field: string): number[] => {
  if (hex.length === 0) return [];
  const bytes = parseHexBytes(hex, field);
  try {
    return unpackRadixMerklePath(16, bytes);
  } catch (cause) {
    throw new MerkleExplorerError(
      'E_BAD_QUERY',
      `${field} is not a valid packed radix-16 path: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
};

const nibblesToKeyBytes = (path: readonly number[]): Buffer => {
  if (path.length % 2 !== 0) {
    throw new MerkleExplorerError('E_BAD_QUERY', `radix-16 leaf path length must be even: ${path.length}`);
  }
  const out = Buffer.allocUnsafe(path.length / 2);
  for (let index = 0; index < out.length; index += 1) {
    const high = path[index * 2];
    const low = path[index * 2 + 1];
    if (
      high === undefined || low === undefined ||
      high < 0 || high > 15 || low < 0 || low > 15
    ) {
      throw new MerkleExplorerError('E_BAD_QUERY', 'radix-16 leaf path nibble out of range');
    }
    out[index] = (high << 4) | low;
  }
  return out;
};

export const toRawHexPreview = (bytes: Buffer | Uint8Array | null): string | null => {
  if (!bytes) return null;
  const view = bytes.byteLength > MAX_RAW_HEX_BYTES ? bytes.subarray(0, MAX_RAW_HEX_BYTES) : bytes;
  return `0x${Buffer.from(view).toString('hex')}`;
};

export const requireEntityId = (value: string, field: string): string => {
  const normalized = value.toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(normalized)) {
    throw new MerkleExplorerError('E_BAD_QUERY', `${field} must be 0x + 64 hex chars`);
  }
  return normalized;
};

export const requireSignerId = (value: string, field: string): string => {
  const normalized = value.toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(normalized)) {
    throw new MerkleExplorerError('E_BAD_QUERY', `${field} must be 0x + 40 hex chars`);
  }
  return normalized;
};

export const paginatePrefix = async (
  db: RuntimeDbLike,
  prefix: Buffer,
  cursor: string | undefined,
  limit: number,
): Promise<{ keys: Buffer[]; nextCursor: string | null }> => {
  const upper = prefixUpperBound(prefix);
  const gte = cursor ? parseHexBytes(cursor, 'cursor') : prefix;
  if (gte.subarray(0, prefix.byteLength).compare(prefix) !== 0) {
    throw new MerkleExplorerError('E_BAD_QUERY', 'cursor does not match prefix');
  }
  const keys: Buffer[] = [];
  for await (const key of iterateKeys(db, { gte, ...(upper ? { lt: upper } : {}), limit: limit + 1 })) {
    keys.push(key);
    if (keys.length > limit) break;
  }
  if (keys.length <= limit) return { keys, nextCursor: null };
  const nextKey = keys[limit];
  return {
    keys: keys.slice(0, limit),
    nextCursor: nextKey ? nextKey.toString('hex') : null,
  };
};

const formatTagName = (tag: number | null): string | null =>
  tag === null ? null : MERKLE_TAG_NAMES.get(tag) ?? `UNKNOWN_0x${tag.toString(16)}`;

export const makeBaseResponse = (
  ctx: Readonly<{ height: number; liveHeight: number; source: 'live' | 'snapshot'; availableSnapshots: readonly number[] }>,
  fields: Omit<MerkleExplorerNodeResponse, 'height' | 'liveHeight' | 'source' | 'availableSnapshots' | 'within10KbBudget' | 'tagName'> & {
    within10KbBudget?: boolean;
  },
): MerkleExplorerNodeResponse => ({
  height: ctx.height,
  liveHeight: ctx.liveHeight,
  source: ctx.source,
  availableSnapshots: ctx.availableSnapshots,
  ...fields,
  tagName: formatTagName(fields.tag),
  within10KbBudget: fields.within10KbBudget ?? fields.physicalBytes < MAX_PHYSICAL_STORAGE_VALUE_BYTES,
});

export type RadixBranchChildRef = Readonly<{
  slot: number;
  kind: 'branch' | 'leaf';
  path: readonly number[];
  edgeHash: string;
}>;

export const walkRadixAncestors = async (options: Readonly<{
  baseBreadcrumbs: readonly MerkleBreadcrumb[];
  treeNodeId: string;
  targetPath: readonly number[];
  targetKind?: 'branch' | 'leaf';
  readBranchChildren: (path: readonly number[]) => Promise<readonly RadixBranchChildRef[] | null>;
}>): Promise<{ breadcrumbs: MerkleBreadcrumb[]; edgeHash: string | null }> => {
  const crumbs = [...options.baseBreadcrumbs];
  const targetKind = options.targetKind ?? 'branch';
  if (options.targetPath.length === 0) return { breadcrumbs: crumbs, edgeHash: null };
  let currentPath: number[] = [];
  for (let hop = 0; hop < 64; hop += 1) {
    const children = await options.readBranchChildren(currentPath);
    if (!children) break;
    if (targetKind === 'leaf') {
      const leafMatch = children.find(child =>
        child.kind === 'leaf' &&
        child.path.length === options.targetPath.length &&
        child.path.every((nibble, idx) => options.targetPath[idx] === nibble),
      );
      if (leafMatch) return { breadcrumbs: crumbs, edgeHash: leafMatch.edgeHash };
    }
    const match = children.find(child =>
      child.kind === 'branch' &&
      child.path.length <= options.targetPath.length &&
      child.path.every((nibble, idx) => options.targetPath[idx] === nibble),
    );
    if (!match) break;
    crumbs.push({
      nodeId: `${options.treeNodeId}:b:${packPathHex(match.path)}`,
      label: `0x${match.slot.toString(16)} branch`,
      kind: 'radix-branch',
      hash: match.edgeHash,
    });
    if (targetKind === 'branch' && match.path.length === options.targetPath.length) {
      return { breadcrumbs: crumbs, edgeHash: match.edgeHash };
    }
    currentPath = [...match.path];
  }
  return { breadcrumbs: crumbs, edgeHash: null };
};

export const radixChildrenToSummaries = (
  treeNodeId: string,
  children: readonly RadixBranchChildRef[],
): MerkleChildSummary[] => children.map(child => {
  const nodeId = child.kind === 'branch'
    ? `${treeNodeId}:b:${packPathHex(child.path)}`
    : `${treeNodeId}:l:${nibblesToKeyBytes(child.path).toString('hex')}`;
  return {
    nodeId,
    slot: child.slot,
    label: `slot 0x${child.slot.toString(16)} · ${child.kind}`,
    kind: child.kind === 'branch' ? 'radix-branch' : 'radix-leaf',
    hash: child.edgeHash,
    path: child.path,
  };
});
