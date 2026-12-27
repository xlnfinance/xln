/**
 * Standalone watchtower service for blind backup recovery and delayed
 * last-resort counter-disputes. This stays outside core/node/api/server/index.ts so
 * runtime logs and operator surface remain separated from tower storage.
 */

import {
  handlePushRegister,
  handlePushUnregister,
  handleRecoveryComplaint,
  handleRecoveryDiscover,
  handleRecoveryState,
  handleTowerAppointment,
  handleTowerReceipt,
  handleTowerRestore,
  handleWatchtowerActions,
  handleWatchtowerSweep,
  resolveAppointmentBodyLimit,
} from './http';
import { assertWatchtowerRpcUrlAllowed, runWatchtowerSweep } from './action';
import { parseWatchtowerTronChainIds } from './submission-support';
import { runDisputeWatchSweep } from './dispute-watch';
import { parseFeeRpcs, startFeeWatch, type FeeWatch } from './fee-balance';
import { createWatchtowerStore, type WatchtowerStore } from './store';
import { createPushStore, type PushStore } from './push/store';
import { createPushSender, type PushSenderConfig } from './push/sender';
import { createStructuredLogger } from '../../support/logger';
import { safeStringify } from '../../protocol/serialization';
import { startParentLivenessWatch } from '../../support/process/parent-watch';
import {
  adaptiveWatchtowerDelayMs,
  createSerialLock,
  disabledIntervalSweep,
  startIntervalSweep,
  type IntervalSweep,
  type SerialLock,
} from './sweep-health';

export type StandaloneWatchtowerOptions = {
  host?: string;
  port: number;
  towerId?: string;
  dbPath?: string;
  maxStoredBytesPerLookupKey?: number;
  maxLookupKeys?: number;
  maxTotalStoredBytes?: number;
  maxBundlesPerLookupKey?: number;
  receiptTtlMs?: number;
  towerPrivateKey?: string;
  enableLastResortAgent?: boolean;
  enableOperatorApi?: boolean;
  operatorToken?: string;
  sweepIntervalMs?: number;
  allowedRpcUrls?: string[];
  /** One endpoint per protected chain. The tower is red while its signer cannot pay for one answer there. */
  feeRpcs?: ReadonlyMap<number, string>;
  enablePushWake?: boolean;
  pushDbPath?: string;
  pushSweepIntervalMs?: number;
  pushSender?: PushSenderConfig;
  maxWritesPerMinute?: number;
  rateLimitLoopback?: boolean;
};

export type StandaloneWatchtowerServer = {
  server: ReturnType<typeof Bun.serve>;
  store: WatchtowerStore;
  pushStore: PushStore | null;
  close: () => Promise<void>;
};

const PUSH_STATS_CACHE_MS = 2_000;

type StandaloneWatchtowerContext = {
  options: StandaloneWatchtowerOptions;
  store: WatchtowerStore;
  pushStore: PushStore | null;
  pushStatsCache?: { at: number; value: Awaited<ReturnType<PushStore['getStats']>> };
  pushSender: ReturnType<typeof createPushSender>;
  scheduler: IntervalSweep;
  pushScheduler: IntervalSweep;
  feeWatch: FeeWatch;
  sweepLock: SerialLock;
  operatorApiEnabled: boolean;
  operatorToken: string;
  writeRateLimiter: WriteRateLimiter;
};

type WriteRateLimiter = Readonly<{
  allow(ip: string): boolean;
}>;

const RATE_WINDOW_MS = 60_000;
const RATE_MAX_TRACKED_IPS = 10_000;
const DEFAULT_MAX_WRITES_PER_MINUTE = 120;

const isLoopbackIp = (ip: string): boolean =>
  ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';

const refreshHit = (hits: Map<string, number[]>, ip: string, recent: number[]): void => {
  hits.delete(ip);
  hits.set(ip, recent);
};

export const createWriteRateLimiter = (
  maxWritesPerMinute: number,
  rateLimitLoopback: boolean,
  maxTrackedIps = RATE_MAX_TRACKED_IPS,
): WriteRateLimiter => {
  const hits = new Map<string, number[]>();
  let lastSweepAt = 0;
  return {
    allow(ip: string): boolean {
      if (!rateLimitLoopback && isLoopbackIp(ip)) return true;
      const now = Date.now(), cutoff = now - RATE_WINDOW_MS;
      const prior = hits.get(ip);
      const recent = prior ? prior.filter(ts => ts > cutoff) : [];
      if (recent.length >= maxWritesPerMinute) {
        refreshHit(hits, ip, recent);
        return false;
      }
      if (!prior && hits.size >= maxTrackedIps) {
        if (now - lastSweepAt >= RATE_WINDOW_MS) {
          lastSweepAt = now;
          for (const [trackedIp, timestamps] of hits) if (timestamps.every(ts => ts <= cutoff)) hits.delete(trackedIp);
        }
        const oldestKey = hits.size >= maxTrackedIps ? hits.keys().next().value : undefined;
        if (oldestKey !== undefined) hits.delete(oldestKey);
      }
      recent.push(now);
      refreshHit(hits, ip, recent);
      return true;
    },
  };
};

const watchtowerLog = createStructuredLogger('watchtower.standalone');
const WATCHTOWER_CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS',
  'Access-Control-Allow-Headers': 'authorization,content-type,x-watchtower-operator-token',
} as const;
const WATCHTOWER_JSON_HEADERS = {
  ...WATCHTOWER_CORS_HEADERS,
  'content-type': 'application/json',
  'cache-control': 'no-store, max-age=0',
} as const;

const withCors = (response: Response): Response => {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(WATCHTOWER_CORS_HEADERS)) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
};

const startLastResortSweep = (
  store: WatchtowerStore,
  options: StandaloneWatchtowerOptions,
  lock: SerialLock,
): IntervalSweep => {
  const towerPrivateKey = String(options.towerPrivateKey || '').trim();
  const intervalMs = Math.max(1_000, Math.floor(Number(options.sweepIntervalMs ?? 30_000)));
  if (options.enableLastResortAgent !== true) return disabledIntervalSweep(intervalMs);
  if (!towerPrivateKey) {
    throw new Error('WATCHTOWER_LAST_RESORT_AGENT_PRIVATE_KEY_REQUIRED');
  }
  // Fail at startup, not at the first dispute, on a malformed trusted TVM chain list.
  parseWatchtowerTronChainIds(process.env['XLN_WATCHTOWER_TRON_CHAIN_IDS']);
  const bindHost = options.host || '0.0.0.0';
  const localOperatorHost = bindHost === '127.0.0.1' || bindHost === 'localhost' || bindHost === '::1';
  const requireDepositoryAllowlist = options.enableLastResortAgent === true && !localOperatorHost;
  return startIntervalSweep({
    intervalMs,
    resolveDelayMs: async () => {
      const appointments = await store.listLatestLastResortAppointments();
      let minWindowSeconds: number | null = null;
      for (const appointment of appointments) {
        const candidate = Number(appointment.lastResortPayload.lastResortWindowSeconds);
        if (Number.isFinite(candidate) && candidate > 0) {
          minWindowSeconds = minWindowSeconds === null ? candidate : Math.min(minWindowSeconds, candidate);
        }
      }
      return adaptiveWatchtowerDelayMs(intervalMs, minWindowSeconds);
    },
    lock,
    log: watchtowerLog,
    events: { complete: 'sweep.complete', failed: 'sweep.failed', errorsCode: 'WATCHTOWER_SWEEP_APPOINTMENT_ERRORS' },
    prune: () => store.pruneExpired(),
    run: async () => {
      const result = await runWatchtowerSweep(store, {
        towerPrivateKey,
        requireDepositoryAllowlist,
        ...(options.allowedRpcUrls ? { allowedRpcUrls: options.allowedRpcUrls } : {}),
      });
      return {
        items: result.scanned,
        itemErrors: result.errors,
        fields: { scanned: result.scanned, submitted: result.submitted, errors: result.errors },
      };
    },
  });
};

const startPushWatchSweep = (
  store: PushStore,
  options: StandaloneWatchtowerOptions,
  sender: ReturnType<typeof createPushSender>,
): IntervalSweep => startIntervalSweep({
  intervalMs: Math.max(1_000, Math.floor(Number(options.pushSweepIntervalMs ?? 15_000))),
  lock: createSerialLock(),
  log: watchtowerLog,
  events: { complete: 'push_sweep.complete', failed: 'push_sweep.failed', errorsCode: 'WATCHTOWER_PUSH_SWEEP_ERRORS' },
  prune: () => store.pruneExpired(),
  run: async () => {
    const result = await runDisputeWatchSweep(store, sender, {
      ...(options.allowedRpcUrls ? { allowedRpcUrls: options.allowedRpcUrls } : {}),
    });
    return {
      items: result.targetsScanned,
      itemErrors: result.errors,
      fields: {
        eventsObserved: result.eventsObserved,
        notificationsSent: result.notificationsSent,
        notificationsSkipped: result.notificationsSkipped,
        notificationsFailed: result.notificationsFailed,
        notificationsDropped: result.notificationsDropped,
        errors: result.errors,
      },
    };
  },
});

const operatorAllowed = (
  context: StandaloneWatchtowerContext,
  request: Request,
): boolean => {
  if (!context.operatorApiEnabled) return false;
  if (!context.operatorToken) return true;
  return request.headers.get('authorization') === `Bearer ${context.operatorToken}`
    || request.headers.get('x-watchtower-operator-token') === context.operatorToken;
};

const jsonResp = (body: unknown, status = 200, extra?: Record<string, string>): Response =>
  new Response(safeStringify(body), { status, headers: extra ? { ...WATCHTOWER_JSON_HEADERS, ...extra } : WATCHTOWER_JSON_HEADERS });

const operatorDenied = (context: StandaloneWatchtowerContext): Response => jsonResp({
  ok: false, error: context.operatorApiEnabled ? 'WATCHTOWER_OPERATOR_AUTH_REQUIRED' : 'WATCHTOWER_OPERATOR_API_DISABLED',
}, context.operatorApiEnabled ? 401 : 404);

const pushDisabled = (): Response => jsonResp({ ok: false, error: 'WATCHTOWER_PUSH_WAKE_DISABLED' }, 404);

const handleHealth = async (
  context: StandaloneWatchtowerContext,
): Promise<Response> => {
  const { store, pushStore, pushSender, scheduler, pushScheduler, feeWatch } = context;
  const stats = await store.getStats();
  const nowMs = Date.now();
  let pushStats: Awaited<ReturnType<PushStore['getStats']>> | null = null;
  if (pushStore) {
    // Cache push store full scan for 2s so /healthz polling cannot amplify load (09 P1-7).
    if (context.pushStatsCache && nowMs >= context.pushStatsCache.at && nowMs - context.pushStatsCache.at < PUSH_STATS_CACHE_MS) {
      pushStats = context.pushStatsCache.value;
    } else {
      pushStats = await pushStore.getStats();
      context.pushStatsCache = { at: nowMs, value: pushStats };
    }
  }
  const sweepHealth = scheduler.health(), pushHealth = pushScheduler.health(), fees = feeWatch.chains();
  const ok = sweepHealth.healthy && pushHealth.healthy && fees.every(chain => chain.ok);
  return jsonResp({
    ok, service: 'xln-watchtower', towerId: store.towerId, signerAddress: store.signerAddress,
    maxStoredBytesPerLookupKey: store.maxStoredBytesPerLookupKey, maxAppointmentBytes: resolveAppointmentBodyLimit(store),
    maxLookupKeys: store.maxLookupKeys, maxTotalStoredBytes: store.maxTotalStoredBytes,
    maxBundlesPerLookupKey: store.maxBundlesPerLookupKey,
    sweep: { enabled: scheduler.enabled, intervalMs: scheduler.intervalMs, ...sweepHealth }, fees,
    pushWake: {
      enabled: pushScheduler.enabled, intervalMs: pushScheduler.intervalMs, sender: pushSender.kind,
      ...pushHealth, ...(pushStats ? { stats: pushStats } : {}),
    },
    operatorApi: { enabled: context.operatorApiEnabled, auth: context.operatorToken ? 'bearer' : 'local-only' }, stats,
  }, ok ? 200 : 503);
};

const rateLimitedResponse = (): Response => jsonResp({ ok: false, error: 'TOWER_RATE_LIMITED' }, 429, { 'retry-after': '60' });

const decodePathParam = (raw: string): string | null => {
  try { return decodeURIComponent(raw); } catch { return null; }
};

const handlePublicTowerRoute = async (
  context: StandaloneWatchtowerContext, request: Request, pathname: string, clientIp: string,
): Promise<Response | null> => {
  const { store } = context;
  const isWriteRoute =
    (request.method === 'PUT' && pathname === '/api/tower/appointment') ||
    (request.method === 'POST' && pathname === '/api/recovery/complaint' && process.env['XLN_WATCHTOWER_ACCEPT_COMPLAINTS'] === '1');
  if (isWriteRoute && !context.writeRateLimiter.allow(clientIp)) return rateLimitedResponse();
  if (pathname === '/api/tower/appointment' && request.method === 'PUT') {
    const { enableLastResortAgent, allowedRpcUrls } = context.options;
    const bindHost = context.options.host || '0.0.0.0';
    const localHost = bindHost === '127.0.0.1' || bindHost === 'localhost' || bindHost === '::1';
    const requireAllowlist = enableLastResortAgent === true && !localHost;
    // A sweeping tower refuses an RPC it would refuse on every later sweep.
    const response = await handleTowerAppointment(
      request,
      store,
      enableLastResortAgent === true
        ? rpcUrl => { assertWatchtowerRpcUrlAllowed(rpcUrl, allowedRpcUrls); }
        : undefined,
      requireAllowlist,
    );
    if (response.ok) context.scheduler.rearm();
    return withCors(response);
  }
  if (pathname === '/api/tower/restore' && request.method === 'POST') {
    return withCors(await handleTowerRestore(request, store));
  }
  const receiptMatch = pathname.match(/^\/api\/tower\/receipt\/([^/]+)$/);
  if (receiptMatch && request.method === 'GET') {
    const lookupKey = decodePathParam(receiptMatch[1] || '');
    return lookupKey === null
      ? jsonResp({ ok: false, error: 'INVALID_REQUEST_URL' }, 400)
      : withCors(await handleTowerReceipt(lookupKey, store));
  }
  if (pathname === '/api/recovery/discover' && request.method === 'POST') {
    return withCors(await handleRecoveryDiscover(request, store));
  }
  if (pathname === '/api/recovery/state' && request.method === 'POST') {
    return withCors(await handleRecoveryState(request, store));
  }
  if (pathname === '/api/recovery/complaint' && request.method === 'POST') {
    return withCors(await handleRecoveryComplaint(request, store));
  }
  return null;
};

const handleOperatorRoute = async (
  context: StandaloneWatchtowerContext,
  request: Request,
  pathname: string,
): Promise<Response | null> => {
  if (pathname === '/api/watchtower/sweep' && request.method === 'POST') {
    const fetchSite = request.headers.get('sec-fetch-site');
    const origin = request.headers.get('origin');
    let originAllowed = true;
    if (origin) {
      try {
        const parsed = new URL(origin);
        originAllowed = (parsed.protocol === 'http:' || parsed.protocol === 'https:')
          && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1');
      } catch {
        originAllowed = false;
      }
    }
    if (fetchSite === 'cross-site' || !originAllowed) return operatorDenied(context);
    if (!operatorAllowed(context, request)) return operatorDenied(context);
    const { store, options, sweepLock } = context;
    // Never advertise wildcard CORS on authenticated operator endpoints (09 P1-2).
    return await handleWatchtowerSweep(request, lookupKey => sweepLock(() => runWatchtowerSweep(store, {
      ...(lookupKey ? { lookupKey } : {}),
      ...(options.towerPrivateKey ? { towerPrivateKey: options.towerPrivateKey } : {}),
      ...(options.allowedRpcUrls ? { allowedRpcUrls: options.allowedRpcUrls } : {}),
    })));
  }
  const receiptMatch = pathname.match(/^\/api\/watchtower\/actions\/([^/]+)$/);
  if (!receiptMatch || request.method !== 'GET') return null;
  if (!operatorAllowed(context, request)) return operatorDenied(context);
  const lookupKey = decodePathParam(receiptMatch[1] || '');
  return lookupKey === null
    ? jsonResp({ ok: false, error: 'INVALID_REQUEST_URL' }, 400)
    : await handleWatchtowerActions(lookupKey, context.store);
};

const handlePushRoute = async (
  context: StandaloneWatchtowerContext, request: Request, pathname: string, clientIp: string,
): Promise<Response | null> => {
  const isRegister = pathname === '/api/push/register' && (request.method === 'PUT' || request.method === 'POST');
  if (!isRegister && (pathname !== '/api/push/unregister' || request.method !== 'POST')) return null;
  if (!context.pushStore) return pushDisabled();
  if (!context.writeRateLimiter.allow(clientIp)) return rateLimitedResponse();
  if (!isRegister) return withCors(await handlePushUnregister(request, context.pushStore));
  const { allowedRpcUrls } = context.options;
  return withCors(await handlePushRegister(request, context.pushStore, rpcUrl => {
    assertWatchtowerRpcUrlAllowed(rpcUrl, allowedRpcUrls);
  }));
};

const handleWatchtowerRequest = async (
  context: StandaloneWatchtowerContext,
  request: Request,
  pathname: string,
  clientIp: string,
): Promise<Response> => {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: WATCHTOWER_CORS_HEADERS });
  }
  if (pathname === '/' || pathname === '/healthz' || pathname === '/api/tower/healthz') {
    return handleHealth(context);
  }
  const publicResponse = await handlePublicTowerRoute(context, request, pathname, clientIp);
  if (publicResponse) return publicResponse;
  const operatorResponse = await handleOperatorRoute(context, request, pathname);
  if (operatorResponse) return operatorResponse;
  const pushResponse = await handlePushRoute(context, request, pathname, clientIp);
  return pushResponse ?? new Response('Not found', {
    status: 404,
    headers: WATCHTOWER_CORS_HEADERS,
  });
};

export const startStandaloneWatchtowerServer = (options: StandaloneWatchtowerOptions): StandaloneWatchtowerServer => {
  const bindHost = options.host || '0.0.0.0';
  const operatorApiEnabled = options.enableOperatorApi === true;
  const operatorToken = String(options.operatorToken || '').trim();
  const localOperatorHost = bindHost === '127.0.0.1' || bindHost === 'localhost' || bindHost === '::1';
  if (!localOperatorHost && !options.towerPrivateKey) {
    throw new Error('WATCHTOWER_PRIVATE_KEY_REQUIRED_FOR_PUBLIC_BIND');
  }
  if (operatorApiEnabled && !operatorToken && !localOperatorHost) {
    throw new Error('WATCHTOWER_OPERATOR_TOKEN_REQUIRED_FOR_PUBLIC_BIND');
  }
  const store = createWatchtowerStore({
    ...(options.towerId ? { towerId: options.towerId } : {}),
    ...(options.dbPath ? { dbPath: options.dbPath } : {}),
    ...(options.maxStoredBytesPerLookupKey !== undefined ? { maxStoredBytesPerLookupKey: options.maxStoredBytesPerLookupKey } : {}),
    ...(options.maxLookupKeys !== undefined ? { maxLookupKeys: options.maxLookupKeys } : {}),
    ...(options.maxTotalStoredBytes !== undefined ? { maxTotalStoredBytes: options.maxTotalStoredBytes } : {}),
    ...(options.maxBundlesPerLookupKey !== undefined ? { maxBundlesPerLookupKey: options.maxBundlesPerLookupKey } : {}),
    ...(options.receiptTtlMs !== undefined ? { receiptTtlMs: options.receiptTtlMs } : {}),
    ...(options.towerPrivateKey ? { towerPrivateKey: options.towerPrivateKey } : {}),
  });
  // The operator endpoint and the scheduler share this lock: two concurrent
  // sweeps sent the same counter-dispute twice from one wallet nonce lane.
  const sweepLock = createSerialLock();
  const scheduler = startLastResortSweep(store, options, sweepLock);
  // In backup-only mode last-resort sweep is disabled, so run an independent
  // TTL pruner on the same interval to prevent expired records from exhausting quota.
  const backupPruneTimer = options.enableLastResortAgent === true
    ? null
    : setInterval(() => {
        void sweepLock(() => store.pruneExpired()).catch((error: unknown) => {
          watchtowerLog.warn('prune.failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }, Math.max(1_000, Math.floor(Number(options.sweepIntervalMs ?? 30_000))));
  backupPruneTimer?.unref?.();
  const pushEnabled = options.enablePushWake === true;
  const pushStore = pushEnabled
    ? createPushStore({ ...(options.pushDbPath ? { dbPath: options.pushDbPath } : {}) })
    : null;
  const pushSender = createPushSender(options.pushSender);
  const pushScheduler = pushStore
    ? startPushWatchSweep(pushStore, options, pushSender)
    : disabledIntervalSweep(0);
  const feeWatch = startFeeWatch(store.signerAddress, options.feeRpcs ?? new Map());
  const rawRateLimit = options.maxWritesPerMinute;
  const maxWritesPerMinute = rawRateLimit !== undefined && Number.isSafeInteger(rawRateLimit) && rawRateLimit > 0
    ? rawRateLimit
    : DEFAULT_MAX_WRITES_PER_MINUTE;
  const writeRateLimiter = createWriteRateLimiter(maxWritesPerMinute, options.rateLimitLoopback === true);
  const context: StandaloneWatchtowerContext = {
    options,
    store,
    pushStore,
    pushSender,
    scheduler,
    pushScheduler,
    feeWatch,
    sweepLock,
    operatorApiEnabled,
    operatorToken,
    writeRateLimiter,
  };

  let serverClosing = false;
  const inFlightRequests = new Set<Promise<Response>>();
  const server = Bun.serve({
    hostname: bindHost, port: options.port,
    // Bun enforces this before route code runs. Match the appointment envelope
    // limit so a valid configured recovery bundle is never rejected upstream.
    maxRequestBodySize: resolveAppointmentBodyLimit(store),
    fetch: (request, serverInstance) => {
      if (serverClosing) return jsonResp({ ok: false, error: 'WATCHTOWER_CLOSING' }, 503);
      let pathname: string;
      try { pathname = new URL(request.url).pathname; } catch { return jsonResp({ ok: false, error: 'INVALID_REQUEST_URL' }, 400); }
      if (request.method === 'POST' && pathname === '/api/watchtower/sweep' && context.operatorApiEnabled && operatorAllowed(context, request)) {
        // Watchtower sweeps scan chains and send recovery txs; avoid Bun's default 10s idle timeout.
        serverInstance.timeout(request, 120);
      }
      const remoteIp = serverInstance.requestIP(request)?.address ?? 'unknown';
      const pending = handleWatchtowerRequest(context, request, pathname, remoteIp);
      inFlightRequests.add(pending);
      const forget = (): void => { inFlightRequests.delete(pending); };
      void pending.then(forget, forget);
      return pending;
    },
  });

  watchtowerLog.info('service.listen', {
    towerId: store.towerId,
    signerAddress: store.signerAddress,
    host: bindHost,
    port: server.port,
    maxStoredBytesPerLookupKey: store.maxStoredBytesPerLookupKey,
    maxLookupKeys: store.maxLookupKeys,
    maxTotalStoredBytes: store.maxTotalStoredBytes,
  });

  return {
    server,
    store,
    pushStore,
    close: async () => {
      serverClosing = true;
      if (backupPruneTimer) clearInterval(backupPruneTimer);
      scheduler.close();
      pushScheduler.close();
      feeWatch.close();
      server.stop(true);
      // Drain in-flight HTTP handlers, sweeps, and operator sweeps before closing LevelDB.
      while (inFlightRequests.size > 0) await Promise.allSettled([...inFlightRequests]);
      await Promise.all([scheduler.drain(), pushScheduler.drain(), sweepLock(async () => {})]);
      await store.close();
      if (pushStore) await pushStore.close();
    },
  };
};

if (import.meta.main) {
  // A tower that outlives its orchestrator would keep the port and block the next start.
  if (process.env['XLN_ORCHESTRATOR_PID']) {
    startParentLivenessWatch('WATCHTOWER', process.env['XLN_ORCHESTRATOR_PID'], () => process.exit(1));
  }
  const args = process.argv;
  const portArgIdx = args.indexOf('--port');
  const hostArgIdx = args.indexOf('--host');
  const dbArgIdx = args.indexOf('--db');
  const quotaArgIdx = args.indexOf('--quota-bytes');
  const totalQuotaArgIdx = args.indexOf('--max-total-bytes');
  const lookupKeysArgIdx = args.indexOf('--max-lookup-keys');
  const bundlesArgIdx = args.indexOf('--max-bundles');
  const sweepIntervalArgIdx = args.indexOf('--sweep-interval-ms');

  const port = portArgIdx !== -1 && args[portArgIdx + 1]
    ? Number(args[portArgIdx + 1])
    : Number(process.env['XLN_WATCHTOWER_PORT'] || 9100);
  const host = hostArgIdx !== -1 && args[hostArgIdx + 1]
    ? String(args[hostArgIdx + 1])
    : process.env['XLN_WATCHTOWER_HOST'] || '0.0.0.0';
  const dbPath = dbArgIdx !== -1 && args[dbArgIdx + 1]
    ? String(args[dbArgIdx + 1])
    : process.env['XLN_WATCHTOWER_DB_PATH'];
  const maxStoredBytesPerLookupKey = quotaArgIdx !== -1 && args[quotaArgIdx + 1]
    ? Number(args[quotaArgIdx + 1])
    : Number(process.env['XLN_WATCHTOWER_MAX_BYTES'] || 4 * 1024 * 1024);
  const maxTotalStoredBytes = totalQuotaArgIdx !== -1 && args[totalQuotaArgIdx + 1]
    ? Number(args[totalQuotaArgIdx + 1])
    : Number(process.env['XLN_WATCHTOWER_MAX_TOTAL_BYTES'] || 1024 * 1024 * 1024);
  const maxLookupKeys = lookupKeysArgIdx !== -1 && args[lookupKeysArgIdx + 1]
    ? Number(args[lookupKeysArgIdx + 1])
    : Number(process.env['XLN_WATCHTOWER_MAX_LOOKUP_KEYS'] || 10_000);
  const maxBundlesPerLookupKey = bundlesArgIdx !== -1 && args[bundlesArgIdx + 1]
    ? Number(args[bundlesArgIdx + 1])
    : Number(process.env['XLN_WATCHTOWER_MAX_BUNDLES'] || 3);
  const towerId = process.env['XLN_WATCHTOWER_ID'] || 'watchtower';
  const sweepIntervalMs = sweepIntervalArgIdx !== -1 && args[sweepIntervalArgIdx + 1]
    ? Number(args[sweepIntervalArgIdx + 1])
    : Number(process.env['XLN_WATCHTOWER_SWEEP_INTERVAL_MS'] || 30_000);
  const enableLastResortAgent = args.includes('--enable-last-resort-agent')
    || process.env['XLN_WATCHTOWER_ENABLE_LAST_RESORT'] === '1';
  const enableOperatorApi = args.includes('--enable-operator-api')
    || process.env['XLN_WATCHTOWER_OPERATOR_API'] === '1';
  const operatorToken = process.env['XLN_WATCHTOWER_OPERATOR_TOKEN'];
  const allowedRpcUrls = String(process.env['XLN_WATCHTOWER_ALLOWED_RPC_URLS'] || '')
    .split(',')
    .map(value => value.trim())
    .filter(Boolean);

  const enablePushWake = args.includes('--enable-push-wake')
    || process.env['XLN_PUSH_ENABLE'] === '1';
  const pushDbPath = process.env['XLN_PUSH_DB_PATH'];
  const pushSweepIntervalMs = Number(process.env['XLN_PUSH_SWEEP_INTERVAL_MS'] || 15_000);
  const pushWebhookEndpoint = String(process.env['XLN_PUSH_WEBHOOK_URL'] || '').trim();
  const pushWebhookAuthToken = String(process.env['XLN_PUSH_WEBHOOK_TOKEN'] || '').trim();
  const pushSender: PushSenderConfig = pushWebhookEndpoint
    ? {
        kind: 'webhook',
        webhookEndpoint: pushWebhookEndpoint,
        ...(pushWebhookAuthToken ? { webhookAuthToken: pushWebhookAuthToken } : {}),
      }
    : { kind: 'console' };

  startStandaloneWatchtowerServer({
    host,
    port,
    ...(dbPath ? { dbPath } : {}),
    towerId,
    maxStoredBytesPerLookupKey,
    maxTotalStoredBytes,
    maxLookupKeys,
    maxBundlesPerLookupKey,
    enableLastResortAgent,
    enableOperatorApi,
    sweepIntervalMs,
    ...(operatorToken ? { operatorToken } : {}),
    ...(allowedRpcUrls.length > 0 ? { allowedRpcUrls } : {}),
    feeRpcs: parseFeeRpcs(process.env['XLN_WATCHTOWER_FEE_RPCS']),
    ...(process.env['XLN_WATCHTOWER_PRIVATE_KEY'] ? { towerPrivateKey: process.env['XLN_WATCHTOWER_PRIVATE_KEY'] } : {}),
    enablePushWake,
    ...(pushDbPath ? { pushDbPath } : {}),
    ...(Number.isFinite(pushSweepIntervalMs) && pushSweepIntervalMs > 0 ? { pushSweepIntervalMs } : {}),
    pushSender,
  });
}
