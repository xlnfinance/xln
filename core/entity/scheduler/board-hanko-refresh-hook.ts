import type {
  EntityRuntimeContext,
} from '../runtime-context';
import type {
  CrontabExecutionContext,
  EntityTransitionContext,
  ScheduledHook,
} from './types';
import { getCertifiedBoardNodeStore } from '../../jurisdiction/machine/board-registry';
import {
  accountBoardHankoRefreshEvidenceChanged,
  applyBoardRotationHankoRefreshMigrations,
  accountNeedsBoardHankoRefreshForActivation,
  BOARD_HANKO_REFRESH_HOOK_ID,
  BOARD_HANKO_REFRESH_RETRY_MS,
  buildBoardRotationHankoRefreshDrafts,
} from '../tx/state-effects/board-rotation-hanko-refresh';
import { scheduleHook } from './hook-state';
import type { EntityState } from '../types';
import type { DueHookPlan } from './due-hook-types';

const armBoardHankoRefresh = (
  { crontabState }: EntityState,
  triggerAt: number,
  boardEpoch: number,
  afterCounterpartyId: string,
): void => {
  if (!crontabState) throw new Error('BOARD_HANKO_REFRESH_CRONTAB_MISSING');
  scheduleHook(crontabState, {
    id: BOARD_HANKO_REFRESH_HOOK_ID,
    triggerAt,
    type: 'board_hanko_refresh',
    data: { boardEpoch, afterCounterpartyId },
  });
};

export const processBoardHankoRefreshHook = (
  env: EntityRuntimeContext,
  hook: ScheduledHook & { type: 'board_hanko_refresh' },
  replica: EntityTransitionContext,
  context: CrontabExecutionContext,
  plan: DueHookPlan,
): void => {
  if (!context.hashesToSign) throw new Error('BOARD_HANKO_REFRESH_HASH_COLLECTOR_MISSING');
  const activation = {
    entityId: replica.state.entityId.toLowerCase(),
    boardEpoch: hook.data.boardEpoch,
  };
  const drafts = buildBoardRotationHankoRefreshDrafts(
    replica.state,
    getCertifiedBoardNodeStore(env),
    activation,
    { afterCounterpartyId: hook.data.afterCounterpartyId, pendingOnly: true },
  );
  applyBoardRotationHankoRefreshMigrations(env, replica.state, drafts.accountMigrations);
  plan.outputs.push(...drafts.outputs);
  context.hashesToSign.push(...drafts.hashesToSign);
  for (const update of drafts.accountMigrations) {
    context.accountChanges.add(update.counterpartyId);
  }
  if (!drafts.hasMore && !drafts.retryRequired) return;
  armBoardHankoRefresh(
    replica.state,
    drafts.hasMore ? replica.state.timestamp : replica.state.timestamp + BOARD_HANKO_REFRESH_RETRY_MS,
    activation.boardEpoch,
    drafts.hasMore ? drafts.nextAfterCounterpartyId : '',
  );
};

/** Re-arm the latest board Hanko refresh only when a changed Account outgrows its issued frame. */
export const scheduleChangedAccountBoardHankoRefreshes = (
  state: EntityState,
  previousEvidence: ReadonlyMap<
    string,
    ReadonlyArray<string | number | bigint | boolean | undefined>
  >,
  changedAccountIds: ReadonlySet<string>,
): void => {
  let latestEpoch: number | undefined;
  for (const accountId of changedAccountIds) {
    const account = state.accounts.get(accountId);
    const marker = account?.boardHankoRefreshMigration;
    if (!account || !marker) continue;
    if (!accountBoardHankoRefreshEvidenceChanged(previousEvidence.get(accountId), account)) continue;
    if (!accountNeedsBoardHankoRefreshForActivation(account, { boardEpoch: marker.boardEpoch })) continue;
    latestEpoch = Math.max(latestEpoch ?? marker.boardEpoch, marker.boardEpoch);
  }
  if (latestEpoch !== undefined) armBoardHankoRefresh(state, state.timestamp, latestEpoch, '');
};
