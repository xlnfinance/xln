/**
 * The hub's leg of a Trusted payment. The payer's leg is final, so from here on the hub owes this money to the payee.
 * The leg waits in the Account queue, like any leg for a payee whose wallet is closed, until it can commit. It never
 * leaves that queue for lack of room: counterexample: the payer paid 500, the hub had room for 0 towards the payee, the
 * leg was dropped, and the 500 stayed with the hub.
 */
import { LIMITS } from '../../config/constants';
import { isLeftEntity } from '../../protocol/identity/entity-id';
import type { AccountReplica, AccountTx } from '../../types/account';
import { accountMempoolHeadroom, countOncePerAccount } from '../input/mempool';
import { getSignedSettlementWorkspaceTxError } from '../tx/handlers/settlement/transition';
import { effectiveAccountOutCapacity } from '../validation/lending-risk';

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
  // A dispute closes the Account for good. The payment stays as the record of what the hub owes.
  if ((account.status ?? 'active') !== 'active' || payeeRefusedLast(account)) return true;
  // Only the end of a signed settlement frees the Account, and the payee may leave it unsent for ever.
  if (getSignedSettlementWorkspaceTxError(account, tx) !== undefined) return true;
  const delta = account.state.deltas.get(tx.data.tokenId);
  const { fromEntity, toEntity } = account.proofHeader;
  if (!delta) return true;
  const isLeft = isLeftEntity(fromEntity, toEntity);
  return tx.data.amount > effectiveAccountOutCapacity(account, tx.data.tokenId, isLeft);
};

/** Whether anything but waiting money is queued. A held payment must not stop other work of the Account. */
export const hasQueuedWork = (account: AccountReplica, stagedTxs: readonly AccountTx[] = []): boolean =>
  account.mempool.some(tx => !heldForwardWaits(account, tx))
  || stagedTxs.some(tx => !heldForwardWaits(account, tx));

/** What the hub holds for the payee of this Account, one sum per token. The hub's operator reads it. */
export const owedToPayee = (txs: readonly AccountTx[]): { toEntityId: string; tokenId: number; amount: bigint }[] => {
  const sums = new Map<number, { toEntityId: string; tokenId: number; amount: bigint }>();
  for (const tx of txs) {
    if (tx.type !== 'direct_payment' || !isHeldTrustedForward(tx)) continue;
    const { tokenId, amount, toEntityId } = tx.data;
    sums.set(tokenId, { toEntityId, tokenId, amount: amount + (sums.get(tokenId)?.amount ?? 0n) });
  }
  return [...sums.values()].sort((left, right) => left.tokenId - right.tokenId);
};

/** Trusted payments that this hub may still take for the payee of this Account. */
export const heldForwardRoom = (account: AccountReplica): number => Math.max(
  0,
  Math.min(
    LIMITS.MAX_HELD_TRUSTED_PAYMENTS
      - [...account.mempool, ...account.pendingFrame?.accountTxs ?? []].filter(isHeldTrustedForward).length,
    accountMempoolHeadroom(account),
  ),
);

/** The same room for many payments of one pass. */
export const heldForwardRoomReader = () => countOncePerAccount<AccountReplica>(heldForwardRoom);
