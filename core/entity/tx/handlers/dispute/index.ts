import { haltRuntimeFailure } from "../../../../protocol/errors/failure-taxonomy";

/**
 * Stable dispute façade.
 *
 * Preparation owns local orderbook cleanup and the evidence cooldown. Start
 * and finalize live in separate protocol phases so their proof selection and
 * J-batch mutations can be audited independently.
 */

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
import { removeBookOrderById } from '../../../../swapbook/cross-j';
import { swapKey } from '../../../../swapbook/swap-keys';
import { crossJurisdictionBookOwnerRef } from '../../../../extensions/cross-j/orderbook';
import { crossJurisdictionRouteSignerHint } from '../../j-events-htlc/cross-j-outputs';
import { normalizeEntityRef } from '../../account-key';
import { collectDisputeEvidenceReadinessIssues } from './shared';
import { handleDisputeStart } from './start';
import { requiresPeerPullStart } from './pending-pull';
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
  // Only the source Hub can request book removal and receive its ACK. The
  // user's mirror keeps the signed Pull but owns no orderbook row.
  if (
    normalizeEntityRef(state.entityId) === normalizeEntityRef(route.source.entityId) &&
    normalizeEntityRef(counterpartyEntityId) === normalizeEntityRef(route.source.counterpartyEntityId)
  ) return { localRemoved: false, remoteQueued: false };
  const bookOwnerEntityId = crossJurisdictionBookOwnerRef(route);
  const sourceEntityId = route.source.entityId;
  if (bookOwnerEntityId === String(state.entityId).toLowerCase()) {
    return {
      localRemoved: removeBookOrderById(
        state,
        swapKey(sourceEntityId, offerId),
        storageChanges,
      ),
      remoteQueued: false,
    };
  }
  const signerId = crossJurisdictionRouteSignerHint(route, bookOwnerEntityId);
  if (!signerId) {
    throw haltRuntimeFailure("DISPUTE_CROSS_J_BOOK_OWNER_SIGNER_MISSING", `DISPUTE_CROSS_J_BOOK_OWNER_SIGNER_MISSING: order=${offerId} ` +
      `owner=${bookOwnerEntityId} source=${sourceEntityId}`);
  }
  outputs.push({
    entityId: bookOwnerEntityId,
    signerId,
    entityTxs: [{
      type: 'removeCrossJurisdictionBookOrder',
      data: {
        orderId: offerId,
        sourceEntityId,
        sourceAccountId: counterpartyEntityId,
        route,
        reason: 'account_dispute_prepare',
      },
    }],
  });
  return { localRemoved: false, remoteQueued: true };
};

const removeDisputedAccountOrdersFromBook = (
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
  const issues = collectDisputeEvidenceReadinessIssues(
    visible,
    Number(entityState.timestamp ?? 0),
  );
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
  const issues = collectDisputeEvidenceReadinessIssues(
    account,
    Number(state.timestamp ?? 0),
  );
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
  if ((visible.status ?? 'active') === 'dispute_preparing') {
    const issues = collectDisputeEvidenceReadinessIssues(
      visible,
      Number(newState.timestamp ?? 0),
    );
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
  const account = getEntityAccountForWrite(newState.accounts, counterpartyEntityId);
  if (!account) throw new Error(`PREPARE_DISPUTE_ACCOUNT_MISSING:${counterpartyEntityId}`);
  const recoveryPlan = planCrossJurisdictionTargetRecovery(
    newState,
    account,
    counterpartyEntityId,
    suppliedCrossJurisdictionResults,
  );
  const recovery = recoveryPlan?.recovery ?? null;
  const intent = buildDisputeStartIntent(entityTx, recovery, recoveryPlan?.representativeRouteId);
  if (intent && await requiresPeerPullStart(env, newState, account, counterpartyEntityId, intent.crossJurisdictionRouteId)) {
    intent.awaitingPeerStart = true;
  }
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
    entityTx.data.minCooldownMs ?? 0,
    removal.remoteOrderIds,
    intent,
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
