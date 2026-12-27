import { normalizeRuntimeId } from '../../protocol/identity/runtime-id';
import type { RoutedEntityInput, RuntimeReplica } from '../types';

const REPLAY_OUTPUT_RUNTIME_ROUTES = Symbol.for('xln.runtime.replay.output-runtime-routes');

type ReplayOutputRouteContext = {
  height: number | undefined;
  routes: ReadonlyMap<string, string | null>;
};

export type ReplayOutputRouteResolution =
  | { active: false }
  | { active: true; kind: 'retained' }
  | { active: true; kind: 'current'; route: string | null | undefined };

type RuntimeWithReplayOutputRoutes = RuntimeReplica & {
  // `null` explicitly records that the committed output had no route (`runtimeId` omitted)
  // on this WAL frame so replay reproduces it unrouted without consulting live gossip.
  [REPLAY_OUTPUT_RUNTIME_ROUTES]?: ReplayOutputRouteContext;
};

const routeKey = (entityId: string, signerId: string): string =>
  `${entityId.trim().toLowerCase()}:${signerId.trim().toLowerCase()}`;

/**
 * WAL replay must reproduce the exact committed outbox without consulting
 * volatile gossip. These hints exist only while replaying one hash-verified
 * Runtime frame and never become consensus or live routing state.
 */
export const installReplayOutputRuntimeRoutes = (
  env: RuntimeReplica,
  outputs: readonly RoutedEntityInput[],
  height?: number,
): void => {
  const routes = new Map<string, string | null>();
  for (const output of outputs) {
    // Retained outbox rows belong to earlier heights and must not mix with fresh
    // frame routes during WAL replay (W1-27 F3).
    if (height !== undefined && output.sourceRuntimeFrame?.height !== height) continue;
    const key = routeKey(String(output.entityId || ''), String(output.signerId || ''));
    if (key === ':') throw new Error('REPLAY_OUTPUT_RUNTIME_ROUTE_INVALID');
    let recorded: string | null;
    if (output.runtimeId === undefined) {
      recorded = null;
    } else {
      const runtimeId = normalizeRuntimeId(String(output.runtimeId));
      if (!runtimeId) throw new Error('REPLAY_OUTPUT_RUNTIME_ROUTE_INVALID');
      recorded = runtimeId;
    }
    const existing = routes.get(key);
    if (existing !== undefined && existing !== recorded) {
      throw new Error(`REPLAY_OUTPUT_RUNTIME_ROUTE_CONFLICT:${key}`);
    }
    routes.set(key, recorded);
  }
  Object.defineProperty(env, REPLAY_OUTPUT_RUNTIME_ROUTES, {
    value: { height, routes } satisfies ReplayOutputRouteContext,
    configurable: true,
    enumerable: false,
    writable: false,
  });
};

export const resolveReplayOutputRuntimeRouteContext = (
  env: RuntimeReplica,
  entityId: string,
  signerId: string,
  sourceHeight?: number,
): ReplayOutputRouteResolution => {
  const context = (env as RuntimeWithReplayOutputRoutes)[REPLAY_OUTPUT_RUNTIME_ROUTES];
  if (!context) return { active: false };
  if (context.height !== undefined && sourceHeight !== undefined && sourceHeight !== context.height) {
    return { active: true, kind: 'retained' };
  }
  return { active: true, kind: 'current', route: context.routes.get(routeKey(entityId, signerId)) };
};

export const clearReplayOutputRuntimeRoutes = (env: RuntimeReplica): void => {
  delete (env as RuntimeWithReplayOutputRoutes)[REPLAY_OUTPUT_RUNTIME_ROUTES];
};
