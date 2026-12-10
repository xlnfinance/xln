import type { RscoreWireValue } from '../client';
import { buffersEqual } from '../../protocol/serialization';

export type RscoreCheckpointToken = [
  baseRevision: number | bigint,
  revision: number | bigint,
  accountsRoot: Uint8Array,
  signerDigest: Uint8Array,
  accountCount: number,
];

export type RscoreCheckpointChanges = Readonly<{
  /** Acknowledges these incremental rows after the Runtime WAL fsync. */
  commitToken: RscoreCheckpointToken;
  /** Stored with the rows and handed to RestoreExact after a process death. */
  restoreToken: RscoreCheckpointToken;
  accounts: RscoreWireValue[][];
  removed: Uint8Array[];
}>;

/** Exact materialized rows handed back to RestoreExact after a process death. */
export type RscoreExactCheckpoint = Readonly<{
  ownerEntityId: string;
  protocolFingerprint: string;
  restoreToken: RscoreCheckpointToken;
  accounts: RscoreWireValue[][];
}>;

const isDenseArray = (value: unknown): value is unknown[] => {
  if (!Array.isArray(value)) return false;
  for (let index = 0; index < value.length; index += 1) {
    if (!(index in value)) return false;
  }
  return true;
};

const toByteView = (bytes: Uint8Array): Buffer =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

export const rscoreCheckpointTuple = (
  value: unknown,
  arity: number,
  field: string,
): RscoreWireValue[] => {
  if (
    !Number.isSafeInteger(arity) ||
    arity < 0 ||
    !isDenseArray(value) ||
    value.length !== arity
  ) {
    throw new Error(`RSCORE_CHECKPOINT_${field}_ARITY`);
  }
  return value as RscoreWireValue[];
};

export const rscoreCheckpointList = (value: unknown, field: string): RscoreWireValue[] => {
  if (!isDenseArray(value)) throw new Error(`RSCORE_CHECKPOINT_${field}_LIST`);
  return value as RscoreWireValue[];
};

export const rscoreCheckpointBytes = (
  value: unknown,
  length: number,
  field: string,
): Uint8Array => {
  if (
    !Number.isSafeInteger(length) ||
    length < 0 ||
    !(value instanceof Uint8Array) ||
    value.byteLength !== length
  ) {
    throw new Error(`RSCORE_CHECKPOINT_${field}_BYTES`);
  }
  return value;
};

const checkpointUnsigned = (value: unknown, field: string): number | bigint => {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return value === 0 ? 0 : value;
  }
  if (typeof value === 'bigint' && value >= 0n && value <= 0xffff_ffff_ffff_ffffn) return value;
  throw new Error(`RSCORE_CHECKPOINT_${field}_INTEGER`);
};

export const decodeRscoreCheckpointToken = (
  value: unknown,
  field: string,
): RscoreCheckpointToken => {
  const tuple = rscoreCheckpointTuple(value, 5, `${field}_TOKEN`);
  const count = checkpointUnsigned(tuple[4], `${field}_ACCOUNT_COUNT`);
  if (typeof count !== 'number' || count > 65_536) {
    throw new Error(`RSCORE_CHECKPOINT_${field}_ACCOUNT_COUNT`);
  }
  return [
    checkpointUnsigned(tuple[0], `${field}_BASE_REVISION`),
    checkpointUnsigned(tuple[1], `${field}_REVISION`),
    rscoreCheckpointBytes(tuple[2], 32, `${field}_ACCOUNTS_ROOT`),
    rscoreCheckpointBytes(tuple[3], 32, `${field}_SIGNER_DIGEST`),
    count,
  ];
};

const sameRscoreCheckpointTokenBody = (
  left: RscoreCheckpointToken,
  right: RscoreCheckpointToken,
): boolean =>
  BigInt(left[1]) === BigInt(right[1]) &&
  buffersEqual(toByteView(left[2]), toByteView(right[2])) &&
  buffersEqual(toByteView(left[3]), toByteView(right[3])) &&
  left[4] === right[4];

export const decodeRscoreCheckpointChanges = (value: unknown): RscoreCheckpointChanges => {
  const tuple = rscoreCheckpointTuple(value, 4, 'RESPONSE');
  const commitToken = decodeRscoreCheckpointToken(tuple[0], 'COMMIT');
  const restoreToken = decodeRscoreCheckpointToken(tuple[1], 'RESTORE');
  if (
    BigInt(commitToken[1]) < BigInt(commitToken[0]) ||
    !sameRscoreCheckpointTokenBody(commitToken, restoreToken) ||
    BigInt(restoreToken[0]) !== BigInt(restoreToken[1])
  ) {
    throw new Error('RSCORE_CHECKPOINT_TOKEN_RELATION');
  }
  const accountKeys = new Set<string>();
  const accounts = rscoreCheckpointList(tuple[2], 'ACCOUNTS')
    .map((account, index) => {
      const row = rscoreCheckpointTuple(account, 15, `ACCOUNT_${index}`);
      const accountId = rscoreCheckpointBytes(row[0], 32, `ACCOUNT_${index}_ID`);
      rscoreCheckpointBytes(row[1], 32, `ACCOUNT_${index}_LEAF`);
      const key = toByteView(accountId).toString('hex');
      if (accountKeys.has(key)) {
        throw new Error('RSCORE_CHECKPOINT_ACCOUNT_DUPLICATE');
      }
      accountKeys.add(key);
      return row;
    });
  const removed = rscoreCheckpointList(tuple[3], 'REMOVED')
    .map((accountId, index) => rscoreCheckpointBytes(accountId, 32, `REMOVED_${index}`));
  const removedKeys = new Set<string>();
  for (const accountId of removed) {
    const key = toByteView(accountId).toString('hex');
    if (removedKeys.has(key)) {
      throw new Error('RSCORE_CHECKPOINT_REMOVED_DUPLICATE');
    }
    if (accountKeys.has(key)) {
      throw new Error('RSCORE_CHECKPOINT_ACCOUNT_REMOVED_CONFLICT');
    }
    removedKeys.add(key);
  }
  return { commitToken, restoreToken, accounts, removed };
};
