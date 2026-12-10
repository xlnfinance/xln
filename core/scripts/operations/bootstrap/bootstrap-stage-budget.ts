type HubMeshBudgetClock = {
  nowMs: number;
  resetStartedAt: number | null | undefined;
  spawnH1StartedAt: number | null | undefined;
  readyAt: number | null | undefined;
};

const requireTimestamp = (value: number, code: string): number => {
  if (!Number.isFinite(value) || value < 0) throw new Error(code);
  return value;
};

export const getHubMeshBudgetElapsedMs = ({
  nowMs,
  resetStartedAt,
  spawnH1StartedAt,
  readyAt,
}: HubMeshBudgetClock): number | null => {
  const now = requireTimestamp(nowMs, 'HUB_MESH_TIMING_NOW_INVALID');
  if (resetStartedAt === null || resetStartedAt === undefined) {
    if (readyAt !== null && readyAt !== undefined) throw new Error('HUB_MESH_TIMING_MISSING');
    return null;
  }
  const resetStart = requireTimestamp(resetStartedAt, 'HUB_MESH_RESET_TIMING_STARTED_AT_INVALID');
  if (spawnH1StartedAt === null || spawnH1StartedAt === undefined) {
    if (readyAt !== null && readyAt !== undefined) throw new Error('HUB_MESH_TIMING_MISSING');
    return null;
  }
  const hubStart = requireTimestamp(spawnH1StartedAt, 'HUB_MESH_TIMING_STARTED_AT_INVALID');
  if (hubStart < resetStart) {
    if (readyAt !== null && readyAt !== undefined) throw new Error('HUB_MESH_TIMING_MISSING');
    return null;
  }
  const end = readyAt === null || readyAt === undefined
    ? now
    : requireTimestamp(readyAt, 'HUB_MESH_TIMING_READY_AT_INVALID');
  if (end < hubStart) throw new Error('HUB_MESH_TIMING_ORDER_INVALID');
  return end - hubStart;
};

type PhaseWindow = { startedAt?: number | null; completedAt?: number | null };
const HUB_MESH_PHASES = ['reset_spawn_h1', 'reset_wait_h1', 'reset_spawn_h23', 'reset_wait_hubs'] as const;
export type HubMeshPhaseTimings = Partial<Record<(typeof HUB_MESH_PHASES)[number], PhaseWindow>>;
export type HubMeshPhaseOffsets = Record<(typeof HUB_MESH_PHASES)[number], { startMs: number | null; endMs: number | null }>;

const offsetFrom = (origin: number, at: number | null | undefined): number | null =>
  typeof at === 'number' && Number.isFinite(at) && at >= origin ? at - origin : null;

/**
 * Where the hub-mesh budget went: each orchestrator phase as an offset from the H1 spawn that starts the
 * budget clock. A phase still running has `endMs: null`. This is diagnostic only; it never relaxes the budget,
 * it lets a red result name the first phase that actually consumed the time.
 */
export const hubMeshPhaseOffsets = (
  spawnH1StartedAt: number,
  timings: HubMeshPhaseTimings | undefined,
): HubMeshPhaseOffsets => {
  const origin = requireTimestamp(spawnH1StartedAt, 'HUB_MESH_TIMING_STARTED_AT_INVALID');
  return Object.fromEntries(HUB_MESH_PHASES.map(phase => [phase, {
    startMs: offsetFrom(origin, timings?.[phase]?.startedAt),
    endMs: offsetFrom(origin, timings?.[phase]?.completedAt),
  }])) as HubMeshPhaseOffsets;
};

type OrchestratorStageHealth = {
  hubMesh?: { ok?: boolean };
  custody?: { ok?: boolean };
  bootstrapReserves?: { ok?: boolean };
};

/**
 * Stages the orchestrator attests by itself. They must be stamped on every health observation: a market-maker
 * probe that is slow or briefly unreachable while MM bootstrap saturates the host says nothing about the mesh,
 * and must not postpone the moment the strict hub-mesh budget sees it ready.
 */
export const orchestratorReadyStages = (health: OrchestratorStageHealth): string[] => [
  ...(health.custody?.ok === true ? ['custody:ready'] : []),
  ...(health.bootstrapReserves?.ok === true ? ['bootstrap-reserves:ready'] : []),
  ...(health.hubMesh?.ok === true ? ['hubMesh:ready'] : []),
];
