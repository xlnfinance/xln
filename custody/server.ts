import { INCOMING_IDLE_SECONDS, incomingStream } from './stream/incoming';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { Bridge, publicMessage } from './bridge/bridge-api';
import { bridgeConfig } from './bridge/bridge-config';
import { Delivery } from './bridge/delivery';
import { Payouts } from './bridge/payouts';
import { Shop } from './bridge/shop';
import { requestId } from './bridge/rails';
import { requireWithdrawals } from './bridge/listing';
import { atoms, units, XLN_ASSETS } from './bridge/markets';
import { XlnLogin } from './login/xln-login';
import { DEFAULT_TOKENS } from '../core/jurisdiction/machine/config/default-tokens';
import { deriveRuntimeAdapterCapabilityToken } from '../core/node/api/runtime-adapter/security/auth';
import { RuntimeAdapterError } from '../core/node/api/runtime-adapter/errors';
import { isLocalOperatorRequest } from '../core/node/api/server/health/redaction';
import { createStructuredLogger } from '../core/support/logger';
import { createRepeatFilter } from '../core/support/repeat-log';
import { deserializeTaggedJson, serializeTaggedJson } from '../core/protocol/serialization';
import { readInheritedChildSecrets, resolveChildSecret } from '../core/support/process/child-secrets';
import { armShutdownDeadline, startParentLivenessWatch } from '../core/support/process/parent-watch';
import { DaemonRpcClient, PaymentNotStarted } from './daemon-client';
import {
  CustodyStore,
  publicWithdrawalStatus,
  type ActivityRecord,
  type SessionRecord,
  type WithdrawalRecord,
} from './store';
import {
  createSessionCreationLimiter,
  isLoopbackCustodyPeer,
  resolveCustodySessionClientId,
} from './session-admission';
import { applyJournalPage, askAboutUnanswered, JOURNAL_EVENTS, JournalGate, journalHeight } from './journal';
import { rejectUnsafeCustodyMutation } from './http-security';
import { claimLedger } from './node-gateway/process-lock';
import { assertPinnedCustodyLedger } from './identity/claim';
import { CUSTODY_ENTITY_PIN_KEY, custodyEntityPin } from './identity/pin';
import {
  advanceReserveCursorHeight,
  attributeRecordedReservePayment,
  bindReserveObserverDomain,
  ensureReserveCutoverHeight,
  ingestReservePayment,
  recordReserveTransfer,
  reserveCursorHeight,
  reserveCutoverHeight,
} from './onchain/ledger';
import { decodeVerifiedReserveTransfer } from './onchain/attribution';
import { verifyHankoBatchReceipt } from './onchain/receipt';

const config = bridgeConfig();
const simulation = config.mode === 'simulation';
const inheritedSecrets = simulation ? {} : readInheritedChildSecrets();

const HOST = process.env['CUSTODY_HOST'] || (simulation ? '127.0.0.1' : 'localhost');
const PORT = Number(process.env['CUSTODY_PORT'] || '8087');
const DAEMON_WS_URL = process.env['CUSTODY_DAEMON_WS'] || 'ws://127.0.0.1:8088/rpc';
const DAEMON_AUTH_SEED = resolveChildSecret(
  inheritedSecrets,
  'daemonAuthSeed',
  String(process.env['CUSTODY_DAEMON_AUTH_SEED'] || ''),
);
const DAEMON_AUTH_AUDIENCE = String(process.env['CUSTODY_DAEMON_AUTH_AUDIENCE'] || '')
  .trim()
  .toLowerCase();
const DAEMON_RUNTIME_SEED = resolveChildSecret(inheritedSecrets, 'daemonRuntimeSeed', '');
const WALLET_URL = new URL(
  '/ui/',
  process.env['CUSTODY_WALLET_URL'] || (simulation ? 'http://localhost:5183/' : 'https://localhost:8080/'),
).href;
const ORIGIN = process.env['BRIDGE_ORIGIN'];
const loopback = (host: string) => ['localhost', '127.0.0.1', '[::1]'].includes(host);
if (simulation && (!loopback(HOST) || !loopback(new URL(WALLET_URL).hostname) || ORIGIN))
  throw new Error('BRIDGE_LOOPBACK_REQUIRED');
if (ORIGIN && (new URL(ORIGIN).origin !== ORIGIN || !ORIGIN.startsWith('https://')))
  throw new Error('BRIDGE_HTTPS_ORIGIN_REQUIRED');
const ENABLE_HTTPS = (() => {
  const raw = String(process.env['CUSTODY_HTTPS'] || '')
    .trim()
    .toLowerCase();
  if (raw === '0' || raw === 'false' || raw === 'no') return false;
  if (raw === '1' || raw === 'true' || raw === 'yes') return true;
  return HOST === 'localhost';
})();
const CUSTODY_NAME = String(process.env['CUSTODY_PROFILE_NAME'] || 'Custody').trim() || 'Custody';
const CUSTODY_JURISDICTION = String(
  process.env['CUSTODY_JURISDICTION_ID'] || process.env['CUSTODY_JURISDICTION'] || '',
).trim();
/** What people read. The id above is what invoices and the ledger carry. */
const CUSTODY_NETWORK_NAME = String(process.env['CUSTODY_JURISDICTION_NAME'] || '').trim() || CUSTODY_JURISDICTION;
const CUSTODY_ENTITY_ID = String(process.env['CUSTODY_ENTITY_ID'] || '')
  .trim()
  .toLowerCase();
const CUSTODY_SIGNER_ID = String(process.env['CUSTODY_SIGNER_ID'] || '')
  .trim()
  .toLowerCase();
const CUSTODY_HUB_IDS = ((): Set<string> | null => {
  const raw = String(process.env['CUSTODY_HUB_IDS'] || '').trim();
  if (!raw) return null;
  const ids = raw
    .split(',')
    .map(entry => entry.trim().toLowerCase())
    .filter(Boolean);
  if (ids.length === 0) return null;
  for (const id of ids) {
    if (!/^0x[0-9a-f]{64}$/.test(id)) throw new Error(`CUSTODY_HUB_IDS_INVALID:${id}`);
  }
  return new Set(ids);
})();
const hubIdsArg = CUSTODY_HUB_IDS ? [...CUSTODY_HUB_IDS] : undefined;
const applyHubAllowlist = <T extends { hubEntityIds: string[] }>(observer: T): T =>
  CUSTODY_HUB_IDS === null
    ? { ...observer, hubEntityIds: [] }
    : { ...observer, hubEntityIds: observer.hubEntityIds.filter(id => CUSTODY_HUB_IDS.has(id.toLowerCase())) };
const JOURNAL_ACTIVE_SYNC_MS = 1000;
const JOURNAL_IDLE_SYNC_MS = 1000;
const JOURNAL_ERROR_SYNC_MS = 1000;
const RESERVE_CATCH_UP_MS = 250;
const RESERVE_ERROR_MAX_MS = 60_000;

if (!simulation) {
  if (!CUSTODY_ENTITY_ID) {
    throw new Error('CUSTODY_ENTITY_ID is required');
  }
  if (!CUSTODY_JURISDICTION) {
    throw new Error('CUSTODY_JURISDICTION_ID is required');
  }
  if (!DAEMON_AUTH_SEED || !DAEMON_AUTH_AUDIENCE) {
    throw new Error('CUSTODY_DAEMON_AUTH_SEED and CUSTODY_DAEMON_AUTH_AUDIENCE are required');
  }
  if (!DAEMON_RUNTIME_SEED) {
    throw new Error('CUSTODY_DAEMON_RUNTIME_SEED is required through the inherited secret channel');
  }
  if (!/^0x[0-9a-f]{40}$/.test(CUSTODY_SIGNER_ID)) {
    throw new Error('CUSTODY_SIGNER_ID must be an EOA address');
  }
}
const TOKENS = DEFAULT_TOKENS.map((token, index) => ({
  tokenId: index + 1,
  symbol: token.symbol,
  name: token.name,
  decimals: token.decimals,
  accent: ['#0f766e', '#2563eb', '#b45309'][index] || '#334155',
}));

// Fail loudly if a deployed jurisdiction's tokenId mapping disagrees with TOKENS
// (e.g. tempo-moderato/ethereum-sepolia/tron-nile register 1=USDT, 3=USDC instead of 1=USDC, 3=USDT).
if (!simulation && CUSTODY_JURISDICTION) {
  const registryPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'jurisdictions', 'jurisdictions.json');
  if (existsSync(registryPath)) {
    const parsed = JSON.parse(readFileSync(registryPath, 'utf8')) as {
      jurisdictions?: Record<string, { tokens?: Record<string, { tokenId?: number; symbol?: string }> }>;
    };
    const entry = parsed.jurisdictions?.[CUSTODY_JURISDICTION];
    if (entry?.tokens) {
      for (const token of TOKENS) {
        const remote = entry.tokens[token.symbol];
        if (remote?.tokenId !== undefined && remote.tokenId !== token.tokenId) {
          throw new Error(
            `CUSTODY_TOKEN_ID_MISMATCH:${CUSTODY_JURISDICTION}:${token.symbol}:expected=${token.tokenId}:chain=${remote.tokenId}`,
          );
        }
      }
    }
  }
}

const custodyLog = createStructuredLogger('custody.service');
const repeats = createRepeatFilter();
const daemon = new DaemonRpcClient(
  DAEMON_WS_URL,
  () =>
    deriveRuntimeAdapterCapabilityToken(DAEMON_AUTH_SEED, 'full', Date.now() + 5 * 60_000, {
      audience: DAEMON_AUTH_AUDIENCE,
      keyId: 'custody',
      tokenId: 'custody-service',
    }),
  DAEMON_RUNTIME_SEED,
);
// Invariant I1 on the service side: in custody mode the service never creates a ledger and never gives one its
// entity. The orchestrator's claim (identity/claim.ts) did both before this process existed; the service opens
// that ledger, which repairs a missing table or index as every writer does, and requires its own pin in it
// before it reads or writes a single row. Counterexample: a direct `bun
// custody/server.ts` on a ledger that lost its pin would otherwise pin it to whatever entity the environment
// names. Every custody-mode start, the browser test included, goes through `startCustodySupport`.
if (simulation) mkdirSync(dirname(config.dbPath), { recursive: true });
else if (!existsSync(config.dbPath)) throw new Error(`CUSTODY_LEDGER_MISSING:path=${config.dbPath}: the orchestrator creates and pins the ledger`);
if (!simulation) {
  assertPinnedCustodyLedger(
    config.dbPath,
    custodyEntityPin(CUSTODY_JURISDICTION, CUSTODY_ENTITY_ID, daemon.ownerRuntimeId!),
  );
}
const ledgerLock = claimLedger(config.dbPath);
const store = new CustodyStore(config.dbPath, { create: simulation, requireReserveCutover: !simulation });
if (!simulation)
  store.requireBound(CUSTODY_ENTITY_PIN_KEY, custodyEntityPin(CUSTODY_JURISDICTION, CUSTODY_ENTITY_ID, daemon.ownerRuntimeId!));
const bridge = new Bridge(store, config, WALLET_URL);
const localDemo = !simulation && !ORIGIN && loopback(HOST) && loopback(new URL(WALLET_URL).hostname);
const merchant = process.env['BRIDGE_SHOP_RUNTIME']?.toLowerCase();
const demoMerchant = 'usr_daybreak_local';
if (localDemo && !merchant)
  store.db.run("INSERT OR IGNORE INTO service_state(key,value) VALUES('demo_merchant',?)", [demoMerchant]);
const shop =
  !merchant && !localDemo
    ? null
    : new Shop(store, {
        walletUrl: WALLET_URL,
        entity: CUSTODY_ENTITY_ID,
        jurisdiction: CUSTODY_JURISDICTION,
        network: CUSTODY_NETWORK_NAME,
        merchant: merchant
          ? (store.db
              .query<{ user_id: string }, [string]>('SELECT user_id FROM wallet_owners WHERE runtime_id=?')
              .get(merchant)?.user_id ?? '')
          : localDemo
            ? demoMerchant
            : '',
      });

let stopping = false;
let syncInFlight = false;
let reserveSyncInFlight = false;
let lastSyncOkAt = 0;
let lastSyncError: string | null = null;
let lastObservedAnchor: { height: number; chainId: number | null; depository: string | null } | null = null;
let lastReserveSyncOkAt: number | null = null;
let reserveSyncFailures = 0;
let lastReserveSyncError: string | null = null;
const journal = new JournalGate();
let syncTimer: ReturnType<typeof setTimeout> | null = null;
let reserveSyncTimer: ReturnType<typeof setTimeout> | null = null;

const bankDemo = localDemo && process.env['BRIDGE_DEMO_BANK'] === '1';
const delivery = new Delivery(store, bridge, daemon, CUSTODY_ENTITY_ID, bankDemo);
const payouts = simulation ? null : new Payouts(store, bridge);
const staticDir = new URL('./static/', import.meta.url);
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

const resolveTlsFiles = (): { key: string; cert: string } | null => {
  const candidates = [
    { key: join(repoRoot, 'frontend', 'localhost+3-key.pem'), cert: join(repoRoot, 'frontend', 'localhost+3.pem') },
    { key: join(repoRoot, 'frontend', 'localhost+2-key.pem'), cert: join(repoRoot, 'frontend', 'localhost+2.pem') },
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate.key) && existsSync(candidate.cert)) {
      return candidate;
    }
  }
  return null;
};

const tlsFiles = ENABLE_HTTPS ? resolveTlsFiles() : null;

const logins = new Map<string, XlnLogin>();
function loginService(url: URL, directAddress: string) {
  const local = loopback(url.hostname) && isLoopbackCustodyPeer(directAddress) && Number(url.port) === PORT;
  const origin = local ? (tlsFiles ? 'https:' : 'http:') + '//' + url.host : ORIGIN;
  if (!origin || (!local && new URL(origin).host !== url.host) || (simulation && !local)) return null;
  let service = logins.get(origin);
  if (!service) {
    service = new XlnLogin(store, {
      origin,
      walletUrl: WALLET_URL,
      secure: origin.startsWith('https:'),
      checkDestination: async ({ network, address }) =>
        simulation || network === 'XLN' || bridge.rails.checkDestination(network, address),
    });
    logins.set(origin, service);
  }
  return service;
}

const json = (body: unknown, init?: ResponseInit): Response => {
  const headers = new Headers(init?.headers || {});
  headers.set('Content-Type', 'application/json');
  headers.set('Cache-Control', 'no-store');
  headers.set('X-Content-Type-Options', 'nosniff');
  return new Response(serializeTaggedJson(body), { ...init, headers });
};

const html = (content: Bun.BunFile): Response => {
  const headers = new Headers({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set(
    'Content-Security-Policy',
    "default-src 'self'; style-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  );
  return new Response(content, { headers });
};

const asset = (path: string): Response => {
  const file = Bun.file(new URL(path, staticDir));
  return new Response(file);
};

const svg = (content: string): Response => {
  return new Response(content, {
    headers: {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
};

const formatAmount = (tokenId: number, amountMinor: bigint): string => {
  const token = XLN_ASSETS.find(asset => asset.tokenId === tokenId);
  return token ? units(amountMinor, token) : amountMinor.toString();
};

const serializeActivity = (activity: ActivityRecord[]) => {
  return activity.map(item => {
    if (item.kind === 'deposit') {
      return {
        kind: 'deposit' as const,
        id: item.eventKey,
        rail: item.rail,
        creditSeq: item.creditSeq,
        status: item.credited ? ('finalized' as const) : ('held' as const),
        tokenId: item.tokenId,
        amountMinor: item.amountMinor.toString(),
        amountDisplay: formatAmount(item.tokenId, item.amountMinor),
        description: item.description,
        counterpartyEntityId: item.fromEntityId,
        hashlock: item.hashlock,
        ...(item.rail === 'account' ? { frameHeight: item.frameHeight } : { blockHeight: item.frameHeight }),
        createdAt: item.createdAt,
        updatedAt: item.createdAt,
        finalizedAt: item.credited ? item.createdAt : null,
        startedAtMs: item.startedAtMs,
      };
    }

    return {
      kind: 'withdrawal' as const,
      id: item.id,
      status: publicWithdrawalStatus(item),
      tokenId: item.tokenId,
      amountMinor: item.amountMinor.toString(),
      amountDisplay: formatAmount(item.tokenId, item.amountMinor),
      requestedAmountMinor: item.requestedAmountMinor.toString(),
      requestedAmountDisplay: formatAmount(item.tokenId, item.requestedAmountMinor),
      feeMinor: item.feeMinor.toString(),
      feeDisplay: formatAmount(item.tokenId, item.feeMinor),
      description: item.description,
      counterpartyEntityId: item.targetEntityId,
      hashlock: item.hashlock,
      frameHeight: item.frameHeight,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      finalizedAt: item.finalizedAt,
      startedAtMs: item.startedAtMs,
      error: item.daemonError,
    };
  });
};

const buildDashboardPayload = (session: SessionRecord) =>
  bridge.exchange.snapshot(() => {
    const account = bridge.dashboard(session.userId);
    const balances = store.getBalances(session.userId);
    const balanceByToken = new Map(balances.map(entry => [entry.tokenId, entry]));
    const tokenRows = TOKENS.map(token => {
      const balance = balanceByToken.get(token.tokenId);
      const amountMinor = balance?.amountMinor ?? 0n;
      return {
        tokenId: token.tokenId,
        symbol: token.symbol,
        name: token.name,
        decimals: token.decimals,
        accent: token.accent,
        amountMinor: amountMinor.toString(),
        amountDisplay: formatAmount(token.tokenId, amountMinor),
      };
    });
    const headline = tokenRows[0]!;

    return {
      ...account,
      delivery: !simulation && session.entityId ? { entityId: session.entityId, bankDemo } : null,
      session: {
        userId: session.userId,
        createdAt: session.createdAt,
        lastSeenAt: session.lastSeenAt,
      },
      custody: {
        entityId: CUSTODY_ENTITY_ID,
        name: CUSTODY_NAME,
        signerId: CUSTODY_SIGNER_ID ?? null,
        walletUrl: WALLET_URL,
        jurisdictionId: CUSTODY_JURISDICTION || null,
        connected: daemon.isConnected(),
        lastSyncOkAt: lastSyncOkAt || null,
        lastSyncError: lastSyncError ? 'JOURNAL_UNAVAILABLE' : null,
      },
      headlineBalance: {
        tokenId: headline.tokenId,
        symbol: headline.symbol,
        amountMinor: headline.amountMinor,
        amountDisplay: headline.amountDisplay,
      },
      tokens: tokenRows,
      activity: serializeActivity(store.getRecentActivity(session.userId, 24)),
    };
  });

const readJournal = async () => {
  try {
    const page = await daemon.getFrameReceipts({
      fromHeight: journalHeight(store) + 1,
      limit: journal.frames,
      entityId: CUSTODY_ENTITY_ID,
      eventNames: JOURNAL_EVENTS,
    });
    applyJournalPage(store, CUSTODY_ENTITY_ID, page);
    journal.passed();
    return page;
  } catch (error) {
    journal.failed(error);
    throw error;
  }
};

type FinalityObserverView = {
  observerState: {
    config: {
      jurisdiction?: {
        chainId?: number;
        depositoryAddress: string;
      };
    };
    lastFinalizedJHeight: number;
    jHistoryFinality?: {
      finalizedThroughHeight?: number;
      tipBlockHash?: string | null;
    } | null;
  };
};

const NON_ZERO_BYTES32_PATTERN = /^0x[0-9a-fA-F]{64}$/;
const ZERO_BYTES32_PATTERN = /^0x0{64}$/;
const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;

const isNonZeroBytes32Hex = (value: unknown): value is string =>
  typeof value === 'string' && NON_ZERO_BYTES32_PATTERN.test(value) && !ZERO_BYTES32_PATTERN.test(value);

const hasValidFinalizedAnchor = (state: FinalityObserverView['observerState']): boolean => {
  const height = state.lastFinalizedJHeight;
  const finality = state.jHistoryFinality;
  return (
    Number.isSafeInteger(height) &&
    height >= 1 &&
    finality?.finalizedThroughHeight === height &&
    isNonZeroBytes32Hex(finality.tipBlockHash)
  );
};

const observeFinalizedJHeight = (obs: FinalityObserverView): void => {
  if (!hasValidFinalizedAnchor(obs.observerState)) return;
  const height = obs.observerState.lastFinalizedJHeight;
  const jur = obs.observerState.config.jurisdiction;
  const chainId =
    typeof jur?.chainId === 'number' && Number.isSafeInteger(jur.chainId) && jur.chainId > 0 ? jur.chainId : null;
  const depository =
    typeof jur?.depositoryAddress === 'string' && ADDRESS_PATTERN.test(jur.depositoryAddress)
      ? jur.depositoryAddress.toLowerCase()
      : null;
  if (
    lastObservedAnchor !== null &&
    lastObservedAnchor.chainId === chainId &&
    lastObservedAnchor.depository === depository
  ) {
    lastObservedAnchor = {
      height: Math.max(lastObservedAnchor.height, height),
      chainId,
      depository,
    };
    return;
  }
  lastObservedAnchor = { height, chainId, depository };
};

type ReserveSync = 'waiting' | 'behind' | 'done';

const syncReserveDeposits = async (): Promise<ReserveSync> => {
  const obs = await daemon.getReserveObserver(CUSTODY_ENTITY_ID, undefined, hubIdsArg);
  if (stopping) return 'waiting';
  if (!hasValidFinalizedAnchor(obs.observerState)) {
    return 'waiting';
  }
  const initialStackKey = bindReserveObserverDomain(store, obs.observerState);
  observeFinalizedJHeight(obs);
  if (reserveCutoverHeight(store) === null) {
    const pin = ensureReserveCutoverHeight(store, obs.observerState.lastFinalizedJHeight);
    if (pin.pinnedNow) {
      custodyLog.info('reserve.cutover_pinned', {
        cutoverHeight: pin.cutoverHeight,
        source: 'reserve-sync',
      });
    }
  }
  const cursor = reserveCursorHeight(store);
  const page = await daemon.getReservePage(CUSTODY_ENTITY_ID, cursor + 1, hubIdsArg);
  if (stopping) return 'waiting';
  if (
    !hasValidFinalizedAnchor(page.observer.observerState) ||
    !Number.isSafeInteger(page.fromHeight) ||
    page.fromHeight !== cursor + 1 ||
    !Number.isSafeInteger(page.toHeight) ||
    page.toHeight < cursor ||
    page.toHeight > page.observer.observerState.lastFinalizedJHeight
  ) {
    throw new Error(
      `CUSTODY_RESERVE_PAGE_RANGE_INVALID:${cursor}:${String(page.fromHeight)}:${String(page.toHeight)}:${page.observer.observerState.lastFinalizedJHeight}`,
    );
  }
  const pageStackKey = bindReserveObserverDomain(store, page.observer.observerState);
  if (pageStackKey !== initialStackKey) {
    throw new Error(`CUSTODY_RESERVE_STACK_MISMATCH:${initialStackKey}:${pageStackKey}`);
  }
  observeFinalizedJHeight(page.observer);
  const itemObserver = applyHubAllowlist(page.observer);
  for (const item of page.items) {
    const batch = await verifyHankoBatchReceipt(page.observer.observerState, item.evidence, page.anchor);
    let transfer: ReturnType<typeof decodeVerifiedReserveTransfer>;
    try {
      transfer = decodeVerifiedReserveTransfer(batch, item.encodedBatch, itemObserver);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (/^CUSTODY_RESERVE_(BATCH_SIZE|BATCH_HASH|BATCH_ENCODING|SINGLE_OPERATION_REQUIRED|RECIPIENT|ASSET|AMOUNT|COLLATERAL_PAIR)$/.test(reason)) {
        // The hubs that count are those of CUSTODY_HUB_IDS now. The money of a refused payment stays on chain in custody's
        // Account with that hub: put the hub back on the list and send the proof to /api/reserve-deposit.
        custodyLog.warn('reserve.item_rejected', {
          reason, payer: batch.issuer, nonce: String(batch.nonce), height: batch.height,
        });
        continue;
      }
      throw error;
    }
    if (transfer.kind === 'r2c' && (CUSTODY_HUB_IDS === null || !CUSTODY_HUB_IDS.has(transfer.hubEntityId.toLowerCase()))) {
      custodyLog.warn('reserve.hub_filtered', { eventKey: transfer.eventKey, hubEntityId: transfer.hubEntityId });
      continue;
    }
    if (stopping) return 'waiting';
    recordReserveTransfer(store, transfer);
  }
  if (stopping) return 'waiting';
  store.claimTaggedPendingDeposits();
  store.creditWaitingDeposits();
  advanceReserveCursorHeight(store, page.toHeight);
  return page.toHeight < page.observer.observerState.lastFinalizedJHeight ? 'behind' : 'done';
};

const scheduleReserveSync = (delayMs: number): void => {
  if (stopping) return;
  if (reserveSyncTimer) clearTimeout(reserveSyncTimer);
  reserveSyncTimer = setTimeout(() => {
    reserveSyncTimer = null;
    void syncReserveLoop();
  }, delayMs);
};

let activeReserveSync: Promise<void> | null = null;
let activeSyncJournal: Promise<void> | null = null;
let activeSubmittingResume: Promise<void> | null = null;
let activeNativeSync: Promise<void> | null = null;

const syncReserveLoop = async (): Promise<void> => {
  if (simulation || reserveSyncInFlight || stopping) return;
  reserveSyncInFlight = true;
  let delay = JOURNAL_IDLE_SYNC_MS;
  const run = (async () => {
    try {
      const result = await syncReserveDeposits();
      if (result !== 'waiting' && !stopping) {
        lastReserveSyncOkAt = Date.now();
        lastReserveSyncError = null;
      }
      reserveSyncFailures = 0;
      if (result === 'behind') delay = RESERVE_CATCH_UP_MS;
    } catch (reserveError) {
      if (!stopping) {
        const reason = reserveError instanceof Error ? reserveError.message : String(reserveError);
        if (reason !== lastReserveSyncError) custodyLog.error('reserve.sync_failed', { reason });
        lastReserveSyncError = reason;
        delay = Math.min(RESERVE_ERROR_MAX_MS, JOURNAL_IDLE_SYNC_MS * 2 ** reserveSyncFailures);
        reserveSyncFailures += 1;
      }
    } finally {
      reserveSyncInFlight = false;
      activeReserveSync = null;
      scheduleReserveSync(delay);
    }
  })();
  activeReserveSync = run;
  return run;
};

const syncJournal = async (): Promise<void> => {
  if (syncInFlight || stopping) return;
  syncInFlight = true;
  const run = (async () => {
    try {
      const response = await readJournal();
      if (stopping) return;
      lastSyncOkAt = Date.now();
      await askAboutUnanswered(store, description => daemon.queuedPayment(CUSTODY_ENTITY_ID, description));
      if (stopping) return;
      lastSyncError = null;
      scheduleJournalSync(response.returned > 0 ? JOURNAL_ACTIVE_SYNC_MS : JOURNAL_IDLE_SYNC_MS);
    } catch (error) {
      if (!stopping) {
        const reason = error instanceof Error ? error.message : String(error);
        if (reason !== lastSyncError) custodyLog.error('journal.sync_failed', { reason, stopped: journal.stopped });
        lastSyncError = reason;
        scheduleJournalSync(JOURNAL_ERROR_SYNC_MS);
      }
    } finally {
      syncInFlight = false;
      activeSyncJournal = null;
    }
  })();
  activeSyncJournal = run;
  return run;
};

/** The daemon answered a moment ago with frames that continue this ledger. */
const journalFresh = (): boolean => !journal.stopped && lastSyncOkAt > 0 && Date.now() - lastSyncOkAt < 30_000;

const scheduleJournalSync = (delayMs: number): void => {
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    syncTimer = null;
    void syncJournal();
  }, delayMs);
};

let activePaymentSubmission: Promise<void> | null = null;
let resumeTimer: ReturnType<typeof setTimeout> | null = null;
let resumeInFlight = false;

const withPaymentSubmissionLock = async <T>(operation: () => Promise<T>): Promise<T> => {
  while (activePaymentSubmission) await activePaymentSubmission;
  let release!: () => void;
  activePaymentSubmission = new Promise<void>(resolve => {
    release = resolve;
  });
  try {
    return await operation();
  } finally {
    activePaymentSubmission = null;
    release();
  }
};

const routeFromWithdrawal = (withdrawal: WithdrawalRecord): string[] => {
  if (!withdrawal.routeJson) throw new Error(`CUSTODY_WITHDRAWAL_ROUTE_MISSING:${withdrawal.id}`);
  const decoded = deserializeTaggedJson(withdrawal.routeJson);
  if (!Array.isArray(decoded) || decoded.some(entry => typeof entry !== 'string')) {
    throw new Error(`CUSTODY_WITHDRAWAL_ROUTE_INVALID:${withdrawal.id}`);
  }
  return decoded;
};

const JOURNAL_STOPPED = 'JOURNAL_STOPPED';
/** A reserved withdrawal waits without noise. The journal and the listing log already name the reason. */
const HELD_BACK = new Set([JOURNAL_STOPPED, 'WITHDRAWALS_PAUSED']);

const submitWithdrawal = async (snapshot: WithdrawalRecord) =>
  await withPaymentSubmissionLock(async () => {
    const withdrawal = store.getWithdrawalForSubmission(snapshot.id);
    if (!withdrawal) return null;
    // Nothing new leaves while the journal has a gap. A prepared command may have run already and is followed.
    if (journal.stopped && withdrawal.commandSequence === null) throw new Error(JOURNAL_STOPPED);
    const route = routeFromWithdrawal(withdrawal);
    const queued = await daemon.queuePayment({
      sourceEntityId: CUSTODY_ENTITY_ID,
      signerId: CUSTODY_SIGNER_ID,
      targetEntityId: withdrawal.targetEntityId,
      tokenId: withdrawal.tokenId,
      amount: withdrawal.requestedAmountMinor.toString(),
      maxSenderDebit: withdrawal.amountMinor.toString(),
      description: withdrawal.description,
      route,
      mode: 'async',
      commandId: withdrawal.commandId,
      ...(withdrawal.commandSequence !== null ? { commandSequence: withdrawal.commandSequence } : {}),
      onCommandPrepared: commandSequence => {
        store.setWithdrawalCommandSequence(withdrawal.id, withdrawal.commandId, commandSequence);
      },
    });
    if (!queued.hashlock) throw new Error(`CUSTODY_WITHDRAWAL_COMMITTED_HASHLOCK_MISSING:${withdrawal.id}`);
    if (store.getWithdrawalById(withdrawal.id)?.status === 'failed') return null;
    const updated = store.markWithdrawalSent({
      id: withdrawal.id,
      hashlock: queued.hashlock,
      routeJson: withdrawal.routeJson!,
      updatedAt: Date.now(),
    });
    if (!updated || (updated.status !== 'sent' && updated.status !== 'finalized')) {
      throw new Error(`CUSTODY_WITHDRAWAL_SENT_WRITE_FAILED:${withdrawal.id}`);
    }
    return queued;
  });

const isTerminalSubmissionRejection = (error: unknown): boolean =>
  error instanceof PaymentNotStarted ||
  (error instanceof RuntimeAdapterError && error.code === 'E_BAD_QUERY' && error.retryable !== true);

const recordTerminalSubmissionRejection = (withdrawalId: string, error: unknown): boolean => {
  const current = store.getWithdrawalById(withdrawalId);
  if (!current) throw new Error(`CUSTODY_WITHDRAWAL_DISAPPEARED:${withdrawalId}`);
  const balanceRestored = current.commandSequence === null;
  const withdrawal = store.failWithdrawalById({
    id: withdrawalId,
    error: error instanceof Error ? error.message : String(error),
    updatedAt: Date.now(),
    // A durable command sequence means network I/O may already have happened.
    // Quarantine the reserved funds instead of risking an exact-once violation.
    restoreBalance: balanceRestored,
  });
  if (!withdrawal) throw new Error(`CUSTODY_WITHDRAWAL_DISAPPEARED:${withdrawalId}`);
  return balanceRestored;
};

const scheduleSubmittingResume = (delayMs: number): void => {
  if (stopping || resumeTimer) return;
  resumeTimer = setTimeout(() => {
    resumeTimer = null;
    void resumeSubmittingWithdrawals();
  }, delayMs);
};

const resumeSubmittingWithdrawals = async (): Promise<void> => {
  if (resumeInFlight || stopping) return;
  resumeInFlight = true;
  const run = (async () => {
    try {
      for (const withdrawal of store.listSubmittingWithdrawals()) {
        if (stopping) return;
        try {
          if (!(await submitWithdrawal(withdrawal))) continue;
          repeats.clear(withdrawal.id);
          custodyLog.info('withdrawal.resume_committed', {
            commandId: withdrawal.commandId,
            commandSequence: withdrawal.commandSequence,
            status: 'sent',
          });
        } catch (error) {
          if (stopping) return;
          if (isTerminalSubmissionRejection(error)) {
            repeats.clear(withdrawal.id);
            const balanceRestored = recordTerminalSubmissionRejection(withdrawal.id, error);
            custodyLog.error('withdrawal.resume_rejected', {
              commandId: withdrawal.commandId,
              commandSequence: withdrawal.commandSequence,
              status: 'failed',
              balanceRestored,
              reason: error instanceof Error ? error.message : String(error),
            });
            continue;
          }
          if (error instanceof Error && HELD_BACK.has(error.message)) continue;
          const reason = error instanceof Error ? error.message : String(error);
          const repeated = repeats.next(withdrawal.id, reason);
          // Retry the lane on the next poll. A stale daemon cursor cannot fund any later command.
          if (error instanceof Error && error.message.startsWith('CUSTODY_WITHDRAWAL_COMMAND_SEQUENCE_CONFLICT:')) {
            if (repeated !== null)
              custodyLog.error('withdrawal.sequence_resync_required', {
                commandId: withdrawal.commandId,
                reason,
                repeated,
              });
            break;
          }
          if (repeated !== null)
            custodyLog.warn('withdrawal.resume_pending', {
              commandId: withdrawal.commandId,
              commandSequence: withdrawal.commandSequence,
              status: 'submitting',
              reason,
              repeated,
            });
          // A prepared command owns the lane until we observe its outcome.
          const pending = store.getWithdrawalById(withdrawal.id);
          if (pending?.status === 'submitting' && pending.commandSequence !== null) break;
        }
      }
    } catch (error) {
      custodyLog.error('withdrawal.resume_loop_failed', {
        reason: error instanceof Error ? error.message : String(error),
      });
    } finally {
      resumeInFlight = false;
      activeSubmittingResume = null;
    }
    if (!stopping && store.listSubmittingWithdrawals().length > 0) scheduleSubmittingResume(1_000);
  })();
  activeSubmittingResume = run;
  return run;
};

const demoTimer = bankDemo
  ? setInterval(() => {
      if (store.listSubmittingWithdrawals().length) scheduleSubmittingResume(0);
    }, 1000)
  : null;
if (!simulation) {
  void resumeSubmittingWithdrawals();
  void syncJournal();
  void syncReserveLoop();
}
const syncNative = () => {
  if (stopping) return Promise.resolve();
  const run = bridge.rails.sync().then(
    () => repeats.clear('network'),
    error => {
      if (stopping) return;
      const reason = publicMessage(error);
      const repeated = repeats.next('network', reason);
      if (repeated !== null) custodyLog.error('bridge.network.offline', { reason, repeated });
    },
  ).finally(() => {
    if (activeNativeSync === run) activeNativeSync = null;
  });
  activeNativeSync = run;
  return run;
};
// Funds of an expired quote or a delisted market must come back even when nobody trades.
const sweepTimer = setInterval(() => {
  try {
    const released = bridge.exchange.sweep();
    repeats.clear('sweep');
    if (released) custodyLog.info('exchange.orders_released', { released });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const repeated = repeats.next('sweep', reason);
    if (repeated !== null) custodyLog.error('exchange.sweep_failed', { reason, repeated });
  }
}, 1000);
/** One account may send at most ten changes a second on average, as on the large exchanges. */
const admitMutation = createSessionCreationLimiter({
  windowMs: 10_000,
  perClientLimit: 100,
  globalLimit: 20_000,
  maxTrackedClients: 20_000,
});
const admitReserveProof = createSessionCreationLimiter({
  windowMs: 10_000,
  perClientLimit: 30,
  globalLimit: 600,
  maxTrackedClients: 20_000,
});
const admitQr = createSessionCreationLimiter({
  windowMs: 10_000,
  perClientLimit: 60,
  globalLimit: 600,
  maxTrackedClients: 20_000,
});
/**
 * Anybody may order without a login, and every order is kept, because a late payment still settles it.
 * One address may place as many as it may load QR codes: a crowd behind one Wi-Fi gets through, a script is slowed down.
 */
const admitShopOrder = createSessionCreationLimiter({
  windowMs: 10_000,
  perClientLimit: 60,
  globalLimit: Number.POSITIVE_INFINITY,
  maxTrackedClients: 20_000,
});
const QR_CACHE_LIMIT = 256;
const qrSvgCache = new Map<string, string>();
const inFlightWithdrawals = new Map<string, Promise<void>>();
const networkTimer = config.enabled.length && !simulation ? setInterval(syncNative, 2500) : null;
if (networkTimer) void syncNative();

function replayResult(existing: WithdrawalRecord, token: (typeof XLN_ASSETS)[number]) {
  const withdrawalId = existing.id;
  return json(
    {
      hashlock: existing.hashlock,
      senderAmount: existing.amountMinor.toString(),
      senderAmountDisplay: units(existing.amountMinor, token),
      feeAmount: existing.feeMinor.toString(),
      ok: existing.status !== 'failed',
      withdrawalId,
      status: publicWithdrawalStatus(existing),
      feeAmountDisplay: units(existing.feeMinor, token),
      pending: existing.status === 'submitting',
      error:
        publicWithdrawalStatus(existing) === 'review'
          ? 'TRANSFER_IN_REVIEW'
          : existing.status === 'failed'
            ? 'TRANSFER_FAILED'
            : existing.status === 'submitting'
              ? 'TRANSFER_PENDING'
              : undefined,
    },
    { status: existing.status === 'failed' ? 400 : existing.status === 'submitting' ? 202 : 200 },
  );
}

async function submitOrQuote(req: Request, session: SessionRecord, quoteOnly: boolean) {
  if (simulation) return json({ error: 'XLN_TRANSFERS_DISABLED' }, { status: 409 });
  let releaseWithdrawal: () => void = () => {};
  let withdrawalGate: Promise<void> | null = null;
  let withdrawalId = '';
  try {
    const body = (await req.json()) as {
      targetEntityId?: string;
      tokenId?: number;
      amount?: string;
      clientId?: string;
      maxFee?: string;
    };
    const targetEntityId = String(body.targetEntityId || '')
      .trim()
      .toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(targetEntityId) || targetEntityId === CUSTODY_ENTITY_ID)
      throw new Error('INVALID_XLN_RECIPIENT');
    const token = XLN_ASSETS.find(a => a.tokenId === body.tokenId);
    if (!token) throw new Error('INVALID_XLN_ASSET');
    const tokenId = token.tokenId;
    const amountMinor = atoms(body.amount, token);

    withdrawalId = quoteOnly ? '' : 'wd_' + requestId(session.userId, body.clientId);
    if (withdrawalId) {
      while (true) {
        const active = inFlightWithdrawals.get(withdrawalId);
        if (!active) break;
        await active;
      }
      withdrawalGate = new Promise<void>(resolve => {
        releaseWithdrawal = resolve;
      });
      inFlightWithdrawals.set(withdrawalId, withdrawalGate);
    }
    const replay = () => {
      const existing = withdrawalId ? store.getWithdrawalById(withdrawalId) : null;
      if (!existing) return null;
      if (
        existing.userId !== session.userId ||
        existing.targetEntityId !== targetEntityId ||
        existing.tokenId !== tokenId ||
        existing.requestedAmountMinor !== amountMinor
      )
        throw new Error('TRANSFER_ID_CONFLICT');
      return replayResult(existing, token);
    };
    const prior = replay();
    if (prior) return prior;
    requireWithdrawals(store.db, token);
    const currentBalanceMinor = store.getBalanceAmount(session.userId, tokenId);
    if (currentBalanceMinor < amountMinor) {
      return json({ ok: false, error: 'Insufficient custody balance' }, { status: 400 });
    }

    const routeQuote = await daemon.findRoutes({
      sourceEntityId: CUSTODY_ENTITY_ID,
      targetEntityId,
      tokenId,
      amount: amountMinor.toString(),
    });
    if (!store.getSessionByToken(session.token)) return json({ error: 'LOGIN_REQUIRED' }, { status: 401 });
    const repeated = replay();
    if (repeated) return repeated;
    const selectedRoute = routeQuote.routes.find(
      r =>
        r.path[0] === CUSTODY_ENTITY_ID &&
        r.path.at(-1) === targetEntityId &&
        BigInt(r.recipientAmount) === amountMinor &&
        BigInt(r.totalFee) >= 0n &&
        BigInt(r.senderAmount) === amountMinor + BigInt(r.totalFee),
    );
    if (!selectedRoute) {
      return json(
        { ok: false, error: 'NO_FUNDED_ROUTE' },
        { status: 502 },
      );
    }
    const senderAmountMinor = BigInt(selectedRoute.senderAmount);
    const feeMinor = BigInt(selectedRoute.totalFee);
    if (quoteOnly) {
      const available = store.getBalanceAmount(session.userId, tokenId);
      return json({
        fee: units(feeMinor, token),
        total: units(senderAmountMinor, token),
        available: units(available, token),
        sufficient: available >= senderAmountMinor,
      });
    }
    const maxFee = body.maxFee === '0' ? 0n : atoms(body.maxFee, token);
    if (feeMinor > maxFee) throw new Error('FEE_INCREASED_REVIEW_AGAIN');
    if (store.getBalanceAmount(session.userId, tokenId) < senderAmountMinor) {
      return json(
        {
          ok: false,
          error: `Insufficient custody balance after fees: need ${formatAmount(tokenId, senderAmountMinor)} total`,
        },
        { status: 400 },
      );
    }

    const commandId = `custody:${withdrawalId}`;
    const startedAtMs = Date.now();
    const description = `custody-withdrawal:${withdrawalId} requested:${amountMinor.toString()} fee:${feeMinor.toString()}`;
    const withdrawal = store.reserveWithdrawal({
      id: withdrawalId,
      userId: session.userId,
      tokenId,
      amountMinor: senderAmountMinor,
      requestedAmountMinor: amountMinor,
      feeMinor,
      targetEntityId,
      description,
      routeJson: serializeTaggedJson(selectedRoute.path),
      commandId,
      createdAt: Date.now(),
      startedAtMs,
    });

    try {
      const queued = await submitWithdrawal(withdrawal);
      if (!queued) {
        const replayed = replay();
        if (replayed) return replayed;
        throw new Error('WITHDRAWAL_STATE_MISSING');
      }
      return json(
        {
          ok: true,
          withdrawalId,
          status: store.getWithdrawalById(withdrawalId)?.status ?? 'sent',
          hashlock: queued.hashlock,
          route: queued.route,
          senderAmount: senderAmountMinor.toString(),
          senderAmountDisplay: formatAmount(tokenId, senderAmountMinor),
          feeAmount: feeMinor.toString(),
          feeAmountDisplay: formatAmount(tokenId, feeMinor),
        },
        undefined,
      );
    } catch (error) {
      if (store.getWithdrawalById(withdrawalId)?.status !== 'submitting') {
        const replayed = replay();
        if (replayed) return replayed;
      }
      const terminal = isTerminalSubmissionRejection(error);
      if (terminal) {
        if (!recordTerminalSubmissionRejection(withdrawalId, error)) {
          const replayed = replay();
          if (replayed) return replayed;
        }
      } else {
        scheduleSubmittingResume(1_000);
      }
      return json(
        {
          ok: !terminal,
          pending: !terminal,
          feeAmountDisplay: units(feeMinor, token),
          withdrawalId,
          error: terminal ? 'TRANSFER_FAILED' : 'TRANSFER_PENDING',
        },
        { status: terminal ? 400 : 202 },
      );
    }
  } catch (error) {
    return json({ ok: false, error: publicMessage(error) }, { status: 400 });
  } finally {
    if (withdrawalId && withdrawalGate && inFlightWithdrawals.get(withdrawalId) === withdrawalGate) {
      inFlightWithdrawals.delete(withdrawalId);
    }
    releaseWithdrawal();
  }
}

/** Longer than every link this site makes: a login, an invoice or a deposit address. */
const MAX_QR_LENGTH = 1024;
const ORDINARY_MAX_BODY_BYTES = 16 * 1024;
const RESERVE_PROOF_MAX_BODY_BYTES = 512 * 1024;

async function enforceBodyLimit(req: Request, maxBytes: number): Promise<Request | Response> {
  if (req.method === 'GET' || req.method === 'HEAD') return req;
  const declared = req.headers.get('content-length');
  if (declared !== null) {
    const parsed = Number(declared);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      return json({ ok: false, error: 'PAYLOAD_TOO_LARGE' }, { status: 413 });
    }
  }
  if (!req.body) return req;
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return json({ ok: false, error: 'PAYLOAD_TOO_LARGE' }, { status: 413 });
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new Request(req.url, { method: req.method, headers: req.headers, body });
}

/** An id the server has never issued. The page must stop asking for it. */
const UNKNOWN_IDS = new Set(['INVALID_DELIVERY', 'INVALID_PAYOUT', 'ORDER_NOT_FOUND', 'Order not found']);
const rejected = (error: unknown): Response => {
  const message = publicMessage(error);
  return json({ ok: false, error: message }, { status: UNKNOWN_IDS.has(message) ? 404 : 400 });
};

const server = Bun.serve({
  hostname: HOST,
  port: PORT,
  maxRequestBodySize: RESERVE_PROOF_MAX_BODY_BYTES,
  ...(tlsFiles
    ? {
        tls: {
          key: Bun.file(tlsFiles.key),
          cert: Bun.file(tlsFiles.cert),
        },
      }
    : {}),
  async fetch(req, bunServer) {
    const url = new URL(req.url);
    const pathname = url.pathname;
    const directAddress = bunServer.requestIP(req)?.address ?? '';
    const clientId = resolveCustodySessionClientId(req, directAddress);

    const isReserveDepositPost = req.method === 'POST' && pathname === '/api/reserve-deposit';
    const login = loginService(url, directAddress);
    if (!login) return json({ error: 'BRIDGE_ORIGIN_UNAVAILABLE' }, { status: 403 });

    if (isReserveDepositPost) {
      if (simulation) return json({ ok: false, error: 'XLN_TRANSFERS_DISABLED' }, { status: 409 });
      if (!admitReserveProof(clientId)) return json({ ok: false, error: 'TOO_MANY_REQUESTS' }, { status: 429 });
      if (req.headers.get('cookie')) {
        const unsafe = rejectUnsafeCustodyMutation(req, login.origin);
        if (unsafe) return json({ ok: false, error: unsafe.code }, { status: unsafe.status });
      } else if (req.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
        return json({ ok: false, error: 'CUSTODY_JSON_REQUIRED' }, { status: 415 });
      }
    }

    const bounded = await enforceBodyLimit(
      req,
      isReserveDepositPost ? RESERVE_PROOF_MAX_BODY_BYTES : ORDINARY_MAX_BODY_BYTES,
    );
    if (bounded instanceof Response) return bounded;
    req = bounded;

    const authResponse = await login.handle(req, clientId);
    if (authResponse) return authResponse;

    if (/^\/delivery\/(?:delivery|payout)\.(css|js)$/.test(pathname)) return asset('.' + pathname);
    if (shop && (pathname === '/shop/' || pathname === '/shop'))
      return html(Bun.file(new URL('./shop/index.html', staticDir)));
    if (shop && /^\/shop\/[a-z-]+\.(css|js|svg)$/.test(pathname)) return asset('.' + pathname);
    if (shop && (pathname === '/api/shop' || pathname.startsWith('/api/shop/'))) {
      const available = !simulation && daemon.isConnected() && journalFresh();
      try {
        if (req.method === 'GET' && pathname === '/api/shop') return json(shop.catalog(available));
        if (req.method === 'GET' && pathname === '/api/shop/orders')
          return json(shop.order(url.searchParams.get('id') ?? ''));
        if (req.method === 'POST' && pathname === '/api/shop/checkout') {
          const unsafe = rejectUnsafeCustodyMutation(req, login.origin);
          if (unsafe) return json({ error: unsafe.code }, { status: unsafe.status });
          if (!admitShopOrder(clientId)) {
            const error = 'Too many orders from your network. You were not charged. Wait ten seconds and try again.';
            return json({ error }, { status: 429 });
          }
          if (!available) return json({ error: 'SHOP_OFFLINE' }, { status: 503 });
          return json(shop.checkout(await req.json()));
        }
        return json({ error: 'NOT_FOUND' }, { status: 404 });
      } catch (error) {
        return rejected(error);
      }
    }
    if (pathname === '/') {
      return html(Bun.file(new URL('./index.html', staticDir)));
    }

    if (/^\/[a-z]+(?:-[a-z]+)*\.(js|css)$/.test(pathname)) return asset('.' + pathname);

    if (pathname === '/favicon.ico') {
      return new Response(null, {
        status: 204,
        headers: { 'Cache-Control': 'public, max-age=86400' },
      });
    }

    if (pathname === '/api/qr') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return json({ ok: false, error: 'METHOD_NOT_ALLOWED' }, { status: 405 });
      }
      if (!admitQr(clientId)) return json({ ok: false, error: 'TOO_MANY_REQUESTS' }, { status: 429 });
      const data = String(url.searchParams.get('data') || '').trim();
      if (!data || data.length > MAX_QR_LENGTH) {
        return json({ ok: false, error: 'INVALID_QR_DATA' }, { status: 400 });
      }
      const cached = qrSvgCache.get(data);
      if (cached !== undefined) {
        qrSvgCache.delete(data);
        qrSvgCache.set(data, cached);
        return svg(cached);
      }
      try {
        const markup = await QRCode.toString(data, {
          type: 'svg',
          errorCorrectionLevel: 'M',
          margin: 1,
          width: 320,
          color: {
            dark: '#111827',
            light: '#ffffff',
          },
        });
        if (qrSvgCache.size >= QR_CACHE_LIMIT) {
          const oldest = qrSvgCache.keys().next().value;
          if (oldest !== undefined) qrSvgCache.delete(oldest);
        }
        qrSvgCache.set(data, markup);
        return svg(markup);
      } catch (error) {
        return rejected(error);
      }
    }

    if (req.method === 'GET' && pathname === '/api/health') {
      const reserveCursor = simulation ? null : reserveCursorHeight(store);
      const finalizedJHeight = simulation ? null : (lastObservedAnchor?.height ?? null);
      const reserveAheadOfFinalized =
        !simulation && reserveCursor !== null && finalizedJHeight !== null && reserveCursor > finalizedJHeight;
      const localOperator = isLocalOperatorRequest(req, directAddress);
      return json({
        // The page also answers while the exchange takes no new work, so an answer alone proves nothing.
        ok: simulation || (journalFresh() && lastSyncError === null && lastReserveSyncError === null && !reserveAheadOfFinalized),
        mode: config.mode,
        ...(localOperator ? { waiting: bridge.rails.waiting() } : {}),
        custody: {
          entityId: CUSTODY_ENTITY_ID,
          connected: daemon.isConnected(),
          lastSyncOkAt: lastSyncOkAt || null,
          stopped: simulation ? null : localOperator ? journal.stopped : (journal.stopped ? 'JOURNAL_STOPPED' : null),
          reserveCursorHeight: reserveCursor,
          reserveCutoverHeight: simulation ? null : reserveCutoverHeight(store),
          lastFinalizedJHeight: finalizedJHeight,
          chainId: simulation ? null : (lastObservedAnchor?.chainId ?? null),
          depository: simulation ? null : (lastObservedAnchor?.depository ?? null),
          lastReserveSyncOkAt: simulation ? null : lastReserveSyncOkAt,
          lastReserveSyncError: simulation ? null : localOperator ? lastReserveSyncError : (lastReserveSyncError ? 'RESERVE_SYNC_UNAVAILABLE' : null),
          reserveAheadOfFinalized,
        },
      });
    }
    if (req.method === 'GET' && pathname === '/api/markets') return json({ ...bridge.catalog(), shop: shop !== null });
    if (req.method === 'GET' && pathname === '/api/book') {
      try {
        return json(bridge.exchange.book(url.searchParams.get('market') ?? ''));
      } catch (error) {
        return rejected(error);
      }
    }

    if (isReserveDepositPost) {
      try {
        const payload: unknown = await req.json();
        const resolveObs = async (payer?: string) => {
          const obs = await daemon.getReserveObserver(CUSTODY_ENTITY_ID, payer, hubIdsArg);
          if (!hasValidFinalizedAnchor(obs.observerState)) {
            throw new RuntimeAdapterError('E_INTERNAL', 'CUSTODY_RESERVE_ANCHOR_NOT_READY', true);
          }
          bindReserveObserverDomain(store, obs.observerState);
          observeFinalizedJHeight(obs);
          const pin = ensureReserveCutoverHeight(store, obs.observerState.lastFinalizedJHeight);
          if (pin.pinnedNow) {
            custodyLog.info('reserve.cutover_pinned', {
              cutoverHeight: pin.cutoverHeight,
              source: 'reserve-deposit',
            });
          }
          return applyHubAllowlist(obs);
        };
        if (
          payload !== null &&
          typeof payload === 'object' &&
          !Array.isArray(payload) &&
          Object.hasOwn(payload, 'eventKey')
        ) {
          const rec = payload as Record<string, unknown>;
          const eventKey = typeof rec['eventKey'] === 'string' ? rec['eventKey'] : '';
          const tag = rec['tag'] as { description?: unknown; hanko?: unknown } | undefined;
          if (
            !eventKey ||
            !tag ||
            typeof tag !== 'object' ||
            typeof tag.description !== 'string' ||
            typeof tag.hanko !== 'string'
          ) {
            throw new Error('CUSTODY_RESERVE_PAYLOAD_INVALID');
          }
          const recordedRow = store.db
            .query<{ payer: string | null }, [string]>(
              "SELECT json_extract(reserve_transfer, '$.payer') AS payer FROM deposits WHERE event_key = ? AND reserve_transfer IS NOT NULL",
            )
            .get(eventKey);
          const recordedPayer =
            typeof recordedRow?.payer === 'string' && /^0x[0-9a-fA-F]{64}$/.test(recordedRow.payer)
              ? recordedRow.payer.toLowerCase()
              : undefined;
          const obs = await resolveObs(recordedPayer);
          await attributeRecordedReservePayment(store, obs, eventKey, {
            description: tag.description,
            hanko: tag.hanko,
          });
          store.claimTaggedPendingDeposits();
          store.creditWaitingDeposits();
          const row = store.db
            .query<{ user_id: string | null; credited: number; rail: string | null }, [string]>(
              `SELECT user_id, credited, json_extract(reserve_transfer, '$.kind') AS rail
               FROM deposits WHERE event_key = ?`,
            )
            .get(eventKey);
          if (!row || (row.rail !== 'r2r' && row.rail !== 'r2c')) {
            throw new Error('CUSTODY_RESERVE_NOT_RECORDED');
          }
          const credited = row.credited === 1;
          const status = credited ? 'credited' : row.user_id !== null ? 'held' : 'pending';
          return json({ ok: true, eventKey, rail: row.rail, status, userId: row.user_id, credited });
        }
        const result = await ingestReservePayment(store, resolveObs, payload);
        return json(result);
      } catch (error) {
        const status = error instanceof RuntimeAdapterError && error.retryable ? 503 : 400;
        return json({ ok: false, error: publicMessage(error) }, { status });
      }
    }

    const session = login.session(req);
    if (req.method === 'GET' && pathname === '/api/session' && !session)
      return json(login.replaced(req) ? { replaced: true } : null);
    if (!session || !store.runtimeId(session.userId)) return json({ error: 'LOGIN_REQUIRED' }, { status: 401 });
    if (req.method === 'GET' && (pathname === '/api/me' || pathname === '/api/session'))
      return json(buildDashboardPayload(session));
    if (req.method === 'GET' && pathname === '/api/incoming') {
      bunServer.timeout(req, INCOMING_IDLE_SECONDS);
      return incomingStream(req, store, session, incomingShutdown.signal);
    }
    if (req.method === 'GET' && pathname === '/api/payout' && payouts) {
      try {
        return json(payouts.status(session.userId, url.searchParams.get('id')));
      } catch (error) {
        return rejected(error);
      }
    }
    if (req.method === 'GET' && pathname === '/api/delivery' && !simulation) {
      try {
        return json(delivery.status(session, url.searchParams.get('id')));
      } catch (error) {
        return rejected(error);
      }
    }
    if (req.method !== 'POST') return json({ error: 'NOT_FOUND' }, { status: 404 });
    const unsafeMutation = rejectUnsafeCustodyMutation(req, login.origin);
    if (unsafeMutation) return json({ ok: false, error: unsafeMutation.code }, { status: unsafeMutation.status });
    if (!admitMutation(session.userId)) return json({ ok: false, error: 'TOO_MANY_REQUESTS' }, { status: 429 });

    if (!simulation && journal.stopped && pathname !== '/api/cancel')
      return json({ ok: false, error: JOURNAL_STOPPED }, { status: 503 });

    if (pathname === '/api/withdraw' || pathname === '/api/withdraw/quote')
      return submitOrQuote(req, session, pathname === '/api/withdraw/quote');

    try {
      if (payouts && (pathname === '/api/payout' || pathname === '/api/payout/quote')) {
        const input = await req.json();
        if (pathname === '/api/payout/quote') return json(await payouts.quote(session.userId, input));
        const result = payouts.confirm(session.userId, input?.id);
        if (result.status === 'reserved' && networkTimer) void syncNative();
        return json(result);
      }
      if (!simulation && (pathname === '/api/delivery/quote' || pathname === '/api/delivery')) {
        const input = await req.json();
        if (pathname === '/api/delivery/quote') return json(await delivery.quote(session, input));
        const result = delivery.confirm(session, input?.id);
        if (result.status === 'submitting') scheduleSubmittingResume(0);
        return json(result);
      }
      return json(await bridge.post(pathname, session.userId, req));
    } catch (error) {
      return rejected(error);
    }
  },
});

const incomingShutdown = new AbortController();

const shutdown = async (): Promise<void> => {
  stopping = true;
  incomingShutdown.abort();
  const stopped = server.stop(false);
  if (syncTimer) clearTimeout(syncTimer);
  if (reserveSyncTimer) clearTimeout(reserveSyncTimer);
  if (resumeTimer) clearTimeout(resumeTimer);
  if (networkTimer) clearInterval(networkTimer);
  clearInterval(sweepTimer);
  if (demoTimer) clearInterval(demoTimer);
  await stopped;
  await Promise.allSettled([
    activePaymentSubmission,
    activeSyncJournal,
    activeReserveSync,
    activeSubmittingResume,
    activeNativeSync,
  ]);
  await daemon.close();
  store.close();
  ledgerLock.close();
};

const managedParentPid = process.env['XLN_MANAGED_PARENT_PID'];
const stopParentWatch = managedParentPid
  ? startParentLivenessWatch(
      'custody-service',
      managedParentPid,
      () => {
        process.kill(process.pid, 'SIGTERM');
      },
      250,
    )
  : () => {};

const shutdownFromSignal = (): void => {
  if (stopping) return;
  armShutdownDeadline('custody-service');
  stopParentWatch();
  void shutdown().finally(() => process.exit(0));
};
process.on('SIGINT', shutdownFromSignal);
process.on('SIGTERM', shutdownFromSignal);

console.log(`[custody] listening on ${tlsFiles ? 'https' : 'http'}://${HOST}:${PORT}`);
console.log('[custody] bridge mode', config.mode);
