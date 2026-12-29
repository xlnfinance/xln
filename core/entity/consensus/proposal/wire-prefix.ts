import type { EntityInfraContext } from '../../../types/entity/infra-context';
import type { EntityState } from '../../types';
import type { EntityTx } from '../../../types/entity-tx';
import { MAX_ENTITY_FRAME_TX_BYTES } from '../frame';
import { preparedHtlcBindingKey } from '../../../types/entity/htlc-infra-context';
import { collectHtlcContextKeys, createEffectiveFrameReader } from '../../../books/pay/materialize-context';

type MeasuredPrefix = {
  state: EntityState;
  txs: readonly EntityTx[];
  entityContext: EntityInfraContext;
  requiredPrefixCount: number;
  maxBytes: number;
  measure: (count: number) => number;
  txBytes: (count: number) => number;
  standingVotes?: ReadonlySet<EntityTx>;
  replayed: boolean;
};

/**
 * Every prefix in [first, last] accounts for all the prepared entries. An
 * inbound lock may be repeated, but each originated payment is used once.
 * A failed draft can omit all its payments when the deciding vote stands.
 */
const contextPrefixRange = ({ state, txs, entityContext, standingVotes }: MeasuredPrefix) => {
  const inbound = new Set(entityContext.htlc.entries.map(entry => preparedHtlcBindingKey(entry.binding)));
  const originated = new Set(entityContext.htlc.originated.map(payment => payment.txHash));
  const unseen = new Set([...inbound, ...originated]);
  const expected = unseen.size;
  const reader = createEffectiveFrameReader(state);
  let first = 0;
  let last = 0;
  prefix: for (const owner of txs) {
    if (!owner) throw new Error(`ENTITY_REPLAY_TX_PREFIX_GAP:${last}`);
    // Group only within one owner. Repeated commands can share object identity.
    const payments = new Map<string | undefined, string[]>();
    for (const { tx, draftId } of reader.read(owner)) {
      const keys = collectHtlcContextKeys([tx]);
      if (keys.length === 0) continue;
      if (tx.type === 'htlcPayment') {
        const group = payments.get(draftId) ?? [];
        group.push(...keys);
        payments.set(draftId, group);
      } else {
        for (const key of keys) {
          if (!inbound.has(key)) break prefix;
          if (unseen.delete(key)) first = last + 1;
        }
      }
    }
    for (const [draftId, keys] of payments) {
      if (new Set(keys).size !== keys.length || !keys.every(key => originated.has(key))) {
        if (draftId !== undefined && standingVotes?.has(owner)) continue;
        break prefix;
      }
      for (const key of keys) {
        originated.delete(key);
        if (unseen.delete(key)) first = last + 1;
      }
    }
    reader.keep();
    last += 1;
  }
  if (unseen.size > 0 || first > last) {
    throw new Error(`ENTITY_REPLAY_HTLC_PREFIX_MISSING:expected=${expected}:observed=${expected - unseen.size}`);
  }
  return { first, last };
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
