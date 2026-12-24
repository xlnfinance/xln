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

/** These call the operator. Wallets connect and pay without them, so systemOk stays true. */
export const OPERATOR_DEGRADED: readonly string[] = ['chainWork', 'chainHead', 'tower'];

export const deriveHubRuntimeHealth = (input: HubRuntimeHealthInput): HubRuntimeHealth => ({
  online: input.processExitCode === null && input.hasHealth && !input.runtimeHalted,
  selfRelayPresence: input.hasSelfRelayPresence,
});

export const deriveResetHealthOk = (input: ResetHealthInput): boolean =>
  !input.inProgress && !input.lastError;
