import { isValidEntityId } from '../../../protocol/identity';
import { canonicalizeBinaryPayload } from '../../../protocol/serialization/binary-codec';
import { txFingerprint } from '../../../protocol/state/tx-multiset';
import type { EntityTx } from '../../../types/entity-tx';

type AccountInputTx = Extract<EntityTx, { type: 'accountInput' }>;

/**
 * An exact ACK fingerprint contains its sender. Distinct senders cannot
 * collide, but even identical headers from one sender require the full body.
 * Keep the first immutable input until a second input needs that comparison.
 */
export class AccountInputReplayIndex {
  readonly #bySender = new Map<string, AccountInputTx | Set<string>>();

  admit(tx: AccountInputTx): boolean {
    const data = tx.data;
    const defer =
      ((data?.kind === 'ack' && data.ack) ||
        (data?.kind === 'ack_frame' && Array.isArray(data.proposal?.frame?.accountTxs))) &&
      isValidEntityId(data.fromEntityId) &&
      isValidEntityId(data.toEntityId);
    const key = defer ? data.fromEntityId : '';
    const previous = this.#bySender.get(key);
    if (defer && previous === undefined) {
      // Preserve the codec's data/descriptor checks before ingress cloning.
      // Only projection, packing and hashing can wait until a possible retry.
      canonicalizeBinaryPayload(data, { omitSymbolKeys: true });
      this.#bySender.set(key, tx);
      return true;
    }
    const fingerprints = previous instanceof Set ? previous : new Set<string>();
    if (previous && !(previous instanceof Set)) fingerprints.add(txFingerprint(previous));
    const fingerprint = txFingerprint(tx);
    this.#bySender.set(key, fingerprints);
    if (fingerprints.has(fingerprint)) return false;
    fingerprints.add(fingerprint);
    return true;
  }
}
