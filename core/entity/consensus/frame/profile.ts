import type { EntityRuntimeContext } from '../../runtime-context';
import { isRuntimePerfProfileEnabled, readRuntimePerfSlowMs } from '../../../support/performance/runtime-flags';
import { nowMicros, recordPerfUs } from '../../../support/diagnostics/perf-ring';
import type { PerfSection } from '../../../support/diagnostics/types';
import { countOp } from '../../../support/performance/op-counters';
import { getPerfMs } from '../../../support/time';
import { nodeProcess } from '../../../support/process/runtime-process';

const ENTITY_FRAME_PROFILE =
  nodeProcess?.env?.['XLN_ENTITY_FRAME_PROFILE'] === '1' ||
  nodeProcess?.env?.['XLN_ENTITY_INPUT_PROFILE'] === '1' ||
  nodeProcess?.env?.['XLN_RUNTIME_PROCESS_PROFILE'] === '1';

const ENTITY_FRAME_SLOW_MS = Math.max(0, Number(nodeProcess?.env?.['XLN_ENTITY_FRAME_SLOW_MS'] || '1000'));

export const entityFrameProfileEnabled = (): boolean =>
  ENTITY_FRAME_PROFILE || isRuntimePerfProfileEnabled('XLN_ENTITY_FRAME_PROFILE', 'XLN_ENTITY_INPUT_PROFILE');

export const entityFrameSlowMs = (): number =>
  readRuntimePerfSlowMs('XLN_ENTITY_FRAME_SLOW_MS', ENTITY_FRAME_SLOW_MS);

/** Names the current step for the watchdogs that report where a Runtime frame stands. */
export const markEntityPhase = (env: EntityRuntimeContext, phase: string): void => {
  if (env.infrastructure) env.infrastructure.runtimeFramePhase = phase;
};

/** Records a section inside `entityStep`, and takes its time out of the time of that step. */
export const recordNestedPerfUs = (
  nested: EntityRuntimeContext['nestedPerfUs'],
  section: PerfSection,
  startedUs: number,
): void => {
  const elapsedUs = nowMicros() - startedUs;
  recordPerfUs(section, elapsedUs);
  if (nested) nested.value += elapsedUs;
};

/** Timings of one Entity frame; diagnostics only. */
export type EntityFrameProfile = Readonly<{
  startedAt: number;
  marks: Record<string, number>;
  txTotals: Map<string, { count: number; elapsedMs: number }>;
}>;

export const createEntityFrameProfile = (): EntityFrameProfile =>
  ({ startedAt: getPerfMs(), marks: {}, txTotals: new Map() });

export const markFrameProfile = ({ marks, startedAt }: EntityFrameProfile, label: string): void => {
  marks[label] = Math.round(getPerfMs() - startedAt);
};

/** Timings of one Entity input; diagnostics only. */
export type EntityConsensusProfile = Readonly<{
  startedAt: number;
  checkpoints: Record<string, number>;
  checkpoint(label: string): void;
}>;

export const createEntityConsensusProfile = (): EntityConsensusProfile => {
  const startedAt = getPerfMs();
  let previousAt = startedAt;
  const checkpoints: Record<string, number> = {};
  return {
    startedAt,
    checkpoints,
    checkpoint(label) {
      const now = getPerfMs();
      checkpoints[label] = Math.round(now - startedAt);
      countOp(`entity.phase.${label}`, 0, Math.round((now - previousAt) * 1_000));
      previousAt = now;
    },
  };
};
