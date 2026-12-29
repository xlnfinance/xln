import type { EntityInfraContext } from '../../../types/entity/infra-context';
import type { EntityState } from '../../types';
import type { EntityTx } from '../../../types/entity-tx';
import { MAX_ENTITY_FRAME_TX_BYTES } from '../frame';
import { preparedHtlcBindingKey } from '../../../types/entity/htlc-infra-context';
import { collectHtlcContextKeys, createHtlcTxExpander } from '../../../books/pay/materialize-context';

type MeasuredPrefix = {
  state: EntityState;
  txs: readonly EntityTx[];
  entityContext: EntityInfraContext;
  requiredPrefixCount: number;
  maxBytes: number;
  measure: (count: number) => number;
  txBytes: (count: number) => number;
  replayed: boolean;
};

/** Prefixes in [first, last] contain every prepared key and no other key. */
const contextPrefixRange = ({ state, txs: allTxs, entityContext }: MeasuredPrefix) => {
  const persistedKeys = new Set([
    ...entityContext.htlc.entries.map(entry => preparedHtlcBindingKey(entry.binding)),
    ...entityContext.htlc.originated.map(payment => payment.txHash),
  ]);
  const observedKeys = new Set<string>();
  // A payment may become effective only after several signed votes in this prefix.
  const expand = createHtlcTxExpander(state);
  let compatiblePrefixCount = 0;
  let completePrefixCount = persistedKeys.size === 0 ? 0 : -1;
  for (let index = 0; index < allTxs.length; index += 1) {
    const tx = allTxs[index];
    if (!tx) throw new Error(`ENTITY_REPLAY_TX_PREFIX_GAP:${index}`);
    const keys = collectHtlcContextKeys(expand(tx));
    if (keys.some(key => !persistedKeys.has(key))) break;
    for (const key of keys) observedKeys.add(key);
    compatiblePrefixCount = index + 1;
    if (completePrefixCount < 0 && observedKeys.size === persistedKeys.size) {
      completePrefixCount = compatiblePrefixCount;
    }
  }
  if (observedKeys.size !== persistedKeys.size || completePrefixCount < 0) {
    throw new Error(
      `ENTITY_REPLAY_HTLC_PREFIX_MISSING:` +
      `expected=${persistedKeys.size}:observed=${observedKeys.size}`,
    );
  }
  return { first: completePrefixCount, last: compatiblePrefixCount };
};

const nextWireFitCandidate = (
  candidate: number,
  requiredPrefixCount: number,
  bytes: number,
  txBytes: number,
  maxBytes: number,
): number => {
  const minCandidate = Math.max(1, requiredPrefixCount);
  // A discarded context's byte size is unavailable on replay. Ceil-halving
  // reaches 1 from 10,000 in 14 steps, measuring the required prefix exactly.
  if (candidate > minCandidate) return Math.max(minCandidate, Math.ceil(candidate / 2));
  throw new Error(
    requiredPrefixCount > 0
      ? `ENTITY_REQUIRED_TX_PREFIX_UNFITTABLE:${requiredPrefixCount}:${bytes}:${txBytes}`
      : txBytes > MAX_ENTITY_FRAME_TX_BYTES
      ? `ENTITY_FRAME_HEAD_TX_BYTE_LIMIT_EXCEEDED:${txBytes}:${MAX_ENTITY_FRAME_TX_BYTES}`
      : `ENTITY_FRAME_HEAD_WIRE_LIMIT_EXCEEDED:${bytes}:${maxBytes}`,
  );
};

/**
 * Both paths try the same counts. Replay skips candidates needing keys outside
 * the saved context. Live reuses observations while the key set is unchanged
 * (e.g. a retransmitted lock) so a gossip update cannot change the boundary.
 * Only removing a key calls for a new live context.
 */
export const fitMeasuredEntityPrefix = (input: MeasuredPrefix): { count: number; fits: boolean } => {
  const { requiredPrefixCount, maxBytes, measure, txBytes, replayed } = input;
  let count = input.txs.length;
  // No second HTLC expansion when the first live candidate fits.
  let range = replayed ? contextPrefixRange(input) : undefined;
  while (true) {
    const bytes = measure(count);
    const transactionBytes = txBytes(count);
    if ((!range || count <= range.last) && bytes <= maxBytes && transactionBytes <= MAX_ENTITY_FRAME_TX_BYTES) {
      return { count, fits: true };
    }
    range ??= contextPrefixRange(input);
    const required = Math.max(1, requiredPrefixCount);
    if (range.last < required) {
      throw new Error(`ENTITY_REPLAY_HTLC_PREFIX_UNFITTABLE:required=${required}:fitted=${range.last}`);
    }
    count = nextWireFitCandidate(count, requiredPrefixCount, bytes, transactionBytes, maxBytes);
    if (count >= range.first) continue;
    if (!replayed) return { count, fits: false };
    throw new Error(`ENTITY_REPLAY_HTLC_PREFIX_UNFITTABLE:required=${range.first}:fitted=${count}`);
  }
};
