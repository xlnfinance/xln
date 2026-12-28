import type { AccountReplica } from '../../../../types/account';
import type { EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import { addMessage } from '../../../frame-events';
import { getEntityAccountForWrite } from '../../../state/persistent-account-map';
import { toUnixMs, unixMsToUnixSFloor } from '../../../../protocol/units';
import {
  collectDisputeEvidenceReadinessIssues,
  deferDispute,
  disputeRetryAt,
  latchDisputeFinalize,
  openDraftFor,
  queuedForPeer,
} from './shared';
import { canSupersedeInitialBodyExitWithDirectFinalize, isInitialBodyExitFinalization } from './finalize-proof';

const hasNonReplaceableQueuedFinalize = (
  env: EntityRuntimeContext,
  state: EntityState,
  account: AccountReplica,
  active: NonNullable<AccountReplica['activeDispute']>,
  counterpartyId: string,
): boolean => {
  const { draft, sent } = queuedForPeer(state, counterpartyId, 'disputeFinalizations');
  if (sent.length + draft.length === 0) return false;
  const canReplaceDraft = sent.length === 0
    && draft.every(entry => isInitialBodyExitFinalization(entry, active))
    && canSupersedeInitialBodyExitWithDirectFinalize(
      env, state, account, counterpartyId, unixMsToUnixSFloor(toUnixMs(Number(state.timestamp ?? 0))),
    );
  return !canReplaceDraft;
};

export const admitDisputeFinalize = (
  env: EntityRuntimeContext,
  state: EntityState,
  counterpartyId: string,
): { account: AccountReplica; active: NonNullable<AccountReplica['activeDispute']> } | null => {
  openDraftFor(state, 'disputeFinalize');
  const peer = counterpartyId.slice(-4);
  const blocked = (message: string): null => {
    addMessage(state, message);
    return null;
  };
  const visible = state.accounts.get(counterpartyId);
  if (!visible) return blocked(`❌ No account with ${peer} - cannot finalize dispute`);
  if (!visible.activeDispute) return blocked(`❌ No active dispute with ${peer} - must call disputeStart first`);
  if (visible.activeDispute.observedOnChain !== true) {
    return blocked(`⏳ disputeFinalize blocked until DisputeStarted is observed on-chain for ${peer}`);
  }
  if (visible.activeDispute.finalizeQueued) {
    return blocked(`ℹ️ disputeFinalize already queued for ${peer} (awaiting batch lifecycle)`);
  }
  const account = getEntityAccountForWrite(state.accounts, counterpartyId);
  const active = account?.activeDispute;
  if (!account || !active) return null;
  if (hasNonReplaceableQueuedFinalize(env, state, account, active, counterpartyId)) {
    latchDisputeFinalize(env, counterpartyId, account, active, true);
    return blocked(`ℹ️ disputeFinalize already present in batch lifecycle for ${peer}`);
  }
  const issues = collectDisputeEvidenceReadinessIssues(state, account);
  if (issues.length === 0) return { account, active };
  deferDispute(state, counterpartyId, disputeRetryAt(state, Number(active.disputeTimeout ?? 0)),
    `⏳ disputeFinalize blocked until evidence is stable for ${peer}: ${issues.join('; ')}`);
  return null;
};
