import { safeStringify } from '../serialization';
import { encodeBinaryPayload } from '../serialization/binary-codec';
import { keccakBytesHash } from '../crypto/keccak-text';
import { MEMO_GENERATION_BYTES, RecencyMemo } from '../../support/collections/recency-memo';

export type FingerprintableTx = {
  type: string;
  data?: unknown;
};

// The same mempool tx object is fingerprinted at admission, on every proposal
// window selection and again on removal. Queued tx objects are immutable,
// except settlement transitions, whose disputeHanko Hankos are attached in place by
// the Entity witness pass; those always re-render.
const fingerprintMemos = new RecencyMemo<FingerprintableTx, string>(16_384, MEMO_GENERATION_BYTES);

export const txFingerprint = (tx: FingerprintableTx): string => {
  if (tx.type === 'settle_transition') return txFingerprintUncached(tx);
  const hit = fingerprintMemos.get(tx);
  if (hit !== undefined) return hit;
  const fingerprint = txFingerprintUncached(tx);
  fingerprintMemos.set(tx, fingerprint);
  return fingerprint;
};

/**
 * Digest of the complete body (canonical binary form), far cheaper than rendering every onion layer to JSON.
 * Peer-claimed hashes and Hankos are not an identity before body validation: two envelopes claiming one
 * `stateHash` over different txs must never share a mempool key.
 */
const txFingerprintUncached = (tx: FingerprintableTx): string => {
  if (!tx.data || typeof tx.data !== 'object' || Array.isArray(tx.data)) {
    return `${tx.type}:${safeStringify(tx.data)}`;
  }
  return `${tx.type}:${keccakBytesHash(encodeBinaryPayload(tx.data, { omitSymbolKeys: true }))}`;
};

const addOne = <K>(counts: Map<K, number>, key: K): void => {
  counts.set(key, (counts.get(key) ?? 0) + 1);
};

/** Takes one of the key out of the multiset; false when none is left. */
const takeOne = <K>(counts: Map<K, number>, key: K): boolean => {
  const count = counts.get(key);
  if (count === undefined) return false;
  if (count === 1) counts.delete(key);
  else counts.set(key, count - 1);
  return true;
};

/**
 * Remove the exact committed transaction multiset while preserving the order
 * and multiplicity of every still-pending transaction.
 */
export const removeCommittedTxsFromMempool = <
  T extends FingerprintableTx,
>(
  mempool: T[],
  committedTxs: readonly T[],
): T[] => {
  if (committedTxs.length === 0 || mempool.length === 0) return mempool;

  // Committed txs are usually the exact mempool objects: pair by identity
  // first and fingerprint (full stringify) only what identity could not pair.
  const byIdentity = new Map<T, number>();
  for (const tx of committedTxs) addOne(byIdentity, tx);
  const remaining = mempool.filter(tx => !takeOne(byIdentity, tx));
  if (byIdentity.size === 0) return remaining;

  const pendingRemovals = new Map<string, number>();
  for (const [tx, count] of byIdentity) {
    for (let index = 0; index < count; index += 1) addOne(pendingRemovals, txFingerprint(tx));
  }
  return remaining.filter(tx => !takeOne(pendingRemovals, txFingerprint(tx)));
};
