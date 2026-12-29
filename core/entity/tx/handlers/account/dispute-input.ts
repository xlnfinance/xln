import { automaticBroadcast } from '../j-batch/automatic-broadcast';
import type { AccountInput, AccountReplica } from '../../../../types/account';
import type { EntityInput, EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import type { AccountInputDisputeRequired } from '../../../../account/consensus/types';
import { addMessage } from '../../../frame-events';
import { armPaymentSecretAckTimeout, persistVerifiedPaymentSecret } from '../../../../books/pay/lifecycle';
import { handlePrepareDispute } from '../dispute';
import type { CommittedAccountEffects } from './committed-input';
import { hasInboundPayment } from '../../../../books/pay/views';
import type { BookIntentSlotWriter } from '../../../books/book-intents';

type UnsafeFrameContext = {
  env: EntityRuntimeContext;
  state: EntityState;
  input: AccountInput;
  account: AccountReplica;
  counterpartyId: string;
  createdAccount: boolean;
  dispute: AccountInputDisputeRequired;
  effects: CommittedAccountEffects;
  bookIntentSlot?: BookIntentSlotWriter;
};

type UnsafeFrameOutcome = {
  newState: EntityState;
  outputs: EntityInput[];
};

const persistDisputeEvidenceSecrets = (context: UnsafeFrameContext): void => {
  const { state, account, counterpartyId, dispute, effects, bookIntentSlot } = context;
  const localIsLeft = account.state.leftEntity.toLowerCase() === state.entityId.toLowerCase();
  for (const { hashlock, secret } of dispute.evidenceSecrets) {
    if (!bookIntentSlot) throw new Error('ACCOUNT_INPUT_BOOK_INTENT_SLOT_REQUIRED');
    const lock = [...account.state.locks.values()].find(
      candidate => candidate.hashlock.toLowerCase() === hashlock.toLowerCase(),
    );
    if (!lock) throw new Error(`HTLC_DISPUTE_EVIDENCE_LOCK_MISSING:${hashlock}`);
    const existing = bookIntentSlot.getPaybookEntry(state, lock.hashlock);
    const localSentLock = lock.senderIsLeft === localIsLeft;
    const existingEndpoint = localSentLock ? existing?.outboundEntity : existing?.inboundEntity;
    // Skip conflicting stale/reused paybook entries so evidence persistence never aborts dispute start.
    if (existing && (
      (existing.secret && existing.secret.toLowerCase() !== secret.toLowerCase())
      || (existing.tokenId !== undefined && existing.tokenId !== lock.tokenId)
      || (!localSentLock && existing.amount !== undefined && existing.amount !== lock.amount)
      || (existingEndpoint !== undefined && existingEndpoint.toLowerCase() !== counterpartyId.toLowerCase())
    )) continue;
    const hadSecret = Boolean(existing?.secret);
    const hadAckPending = Boolean(existing?.secretAckPending);
    const route = persistVerifiedPaymentSecret(state, counterpartyId, lock, secret, bookIntentSlot);
    if (!hadSecret && route.pendingFee) {
      bookIntentSlot.addPaybookFees(state, route.pendingFee);
      delete route.pendingFee;
    }
    if (!localSentLock || !hasInboundPayment(route) || route.inboundSettled || hadSecret) continue;
    effects.accountTxs.push({
      accountId: route.inboundEntity,
      tx: {
        type: 'htlc_resolve',
        data: { lockId: hashlock, outcome: 'secret', secret },
      },
    });
    if (!hadAckPending) armPaymentSecretAckTimeout(state, route);
  }
};

const buildDisputeBroadcastOutput = (
  state: EntityState,
  disputeStarted: boolean,
): EntityInput[] => {
  const [proposer] = state.config.validators;
  return disputeStarted && !state.jBatchState?.sentBatch && proposer
    ? [{
        entityId: state.entityId,
        signerId: proposer,
        entityTxs: [automaticBroadcast()],
      }]
    : [];
};

export const handleUnsafeAccountFrame = async (
  context: UnsafeFrameContext,
): Promise<UnsafeFrameOutcome> => {
  const { env, state, counterpartyId, createdAccount, dispute, effects } = context;
  // The Account stage rejects a failed first frame, so no dispute can create an Account.
  if (createdAccount) throw new Error(`ACCOUNT_GENESIS_DISPUTE_UNREACHABLE:${counterpartyId}`);
  persistDisputeEvidenceSecrets(context);

  const startsBefore = state.jBatchState?.batch.disputeStarts.length ?? 0;
  const prepared = await handlePrepareDispute(
    state,
    {
      type: 'prepareDispute',
      data: {
        counterpartyEntityId: counterpartyId,
        description: dispute.reason,
      },
    },
    env,
    undefined,
    undefined,
    context.bookIntentSlot,
  );
  effects.candidateEffects.push(...(prepared.candidateEffects ?? []));
  effects.accountTxs.push(...(prepared.accountTxs ?? []));
  const startsAfter = prepared.newState.jBatchState?.batch.disputeStarts.length ?? 0;
  const disputeStarted = startsAfter > startsBefore;
  if (disputeStarted && prepared.newState.jBatchState) {
    prepared.newState.jBatchState.autoBroadcastDraft = true;
  }
  addMessage(
    prepared.newState,
    disputeStarted
      ? '⚠️ Unsafe account frame rejected; dispute start queued'
      : '⚠️ Unsafe account frame rejected; no dispute start queued',
  );
  return {
    newState: prepared.newState,
    outputs: [
      ...effects.outputs,
      ...prepared.outputs,
      ...buildDisputeBroadcastOutput(prepared.newState, disputeStarted),
    ],
  };
};
