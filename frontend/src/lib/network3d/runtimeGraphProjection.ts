import type {
  EntityReplica,
  Delta,
  RuntimeReplica,
  EnvSnapshot,
  RuntimeAdapterEntitySummary,
  RuntimeAdapterGraphEntityCore,
  RuntimeAdapterGraphFrame,
  RuntimeAdapterViewFrame,
} from '@xln/core/node/api/public/runtime-module';
import type { AccountTx } from '@xln/core/types/account';
import { owedToPayee } from '@xln/core/account/consensus/held-forward';

export type RuntimeGraphAdapterKind = 'browser' | 'remote';
export type RuntimeGraphCanonicity = 'timestamp' | 'height' | 'left' | 'right' | 'hub';

export type RuntimeGraphPosition = {
  x: number;
  y: number;
  z: number;
  jurisdiction?: string;
};

export type RuntimeGraphSource = {
  runtimeId: string;
  label: string;
  adapterKind: RuntimeGraphAdapterKind;
  height: number;
  timestamp: number;
};

export type RuntimeGraphNodeState = RuntimeGraphSource & {
  entityId: string;
  label: string;
  signerId: string;
  isHub: boolean;
  jurisdiction: string;
  position: RuntimeGraphPosition | null;
  replica: EntityReplica | null;
  core: RuntimeAdapterGraphEntityCore | null;
};

export type RuntimeGraphAccountState = RuntimeGraphSource & {
  accountId: string;
  observerEntityId: string;
  observerIsHub: boolean;
  leftEntityId: string;
  rightEntityId: string;
  height: number;
  account: RuntimeGraphAccountView;
};

export type RuntimeGraphAccountView = {
  state: {
    leftEntity: string;
    rightEntity: string;
    deltas: Map<number, Delta>;
  };
  status?: unknown;
  mempool: unknown[];
  owed: ReturnType<typeof owedToPayee>;
  currentFrame?: { height: number; accountStateRoot?: unknown; stateHash?: unknown; accountTxs?: unknown[] };
  pendingFrame?: { height: number; accountStateRoot?: unknown; stateHash?: unknown; accountTxs?: unknown[] };
  currentHeight: number;
  rollbackCount: number;
  lastRollbackFrameHash?: unknown;
  activeDispute?: {
    startedByLeft: boolean;
    disputeTimeout: number;
    initialNonce: number;
  };
};

export type RuntimeGraphJMachineState = RuntimeGraphSource & {
  jMachineId: string;
  name: string;
  position: RuntimeGraphPosition | null;
  machine: unknown;
};

export type RuntimeGraphProjection = {
  source: RuntimeGraphSource;
  nodes: RuntimeGraphNodeState[];
  accounts: RuntimeGraphAccountState[];
  jMachines: RuntimeGraphJMachineState[];
};

export type MergedRuntimeGraphNode = {
  entityId: string;
  selected: RuntimeGraphNodeState;
  states: RuntimeGraphNodeState[];
  provenance: string[];
  desynchronized: boolean;
};

export type MergedRuntimeGraphAccount = {
  accountId: string;
  selected: RuntimeGraphAccountState;
  states: RuntimeGraphAccountState[];
  provenance: string[];
  desynchronized: boolean;
};

export type MergedRuntimeGraphJMachine = {
  jMachineId: string;
  selected: RuntimeGraphJMachineState;
  states: RuntimeGraphJMachineState[];
  provenance: string[];
  desynchronized: boolean;
};

export type MergedRuntimeGraph = {
  scope: 'merged' | string;
  canonicity: RuntimeGraphCanonicity;
  sources: RuntimeGraphSource[];
  nodes: MergedRuntimeGraphNode[];
  accounts: MergedRuntimeGraphAccount[];
  jMachines: MergedRuntimeGraphJMachine[];
};

type ProjectionOptions = {
  runtimeId: string;
  label?: string;
  adapterKind: RuntimeGraphAdapterKind;
};

type RuntimeGraphEnvFrame = RuntimeReplica | EnvSnapshot;

const text = (value: unknown): string => String(value || '').trim();
const id = (value: unknown): string => text(value).toLowerCase();
const record = (value: unknown, error: string): Record<string, unknown> => {
  if (!value || typeof value !== 'object') throw new Error(error);
  return value as Record<string, unknown>;
};

export const resolveActionableGraphNodeRuntimeId = (
  node: MergedRuntimeGraphNode | null | undefined,
  activeRuntimeId: string,
): string => {
  if (!node) return '';
  const activeId = id(activeRuntimeId);
  const actionableStates = node.states.filter((state) => state.core !== null || state.replica !== null);
  return actionableStates.find((state) => state.runtimeId === activeId)?.runtimeId
    ?? actionableStates[0]?.runtimeId
    ?? '';
};

export const requireActionableGraphNodeRuntimeId = (
  node: MergedRuntimeGraphNode | null | undefined,
  activeRuntimeId: string,
): string => {
  const runtimeId = resolveActionableGraphNodeRuntimeId(node, activeRuntimeId);
  if (!runtimeId) throw new Error(`GRAPH_ENTITY_NOT_ACTIONABLE:${node?.entityId || 'unknown'}`);
  return runtimeId;
};

const integer = (value: unknown): number => {
  const parsed = Math.floor(Number(value || 0));
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
};

/**
 * Live Runtime snapshots carry AccountReplica while remote graph frames carry a
 * deliberately smaller wire projection. Normalize that boundary once; renderers
 * must never branch on transport shape or masquerade a wire DTO as AccountReplica.
 */
const projectGraphAccountView = (account: unknown): RuntimeGraphAccountView => {
  const envelope = record(account, 'RUNTIME_GRAPH_ACCOUNT_INVALID');
  const committed = 'state' in envelope
    ? record(envelope['state'], 'RUNTIME_GRAPH_ACCOUNT_STATE_INVALID')
    : envelope;
  const leftEntity = id(committed['leftEntity']);
  const rightEntity = id(committed['rightEntity']);
  const deltas = committed['deltas'];
  const isDeltaCollection = deltas instanceof Map
    || (Boolean(deltas) && typeof deltas === 'object' && typeof (deltas as { entries?: unknown }).entries === 'function');
  if (!leftEntity || !rightEntity || !isDeltaCollection) {
    throw new Error('RUNTIME_GRAPH_ACCOUNT_STATE_INVALID');
  }
  const deltaEntries = deltas instanceof Map
    ? deltas
    : new Map(Array.from((deltas as ReadonlyMap<number, unknown>).entries()));
  const activeDispute = envelope['activeDispute'] === undefined
    ? undefined
    : record(envelope['activeDispute'], 'RUNTIME_GRAPH_ACCOUNT_DISPUTE_INVALID');
  const currentFrame = envelope['currentFrame'] === undefined
    ? undefined
    : record(envelope['currentFrame'], 'RUNTIME_GRAPH_ACCOUNT_FRAME_INVALID');
  const pendingFrame = envelope['pendingFrame'] === undefined
    ? undefined
    : record(envelope['pendingFrame'], 'RUNTIME_GRAPH_ACCOUNT_FRAME_INVALID');
  const mempool = Array.isArray(envelope['mempool']) ? envelope['mempool'] : [];
  return {
    state: { leftEntity, rightEntity, deltas: new Map(deltaEntries) },
    ...('status' in envelope ? { status: envelope['status'] } : {}),
    mempool,
    // The wire projection samples the queue, so it brings the sums.
    owed: Array.isArray(envelope['owed'])
      ? envelope['owed'] as RuntimeGraphAccountView['owed']
      : owedToPayee(mempool as AccountTx[]),
    ...(currentFrame ? { currentFrame: { ...currentFrame, height: integer(currentFrame['height']) } } : {}),
    ...(pendingFrame ? { pendingFrame: { ...pendingFrame, height: integer(pendingFrame['height']) } } : {}),
    currentHeight: integer(envelope['currentHeight'] ?? currentFrame?.['height']),
    rollbackCount: integer(envelope['rollbackCount']),
    ...('lastRollbackFrameHash' in envelope
      ? { lastRollbackFrameHash: envelope['lastRollbackFrameHash'] }
      : {}),
    ...(activeDispute ? {
      activeDispute: {
        startedByLeft: activeDispute['startedByLeft'] === true,
        disputeTimeout: integer(activeDispute['disputeTimeout']),
        initialNonce: integer(activeDispute['initialNonce']),
      },
    } : {}),
  };
};
const sortedUnique = (values: string[]): string[] => Array.from(new Set(values)).sort();
const reserveVersion = (value: unknown): string => {
  const entries = value instanceof Map
    ? Array.from(value.entries())
    : value && typeof value === 'object' ? Object.entries(value as Record<string, unknown>) : [];
  return entries
    .map(([tokenId, amount]) => [String(tokenId), String(amount)] as const)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([tokenId, amount]) => `${tokenId}:${amount}`)
    .join(',');
};
const sourceOf = (options: ProjectionOptions, height: number, timestamp: number): RuntimeGraphSource => ({
  runtimeId: id(options.runtimeId),
  label: text(options.label) || id(options.runtimeId),
  adapterKind: options.adapterKind,
  height: integer(height),
  timestamp: integer(timestamp),
});
const jurisdictionName = (value: unknown): string => {
  const candidate = value as { name?: unknown } | null;
  return text(candidate?.name ?? value);
};
const positionOf = (value: unknown): RuntimeGraphPosition | null => {
  const candidate = value as Partial<RuntimeGraphPosition> | null;
  const x = Number(candidate?.x);
  const y = Number(candidate?.y);
  const z = Number(candidate?.z);
  if (![x, y, z].every(Number.isFinite)) return null;
  const jurisdiction = text(candidate?.jurisdiction);
  return { x, y, z, ...(jurisdiction ? { jurisdiction } : {}) };
};

const profileMap = (env: RuntimeGraphEnvFrame): Map<string, { entityId?: string; name?: string; metadata?: Record<string, unknown> }> => {
  const gossip = env.gossip as RuntimeReplica['gossip'] | EnvSnapshot['gossip'] | undefined;
  const rawProfiles = gossip && 'getProfiles' in gossip && typeof gossip.getProfiles === 'function'
    ? gossip.getProfiles()
    : gossip?.profiles;
  const profiles = rawProfiles instanceof Map
    ? Array.from(rawProfiles.values())
    : Array.isArray(rawProfiles) ? rawProfiles : [];
  return new Map(profiles.map((profile) => [id(profile.entityId), profile]));
};

const nodeFromReplica = (
  replica: EntityReplica,
  source: RuntimeGraphSource,
  profile: { name?: string; metadata?: Record<string, unknown> } | undefined,
): RuntimeGraphNodeState => {
  const entityId = id(replica.entityId || replica.state?.entityId);
  const stateProfile = replica.state?.profile as { name?: string; isHub?: boolean; metadata?: Record<string, unknown> } | undefined;
  const profilePosition = positionOf(profile?.metadata?.['position']);
  const jurisdiction = text(replica.position?.jurisdiction)
    || jurisdictionName(profile?.metadata?.['jurisdiction']);
  return {
    ...source,
    entityId,
    label: text(profile?.name || stateProfile?.name) || entityId,
    signerId: text(replica.signerId),
    isHub: profile?.metadata?.['isHub'] === true || stateProfile?.isHub === true || Boolean(replica.state?.orderbookExt?.hubProfile),
    jurisdiction,
    height: integer(replica.state?.height ?? source.height),
    timestamp: integer(replica.state?.timestamp ?? source.timestamp),
    position: positionOf(replica.position) ?? profilePosition,
    replica,
    core: null,
  };
};

const preferReplicaNode = (left: RuntimeGraphNodeState, right: RuntimeGraphNodeState): RuntimeGraphNodeState => {
  const leftProposer = left.replica?.isProposer === true ? 1 : 0;
  const rightProposer = right.replica?.isProposer === true ? 1 : 0;
  if (leftProposer !== rightProposer) return leftProposer > rightProposer ? left : right;
  if (left.timestamp !== right.timestamp) return left.timestamp > right.timestamp ? left : right;
  if (left.height !== right.height) return left.height > right.height ? left : right;
  return left.signerId <= right.signerId ? left : right;
};

const accountState = (
  source: RuntimeGraphSource,
  node: RuntimeGraphNodeState,
  _counterpartyId: string,
  account: unknown,
): RuntimeGraphAccountState => {
  const value = projectGraphAccountView(account);
  const observer = node.entityId;
  const leftEntityId = value.state.leftEntity;
  const rightEntityId = value.state.rightEntity;
  return {
    ...source,
    accountId: `${leftEntityId}:${rightEntityId}`,
    observerEntityId: observer,
    observerIsHub: node.isHub,
    leftEntityId,
    rightEntityId,
    height: integer(value.currentHeight ?? node.height),
    timestamp: node.timestamp,
    account: value,
  };
};

const projectEnvJMachines = (env: RuntimeGraphEnvFrame, source: RuntimeGraphSource): RuntimeGraphJMachineState[] =>
  Array.from(env.state.jReplicas?.entries?.() ?? []).map(([key, machine]) => {
    const value = machine as { name?: unknown; blockNumber?: unknown; position?: unknown };
    const name = text(value.name || key);
    return {
      ...source,
      jMachineId: id(name),
      name,
      height: integer(value.blockNumber ?? source.height),
      position: positionOf(value.position),
      machine,
    };
  }).sort((left, right) => left.jMachineId.localeCompare(right.jMachineId));

export const projectRuntimeEnv = (env: RuntimeGraphEnvFrame, options: ProjectionOptions): RuntimeGraphProjection => {
  const source = sourceOf(options, env.state.height, env.state.timestamp);
  const profiles = profileMap(env);
  const selected = new Map<string, RuntimeGraphNodeState>();
  for (const replica of env.state.eReplicas?.values?.() ?? []) {
    const candidate = nodeFromReplica(replica, source, profiles.get(id(replica.entityId)));
    if (!candidate.entityId) continue;
    const existing = selected.get(candidate.entityId);
    selected.set(candidate.entityId, existing ? preferReplicaNode(existing, candidate) : candidate);
  }
  const nodes = Array.from(selected.values()).sort((left, right) => left.entityId.localeCompare(right.entityId));
  const accounts = nodes.flatMap((node) => Array.from(node.replica?.state?.accounts?.entries?.() ?? [])
    .map(([counterpartyId, account]) => accountState(source, node, counterpartyId, account)));
  return { source, nodes, accounts, jMachines: projectEnvJMachines(env, source) };
};

const nodeFromSummary = (
  summary: RuntimeAdapterEntitySummary,
  source: RuntimeGraphSource,
  core: RuntimeAdapterGraphEntityCore | null,
): RuntimeGraphNodeState => {
  const entityId = id(summary.entityId);
  const coreProfile = core?.profile as { name?: string; isHub?: boolean } | undefined;
  return {
    ...source,
    entityId,
    label: text(summary.label || coreProfile?.name) || entityId,
    signerId: text(summary.signerId || core?.signerId),
    isHub: summary.isHub === true || coreProfile?.isHub === true || core?.isHub === true,
    jurisdiction: jurisdictionName(summary.jurisdiction),
    height: integer(core?.height ?? summary.height ?? source.height),
    timestamp: integer(core?.timestamp ?? source.timestamp),
    // Recorded trails carry the scenario's authored stage position; live summaries do not.
    position: positionOf((summary as { position?: unknown }).position),
    replica: null,
    core,
  };
};

export const projectRuntimeViewFrame = (
  frame: RuntimeAdapterViewFrame,
  options: ProjectionOptions,
): RuntimeGraphProjection => {
  const source = sourceOf(options, frame.height, frame.activeEntity?.core?.timestamp ?? frame.height);
  const nodes = frame.entities.map((summary) => nodeFromSummary(
    summary,
    source,
    id(frame.activeEntityId) === id(summary.entityId) ? frame.activeEntity?.core ?? null : null,
  ))
    .sort((left, right) => left.entityId.localeCompare(right.entityId));
  const activeNode = nodes.find((node) => node.entityId === id(frame.activeEntityId));
  const accounts = !activeNode ? [] : frame.activeEntity!.accounts.items
    .map((account) => accountState(source, activeNode, account.state.leftEntity === activeNode.entityId ? account.state.rightEntity : account.state.leftEntity, account));
  const jMachines = sortedUnique(nodes.map((node) => node.jurisdiction).filter(Boolean)).map((name) => ({
    ...source,
    jMachineId: id(name),
    name,
    position: null,
    machine: null,
  }));
  return { source, nodes, accounts, jMachines };
};

export const projectRuntimeGraphFrame = (
  frame: RuntimeAdapterGraphFrame,
  options: ProjectionOptions,
): RuntimeGraphProjection => {
  const source = sourceOf(options, frame.height, frame.timestamp);
  const nodes = frame.entities.map((entity) => nodeFromSummary(entity.summary, source, entity.core))
    .sort((left, right) => left.entityId.localeCompare(right.entityId));
  const nodeById = new Map(nodes.map((node) => [node.entityId, node]));
  const accounts = frame.entities.flatMap((entity) => {
    const observer = nodeById.get(id(entity.summary.entityId));
    if (!observer) throw new Error(`RUNTIME_GRAPH_ENTITY_PROJECTION_MISSING:${entity.summary.entityId}`);
    return entity.accounts.items.map((account) => accountState(
      source,
      observer,
      id(account.leftEntity) === observer.entityId ? account.rightEntity : account.leftEntity,
      account,
    ));
  });
  const jMachines = sortedUnique(nodes.map((node) => node.jurisdiction).filter(Boolean)).map((name) => ({
    ...source,
    jMachineId: id(name),
    name,
    position: null,
    machine: null,
  }));
  return { source, nodes, accounts, jMachines };
};

const compareState = (
  left: RuntimeGraphNodeState | RuntimeGraphAccountState | RuntimeGraphJMachineState,
  right: RuntimeGraphNodeState | RuntimeGraphAccountState | RuntimeGraphJMachineState,
  policy: RuntimeGraphCanonicity,
): number => {
  if ('observerEntityId' in left && 'observerEntityId' in right) {
    const preferred = policy === 'left' ? left.leftEntityId : policy === 'right' ? left.rightEntityId : '';
    if (preferred) {
      const delta = Number(right.observerEntityId === preferred) - Number(left.observerEntityId === preferred);
      if (delta) return delta;
    }
    if (policy === 'hub') {
      const delta = Number(right.observerIsHub) - Number(left.observerIsHub);
      if (delta) return delta;
    }
  }
  const primary = policy === 'height' ? 'height' : 'timestamp';
  const secondary = primary === 'height' ? 'timestamp' : 'height';
  const baseOrder = right[primary] - left[primary] || right[secondary] - left[secondary];
  if (baseOrder) return baseOrder;
  if ('observerEntityId' in left && 'observerEntityId' in right) {
    const disputeOrder = Number(Boolean(right.account.activeDispute)) - Number(Boolean(left.account.activeDispute));
    if (disputeOrder) return disputeOrder;
  }
  return left.runtimeId.localeCompare(right.runtimeId);
};

const stateVersion = (state: RuntimeGraphNodeState | RuntimeGraphAccountState): string =>
  'accountId' in state
    ? (() => {
        const account = state.account as {
          status?: unknown;
          currentFrame?: { accountStateRoot?: unknown; stateHash?: unknown; height?: unknown };
          pendingFrame?: { accountStateRoot?: unknown; stateHash?: unknown; height?: unknown };
          currentHeight?: unknown;
          rollbackCount?: unknown;
          lastRollbackFrameHash?: unknown;
        } | null;
        return [
          state.height,
          account?.status,
          account?.currentHeight,
          account?.currentFrame?.height,
          account?.currentFrame?.accountStateRoot,
          account?.currentFrame?.stateHash,
          account?.pendingFrame?.height,
          account?.pendingFrame?.accountStateRoot,
          account?.pendingFrame?.stateHash,
          account?.rollbackCount,
          account?.lastRollbackFrameHash,
        ].map((value) => String(value ?? '')).join('|');
      })()
    : [
        state.height,
        state.timestamp,
        state.label,
        state.signerId,
        state.isHub,
        state.jurisdiction,
        state.replica?.state?.prevFrameHash ?? state.core?.prevFrameHash,
        reserveVersion(state.replica?.state?.reserves ?? state.core?.reserves),
      ].map((value) => String(value ?? '')).join('|');

const jMachineVersion = (state: RuntimeGraphJMachineState): string =>
  `${state.height}|${state.name}|${state.position?.x ?? ''}|${state.position?.y ?? ''}|${state.position?.z ?? ''}`;

export const mergeRuntimeGraphProjections = (
  projections: RuntimeGraphProjection[],
  canonicity: RuntimeGraphCanonicity,
  scope: 'merged' | string = 'merged',
): MergedRuntimeGraph => {
  const included = scope === 'merged' ? projections : projections.filter((item) => item.source.runtimeId === scope);
  const nodeGroups = new Map<string, RuntimeGraphNodeState[]>();
  const accountGroups = new Map<string, RuntimeGraphAccountState[]>();
  const jMachineGroups = new Map<string, RuntimeGraphJMachineState[]>();
  for (const projection of included) {
    for (const node of projection.nodes) nodeGroups.set(node.entityId, [...(nodeGroups.get(node.entityId) ?? []), node]);
    for (const account of projection.accounts) accountGroups.set(account.accountId, [...(accountGroups.get(account.accountId) ?? []), account]);
    for (const machine of projection.jMachines) jMachineGroups.set(machine.jMachineId, [...(jMachineGroups.get(machine.jMachineId) ?? []), machine]);
  }
  const nodes = Array.from(nodeGroups, ([entityId, states]) => {
    const ordered = [...states].sort((left, right) => compareState(left, right, canonicity));
    const actionable = ordered.filter((state) => state.core !== null || state.replica !== null);
    return {
      entityId,
      selected: actionable[0] ?? ordered[0]!,
      states: ordered,
      provenance: sortedUnique(states.map((state) => state.runtimeId)),
      desynchronized: actionable.length > 1 && new Set(actionable.map(stateVersion)).size > 1,
    };
  }).sort((left, right) => left.entityId.localeCompare(right.entityId));
  const accounts = Array.from(accountGroups, ([accountId, states]) => {
    const ordered = [...states].sort((left, right) => compareState(left, right, canonicity));
    const top = ordered[0]!;
    const peerDispute = top.account.activeDispute
      ? undefined
      : ordered.find((candidate) => candidate.height === top.height && Boolean(candidate.account.activeDispute))?.account.activeDispute;
    const selected = peerDispute ? { ...top, account: { ...top.account, activeDispute: peerDispute } } : top;
    return { accountId, selected, states: ordered, provenance: sortedUnique(states.map((state) => state.runtimeId)), desynchronized: new Set(states.map(stateVersion)).size > 1 };
  }).sort((left, right) => left.accountId.localeCompare(right.accountId));
  const jMachines = Array.from(jMachineGroups, ([jMachineId, states]) => {
    const ordered = [...states].sort((left, right) => compareState(left, right, canonicity));
    const materialized = ordered.filter((state) => state.machine !== null);
    return {
      jMachineId,
      selected: materialized[0] ?? ordered[0]!,
      states: ordered,
      provenance: sortedUnique(states.map((state) => state.runtimeId)),
      desynchronized: materialized.length > 1 && new Set(materialized.map(jMachineVersion)).size > 1,
    };
  }).sort((left, right) => left.jMachineId.localeCompare(right.jMachineId));
  return { scope, canonicity, sources: included.map((item) => item.source), nodes, accounts, jMachines };
};

/**
 * The frames with one copy of every account: the copy `graph` selected, which is the one on the
 * model. Words read from these frames cannot disagree with the picture.
 */
export const framesAsSelected = (
  frames: ReadonlyMap<string, RuntimeAdapterGraphFrame>,
  graph: MergedRuntimeGraph,
): Map<string, RuntimeAdapterGraphFrame> => {
  const keyOf = (runtimeId: string, observer: string, left: string, right: string): string => [runtimeId, observer, left, right].map(id).join(':');
  const selected = new Map(graph.accounts.map(({ selected: copy }) => [keyOf(copy.runtimeId, copy.observerEntityId, copy.leftEntityId, copy.rightEntityId), copy.account]));
  return new Map(Array.from(frames, ([runtimeId, frame]) => [runtimeId, {
    ...frame,
    entities: frame.entities.map((entity) => ({
      ...entity,
      accounts: {
        ...entity.accounts,
        items: entity.accounts.items.flatMap((account) => {
          const copy = selected.get(keyOf(runtimeId, entity.summary.entityId, account.leftEntity, account.rightEntity));
          return copy ? [{ ...account, ...(copy.activeDispute ? { activeDispute: copy.activeDispute } : {}) }] : [];
        }),
      },
    })),
  }]));
};
