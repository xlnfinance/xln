import { createAccountSlots } from '../../../../account/input/mempool';
import { refuse } from '../../processing/failures';
/**
 * Stable dispute façade.
 *
 * Preparation owns local orderbook cleanup and the evidence cooldown. Start
 * and finalize live in separate protocol phases so their proof selection and
 * J-batch mutations can be audited independently.
 */

import type {
  AccountReplica,
  RuntimeOverlayRecord,
} from '../../../../types/account';
import type { EntityInput, EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import { getEntityAccountForWrite } from '../../../state/persistent-account-map';
import { addMessage } from '../../../frame-events';
import { applyEntityAccountEnvelopeUpdate } from '../../../account-envelope-update';
import { removeBookOrderById } from '../../../../books/swap/cross-j';
import { swapKey } from '../../../../books/swap/swap-keys';
import { crossJurisdictionBookOwnerRef } from '../../../../extensions/cross-j/market';
import { liveSourceOrderIds } from '../../../../extensions/cross-j/pull-binding';
import { normalizeEntityRef } from '../../account-key';
import { buildCrossJurisdictionBookRemovalOutput } from '../../j-events-htlc/cross-j-outputs';
import { liveSourceOrderRoute } from '../../j-events-htlc/cross-jurisdiction-helpers';
import { endWorkDroppedByFreeze } from '../../processing/committed-outcomes';
import { collectDisputeEvidenceReadinessIssues, disputeLog } from './shared';
import { startDispute, type DisputeStartResult } from './start';
import { noteOnly } from '../../processing/results';
import { validateCrossJurisdictionDisputeRoute } from './start-admission';
import { resolveUsableCounterpartyDisputeProof } from './start-hanko';
import type { EntityTxHandler } from '../../apply';

export { canonicalizeProofBodyStruct } from './shared';
export { handleDisputeFinalize } from './finalize';
export { handleDisputeStart } from './start';

/**
 * Once preparation freezes Account consensus, its resting orders must stop matching before calldata is committed.
 * A later fill could otherwise target a ProofBody that this frozen Account can no longer acknowledge.
 */
export const removeDisputedAccountOrdersFromBook = (
  state: EntityState,
  outputs: EntityInput[],
  counterpartyEntityId: string,
  account: AccountReplica,
  storageChanges: RuntimeOverlayRecord[],
): { remoteOrderIds: string[] } => {
  let localRemoved = 0;
  const removeLocalRow = (accountId: string, orderId: string): void => {
    if (removeBookOrderById(state, swapKey(accountId, orderId), storageChanges)) localRemoved++;
  };
  for (const offerId of account.state.swapOffers.keys()) removeLocalRow(counterpartyEntityId, offerId);
  const remoteOrderIds: string[] = [];
  for (const orderId of liveSourceOrderIds(account.state)) {
    const route = liveSourceOrderRoute(state, counterpartyEntityId, orderId);
    if (!route) continue;
    if (crossJurisdictionBookOwnerRef(route) === normalizeEntityRef(state.entityId)) {
      removeLocalRow(route.source.entityId, orderId);
    } else if (normalizeEntityRef(route.source.counterpartyEntityId) === normalizeEntityRef(state.entityId)) {
      // The book answers only the source hub. A user can dispute without it.
      outputs.push(buildCrossJurisdictionBookRemovalOutput(route));
      remoteOrderIds.push(orderId);
    }
  }
  if (localRemoved > 0 || remoteOrderIds.length > 0) {
    addMessage(
      state,
      `⚔️ Dispute removed ${localRemoved} local orderbook row(s), ` +
      `queued ${remoteOrderIds.length} remote row removal(s)`,
    );
  }
  return { remoteOrderIds };
};

export const draftPreparedDisputeStartIfReady = (
  state: EntityState,
  counterpartyEntityId: string,
  env: EntityRuntimeContext,
): Promise<DisputeStartResult> | DisputeStartResult => {
  const visible = state.accounts.get(counterpartyEntityId);
  if (
    visible?.status !== 'dispute_preparing' || collectDisputeEvidenceReadinessIssues(state, visible).length > 0
  ) return { newState: state, outputs: [] };
  return startDispute(state, { ...visible.disputePrepare?.startIntent, counterpartyEntityId }, env);
};

/** Why the peer's signed proof cannot start a dispute now, or null when it can. */
const peerDisputeHankoIssue = (
  state: EntityState,
  visible: AccountReplica,
  counterpartyEntityId: string,
  env: EntityRuntimeContext,
): string | null => {
  const resolved = resolveUsableCounterpartyDisputeProof(state, visible, counterpartyEntityId, env);
  if (resolved.usable) return null;
  if (resolved.freshness === 'missing') {
    disputeLog.error('start.hanko_missing', { counterparty: counterpartyEntityId.slice(-4) });
    return '❌ Missing counterparty dispute hanko - cannot start dispute';
  }
  return `⏳ Dispute preparation skipped for ${counterpartyEntityId.slice(-4)}: ` + (resolved.freshness === 'no_domain'
    ? 'missing jurisdiction depository address'
    : 'peer dispute Hanko expired or invalid; waiting for board refresh');
};

export const handlePrepareDispute: EntityTxHandler<'prepareDispute'> = async (
  newState,
  { data },
  env,
  { storageChanges, bookIntentSlot },
) => {
  const {
    counterpartyEntityId, description = 'prepare-dispute', crossJurisdictionRouteId, starterInitialArguments,
    minCooldownMs = 0,
  } = data;
  const peer = counterpartyEntityId.slice(-4);
  const visible = newState.accounts.get(counterpartyEntityId);
  if (!visible) return noteOnly(newState, `❌ No account with ${peer} - cannot prepare dispute`);
  if (visible.activeDispute || visible.status === 'disputed') {
    return noteOnly(newState, `ℹ️ Dispute already active/queued for ${peer}`);
  }
  // The intended start keeps this route, so a wrong one would freeze the Account for nothing.
  validateCrossJurisdictionDisputeRoute(newState, counterpartyEntityId, crossJurisdictionRouteId);
  if (visible.status === 'dispute_preparing') {
    const issues = collectDisputeEvidenceReadinessIssues(newState, visible);
    return issues.length === 0
      ? draftPreparedDisputeStartIfReady(newState, counterpartyEntityId, env)
      : noteOnly(newState, `⏳ Dispute preparation still pending for ${peer}: ${issues.join('; ')}`);
  }
  const startedAt = Number(newState.timestamp ?? 0);
  if (!Number.isSafeInteger(startedAt + minCooldownMs)) throw refuse('PREPARE_DISPUTE_COOLDOWN_INVALID');
  // A frozen Account refuses ordinary updates, and starting with an expired/invalid
  // peer Hanko reverts on chain. Stay active so a late board_hanko_refresh can land.
  const hankoIssue = peerDisputeHankoIssue(newState, visible, counterpartyEntityId, env);
  if (hankoIssue) return noteOnly(newState, hankoIssue);
  const account = getEntityAccountForWrite(newState.accounts, counterpartyEntityId);
  if (!account) throw new Error(`PREPARE_DISPUTE_ACCOUNT_MISSING:${counterpartyEntityId}`);
  const outputs: EntityInput[] = [];
  const { remoteOrderIds } = removeDisputedAccountOrdersFromBook(
    newState, outputs, counterpartyEntityId, account, storageChanges,
  );
  const dropped = endWorkDroppedByFreeze(newState, counterpartyEntityId, account,
    env.accountAuthorityEntityStage?.stagedAccountTxs(counterpartyEntityId) ?? [], bookIntentSlot,
    createAccountSlots(newState.accounts, env.accountAuthorityEntityStage, []));
  applyEntityAccountEnvelopeUpdate(env, counterpartyEntityId, account, {
    type: 'replaceDisputeLifecycle',
    status: 'dispute_preparing',
    disputePrepare: {
      startedAt,
      readyAfter: startedAt + Math.max(0, Math.floor(minCooldownMs)),
      reason: description || 'prepare-dispute',
      ...(remoteOrderIds.length > 0 ? { pendingOrderbookRemovalIds: remoteOrderIds.sort() } : {}),
      startIntent: {
        description,
        ...(crossJurisdictionRouteId !== undefined ? { crossJurisdictionRouteId } : {}),
        ...(starterInitialArguments !== undefined ? { starterInitialArguments } : {}),
      },
    },
  });
  const issues = collectDisputeEvidenceReadinessIssues(newState, account);
  addMessage(newState, `⏳ Dispute prepared vs ${peer}; ` + (issues.length > 0
    ? `waiting for stable evidence: ${issues.join('; ')}`
    : 'evidence currently stable, queue disputeStart when ready'));
  const drafted = await draftPreparedDisputeStartIfReady(newState, counterpartyEntityId, env);
  return {
    newState,
    outputs: [...outputs, ...drafted.outputs],
    accountTxs: dropped.accountTxs,
    candidateEffects: [...dropped.candidateEffects, ...(drafted.candidateEffects ?? [])],
  };
};
