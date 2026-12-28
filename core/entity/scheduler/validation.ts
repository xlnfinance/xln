import {
  FinancialDataCorruptionError,
  rejectUnexpectedKeys,
  validateMapInstance,
  validateNumber,
  validateObject,
  validateString,
} from '../../protocol/boundary/validation-primitives';
import { validateCounter } from '../integer-validation';
import type {
  CrontabState,
  CrontabTaskMethod,
  ScheduledHookType,
} from './types';
import {
  EntityCollectionCandidateMap,
  isPersistentEntityCollectionMap,
} from '../state/persistent-collection-map';

const isTaskMethod = (value: unknown): value is CrontabTaskMethod =>
  value === 'hubRebalance';

/** The exact fields of each hook. */
const HOOK_FIELDS: Readonly<Record<ScheduledHookType, readonly string[]>> = {
  dispute_deadline: ['accountId'],
  settlement_window: [],
  watchdog: [],
  hub_rebalance_kick: ['reason', 'counterpartyId'],
  board_hanko_refresh: ['boardEpoch', 'afterCounterpartyId'],
  counterparty_board_hanko_refresh_deadline: ['accountId', 'boardEpoch'],
  cross_j_orderbook_sweep: ['orderId'],
};

const isHookType = (value: unknown): value is ScheduledHookType =>
  typeof value === 'string' && Object.hasOwn(HOOK_FIELDS, value);

/** Returns the method, which must be the key of the task. */
const validateTask = (value: unknown, context: string): CrontabTaskMethod => {
  const task = validateObject(value, context);
  if (!isTaskMethod(task['method'])) {
    throw new FinancialDataCorruptionError(`${context}.method is unknown`);
  }
  validateNumber(task['intervalMs'], `${context}.intervalMs`);
  validateNumber(task['lastRun'], `${context}.lastRun`);
  if (typeof task['enabled'] !== 'boolean') {
    throw new FinancialDataCorruptionError(`${context}.enabled must be boolean`);
  }
  const params = validateObject(task['params'], `${context}.params`);
  for (const [key, parameter] of Object.entries(params)) {
    if (
      typeof parameter !== 'string' &&
      typeof parameter !== 'number' &&
      typeof parameter !== 'boolean'
    ) {
      throw new FinancialDataCorruptionError(
        `${context}.params.${key} must be scalar`,
      );
    }
  }
  return task['method'];
};

const validateHookData = (type: ScheduledHookType, data: Record<string, unknown>, context: string): void => {
  rejectUnexpectedKeys(data, HOOK_FIELDS[type], context);
  for (const field of HOOK_FIELDS[type]) {
    if (field === 'boardEpoch') {
      const whose = type === 'board_hanko_refresh' ? 'board' : 'counterparty board';
      validateCounter(data[field], `${context}.boardEpoch`, 1, `${context} ${whose} epoch is invalid`);
    } else if (field === 'afterCounterpartyId') {
      // Empty means "start before the first canonical Account"; it is a cursor,
      // not an Entity ID, so a non-empty identifier guard would reject genesis.
      if (typeof data[field] !== 'string') {
        throw new FinancialDataCorruptionError(`${context}.afterCounterpartyId must be string`);
      }
    } else {
      validateString(data[field], `${context}.${field}`);
    }
  }
};

/** Returns the id, which must be the key of the hook. */
const validateHook = (value: unknown, context: string): string => {
  const hook = validateObject(value, context);
  const id = validateString(hook['id'], `${context}.id`);
  validateNumber(hook['triggerAt'], `${context}.triggerAt`);
  const type = hook['type'];
  if (!isHookType(type)) {
    throw new FinancialDataCorruptionError(`${context}.type is unknown`);
  }
  validateHookData(type, validateObject(hook['data'], `${context}.data`), `${context}.data`);
  return id;
};

function assertCrontabState(
  state: Record<string, unknown>,
  context: string,
): asserts state is Record<string, unknown> & CrontabState {
  const tasks = validateMapInstance(state['tasks'], `${context}.tasks`);
  const hooks = state['hooks'];
  if (
    !(hooks instanceof Map) &&
    !(hooks instanceof EntityCollectionCandidateMap) &&
    !isPersistentEntityCollectionMap(hooks)
  ) {
    throw new FinancialDataCorruptionError(`${context}.hooks must be a canonical Map or Patricia map`);
  }
  for (const [taskKey, taskValue] of tasks) {
    if (!isTaskMethod(taskKey)) {
      throw new FinancialDataCorruptionError(`${context}.tasks key is unknown`);
    }
    if (validateTask(taskValue, `${context}.tasks[${String(taskKey)}]`) !== taskKey) {
      throw new FinancialDataCorruptionError(
        `${context}.tasks[${String(taskKey)}].method must match task key`,
      );
    }
  }
  for (const [hookId, hookValue] of hooks) {
    if (typeof hookId !== 'string' || hookId.length === 0) {
      throw new FinancialDataCorruptionError(
        `${context}.hooks key must be non-empty string`,
      );
    }
    if (validateHook(hookValue, `${context}.hooks[${hookId}]`) !== hookId) {
      throw new FinancialDataCorruptionError(
        `${context}.hooks[${hookId}].id must match hook key`,
      );
    }
  }
}

export const validateCrontabState = (
  value: unknown,
  context: string,
): CrontabState => {
  const state = validateObject(value, context);
  assertCrontabState(state, context);
  return state;
};
