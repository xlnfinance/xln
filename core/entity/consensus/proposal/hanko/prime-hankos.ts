import { primeRecoveredHankoSignatures } from '../../../../hanko/codec';
import { cryptoPoolEnabled } from '../../../../protocol/crypto/crypto-pool';
import type { EntityTx } from '../../../../types/entity-tx';
import { accountInputHankos } from '../../input/hanko-witness';

/**
 * Every inbound Account input carries the digests its Hankos sign (frame
 * `stateHash`, ack `frameHash`, disputeHanko `hash`). Recover all of them on the worker
 * pool while the main thread fits the proposal, so the synchronous verifiers in
 * frame apply hit the memo instead of running secp256k1 one input at a time.
 * Resident Account workers verify dispute signatures in their own isolate;
 * warming those signatures here cannot reach their cache. In that mode keep
 * only frame signatures needed by Entity routing. Verification stays unchanged.
 */
export const primeProposalHankos = (
  txs: readonly EntityTx[],
  scope: 'frame-and-dispute' | 'frame',
): Promise<number> | null => {
  if (!cryptoPoolEnabled()) return null;
  const items = txs.flatMap(tx => tx.type === 'accountInput' ? accountInputHankos(tx.data) : [])
    .flatMap(({ hash, type, hanko }) =>
      hanko && (type === 'accountFrame' || scope === 'frame-and-dispute') ? [{ digest: hash, hanko }] : []);
  if (items.length === 0) return null;
  return primeRecoveredHankoSignatures(items);
};
