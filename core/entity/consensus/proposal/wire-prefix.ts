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
  const ratio = Math.min(maxBytes / bytes, MAX_ENTITY_FRAME_TX_BYTES / txBytes);
  const next = Math.min(candidate - 1, Math.floor(candidate * 0.9 * ratio));
  if (next >= minCandidate) return next;
  // Never declare the required prefix unfittable based on the 0.9 heuristic
  // before measuring the exact requiredPrefixCount itself.
  if (candidate > minCandidate) return minCandidate;
  throw new Error(
    requiredPrefixCount > 0
      ? `ENTITY_REQUIRED_TX_PREFIX_UNFITTABLE:${requiredPrefixCount}:${bytes}:${txBytes}`
      : txBytes > MAX_ENTITY_FRAME_TX_BYTES
      ? `ENTITY_FRAME_HEAD_TX_BYTE_LIMIT_EXCEEDED:${txBytes}:${MAX_ENTITY_FRAME_TX_BYTES}`
      : `ENTITY_FRAME_HEAD_WIRE_LIMIT_EXCEEDED:${bytes}:${maxBytes}`,
  );
};

/** A shorter live candidate must be measured with its own prepared context. */
export const fitMeasuredEntityPrefix = (input: MeasuredPrefix): { count: number; fits: boolean } => {
  const { requiredPrefixCount, maxBytes, measure, txBytes, replayed } = input;
  let count = input.txs.length;
  while (measure(count) > maxBytes || txBytes(count) > MAX_ENTITY_FRAME_TX_BYTES) {
    count = nextWireFitCandidate(count, requiredPrefixCount, measure(count), txBytes(count), maxBytes);
    if (!replayed) return { count, fits: false };
  }
  if (replayed) {
    const range = contextPrefixRange(input);
    count = Math.min(count, range.last);
    const required = Math.max(requiredPrefixCount, range.first);
    if (count < required) {
      throw new Error(`ENTITY_REPLAY_HTLC_PREFIX_UNFITTABLE:required=${required}:fitted=${count}`);
    }
  }
  return { count, fits: true };
};
