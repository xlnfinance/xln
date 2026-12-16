import { accountInputAck, accountInputProposal } from '../../../account/consensus/flush';
import { isSecretAckPendingPayment } from '../../../books/pay/views';
import type { AccountFrame } from '../../../types/account';
import type { EntityTx } from '../../../types/entity-tx';
import type { EntityState } from '../../types';
import { MalformedEntityFrameInputError } from '../../tx/processing/invariant-errors';

export type SecretAckPlan = Readonly<{
  deferTimeout(peer: string, hashlock: string): boolean;
  confirm(peer: string, hashlock: string): void;
  assertConfirmed(): void;
}>;

/**
 * A wake runs first. Inline Accounts still hold the lock, while a worker may
 * already have removed it. Use the same parent proposal for both. The ACK
 * only defers its own deadline within this candidate: Account consensus must
 * actually commit the secret before Books can publish any of the slots.
 */
export const planSecretAcks = (state: EntityState, txs: readonly EntityTx[]): SecretAckPlan | undefined => {
  if (txs[0]?.type !== 'scheduledWake' || txs.length === 1 || !state.paybook.entries.size) return;
  const pending = new Map<string, { tx: Extract<EntityTx, { type: 'accountInput' }>; deferred: boolean }>();
  // An ACK and its successor proposal can arrive in separate inputs in one Entity frame.
  const acknowledgedHeads = new Map<string, AccountFrame>();
  for (const tx of txs) {
    if (tx.type !== 'accountInput') continue;
    const peer = tx.data.fromEntityId.toLowerCase();
    const account = state.accounts.get(peer);
    if (!account || account.status !== 'active' || account.activeDispute) continue;
    const ack = accountInputAck(tx.data);
    const head = acknowledgedHeads.get(peer);
    const local = head ? undefined : account.pendingFrame;
    const acknowledged = local && ack && ack.height === local.height &&
      ack.frameHash.toLowerCase() === local.stateHash.toLowerCase() ? local : undefined;
    const proposal = accountInputProposal(tx.data)?.frame;
    // A same-height proposal from RIGHT cannot replace our pending LEFT frame.
    const competing = local && !acknowledged && account.state.leftEntity !== peer;
    const parent = acknowledged ?? head ?? account.currentFrame;
    const incoming = !competing && proposal?.height === parent.height + 1 &&
      proposal.prevFrameHash === (parent.height === 0 ? 'genesis' : parent.stateHash) ? proposal : undefined;
    if (acknowledged) acknowledgedHeads.set(peer, acknowledged);
    for (const frame of [acknowledged, incoming]) {
      if (!frame) continue;
      for (const item of frame.accountTxs) {
        if (item.type !== 'htlc_resolve' || item.data.outcome !== 'secret') continue;
        const hashlock = item.data.lockId.toLowerCase();
        const entry = state.paybook.entries.get(hashlock);
        if (entry && isSecretAckPendingPayment(entry) && entry.inboundEntity.toLowerCase() === peer) {
          pending.set(hashlock, { tx, deferred: false });
        }
      }
    }
  }
  if (!pending.size) return;
  return {
    deferTimeout(peer, hashlock) {
      const entry = pending.get(hashlock);
      if (!entry || entry.tx.data.fromEntityId.toLowerCase() !== peer.toLowerCase()) return false;
      entry.deferred = true;
      return true;
    },
    confirm(peer, hashlock) {
      if (pending.get(hashlock)?.tx.data.fromEntityId.toLowerCase() === peer.toLowerCase()) pending.delete(hashlock);
    },
    assertConfirmed() {
      for (const [hashlock, entry] of pending) {
        if (!entry.deferred) continue;
        const error = new MalformedEntityFrameInputError('accountInput', `HTLC_SECRET_ACK_NOT_COMMITTED:${hashlock}`);
        error.frameTx = entry.tx;
        throw error;
      }
    },
  };
};
