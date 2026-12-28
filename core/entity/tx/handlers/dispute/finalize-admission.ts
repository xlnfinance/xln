import type { AccountReplica } from '../../../../types/account';
import type { EntityState } from '../../../types';
import type { EntityTx } from '../../../../types/entity-tx';
import type { EntityRuntimeContext } from '../../../runtime-context';
import { addMessage } from '../../../frame-events';
import { getEntityAccountForWrite } from '../../../state/persistent-account-map';
import { initJBatch } from '../../../../jurisdiction/machine/batch';
import { applyEntityAccountEnvelopeUpdate } from '../../../account-envelope-update';
import { scheduleHook } from '../../../scheduler';
import { toUnixMs, toUnixS, unixMsToUnixSFloor, unixSToUnixMsClamped } from '../../../../protocol/units';
import {
  collectDisputeEvidenceReadinessIssues,
} from './shared';
import {
  canSupersedeInitialBodyExitWithDirectFinalize,
  isInitialBodyExitFinalization,
} from './finalize-proof';

type FinalizeTx = Extract<EntityTx, { type: 'disputeFinalize' }>;

const hasNonReplaceableQueuedFinalize = (
  env: EntityRuntimeContext,
  state: EntityState,
  account: AccountReplica,
  activeDispute: NonNullable<AccountReplica['activeDispute']>,
  counterpartyId: string,
): boolean => {
  const target = String(counterpartyId || '').toLowerCase();
  const matches = (entry: { counterentity: string }): boolean =>
    String(entry.counterentity || '').toLowerCase() === target;
  const sentHasFinalize = (state.jBatchState?.sentBatch?.batch.disputeFinalizations || []).some(matches);
  const draftFinalizes = (state.jBatchState?.batch.disputeFinalizations || []).filter(matches);
  if (!sentHasFinalize && draftFinalizes.length === 0) return false;
  const nowSec = unixMsToUnixSFloor(toUnixMs(Number(state.timestamp ?? 0)));
  const canReplaceDraft = !sentHasFinalize
    && activeDispute.selectedCounterNonce === undefined
    && draftFinalizes.every(entry => isInitialBodyExitFinalization(entry, activeDispute))
    && canSupersedeInitialBodyExitWithDirectFinalize(
      env,
      state,
      account,
      counterpartyId,
      nowSec,
      Number(activeDispute.disputeTimeout || 0),
    );
  return !canReplaceDraft;
};

export const admitDisputeFinalize = (
  env: EntityRuntimeContext,
  state: EntityState,
  tx: FinalizeTx,
): AccountReplica | null => {
  const counterpartyId = tx.data.counterpartyEntityId;
  state.jBatchState ??= initJBatch();
  if (state.jBatchState.sentBatch) {
    addMessage(
      state,
      `ℹ️ disputeFinalize queued to current batch while sentBatch nonce=${state.jBatchState.sentBatch.entityNonce} is still pending`,
    );
  }
  const visible = state.accounts.get(counterpartyId);
  if (!visible) {
    addMessage(state, `❌ No account with ${counterpartyId.slice(-4)} - cannot finalize dispute`);
    return null;
  }
  if (!visible.activeDispute) {
    addMessage(
      state,
      `❌ No active dispute with ${counterpartyId.slice(-4)} - must call disputeStart first`,
    );
    return null;
  }
  if (visible.activeDispute.observedOnChain !== true) {
    addMessage(
      state,
      `⏳ disputeFinalize blocked until DisputeStarted is observed on-chain for ${counterpartyId.slice(-4)}`,
    );
    return null;
  }
  if (visible.activeDispute.finalizeQueued) {
    addMessage(
      state,
      `ℹ️ disputeFinalize already queued for ${counterpartyId.slice(-4)} (awaiting batch lifecycle)`,
    );
    return null;
  }
  const account = getEntityAccountForWrite(state.accounts, counterpartyId);
  const activeDispute = account?.activeDispute;
  if (!account || !activeDispute) return null;
  if (hasNonReplaceableQueuedFinalize(env, state, account, activeDispute, counterpartyId)) {
    applyEntityAccountEnvelopeUpdate(env, counterpartyId, account, {
      type: 'replaceDisputeLifecycle',
      status: account.status,
      activeDispute: { ...activeDispute, finalizeQueued: true },
    });
    addMessage(
      state,
      `ℹ️ disputeFinalize already present in batch lifecycle for ${counterpartyId.slice(-4)}`,
    );
    return null;
  }
  const readinessIssues = collectDisputeEvidenceReadinessIssues(state, account);
  if (readinessIssues.length > 0) {
    const nowMs = toUnixMs(Number(state.timestamp ?? 0));
    const timeoutSec = Number(account.activeDispute?.disputeTimeout ?? 0);
    const timeoutMs = timeoutSec > 0 ? unixSToUnixMsClamped(toUnixS(timeoutSec)) : nowMs;
    const retryDelayMs = timeoutSec > 0 && nowMs >= timeoutMs
      ? Math.min(30_000, Math.max(1_000, Math.floor((nowMs - timeoutMs) / 2) + 1_000))
      : 1_000;
    if (state.crontabState) {
      scheduleHook(state.crontabState, {
        id: `dispute-deadline:${counterpartyId.toLowerCase()}`,
        triggerAt: toUnixMs(nowMs + retryDelayMs),
        type: 'dispute_deadline',
        data: { accountId: counterpartyId },
      });
    }
    addMessage(
      state,
      `⏳ disputeFinalize blocked until evidence is stable for ${counterpartyId.slice(-4)}: ${readinessIssues.join('; ')}`,
    );
    return null;
  }
  return account;
};
