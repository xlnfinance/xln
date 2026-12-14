import { ethers } from 'ethers';
import { CodedError } from '../../protocol/errors/coded-error';
import { safeStringify } from '../../protocol/serialization';
import { decodeSignedTransaction, type SignedEvmTransaction, type SignedTransaction } from '../../protocol/wire/tron-transaction';

export type PreparedJWires = Readonly<{
  raw: string;
  active: SignedTransaction;
  siblings: readonly SignedEvmTransaction[];
}>;

export class InvalidPreparedWireError extends CodedError<'J_PREPARED_WIRE_INVALID'> {
  constructor(reason: string, cause?: unknown) {
    super('J_PREPARED_WIRE_INVALID', `J_PREPARED_WIRE_INVALID:${reason}`);
    this.cause = cause;
  }
}

// A native signed TRON protobuf begins with field 1 (length-delimited raw_data).
// Snapshots carry bytes only. Live callers additionally supply the adapter mode.
export const decodePreparedJTransaction = (raw: string, nativeTron?: boolean): SignedTransaction => {
  if (raw.length > 524_290 || !/^0x(?:[0-9a-f]{2})+$/.test(raw)) {
    throw new InvalidPreparedWireError('NON_CANONICAL');
  }
  try {
    const tx = decodeSignedTransaction(raw, nativeTron ?? raw.startsWith('0x0a'));
    if (tx instanceof ethers.Transaction && tx.serialized !== raw) {
      throw new InvalidPreparedWireError('NON_CANONICAL');
    }
    return tx;
  } catch (error) {
    if (error instanceof InvalidPreparedWireError) throw error;
    throw new InvalidPreparedWireError('SIGNED_TRANSACTION', error);
  }
};

/** A receipt for the same nonce only settles this batch if payer and call agree too. */
export const sameEvmExecution = (old: SignedEvmTransaction, next: SignedEvmTransaction): boolean =>
  next.type === 2 && old.type === 2 && next.from === old.from && next.nonce === old.nonce &&
  next.chainId === old.chainId && next.to === old.to && next.value === old.value &&
  next.data === old.data && next.gasLimit === old.gasLimit &&
  safeStringify(next.accessList) === safeStringify(old.accessList);

/** Validate the entire set before reading even the first receipt or requesting a fee bump. */
export const decodePreparedJWires = (
  raw: string | undefined,
  competing: readonly string[] = [],
  nativeTron?: boolean,
): PreparedJWires | null => {
  if (raw === undefined) {
    if (competing.length) throw new InvalidPreparedWireError('ORPHAN_SIBLING');
    return null;
  }
  const active = decodePreparedJTransaction(raw, nativeTron);
  const seen = new Set([active.hash]);
  const siblings = competing.map(wire => {
    const sibling = decodePreparedJTransaction(wire, false);
    if (!(active instanceof ethers.Transaction) || !(sibling instanceof ethers.Transaction)
      || !sameEvmExecution(active, sibling) || seen.has(sibling.hash)) {
      throw new InvalidPreparedWireError('SIBLING_IDENTITY');
    }
    seen.add(sibling.hash);
    return sibling;
  });
  return { raw, active, siblings };
};
