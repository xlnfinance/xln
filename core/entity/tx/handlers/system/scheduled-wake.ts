import type { EntityCandidateEffect, EntityState, HashToSign } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import type { EntityTx } from '../../../../types/entity-tx';
import { executeCrontab } from '../../../scheduler';
import { assertScheduledWakeMatchesState } from '../../../scheduler/wake/scheduled-wake-validation';
import { isExplicitBroadcast } from '../j-batch/automatic-broadcast';
import { hasRefusedSentBatchOps } from '../../dispute-finalize-guards';
import { isCollectiveEntityActionTx } from '../../../auth/authorization';
import type { BookIntentSlotWriter } from '../../../books/book-intents';
import type { AccountTxTarget } from '../account/orderbook/queue';

type ScheduledWakeTx = Extract<EntityTx, { type: 'scheduledWake' }>;

export const handleScheduledWakeEntityTx = async (
  env: EntityRuntimeContext,
  state: EntityState,
  tx: ScheduledWakeTx,
  manualBroadcastInInput: boolean,
  bookIntentSlot?: BookIntentSlotWriter,
) => {
  assertScheduledWakeMatchesState(state, tx);
  if (!state.crontabState) {
    throw new Error('SCHEDULED_WAKE_CRONTAB_MISSING');
  }
  const transition = {
    entityId: state.entityId,
    state,
  };
  const hashesToSign: HashToSign[] = [];
  const accountChanges = new Set<string>();
  const candidateEffects: EntityCandidateEffect[] = [];
  const accountTxs: AccountTxTarget[] = [];
  const outputs = await executeCrontab(env, transition, state.crontabState, {
    manualBroadcastInInput,
    ...(bookIntentSlot ? { bookIntentSlot } : {}),
    hashesToSign,
    accountChanges,
    candidateEffects,
    accountTxs,
    namedHooks: new Set(tx.data.jobs.map(({ id }) => id)),
  });
  const approvedEntityTxs: EntityTx[] = [];
  let broadcast: EntityTx | undefined;
  const externalOutputs = outputs.filter((output) => {
    const txs = output.entityTxs;
    const isLocalCollectiveAction =
      output.entityId.toLowerCase() === state.entityId.toLowerCase() &&
      txs !== undefined &&
      txs.length > 0 &&
      txs.every(isCollectiveEntityActionTx);
    if (!isLocalCollectiveAction) return true;
    approvedEntityTxs.push(...txs.filter(tx => tx.type !== 'j_broadcast'));
    // The rebalancing of a Hub asks for its deposits too, and that send also takes the dispute work.
    broadcast = [...txs, ...(broadcast ? [broadcast] : [])].find(isExplicitBroadcast)
      ?? txs.find(tx => tx.type === 'j_broadcast') ?? broadcast;
    return false;
  });
  // All due work shares one draft, so it shares one trailing broadcast. Two of
  // them, or one behind a pending sentBatch, reject the wake itself: its hooks
  // never fire, and a peer that times two deadlines together blocks every later
  // dispute start and finalization of this Entity.
  if (broadcast && !manualBroadcastInInput) {
    if (state.jBatchState?.sentBatch && !hasRefusedSentBatchOps(state, state.jBatchState)) {
      state.jBatchState.autoBroadcastDraft = true;
    } else {
      approvedEntityTxs.push(broadcast);
    }
  }
  return {
    newState: transition.state,
    outputs: externalOutputs,
    // A scheduled wake is already part of this Entity proposal. Its
    // deterministic self-actions therefore belong to the same signed frame;
    // certifying an output back to the same Entity adds a second Runtime frame
    // and lets the command become stale behind unrelated local progress.
    ...(approvedEntityTxs.length > 0 ? { approvedEntityTxs } : {}),
    ...(accountTxs.length > 0 ? { accountTxs } : {}),
    ...(hashesToSign.length > 0 ? { hashesToSign } : {}),
    ...(accountChanges.size > 0 ? { accountChanges: [...accountChanges].sort() } : {}),
    ...(candidateEffects.length > 0 ? { candidateEffects } : {}),
  };
};
