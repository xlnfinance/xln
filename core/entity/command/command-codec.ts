import { RecencyMemo } from '../../support/collections/recency-memo';
import { isCanonicalCompactSignatureHex } from '../../account/crypto';
import { encodeCanonicalConsensusBytes } from '../../protocol/serialization/binary-codec';
import { keccakBytesHash } from '../../protocol/crypto/keccak-text';
import { ethers } from 'ethers';

import { LIMITS } from '../../config/constants';

import type { EntityTx, SignedEntityCommandV1 } from '../../types/entity-tx';
import {
  assertTxBatchStructure,
  canonicalEntityBoardSignerId,
  isEntityProtocolTx,
  snapshotOwnDataFields,
} from '../auth/authorization';
import { EntityCommandRejectionError } from '../tx/processing/invariant-errors';

const ENTITY_COMMAND_DOMAIN = 'xln:entity-command:binary' as const;
export const UNREGISTERED_ENTITY_COMMAND_STACK_KEY = ethers
  .id('xln:entity-command:unregistered-stack:v1')
  .toLowerCase();
// A signed command must fit the frame's transaction half with room for its envelope.
export const MAX_ENTITY_COMMAND_BYTES = Math.floor(LIMITS.MAX_FRAME_SIZE_BYTES / 2) - 1024 * 1024;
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

/** Structure-check, encode once, bound the bytes; size check and hash share them. */
const encodeEntityCommandTxs = (txs: unknown): Uint8Array => {
  // User commands cannot smuggle protocol messages under an author signature.
  assertTxBatchStructure(txs, 'ENTITY_COMMAND', tx => {
    if (isEntityProtocolTx(tx)) throw new Error(`ENTITY_COMMAND_PROTOCOL_TX_FORBIDDEN:${tx.type}`);
  });
  const bytes = encodeCanonicalConsensusBytes({ version: ENTITY_COMMAND_DOMAIN, txs });
  if (bytes.byteLength > MAX_ENTITY_COMMAND_BYTES) {
    throw new EntityCommandRejectionError(
      `ENTITY_COMMAND_BYTE_LIMIT_EXCEEDED:${bytes.byteLength}:${MAX_ENTITY_COMMAND_BYTES}`,
    );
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
    switch (tx.type) {
      case 'chat':
        assertBound('chat.from', tx.data.from);
        break;
      case 'materializeCrossJurisdictionSwap':
      case 'materializeCrossJurisdictionClear':
        assertBound(`${tx.type}.proposerSignerId`, tx.data.proposerSignerId);
        break;
      case 'propose':
        assertBound('propose.proposer', tx.data.proposer);
        break;
      case 'vote':
        assertBound('vote.voter', tx.data.voter);
        break;
    }
  }
};

export const hashEntityCommandTxs = (txs: unknown): string =>
  keccakBytesHash(encodeEntityCommandTxs(txs));

function assertEntityCommandTxsHash(txs: unknown, txsHash: string): asserts txs is EntityTx[] {
  const computed = hashEntityCommandTxs(txs);
  if (txsHash !== computed) throw new Error(`ENTITY_COMMAND_TXS_HASH_MISMATCH:${txsHash}:${computed}`);
}

/** Check and own every field of an untrusted or locally built body. */
const normalizeEntityCommandBody = (command: Readonly<Record<keyof EntityCommandBody, unknown>>): EntityCommandBody => {
  if (command.version !== 1) throw new Error(`ENTITY_COMMAND_VERSION_INVALID:${String(command.version)}`);
  if (typeof command.nonce !== 'bigint' || command.nonce < 1n) {
    throw new Error(`ENTITY_COMMAND_NONCE_INVALID:${String(command.nonce)}`);
  }
  const scalars = {
    version: 1 as const,
    entityId: canonicalEntityCommandEntityId(command.entityId),
    stackKey: canonicalEntityCommandBytes32(command.stackKey, 'ENTITY_COMMAND_STACK_KEY_INVALID'),
    boardHash: canonicalEntityCommandBytes32(command.boardHash, 'ENTITY_COMMAND_BOARD_HASH_INVALID'),
    boardEpoch: canonicalEntityCommandBoardEpoch(command.boardEpoch),
    authorSignerId: canonicalEntityCommandSignerId(command.authorSignerId),
    authorSigner: canonicalEntityCommandAddress(command.authorSigner, 'ENTITY_COMMAND_AUTHOR_SIGNER_INVALID'),
    nonce: command.nonce,
    txsHash: canonicalEntityCommandBytes32(command.txsHash, 'ENTITY_COMMAND_TXS_HASH_INVALID'),
  };
  // The owned clone (not the caller's value) is structure/size-checked and hashed.
  const txs: unknown = structuredClone(command.txs);
  assertEntityCommandTxsHash(txs, scalars.txsHash);
  return { ...scalars, txs };
};

// One signed command is hashed by admission, disposition, signature check
// and nonce advance; the body is immutable once signed.
const commandHashMemo = new RecencyMemo<EntityCommandBody, string>(4_096);

export const hashEntityCommand = (command: EntityCommandBody): string => {
  const memoized = commandHashMemo.get(command);
  if (memoized !== undefined) return memoized;
  // The signature covers the transactions through txsHash.
  const { txs: _hashed, ...header } = normalizeEntityCommandBody(command);
  return commandHashMemo.set(command, keccakBytesHash(
    encodeCanonicalConsensusBytes({ domain: ENTITY_COMMAND_DOMAIN, ...header }),
  ));
};

const COMMAND_FIELDS: ReadonlySet<string> = new Set<keyof SignedEntityCommandV1>([
  'version', 'entityId', 'stackKey', 'boardHash', 'boardEpoch',
  'authorSignerId', 'authorSigner', 'nonce', 'txsHash', 'txs', 'signature',
]);

export const normalizeSignedEntityCommand = (value: unknown): SignedEntityCommandV1 => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('ENTITY_COMMAND_INVALID');
  const raw = snapshotOwnDataFields(value, 'ENTITY_COMMAND_FIELDS_INVALID');
  const keys = Object.keys(raw);
  const unexpected = keys.find(key => !COMMAND_FIELDS.has(key));
  if (unexpected || keys.length !== COMMAND_FIELDS.size) {
    throw new Error(`ENTITY_COMMAND_FIELDS_INVALID:${unexpected ?? `count=${keys.length}`}`);
  }
  // Scalars are coerced below; an object could run toString/valueOf code.
  const nonPrimitive = keys.find(key =>
    key !== 'txs' && ((typeof raw[key] === 'object' && raw[key] !== null) || typeof raw[key] === 'function'));
  if (nonPrimitive) throw new Error(`ENTITY_COMMAND_FIELDS_INVALID:non-primitive:${nonPrimitive}`);
  const body = normalizeEntityCommandBody(raw as Record<keyof EntityCommandBody, unknown>);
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

export const signedEntityCommandTx = (command: SignedEntityCommandV1): EntityTx => ({
  type: 'entityCommand',
  data: command,
});

/** The first command of one author/board/nonce stays, an exact retry and a rewrite alike are dropped. */
export const mergeEntityCommandTransactions = (txs: EntityTx[]): EntityTx[] => {
  const slots = new Set<string>();
  const merged: EntityTx[] = [];
  for (const tx of txs) {
    if (tx.type !== 'entityCommand') {
      merged.push(tx);
      continue;
    }
    const command = normalizeSignedEntityCommand(tx.data);
    const slot = `${command.entityId}|${command.stackKey}|${command.boardHash}|${command.boardEpoch}|${command.authorSignerId}|${command.nonce}`;
    // Nonces only grow: a rewritten same-slot command is cancelled in favor of
    // the bytes already in this batch; a loud error here evicted whole legs on
    // rebuilt retries and stranded the sender's account frames.
    if (slots.has(slot)) continue;
    slots.add(slot);
    merged.push({ type: 'entityCommand', data: command });
  }
  return merged;
};
