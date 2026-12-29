import { isChildAlive } from '../../../support/process/child-alive';
import type { HubChild } from '../orchestrator-types';

export type ResetHealthInput = {
  inProgress: boolean;
  lastError: string | null;
};

const STALLED_HEALTH_POLLS = 3;

// Process monitoring and discovery may run before the first health payload.
export const hubProcessAvailable = (child: HubChild): boolean =>
  isChildAlive(child.proc) &&
  (child.exitSignal ?? null) === null &&
  (child.consecutiveHealthFailures ?? 0) < STALLED_HEALTH_POLLS &&
  child.lastHealth?.runtime?.halted !== true;

export const hasHealthyHubRuntime = (
  child: HubChild,
): child is HubChild & { lastHealth: NonNullable<HubChild['lastHealth']> } =>
  Boolean(child.lastHealth) && hubProcessAvailable(child);

export const findHealthyHub = (
  children: readonly HubChild[],
  requiredEngine?: HubChild['engine'],
): HubChild | null => children.find(child =>
  (requiredEngine === undefined || child.engine === requiredEngine) && hasHealthyHubRuntime(child)
) ?? null;

/** These call the operator. Wallets connect and pay without them, so systemOk stays true. */
export const OPERATOR_DEGRADED: readonly string[] = ['chainWork', 'chainHead', 'tower'];

export const deriveResetHealthOk = (input: ResetHealthInput): boolean =>
  !input.inProgress && !input.lastError;
