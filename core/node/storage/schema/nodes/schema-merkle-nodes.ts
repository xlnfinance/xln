/** Boundary validators for path-keyed Merkle and Patricia node rows. */
import type { CertifiedBoardPatriciaNode } from '../../../../types/entity-board-registry';
import type { PersistedPathNode } from './path-keyed-auxiliary-nodes';
import {
  requireBoundaryInteger,
  requireBoundaryRecord,
  requireExactBoundaryKeys,
  requireStorageHash,
} from '../schema-primitives';

const validatePatriciaBranch = (node: Record<string, unknown>, version: number, code: string): void => {
  requireExactBoundaryKeys(node, ['version', 'type', 'bit', 'left', 'right'], [], `${code}_FIELDS`);
  if (node['version'] !== version || node['type'] !== 'branch') throw new Error(code);
  requireBoundaryInteger(node['bit'], `${code}_BIT`);
  if (Number(node['bit']) > 255) throw new Error(`${code}_BIT`);
  requireStorageHash(node['left'], `${code}_LEFT`);
  requireStorageHash(node['right'], `${code}_RIGHT`);
};

export const validateCertifiedBoardNodeValue = (value: unknown): CertifiedBoardPatriciaNode => {
  const code = 'STORAGE_CERTIFIED_BOARD_NODE_INVALID';
  const node = requireBoundaryRecord(value, code);
  if (node['type'] === 'branch') {
    validatePatriciaBranch(node, 1, code);
  } else {
    requireExactBoundaryKeys(node, ['version', 'type', 'key', 'record'], [], `${code}_FIELDS`);
    if (node['version'] !== 1 || node['type'] !== 'leaf') throw new Error(code);
    requireStorageHash(node['key'], `${code}_KEY`);
    validateCertifiedBoardRecord(node['record'], `${code}_RECORD`);
  }
  return node as CertifiedBoardPatriciaNode;
};

const validateCertifiedBoardRecord = (value: unknown, code: string): void => {
  const record = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(record, [
    'stackKey', 'entityId', 'boardHash', 'boardEpoch', 'previousBoardHash',
    'previousBoardValidUntil', 'previousBoardHash2', 'previousBoardValidUntil2', 'source',
  ], [], `${code}_FIELDS`);
  for (const key of ['stackKey', 'entityId', 'boardHash', 'previousBoardHash', 'previousBoardHash2']) {
    requireStorageHash(record[key], `${code}_${key}`);
  }
  for (const key of ['boardEpoch', 'previousBoardValidUntil', 'previousBoardValidUntil2']) {
    requireBoundaryInteger(record[key], `${code}_${key}`);
  }
  if (!['FoundationBootstrapped', 'EntityRegistered', 'BoardActivated'].includes(String(record['source']))) {
    throw new Error(`${code}_SOURCE`);
  }
};

const validatePersistedPathNode = <TNode>(
  value: unknown,
  code: string,
  validateNode: (node: unknown) => TNode,
): PersistedPathNode<TNode> => {
  const row = requireBoundaryRecord(value, code);
  requireExactBoundaryKeys(row, ['version', 'hash', 'node'], [], `${code}_FIELDS`);
  if (row['version'] !== 1) throw new Error(`${code}_VERSION`);
  const hash = requireStorageHash(row['hash'], `${code}_HASH`);
  const node = validateNode(row['node']);
  return { version: 1, hash, node };
};

export const validatePersistedCertifiedBoardPathNode = (
  value: unknown,
): PersistedPathNode<CertifiedBoardPatriciaNode> =>
  validatePersistedPathNode(
    value,
    'STORAGE_CERTIFIED_BOARD_PATH_NODE_INVALID',
    validateCertifiedBoardNodeValue,
  );
