import { RecencyMemo } from '../../support/collections/recency-memo';
import { isCanonicalCompactSignatureHex } from '../../account/crypto';
import { UINT256_MAX } from '../../protocol/boundary/integer-ranges';
import { encodeCanonicalConsensusBytes } from '../../protocol/serialization/binary-codec';
import { keccakBytesHash } from '../../protocol/crypto/keccak-text';
import { ethers } from 'ethers';

import { LIMITS } from '../../config/constants';

import type { EntityTx, SignedEntityCommandV1 } from '../../types/entity-tx';
import { canonicalEntityBoardSignerId, isEntityProtocolTx, snapshotOwnDataFields } from '../auth/authorization';
import { EntityCommandRejectionError } from '../tx/processing/invariant-errors';

const ENTITY_COMMAND_TXS_DOMAIN = 'xln:entity-command:binary';
const ENTITY_COMMAND_SIGNING_DOMAIN = { name: 'XLN', version: '1' } as const;
const entityCommandDomainHash = ethers.TypedDataEncoder.hashDomain(ENTITY_COMMAND_SIGNING_DOMAIN);
const entityCommandEncoder = ethers.TypedDataEncoder.from({
  EntityCommand: [
    { name: 'version', type: 'uint8' },
    { name: 'entityId', type: 'bytes32' },
    { name: 'stackKey', type: 'bytes32' },
    { name: 'boardHash', type: 'bytes32' },
    { name: 'boardEpoch', type: 'uint256' },
    { name: 'authorSignerId', type: 'string' },
    { name: 'authorSigner', type: 'address' },
    { name: 'nonce', type: 'uint256' },
    { name: 'txsHash', type: 'bytes32' },
  ],
});
export const UNREGISTERED_ENTITY_COMMAND_STACK_KEY = ethers
  .id('xln:entity-command:unregistered-stack:v1')
  .toLowerCase();
export const MAX_ENTITY_COMMAND_BYTES = LIMITS.MAX_FRAME_SIZE_BYTES;
const ADDRESS = /^0x[0-9a-f]{40}$/;
const BYTES32 = /^0x[0-9a-f]{64}$/;

export type EntityCommandBody = Omit<SignedEntityCommandV1, 'signature'>;

export const canonicalEntityCommandSignerId = (value: unknown): string =>
  canonicalEntityBoardSignerId(value, 'ENTITY_COMMAND_AUTHOR_SIGNER_ID_REQUIRED');

export const canonicalEntityCommandAddress = (value: unknown, code: string): string => {
  const address = String(value ?? '')
    .trim()
    .toLowerCase();
  if (!ADDRESS.test(address)) throw new Error(`${code}:${address || 'missing'}`);
  return address;
};

export const canonicalEntityCommandBytes32 = (value: unknown, code: string): string => {
  const hash = String(value ?? '')
    .trim()
    .toLowerCase();
  if (!BYTES32.test(hash)) throw new Error(`${code}:${hash || 'missing'}`);
  return hash;
};

export const canonicalEntityCommandEntityId = (value: unknown): string =>
  canonicalEntityCommandBytes32(value, 'ENTITY_COMMAND_ENTITY_ID_INVALID');

export const canonicalEntityCommandBoardEpoch = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`ENTITY_COMMAND_BOARD_EPOCH_INVALID:${String(value)}`);
  }
  return value;
};

/** User commands cannot smuggle protocol messages under an author signature. */
export const isEntityCommandForbiddenTx = (tx: EntityTx): boolean => isEntityProtocolTx(tx);

export function assertEntityCommandTxs(txs: unknown): asserts txs is EntityTx[] {
  encodeEntityCommandTxs(txs);
}

/** Structure-check, encode once, bound the bytes; size check and hash share them. */
const encodeEntityCommandTxs = (txs: unknown): Uint8Array => {
  if (!Array.isArray(txs) || txs.length === 0 || txs.length > LIMITS.MEMPOOL_SIZE) {
    throw new Error(`ENTITY_COMMAND_TX_COUNT_INVALID:${Array.isArray(txs) ? txs.length : 'not-array'}`);
  }
  for (const tx of txs) {
    if (!tx || typeof tx !== 'object' || typeof (tx as { type?: unknown }).type !== 'string') {
      throw new Error('ENTITY_COMMAND_TX_INVALID');
    }
    if (isEntityCommandForbiddenTx(tx as EntityTx)) {
      throw new Error(`ENTITY_COMMAND_PROTOCOL_TX_FORBIDDEN:${String((tx as { type: unknown }).type)}`);
    }
  }
  const bytes = encodeCanonicalConsensusBytes({ version: ENTITY_COMMAND_TXS_DOMAIN, txs });
  if (bytes.byteLength > MAX_ENTITY_COMMAND_BYTES) {
    throw new Error(`ENTITY_COMMAND_BYTE_LIMIT_EXCEEDED:${bytes.byteLength}:${MAX_ENTITY_COMMAND_BYTES}`);
  }
  return bytes;
};

/**
 * Fields that claim an individual board identity must equal the command
 * author. Frame quorum authorizes collective effects; it cannot turn one
 * member's signature into another member's chat/governance identity.
 */
export const assertEntityCommandAuthorBindings = (authorSignerId: string, txs: EntityTx[]): void => {
  const author = canonicalEntityCommandSignerId(authorSignerId);
  const assertBound = (field: string, value: unknown): void => {
    const claimed = String(value ?? '')
      .trim()
      .toLowerCase();
    if (claimed !== author) {
      throw new EntityCommandRejectionError(
        `ENTITY_COMMAND_AUTHOR_FIELD_MISMATCH:${field}:${claimed || 'missing'}:${author}`,
      );
    }
  };
  for (const tx of txs) {
    if (tx.type === 'chat') assertBound('chat.from', tx.data.from);
    if (tx.type === 'materializeCrossJurisdictionSwap') {
      assertBound('materializeCrossJurisdictionSwap.proposerSignerId', tx.data.proposerSignerId);
    }
    if (tx.type === 'materializeCrossJurisdictionClear') {
      assertBound('materializeCrossJurisdictionClear.proposerSignerId', tx.data.proposerSignerId);
    }
    if (tx.type === 'propose') assertBound('propose.proposer', tx.data.proposer);
    if (tx.type === 'vote') assertBound('vote.voter', tx.data.voter);
  }
};

export const hashEntityCommandTxs = (txs: EntityTx[]): string =>
  keccakBytesHash(encodeEntityCommandTxs(txs));

const normalizeEntityCommandBody = (command: EntityCommandBody): EntityCommandBody => {
  if (command.version !== 1) throw new Error(`ENTITY_COMMAND_VERSION_INVALID:${String(command.version)}`);
  if (typeof command.nonce !== 'bigint' || command.nonce < 1n || command.nonce > UINT256_MAX) {
    throw new Error(`ENTITY_COMMAND_NONCE_INVALID:${String(command.nonce)}`);
  }
  // The owned clone (not the caller's value) is structure/size-checked and hashed.
  const body: EntityCommandBody = {
    version: 1,
    entityId: canonicalEntityCommandEntityId(command.entityId),
    stackKey: canonicalEntityCommandBytes32(command.stackKey, 'ENTITY_COMMAND_STACK_KEY_INVALID'),
    boardHash: canonicalEntityCommandBytes32(command.boardHash, 'ENTITY_COMMAND_BOARD_HASH_INVALID'),
    boardEpoch: canonicalEntityCommandBoardEpoch(command.boardEpoch),
    authorSignerId: canonicalEntityCommandSignerId(command.authorSignerId),
    authorSigner: canonicalEntityCommandAddress(command.authorSigner, 'ENTITY_COMMAND_AUTHOR_SIGNER_INVALID'),
    nonce: command.nonce,
    txsHash: canonicalEntityCommandBytes32(command.txsHash, 'ENTITY_COMMAND_TXS_HASH_INVALID'),
    txs: structuredClone(command.txs),
  };
  const computedTxsHash = hashEntityCommandTxs(body.txs);
  if (body.txsHash !== computedTxsHash) {
    throw new Error(`ENTITY_COMMAND_TXS_HASH_MISMATCH:${body.txsHash}:${computedTxsHash}`);
  }
  return body;
};

const entityCommandMessage = (command: EntityCommandBody) => {
  const { txs: _txs, ...message } = normalizeEntityCommandBody(command);
  return message;
};

/** The stack commitment binds the configured chain and contracts in the signed message. */
export const getEntityCommandTypedData = (command: EntityCommandBody) => ({
  domain: { ...ENTITY_COMMAND_SIGNING_DOMAIN },
  types: entityCommandEncoder.types,
  message: entityCommandMessage(command),
});

// One signed command is hashed by admission, disposition, signature check
// and nonce advance; the body is immutable once signed.
const commandHashMemo = new RecencyMemo<EntityCommandBody, string>(4_096);

export const hashEntityCommand = (command: EntityCommandBody): string => {
  const memoized = commandHashMemo.get(command);
  if (memoized !== undefined) return memoized;
  const hash = ethers.keccak256(ethers.concat([
    '0x1901',
    entityCommandDomainHash,
    entityCommandEncoder.hash(entityCommandMessage(command)),
  ]));
  commandHashMemo.set(command, hash);
  return hash;
};

const exactCommandKeys = new Set([
  'version',
  'entityId',
  'stackKey',
  'boardHash',
  'boardEpoch',
  'authorSignerId',
  'authorSigner',
  'nonce',
  'txsHash',
  'txs',
  'signature',
]);

export const normalizeSignedEntityCommand = (value: unknown): SignedEntityCommandV1 => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('ENTITY_COMMAND_INVALID');
  const raw = snapshotOwnDataFields(value, 'ENTITY_COMMAND_FIELDS_INVALID');
  const keys = Object.keys(raw);
  const unexpected = keys.find(key => !exactCommandKeys.has(key));
  if (unexpected || keys.length !== exactCommandKeys.size) {
    throw new Error(`ENTITY_COMMAND_FIELDS_INVALID:${unexpected ?? `count=${keys.length}`}`);
  }
  // Scalars are coerced below; an object could run toString/valueOf code.
  const nonPrimitive = keys.find(key =>
    key !== 'txs' && ((typeof raw[key] === 'object' && raw[key] !== null) || typeof raw[key] === 'function'));
  if (nonPrimitive) throw new Error(`ENTITY_COMMAND_FIELDS_INVALID:non-primitive:${nonPrimitive}`);
  const body = normalizeEntityCommandBody({
    version: raw['version'] as 1,
    entityId: String(raw['entityId'] ?? ''),
    stackKey: String(raw['stackKey'] ?? ''),
    boardHash: String(raw['boardHash'] ?? ''),
    boardEpoch: raw['boardEpoch'] as number,
    authorSignerId: String(raw['authorSignerId'] ?? ''),
    authorSigner: String(raw['authorSigner'] ?? ''),
    nonce: raw['nonce'] as bigint,
    txsHash: String(raw['txsHash'] ?? ''),
    txs: raw['txs'] as EntityTx[],
  });
  const signature = String(raw['signature'] ?? '')
    .trim()
    .toLowerCase();
  // Rejection, never a local bug: a non-canonical signature is malformed
  // ingress and evicts only this command, matching the Rust command codec.
  if (!isCanonicalCompactSignatureHex(signature)) {
    throw new EntityCommandRejectionError('ENTITY_COMMAND_SIGNATURE_INVALID');
  }
  return { ...body, signature };
};

export const signedEntityCommandTx = (command: SignedEntityCommandV1): Extract<EntityTx, { type: 'entityCommand' }> => ({
  type: 'entityCommand',
  data: command,
});

/** Exact retries are idempotent; same author/board/nonce with other bytes is equivocation. */
export const mergeEntityCommandTransactions = (txs: EntityTx[]): EntityTx[] => {
  const commands = new Map<string, string>();
  const merged: EntityTx[] = [];
  for (const tx of txs) {
    if (tx.type !== 'entityCommand') {
      merged.push(tx);
      continue;
    }
    const command = normalizeSignedEntityCommand(tx.data);
    const slot = `${command.entityId}|${command.stackKey}|${command.boardHash}|${command.boardEpoch}|${command.authorSignerId}|${command.nonce}`;
    const identity = keccakBytesHash(encodeCanonicalConsensusBytes(command));
    const prior = commands.get(slot);
    if (prior === identity) continue;
    // Nonces only grow: a rewritten same-slot command is cancelled in favor of
    // the bytes already in this batch; a loud error here evicted whole legs on
    // rebuilt retries and stranded the sender's account frames.
    if (prior !== undefined) continue;
    commands.set(slot, identity);
    merged.push({ type: 'entityCommand', data: command });
  }
  return merged;
};
