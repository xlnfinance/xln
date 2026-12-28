import { automaticBroadcast } from '../j-batch/automatic-broadcast';
import type { AccountInputDisputeRequired } from '../../../../account/consensus/types';
import { addMessage } from '../../../frame-events';
import { armPaymentSecretAckTimeout, persistVerifiedPaymentSecret } from '../../../../books/pay/lifecycle';
import { wakeLocalProposer } from '../../processing/results';
import { handlePrepareDispute } from '../dispute';
import { htlcSecret } from './committed-htlc-followups';
import type { AccountInputContext } from './committed-input';
import { hasInboundPayment } from '../../../../books/pay/views';

const persistDisputeEvidenceSecrets = (
  { state, account, counterpartyId, effects, options: { bookIntentSlot } }: AccountInputContext,
  evidenceSecrets: AccountInputDisputeRequired['evidenceSecrets'],
): void => {
  const localIsLeft = account.state.leftEntity.toLowerCase() === state.entityId.toLowerCase();
  for (const { hashlock, secret } of evidenceSecrets) {
    const lock = [...account.state.locks.values()].find(
      candidate => candidate.hashlock.toLowerCase() === hashlock.toLowerCase(),
    );
    if (!lock) throw new Error(`HTLC_DISPUTE_EVIDENCE_LOCK_MISSING:${hashlock}`);
    const route = persistVerifiedPaymentSecret(state, counterpartyId, lock, secret, bookIntentSlot);
    if (lock.senderIsLeft !== localIsLeft || !hasInboundPayment(route)) continue;
    effects.accountTxs.push(htlcSecret(route.inboundEntity, hashlock, secret));
    armPaymentSecretAckTimeout(state, route);
  }
};

export const handleUnsafeAccountFrame = async (
  context: AccountInputContext,
  { evidenceSecrets, reason }: AccountInputDisputeRequired,
): Promise<void> => {
  const { env, state, counterpartyId, effects, options } = context;
  // The Account stage rejects a failed first frame, so no dispute can create an Account.
  if (context.createdAccount) throw new Error(`ACCOUNT_GENESIS_DISPUTE_UNREACHABLE:${counterpartyId}`);
  persistDisputeEvidenceSecrets(context, evidenceSecrets);

  const startsBefore = state.jBatchState?.batch.disputeStarts.length ?? 0;
  const prepared = await handlePrepareDispute(
    state,
    { type: 'prepareDispute', data: { counterpartyEntityId: counterpartyId, description: reason } },
    env,
    options,
  );
  effects.candidateEffects.push(...(prepared.candidateEffects ?? []));
  effects.accountTxs.push(...(prepared.accountTxs ?? []));
  effects.outputs.push(...prepared.outputs);
  const { jBatchState } = state;
  const disputeStarted = (jBatchState?.batch.disputeStarts.length ?? 0) > startsBefore;
  if (jBatchState && disputeStarted) {
    jBatchState.autoBroadcastDraft = true;
    if (!jBatchState.sentBatch) effects.outputs.push(...wakeLocalProposer(state, [automaticBroadcast()]));
  }
  addMessage(
    state,
    disputeStarted
      ? '⚠️ Unsafe account frame rejected; dispute start queued'
      : '⚠️ Unsafe account frame rejected; no dispute start queued',
  );
};
