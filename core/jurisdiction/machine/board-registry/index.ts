import { binaryPatriciaKeyBit, firstDifferentBinaryPatriciaBit } from '../../../protocol/state/binary-patricia';

import type { EntityState, JurisdictionConfig } from '../../../entity/types';
import type { EntityRuntimeContext } from '../../../entity/runtime-context';
import type { JurisdictionEvent } from '../../../types/jurisdiction-events';
import type {
  CertifiedBoardNodeStore,
  CertifiedBoardPatriciaNode,
  CertifiedBoardProof,
  CertifiedBoardRecord,
  CertifiedBoardRegistryState,
  CertifiedBoardSource,
} from '../../../types/entity-board-registry';

import { ethers } from 'ethers';

const ABI = ethers.AbiCoder.defaultAbiCoder();
const domain = (label: string): string => ethers.keccak256(ethers.toUtf8Bytes(label));
const STACK_DOMAIN = domain('xln.certified-board.stack.v1');
const KEY_DOMAIN = domain('xln.certified-board.key.v1');
const RECORD_DOMAIN = domain('xln.certified-board.record.v3');
const LEAF_DOMAIN = domain('xln.certified-board.leaf.v1');
const BRANCH_DOMAIN = domain('xln.certified-board.branch.v1');
export const EMPTY_CERTIFIED_BOARD_ROOT = domain('xln.certified-board.empty.v1');
const FOUNDATION_ENTITY_ID = ethers.toBeHex(1n, 32).toLowerCase();
const SOURCE_CODE: Record<CertifiedBoardSource, number> = {
  FoundationBootstrapped: 1,
  EntityRegistered: 2,
  BoardActivated: 3,
};
const normalizeChainId = (value: unknown): number => {
  const chainId = Number(value);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new Error(`CERTIFIED_BOARD_STACK_CHAIN_INVALID:${String(value)}`);
  }
  return chainId;
};

const normalizeAddress = (value: unknown, label: string): string => {
  try {
    return ethers.getAddress(String(value ?? '')).toLowerCase();
  } catch {
    throw new Error(`CERTIFIED_BOARD_STACK_${label}_INVALID:${String(value ?? '')}`);
  }
};

const normalizeBytes32 = (value: unknown, label: string): string => {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(normalized)) {
    throw new Error(`CERTIFIED_BOARD_${label}_INVALID:${normalized || 'missing'}`);
  }
  return normalized;
};

const normalizeJHeight = (value: unknown): number => {
  const height = Number(value);
  if (!Number.isSafeInteger(height) || height < 1) {
    throw new Error(`CERTIFIED_BOARD_J_HEIGHT_INVALID:${String(value)}`);
  }
  return height;
};

const normalizeUnixSeconds = (value: unknown, label: string): number => {
  let seconds: bigint;
  try {
    seconds = BigInt(String(value));
  } catch {
    throw new Error(`CERTIFIED_BOARD_${label}_INVALID:${String(value)}`);
  }
  if (seconds < 0n || seconds > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`CERTIFIED_BOARD_${label}_INVALID:${String(value)}`);
  }
  return Number(seconds);
};

// Both keys are pure functions of their string inputs and are recomputed on
// every board lookup (several per hanko verification). Bounded memos.
const KEY_MEMO_MAX = 4096;
const stackKeyMemo = new Map<string, string>();
const entityKeyMemo = new Map<string, string>();
const memoize = (memo: Map<string, string>, key: string, compute: () => string): string => {
  const cached = memo.get(key);
  if (cached !== undefined) return cached;
  const value = compute();
  if (memo.size >= KEY_MEMO_MAX) memo.clear();
  memo.set(key, value);
  return value;
};

export const getCertifiedBoardStackKey = (
  jurisdiction: Pick<JurisdictionConfig, 'chainId' | 'depositoryAddress' | 'entityRegistryAddress'>,
): string => memoize(
  stackKeyMemo,
  `${String(jurisdiction.chainId)}|${String(jurisdiction.depositoryAddress)}|${String(jurisdiction.entityRegistryAddress)}`,
  () => getCertifiedBoardStackKeyUncached(jurisdiction),
);

const getCertifiedBoardStackKeyUncached = (
  jurisdiction: Pick<JurisdictionConfig, 'chainId' | 'depositoryAddress' | 'entityRegistryAddress'>,
): string => {
  const encoded = ABI.encode(
    ['bytes32', 'uint256', 'address', 'address'],
    [
      STACK_DOMAIN,
      normalizeChainId(jurisdiction.chainId),
      normalizeAddress(jurisdiction.depositoryAddress, 'DEPOSITORY'),
      normalizeAddress(jurisdiction.entityRegistryAddress, 'ENTITY_REGISTRY'),
    ],
  );
  return ethers.keccak256(encoded).toLowerCase();
};

export const getCertifiedBoardEntityKey = (stackKey: string, entityId: string): string => memoize(
  entityKeyMemo,
  `${String(stackKey)}|${String(entityId)}`,
  () => ethers.keccak256(ABI.encode(
    ['bytes32', 'bytes32', 'bytes32'],
    [KEY_DOMAIN, normalizeBytes32(stackKey, 'STACK_KEY'), normalizeBytes32(entityId, 'ENTITY_ID')],
  )).toLowerCase(),
);

export const createEmptyCertifiedBoardRegistryState = (
  jurisdiction: Pick<JurisdictionConfig, 'chainId' | 'depositoryAddress' | 'entityRegistryAddress'>,
): CertifiedBoardRegistryState => ({
  stackKey: getCertifiedBoardStackKey(jurisdiction),
  boardRegistryRoot: EMPTY_CERTIFIED_BOARD_ROOT,
  finalizedJHeight: 0,
  finalizedJBlockHash: ethers.ZeroHash,
  eventHistoryRoot: ethers.ZeroHash,
});

const sameRecord = (left: CertifiedBoardRecord, right: CertifiedBoardRecord): boolean =>
  left.stackKey === right.stackKey &&
  left.entityId === right.entityId &&
  left.boardHash === right.boardHash &&
  left.boardEpoch === right.boardEpoch &&
  left.previousBoardHash === right.previousBoardHash &&
  left.previousBoardValidUntil === right.previousBoardValidUntil &&
  left.previousBoardHash2 === right.previousBoardHash2 &&
  left.previousBoardValidUntil2 === right.previousBoardValidUntil2 &&
  left.source === right.source;

export const hashCertifiedBoardRecord = (record: CertifiedBoardRecord): string =>
  ethers.keccak256(ABI.encode(
    ['bytes32', 'bytes32', 'bytes32', 'bytes32', 'uint64', 'bytes32', 'uint64', 'bytes32', 'uint64', 'uint8'],
    [
      RECORD_DOMAIN,
      normalizeBytes32(record.stackKey, 'STACK_KEY'),
      normalizeBytes32(record.entityId, 'ENTITY_ID'),
      normalizeBytes32(record.boardHash, 'HASH'),
      record.boardEpoch,
      normalizeBytes32(record.previousBoardHash, 'PREVIOUS_HASH'),
      normalizeUnixSeconds(record.previousBoardValidUntil, 'PREVIOUS_VALID_UNTIL'),
      normalizeBytes32(record.previousBoardHash2, 'PREVIOUS_HASH_2'),
      normalizeUnixSeconds(record.previousBoardValidUntil2, 'PREVIOUS_VALID_UNTIL_2'),
      SOURCE_CODE[record.source],
    ],
  )).toLowerCase();

export const hashCertifiedBoardNode = (node: CertifiedBoardPatriciaNode): string => {
  if (node.version !== 1) throw new Error(`CERTIFIED_BOARD_NODE_VERSION_INVALID:${String(node.version)}`);
  if (node.type === 'leaf') {
    const key = normalizeBytes32(node.key, 'NODE_KEY');
    const expectedKey = getCertifiedBoardEntityKey(node.record.stackKey, node.record.entityId);
    if (key !== expectedKey) throw new Error(`CERTIFIED_BOARD_NODE_KEY_MISMATCH:${key}:${expectedKey}`);
    return ethers.keccak256(ABI.encode(
      ['bytes32', 'uint8', 'bytes32', 'bytes32'],
      [LEAF_DOMAIN, 1, key, hashCertifiedBoardRecord(node.record)],
    )).toLowerCase();
  }
  if (!Number.isInteger(node.bit) || node.bit < 0 || node.bit > 255) {
    throw new Error(`CERTIFIED_BOARD_BRANCH_BIT_INVALID:${String(node.bit)}`);
  }
  const left = normalizeBytes32(node.left, 'BRANCH_LEFT');
  const right = normalizeBytes32(node.right, 'BRANCH_RIGHT');
  if (left === right) throw new Error(`CERTIFIED_BOARD_BRANCH_UNARY:${left}`);
  return ethers.keccak256(ABI.encode(
    ['bytes32', 'uint8', 'uint16', 'bytes32', 'bytes32'],
    [BRANCH_DOMAIN, 1, node.bit, left, right],
  )).toLowerCase();
};

const readNode = (store: ReadonlyMap<string, CertifiedBoardPatriciaNode>, hash: string): CertifiedBoardPatriciaNode => {
  const normalized = normalizeBytes32(hash, 'NODE_HASH');
  const node = store.get(normalized);
  if (!node) throw new Error(`CERTIFIED_BOARD_NODE_MISSING:${normalized}`);
  if (Object.isFrozen(node) && (node.type === 'branch' || Object.isFrozen(node.record))) return node;
  const actual = hashCertifiedBoardNode(node);
  if (actual !== normalized) throw new Error(`CERTIFIED_BOARD_NODE_CORRUPT:${normalized}:${actual}`);
  if (node.type === 'leaf') Object.freeze(node.record);
  Object.freeze(node);
  return node;
};

type PatriciaPath = Array<{ hash: string; node: Extract<CertifiedBoardPatriciaNode, { type: 'branch' }>; direction: 0 | 1 }>;

const walkToLeaf = (
  store: ReadonlyMap<string, CertifiedBoardPatriciaNode>,
  root: string,
  key: string,
): { path: PatriciaPath; hash: string; leaf: Extract<CertifiedBoardPatriciaNode, { type: 'leaf' }> } => {
  let hash = normalizeBytes32(root, 'ROOT');
  const path: PatriciaPath = [];
  const seen = new Set<string>();
  let previousBit = -1;
  while (true) {
    if (seen.has(hash)) throw new Error(`CERTIFIED_BOARD_NODE_CYCLE:${hash}`);
    if (seen.size > 256) throw new Error('CERTIFIED_BOARD_PROOF_OVERSIZED');
    seen.add(hash);
    const node = readNode(store, hash);
    if (node.type === 'leaf') return { path, hash, leaf: node };
    if (node.bit <= previousBit) throw new Error(`CERTIFIED_BOARD_BRANCH_ORDER_INVALID:${previousBit}:${node.bit}`);
    previousBit = node.bit;
    const direction = binaryPatriciaKeyBit(key, node.bit);
    path.push({ hash, node, direction });
    hash = direction === 0 ? node.left : node.right;
  }
};

export const lookupCertifiedBoardRecord = (
  store: ReadonlyMap<string, CertifiedBoardPatriciaNode>,
  root: string,
  stackKey: string,
  entityId: string,
): CertifiedBoardRecord | null => {
  const normalizedRoot = normalizeBytes32(root, 'ROOT');
  if (normalizedRoot === EMPTY_CERTIFIED_BOARD_ROOT) return null;
  const key = getCertifiedBoardEntityKey(stackKey, entityId);
  const { leaf } = walkToLeaf(store, normalizedRoot, key);
  return leaf.key === key ? { ...leaf.record } : null;
};

const putNode = (
  nodes: Map<string, CertifiedBoardPatriciaNode>,
  node: CertifiedBoardPatriciaNode,
): string => {
  const hash = hashCertifiedBoardNode(node);
  const existing = nodes.get(hash);
  if (existing && hashCertifiedBoardNode(existing) !== hash) {
    throw new Error(`CERTIFIED_BOARD_NODE_HASH_COLLISION:${hash}`);
  }
  if (node.type === 'leaf') Object.freeze(node.record);
  Object.freeze(node);
  nodes.set(hash, node);
  return hash;
};

const rebuildAncestors = (
  nodes: Map<string, CertifiedBoardPatriciaNode>,
  path: PatriciaPath,
  childHash: string,
): string => {
  let hash = childHash;
  for (let index = path.length - 1; index >= 0; index -= 1) {
    const entry = path[index];
    if (!entry) continue;
    hash = putNode(nodes, {
      ...entry.node,
      left: entry.direction === 0 ? hash : entry.node.left,
      right: entry.direction === 1 ? hash : entry.node.right,
    });
  }
  return hash;
};

const CERTIFIED_BOARD_SOURCES = new Set<CertifiedBoardRecord['source']>([
  'FoundationBootstrapped',
  'EntityRegistered',
  'BoardActivated',
]);

const normalizeBoardEpoch = (value: number): number => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`CERTIFIED_BOARD_EPOCH_INVALID:${String(value)}`);
  }
  return value;
};

const normalizeBoardSource = (value: CertifiedBoardRecord['source']): CertifiedBoardRecord['source'] => {
  if (!CERTIFIED_BOARD_SOURCES.has(value)) {
    throw new Error(`CERTIFIED_BOARD_SOURCE_INVALID:${String(value)}`);
  }
  return value;
};

const canonicalizeRecord = (record: CertifiedBoardRecord): CertifiedBoardRecord => ({
  stackKey: normalizeBytes32(record.stackKey, 'STACK_KEY'),
  entityId: normalizeBytes32(record.entityId, 'ENTITY_ID'),
  boardHash: normalizeBytes32(record.boardHash, 'HASH'),
  boardEpoch: normalizeBoardEpoch(record.boardEpoch),
  previousBoardHash: normalizeBytes32(record.previousBoardHash, 'PREVIOUS_HASH'),
  previousBoardValidUntil: normalizeUnixSeconds(record.previousBoardValidUntil, 'PREVIOUS_VALID_UNTIL'),
  previousBoardHash2: normalizeBytes32(record.previousBoardHash2, 'PREVIOUS_HASH_2'),
  previousBoardValidUntil2: normalizeUnixSeconds(record.previousBoardValidUntil2, 'PREVIOUS_VALID_UNTIL_2'),
  source: normalizeBoardSource(record.source),
});

export const putCertifiedBoardRecord = (
  store: ReadonlyMap<string, CertifiedBoardPatriciaNode>,
  root: string,
  record: CertifiedBoardRecord,
): { root: string; newNodes: CertifiedBoardNodeStore } => {
  const normalizedRoot = normalizeBytes32(root, 'ROOT');
  const normalizedRecord = canonicalizeRecord(record);
  const key = getCertifiedBoardEntityKey(normalizedRecord.stackKey, normalizedRecord.entityId);
  const leaf: CertifiedBoardPatriciaNode = { version: 1, type: 'leaf', key, record: normalizedRecord };
  const newNodes: CertifiedBoardNodeStore = new Map();
  const leafHash = putNode(newNodes, leaf);
  if (normalizedRoot === EMPTY_CERTIFIED_BOARD_ROOT) return { root: leafHash, newNodes };

  const walked = walkToLeaf(store, normalizedRoot, key);
  if (walked.leaf.key === key) {
    if (sameRecord(walked.leaf.record, normalizedRecord)) return { root: normalizedRoot, newNodes: new Map() };
    return { root: rebuildAncestors(newNodes, walked.path, leafHash), newNodes };
  }

  const differingBit = firstDifferentBinaryPatriciaBit(key, walked.leaf.key);
  if (differingBit < 0) throw new Error(`CERTIFIED_BOARD_KEY_COLLISION:${key}`);
  const insertionIndex = walked.path.findIndex((entry) => entry.node.bit >= differingBit);
  const prefixLength = insertionIndex < 0 ? walked.path.length : insertionIndex;
  const prefix = walked.path.slice(0, prefixLength);
  const branchEntry = walked.path[prefixLength];
  const subtreeHash = branchEntry ? branchEntry.hash : walked.hash;
  const branchHash = putNode(newNodes, {
    version: 1,
    type: 'branch',
    bit: differingBit,
    left: binaryPatriciaKeyBit(key, differingBit) === 0 ? leafHash : subtreeHash,
    right: binaryPatriciaKeyBit(key, differingBit) === 1 ? leafHash : subtreeHash,
  });
  return { root: rebuildAncestors(newNodes, prefix, branchHash), newNodes };
};

const makeRecord = (params: {
  stackKey: string;
  entityId: unknown;
  boardHash: unknown;
  boardEpoch?: unknown;
  previousBoardHash?: unknown;
  previousBoardValidUntil?: unknown;
  previousBoardHash2?: unknown;
  previousBoardValidUntil2?: unknown;
  source: CertifiedBoardSource;
}): CertifiedBoardRecord => ({
  stackKey: normalizeBytes32(params.stackKey, 'STACK_KEY'),
  entityId: normalizeBytes32(params.entityId, 'ENTITY_ID'),
  boardHash: normalizeBytes32(params.boardHash, 'HASH'),
  boardEpoch: (() => {
    const epoch = Number(params.boardEpoch ?? 0);
    if (!Number.isSafeInteger(epoch) || epoch < 0) {
      throw new Error(`CERTIFIED_BOARD_EPOCH_INVALID:${String(params.boardEpoch)}`);
    }
    return epoch;
  })(),
  previousBoardHash: normalizeBytes32(params.previousBoardHash ?? ethers.ZeroHash, 'PREVIOUS_HASH'),
  previousBoardValidUntil: normalizeUnixSeconds(params.previousBoardValidUntil ?? 0, 'PREVIOUS_VALID_UNTIL'),
  previousBoardHash2: normalizeBytes32(params.previousBoardHash2 ?? ethers.ZeroHash, 'PREVIOUS_HASH_2'),
  previousBoardValidUntil2: normalizeUnixSeconds(params.previousBoardValidUntil2 ?? 0, 'PREVIOUS_VALID_UNTIL_2'),
  source: params.source,
});

// Event position is committed by eventsHash -> eventHistoryRoot, not by the
// leaf: the leaf holds only what EntityRegistry storage can also prove.
const assertCertifiedBoardEventPosition = (event: JurisdictionEvent): void => {
  normalizeJHeight(event.blockNumber);
  normalizeBytes32(event.blockHash, 'BLOCK_HASH');
  normalizeBytes32(event.transactionHash, 'TRANSACTION_HASH');
  const index = Number(event.logIndex);
  if (!Number.isSafeInteger(index) || index < 0 || index > 0xffff_ffff) {
    throw new Error(`CERTIFIED_BOARD_LOG_INDEX_INVALID:${String(event.logIndex)}`);
  }
};

export const applyCertifiedBoardRegistryEvent = (
  current: CertifiedBoardRegistryState | undefined,
  store: ReadonlyMap<string, CertifiedBoardPatriciaNode>,
  jurisdiction: JurisdictionConfig,
  event: JurisdictionEvent,
): { state: CertifiedBoardRegistryState; newNodes: CertifiedBoardNodeStore } => {
  const stackKey = getCertifiedBoardStackKey(jurisdiction);
  const state = current ? { ...current } : createEmptyCertifiedBoardRegistryState(jurisdiction);
  if (state.stackKey !== stackKey) throw new Error(`CERTIFIED_BOARD_STACK_MISMATCH:${state.stackKey}:${stackKey}`);
  if (event.type !== 'FoundationBootstrapped' && event.type !== 'EntityRegistered' && event.type !== 'BoardActivated') {
    return { state, newNodes: new Map() };
  }
  assertCertifiedBoardEventPosition(event);
  const existingStore = store;

  let record: CertifiedBoardRecord;
  if (event.type === 'FoundationBootstrapped') {
    // The record comes from the certified event alone. The configured
    // deployment block is only the scan floor: a lower floor scans a superset,
    // a higher one never observes this event and fails STACK_NOT_BOOTSTRAPPED.
    record = makeRecord({
      stackKey,
      entityId: FOUNDATION_ENTITY_ID,
      boardHash: event.data.boardHash,
      source: 'FoundationBootstrapped',
    });
  } else {
    const foundation = lookupCertifiedBoardRecord(existingStore, state.boardRegistryRoot, stackKey, FOUNDATION_ENTITY_ID);
    if (!foundation) throw new Error(`CERTIFIED_BOARD_STACK_NOT_BOOTSTRAPPED:${stackKey}`);
    if (event.type === 'EntityRegistered') {
      const entityId = normalizeBytes32(event.data.entityId, 'ENTITY_ID');
      let entityNumber: bigint;
      try { entityNumber = BigInt(String(event.data.entityNumber)); } catch {
        throw new Error(`CERTIFIED_BOARD_ENTITY_NUMBER_INVALID:${String(event.data.entityNumber)}`);
      }
      if (entityNumber <= 0n || entityNumber > ethers.MaxUint256 || BigInt(entityId) !== entityNumber) {
        throw new Error(`CERTIFIED_BOARD_ENTITY_NUMBER_MISMATCH:${entityId}:${entityNumber.toString()}`);
      }
      record = makeRecord({ stackKey, entityId, boardHash: event.data.boardHash, source: 'EntityRegistered' });
    } else {
      const entityId = normalizeBytes32(event.data.entityId, 'ENTITY_ID');
      let boardEpoch: bigint;
      try { boardEpoch = BigInt(String(event.data.boardEpoch)); } catch {
        throw new Error(`CERTIFIED_BOARD_EPOCH_INVALID:${String(event.data.boardEpoch)}`);
      }
      if (boardEpoch <= 0n || boardEpoch > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error(`CERTIFIED_BOARD_EPOCH_INVALID:${String(event.data.boardEpoch)}`);
      }
      const existingBefore = lookupCertifiedBoardRecord(existingStore, state.boardRegistryRoot, stackKey, entityId);
      const isDuplicateEpoch = existingBefore && Number(boardEpoch) === existingBefore.boardEpoch;
      record = makeRecord({
        stackKey,
        entityId,
        boardHash: event.data.newBoardHash,
        // EntityRegistry increments boardEpochs[entityId] once per activation
        // and emits the result, so the epoch alone orders activations.
        boardEpoch: Number(boardEpoch),
        previousBoardHash: event.data.previousBoardHash,
        previousBoardValidUntil: event.data.previousBoardValidUntil,
        previousBoardHash2: isDuplicateEpoch
          ? existingBefore.previousBoardHash2
          : (existingBefore?.previousBoardHash ?? ethers.ZeroHash),
        previousBoardValidUntil2: isDuplicateEpoch
          ? existingBefore.previousBoardValidUntil2
          : (existingBefore?.previousBoardValidUntil ?? 0),
        source: 'BoardActivated',
      });
    }
  }

  const existing = lookupCertifiedBoardRecord(existingStore, state.boardRegistryRoot, stackKey, record.entityId);
  if (record.source === 'BoardActivated') {
    if (!existing) throw new Error(`CERTIFIED_BOARD_ACTIVATION_BEFORE_REGISTRATION:${record.entityId}`);
    if (record.boardEpoch < existing.boardEpoch) {
      throw new Error(`CERTIFIED_BOARD_ACTIVATION_STALE:${record.entityId}:${record.boardEpoch}:${existing.boardEpoch}`);
    }
    if (record.boardEpoch === existing.boardEpoch) {
      if (!sameRecord(existing, record)) throw new Error(`CERTIFIED_BOARD_ACTIVE_CONFLICT:${record.entityId}:${record.boardEpoch}`);
      return { state, newNodes: new Map() };
    }
    if (record.boardEpoch !== existing.boardEpoch + 1) {
      throw new Error(`CERTIFIED_BOARD_ACTIVATION_EPOCH_GAP:${record.entityId}:${existing.boardEpoch}:${record.boardEpoch}`);
    }
    if (record.previousBoardHash !== existing.boardHash) {
      throw new Error(
        `CERTIFIED_BOARD_PREVIOUS_HASH_MISMATCH:${record.entityId}:` +
        `expected=${existing.boardHash}:received=${record.previousBoardHash}`,
      );
    }
    if (record.previousBoardValidUntil <= 0) {
      throw new Error(`CERTIFIED_BOARD_PREVIOUS_EXPIRY_INVALID:${record.entityId}`);
    }
  } else if (existing) {
    if (!sameRecord(existing, record)) throw new Error(`CERTIFIED_BOARD_REGISTRATION_CONFLICT:${record.entityId}`);
    return { state, newNodes: new Map() };
  }

  const updated = putCertifiedBoardRecord(existingStore, state.boardRegistryRoot, record);
  return { state: { ...state, boardRegistryRoot: updated.root }, newNodes: updated.newNodes };
};

export const advanceCertifiedBoardFinality = (
  current: CertifiedBoardRegistryState | undefined,
  jurisdiction: JurisdictionConfig,
  finalizedJHeight: number,
  finalizedJBlockHash: string,
  eventHistoryRoot: string,
): CertifiedBoardRegistryState => {
  const state = current ? { ...current } : createEmptyCertifiedBoardRegistryState(jurisdiction);
  const stackKey = getCertifiedBoardStackKey(jurisdiction);
  if (state.stackKey !== stackKey) throw new Error(`CERTIFIED_BOARD_STACK_MISMATCH:${state.stackKey}:${stackKey}`);
  if (!Number.isSafeInteger(finalizedJHeight) || finalizedJHeight < state.finalizedJHeight) {
    throw new Error(`CERTIFIED_BOARD_FINALITY_REWIND:${state.finalizedJHeight}:${String(finalizedJHeight)}`);
  }
  return {
    ...state,
    finalizedJHeight,
    finalizedJBlockHash: normalizeBytes32(finalizedJBlockHash, 'FINALIZED_BLOCK_HASH'),
    eventHistoryRoot: normalizeBytes32(eventHistoryRoot, 'EVENT_HISTORY_ROOT'),
  };
};

export const getCertifiedBoardNodeStore = (env: EntityRuntimeContext): CertifiedBoardNodeStore => {
  env.infrastructure ??= {};
  env.infrastructure.certifiedBoardNodes ??= new Map();
  return env.infrastructure.certifiedBoardNodes;
};

export const cacheCertifiedBoardNodes = (env: EntityRuntimeContext, nodes: ReadonlyMap<string, CertifiedBoardPatriciaNode>): void => {
  const store = getCertifiedBoardNodeStore(env);
  env.infrastructure ??= {};
  env.infrastructure.pendingCertifiedBoardNodes ??= new Map();
  for (const [hash, node] of nodes) {
    if (hashCertifiedBoardNode(node) !== hash) throw new Error(`CERTIFIED_BOARD_NODE_CORRUPT:${hash}`);
    if (node.type === 'leaf') Object.freeze(node.record);
    Object.freeze(node);
    store.set(hash, node);
    env.infrastructure.pendingCertifiedBoardNodes.set(hash, node);
  }
};

export const resolveObserverCertifiedBoardRecord = (
  observerState: EntityState,
  store: ReadonlyMap<string, CertifiedBoardPatriciaNode>,
  entityId: string,
): CertifiedBoardRecord | null => {
  const jurisdiction = observerState.config.jurisdiction;
  const registry = observerState.certifiedBoardState;
  if (!jurisdiction || !registry) return null;
  const stackKey = getCertifiedBoardStackKey(jurisdiction);
  if (registry.stackKey !== stackKey) throw new Error(`CERTIFIED_BOARD_STACK_MISMATCH:${registry.stackKey}:${stackKey}`);
  return lookupCertifiedBoardRecord(store, registry.boardRegistryRoot, stackKey, entityId);
};

export const resolveObserverCertifiedBoardHash = (
  observerState: EntityState,
  store: ReadonlyMap<string, CertifiedBoardPatriciaNode>,
  entityId: string,
): string | null => resolveObserverCertifiedBoardRecord(observerState, store, entityId)?.boardHash ?? null;

export const resolveSigningCertifiedBoardHash = (
  env: EntityRuntimeContext,
  entityId: string,
  requestedJurisdiction?: Pick<JurisdictionConfig, 'chainId' | 'depositoryAddress' | 'entityRegistryAddress'>,
  candidateState?: EntityState,
): string | null => {
  const normalizedEntityId = normalizeBytes32(entityId, 'ENTITY_ID');
  const states = candidateState
    ? [candidateState]
    : [...env.state.eReplicas.values()]
        .filter((replica) => normalizeBytes32(replica.state.entityId, 'ENTITY_ID') === normalizedEntityId)
        .map((replica) => replica.state);
  if (states.length === 0) return null;
  const store = getCertifiedBoardNodeStore(env);
  const bindings = states.map((state) => {
    const jurisdiction = state.config.jurisdiction;
    if (!jurisdiction) throw new Error(`CERTIFIED_BOARD_SIGNING_STACK_MISSING:${normalizedEntityId}`);
    const stackKey = getCertifiedBoardStackKey(jurisdiction);
    if (requestedJurisdiction && getCertifiedBoardStackKey(requestedJurisdiction) !== stackKey) {
      throw new Error(`CERTIFIED_BOARD_SIGNING_STACK_MISMATCH:${normalizedEntityId}`);
    }
    const registry = state.certifiedBoardState;
    if (!registry) throw new Error(`CERTIFIED_BOARD_SIGNING_ROOT_MISSING:${normalizedEntityId}:${stackKey}`);
    const record = lookupCertifiedBoardRecord(store, registry.boardRegistryRoot, stackKey, normalizedEntityId);
    if (!record) throw new Error(`CERTIFIED_BOARD_SIGNING_MEMBERSHIP_MISSING:${normalizedEntityId}:${stackKey}`);
    return `${stackKey}:${record.boardEpoch}:${record.boardHash}`;
  });
  const unique = new Set(bindings);
  const [firstBinding] = bindings;
  if (unique.size !== 1 || !firstBinding) {
    throw new Error(`CERTIFIED_BOARD_SIGNING_REPLICA_DIVERGENCE:${normalizedEntityId}:${[...unique].sort().join(',')}`);
  }
  return firstBinding.slice(firstBinding.lastIndexOf(':') + 1);
};

/**
 * Read-only discovery for gossip/profile validation. Profile metadata is not an
 * authority selector: the locally Entity-certified universe must contain the id
 * in exactly one stack. Consensus mutation paths must use observer-root lookup.
 */
const resolveCertifiedRegisteredBoardRecordInUniverse = (
  env: EntityRuntimeContext,
  entityId: string,
  requiredStackKey?: string,
): CertifiedBoardRecord | null => {
  const normalizedEntityId = normalizeBytes32(entityId, 'ENTITY_ID');
  const store = getCertifiedBoardNodeStore(env);
  const perStack = new Map<string, CertifiedBoardRecord[]>();
  const seenRoots = new Set<string>();
  for (const replica of env.state.eReplicas.values()) {
    const registry = replica.state.certifiedBoardState;
    if (!registry) continue;
    if (requiredStackKey && registry.stackKey !== requiredStackKey) continue;
    const rootIdentity = `${registry.stackKey}:${registry.boardRegistryRoot}`;
    if (seenRoots.has(rootIdentity)) continue;
    seenRoots.add(rootIdentity);
    const record = lookupCertifiedBoardRecord(store, registry.boardRegistryRoot, registry.stackKey, normalizedEntityId);
    if (!record) continue;
    const records = perStack.get(record.stackKey) ?? [];
    records.push(record);
    perStack.set(record.stackKey, records);
  }
  if (perStack.size === 0) return null;
  if (perStack.size > 1) {
    throw new Error(
      `CERTIFIED_BOARD_AUTHORITY_MULTI_STACK_AMBIGUOUS:${normalizedEntityId}:${[...perStack.keys()].sort().join(',')}`,
    );
  }
  const [records] = perStack.values();
  if (!records) return null;
  // EntityRegistry increments boardEpochs[entityId] once per activation, so
  // within one stack the highest epoch is the latest certified board.
  const latestEpoch = records.reduce((max, record) => Math.max(max, record.boardEpoch), 0);
  const current = records.filter((record) => record.boardEpoch === latestEpoch);
  const recordHashes = new Set(current.map(hashCertifiedBoardRecord));
  const [resolvedRecord] = current;
  if (recordHashes.size !== 1 || !resolvedRecord) {
    throw new Error(`CERTIFIED_BOARD_AUTHORITY_AMBIGUOUS:${normalizedEntityId}:epoch=${latestEpoch}`);
  }
  return resolvedRecord;
};

export const resolveStackCertifiedRegisteredBoardRecord = (
  env: EntityRuntimeContext,
  entityId: string,
  jurisdiction: Pick<JurisdictionConfig, 'chainId' | 'depositoryAddress' | 'entityRegistryAddress'>,
): CertifiedBoardRecord | null =>
  resolveCertifiedRegisteredBoardRecordInUniverse(env, entityId, getCertifiedBoardStackKey(jurisdiction));

export const resolveUniqueCertifiedRegisteredBoardRecord = (
  env: EntityRuntimeContext,
  entityId: string,
): CertifiedBoardRecord | null => resolveCertifiedRegisteredBoardRecordInUniverse(env, entityId);

export const resolveCertifiedRegisteredBoardHash = (
  env: EntityRuntimeContext,
  entityId: string,
  claimedJurisdiction: Pick<JurisdictionConfig, 'chainId' | 'depositoryAddress' | 'entityRegistryAddress'>,
): string | null => {
  const record = resolveUniqueCertifiedRegisteredBoardRecord(env, entityId);
  if (!record) return null;
  const claimedStack = getCertifiedBoardStackKey(claimedJurisdiction);
  if (record.stackKey !== claimedStack) {
    throw new Error(`CERTIFIED_BOARD_AUTHORITY_STACK_CLAIM_MISMATCH:${record.stackKey}:${claimedStack}`);
  }
  return record.boardHash;
};

export const createCertifiedBoardProof = (
  store: ReadonlyMap<string, CertifiedBoardPatriciaNode>,
  state: CertifiedBoardRegistryState,
  entityId: string,
): CertifiedBoardProof => {
  if (state.boardRegistryRoot === EMPTY_CERTIFIED_BOARD_ROOT) {
    return { version: 1, stackKey: state.stackKey, entityId: normalizeBytes32(entityId, 'ENTITY_ID'), nodes: [] };
  }
  const key = getCertifiedBoardEntityKey(state.stackKey, entityId);
  const walked = walkToLeaf(store, state.boardRegistryRoot, key);
  return {
    version: 1,
    stackKey: state.stackKey,
    entityId: normalizeBytes32(entityId, 'ENTITY_ID'),
    nodes: [...walked.path.map((entry) => ({ ...entry.node })), { ...walked.leaf, record: { ...walked.leaf.record } }],
  };
};

export const verifyCertifiedBoardProof = (
  root: string,
  proof: CertifiedBoardProof,
): CertifiedBoardRecord | null => {
  if (proof.version !== 1) throw new Error(`CERTIFIED_BOARD_PROOF_VERSION_INVALID:${String(proof.version)}`);
  const normalizedRoot = normalizeBytes32(root, 'ROOT');
  const key = getCertifiedBoardEntityKey(proof.stackKey, proof.entityId);
  if (normalizedRoot === EMPTY_CERTIFIED_BOARD_ROOT) {
    if (proof.nodes.length !== 0) throw new Error('CERTIFIED_BOARD_PROOF_TRAILING_NODES');
    return null;
  }
  if (proof.nodes.length < 1 || proof.nodes.length > 257) throw new Error('CERTIFIED_BOARD_PROOF_LENGTH_INVALID');
  let expectedHash = normalizedRoot;
  let previousBit = -1;
  for (const [index, node] of proof.nodes.entries()) {
    const actualHash = hashCertifiedBoardNode(node);
    if (actualHash !== expectedHash) throw new Error(`CERTIFIED_BOARD_PROOF_LINK_INVALID:${index}`);
    if (node.type === 'leaf') {
      if (index !== proof.nodes.length - 1) throw new Error('CERTIFIED_BOARD_PROOF_TRAILING_NODES');
      if (node.key !== normalizeBytes32(node.key, 'NODE_KEY')) {
        throw new Error('CERTIFIED_BOARD_NODE_KEY_NON_CANONICAL');
      }
      return node.key === key ? { ...node.record } : null;
    }
    if (node.bit <= previousBit) throw new Error(`CERTIFIED_BOARD_BRANCH_ORDER_INVALID:${previousBit}:${node.bit}`);
    previousBit = node.bit;
    expectedHash = binaryPatriciaKeyBit(key, node.bit) === 0 ? node.left : node.right;
  }
  throw new Error('CERTIFIED_BOARD_PROOF_TERMINAL_LEAF_MISSING');
};

export const collectReachableCertifiedBoardNodes = (
  store: ReadonlyMap<string, CertifiedBoardPatriciaNode>,
  roots: Iterable<string>,
): CertifiedBoardNodeStore => {
  const reachable: CertifiedBoardNodeStore = new Map();
  const pending = [...new Set([...roots].map((root) => normalizeBytes32(root, 'ROOT')))].filter(
    (root) => root !== EMPTY_CERTIFIED_BOARD_ROOT,
  );
  while (pending.length > 0) {
    const hash = pending.pop();
    if (!hash || reachable.has(hash)) continue;
    const node = readNode(store, hash);
    reachable.set(hash, node);
    if (node.type === 'branch') pending.push(node.left, node.right);
  }
  return reachable;
};

export const assertCertifiedBoardRootsAvailable = (env: EntityRuntimeContext): void => {
  const roots = [...env.state.eReplicas.values()]
    .map((replica) => replica.state.certifiedBoardState?.boardRegistryRoot)
    .filter((root): root is string => Boolean(root));
  collectReachableCertifiedBoardNodes(getCertifiedBoardNodeStore(env), roots);
};
