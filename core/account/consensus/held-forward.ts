/**
 * The hub's leg of a Trusted payment. The payer's leg is final, so from here on the hub owes this money to the payee.
 * The leg waits in the Account queue, like any leg for a payee whose wallet is closed, until it can commit. It never
 * leaves that queue for lack of room: counterexample: the payer paid 500, the hub had room for 0 towards the payee, the
 * leg was dropped, and the 500 stayed with the hub.
 */
import { LIMITS } from '../../config/constants';
import { isLeftEntity } from '../../protocol/identity/entity-id';
import type { AccountReplica, AccountTx } from '../../types/account';
import { deriveDelta } from '../utils';

type DirectPayment = Extract<AccountTx, { type: 'direct_payment' }>;

const gatewaySends = ({ data }: DirectPayment): boolean =>
  data.trustedGatewayEntityId?.toLowerCase() === data.fromEntityId.toLowerCase();

export const isHeldTrustedForward = (tx: AccountTx): boolean =>
  tx.type === 'direct_payment' && tx.data.deliveryMode === 'trusted' && gatewaySends(tx);

/**
 * The payer's leg travels alone in its frame. The hub may refuse it, and a refusal withdraws the whole frame, so any
 * other payment in that frame would fail with it.
 */
export const isTrustedPayerLeg = (tx: AccountTx): boolean =>
  tx.type === 'direct_payment' && tx.data.deliveryMode === 'trusted' && !gatewaySends(tx);

/**
 * The payee refused our last frame and nothing has committed since: our last proof is of the refused state, the payee's
 * is of the committed one. A new try now would get the same refusal, and the two sides would send it back and forth
 * without end. RIGHT signs a refused frame once more first; its marker allows that.
 */
export const payeeRefusedLast = (account: AccountReplica): boolean => {
  const [own, refusal] = [account.currentDisputeProofBodyHash, account.counterpartyDisputeProofBodyHash];
  return !account.pendingFrame && own !== undefined && refusal !== undefined
    && own.toLowerCase() !== refusal.toLowerCase()
    && account.lastRollbackFrameHash?.toLowerCase() !== account.counterpartyDisputeHash?.toLowerCase();
};

/** Nothing can move this leg before the Account changes, so it is no work: waking for it would sign empty frames. */
export const heldForwardWaits = (account: AccountReplica, tx: AccountTx): boolean => {
  if (tx.type !== 'direct_payment' || !isHeldTrustedForward(tx)) return false;
  if (payeeRefusedLast(account)) return true;
  const delta = account.state.deltas.get(tx.data.tokenId);
  const { fromEntity, toEntity } = account.proofHeader;
  return !delta || tx.data.amount > deriveDelta(delta, isLeftEntity(fromEntity, toEntity)).outCapacity;
};

/** Whether anything but waiting money is queued. A held payment must not stop other work of the Account. */
export const hasQueuedWork = (account: AccountReplica): boolean =>
  account.mempool.some(tx => !heldForwardWaits(account, tx));

/** Trusted payments that this hub may still take for the payee of this Account. */
export const heldForwardRoom = (account: AccountReplica): number => LIMITS.MAX_HELD_TRUSTED_PAYMENTS
  - [...account.mempool, ...account.pendingFrame?.accountTxs ?? []].filter(isHeldTrustedForward).length;
