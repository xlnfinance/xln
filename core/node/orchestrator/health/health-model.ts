import { isChildAlive } from '../../../support/process/child-alive';
import type { HubChild } from '../orchestrator-types';

export type HubRuntimeHealthInput = {
  processExitCode: number | null | undefined;
  hasHealth: boolean;
  hasSelfRelayPresence: boolean;
  runtimeHalted: boolean;
};

export type HubRuntimeHealth = {
  online: boolean;
  selfRelayPresence: boolean;
};

export type ResetHealthInput = {
  inProgress: boolean;
  lastError: string | null;
};

// Process monitoring and discovery may run before the first health payload.
export const hubProcessAvailable = (child: HubChild): boolean =>
  isChildAlive(child.proc) &&
  (child.exitSignal ?? null) === null &&
  (child.consecutiveHealthFailures ?? 0) < 3 &&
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

export const deriveHubRuntimeHealth = (input: HubRuntimeHealthInput): HubRuntimeHealth => ({
  online: input.processExitCode === null && input.hasHealth && !input.runtimeHalted,
  selfRelayPresence: input.hasSelfRelayPresence,
});

export const deriveResetHealthOk = (input: ResetHealthInput): boolean =>
  !input.inProgress && !input.lastError;
