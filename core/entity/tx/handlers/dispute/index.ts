import { rejectFailure } from '../../../../protocol/errors/failure-taxonomy';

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
import type { EntityTx } from '../../../../types/entity-tx';
import { prepareEntityTxState } from '../../../state-clone';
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
import type { BookIntentSlotWriter } from '../../../books/book-intents';
import { endWorkDroppedByFreeze } from '../../processing/committed-outcomes';
import { collectDisputeEvidenceReadinessIssues, disputeLog } from './shared';
import { handleDisputeStart, type DisputeStartResult } from './start';
import { hasNonEmptyHanko, resolveEffectiveCounterpartyDisputeProof } from '../../../../account/tx/handlers/j-events/finality';
import { validateCrossJurisdictionDisputeRoute } from './start-admission';
import { checkDisputeProofHankoFreshnessSync } from './start-hanko';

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

const markAccountDisputePreparing = (
  env: EntityRuntimeContext,
  state: EntityState,
  accountId: string,
  account: AccountReplica,
  description: string,
  minCooldownMs: number,
  pendingOrderbookRemovalIds: readonly string[],
  startIntent: NonNullable<AccountReplica['disputePrepare']>['startIntent'],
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
      ...(startIntent ? { startIntent } : {}),
    },
  });
};

const buildDisputeStartIntent = ({
  description, crossJurisdictionRouteId, starterInitialArguments,
}: Extract<EntityTx, { type: 'prepareDispute' }>['data']): NonNullable<AccountReplica['disputePrepare']>['startIntent'] => ({
  description: description ?? 'prepare-dispute',
  ...(crossJurisdictionRouteId !== undefined ? { crossJurisdictionRouteId } : {}),
  ...(starterInitialArguments !== undefined ? { starterInitialArguments } : {}),
});

export const draftPreparedDisputeStartIfReady = async (
  entityState: EntityState,
  counterpartyEntityId: string,
  env: EntityRuntimeContext,
  storageChanges: RuntimeOverlayRecord[] = [],
  mutableFrameState = false,
): Promise<DisputeStartResult> => {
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
  outputs: EntityInput[],
  env: EntityRuntimeContext,
  storageChanges: RuntimeOverlayRecord[],
): Promise<DisputeStartResult> => {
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
  const drafted = await draftPreparedDisputeStartIfReady(
    state,
    counterpartyEntityId,
    env,
    storageChanges,
    true,
  );
  return { ...drafted, outputs: [...outputs, ...drafted.outputs] };
};

const requireFreshPeerDisputeHanko = (
  state: EntityState,
  visible: AccountReplica,
  counterpartyEntityId: string,
  env: EntityRuntimeContext,
): boolean => {
  const effective = resolveEffectiveCounterpartyDisputeProof(visible);
  if (!hasNonEmptyHanko(effective.hanko)) {
    addMessage(state, '❌ Missing counterparty dispute hanko - cannot start dispute');
    disputeLog.error('start.hanko_missing', { counterparty: counterpartyEntityId.slice(-4) });
    return false;
  }
  // Partial witness metadata (e.g. unit fixtures without bodyHash/nonce) keeps
  // existing evidence-wait freeze behavior; complete proofs validate freshness.
  if (!effective.proofBodyHash || effective.nonce === undefined || typeof effective.proposerIsLeft !== 'boolean') {
    return true;
  }
  const freshness = checkDisputeProofHankoFreshnessSync(
    state,
    visible,
    counterpartyEntityId,
    effective.nonce,
    effective.proposerIsLeft,
    effective.proofBodyHash,
    effective.hanko,
    env,
  );
  if (freshness === 'no_domain') {
    addMessage(
      state,
      `⏳ Dispute preparation skipped for ${counterpartyEntityId.slice(-4)}: missing jurisdiction depository address`,
    );
    return false;
  }
  if (freshness === 'stale') {
    addMessage(
      state,
      `⏳ Dispute preparation skipped for ${counterpartyEntityId.slice(-4)}: peer dispute Hanko expired or invalid; waiting for board refresh`,
    );
    return false;
  }
  return true;
};

export const handlePrepareDispute = async (
  entityState: EntityState,
  entityTx: Extract<EntityTx, { type: 'prepareDispute' }>,
  env: EntityRuntimeContext,
  storageChanges: RuntimeOverlayRecord[] = [],
  mutableFrameState = false,
  bookIntentSlot?: BookIntentSlotWriter,
): Promise<DisputeStartResult> => {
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
  // A frozen Account refuses ordinary updates, and starting with an expired/invalid
  // peer Hanko reverts on chain. Stay active so a late board_hanko_refresh can land.
  if (!requireFreshPeerDisputeHanko(newState, visible, counterpartyEntityId, env)) {
    return { newState, outputs };
  }
  const account = getEntityAccountForWrite(newState.accounts, counterpartyEntityId);
  if (!account) throw new Error(`PREPARE_DISPUTE_ACCOUNT_MISSING:${counterpartyEntityId}`);
  const removal = removeDisputedAccountOrdersFromBook(
    newState,
    outputs,
    counterpartyEntityId,
    account,
    storageChanges,
  );
  const dropped = endWorkDroppedByFreeze(newState, counterpartyEntityId, account,
    env.accountAuthorityEntityStage?.stagedAccountTxs(counterpartyEntityId) ?? [], bookIntentSlot);
  markAccountDisputePreparing(
    env,
    newState,
    counterpartyEntityId,
    account,
    description,
    minCooldownMs,
    removal.remoteOrderIds,
    buildDisputeStartIntent(entityTx.data),
  );
  const finished = await finishDisputePreparation(
    newState,
    account,
    counterpartyEntityId,
    outputs,
    env,
    storageChanges,
  );
  return { ...finished, accountTxs: dropped.accountTxs, candidateEffects: [...dropped.candidateEffects, ...(finished.candidateEffects ?? [])] };
};
