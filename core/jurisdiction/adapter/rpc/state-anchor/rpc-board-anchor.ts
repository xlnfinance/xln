import { ethers } from 'ethers';
import { raisePrefixedError } from '../../../../support/boundary-guards';

import type { JurisdictionConfig } from '../../../../entity/types';
import {
  EMPTY_CERTIFIED_BOARD_ROOT,
  collectReachableCertifiedBoardNodes,
  getCertifiedBoardStackKey,
  putCertifiedBoardRecord,
} from '../../../machine/board-registry';
import type {
  CertifiedBoardPatriciaNode,
  CertifiedBoardRecord,
  CertifiedBoardRegistryState,
} from '../../../../types/entity-board-registry';
import { readHashBoundStateRoot } from './rpc-header-hash';
import { readVerifiedGetProof } from './rpc-state-proof';
import {
  entityRegistryBoardEpochSlot,
  entityRegistryFieldSlot,
  entityRegistryNextNumberSlot,
} from './rpc-storage-slots';

// Rebuilds the certified-board registry from EntityRegistry storage at one
// block, proven by eth_getProof against a caller-authenticated stateRoot. The
// result must equal the history fold of FoundationBootstrapped/EntityRegistered/
// BoardActivated up to the same block; the real-chain L1 asserts that equality.

type RpcSend = (method: string, params: unknown[]) => Promise<unknown>;

export type CertifiedBoardStorageAnchor = {
  blockNumber: number;
  stateRoot: string;
  nextNumber: bigint;
  root: string;
  records: Map<string, CertifiedBoardRecord>;
  newNodes: Map<string, CertifiedBoardPatriciaNode>;
};

/**
 * Registration is permissionless, and one proof costs about 2 MB per 64 numbered
 * Entities. Above its caller's limit the registry stays on the history fold, so
 * strangers can neither stall a watcher nor oversize a wallet's anchor frame.
 */
export class BoardRegistryTooLargeError extends Error {
  constructor(entityCount: number, maxEntities: number) {
    super(`BOARD_ANCHOR_REGISTRY_TOO_LARGE:${entityCount}:${maxEntities}`);
    this.name = 'BoardRegistryTooLargeError';
  }
}

const DEFAULT_ENTITIES_PER_PROOF = 64;
const DEFAULT_CONCURRENCY = 4;
const EMPTY_CODE_HASH = ethers.keccak256('0x').toLowerCase();

const safeNumber = (value: bigint, code: string): number => {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) raisePrefixedError('BOARD_ANCHOR', code, value.toString());
  return Number(value);
};

const entitySlots = (entityId: string): [bigint, bigint, bigint, bigint, bigint, bigint] => [
  entityRegistryFieldSlot(entityId, 'currentBoardHash'),
  entityRegistryFieldSlot(entityId, 'previousBoardHash'),
  entityRegistryFieldSlot(entityId, 'previousBoardValidUntil'),
  entityRegistryFieldSlot(entityId, 'previousBoardHash2'),
  entityRegistryFieldSlot(entityId, 'previousBoardValidUntil2'),
  entityRegistryBoardEpochSlot(entityId),
];

const slotValue = (values: ReadonlyMap<bigint, bigint>, slot: bigint): bigint =>
  values.get(slot) ?? raisePrefixedError('BOARD_ANCHOR', 'SLOT_MISSING', ethers.toBeHex(slot, 32));

export const readCertifiedBoardAnchor = async (input: {
  send: RpcSend;
  jurisdiction: Pick<JurisdictionConfig, 'chainId' | 'depositoryAddress' | 'entityRegistryAddress'>;
  blockNumber: number;
  authenticatedStateRoot: string;
  maxEntities: number;
  entitiesPerProof?: number;
  concurrency?: number;
}): Promise<CertifiedBoardStorageAnchor> => {
  const { send, jurisdiction, blockNumber } = input;
  if (!Number.isSafeInteger(blockNumber) || blockNumber < 0) raisePrefixedError('BOARD_ANCHOR', 'BLOCK_INVALID', String(blockNumber));
  const address = ethers.getAddress(String(jurisdiction.entityRegistryAddress ?? ''));
  const stateRoot = String(input.authenticatedStateRoot).toLowerCase();
  const prove = async (slots: bigint[]): Promise<Map<bigint, bigint>> => {
    const proven = await readVerifiedGetProof(send, stateRoot, address, slots, blockNumber);
    // An absent or code-less account would prove every slot zero, i.e. an empty
    // registry; that is a wrong address, not an empty EntityRegistry.
    if (!proven.account || proven.account.codeHash.toLowerCase() === EMPTY_CODE_HASH) {
      raisePrefixedError('BOARD_ANCHOR', 'CONTRACT_MISSING', address);
    }
    return proven.storage;
  };

  const nextNumber = slotValue(await prove([entityRegistryNextNumberSlot()]), entityRegistryNextNumberSlot());
  // The constructor initializes nextNumber = 1; zero means a non-EntityRegistry.
  if (nextNumber < 1n) raisePrefixedError('BOARD_ANCHOR', 'NEXT_NUMBER_INVALID', nextNumber.toString());
  const entityCount = safeNumber(nextNumber - 1n, 'NEXT_NUMBER_INVALID');
  if (entityCount > input.maxEntities) throw new BoardRegistryTooLargeError(entityCount, input.maxEntities);
  const entityIds = Array.from({ length: entityCount }, (_, index) => ethers.toBeHex(BigInt(index + 1), 32).toLowerCase());

  const perProof = input.entitiesPerProof ?? DEFAULT_ENTITIES_PER_PROOF;
  const chunks: string[][] = [];
  for (let start = 0; start < entityIds.length; start += perProof) chunks.push(entityIds.slice(start, start + perProof));
  const chunkValues = new Array<Map<bigint, bigint>>(chunks.length);
  let nextChunk = 0;
  const worker = async (): Promise<void> => {
    while (nextChunk < chunks.length) {
      const index = nextChunk;
      nextChunk += 1;
      const chunk = chunks[index] ?? raisePrefixedError('BOARD_ANCHOR', 'CHUNK_MISSING', String(index));
      chunkValues[index] = await prove(chunk.flatMap(entitySlots));
    }
  };
  await Promise.all(Array.from({ length: Math.min(input.concurrency ?? DEFAULT_CONCURRENCY, chunks.length) }, worker));

  const stackKey = getCertifiedBoardStackKey(jurisdiction);
  const records = new Map<string, CertifiedBoardRecord>();
  const newNodes = new Map<string, CertifiedBoardPatriciaNode>();
  let root = EMPTY_CERTIFIED_BOARD_ROOT;
  chunks.forEach((chunk, chunkIndex) => {
    const values = chunkValues[chunkIndex] ?? raisePrefixedError('BOARD_ANCHOR', 'CHUNK_MISSING', String(chunkIndex));
    for (const entityId of chunk) {
      const [current, previous, previousValidUntil, previous2, previousValidUntil2, epochSlot] = entitySlots(entityId);
      const boardEpoch = slotValue(values, epochSlot);
      const record: CertifiedBoardRecord = {
        stackKey,
        entityId,
        boardHash: ethers.toBeHex(slotValue(values, current), 32).toLowerCase(),
        boardEpoch: safeNumber(boardEpoch, 'BOARD_EPOCH_INVALID'),
        previousBoardHash: ethers.toBeHex(slotValue(values, previous), 32).toLowerCase(),
        previousBoardValidUntil: safeNumber(slotValue(values, previousValidUntil), 'PREVIOUS_VALID_UNTIL_INVALID'),
        previousBoardHash2: ethers.toBeHex(slotValue(values, previous2), 32).toLowerCase(),
        previousBoardValidUntil2: safeNumber(slotValue(values, previousValidUntil2), 'PREVIOUS_VALID_UNTIL_2_INVALID'),
        // Only activateBoard increments boardEpochs; before that the leaf
        // carries its creation event, and entity #1 is the Foundation.
        source: boardEpoch > 0n ? 'BoardActivated' : entityId === entityIds[0] ? 'FoundationBootstrapped' : 'EntityRegistered',
      };
      records.set(entityId, record);
      const put = putCertifiedBoardRecord(newNodes, root, record);
      for (const [hash, node] of put.newNodes) newNodes.set(hash, node);
      root = put.root;
    }
  });
  return {
    blockNumber,
    stateRoot,
    nextNumber,
    root,
    records,
    newNodes: collectReachableCertifiedBoardNodes(newNodes, [root]),
  };
};

/**
 * Fail-closed equality between an Entity's finalized certified-board registry
 * and EntityRegistry storage at the same block. The caller supplies the fenced
 * authenticated block hash; the registry must claim exactly that block, and the
 * stateRoot is taken only from a header that hashes to it. Observation only:
 * the fold is not replaced.
 */
export const assertCertifiedBoardRegistryMatchesAnchor = async (input: {
  send: RpcSend;
  jurisdiction: Pick<JurisdictionConfig, 'chainId' | 'depositoryAddress' | 'entityRegistryAddress'>;
  registry: CertifiedBoardRegistryState;
  authenticatedBlockHash: string;
  maxEntities: number;
  entitiesPerProof?: number;
  concurrency?: number;
}): Promise<CertifiedBoardStorageAnchor> => {
  const { registry } = input;
  const stackKey = getCertifiedBoardStackKey(input.jurisdiction);
  if (registry.stackKey !== stackKey) raisePrefixedError('BOARD_ANCHOR', 'STACK_MISMATCH', `${registry.stackKey}:${stackKey}`);
  if (registry.finalizedJBlockHash.toLowerCase() !== String(input.authenticatedBlockHash).toLowerCase()) {
    raisePrefixedError('BOARD_ANCHOR', 'BLOCK_HASH_MISMATCH', `${registry.finalizedJHeight}:${registry.finalizedJBlockHash}:${input.authenticatedBlockHash}`);
  }
  const stateRoot = await readHashBoundStateRoot(input.send, registry.finalizedJHeight, input.authenticatedBlockHash, input.jurisdiction.chainId);
  const anchor = await readCertifiedBoardAnchor({
    send: input.send,
    jurisdiction: input.jurisdiction,
    blockNumber: registry.finalizedJHeight,
    authenticatedStateRoot: stateRoot,
    maxEntities: input.maxEntities,
    ...(input.entitiesPerProof === undefined ? {} : { entitiesPerProof: input.entitiesPerProof }),
    ...(input.concurrency === undefined ? {} : { concurrency: input.concurrency }),
  });
  if (anchor.root !== registry.boardRegistryRoot) {
    raisePrefixedError('BOARD_ANCHOR', 'ROOT_MISMATCH', `${registry.finalizedJHeight}:${registry.boardRegistryRoot}:${anchor.root}`);
  }
  return anchor;
};
