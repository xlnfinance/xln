import { readRuntimeEnv } from '../process/runtime-process';

/**
 * Operational instrumentation, never consensus state.
 * `readRuntimeFrameObservation` is the one read for a Runtime frame.
 * The host calls it before the frame and passes the snapshot in.
 */
export const isRuntimePerfProfileEnabled = (...scopes: string[]): boolean =>
  scopes.some((scope) => readRuntimeEnv(scope) === '1') ||
  readRuntimeEnv('XLN_RUNTIME_PROCESS_PROFILE') === '1';

export const readRuntimePerfSlowMs = (scope: string, defaultMs: number): number => {
  const raw = readRuntimeEnv(scope);
  if (raw === undefined || raw.trim() === '') return defaultMs;
  const configured = Number(raw);
  return Number.isFinite(configured) && configured >= 0 ? configured : defaultMs;
};

export type RuntimeFrameObservation = {
  readonly applyProfile: boolean;
  readonly applySlowMs: number;
  readonly processProfile: boolean;
  readonly processSlowMs: number;
  readonly frameLog: boolean;
  readonly causalTrace: boolean;
};

/** No host snapshot. Frame instrumentation stays off and does not consult env. */
export const RUNTIME_FRAME_OBSERVATION_OFF: RuntimeFrameObservation = {
  applyProfile: false,
  applySlowMs: 500,
  processProfile: false,
  processSlowMs: 1_000,
  frameLog: false,
  causalTrace: false,
};

export const readRuntimeFrameObservation = (): RuntimeFrameObservation => {
  const applyProfile = readRuntimeEnv('XLN_RUNTIME_APPLY_PROFILE') === '1';
  const causalTrace = readRuntimeEnv('XLN_ACCOUNT_CAUSAL_TRACE') === '1';
  const processFlag = readRuntimeEnv('XLN_RUNTIME_PROCESS_PROFILE') === '1';
  return {
    applyProfile,
    applySlowMs: readRuntimePerfSlowMs('XLN_RUNTIME_APPLY_SLOW_MS', 500),
    processProfile: applyProfile || causalTrace || processFlag,
    processSlowMs: readRuntimePerfSlowMs('XLN_RUNTIME_PROCESS_SLOW_MS', 1_000),
    frameLog: readRuntimeEnv('XLN_RUNTIME_FRAME_LOG') === '1',
    causalTrace,
  };
};
