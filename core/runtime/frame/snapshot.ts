import {
  hasRuntimeTraceForTesting,
} from '../observability/runtime-trace';
import { readRuntimeFrameEvents } from '../observability/env-events';
import type { EnvSnapshot, RoutedEntityInput, RuntimeReplica, RuntimeInput } from '../types';
import type { FrameLogEntry } from '../../types/logging';
import type { Profile } from '../../entity/profile';
import type { FrameExecutionState } from './intake/execution-state';
import type { RuntimeProcessProfile } from './process-profile';

export type RuntimeTraceSnapshotBuilder = (
  env: RuntimeReplica,
  options: {
    runtimeInput: RuntimeInput;
    runtimeOutputs: RoutedEntityInput[];
    description: string;
    meta?: EnvSnapshot['meta'];
    logs?: readonly FrameLogEntry[];
    gossipProfiles?: Profile[];
  },
) => EnvSnapshot;

export const prepareRuntimeFrameCommit = (
  env: RuntimeReplica,
  liveEnv: RuntimeReplica,
  frameHeightBeforeTick: number,
  appliedInput: RuntimeInput | undefined,
  frame: FrameExecutionState,
  profile: RuntimeProcessProfile,
  buildTraceSnapshot: RuntimeTraceSnapshotBuilder,
): boolean => {
  const frameAdvanced = env.state.height !== frameHeightBeforeTick;
  profile.metrics.frameAdvanced = frameAdvanced;
  if (frameAdvanced && hasRuntimeTraceForTesting(liveEnv)) {
    const logs = readRuntimeFrameEvents(env);
    frame.pendingTraceSnapshot = buildTraceSnapshot(env, {
      runtimeInput: appliedInput ?? { runtimeTxs: [], entityInputs: [] },
      runtimeOutputs: env.pendingOutputs ?? [],
      description: env.extra?.description ?? `Frame ${env.state.height}`,
      meta: {
        title: env.extra?.subtitle?.title ?? `Frame ${env.state.height}`,
        ...(env.extra?.subtitle ? { subtitle: env.extra.subtitle } : {}),
      },
      logs,
      gossipProfiles: env.gossip?.getProfiles ? env.gossip.getProfiles() : [],
    });
  }
  if (frameAdvanced) profile.mark('snapshot');
  env.extra = undefined;
  return frameAdvanced;
};
