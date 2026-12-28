import type {
  CrontabState,
  ScheduledHook,
} from './types';
import { createStructuredLogger, shortHash } from '../../support/logger';
import { PersistentEntityCollectionMap } from '../state/persistent-collection-map';

const crontabLog = createStructuredLogger('entity.crontab');

/** Replace-or-create a deterministic one-shot hook. */
export const scheduleHook = (
  state: CrontabState,
  hook: ScheduledHook,
): void => {
  if (state.hooks instanceof PersistentEntityCollectionMap) {
    state.hooks = state.hooks.updated(hook.id, hook);
  } else {
    state.hooks.set(hook.id, hook);
  }
  crontabLog.debug('hook.scheduled', {
    type: hook.type,
    id: shortHash(hook.id),
    triggerAt: hook.triggerAt,
  });
};

const disputeDeadlineHookId = (accountId: string): string => `dispute-deadline:${accountId.toLowerCase()}`;

/** Look at the dispute of this Account again at that time. */
export const scheduleDisputeDeadline = (state: CrontabState, accountId: string, triggerAt: number): void =>
  scheduleHook(state, { id: disputeDeadlineHookId(accountId), triggerAt, type: 'dispute_deadline', data: { accountId } });

export const cancelDisputeDeadline = (state: CrontabState, accountId: string): void =>
  cancelHook(state, disputeDeadlineHookId(accountId));

export const cancelHook = (
  state: CrontabState,
  hookId: string,
): void => {
  const existed = state.hooks.has(hookId);
  if (state.hooks instanceof PersistentEntityCollectionMap) {
    state.hooks = state.hooks.removed(hookId);
  } else {
    state.hooks.delete(hookId);
  }
  if (existed) {
    crontabLog.debug('hook.cancelled', { id: shortHash(hookId) });
  }
};
