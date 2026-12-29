import { isCrossJOpeningAccountTx } from '../../../account/consensus/dispute/deadline-policy';
import { staysThroughFreeze } from '../../../account/consensus/dispute/policy';
import { uncommittedAccountTxs } from '../../../account/input/mempool';
import { txFingerprint } from '../../../protocol/state/tx-multiset';
import { isHeldTrustedForward } from '../../../account/consensus/held-forward';
import type { AccountFrame, AccountReplica, AccountTx } from '../../../types/account';
import { collateralRequestId } from '../../../account/tx/handlers/rebalance/request-collateral';
import type { EntityCandidateEffect, EntityState } from '../../types';
import { htlcFailedEvent } from '../../../books/pay/lifecycle';
import { hasInboundPayment } from '../../../books/pay/views';
import type { BookIntentSlotWriter } from '../../books/book-intents';
import { refusedAccountIntentEvents } from './command-refusal';
import { isLeftEntity } from '../../../protocol/identity/entity-id';

type RuntimeEvent = Extract<EntityCandidateEffect, { kind: 'runtimeEvent' }>;

const sameEntity = (left: string | undefined, right: string): boolean => left?.toLowerCase() === right.toLowerCase();

/** The bilateral commit already validated these exact execution amounts. A proposal or a balance change is not a fill. */
const orderOutcome = (
  entityId: string,
  counterpartyId: string,
  frame: AccountFrame,
  proposerIsLeft: boolean,
  { data }: Extract<AccountTx, { type: 'swap_resolve' }>,
): RuntimeEvent => {
  const filled = data.giveAmount > 0n;
  return {
    kind: 'runtimeEvent',
    eventName: filled ? 'SwapFilled' : 'SwapClosed',
    data: {
      entityId,
      counterpartyId,
      // Only the other side may resolve an order, so the proposer of this frame never owns it.
      makerEntityId: isLeftEntity(entityId, counterpartyId) === proposerIsLeft ? counterpartyId : entityId,
      offerId: data.offerId,
      accountHeight: frame.height,
      accountFrameHash: frame.stateHash,
      giveTokenId: data.giveTokenId,
      wantTokenId: data.wantTokenId,
      ...(filled ? { giveAmount: data.giveAmount, wantAmount: data.wantAmount, feeAmount: data.feeAmount } : {}),
      remainingGiveAmount: data.expectedRestingGiveAmount - data.giveAmount,
      closed: data.cancelRemainder,
      ...(data.comment ? { reason: data.comment } : {}),
    },
  };
};

/**
 * Read before a dispute freezes the Account, which drops the unanswered proposal. The hub held these payments for the
 * payee, who may win the dispute with that proposal or without it. The committed state cannot tell, so the history
 * names each one and the operator settles it by the final proof.
 */
export const paymentsInDoubt = (
  entityId: string,
  counterpartyId: string,
  { pendingFrame }: AccountReplica,
): RuntimeEvent[] => {
  if (!pendingFrame) return [];
  const { accountTxs, stateHash: accountFrameHash } = pendingFrame;
  return accountTxs.flatMap(tx => tx.type === 'direct_payment' && isHeldTrustedForward(tx) ? [{
    kind: 'runtimeEvent' as const,
    eventName: 'PaymentInDoubt',
    data: { entityId, counterpartyId, tokenId: tx.data.tokenId, amount: tx.data.amount, accountFrameHash },
  }] : []);
};

/**
 * After a rollback the peer still holds our signature on some of the queue. The Account from before this Entity frame tells
 * what cannot be among it: a row that it did not hold came within this frame, and no frame of ours has left since. The
 * inline engine holds such a row in the queue and the worker engine holds it staged, so never judge it by its place.
 */
const readWorkThatNeverLeft = (
  { mempool, rollbackCount }: AccountReplica,
  staged: readonly AccountTx[],
  beforeFrame: AccountReplica | undefined,
): readonly AccountTx[] => {
  const queued = [...mempool, ...staged];
  if (rollbackCount === 0) return queued;
  if (!beforeFrame) return [];
  const held = new Set(uncommittedAccountTxs(beforeFrame).map(txFingerprint));
  return queued.filter(tx => !held.has(txFingerprint(tx)));
};

/** Read before a dispute freezes the Account, which drops its queue: what never left has failed. */
export const endWorkDroppedByFreeze = (
  state: EntityState,
  counterpartyId: string,
  account: AccountReplica,
  work: { staged: readonly AccountTx[] | undefined; beforeFrame: AccountReplica | undefined },
  bookIntentSlot: BookIntentSlotWriter,
): { candidateEffects: RuntimeEvent[]; accountTxs: Array<{ accountId: string; tx: AccountTx }> } => {
  const reason = 'account_in_dispute';
  const candidateEffects: RuntimeEvent[] = [];
  const accountTxs: Array<{ accountId: string; tx: AccountTx }> = [];
  for (const tx of readWorkThatNeverLeft(account, work.staged ?? [], work.beforeFrame)) {
    // The end of a cross-chain opening is told by its route.
    if (staysThroughFreeze(tx) || isCrossJOpeningAccountTx(tx)) continue;
    if (tx.type !== 'htlc_lock') {
      candidateEffects.push(...refusedAccountIntentEvents(state.entityId, counterpartyId, tx.type === 'direct_payment'
        ? { failedDirectPayments: [{ data: tx.data, reason }] }
        : { refusedTransactions: [{ tx, reason }] }));
      continue;
    }
    const { hashlock } = tx.data;
    const entry = bookIntentSlot.getPaybookEntry(state, hashlock);
    if (!entry || entry.outboundEntity?.toLowerCase() !== counterpartyId.toLowerCase()) continue;
    if (entry.secret && hasInboundPayment(entry) && !entry.inboundSettled) {
      // We hold the secret and collect the inbound lock with it. Only the forward is over.
      const open = bookIntentSlot.getPaybookEntryForWrite(state, hashlock);
      if (open) open.outboundSettled = true;
      continue;
    }
    if (hasInboundPayment(entry)) {
      if (!entry.inboundSettled) accountTxs.push({ accountId: entry.inboundEntity, tx: {
        type: 'htlc_resolve', data: { lockId: hashlock, outcome: 'error', reason: `forward_failed:${reason}` },
      } });
    } else candidateEffects.push(htlcFailedEvent(state.entityId, entry, reason));
    bookIntentSlot.deletePaybookEntry(state, hashlock);
  }
  return { candidateEffects, accountTxs };
};

/**
 * What the other side brought into the Account: the history makes its rows from this event. A received frame is no fact
 * yet, because this side may refuse it now and commit it later, or its own frame may win.
 */
export const receivedFrameEvents = (
  entityId: string,
  counterpartyId: string,
  { stateHash: accountFrameHash, accountTxs }: AccountFrame,
  proposerIsLeft: boolean,
): RuntimeEvent[] => isLeftEntity(entityId, counterpartyId) === proposerIsLeft ? [] : [{
  kind: 'runtimeEvent',
  eventName: 'AccountFrameReceived',
  data: {
    entityId,
    counterpartyId,
    accountFrameHash,
    // The onion of a lock is the bulk of a frame and says nothing to a person.
    accountTxs: accountTxs.map(tx => {
      if (tx.type !== 'htlc_lock') return tx;
      const { envelope: _onion, ...data } = tx.data;
      return { type: tx.type, data };
    }),
  },
}];

/** The wallet may ask for collateral by itself, so the person must learn the fee. A request that the frame skipped took none. */
export const collateralRequestedEvents = (
  { entityId, accounts }: EntityState,
  counterpartyId: string,
  { accountTxs, height }: AccountFrame,
  proposerIsLeft: boolean,
): RuntimeEvent[] => {
  if (isLeftEntity(entityId, counterpartyId) !== proposerIsLeft) return [];
  // A frame may repeat the request of a token, and only one of them opens it.
  const tokenIds = new Set(accountTxs.flatMap(tx => tx.type === 'request_collateral' ? [tx.data.tokenId] : []));
  return [...tokenIds].flatMap((tokenId): RuntimeEvent[] => {
    const request = accounts.get(counterpartyId)?.state.requestedRebalanceFeeState.get(tokenId);
    if (request?.requestId !== collateralRequestId(proposerIsLeft, tokenId, height)) return [];
    const { requestId, requestedAmount: amount, feePaidUpfront: feeAmount } = request;
    return [{ kind: 'runtimeEvent', eventName: 'CollateralRequested', data: { entityId, counterpartyId, requestId, tokenId, amount, feeAmount } }];
  });
};

/**
 * What a committed Account frame ended for the person who gave the command.
 * The frame leaves only new balances behind, so the wallet learns the outcome from these events.
 */
export const committedOutcomeEvents = (
  entityId: string,
  counterpartyId: string,
  frame: AccountFrame,
  proposerIsLeft: boolean,
  accountTx: AccountTx,
): RuntimeEvent[] => {
  if (accountTx.type === 'swap_resolve') {
    return [orderOutcome(entityId, counterpartyId, frame, proposerIsLeft, accountTx)];
  }
  if (accountTx.type !== 'direct_payment') return [];
  const { data } = accountTx;
  // The gateway of a "Trusted" payment signs the second leg; that leg is not a payment of its own.
  if (!sameEntity(data.fromEntityId, entityId) || sameEntity(data.trustedGatewayEntityId, entityId)) return [];
  return [{
    kind: 'runtimeEvent',
    eventName: 'PaymentSent',
    data: {
      entityId,
      counterpartyId,
      targetEntityId: data.route.at(-1) ?? data.toEntityId,
      tokenId: data.tokenId,
      amount: data.forwardAmount ?? data.amount,
      ...(data.forwardAmount === undefined ? {} : { feeAmount: data.amount - data.forwardAmount }),
      deliveryMode: data.deliveryMode,
    },
  }];
};
