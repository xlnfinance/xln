import { rejectFailure } from '../../../../protocol/errors/failure-taxonomy';

/**
 * Stable dispute façade.
 *
 * Preparation owns local orderbook cleanup and the evidence cooldown. Start
 * and finalize live in separate protocol phases so their proof selection and
 * J-batch mutations can be audited independently.
 */

import { normalizeEntityRef } from '../../account-key';
import type {
  AccountReplica,
  CrossJurisdictionDisputeRecovery,
  RuntimeOverlayRecord,
  SwapOffer,
} from '../../../../types/account';
import type { EntityInput, EntityState } from '../../../types';
import type { EntityRuntimeContext } from '../../../runtime-context';
import type { EntityTx } from '../../../../types/entity-tx';
import { prepareEntityTxState } from '../../../state-clone';
import { getEntityAccountForWrite } from '../../../state/persistent-account-map';
import { addMessage } from '../../../frame-events';
import { applyEntityAccountEnvelopeUpdate } from '../../../account-envelope-update';
import { removeBookOrderById } from '../../../../books/swap/cross-j';
import { swapKey } from '../../../../books/swap/swap-keys';
import {
  crossJurisdictionBookOwnerRef,
  markCrossJurisdictionBookAdmissionClosed,
} from '../../../../extensions/cross-j/orderbook';
import { buildCrossJurisdictionBookRemovalOutput } from '../../j-events-htlc/cross-j-outputs';
import { collectDisputeEvidenceReadinessIssues } from './shared';
import { handleDisputeStart } from './start';
import { validateCrossJurisdictionDisputeRoute } from './start-admission';
import { planCrossJurisdictionTargetRecovery } from '../../j-events-htlc';

export { canonicalizeProofBodyStruct } from './shared';
export { handleDisputeFinalize } from './finalize';
export { handleDisputeStart } from './start';

const removeOrderbookRowForDispute = (
  state: EntityState,
  outputs: EntityInput[],
  counterpartyEntityId: string,
  offerId: string,
  offer: SwapOffer,
  storageChanges: RuntimeOverlayRecord[],
): { localRemoved: boolean; remoteQueued: boolean } => {
  // Once preparation freezes Account consensus, its resting orders must stop
  // matching before calldata is committed. A later fill could otherwise target
  // a ProofBody that this frozen account can no longer acknowledge.
  if (!offer.crossJurisdiction) {
    return {
      localRemoved: removeBookOrderById(
        state,
        swapKey(counterpartyEntityId, offerId),
        storageChanges,
      ),
      remoteQueued: false,
    };
  }
  const route = offer.crossJurisdiction;
  const bookOwnerEntityId = crossJurisdictionBookOwnerRef(route);
  const sourceEntityId = route.source.entityId;
  if (bookOwnerEntityId === String(state.entityId).toLowerCase()) {
    // The order never trades again, so nothing keeps its admission open.
    markCrossJurisdictionBookAdmissionClosed(state, sourceEntityId, offerId, state.timestamp);
    return {
      localRemoved: removeBookOrderById(
        state,
        swapKey(sourceEntityId, offerId),
        storageChanges,
      ),
      remoteQueued: false,
    };
  }
  // Only the source Hub answers for fills, and only it gets the confirmation. A user who waited for one could not dispute.
  if (normalizeEntityRef(route.source.counterpartyEntityId) !== normalizeEntityRef(state.entityId)) {
    return { localRemoved: false, remoteQueued: false };
  }
  outputs.push(buildCrossJurisdictionBookRemovalOutput(route, 'account_dispute_prepare', counterpartyEntityId));
  return { localRemoved: false, remoteQueued: true };
};

export const removeDisputedAccountOrdersFromBook = (
  state: EntityState,
  outputs: EntityInput[],
  counterpartyEntityId: string,
  account: AccountReplica,
  storageChanges: RuntimeOverlayRecord[],
): { remoteOrderIds: string[] } => {
  let localRemoved = 0;
  let remoteQueued = 0;
  const remoteOrderIds: string[] = [];
  for (const [offerId, offer] of account.state.swapOffers ?? new Map<string, SwapOffer>()) {
    const result = removeOrderbookRowForDispute(
      state,
      outputs,
      counterpartyEntityId,
      offerId,
      offer,
      storageChanges,
    );
    if (result.localRemoved) localRemoved++;
    if (result.remoteQueued) {
      remoteQueued++;
      remoteOrderIds.push(offerId);
    }
  }
  if (localRemoved > 0 || remoteQueued > 0) {
    addMessage(
      state,
      `⚔️ Dispute removed ${localRemoved} local orderbook row(s), ` +
      `queued ${remoteQueued} remote row removal(s)`,
    );
  }
  return { remoteOrderIds };
};

const markAccountDisputePreparing = (
  env: EntityRuntimeContext,
  state: EntityState,
  accountId: string,
  account: AccountReplica,
  description: string,
  minCooldownMs: number,
  pendingOrderbookRemovalIds: readonly string[],
  startIntent: NonNullable<AccountReplica['disputePrepare']>['startIntent'],
  crossJurisdictionRecovery: CrossJurisdictionDisputeRecovery | null,
): void => {
  const startedAt = Number(state.timestamp ?? 0);
  applyEntityAccountEnvelopeUpdate(env, accountId, account, {
    type: 'replaceDisputeLifecycle',
    status: 'dispute_preparing',
    disputePrepare: {
      startedAt,
      readyAfter: startedAt + Math.max(0, Math.floor(minCooldownMs)),
      reason: description || 'prepare-dispute',
      ...(pendingOrderbookRemovalIds.length > 0
        ? { pendingOrderbookRemovalIds: [...pendingOrderbookRemovalIds].sort() }
        : {}),
      ...(crossJurisdictionRecovery ? { crossJurisdictionRecovery } : {}),
      ...(startIntent ? { startIntent } : {}),
    },
  });
};

const buildDisputeStartIntent = (
  tx: Extract<EntityTx, { type: 'prepareDispute' }>,
  recovery: CrossJurisdictionDisputeRecovery | null,
  representativeRouteId?: string,
): NonNullable<AccountReplica['disputePrepare']>['startIntent'] => {
  const crossJurisdictionRouteId =
    tx.data.crossJurisdictionRouteId ?? representativeRouteId;
  return {
    description: tx.data.description ?? 'prepare-dispute',
    ...(crossJurisdictionRouteId !== undefined ? { crossJurisdictionRouteId } : {}),
    ...(tx.data.starterInitialArguments !== undefined && !recovery
      ? { starterInitialArguments: tx.data.starterInitialArguments }
      : {}),
  };
};

export const draftPreparedDisputeStartIfReady = async (
  entityState: EntityState,
  counterpartyEntityId: string,
  env: EntityRuntimeContext,
  storageChanges: RuntimeOverlayRecord[] = [],
  mutableFrameState = false,
): Promise<{ newState: EntityState; outputs: EntityInput[] }> => {
  const visible = entityState.accounts.get(counterpartyEntityId);
  if (!visible || (visible.status ?? 'active') !== 'dispute_preparing') {
    return { newState: entityState, outputs: [] };
  }
  const issues = collectDisputeEvidenceReadinessIssues(entityState, visible);
  if (issues.length > 0) return { newState: entityState, outputs: [] };
  const intent = visible.disputePrepare?.startIntent;
  return handleDisputeStart(
    entityState,
    {
      type: 'disputeStart',
      data: {
        counterpartyEntityId,
        ...(intent?.description !== undefined ? { description: intent.description } : {}),
        ...(intent?.crossJurisdictionRouteId !== undefined
          ? { crossJurisdictionRouteId: intent.crossJurisdictionRouteId }
          : {}),
        ...(intent?.starterInitialArguments !== undefined
          ? { starterInitialArguments: intent.starterInitialArguments }
          : {}),
      },
    },
    env,
    storageChanges,
    mutableFrameState,
  );
};

const finishDisputePreparation = async (
  state: EntityState,
  account: AccountReplica,
  counterpartyEntityId: string,
  recovery: CrossJurisdictionDisputeRecovery | null,
  outputs: EntityInput[],
  env: EntityRuntimeContext,
  storageChanges: RuntimeOverlayRecord[],
): Promise<{ newState: EntityState; outputs: EntityInput[] }> => {
  const issues = collectDisputeEvidenceReadinessIssues(state, account);
  addMessage(
    state,
    issues.length > 0
      ? `⏳ Dispute prepared vs ${counterpartyEntityId.slice(-4)}; ` +
        `waiting for stable evidence: ${issues.join('; ')}`
      : `⏳ Dispute prepared vs ${counterpartyEntityId.slice(-4)}; ` +
        'evidence currently stable, queue disputeStart when ready',
  );
  if (issues.length > 0) return { newState: state, outputs };
  if (recovery?.requiredPullIds.every(
    (pullId) => recovery.resultsByPullId[pullId] === '0x',
  )) {
    applyEntityAccountEnvelopeUpdate(env, counterpartyEntityId, account, {
      type: 'replaceDisputeLifecycle',
      status: 'active',
    });
    addMessage(state, '🌉 Cross-j source finality required no target dispute');
    return { newState: state, outputs };
  }
  const drafted = await draftPreparedDisputeStartIfReady(
    state,
    counterpartyEntityId,
    env,
    storageChanges,
    true,
  );
  return {
    newState: drafted.newState,
    outputs: [...outputs, ...drafted.outputs],
  };
};

export const handlePrepareDispute = async (
  entityState: EntityState,
  entityTx: Extract<EntityTx, { type: 'prepareDispute' }>,
  env: EntityRuntimeContext,
  storageChanges: RuntimeOverlayRecord[] = [],
  mutableFrameState = false,
  suppliedCrossJurisdictionResults: Readonly<Record<string, string>> = {},
): Promise<{ newState: EntityState; outputs: EntityInput[] }> => {
  const counterpartyEntityId = entityTx.data.counterpartyEntityId;
  const description = entityTx.data.description ?? 'prepare-dispute';
  const newState = prepareEntityTxState(entityState, mutableFrameState);
  const outputs: EntityInput[] = [];
  const visible = newState.accounts.get(counterpartyEntityId);
  if (!visible) {
    addMessage(
      newState,
      `❌ No account with ${counterpartyEntityId.slice(-4)} - cannot prepare dispute`,
    );
    return { newState, outputs };
  }
  if (visible.activeDispute || (visible.status ?? 'active') === 'disputed') {
    addMessage(
      newState,
      `ℹ️ Dispute already active/queued for ${counterpartyEntityId.slice(-4)}`,
    );
    return { newState, outputs };
  }
  // The intended start keeps this route, so a wrong one would freeze the Account for nothing.
  validateCrossJurisdictionDisputeRoute(newState, counterpartyEntityId, entityTx.data.crossJurisdictionRouteId);
  if ((visible.status ?? 'active') === 'dispute_preparing') {
    const issues = collectDisputeEvidenceReadinessIssues(newState, visible);
    if (issues.length === 0) {
      return draftPreparedDisputeStartIfReady(
        newState,
        counterpartyEntityId,
        env,
        storageChanges,
        true,
      );
    }
    addMessage(
      newState,
      `⏳ Dispute preparation still pending for ${counterpartyEntityId.slice(-4)}: ` +
      issues.join('; '),
    );
    return { newState, outputs };
  }
  const minCooldownMs = entityTx.data.minCooldownMs ?? 0;
  if (!Number.isSafeInteger(Number(newState.timestamp ?? 0) + minCooldownMs)) {
    throw rejectFailure('PREPARE_DISPUTE_COOLDOWN_INVALID');
  }
  const account = getEntityAccountForWrite(newState.accounts, counterpartyEntityId);
  if (!account) throw new Error(`PREPARE_DISPUTE_ACCOUNT_MISSING:${counterpartyEntityId}`);
  const recoveryPlan = planCrossJurisdictionTargetRecovery(
    newState,
    account,
    counterpartyEntityId,
    suppliedCrossJurisdictionResults,
  );
  const recovery = recoveryPlan?.recovery ?? null;
  const removal = removeDisputedAccountOrdersFromBook(
    newState,
    outputs,
    counterpartyEntityId,
    account,
    storageChanges,
  );
  markAccountDisputePreparing(
    env,
    newState,
    counterpartyEntityId,
    account,
    description,
    minCooldownMs,
    removal.remoteOrderIds,
    buildDisputeStartIntent(entityTx, recovery, recoveryPlan?.representativeRouteId),
    recovery,
  );
  return finishDisputePreparation(
    newState,
    account,
    counterpartyEntityId,
    recovery,
    outputs,
    env,
    storageChanges,
  );
};
