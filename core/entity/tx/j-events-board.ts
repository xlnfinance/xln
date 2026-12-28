import { addMessage } from '../frame-events';
import {
  applyCertifiedBoardRegistryEvent,
  cacheCertifiedBoardNodes,
  getCertifiedBoardNodeStore,
  resolveObserverCertifiedBoardRecord,
} from '../../jurisdiction/machine/board-registry';
import { cancelHook, scheduleDisputeDeadline, scheduleHook } from '../scheduler';
import {
  BOARD_HANKO_REFRESH_HOOK_ID,
  markBoardRotationHankoRefreshesPending,
  resolveBoardHankoRefreshActivation,
} from './state-effects/board-rotation-hanko-refresh';
import type { JurisdictionEvent } from '../../types/jurisdiction-events';
import type { EntityState } from '../types';
import type { FinalizedJEventContext } from './j-events';

type BoardActivated = Extract<JurisdictionEvent, { type: 'BoardActivated' }>;

// A counterparty with a new board has a day to sign the Account again. Then this Runtime starts the dispute itself, while
// the old signature is still valid. No watchtower does it for an offline user: whoever starts a dispute chooses its state.
export const COUNTERPARTY_BOARD_HANKO_REFRESH_DEADLINE_MS = 24 * 60 * 60 * 1_000;
export const ENTITY_REGISTRY_BOARD_GRACE_PERIOD_MS = 7 * 24 * 60 * 60 * 1_000;

export const resolveCounterpartyBoardHankoRefreshDeadlineMs = (
  localTimestampMs: number,
  previousBoardValidUntilSeconds: string,
): number => {
  const localDeadlineMs = localTimestampMs + COUNTERPARTY_BOARD_HANKO_REFRESH_DEADLINE_MS;
  const trimmed = previousBoardValidUntilSeconds.trim();
  if (!trimmed) {
    throw new Error(`COUNTERPARTY_BOARD_VALID_UNTIL_INVALID:${previousBoardValidUntilSeconds}`);
  }
  if (trimmed === '0') return localDeadlineMs;
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`COUNTERPARTY_BOARD_VALID_UNTIL_INVALID:${previousBoardValidUntilSeconds}`);
  }
  const validUntilSeconds = BigInt(trimmed);
  const validUntilMs = Number(validUntilSeconds * 1_000n);
  if (!Number.isSafeInteger(validUntilMs)) {
    throw new Error(`COUNTERPARTY_BOARD_VALID_UNTIL_INVALID:${previousBoardValidUntilSeconds}`);
  }
  const onchainDeadlineMs =
    validUntilMs - ENTITY_REGISTRY_BOARD_GRACE_PERIOD_MS + COUNTERPARTY_BOARD_HANKO_REFRESH_DEADLINE_MS;
  return Math.max(localTimestampMs, Math.min(localDeadlineMs, validUntilMs, onchainDeadlineMs));
};

export const counterpartyBoardHankoRefreshDeadlineHookId = (
  counterpartyId: string,
  boardEpoch: number,
): string => `counterparty-board-hanko-refresh:${counterpartyId.toLowerCase()}:${boardEpoch}`;

const scheduleCounterpartyRefreshDeadline = (
  newState: EntityState,
  { entityId, previousBoardValidUntil }: BoardActivated['data'],
  boardEpoch: number,
): void => {
  const accountId = entityId.toLowerCase();
  const account = newState.accounts.get(accountId);
  if (!account || Number(account.currentHeight) < 1) return;
  if (!newState.crontabState) throw new Error('COUNTERPARTY_BOARD_HANKO_REFRESH_CRONTAB_MISSING');
  if (account.activeDispute?.observedOnChain === true && account.activeDispute.selectedCounterNonce === undefined) {
    scheduleDisputeDeadline(newState.crontabState, accountId, newState.timestamp);
  }
  if (account.status === 'disputed' || account.activeDispute !== undefined) return;
  scheduleHook(newState.crontabState, {
    id: counterpartyBoardHankoRefreshDeadlineHookId(accountId, boardEpoch),
    triggerAt: resolveCounterpartyBoardHankoRefreshDeadlineMs(newState.timestamp, previousBoardValidUntil),
    type: 'counterparty_board_hanko_refresh_deadline',
    data: { accountId, boardEpoch },
  });
  addMessage(newState, `⏳ Awaiting current-board Account Hanko refresh from ${accountId.slice(-4)} within 24h`);
};

const scheduleOwnRefresh = (newState: EntityState, boardEpoch: number, hasStaleAccounts: boolean): void => {
  if (!hasStaleAccounts) {
    if (newState.crontabState) cancelHook(newState.crontabState, BOARD_HANKO_REFRESH_HOOK_ID);
    return;
  }
  if (!newState.crontabState) throw new Error('BOARD_HANKO_REFRESH_CRONTAB_MISSING');
  scheduleHook(newState.crontabState, {
    id: BOARD_HANKO_REFRESH_HOOK_ID,
    triggerAt: newState.timestamp,
    type: 'board_hanko_refresh',
    data: { boardEpoch, afterCounterpartyId: '' },
  });
};

/**
 * Applies the three events that advance certified board authority. Pending
 * EntityRegistry actions are compared only with the newly certified epoch.
 */
export const applyCertifiedBoardJEvent = (
  { newState, env, blockNumber, dirtyAccounts }: FinalizedJEventContext,
  event: BoardActivated | Extract<JurisdictionEvent, { type: 'FoundationBootstrapped' | 'EntityRegistered' }>,
): void => {
  const jurisdiction = newState.config.jurisdiction;
  if (!jurisdiction) throw new Error('CERTIFIED_BOARD_ENTITY_JURISDICTION_MISSING');
  const applied = applyCertifiedBoardRegistryEvent(
    newState.certifiedBoardState,
    getCertifiedBoardNodeStore(env),
    jurisdiction,
    event,
  );
  const isLocalEntity = event.type === 'BoardActivated'
    && event.data.entityId.toLowerCase() === newState.entityId.toLowerCase();
  const pending = newState.entityRegistryActionState?.pending;
  if (isLocalEntity && pending) {
    const certifiedBoard = resolveObserverCertifiedBoardRecord(
      { ...newState, certifiedBoardState: applied.state },
      new Map([...getCertifiedBoardNodeStore(env), ...applied.newNodes]),
      newState.entityId,
    );
    if (!certifiedBoard) {
      throw new Error(`ENTITY_REGISTRY_ACTION_CERTIFIED_BOARD_MISSING:${newState.entityId}`);
    }
    const certifiedEpoch = BigInt(certifiedBoard.boardEpoch);
    if (pending.boardEpoch > certifiedEpoch) {
      throw new Error(
        `ENTITY_REGISTRY_ACTION_PENDING_BOARD_EPOCH_AHEAD:` +
        `${pending.boardEpoch}:${certifiedEpoch}`,
      );
    }
    if (pending.boardEpoch < certifiedEpoch) {
      const actionState = newState.entityRegistryActionState;
      if (actionState) delete actionState.pending;
      addMessage(newState, '🛑 Pending EntityRegistry action expired at board activation');
    }
  }
  cacheCertifiedBoardNodes(env, applied.newNodes);
  newState.certifiedBoardState = applied.state;
  addMessage(newState, `🔐 BOARD AUTHORITY: ${event.type} | Block ${blockNumber}`);
  if (event.type !== 'BoardActivated') return;

  const boardHankoRefresh = markBoardRotationHankoRefreshesPending(
    env,
    newState,
    resolveBoardHankoRefreshActivation(newState, getCertifiedBoardNodeStore(env), event),
  );
  for (const accountId of boardHankoRefresh.dirtyAccounts) dirtyAccounts.add(accountId);
  const { boardEpoch } = boardHankoRefresh.activation;
  if (isLocalEntity) scheduleOwnRefresh(newState, boardEpoch, boardHankoRefresh.dirtyAccounts.length > 0);
  else scheduleCounterpartyRefreshDeadline(newState, event.data, boardEpoch);
};
