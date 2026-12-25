import { isRecord } from '../../../../support/boundary-guards';

type PublicHealthRecord = Record<string, unknown>;

const EMPTY_RECORD: PublicHealthRecord = {};

const recordOrEmpty = (value: unknown): PublicHealthRecord => (isRecord(value) ? value : EMPTY_RECORD);

const valueOf = (record: PublicHealthRecord, key: string): unknown => record[key];

const recordOf = (record: PublicHealthRecord, key: string): PublicHealthRecord =>
  recordOrEmpty(valueOf(record, key));

const optionalRecordOf = (record: PublicHealthRecord, key: string): PublicHealthRecord | null => {
  const value = valueOf(record, key);
  return isRecord(value) ? value : null;
};

const arrayOf = (record: PublicHealthRecord, key: string): unknown[] | undefined => {
  const value = valueOf(record, key);
  return Array.isArray(value) ? value : undefined;
};

const recordArrayOf = (record: PublicHealthRecord, key: string): PublicHealthRecord[] => {
  const value = valueOf(record, key);
  return Array.isArray(value) ? value.filter(isRecord) : [];
};

const publicFailureSignal = (value: unknown): Record<string, unknown> | null => {
  if (!isRecord(value)) return null;
  return {
    category: valueOf(value, 'category'),
    code: valueOf(value, 'code'),
    retryable: valueOf(value, 'retryable') === true,
    fatal: valueOf(value, 'fatal') === true,
  };
};

const publicFailureSignals = (record: PublicHealthRecord): Array<Record<string, unknown>> =>
  recordArrayOf(record, 'failures')
    .map(publicFailureSignal)
    .filter((value): value is Record<string, unknown> => value !== null);

const readyCount = (record: PublicHealthRecord, key: string): number =>
  recordArrayOf(record, key).filter(item => valueOf(item, 'ready') === true).length;

/** The address of a socket peer or the host of a parsed origin. Neither carries a port, so a colon is IPv6. */
const normalizePeerAddress = (host: string | null | undefined): string => {
  const raw = String(host || '').trim().toLowerCase();
  if (!raw) return '';
  if (raw.startsWith('::ffff:')) return raw.slice('::ffff:'.length);
  if (raw.startsWith('[')) return raw.slice(1, raw.indexOf(']') > 0 ? raw.indexOf(']') : undefined);
  return raw;
};

const isLoopbackPeerAddress = (host: string): boolean =>
  host === '127.0.0.1' || host === '::1';

const hasProxyForwardingHeaders = (request: Request): boolean =>
  ['forwarded', 'x-forwarded-for', 'x-real-ip', 'cf-connecting-ip']
    .some((name) => Boolean(String(request.headers.get(name) || '').trim()));

const isLoopbackBrowserOrigin = (request: Request): boolean => {
  const origin = String(request.headers.get('origin') || '').trim();
  if (!origin) return true;
  try {
    const url = new URL(origin);
    return (url.protocol === 'http:' || url.protocol === 'https:')
      && (url.hostname === 'localhost' || isLoopbackPeerAddress(normalizePeerAddress(url.hostname)));
  } catch {
    return false;
  }
};

const isLoopbackHostname = (rawHost: string): boolean => {
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed || trimmed.includes(',') || /\s/.test(trimmed)) return false;
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx < 0) return false;
    const suffix = trimmed.slice(closeIdx + 1);
    if (suffix && !/^:\d+$/.test(suffix)) return false;
    return isLoopbackPeerAddress(normalizePeerAddress(trimmed.slice(1, closeIdx)));
  }
  const hostname = trimmed.replace(/:\d+$/, '');
  return hostname === 'localhost' || isLoopbackPeerAddress(normalizePeerAddress(hostname));
};

export const hasStrictLoopbackDiagnosticsHost = (request: Request): boolean => {
  const hostHeader = request.headers.get('host');
  if (hostHeader !== null) return isLoopbackHostname(hostHeader);
  try {
    return isLoopbackHostname(new URL(request.url).hostname);
  } catch {
    return false;
  }
};

const isLoopbackHostHeaderAllowed = (request: Request): boolean => {
  const hostHeader = request.headers.get('host');
  // Synthetic Request objects in unit tests may omit Host; reject only explicit non-loopback Host.
  if (hostHeader === null) return true;
  return isLoopbackHostname(hostHeader);
};

/**
 * Local operator authority is bound to Bun's socket peer, never HTTP headers.
 * Any forwarding header means the request crossed a proxy and therefore needs
 * an explicit bearer capability even when the proxy itself is on loopback.
 * Browser requests must also originate on loopback: otherwise any public site
 * could use permissive API CORS to turn its visitor's local node into a deputy.
 */
export const isLocalOperatorRequest = (request: Request, peerAddress?: string | null): boolean =>
  isLoopbackPeerAddress(normalizePeerAddress(peerAddress))
  && !hasProxyForwardingHeaders(request)
  && isLoopbackHostHeaderAllowed(request)
  && isLoopbackBrowserOrigin(request);

export const resolveSocketPeerAddress = (server: unknown, request: Request): string | null => {
  const requestIp = (server as { requestIP?: (value: Request) => { address?: string } | null }).requestIP;
  if (typeof requestIp !== 'function') return null;
  return String(requestIp.call(server, request)?.address || '').trim() || null;
};

export const publicRuntimeHealthBody = (payload: unknown): string => JSON.stringify(publicRuntimeHealth(payload));

export const publicRuntimeHealth = (payload: unknown): Record<string, unknown> => {
  const root = recordOrEmpty(payload);
  const relay = recordOf(root, 'relay');
  const hubMesh = recordOf(root, 'hubMesh');
  const marketMaker = recordOf(root, 'marketMaker');
  const custody = recordOf(root, 'custody');
  const bootstrapReserves = recordOf(root, 'bootstrapReserves');
  const bootstrap = recordOf(root, 'bootstrap');
  const source = recordOf(root, 'source');
  const disk = recordOf(root, 'disk');
  const storage = recordOf(root, 'storage');
  const boot = optionalRecordOf(root, 'boot');

  return {
    timestamp: valueOf(root, 'timestamp'),
    uptime: valueOf(root, 'uptime'),
    coreOk: valueOf(root, 'coreOk'),
    systemOk: valueOf(root, 'systemOk'),
    degraded: arrayOf(root, 'degraded'),
    failures: publicFailureSignals(root),
    system: valueOf(root, 'system'),
    source: { height: valueOf(source, 'height') },
    bootstrap: {
      runtimeStateHash: valueOf(bootstrap, 'runtimeStateHash'),
      entityStateHash: valueOf(bootstrap, 'entityStateHash'),
      restoredEntityStateHash: valueOf(bootstrap, 'restoredEntityStateHash'),
    },
    boot: boot
      ? {
        phase: valueOf(boot, 'phase'),
        startedAt: valueOf(boot, 'startedAt'),
        completedAt: valueOf(boot, 'completedAt'),
        error: valueOf(boot, 'error') ? 'redacted' : null,
      }
      : undefined,
    relay: {
      activeClientCount: Number(valueOf(relay, 'activeClientCount') || valueOf(relay, 'clientCount') || 0),
      profileCount: Number(valueOf(relay, 'profileCount') || 0),
      marketSubscriptions: valueOf(relay, 'marketSubscriptions'),
    },
    hubMesh: publicHubMeshHealth(hubMesh),
    marketMaker: publicMarketMakerHealth(marketMaker),
    custody: {
      enabled: valueOf(custody, 'enabled') === true,
      ok: valueOf(custody, 'ok') === true,
    },
    bootstrapReserves: publicBootstrapReserveHealth(bootstrapReserves),
    disk: publicDiskHealth(disk),
    storage: publicStorageHealth(storage),
    hubs: recordArrayOf(root, 'hubs').map(hub => ({
      entityId: valueOf(hub, 'entityId'),
      name: valueOf(hub, 'name'),
      status: valueOf(hub, 'status'),
      online: valueOf(hub, 'online') === true,
      selfRelayPresence: valueOf(hub, 'selfRelayPresence') === true,
    })),
  };
};

export const publicAggregatedHealth = (health: unknown): Record<string, unknown> => {
  const root = recordOrEmpty(health);
  const relay = recordOf(root, 'relay');
  const hubMesh = recordOf(root, 'hubMesh');
  const marketMaker = recordOf(root, 'marketMaker');
  const custody = recordOf(root, 'custody');
  const bootstrapReserves = recordOf(root, 'bootstrapReserves');
  const disk = recordOf(root, 'disk');
  const storage = recordOf(root, 'storage');
  const processHealth = optionalRecordOf(root, 'process');
  const reset = optionalRecordOf(root, 'reset');
  const source = optionalRecordOf(root, 'source');
  const bootstrapTimeline = optionalRecordOf(root, 'bootstrapTimeline');
  const tower = optionalRecordOf(root, 'tower');

  return {
    timestamp: valueOf(root, 'timestamp'),
    source: source
      ? {
        height: valueOf(source, 'height'),
        codeHash: valueOf(source, 'codeHash'),
        gitHead: valueOf(source, 'gitHead'),
        gitBranch: valueOf(source, 'gitBranch'),
        dirty: valueOf(source, 'dirty') === true,
        computedAt: valueOf(source, 'computedAt'),
        owner: valueOf(source, 'owner'),
        ...(source['attachedChainIds'] === undefined ? {} : { attachedChainIds: source['attachedChainIds'] }),
      }
      : undefined,
    coreOk: valueOf(root, 'coreOk'),
    systemOk: valueOf(root, 'systemOk'),
    degraded: arrayOf(root, 'degraded') ?? [],
    failures: publicFailureSignals(root),
    reset: reset
      ? {
        inProgress: valueOf(reset, 'inProgress') === true,
        startedAt: valueOf(reset, 'startedAt'),
        completedAt: valueOf(reset, 'completedAt'),
        failedAt: valueOf(reset, 'failedAt'),
        hasError: Boolean(valueOf(reset, 'lastError')),
      }
      : undefined,
    system: valueOf(root, 'system'),
    relay: {
      clientCount: Number(valueOf(relay, 'clientCount') || 0),
      marketSubscriptions: valueOf(relay, 'marketSubscriptions'),
    },
    process: processHealth
      ? {
        pid: valueOf(processHealth, 'pid'),
        uptimeSec: valueOf(processHealth, 'uptimeSec'),
        rssBytes: valueOf(processHealth, 'rssBytes'),
        heapUsedBytes: valueOf(processHealth, 'heapUsedBytes'),
        loadavg: valueOf(processHealth, 'loadavg'),
        cpuCount: valueOf(processHealth, 'cpuCount'),
        childCount: arrayOf(processHealth, 'children')?.length,
      }
      : undefined,
    disk: publicDiskHealth(disk),
    storage: publicStorageHealth(storage),
    hubMesh: publicHubMeshHealth(hubMesh),
    marketMaker: publicMarketMakerHealth(marketMaker),
    bootstrapTimeline: bootstrapTimeline ? publicBootstrapTimeline(bootstrapTimeline) : undefined,
    custody: {
      enabled: valueOf(custody, 'enabled') === true,
      ok: valueOf(custody, 'ok') === true,
    },
    bootstrapReserves: publicBootstrapReserveHealth(bootstrapReserves),
    hubs: recordArrayOf(root, 'hubs').map(hub => ({
      name: valueOf(hub, 'name'),
      online: valueOf(hub, 'online') === true,
      selfRelayPresence: valueOf(hub, 'selfRelayPresence') === true,
      refusals: arrayOf(hub, 'refusals') &&
        recordArrayOf(hub, 'refusals').map(({ what, why, count }) => ({ what, why, count })),
    })),
    stalledChains: arrayOf(root, 'stalledChains'),
    tower: tower && {
      ok: valueOf(tower, 'ok') === true,
      fees: recordArrayOf(tower, 'fees').map(({ chainId, ok, answers }) => ({ chainId, ok, answers })),
    },
    timings: valueOf(root, 'timings'),
  };
};

export const publicLocalHubHealth = (health: unknown): Record<string, unknown> => {
  const root = recordOrEmpty(health);
  const runtime = recordOf(root, 'runtime');
  const gossip = recordOf(root, 'gossip');
  const mesh = recordOf(root, 'mesh');
  const bootstrapReserves = recordOf(root, 'bootstrapReserves');
  const jurisdiction = optionalRecordOf(root, 'jurisdiction');
  const jadapter = recordOf(root, 'jadapter');
  const jadapterContracts = recordOf(jadapter, 'contracts');

  return {
    ok: valueOf(root, 'ok'),
    name: valueOf(root, 'name'),
    runtime: {
      halted: valueOf(runtime, 'halted') === true,
    },
    gossip: {
      ready: valueOf(gossip, 'ready') === true,
      visibleHubCount: arrayOf(gossip, 'visibleHubNames')?.length ?? 0,
    },
    mesh: {
      ready: valueOf(mesh, 'ready') === true,
      pairCount: arrayOf(mesh, 'pairs')?.length ?? 0,
      readyPairCount: readyCount(mesh, 'pairs'),
    },
    bootstrapReserves: {
      ok: valueOf(bootstrapReserves, 'ok') === true,
      targetMet: valueOf(bootstrapReserves, 'targetMet') === true,
      tokenCount: arrayOf(bootstrapReserves, 'tokens')?.length ?? 0,
      readyTokenCount: readyCount(bootstrapReserves, 'tokens'),
    },
    jurisdiction: jurisdiction
      ? {
        mode: valueOf(jurisdiction, 'mode'),
        usedContracts: valueOf(jurisdiction, 'usedContracts'),
        probeRan: valueOf(jurisdiction, 'probeRan'),
        missingCodeCount: arrayOf(jurisdiction, 'missingCode')?.length ?? 0,
      }
      : null,
    jadapter: {
      ready: valueOf(jadapter, 'ready') === true,
      mode: valueOf(jadapter, 'mode') ?? null,
      tokenCatalogCount: valueOf(jadapter, 'tokenCatalogCount') ?? 0,
      contractsReady: Boolean(valueOf(jadapterContracts, 'depository') && valueOf(jadapterContracts, 'entityRegistry')),
    },
    timings: valueOf(root, 'timings'),
  };
};

const publicHubMeshHealth = (hubMesh: PublicHealthRecord): Record<string, unknown> => {
  const direct = recordOf(hubMesh, 'direct');
  return {
    ok: valueOf(hubMesh, 'ok'),
    hubCount: arrayOf(hubMesh, 'hubIds')?.length,
    pairCount: arrayOf(hubMesh, 'pairs')?.length,
    directOpenLinkCount: valueOf(direct, 'openLinkCount'),
  };
};

const publicMarketMakerHealth = (marketMaker: PublicHealthRecord): Record<string, unknown> => ({
  enabled: valueOf(marketMaker, 'enabled') === true,
  ok: valueOf(marketMaker, 'ok') === true,
  failure: publicFailureSignal(valueOf(marketMaker, 'failure')),
  startupPhase: valueOf(marketMaker, 'startupPhase'),
  expectedOffersPerHub: valueOf(marketMaker, 'expectedOffersPerHub'),
  hubCount: arrayOf(marketMaker, 'hubs')?.length,
  cross: (() => {
    const cross = valueOf(marketMaker, 'cross');
    if (!cross || typeof cross !== 'object') return undefined;
    return {
      applicable: valueOf(cross as PublicHealthRecord, 'applicable') === true,
      ok: valueOf(cross as PublicHealthRecord, 'ok') === true,
      expectedRoutes: valueOf(cross as PublicHealthRecord, 'expectedRoutes'),
      routeCount: valueOf(cross as PublicHealthRecord, 'routeCount') ?? arrayOf(cross as PublicHealthRecord, 'routes')?.length,
    };
  })(),
});

const publicBootstrapReserveHealth = (bootstrapReserves: PublicHealthRecord): Record<string, unknown> => ({
  ok: valueOf(bootstrapReserves, 'ok') === true,
  targetMet: valueOf(bootstrapReserves, 'targetMet') === true,
  requiredTokenCount: valueOf(bootstrapReserves, 'requiredTokenCount'),
  entityCount: valueOf(bootstrapReserves, 'entityCount'),
});

const publicBootstrapTimeline = (timeline: PublicHealthRecord): Record<string, unknown> => {
  const healthPoll = recordOf(timeline, 'healthPoll');
  const backlog = optionalRecordOf(timeline, 'backlog');
  const lastEvent = optionalRecordOf(timeline, 'lastEvent');
  return {
    readyHash: valueOf(timeline, 'readyHash'),
    readyAt: valueOf(timeline, 'readyAt'),
    healthPoll: {
      actualMs: valueOf(healthPoll, 'actualMs'),
      budgetMs: valueOf(healthPoll, 'budgetMs'),
    },
    backlog: backlog
      ? {
        processing: valueOf(backlog, 'processing') === true,
        runtimeTxs: valueOf(backlog, 'runtimeTxs'),
        entityInputs: valueOf(backlog, 'entityInputs'),
        jInputs: valueOf(backlog, 'jInputs'),
        queuedEntityInputCount: valueOf(backlog, 'queuedEntityInputCount'),
        queuedEntityTxCount: valueOf(backlog, 'queuedEntityTxCount'),
        total: valueOf(backlog, 'total'),
      }
      : null,
    lastEvent: lastEvent
      ? {
        event: valueOf(lastEvent, 'event'),
        stage: valueOf(lastEvent, 'stage'),
        at: valueOf(lastEvent, 'at'),
        height: valueOf(lastEvent, 'height'),
      }
      : null,
    stages: recordArrayOf(timeline, 'stages').map(stage => ({
      key: valueOf(stage, 'key'),
      label: valueOf(stage, 'label'),
      status: valueOf(stage, 'status'),
      failure: publicFailureSignal(valueOf(stage, 'failure')),
      budgetMs: valueOf(stage, 'budgetMs'),
      actualMs: valueOf(stage, 'actualMs'),
      startedAt: valueOf(stage, 'startedAt'),
      completedAt: valueOf(stage, 'completedAt'),
      evidence: recordArrayOf(stage, 'evidence').map(item => ({
        label: valueOf(item, 'label'),
        value: valueOf(item, 'value'),
        unit: valueOf(item, 'unit'),
      })),
    })),
  };
};

const publicDiskHealth = (disk: PublicHealthRecord): Record<string, unknown> => ({
  ok: valueOf(disk, 'ok'),
  freeGiB: valueOf(disk, 'freeGiB'),
  usedPct: valueOf(disk, 'usedPct'),
});

const publicStorageHealth = (storage: PublicHealthRecord): Record<string, unknown> => ({
  ok: valueOf(storage, 'ok'),
  reason: valueOf(storage, 'reason'),
});
