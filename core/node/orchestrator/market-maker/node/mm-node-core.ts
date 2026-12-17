#!/usr/bin/env bun

import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { keccak256, toUtf8Bytes } from 'ethers';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../../account/crypto';
import { canonicalEntitySeed, importEntity } from '../../../../runtime/registration/entity-creation';
import {
  buildDefaultEntitySwapPairs,
  getSwapPairOrientation,
  getSwapPairPolicyByBaseQuote,
  getTokenInfo,
  hasSwapPairPolicyForDimensions,
  isLiquidSwapToken,
  type EntitySwapPairConfig,
} from '../../../../account/utils';
import { deriveAccountWatchSeed } from '../../../../protocol/identity/account-watch-seed';
import { deriveSwapNetAuthorization } from '../../../../account/swap/swap-net-authorization';
import {
  canonicalAccountRoleEvidence,
  defaultAccountDisputeConfigForRoleEvidence,
  type AccountRoleEvidence,
} from '../../../../account/config/dispute-config';
import { LIMITS } from '../../../../config/constants';
import { hasCliFlag, readCliOption } from '../../../../config/cli';
import { deriveSameOrderbookPriceBandBounds } from '../../../../books/swap/price-band';
import { readBooleanEnv, readPositiveIntegerEnv } from '../../../../config/environment';
import { resolveCrossJurisdictionRuntimeTopology } from '../../../../extensions/cross-j/boundary';
import {
  deriveCanonicalCrossJurisdictionBookOwnerForLegs,
  deriveCanonicalCrossJurisdictionMarketForLegs,
  isCrossJurisdictionTerminalStatus,
  withCanonicalCrossJurisdictionRouteHash,
} from '../../../../extensions/cross-j/index';
import { crossJurisdictionBookOwnerRef } from '../../../../extensions/cross-j/orderbook';
import { createStructuredLogger } from '../../../../support/logger';
import type { JAdapter } from '../../../../jurisdiction/adapter/types';
import { attachManagedJurisdiction } from '../../mesh/attach-jurisdiction';
import {
  getLiveJAdapter,
  getLiveJAdapterEntries,
} from '../../../../runtime/j-submit/live-jadapters';
import { getTokenUsdMicros } from '../../../../jurisdiction/machine/config/usd-reference-rate';
import { asTokenId } from '../../../../protocol/units';
import { getJurisdictionIdentityRef } from '../../../../jurisdiction/machine/jurisdiction-runtime';
import { getJurisdictionStackId } from '../../../../jurisdiction/machine/jurisdiction-stack';
import { type DirectWebSocket } from '../../../network/p2p/direct-runtime-bun';
import { normalizeRuntimeId } from '../../../network/p2p/auth/runtime-id';
import {
  baseAmountAtPrice,
  baseAmountAtPriceCeil,
  computePriceTicksForBaseQuote,
  getSwapExactQuoteLotMultipleAtPriceForDimensions,
  getSwapLotScale,
  MAX_ORDERBOOK_QTY_LOTS,
  ORDERBOOK_PRICE_SCALE,
  quoteAmountAtPrice,
} from '../../../../books/swap';
import { hasCrossJurisdictionBookOrder } from '../../../../books/swap/cross-j';
import { compareStableText, safeStringify } from '../../../../protocol/serialization';
import { registerRuntimeAdapterAuthSeed } from '../../../api/runtime-adapter/security/auth';
import { type RuntimeAdapterSocket } from '../../../api/runtime-adapter/session/context';
import { enqueueRuntimeInput, getP2P } from '../../../../runtime';
import { withRuntimeCommittedRead } from '../../../../runtime/frame/lifecycle/writer-lock';
import { hasCertifiedCurrentProfileWitness } from '../../../../runtime/frame/dispatch';
import type { AccountReplica, SwapOffer } from '../../../../types/account';
import type { CrossJurisdictionSwapRoute } from '../../../../types/cross-jurisdiction';
import type { EntityInput } from '../../../../entity/types';
import type { RuntimeReplica } from '../../../../runtime/types';
import { hasLocalSignerForEntitySigner } from '../../../../runtime/loop/loop-identity';
import { readInheritedChildSecrets, resolveChildSecret } from '../../../../support/process/child-secrets';
import {
  BOOTSTRAP_POLL_MS,
  buildMarketMakerConsensusConfig,
  collectQueuedSwapOfferIds,
  deriveMarketMakerEntityId,
  getAccountReplica,
  getBootstrapCreditAmount,
  getCreditGrantedByEntity,
  getEntityReplicaById,
  hasCommittedAccountState,
  hasPairMutualCredit,
  hasQueuedExtendCredit,
  hasQueuedOpenAccount,
  isAccountWriteLaneIdle,
  planMarketMakerIdentityLabels,
  type MarketMakerIdentityLabelPlan,
  settleRuntimeFor,
  sleep,
  waitUntil,
  type MarketMakerEntityJurisdictionConfig,
} from '../../mesh/mesh-common';
import {
  jurisdictionTokenIds,
  requireJurisdictionBlockTimeMs,
  resolveMeshJurisdictionConfig,
  resolveSecondaryJurisdictions,
  type ResolvedMeshJurisdictionConfig,
} from '../../mesh/mesh-jurisdictions';
import { runtimeBacklogBlocksMarketMakerQuotes } from './mm-bootstrap-progress';
import { parseConfiguredPeerIdentities, type ConfiguredPeerIdentity } from '../../mesh/hub-mesh-peers';

type Args = {
  name: string;
  localGrowth: boolean;
  seed: string;
  signerLabel: string;
  relayUrl: string;
  apiHost: string;
  apiPort: number;
  directWsUrl: string;
  rpcUrl: string;
  rpc2Url: string;
  rpcUrls: Record<number, string>;
  hubIdentities: ConfiguredPeerIdentity[];
  dbPath: string;
};

export type MarketMakerServerSocket = DirectWebSocket & RuntimeAdapterSocket & { data?: { type?: string } };

export type MarketMakerHubProfile = {
  name: string;
  hubName?: string;
  entityId: string;
  signerId?: string;
  runtimeId?: string;
  jurisdictionName?: string;
  chainId?: number;
  depositoryAddress?: string;
  jurisdictionRef: string;
  roleEvidence: AccountRoleEvidence;
};

export type MarketMakerOfferSpec = {
  offerId: string;
  pairId: string;
  hubEntityId: string;
  giveTokenId: number;
  giveAmount: bigint;
  wantTokenId: number;
  wantAmount: bigint;
  priceTicks: bigint;
  crossJurisdiction?: CrossJurisdictionSwapRoute;
};

export type MarketMakerConnectivityBudget = {
  remainingTxs: number;
};

export type MarketMakerEntityContext = {
  maker?: 1 | 2 | 3;
  entityId: string;
  signerId: string;
  jurisdictionName: string;
  chainId: number;
  depositoryAddress?: string;
  jurisdictionRef: string;
  roleEvidence: AccountRoleEvidence;
  /** One bilateral Account owns one full 10x2 ladder for this pair index. */
  samePairIndex: number;
};

export type MarketMakerTokenIdsByContext = ReadonlyMap<string, number[]>;

export type CrossQuoteJob = {
  sourceContext: MarketMakerEntityContext;
  targetContext: MarketMakerEntityContext;
  sourceHubs: MarketMakerHubProfile[];
  targetHubs: MarketMakerHubProfile[];
  sourceTokenIds: number[];
  targetTokenIds: number[];
  jurisdictionCount: number;
};

export type SameQuoteJob = {
  context: MarketMakerEntityContext;
  hub: MarketMakerHubProfile;
  tokenIds: number[];
};

export type MarketMakerAccountBlocker = {
  entityId: string;
  counterpartyEntityId: string;
  reason: 'missing-account' | 'inactive-account' | 'height-zero' | 'pending-frame' | 'mempool';
  status: string | null;
  currentHeight: number | null;
  pendingFrame: boolean;
  pendingFrameHeight: number | null;
  mempoolLength: number;
  swapOffers: number;
};

export type MarketMakerCrossRouteBlocker = {
  role: 'source-mm-hub' | 'target-mm-hub';
  entityId: string;
  counterpartyEntityId: string;
  reason: 'missing-account' | 'inactive-account' | 'height-zero' | 'pending-frame' | 'mempool';
  status: string | null;
  currentHeight: number | null;
  pendingFrame: boolean;
  pendingFrameHeight: number | null;
  mempoolLength: number;
  swapOffers: number;
};

type MarketMakerCrossRouteHealth = {
  sourceJurisdiction: string;
  targetJurisdiction: string;
  sourceMmEntityId: string;
  targetMmEntityId: string;
  sourceHubEntityId: string;
  targetHubEntityId: string;
  offers: number;
  ready: boolean;
  depthReady: boolean;
  blockers: MarketMakerCrossRouteBlocker[];
  pairs: Array<{
    pairId: string;
    offers: number;
    ready: boolean;
    depthReady: boolean;
    expectedOffers: number;
    expectedBidOffers: number;
    expectedAskOffers: number;
    sourceTokenIds: number[];
    targetTokenIds: number[];
  }>;
};

export type MarketMakerHealth = {
  enabled: boolean;
  ok: boolean;
  entityId: string | null;
  p2p?: {
    directPeers: Array<{ runtimeId: string; endpoint: string; open: boolean }>;
  };
  connectivity?: Array<{
    hubEntityId: string;
    accountReady: boolean;
    status: string | null;
    currentHeight: number | null;
    mempoolLength: number;
    pendingFrame: boolean;
    swapOffers: number;
    tokens: Array<{
      tokenId: number;
      mmGranted: string;
      hubGranted: string;
      mmOutCapacity: string;
      hubOutCapacity: string;
      mutualReady: boolean;
    }>;
  }>;
  expectedOffersPerHub: number;
  expectedOffersPerPair: number;
  hubs: Array<{
    hubEntityId: string;
    offers: number;
    ready: boolean;
    depthReady: boolean;
    blockers: MarketMakerAccountBlocker[];
    pairs: Array<{ pairId: string; offers: number; ready: boolean; depthReady: boolean; expectedOffers: number }>;
  }>;
  cross: {
    applicable: boolean;
    ok: boolean;
    expectedRoutes: number;
    expectedOffersPerRoute: number;
    expectedOffersPerPair: number;
    routeCount?: number;
    routes: MarketMakerCrossRouteHealth[];
  };
};

// Positive operator limits are decoded strictly: a value such as `30s` used to
// become NaN and run setInterval as a tight loop. Floors stay as before.
export const MARKET_MAKER_QUOTE_LOOP_MS = Math.max(1000, readPositiveIntegerEnv('MARKET_MAKER_QUOTE_LOOP_MS', 30_000));
export const MARKET_MAKER_STEADY_QUOTES_ENABLED = readBooleanEnv(
  'MARKET_MAKER_STEADY_QUOTES_ENABLED',
  true,
);
export const MARKET_MAKER_HEALTH_REFRESH_MS = Math.max(
  250,
  readPositiveIntegerEnv('MARKET_MAKER_HEALTH_REFRESH_MS', 1_000),
);
export const MARKET_MAKER_BOOTSTRAP_LOOP_MS = readPositiveIntegerEnv('MARKET_MAKER_BOOTSTRAP_LOOP_MS', 1);
export const MARKET_MAKER_BOOTSTRAP_START_DELAY_MS = Math.max(
  0,
  Number(process.env['MARKET_MAKER_BOOTSTRAP_START_DELAY_MS'] || '0'),
);
export const MARKET_MAKER_RUNTIME_TICK_DELAY_MS = Math.max(
  0,
  Number(process.env['MARKET_MAKER_RUNTIME_TICK_DELAY_MS'] || '0'),
);
export const MARKET_MAKER_MAX_ENTITY_INPUTS_PER_RUNTIME_FRAME = Math.max(
  0,
  Number(process.env['MARKET_MAKER_MAX_ENTITY_INPUTS_PER_RUNTIME_FRAME'] || '0'),
);
export const MARKET_MAKER_MAX_ENTITY_TXS_PER_RUNTIME_FRAME = Math.max(
  0,
  Number(process.env['MARKET_MAKER_MAX_ENTITY_TXS_PER_RUNTIME_FRAME'] || '0'),
);
const MARKET_MAKER_API_YIELD_MS = readPositiveIntegerEnv('MARKET_MAKER_API_YIELD_MS', 5);
export const MARKET_MAKER_OFFERS_PER_ACCOUNT_PER_TICK = Math.max(
  2,
  readPositiveIntegerEnv('MARKET_MAKER_OFFERS_PER_ACCOUNT_PER_TICK', 5),
);
export const MARKET_MAKER_MAX_NEW_OFFERS_PER_TICK = Math.max(
  4,
  readPositiveIntegerEnv('MARKET_MAKER_MAX_NEW_OFFERS_PER_TICK', LIMITS.MAX_MARKET_MAKER_NEW_OFFERS_PER_TICK),
);
// Steady quote maintenance is paced. Bootstrap is intentionally not: it plans
// all books first and commits one same-J batch followed by one cross-J batch.
// Account consensus supplies the only proposal lane and ACK backpressure.
// Bootstrap submits each cross-J quote exactly once. Account consensus owns
// proposal/ACK retry; regenerating EntityTxs on a wall-clock TTL creates a
// second authority path, inflates WAL, and races an already pending frame.
export const MARKET_MAKER_STEADY_CROSS_ROUTE_JOBS_PER_TICK = readPositiveIntegerEnv(
  'MARKET_MAKER_STEADY_CROSS_ROUTE_JOBS_PER_TICK',
  LIMITS.MAX_MARKET_MAKER_CROSS_ROUTE_JOBS_PER_TICK,
);
export const MARKET_MAKER_CONNECTIVITY_MAX_TXS_PER_TICK = readPositiveIntegerEnv(
  'MARKET_MAKER_CONNECTIVITY_MAX_TXS_PER_TICK',
  LIMITS.MAX_MARKET_MAKER_CONNECTIVITY_TXS_PER_TICK,
);
export const MARKET_MAKER_BOOTSTRAP_CONNECTIVITY_MAX_TXS_PER_TICK = readPositiveIntegerEnv(
  'MARKET_MAKER_BOOTSTRAP_CONNECTIVITY_MAX_TXS_PER_TICK',
  LIMITS.MAX_MARKET_MAKER_CONNECTIVITY_TXS_PER_TICK,
);
// One canonical visible ladder for every market. A production shell override
// previously reduced cross-J to three levels while same-J exposed ten, so
// health was green although users saw a materially thinner cross-J book.
export const MARKET_MAKER_LEVELS_PER_SIDE = 10;
const MARKET_MAKER_CROSS_MAX_TOKEN_PAIRS_PER_ROUTE = Math.min(
  1000,
  readPositiveIntegerEnv('MARKET_MAKER_CROSS_MAX_TOKEN_PAIRS_PER_ROUTE', 1000),
);
export const MARKET_MAKER_BOOTSTRAP_EVENTS_JSONL = String(
  process.env['XLN_MARKET_MAKER_BOOTSTRAP_EVENTS_JSONL'] || '',
).trim();
export const MARKET_MAKER_BOOTSTRAP_LOG_BACKLOG = process.env['XLN_MARKET_MAKER_BOOTSTRAP_LOG_BACKLOG'] === '1';

export const emitMarketMakerBootstrapDebugEvent = (event: string, fields: Record<string, unknown> = {}): void => {
  if (!MARKET_MAKER_BOOTSTRAP_EVENTS_JSONL) return;
  const record = {
    schema: 'xln-market-maker-bootstrap-debug-event-v1',
    at: new Date().toISOString(),
    event,
    ...fields,
  };
  try {
    mkdirSync(dirname(MARKET_MAKER_BOOTSTRAP_EVENTS_JSONL), { recursive: true });
    appendFileSync(MARKET_MAKER_BOOTSTRAP_EVENTS_JSONL, `${safeStringify(record)}\n`);
  } catch (error) {
    console.error(
      `[MESH-MM] BOOTSTRAP_DEBUG_EVENT_WRITE_FAILED path=${MARKET_MAKER_BOOTSTRAP_EVENTS_JSONL} ` +
        `error=${error instanceof Error ? error.message : String(error)}`,
    );
  }
};
const MARKET_MAKER_CROSS_EXPIRY_MS = Math.max(
  60_000,
  readPositiveIntegerEnv('MARKET_MAKER_CROSS_EXPIRY_MS', 24 * 60 * 60 * 1000),
);
export const yieldMarketMakerApi = async (): Promise<void> => {
  await new Promise<void>(resolve => setTimeout(resolve, MARKET_MAKER_API_YIELD_MS));
};
const DEFAULT_AMOUNT_SCALE = 10n ** 18n;
const scaleDefaultAmountForToken = (tokenId: number, amountAt18Decimals: bigint): bigint => {
  const tokenUnit = 10n ** BigInt(getTokenInfo(tokenId).decimals);
  const numerator = amountAt18Decimals * tokenUnit;
  if (numerator % DEFAULT_AMOUNT_SCALE !== 0n) {
    throw new Error(`MARKET_MAKER_TOKEN_SCALE_INEXACT:token=${tokenId}:amount=${amountAt18Decimals}`);
  }
  return numerator / DEFAULT_AMOUNT_SCALE;
};
const minimumTradeAmount = (tokenId: number): bigint => 10n * 10n ** BigInt(getTokenInfo(tokenId).decimals);
const orderbookMaxBaseAmount = (baseTokenId: number): bigint => MAX_ORDERBOOK_QTY_LOTS * getSwapLotScale(baseTokenId);
// All resting offers on one bilateral account share the same collateral limit.
// Size the complete default ladder, not each quote independently, so same-chain
// plus cross-j depth fits $1M credit even on the five-token jurisdiction.
const MARKET_MAKER_SIZE_UNIT = 85n * 10n ** 15n;
const MARKET_MAKER_STABLE_SIZE_UNIT = 85n * 10n ** 18n;
const MARKET_MAKER_LEVEL_OFFSETS_BPS = [2, 4, 6, 8, 10, 12, 15, 20, 25, 32, 40, 50, 65, 80, 100] as const;
const MARKET_MAKER_LEVEL_BASE_SIZES = [
  120n * MARKET_MAKER_SIZE_UNIT,
  140n * MARKET_MAKER_SIZE_UNIT,
  160n * MARKET_MAKER_SIZE_UNIT,
  180n * MARKET_MAKER_SIZE_UNIT,
  210n * MARKET_MAKER_SIZE_UNIT,
  240n * MARKET_MAKER_SIZE_UNIT,
  270n * MARKET_MAKER_SIZE_UNIT,
  300n * MARKET_MAKER_SIZE_UNIT,
  330n * MARKET_MAKER_SIZE_UNIT,
  360n * MARKET_MAKER_SIZE_UNIT,
  370n * MARKET_MAKER_SIZE_UNIT,
  380n * MARKET_MAKER_SIZE_UNIT,
  385n * MARKET_MAKER_SIZE_UNIT,
  390n * MARKET_MAKER_SIZE_UNIT,
  395n * MARKET_MAKER_SIZE_UNIT,
] as const;
const MARKET_MAKER_STABLE_LEVEL_OFFSETS_BPS = [1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 24, 28, 36, 48] as const;
const MARKET_MAKER_STABLE_LEVEL_BASE_SIZES = [
  120n * MARKET_MAKER_STABLE_SIZE_UNIT,
  140n * MARKET_MAKER_STABLE_SIZE_UNIT,
  180n * MARKET_MAKER_STABLE_SIZE_UNIT,
  210n * MARKET_MAKER_STABLE_SIZE_UNIT,
  240n * MARKET_MAKER_STABLE_SIZE_UNIT,
  300n * MARKET_MAKER_STABLE_SIZE_UNIT,
  360n * MARKET_MAKER_STABLE_SIZE_UNIT,
  420n * MARKET_MAKER_STABLE_SIZE_UNIT,
  480n * MARKET_MAKER_STABLE_SIZE_UNIT,
  560n * MARKET_MAKER_STABLE_SIZE_UNIT,
  640n * MARKET_MAKER_STABLE_SIZE_UNIT,
  720n * MARKET_MAKER_STABLE_SIZE_UNIT,
  800n * MARKET_MAKER_STABLE_SIZE_UNIT,
  900n * MARKET_MAKER_STABLE_SIZE_UNIT,
  1_000n * MARKET_MAKER_STABLE_SIZE_UNIT,
] as const;
const argsRaw = process.argv.slice(2);

const getArg = (name: string, defaultValue = ''): string =>
  readCliOption(argsRaw, name, defaultValue);

const readRpcUrls = (): Record<number, string> => {
  const urls: Record<number, string> = {};
  for (let index = 1; index <= 8; index += 1) {
    const flag = index === 1 ? '--rpc-url' : `--rpc${index}-url`;
    const envName = index === 1 ? 'ANVIL_RPC' : `ANVIL_RPC${index}`;
    const defaultRpcUrl =
      index === 1
        ? process.env['ANVIL_RPC'] || ''
        : process.env[envName] || '';
    urls[index] = getArg(
      flag,
      index === 2 ? process.env['ANVIL_RPC2'] || process.env['RPC_TRON'] || defaultRpcUrl : defaultRpcUrl,
    );
  }
  return urls;
};

const parseArgs = (): Args => {
  const apiPort = Number(getArg('--api-port', '0'));
  if (!Number.isFinite(apiPort) || apiPort <= 0) {
    throw new Error(`Invalid --api-port: ${String(apiPort)}`);
  }
  const rpcUrls = readRpcUrls();
  const childSecrets = readInheritedChildSecrets();
  const radapterAuthSeed = resolveChildSecret(
    childSecrets,
    'radapterAuthSeed',
    process.env['XLN_RADAPTER_AUTH_SEED'] || '',
  );
  if (radapterAuthSeed) {
    registerRuntimeAdapterAuthSeed(radapterAuthSeed);
    delete process.env['XLN_RADAPTER_AUTH_SEED'];
  }
  const seed = resolveChildSecret(childSecrets, 'runtimeSeed', getArg('--seed', process.env['XLN_RUNTIME_SEED'] || ''));
  if (!seed) throw new Error('Market-maker seed is required via inherited secret FD, --seed, or XLN_RUNTIME_SEED');
  const hubIdentities = parseConfiguredPeerIdentities(getArg('--hub-identities-json', '[]'), 'HUB_IDENTITIES');
  if (hubIdentities.length === 0) throw new Error('HUB_IDENTITIES_MISSING');
  return {
    name: getArg('--name', 'MM'),
    localGrowth: hasCliFlag(process.argv.slice(2), '--local-growth'),
    seed,
    signerLabel: getArg('--signer-label', 'mm-1'),
    relayUrl: getArg('--relay-url', 'ws://127.0.0.1:20002/relay'),
    apiHost: getArg('--api-host', '127.0.0.1'),
    apiPort,
    directWsUrl: getArg('--direct-ws-url', ''),
    rpcUrl: rpcUrls[1] || '',
    rpc2Url: rpcUrls[2] || '',
    rpcUrls,
    hubIdentities,
    dbPath: getArg('--db-path', ''),
  };
};

const defaultArgsForImport = (): Args => ({
  name: 'MM',
  localGrowth: false,
  seed: '',
  signerLabel: 'mm-1',
  relayUrl: 'ws://127.0.0.1:20002/relay',
  apiHost: '127.0.0.1',
  apiPort: 0,
  directWsUrl: '',
  rpcUrl: '',
  rpc2Url: '',
  rpcUrls: {},
  hubIdentities: [],
  dbPath: '',
});

// This module is imported by the tiny executable facade, so `import.meta.main`
// is false here even when the market-maker process itself is the entry point.
// Keep import-time defaults inert for unit tests, then activate real arguments
// synchronously at the start of runMarketMakerNode before any key is derived.
export const resolvedArgs = defaultArgsForImport();
export let apiUrl = `http://${resolvedArgs.apiHost}:${resolvedArgs.apiPort}`;
export let directWsUrl = '';
export let nodeLog = createStructuredLogger('mesh.marketMaker', { name: resolvedArgs.name });

export const activateMarketMakerProcessArgs = (): void => {
  const parsed = parseArgs();
  Object.assign(resolvedArgs, parsed);
  apiUrl = `http://${parsed.apiHost}:${parsed.apiPort}`;
  directWsUrl = String(parsed.directWsUrl || '').trim();
  if (!directWsUrl) throw new Error('[MESH-MM] Missing required --direct-ws-url');
  nodeLog = createStructuredLogger('mesh.marketMaker', { name: parsed.name });
};

export const resolveLocalApiUrl = (value: string): string => {
  const raw = String(value || '').trim();
  if (!raw.startsWith('/')) return raw;
  const match = raw.match(/^\/(?:api\/)?rpc([2-8])?(?:\?.*)?$/);
  if (match) {
    const index = match[1] ? Number(match[1]) : 1;
    const rpc = String(resolvedArgs.rpcUrls[index] || '').trim();
    if (rpc) return rpc;
  }
  return new URL(raw, apiUrl).toString();
};
export const JSON_HEADERS = { 'Content-Type': 'application/json' } as const;

export const buildLocalMarketMakerSignerLabels = (): string[] => {
  const primary = resolveJurisdictionConfig(resolvedArgs.rpcUrl);
  const jurisdictions = [primary, ...resolveSecondaryJurisdictions(primary.rpc)];
  // Pair shards own independent signer EOAs. Register the same identity plan
  // before WAL replay as live bootstrap, including every secondary jurisdiction.
  return jurisdictions.flatMap((jurisdiction, index) => {
    const label = index === 0
      ? resolvedArgs.signerLabel
      : `${resolvedArgs.signerLabel}:${jurisdiction.name.trim()}`;
    return planMarketMakerIdentityLabels(label, resolvedArgs.name, jurisdictionTokenIds(jurisdiction), resolvedArgs.localGrowth)
      .map(plan => plan.signerLabel);
  });
};

export const configureMarketMakerRuntimeLogging = (env: RuntimeReplica): void => {
  if (readBooleanEnv('XLN_MARKET_MAKER_VERBOSE_RUNTIME_LOGS', false)) return;
  env.quietRuntimeLogs = true;
};

export const resolveJurisdictionConfig = (rpcUrlOverride: string): ResolvedMeshJurisdictionConfig =>
  resolveMeshJurisdictionConfig(rpcUrlOverride);

export const resolveImportedJurisdictionRpc = (jurisdiction: ResolvedMeshJurisdictionConfig): string =>
  resolveLocalApiUrl(jurisdiction.rpc);

const toEntityJurisdictionConfig = (jurisdiction: ResolvedMeshJurisdictionConfig): MarketMakerEntityJurisdictionConfig => ({
  name: jurisdiction.name,
  address: resolveImportedJurisdictionRpc(jurisdiction),
  entityRegistryAddress: jurisdiction.contracts.entityRegistry,
  depositoryAddress: jurisdiction.contracts.depository,
  chainId: jurisdiction.chainId,
  blockTimeMs: requireJurisdictionBlockTimeMs(jurisdiction),
});

const sameImportedJurisdiction = (target: ResolvedMeshJurisdictionConfig, replica: unknown): boolean => {
  const targetRef = getJurisdictionIdentityRef(target);
  const replicaRef = getJurisdictionIdentityRef(replica);
  return Boolean(targetRef && replicaRef && targetRef === replicaRef);
};

const hasJurisdictionReplica = (env: RuntimeReplica, jurisdiction: ResolvedMeshJurisdictionConfig): boolean => {
  for (const replica of env.state.jReplicas?.values?.() || []) {
    if (sameImportedJurisdiction(jurisdiction, replica)) return true;
  }
  return false;
};

const hasLiveJurisdictionAdapter = (env: RuntimeReplica, jurisdiction: ResolvedMeshJurisdictionConfig): boolean => {
  for (const [name, replica] of env.state.jReplicas?.entries?.() || []) {
    if (sameImportedJurisdiction(jurisdiction, replica)) {
      return Boolean(getLiveJAdapter(env, name));
    }
  }
  return false;
};

export const importJurisdictionIfNeeded = async (
  env: RuntimeReplica,
  jurisdiction: ResolvedMeshJurisdictionConfig,
  rounds = 35,
): Promise<void> => {
  if (hasJurisdictionReplica(env, jurisdiction) && hasLiveJurisdictionAdapter(env, jurisdiction)) return;
  enqueueRuntimeInput(env, {
    runtimeTxs: [
      {
        type: 'importJ',
        data: {
          name: jurisdiction.name,
          chainId: jurisdiction.chainId,
          ticker: 'XLN',
          rpcs: [resolveImportedJurisdictionRpc(jurisdiction)],
          entityRegistryDeploymentBlock: jurisdiction.entityRegistryDeploymentBlock,
          blockTimeMs: requireJurisdictionBlockTimeMs(jurisdiction),
          contracts: jurisdiction.contracts,
          startAtCurrentBlock: false,
        },
      },
    ],
    entityInputs: [],
  });
  await settleRuntimeFor(env, rounds);
  await waitForJurisdictionAdapter(env, jurisdiction);
};

export const createMarketMakerEntityContext = async (
  env: RuntimeReplica,
  jurisdiction: ResolvedMeshJurisdictionConfig,
  { signerLabel, profileName, samePairIndex, maker }: MarketMakerIdentityLabelPlan,
  position: { x: number; y: number; z: number; jurisdiction?: string },
): Promise<MarketMakerEntityContext> => {
  const privateKey = deriveSignerKeySync(resolvedArgs.seed, signerLabel);
  const signerId = deriveSignerAddressSync(resolvedArgs.seed, signerLabel).toLowerCase();
  registerSignerKey(env, signerId, privateKey);
  const entityJurisdiction = toEntityJurisdictionConfig(jurisdiction);
  const consensusConfig = buildMarketMakerConsensusConfig(signerId, entityJurisdiction);
  const entityId = deriveMarketMakerEntityId(signerId, entityJurisdiction);
  if (!(await withRuntimeCommittedRead(env, () => Boolean(getEntityReplicaById(env, entityId))))) {
    enqueueRuntimeInput(env, {
      runtimeTxs: [
        importEntity({
          entityId,
          signerId,
          data: {
            config: consensusConfig,
            isProposer: true,
            profileName,
            position,
          },
          entitySeed: canonicalEntitySeed(`xln:entity-encryption:${resolvedArgs.seed}`),
        }),
      ],
      entityInputs: [],
    });
    await settleRuntimeFor(env, 35);
    await waitForReplicaReady(env, entityId);
  }
  const roleEvidence = await withRuntimeCommittedRead(env, (): AccountRoleEvidence => {
    const committedReplica = getEntityReplicaById(env, entityId);
    if (!committedReplica) throw new Error(`MM_ROLE_COMMITTED_REPLICA_MISSING:${entityId}`);
    return { entityId, isHub: committedReplica.state.profile.isHub === true, source: 'committed-profile' };
  });
  return {
    entityId,
    signerId,
    jurisdictionName: jurisdiction.name,
    chainId: Number(jurisdiction.chainId || 0),
    depositoryAddress: jurisdiction.contracts.depository,
    jurisdictionRef: getJurisdictionStackId({
      chainId: jurisdiction.chainId,
      depositoryAddress: jurisdiction.contracts.depository,
    }),
    roleEvidence,
    ...(maker ? { maker } : {}),
    samePairIndex,
  };
};

// Imports accept a name only. Give each managed maker a public role once,
// through consensus, so its return route has a current profile certificate.
export const ensureMarketMakerProfiles = async (
  env: RuntimeReplica,
  contexts: readonly Pick<MarketMakerEntityContext, 'entityId' | 'signerId'>[],
): Promise<void> => {
  const bio = 'Automated market maker';
  const entityInputs = await withRuntimeCommittedRead(env, () => {
    const inputs: EntityInput[] = [];
    for (const { entityId, signerId } of contexts) {
      const replica = env.state.eReplicas.get(`${entityId}:${signerId}`);
      if (!replica) throw new Error(`MM_PROFILE_REPLICA_MISSING:${entityId}`);
      if (replica.state.profile.bio.trim()) {
        // Replaying unchanged text cannot renew a stale descriptor. Never
        // rewrite an operator's profile or claim a usable return route.
        if (!hasCertifiedCurrentProfileWitness(replica)) throw new Error(`MM_PROFILE_CERTIFICATION_NOT_READY:${entityId}`);
        continue;
      }
      inputs.push({ entityId, signerId, entityTxs: [{ type: 'profile-update', data: { profile: { entityId, bio } } }] });
    }
    return inputs;
  });
  if (entityInputs.length) {
    enqueueRuntimeInput(env, { runtimeTxs: [], entityInputs });
    const ready = await waitUntil(() => withRuntimeCommittedRead(env, () => entityInputs.every(({ entityId, signerId }) => {
      const replica = env.state.eReplicas.get(`${entityId}:${signerId}`);
      return replica?.state.profile.bio === bio && hasCertifiedCurrentProfileWitness(replica);
    })), 200);
    if (!ready) throw new Error('MM_PROFILE_CERTIFICATION_NOT_READY');
  }
  // Normal post-commit publication is paused until J catch-up releases the outbox.
  const p2p = getP2P(env);
  if (!p2p) throw new Error('P2P_START_FAILED');
  await p2p.announceProfilesForEntitiesNow(contexts.map(context => context.entityId), 'market-maker-profile', false);
};

const findJurisdictionAdapters = (env: RuntimeReplica, jurisdiction: ResolvedMeshJurisdictionConfig): JAdapter[] =>
  getLiveJAdapterEntries(env)
    .filter(({ name }) => sameImportedJurisdiction(jurisdiction, env.state.jReplicas.get(name)))
    .map(({ adapter }) => adapter);

export const waitForJurisdictionAdapter = async (
  env: RuntimeReplica,
  jurisdiction: ResolvedMeshJurisdictionConfig,
  rounds = 1200,
): Promise<JAdapter> => {
  for (let i = 0; i < rounds; i += 1) {
    const matches = findJurisdictionAdapters(env, jurisdiction);
    if (matches.length > 1) {
      throw new Error(
        `JURISDICTION_ADAPTER_AMBIGUOUS:${getJurisdictionIdentityRef(jurisdiction) || jurisdiction.name}`,
      );
    }
    if (matches[0]) return matches[0];
    await settleRuntimeFor(env, 5);
    await sleep(50);
  }
  throw new Error(
    `JURISDICTION_ADAPTER_NOT_READY name=${jurisdiction.name} ` +
      `stack=${getJurisdictionIdentityRef(jurisdiction) || 'invalid'} ` +
      `active=${String(env.activeJurisdiction || 'none')} ` +
      `jReplicas=${Array.from(env.state.jReplicas?.keys?.() || []).join(',') || 'none'} ` +
      `runtimeMempool=${Number(env.runtimeMempool?.runtimeTxs?.length || 0)}`,
  );
};

export const waitForReplicaReady = async (env: RuntimeReplica, entityId: string, rounds = 200): Promise<void> => {
  // Import mutates the live state before WAL commit. Do not admit subsequent
  // bootstrap work or derive role authority from that unfinished frame.
  const ready = await waitUntil(
    () => withRuntimeCommittedRead(env, () => Boolean(getEntityReplicaById(env, entityId))),
    rounds,
    BOOTSTRAP_POLL_MS,
  );
  if (!ready) {
    throw new Error(
      `MM_REPLICA_NOT_READY entityId=${entityId} evidence=${safeStringify({
        height: env.state.height,
        processStep: env.activeProcessProgressStep,
        framePhase: env.infrastructure?.runtimeFramePhase,
        backlog: getMarketMakerRuntimeBacklogSnapshot(env),
        queuedRuntimeTxs: env.runtimeMempool.runtimeTxs.map(tx => tx.type),
        entityIds: Array.from(env.state.eReplicas.values(), replica => replica.state.entityId),
        lifecyclePhase: env.infrastructure?.lifecyclePhase,
        wakeRequested: env.infrastructure?.wakeRequested,
        waitingForWake: Boolean(env.infrastructure?.wakeLoop),
        persistencePaused: env.infrastructure?.persistencePaused,
        entityInputsReady: env.infrastructure?.entityInputsReady,
      })}`,
    );
  }
};

export const ensureJurisdictionReplica = (env: RuntimeReplica, jadapter: JAdapter, rpcUrl: string): void =>
  attachManagedJurisdiction('MM', env, jadapter, rpcUrl);

const hubBaseName = (name: string): string =>
  String(name || '')
    .trim()
    .split(/\s+/)[0]
    ?.toLowerCase() || '';
export const hubRoleName = (profile: Pick<MarketMakerHubProfile, 'name' | 'hubName'>): string =>
  hubBaseName(profile.hubName || profile.name);

/**
 * Any Entity can set isHub on itself, so gossip only locates hubs. The MM
 * opens Accounts, grants bootstrap credit and quotes only on the hub Entities
 * the orchestrator configured, under their configured name.
 */
export const readVisibleHubProfiles = (env: RuntimeReplica): MarketMakerHubProfile[] => {
  const configured = new Map(resolvedArgs.hubIdentities.map(identity => [identity.entityId, identity] as const));
  return (env.gossip?.getProfiles?.() || [])
    .filter(
      profile =>
        typeof profile?.name === 'string' && typeof profile?.entityId === 'string' && profile.metadata?.isHub === true,
    )
    .flatMap(profile => {
      const identity = configured.get(String(profile.entityId).toLowerCase());
      return identity ? [{ profile, identity }] : [];
    })
    .map(({ profile, identity }) => {
      const entityId = identity.entityId;
      const committed = getEntityReplicaById(env, entityId);
      const roleEvidence = canonicalAccountRoleEvidence(
        { entityId, isHub: true, source: 'verified-gossip-profile' },
        entityId,
        committed ? committed.state.profile.isHub === true : undefined,
      );
      return {
      name: String(profile.name || '').trim(),
      hubName: hubBaseName(identity.name),
      entityId,
      signerId: String(env.infrastructure?.verifiedProfileRoutes?.get(entityId)?.runtimeSignerId || '').toLowerCase(),
      runtimeId: normalizeRuntimeId(profile.runtimeId || ''),
      jurisdictionName: String(profile.metadata?.jurisdiction?.name || '').trim(),
      chainId: Number(profile.metadata?.jurisdiction?.chainId || 0),
      depositoryAddress: String(profile.metadata?.jurisdiction?.depositoryAddress || '').trim(),
      jurisdictionRef: getJurisdictionStackId({
        chainId: Number(profile.metadata?.jurisdiction?.chainId || 0),
        depositoryAddress: String(profile.metadata?.jurisdiction?.depositoryAddress || '').trim(),
      }),
      roleEvidence,
    }})
    .filter(profile => profile.jurisdictionRef.length > 0)
    .sort(
      (left, right) =>
        compareStableText(hubRoleName(left), hubRoleName(right)) ||
        Number(left.chainId || 0) - Number(right.chainId || 0) ||
        compareStableText(left.entityId, right.entityId),
    );
};

export const marketMakerHubDirectRoutesOpen = (env: RuntimeReplica, hubEntityIds: readonly string[]): boolean =>
  getP2P(env)?.prepareEntityRoutes(hubEntityIds) ?? false;

/** Hubs with an open direct route; asking also dials the ones still offline. */
export const selectMarketMakerRoutedHubEntityIds = (env: RuntimeReplica, hubEntityIds: readonly string[]): string[] =>
  hubEntityIds.filter(hubEntityId => marketMakerHubDirectRoutesOpen(env, [hubEntityId]));

const getMarketMakerLevelProfile = (
  baseTokenId: number,
  quoteTokenId: number,
): {
  offsetsBps: readonly number[];
  baseSizes: readonly bigint[];
} => {
  if (isLiquidSwapToken(baseTokenId) && isLiquidSwapToken(quoteTokenId)) {
    return {
      offsetsBps: MARKET_MAKER_STABLE_LEVEL_OFFSETS_BPS,
      baseSizes: MARKET_MAKER_STABLE_LEVEL_BASE_SIZES.map(amount => scaleDefaultAmountForToken(baseTokenId, amount)),
    };
  }
  return {
    offsetsBps: MARKET_MAKER_LEVEL_OFFSETS_BPS,
    baseSizes: MARKET_MAKER_LEVEL_BASE_SIZES.map(amount => scaleDefaultAmountForToken(baseTokenId, amount)),
  };
};

export const normalizePositiveTokenIds = (tokenIds: readonly number[]): number[] =>
  Array.from(
    new Set(tokenIds.filter(tokenId => Number.isFinite(tokenId) && tokenId > 0).map(tokenId => Math.floor(tokenId))),
  ).sort((a, b) => a - b);

// The MM quotes only off an explicit pair price policy. The default policy mid
// is 1.0000, which would list e.g. WETH/TRX at one TRX per WETH.
// On real chains it quotes only assets with the same committed rate: that rate is
// a constant, so any other ladder sells the hub's reserve at a stale price.
const hasMarketMakerPricePolicy = (baseTokenId: number, quoteTokenId: number): boolean =>
  (process.env['XLN_JURISDICTIONS_SHA256'] === undefined ||
    getTokenUsdMicros(asTokenId(baseTokenId)) === getTokenUsdMicros(asTokenId(quoteTokenId))) &&
  hasSwapPairPolicyForDimensions(
    baseTokenId,
    quoteTokenId,
    getTokenInfo(baseTokenId).decimals,
    getTokenInfo(quoteTokenId).decimals,
  );

/**
 * Same-J pairs the MM quotes. `samePairIndex` stays the pair's position in the
 * identity plan, so an unpriced pair keeps its shard identity but no ladder.
 */
export const listMarketMakerQuotablePairs = (
  tokenIds: readonly number[],
): Array<{ pair: EntitySwapPairConfig; samePairIndex: number }> =>
  buildDefaultEntitySwapPairs(tokenIds)
    .map((pair, samePairIndex) => ({ pair, samePairIndex }))
    .filter(({ pair }) => hasMarketMakerPricePolicy(pair.baseTokenId, pair.quoteTokenId));

export const buildMarketMakerCrossTokenPairs = (
  sourceTokenIds: number[],
  targetTokenIds: number[] = sourceTokenIds,
): Array<{ sourceTokenId: number; targetTokenId: number }> => {
  const uniqueSourceTokenIds = normalizePositiveTokenIds(sourceTokenIds);
  const uniqueTargetTokenIds = normalizePositiveTokenIds(targetTokenIds);
  const pairs: Array<{ sourceTokenId: number; targetTokenId: number }> = [];
  for (const sourceTokenId of uniqueSourceTokenIds) {
    for (const targetTokenId of uniqueTargetTokenIds) {
      const oriented = getSwapPairOrientation(sourceTokenId, targetTokenId);
      // One asset moved across jurisdictions is priced 1:1 by construction.
      if (sourceTokenId !== targetTokenId && !hasMarketMakerPricePolicy(oriented.baseTokenId, oriented.quoteTokenId)) {
        continue;
      }
      pairs.push({ sourceTokenId, targetTokenId });
    }
  }
  return pairs.slice(0, MARKET_MAKER_CROSS_MAX_TOKEN_PAIRS_PER_ROUTE);
};

const invertPriceTicks = (ticks: bigint): bigint => {
  if (ticks <= 0n) return 0n;
  return (ORDERBOOK_PRICE_SCALE * ORDERBOOK_PRICE_SCALE) / ticks;
};

const ceilDiv = (numerator: bigint, denominator: bigint): bigint => {
  if (denominator <= 0n) throw new Error('ceilDiv denominator must be positive');
  return (numerator + denominator - 1n) / denominator;
};

const withMinQuoteNotionalBaseSize = (
  baseTokenId: number,
  quoteTokenId: number,
  baseSize: bigint,
  priceTicks: bigint,
): bigint => {
  if (priceTicks <= 0n) return 0n;
  const baseDecimals = getTokenInfo(baseTokenId).decimals;
  const quoteDecimals = getTokenInfo(quoteTokenId).decimals;
  const exactBaseQuantum = getSwapLotScale(baseTokenId) *
    getSwapExactQuoteLotMultipleAtPriceForDimensions(baseDecimals, quoteDecimals, priceTicks);
  const minBaseSize = baseAmountAtPriceCeil(
    baseTokenId,
    quoteTokenId,
    minimumTradeAmount(quoteTokenId),
    priceTicks,
  );
  const desiredBaseSize = baseSize >= minBaseSize ? baseSize : minBaseSize;
  const maxBaseAmount = orderbookMaxBaseAmount(baseTokenId);
  const aligned = ceilDiv(desiredBaseSize, exactBaseQuantum) * exactBaseQuantum;
  if (aligned <= maxBaseAmount) return aligned;
  const capped = (maxBaseAmount / exactBaseQuantum) * exactBaseQuantum;
  return quoteAmountAtPrice(baseTokenId, quoteTokenId, capped, priceTicks) >= minimumTradeAmount(quoteTokenId)
    ? capped
    : 0n;
};

const withCrossMinQuoteNotionalSourceAmount = (
  sourceTokenId: number,
  baseTokenId: number,
  quoteTokenId: number,
  desiredBaseAmount: bigint,
  sourceIsBase: boolean,
  priceTicks: bigint,
): bigint => {
  const baseAmount = withMinQuoteNotionalBaseSize(baseTokenId, quoteTokenId, desiredBaseAmount, priceTicks);
  if (sourceIsBase) {
    return baseAmount;
  }
  const quoteAmount = quoteAmountAtPrice(baseTokenId, quoteTokenId, baseAmount, priceTicks);
  const minimumSourceAmount = minimumTradeAmount(sourceTokenId);
  return quoteAmount >= minimumSourceAmount ? quoteAmount : minimumSourceAmount;
};

/**
 * One cross level in quote per canonical base. The source leg sells: a
 * base-source offer is an ask above the venue mid, a quote-source offer a bid
 * below it. Both directions of a venue derive the mid from the policy once;
 * inverting the scaled integer twice moved quote-source bids off mid (1e8/3 at
 * mid 3000 is 11% high), crossing the MM's own asks.
 */
export const deriveMarketMakerCrossLevelPriceTicks = (input: Readonly<{
  policyMidTicks: bigint;
  canonicalBaseIsPolicyBase: boolean;
  sourceIsBase: boolean;
  offsetBps: number;
  priceStepTicks: number;
}>): Readonly<{ venueMidTicks: bigint; priceTicks: bigint }> => {
  // The venue orients by asset key, so its base can be the policy quote (both-stable pairs).
  const venueMidTicks = input.canonicalBaseIsPolicyBase
    ? input.policyMidTicks
    : invertPriceTicks(input.policyMidTicks);
  const rawPriceTicks = input.sourceIsBase
    ? (venueMidTicks * BigInt(10_000 + input.offsetBps)) / 10_000n
    : (venueMidTicks * BigInt(Math.max(1, 10_000 - input.offsetBps))) / 10_000n;
  return {
    venueMidTicks,
    priceTicks: snapPriceTicks(rawPriceTicks, input.priceStepTicks, input.sourceIsBase ? 'up' : 'down'),
  };
};

const computeCrossTargetAmount = (
  baseTokenId: number,
  quoteTokenId: number,
  sourceAmount: bigint,
  sourceIsBase: boolean,
  priceTicks: bigint,
): bigint => {
  if (sourceAmount <= 0n || priceTicks <= 0n) return 0n;
  return sourceIsBase
    ? quoteAmountAtPrice(baseTokenId, quoteTokenId, sourceAmount, priceTicks)
    : baseAmountAtPrice(baseTokenId, quoteTokenId, sourceAmount, priceTicks);
};

const computeCrossOrderbookPriceTicks = (
  sourceIsBase: boolean,
  baseTokenId: number,
  quoteTokenId: number,
  baseAmount: bigint,
  quoteAmount: bigint,
): bigint => computePriceTicksForBaseQuote(sourceIsBase ? 1 : 0, baseTokenId, quoteTokenId, baseAmount, quoteAmount);

const snapPriceTicks = (ticks: bigint, stepTicks: number, mode: 'up' | 'down'): bigint => {
  const step = BigInt(Math.max(1, stepTicks));
  if (mode === 'up') return ((ticks + step - 1n) / step) * step;
  return (ticks / step) * step;
};

export const fitCrossAmountsToOrderbook = (
  sourceJurisdiction: string,
  sourceTokenId: number,
  sourceAmount: bigint,
  targetJurisdiction: string,
  targetTokenId: number,
  targetAmount: bigint,
  priceTicks: bigint,
): { sourceAmount: bigint; targetAmount: bigint; priceTicks: bigint } | null => {
  if (sourceAmount <= 0n || targetAmount <= 0n || priceTicks <= 0n) return null;
  const market = deriveCanonicalCrossJurisdictionMarketForLegs(
    sourceJurisdiction,
    sourceTokenId,
    targetJurisdiction,
    targetTokenId,
  );
  const oriented =
    sourceTokenId === targetTokenId
      ? { baseTokenId: sourceTokenId, quoteTokenId: targetTokenId }
      : getSwapPairOrientation(sourceTokenId, targetTokenId);
  const requestedBaseAmount = market.sourceIsBase ? sourceAmount : targetAmount;
  const maxBaseAmount = orderbookMaxBaseAmount(oriented.baseTokenId);
  const cappedBaseAmount = requestedBaseAmount <= maxBaseAmount ? requestedBaseAmount : maxBaseAmount;
  const lotScale = getSwapLotScale(oriented.baseTokenId);
  const quantizedBaseAmount = (cappedBaseAmount / lotScale) * lotScale;
  if (quantizedBaseAmount <= 0n) return null;

  const requestedQuoteAmount = quoteAmountAtPrice(
    oriented.baseTokenId,
    oriented.quoteTokenId,
    quantizedBaseAmount,
    priceTicks,
  );
  if (requestedQuoteAmount <= 0n) return null;
  const effectivePriceTicks = computeCrossOrderbookPriceTicks(
    market.sourceIsBase,
    oriented.baseTokenId,
    oriented.quoteTokenId,
    quantizedBaseAmount,
    requestedQuoteAmount,
  );
  if (effectivePriceTicks <= 0n) return null;
  // The raw amounts are authoritative. Re-encoding the already-rounded price
  // into a second quote amount can cross a one-tick boundary for mixed-decimal
  // pairs. Keep the original quote and publish the price derived from those
  // exact bytes; Account then recomputes the identical tick one-for-one.
  const effectiveQuoteAmount = requestedQuoteAmount;
  return market.sourceIsBase
    ? { sourceAmount: quantizedBaseAmount, targetAmount: effectiveQuoteAmount, priceTicks: effectivePriceTicks }
    : { sourceAmount: effectiveQuoteAmount, targetAmount: quantizedBaseAmount, priceTicks: effectivePriceTicks };
};

const isWithinPairBand = (anchorTicks: bigint, priceTicks: bigint): boolean => {
  if (anchorTicks <= 0n || priceTicks <= 0n) return false;
  const { minAllowed, maxAllowed } = deriveSameOrderbookPriceBandBounds(anchorTicks);
  return priceTicks >= minAllowed && priceTicks <= maxAllowed;
};

export const marketMakerContextKey = (context: Pick<MarketMakerEntityContext, 'entityId'>): string =>
  normalizeEntityRef(context.entityId);

const contextTokenIds = (context: MarketMakerEntityContext): number[] =>
  jurisdictionTokenIds({ name: context.jurisdictionName, chainId: context.chainId });

export const buildMarketMakerTokenIdsByContext = (
  contexts: readonly MarketMakerEntityContext[],
): Map<string, number[]> => new Map(contexts.map(context => [
  marketMakerContextKey(context),
  contextTokenIds(context),
]));

// Health can be read while contexts are still being created, before the token
// map is published; that window reads the chain's list directly.
export const getMarketMakerTokenIds = (
  tokenIdsByContext: MarketMakerTokenIdsByContext,
  context: MarketMakerEntityContext,
): number[] => tokenIdsByContext.get(marketMakerContextKey(context)) ?? contextTokenIds(context);

/** Offers this side proposed and that still await their Account frame. */
const collectProposedOfferIds = (account: AccountReplica): string[] =>
  [...(account.mempool ?? []), ...(account.pendingFrame?.accountTxs ?? [])].flatMap(tx => {
    if (tx?.type !== 'swap_offer') return [];
    const offerId = String(tx?.data?.offerId || '');
    return offerId ? [offerId] : [];
  });

/** Every offerId on the Account, whichever party made it: placement must never collide. */
export const collectOfferIdsForAccount = (
  account: AccountReplica | null | undefined,
): Set<string> => {
  if (!account) return new Set();
  return new Set([...[...account.state.swapOffers.keys()].map(String), ...collectProposedOfferIds(account)]);
};

/**
 * Committed offers the MM itself made. The Hub may place its own offers on the
 * same Account under any free-text offerId, including the MM's deterministic
 * ids, so depth, health and fingerprints never trust the id prefix alone.
 */
export const collectCommittedMarketMakerOfferIds = (
  account: Pick<AccountReplica, 'state'>,
  mmEntityId: string,
): Set<string> => {
  const mmIsLeft = normalizeEntityRef(account.state.leftEntity) === normalizeEntityRef(mmEntityId);
  const ids = new Set<string>();
  for (const [offerId, offer] of account.state.swapOffers.entries()) {
    if (offer.makerIsLeft === mmIsLeft) ids.add(String(offerId));
  }
  return ids;
};

const countOfferIdsWithPrefix = (offerIds: Iterable<string>, prefix: string): number => {
  let count = 0;
  for (const offerId of offerIds) {
    if (offerId.startsWith(prefix)) count += 1;
  }
  return count;
};

export const getMarketMakerOfferLevel = (spec: Pick<MarketMakerOfferSpec, 'offerId'>): number => {
  const match = String(spec.offerId || '').match(/-(?:ask|bid|sell)-(\d+)$/);
  const level = match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
  return Number.isFinite(level) && level > 0 ? Math.floor(level) : Number.MAX_SAFE_INTEGER;
};

// Each cross-j offer installs one pull in both sibling Accounts. One MM<->Hub
// Account carries the source pulls of its N-1 outgoing directed routes and the
// target pulls of its N-1 incoming ones under the Account-wide cross-j pull cap
// (pull.ts). A fixed half of the cap fit only two jurisdictions: with a third,
// the 19th pull was rejected and cross bootstrap depth could never complete.
export const deriveMarketMakerCrossOffersPerDirectedRoute = (jurisdictionCount: number): number => {
  const offers = Math.floor(LIMITS.MAX_ACCOUNT_CROSS_J_SWAP_OFFERS / (2 * (jurisdictionCount - 1)));
  if (!Number.isSafeInteger(jurisdictionCount) || jurisdictionCount < 2 || offers < 1) {
    throw new Error(`MARKET_MAKER_CROSS_JURISDICTION_COUNT_UNSUPPORTED:${String(jurisdictionCount)}`);
  }
  return offers;
};

/** Cross-j routes run between the shard-zero MM Entities, one per jurisdiction. */
export const countMarketMakerCrossJurisdictions = (contexts: readonly MarketMakerEntityContext[]): number =>
  new Set(contexts.filter(context => context.samePairIndex === 0).map(context => context.jurisdictionRef)).size;

const selectByteBudgetedCrossSpecs = (
  specs: readonly MarketMakerOfferSpec[],
  offersPerRoute: number,
): MarketMakerOfferSpec[] => {
  const routes = specs
    .map(spec => spec.crossJurisdiction)
    .filter((route): route is CrossJurisdictionSwapRoute => Boolean(route));
  if (routes.length === 0) return [];
  const ordered = [...specs].sort(
    (left, right) =>
      getMarketMakerOfferLevel(left) - getMarketMakerOfferLevel(right) ||
      compareStableText(left.pairId, right.pairId) ||
      compareStableText(left.offerId, right.offerId),
  );
  const sourceTokens = routes.map(route => route.source.tokenId);
  const targetTokens = routes.map(route => route.target.tokenId);
  const minSource = Math.min(...sourceTokens);
  const maxSource = Math.max(...sourceTokens);
  const minTarget = Math.min(...targetTokens);
  const maxTarget = Math.max(...targetTokens);
  const selected: MarketMakerOfferSpec[] = [];
  const take = (matches: (route: CrossJurisdictionSwapRoute) => boolean): void => {
    const spec = ordered.find(candidate => {
      const route = candidate.crossJurisdiction;
      return !selected.includes(candidate) && Boolean(route && matches(route));
    });
    if (spec) selected.push(spec);
  };
  take(route => route.source.tokenId === minSource && route.target.tokenId === minTarget);
  take(route => route.source.tokenId === maxSource);
  take(route => route.target.tokenId === maxTarget);
  for (const spec of ordered) {
    if (selected.length >= offersPerRoute) break;
    if (!selected.includes(spec)) selected.push(spec);
  }
  return selected.slice(0, offersPerRoute);
};

export const buildMarketMakerOfferSpecs = (
  hubEntityIds: string[],
  tokenIds: number[],
  samePairIndex?: number,
): MarketMakerOfferSpec[] => {
  const specs: MarketMakerOfferSpec[] = [];
  const defaultPairs = listMarketMakerQuotablePairs(tokenIds)
    .filter(entry => samePairIndex === undefined || entry.samePairIndex === samePairIndex)
    .map(entry => entry.pair);
  for (const hubEntityId of hubEntityIds) {
    const hubSuffix = hubEntityId.slice(-6).toLowerCase();
    const pairContexts = defaultPairs.map(pair => {
      const pairPolicy = getSwapPairPolicyByBaseQuote(pair.baseTokenId, pair.quoteTokenId);
      const levelProfile = getMarketMakerLevelProfile(pair.baseTokenId, pair.quoteTokenId);
      return {
        pair,
        levelProfile,
        midPriceTicks: pairPolicy.mmMidPriceTicks,
        stepTicksBig: BigInt(Math.max(1, pairPolicy.priceStepTicks)),
        stepTicks: Math.max(1, pairPolicy.priceStepTicks),
      };
    });
    const maxLevelsByAccountLimit = Math.max(
      1,
      Math.floor(LIMITS.MAX_ACCOUNT_SAME_J_SWAP_OFFERS / Math.max(1, pairContexts.length * 2)),
    );
    const maxLevels = Math.min(
      MARKET_MAKER_LEVELS_PER_SIDE,
      maxLevelsByAccountLimit,
      pairContexts.reduce((max, entry) => Math.max(max, entry.levelProfile.offsetsBps.length), 0),
    );
    for (let level = 0; level < maxLevels; level += 1) {
      for (const entry of pairContexts) {
        const offsetBps = entry.levelProfile.offsetsBps[level];
        const baseSize = entry.levelProfile.baseSizes[level];
        if (offsetBps === undefined || baseSize === undefined) continue;
        const askRaw = (entry.midPriceTicks * BigInt(10_000 + offsetBps)) / 10_000n;
        const bidRaw = (entry.midPriceTicks * BigInt(Math.max(1, 10_000 - offsetBps))) / 10_000n;
        const askPriceTicks = snapPriceTicks(askRaw, entry.stepTicks, 'up');
        let bidPriceTicks = snapPriceTicks(bidRaw, entry.stepTicks, 'down');
        if (bidPriceTicks >= askPriceTicks) {
          bidPriceTicks = askPriceTicks > entry.stepTicksBig ? askPriceTicks - entry.stepTicksBig : 1n;
        }
        if (!isWithinPairBand(entry.midPriceTicks, askPriceTicks)) continue;
        if (!isWithinPairBand(entry.midPriceTicks, bidPriceTicks)) continue;
        const askBaseSize = withMinQuoteNotionalBaseSize(
          entry.pair.baseTokenId,
          entry.pair.quoteTokenId,
          baseSize,
          askPriceTicks,
        );
        const bidBaseSize = withMinQuoteNotionalBaseSize(
          entry.pair.baseTokenId,
          entry.pair.quoteTokenId,
          baseSize,
          bidPriceTicks,
        );
        const askWantAmount = quoteAmountAtPrice(
          entry.pair.baseTokenId,
          entry.pair.quoteTokenId,
          askBaseSize,
          askPriceTicks,
        );
        const bidGiveAmount = quoteAmountAtPrice(
          entry.pair.baseTokenId,
          entry.pair.quoteTokenId,
          bidBaseSize,
          bidPriceTicks,
        );
        const levelId = level + 1;

        if (askWantAmount > 0n) {
          specs.push({
            offerId: `mm-${hubSuffix}-${entry.pair.baseTokenId}-${entry.pair.quoteTokenId}-ask-${levelId}`,
            pairId: entry.pair.pairId,
            hubEntityId,
            giveTokenId: entry.pair.baseTokenId,
            giveAmount: askBaseSize,
            wantTokenId: entry.pair.quoteTokenId,
            wantAmount: askWantAmount,
            priceTicks: askPriceTicks,
          });
        }
        if (bidGiveAmount > 0n) {
          specs.push({
            offerId: `mm-${hubSuffix}-${entry.pair.baseTokenId}-${entry.pair.quoteTokenId}-bid-${levelId}`,
            pairId: entry.pair.pairId,
            hubEntityId,
            giveTokenId: entry.pair.quoteTokenId,
            giveAmount: bidGiveAmount,
            wantTokenId: entry.pair.baseTokenId,
            wantAmount: bidBaseSize,
            priceTicks: bidPriceTicks,
          });
        }
      }
    }
  }
  return specs;
};

export const sameJurisdiction = (
  left: Pick<MarketMakerEntityContext | MarketMakerHubProfile, 'jurisdictionName' | 'chainId' | 'jurisdictionRef'>,
  right: Pick<MarketMakerEntityContext | MarketMakerHubProfile, 'jurisdictionName' | 'chainId' | 'jurisdictionRef'>,
): boolean => {
  return Boolean(left.jurisdictionRef && right.jurisdictionRef && left.jurisdictionRef === right.jurisdictionRef);
};

/** A cross-chain offer must open both legs on the same maker's own accounts. */
export const canPairMakerLegs = (source: MarketMakerEntityContext, target: MarketMakerEntityContext): boolean =>
  source.maker === target.maker && source.entityId !== target.entityId && !sameJurisdiction(source, target);

export const normalizeEntityRef = (value: string): string =>
  String(value || '')
    .trim()
    .toLowerCase();

type MarketMakerEntityTx = NonNullable<EntityInput['entityTxs']>[number];

export const shouldInitiateMarketMakerAccountOpen = (input: Readonly<{
  hasAccount: boolean;
  hasPendingConsensus: boolean;
  hasQueuedOpen: boolean;
}>): boolean => !input.hasAccount && !input.hasPendingConsensus && !input.hasQueuedOpen;

const pushMarketMakerEntityTx = (
  inputsByEntitySigner: Map<string, EntityInput>,
  entityId: string,
  signerId: string,
  tx: MarketMakerEntityTx,
): void => {
  const key = `${normalizeEntityRef(entityId)}:${normalizeEntityRef(signerId)}`;
  const input = inputsByEntitySigner.get(key) ?? {
    entityId,
    signerId,
    entityTxs: [],
  };
  const entityTxs = input.entityTxs ?? (input.entityTxs = []);
  entityTxs.push(tx);
  inputsByEntitySigner.set(key, input);
};

const resolveEntityRuntimeIdForCrossJ = (
  env: RuntimeReplica,
  entityId: string,
  signerId: string,
): string | null => {
  const target = normalizeEntityRef(entityId);
  const signer = normalizeEntityRef(signerId);
  const localRuntimeId = String(env.runtimeId || '')
    .trim()
    .toLowerCase();
  if (localRuntimeId && hasLocalSignerForEntitySigner(env, target, signer)) return localRuntimeId;
  const verified = env.infrastructure?.verifiedProfileRoutes?.get(target);
  if (normalizeEntityRef(verified?.runtimeSignerId || '') !== signer) return null;
  const runtimeId = String(verified?.runtimeId || '')
    .trim()
    .toLowerCase();
  if (runtimeId) return runtimeId;
  return null;
};

const isCrossJurisdictionRouteTwoRuntime = (env: RuntimeReplica, route: CrossJurisdictionSwapRoute): boolean => {
  return Boolean(
    resolveCrossJurisdictionRuntimeTopology(route, (entityId, signerId) =>
      resolveEntityRuntimeIdForCrossJ(env, entityId, signerId),
    ),
  );
};

const canonicalizeLocalCrossJurisdictionRoute = (
  env: RuntimeReplica,
  route: CrossJurisdictionSwapRoute,
): CrossJurisdictionSwapRoute | null => {
  const canonical = withCanonicalCrossJurisdictionRouteHash(route);
  return isCrossJurisdictionRouteTwoRuntime(env, canonical) ? canonical : null;
};

const requireMarketMakerQuoteTimestamp = (env: RuntimeReplica): number => {
  const timestamp = Math.floor(Number(env.state.timestamp));
  if (!Number.isFinite(timestamp) || timestamp <= 0) {
    throw new Error(`MARKET_MAKER_CROSS_TIMESTAMP_INVALID:${String(env.state.timestamp)}`);
  }
  return timestamp;
};

export const deriveMarketMakerCrossExpiryAt = (timestamp: number): number => {
  const now = Math.floor(Number(timestamp));
  const generationMs = Math.floor(Number(MARKET_MAKER_CROSS_EXPIRY_MS));
  if (!Number.isSafeInteger(now) || now <= 0 || !Number.isSafeInteger(generationMs) || generationMs <= 0) {
    throw new Error(`MARKET_MAKER_CROSS_EXPIRY_GENERATION_INVALID:${String(timestamp)}`);
  }
  // One deadline generation gives transport retries stable timestamps. Any
  // changed economic term receives a different fingerprinted order identity.
  const expiresAt = (Math.floor(now / generationMs) + 1) * generationMs;
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) {
    throw new Error(`MARKET_MAKER_CROSS_EXPIRY_INVALID:${String(expiresAt)}`);
  }
  return expiresAt;
};

const buildMarketMakerCrossRouteBase = (
  sourceContext: MarketMakerEntityContext,
  targetContext: MarketMakerEntityContext,
  sourceHub: MarketMakerHubProfile,
  targetHub: MarketMakerHubProfile,
  sourceJurisdictionRef: string,
  targetJurisdictionRef: string,
  createdAt: number,
  expiresAt: number,
) => {
  const bookOwnerEntityId = deriveCanonicalCrossJurisdictionBookOwnerForLegs(
    sourceJurisdictionRef,
    sourceHub.entityId,
    targetJurisdictionRef,
    targetHub.entityId,
  );
  const bookHubSignerId = normalizeEntityRef(bookOwnerEntityId) === normalizeEntityRef(sourceHub.entityId)
    ? sourceHub.signerId
    : targetHub.signerId;
  return {
    makerEntityId: sourceContext.entityId,
    hubEntityId: sourceHub.entityId,
    bookOwnerEntityId,
    sourceSignerId: sourceContext.signerId,
    ...(sourceHub.signerId ? { sourceHubSignerId: sourceHub.signerId } : {}),
    ...(targetHub.signerId ? { targetHubSignerId: targetHub.signerId } : {}),
    targetSignerId: targetContext.signerId,
    ...(bookHubSignerId ? { bookHubSignerId } : {}),
    sourceDisputeConfig: defaultAccountDisputeConfigForRoleEvidence(
      sourceContext.roleEvidence,
      sourceHub.roleEvidence,
      new Map([[sourceContext.entityId, sourceContext.roleEvidence.isHub]]),
    ),
    targetDisputeConfig: defaultAccountDisputeConfigForRoleEvidence(
      targetContext.roleEvidence,
      targetHub.roleEvidence,
      new Map([[targetContext.entityId, targetContext.roleEvidence.isHub]]),
    ),
    status: 'intent' as const,
    createdAt,
    updatedAt: createdAt,
    expiresAt,
  };
};

const latestCommittedCrossOfferGeneration = (
  env: RuntimeReplica,
  sourceEntityId: string,
  offerSlotPrefix: string,
  offerSlotSuffix: string,
): number => {
  let generation = 0;
  const sourceReplica = getEntityReplicaById(env, sourceEntityId);
  for (const [offerId, route] of sourceReplica?.state.crossJurisdictionSwaps ?? []) {
    if (
      isCrossJurisdictionTerminalStatus(route.status) &&
      offerId.startsWith(offerSlotPrefix) &&
      offerId.endsWith(offerSlotSuffix)
    ) {
      generation = Math.max(generation, route.updatedAt);
    }
  }
  return generation;
};

type CrossOfferSlot = Readonly<{ prefix: string; suffix: string; draftId: string }>;

const buildCrossOfferSlot = (
  env: RuntimeReplica,
  sourceEntityId: string,
  sourceHubSuffix: string,
  targetHubSuffix: string,
  sourceTokenId: number,
  targetTokenId: number,
  levelId: number,
): CrossOfferSlot => {
  const prefix = `mmx-${sourceHubSuffix}-${targetHubSuffix}-${sourceTokenId}-${targetTokenId}-`;
  const suffix = `-sell-${levelId}`;
  const generation = latestCommittedCrossOfferGeneration(env, sourceEntityId, prefix, suffix);
  return { prefix, suffix, draftId: `${prefix}generation-${generation}${suffix}` };
};

const finalizeCrossOfferRoute = (
  draftRoute: CrossJurisdictionSwapRoute,
  slot: CrossOfferSlot,
): Readonly<{ offerId: string; route: CrossJurisdictionSwapRoute }> => {
  if (!draftRoute.routeHash) throw new Error(`MARKET_MAKER_CROSS_FINGERPRINT_MISSING:${slot.draftId}`);
  const fingerprint = keccak256(toUtf8Bytes(safeStringify(draftRoute))).slice(2).toLowerCase();
  const offerId = `${slot.prefix}${fingerprint}${slot.suffix}`;
  const { routeHash: _draftRouteHash, ...draftTerms } = draftRoute;
  return { offerId, route: withCanonicalCrossJurisdictionRouteHash({ ...draftTerms, orderId: offerId }) };
};

/**
 * Whether this market maker quotes cross-jurisdiction routes at all.
 *
 * Off (`XLN_MM_CROSS_J=0`) the MM behaves like a single-jurisdiction stand: it
 * plans no cross routes, creates no cross offers, and reports cross health as
 * not applicable — the same path a one-jurisdiction topology already takes.
 * A debugging switch for isolating same-jurisdiction behaviour, not a
 * production default.
 */
export const marketMakerCrossJurisdictionEnabled = (): boolean =>
  readBooleanEnv('XLN_MM_CROSS_J', true);

export const buildMarketMakerCrossOfferSpecs = (
  env: RuntimeReplica,
  sourceContext: MarketMakerEntityContext,
  targetContext: MarketMakerEntityContext,
  sourceHubs: MarketMakerHubProfile[],
  targetHubs: MarketMakerHubProfile[],
  sourceTokenIds: number[],
  targetTokenIds: number[],
  jurisdictionCount: number,
): MarketMakerOfferSpec[] => {
  if (!marketMakerCrossJurisdictionEnabled()) return [];
  if (!canPairMakerLegs(sourceContext, targetContext)) return [];
  const sourceJurisdictionRef = sourceContext.jurisdictionRef;
  const targetJurisdictionRef = targetContext.jurisdictionRef;
  if (!sourceJurisdictionRef || !targetJurisdictionRef) return [];
  const offersPerRoute = deriveMarketMakerCrossOffersPerDirectedRoute(jurisdictionCount);
  const specs: MarketMakerOfferSpec[] = [];
  const crossPairs = buildMarketMakerCrossTokenPairs(sourceTokenIds, targetTokenIds);
  const targetByBaseName = new Map(targetHubs.map(hub => [hubRoleName(hub), hub] as const));
  const now = requireMarketMakerQuoteTimestamp(env);
  const expiresAt = deriveMarketMakerCrossExpiryAt(now);
  const generationStartedAt = expiresAt - Math.floor(MARKET_MAKER_CROSS_EXPIRY_MS);

  for (const sourceHub of sourceHubs) {
    const targetHub = targetByBaseName.get(hubRoleName(sourceHub));
    if (!targetHub || sameJurisdiction(sourceHub, targetHub)) continue;
    const sourceHubSuffix = sourceHub.entityId.slice(-6).toLowerCase();
    const targetHubSuffix = targetHub.entityId.slice(-6).toLowerCase();
    const routeBase = buildMarketMakerCrossRouteBase(
      sourceContext,
      targetContext,
      sourceHub,
      targetHub,
      sourceJurisdictionRef,
      targetJurisdictionRef,
      generationStartedAt,
      expiresAt,
    );
    const hubSpecStart = specs.length;
    for (const pair of crossPairs) {
      const market = deriveCanonicalCrossJurisdictionMarketForLegs(
        sourceJurisdictionRef,
        pair.sourceTokenId,
        targetJurisdictionRef,
        pair.targetTokenId,
      );
      const oriented =
        pair.sourceTokenId === pair.targetTokenId
          ? { baseTokenId: pair.sourceTokenId, quoteTokenId: pair.targetTokenId }
          : getSwapPairOrientation(pair.sourceTokenId, pair.targetTokenId);
      const pairPolicy = getSwapPairPolicyByBaseQuote(oriented.baseTokenId, oriented.quoteTokenId);
      const canonicalBaseIsPolicyBase =
        (market.sourceIsBase ? pair.sourceTokenId : pair.targetTokenId) === oriented.baseTokenId;
      const levelProfile = getMarketMakerLevelProfile(oriented.baseTokenId, oriented.quoteTokenId);
      const levelCount = Math.min(MARKET_MAKER_LEVELS_PER_SIDE, levelProfile.offsetsBps.length);

      for (let level = 0; level < levelCount; level += 1) {
        const offsetBps = levelProfile.offsetsBps[level];
        const levelBaseSize = levelProfile.baseSizes[level];
        if (offsetBps === undefined || levelBaseSize === undefined) continue;
        const { venueMidTicks: canonicalMidTicks, priceTicks } = deriveMarketMakerCrossLevelPriceTicks({
          policyMidTicks: pairPolicy.mmMidPriceTicks,
          canonicalBaseIsPolicyBase,
          sourceIsBase: market.sourceIsBase,
          offsetBps,
          priceStepTicks: pairPolicy.priceStepTicks,
        });
        if (!isWithinPairBand(canonicalMidTicks, priceTicks)) continue;
        const sourceAmount = withCrossMinQuoteNotionalSourceAmount(
          pair.sourceTokenId,
          oriented.baseTokenId,
          oriented.quoteTokenId,
          levelBaseSize,
          market.sourceIsBase,
          priceTicks,
        );
        const targetAmount = computeCrossTargetAmount(
          oriented.baseTokenId,
          oriented.quoteTokenId,
          sourceAmount,
          market.sourceIsBase,
          priceTicks,
        );
        const levelId = level + 1;
        const amounts = fitCrossAmountsToOrderbook(
          sourceJurisdictionRef,
          pair.sourceTokenId,
          sourceAmount,
          targetJurisdictionRef,
          pair.targetTokenId,
          targetAmount,
          priceTicks,
        );
        if (amounts) {
          const quoteAmount = market.sourceIsBase ? amounts.targetAmount : amounts.sourceAmount;
          if (quoteAmount < minimumTradeAmount(oriented.quoteTokenId)) continue;
          if (!isWithinPairBand(canonicalMidTicks, amounts.priceTicks)) continue;
          const offerSlot = buildCrossOfferSlot(
            env, sourceContext.entityId, sourceHubSuffix, targetHubSuffix,
            pair.sourceTokenId, pair.targetTokenId, levelId,
          );
          // A terminal cross-j route remains durable evidence, so reusing its
          // orderId would make this quote level look permanently complete after
          // restart. Bind only this slot's latest committed close height into
          // the next route fingerprint. Other levels stay byte-identical, and
          // retries before a close reproduce the same immutable route.
          const draftRoute = canonicalizeLocalCrossJurisdictionRoute(env, {
            ...routeBase,
            orderId: offerSlot.draftId,
            priceTicks: amounts.priceTicks,
            source: {
              jurisdiction: sourceJurisdictionRef,
              entityId: sourceContext.entityId,
              counterpartyEntityId: sourceHub.entityId,
              tokenId: pair.sourceTokenId,
              amount: amounts.sourceAmount,
            },
            target: {
              jurisdiction: targetJurisdictionRef,
              entityId: targetHub.entityId,
              counterpartyEntityId: targetContext.entityId,
              tokenId: pair.targetTokenId,
              amount: amounts.targetAmount,
            },
          });
          if (!draftRoute) continue;
          // Topology ownership was already proven for the draft above. Changing
          // only the order identity cannot change either owner Runtime; hash the
          // final immutable identity directly instead of resolving topology twice.
          const { offerId, route } = finalizeCrossOfferRoute(draftRoute, offerSlot);
          specs.push({
            offerId,
            pairId: market.venueId,
            hubEntityId: sourceHub.entityId,
            giveTokenId: pair.sourceTokenId,
            giveAmount: amounts.sourceAmount,
            wantTokenId: pair.targetTokenId,
            wantAmount: amounts.targetAmount,
            priceTicks: amounts.priceTicks,
            crossJurisdiction: route,
          });
        }
      }
    }
    specs.push(...selectByteBudgetedCrossSpecs(specs.splice(hubSpecStart), offersPerRoute));
  }

  return specs;
};

export const countCommittedMarketMakerOffersForHubPair = (
  env: RuntimeReplica,
  mmEntityId: string,
  hubEntityId: string,
  pair: { baseTokenId: number; quoteTokenId: number },
): number => {
  const account = getAccountReplica(env, mmEntityId, hubEntityId);
  if (!account) return 0;
  const prefix = `mm-${hubEntityId.slice(-6).toLowerCase()}-${pair.baseTokenId}-${pair.quoteTokenId}-`;
  return countOfferIdsWithPrefix(collectCommittedMarketMakerOfferIds(account, mmEntityId), prefix);
};

const countMarketMakerOffersForHub = (env: RuntimeReplica, mmEntityId: string, hubEntityId: string): number => {
  const account = getAccountReplica(env, mmEntityId, hubEntityId);
  if (!account) return 0;
  const ownOfferIds = collectCommittedMarketMakerOfferIds(account, mmEntityId);
  for (const offerId of collectProposedOfferIds(account)) ownOfferIds.add(offerId);
  return countOfferIdsWithPrefix(ownOfferIds, `mm-${hubEntityId.slice(-6).toLowerCase()}-`);
};

export const countCommittedMarketMakerOffersForHub = (
  env: RuntimeReplica,
  mmEntityId: string,
  hubEntityId: string,
): number => {
  const account = getAccountReplica(env, mmEntityId, hubEntityId);
  if (!account) return 0;
  return countOfferIdsWithPrefix(
    collectCommittedMarketMakerOfferIds(account, mmEntityId),
    `mm-${hubEntityId.slice(-6).toLowerCase()}-`,
  );
};

export const isSameQuoteJobDepthReady = (env: RuntimeReplica, job: SameQuoteJob): boolean => {
  const account = getAccountReplica(env, job.context.entityId, job.hub.entityId);
  if (!hasCommittedAccountState(account)) return false;
  const specs = buildMarketMakerOfferSpecs(
    [job.hub.entityId],
    job.tokenIds,
    job.context.samePairIndex,
  );
  if (specs.length === 0) return true;
  const expectedByPair = new Map<string, number>();
  for (const spec of specs) {
    expectedByPair.set(spec.pairId, (expectedByPair.get(spec.pairId) || 0) + 1);
  }
  return buildDefaultEntitySwapPairs(job.tokenIds)
    .slice(job.context.samePairIndex, job.context.samePairIndex + 1)
    .every(pair => {
    const expected = expectedByPair.get(pair.pairId) || 0;
    return (
      expected > 0 &&
      countCommittedMarketMakerOffersForHubPair(env, job.context.entityId, job.hub.entityId, pair) === expected
    );
  });
};

export const hasCrossSpecBootstrapProgress = (
  env: RuntimeReplica,
  spec: MarketMakerOfferSpec,
): boolean => {
  const route = spec.crossJurisdiction;
  if (!route) return false;
  if (hasCommittedSourceAccountCrossOffer(env, route)) return true;
  if (hasPendingSourceAccountCrossOffer(env, route)) return true;
  // A committed `crossJurisdictionAuthorizations` entry is deliberately NOT
  // progress. It proves only that this MM signed the intent, never that the
  // route advanced, and nothing prunes it when the route dies — its one
  // `delete` is the success path in account-cross-j-followups.ts. Counting it
  // made every failed spec permanently ineligible: the bootstrap wave reported
  // candidateCount 0 and coverageGaps 0 with 135 offers still unsent and 110
  // specs "in progress", waiting for offers that could never arrive.
  //
  // The tempting argument for counting it is that `crossJurisdictionSwaps` is
  // populated on hub Entities only, so the `hasCrossRouteRegistered` check
  // below can never observe MM's own submission, and a remote source hub's
  // replica is usually absent from this MM's `env`. True, but the cost of a
  // premature "in flight" verdict is a stall. The bootstrap controller never
  // resubmits it: a missing Account transition is a loud consensus failure,
  // not permission to manufacture another EntityTx.
  if (hasCrossRouteRegistered(env, route.source.entityId, route.orderId)) return true;
  return hasCrossRouteRegistered(env, route.source.counterpartyEntityId, route.orderId);
};

export const countCrossSpecBootstrapProgress = (
  env: RuntimeReplica,
  specs: MarketMakerOfferSpec[],
): number => {
  let count = 0;
  for (const spec of specs) {
    if (hasCrossSpecBootstrapProgress(env, spec)) count += 1;
  }
  return count;
};

export const countCrossSpecBootstrapProgressByPair = (
  env: RuntimeReplica,
  specs: MarketMakerOfferSpec[],
): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const spec of specs) {
    if (!hasCrossSpecBootstrapProgress(env, spec)) continue;
    counts.set(spec.pairId, (counts.get(spec.pairId) || 0) + 1);
  }
  return counts;
};

export const countCrossSpecVisibleOffersByPair = (
  env: RuntimeReplica,
  specs: MarketMakerOfferSpec[],
): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const spec of specs) {
    if (!spec.crossJurisdiction || !hasMarketMakerCrossOffer(env, spec)) continue;
    counts.set(spec.pairId, (counts.get(spec.pairId) || 0) + 1);
  }
  return counts;
};

const countFinalizedCrossOffersByPair = (env: RuntimeReplica, specs: MarketMakerOfferSpec[]): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const spec of specs) {
    if (!spec.crossJurisdiction || !hasFinalizedMarketMakerCrossOffer(env, spec)) continue;
    counts.set(spec.pairId, (counts.get(spec.pairId) || 0) + 1);
  }
  return counts;
};

const crossSpecPairIds = (specs: MarketMakerOfferSpec[]): string[] =>
  Array.from(new Set(specs.map(spec => spec.pairId).filter(Boolean))).sort(compareStableText);

export const countCrossPairCoverageGaps = (env: RuntimeReplica, specs: MarketMakerOfferSpec[]): number => {
  const finalizedByPair = countFinalizedCrossOffersByPair(env, specs);
  return crossSpecPairIds(specs).filter(pairId => (finalizedByPair.get(pairId) || 0) === 0).length;
};

const requireCommittedMarketMakerRole = (
  env: RuntimeReplica,
  entityId: string,
): AccountRoleEvidence => {
  const replica = getEntityReplicaById(env, entityId);
  if (!replica) throw new Error(`MM_ROLE_COMMITTED_REPLICA_MISSING:${entityId}`);
  return {
    entityId: entityId.toLowerCase(),
    isHub: replica.state.profile.isHub === true,
    source: 'committed-profile',
  };
};

const requireVerifiedMarketMakerHubRole = (
  env: RuntimeReplica,
  entityId: string,
): AccountRoleEvidence => {
  const normalized = entityId.toLowerCase();
  const profile = (env.gossip?.getProfiles?.() || []).find(
    candidate => String(candidate.entityId || '').toLowerCase() === normalized,
  );
  if (!profile || typeof profile.metadata?.isHub !== 'boolean') {
    throw new Error(`MM_HUB_ROLE_VERIFIED_PROFILE_MISSING:${normalized}`);
  }
  const committed = getEntityReplicaById(env, normalized);
  return canonicalAccountRoleEvidence(
    { entityId: normalized, isHub: profile.metadata.isHub, source: 'verified-gossip-profile' },
    normalized,
    committed ? committed.state.profile.isHub === true : undefined,
  );
};

export const ensureMarketMakerHubConnectivity = async (
  env: RuntimeReplica,
  mmEntityId: string,
  mmSignerId: string,
  hubEntityIds: string[],
  tokenIds: number[],
  budget: MarketMakerConnectivityBudget,
): Promise<boolean> => {
  // Route readiness is checked per Hub before a financial command exists.
  // Waiting for the next producer tick is not a delivery retry: no RuntimeInput
  // was committed and no AccountInput was emitted. Once committed, an envelope
  // is attempted exactly once on this already-open authenticated direct route.
  // An offline Hub waits alone; it never reports work done for the others.
  const routedHubEntityIds = selectMarketMakerRoutedHubEntityIds(env, hubEntityIds);
  const localCreditInputsByEntity = new Map<string, EntityInput>();
  const marketMakerRole = requireCommittedMarketMakerRole(env, mmEntityId);
  const deriveMarketMakerAccountWatchSeed = (counterpartyId: string): string =>
    deriveAccountWatchSeed({
      runtimeSeed: env.runtimeSeed ?? '',
      runtimeId: env.runtimeId ?? null,
      entityId: mmEntityId,
      counterpartyId,
    });
  const pushLocalConnectivityTx = (
    entityId: string,
    signerId: string,
    tx: NonNullable<EntityInput['entityTxs']>[number],
  ): boolean => {
    if (budget.remainingTxs <= 0) return false;
    pushMarketMakerEntityTx(localCreditInputsByEntity, entityId, signerId, tx);
    budget.remainingTxs = Math.max(0, budget.remainingTxs - 1);
    return true;
  };

  collectOpenAccountInputs: for (const hubEntityId of routedHubEntityIds) {
    const hubRole = requireVerifiedMarketMakerHubRole(env, hubEntityId);
    const mmAccount = getAccountReplica(env, mmEntityId, hubEntityId);
    const hasPendingConsensus = Boolean(mmAccount?.pendingFrame) || Number(mmAccount?.mempool?.length || 0) > 0;
    if (shouldInitiateMarketMakerAccountOpen({
      hasAccount: Boolean(mmAccount),
      hasPendingConsensus,
      hasQueuedOpen: hasQueuedOpenAccount(env, mmEntityId, hubEntityId),
    })) {
      const [openTokenId = 1, ...extraCreditTokenIds] = normalizePositiveTokenIds(tokenIds);
      const connectivityTxs: NonNullable<EntityInput['entityTxs']> = [
        {
          type: 'openAccount' as const,
          data: {
            targetEntityId: hubEntityId,
            disputeConfig: defaultAccountDisputeConfigForRoleEvidence(
              marketMakerRole,
              hubRole,
              new Map([[marketMakerRole.entityId, marketMakerRole.isHub]]),
            ),
            watchSeed: deriveMarketMakerAccountWatchSeed(hubEntityId),
            tokenId: openTokenId,
            creditAmount: getBootstrapCreditAmount(openTokenId),
          },
        },
        ...extraCreditTokenIds.map(tokenId => ({
          type: 'extendCredit' as const,
          data: {
            counterpartyEntityId: hubEntityId,
            tokenId,
            amount: getBootstrapCreditAmount(tokenId),
          },
        })),
      ];
      for (const tx of connectivityTxs) {
        if (!pushLocalConnectivityTx(mmEntityId, mmSignerId, tx)) {
          break collectOpenAccountInputs;
        }
      }
    }
  }

  collectCreditInputs: for (const hubEntityId of routedHubEntityIds) {
    const mmAccount = getAccountReplica(env, mmEntityId, hubEntityId);
    const hasPendingConsensus = Boolean(mmAccount?.pendingFrame) || Number(mmAccount?.mempool?.length || 0) > 0;
    if (hasPendingConsensus) continue;
    if (!mmAccount) continue;

    for (const tokenId of tokenIds) {
      const creditAmount = getBootstrapCreditAmount(tokenId);
      if (hasPairMutualCredit(env, mmEntityId, hubEntityId, tokenId, creditAmount)) continue;
      if (hasQueuedExtendCredit(env, mmEntityId, hubEntityId, tokenId, creditAmount)) continue;
      // extendCredit sets only the MM's own grant. A Hub that lowered its grant,
      // or fills that consumed the Hub's out-capacity, leave that grant intact;
      // re-sending the same set-semantics limit is a no-op that blocks quoting.
      if (getCreditGrantedByEntity(mmAccount, mmEntityId, tokenId) >= creditAmount) continue;
      if (
        !pushLocalConnectivityTx(mmEntityId, mmSignerId, {
          type: 'extendCredit',
          data: {
            counterpartyEntityId: hubEntityId,
            tokenId,
            amount: creditAmount,
          },
        })
      ) {
        break collectCreditInputs;
      }
    }
  }

  const localCreditInputs = Array.from(localCreditInputsByEntity.values());
  if (localCreditInputs.length > 0) {
    enqueueRuntimeInput(env, { runtimeTxs: [], entityInputs: localCreditInputs });
    await yieldMarketMakerApi();
    return true;
  }
  return false;
};

const isMarketMakerConnectivityReady = (
  env: RuntimeReplica,
  mmEntityId: string,
  hubEntityIds: string[],
  tokenIds: number[],
): boolean =>
  hubEntityIds.every(hubEntityId => {
    const account = getAccountReplica(env, mmEntityId, hubEntityId);
    if (!hasCommittedAccountState(account)) return false;
    return tokenIds.every(tokenId =>
      hasPairMutualCredit(env, mmEntityId, hubEntityId, tokenId, getBootstrapCreditAmount(tokenId)),
    );
  });

// Hubs run a 1 bps taker fee (daemon-control default). Every MM offer signs the
// Hub's gossip-advertised fee into maxFee, so cap it instead of authorizing any
// self-declared fee up to 99.99% of wantAmount.
const MARKET_MAKER_MAX_HUB_SWAP_FEE_BPS = 10;

type MarketMakerHubSwapFee =
  | Readonly<{ kind: 'accepted'; feeBps: number }>
  | Readonly<{
      kind: 'skipped';
      code: 'MM_HUB_SWAP_FEE_PROFILE_MISSING' | 'MM_HUB_SWAP_FEE_MISSING' | 'MM_HUB_SWAP_FEE_ABOVE_CAP';
      feeBps: unknown;
    }>;

const readMarketMakerHubSwapFee = (env: RuntimeReplica, hubEntityId: string): MarketMakerHubSwapFee => {
  const profile = (env.gossip?.getProfiles?.() || []).find(
    candidate => String(candidate.entityId || '').toLowerCase() === hubEntityId,
  );
  if (!profile || profile.metadata?.isHub !== true) {
    return { kind: 'skipped', code: 'MM_HUB_SWAP_FEE_PROFILE_MISSING', feeBps: null };
  }
  const feeBps = profile.metadata.swapTakerFeeBps;
  if (feeBps === undefined || !Number.isSafeInteger(feeBps) || feeBps < 0) {
    return { kind: 'skipped', code: 'MM_HUB_SWAP_FEE_MISSING', feeBps: feeBps ?? null };
  }
  if (feeBps > MARKET_MAKER_MAX_HUB_SWAP_FEE_BPS) {
    return { kind: 'skipped', code: 'MM_HUB_SWAP_FEE_ABOVE_CAP', feeBps };
  }
  return { kind: 'accepted', feeBps };
};

// Planning runs every bootstrap pass; log a skipped Hub once per changed reason.
const loggedSkippedHubSwapFees = new Map<string, string>();

const resolveMarketMakerHubSwapFeeBps = (env: RuntimeReplica, hubEntityId: string): number | null => {
  const fee = readMarketMakerHubSwapFee(env, hubEntityId);
  if (fee.kind === 'accepted') {
    loggedSkippedHubSwapFees.delete(hubEntityId);
    return fee.feeBps;
  }
  const reason = `${fee.code}:${String(fee.feeBps)}`;
  if (loggedSkippedHubSwapFees.get(hubEntityId) !== reason) {
    loggedSkippedHubSwapFees.set(hubEntityId, reason);
    nodeLog.warn('quotes.hub_skipped', {
      hubEntityId,
      code: fee.code,
      feeBps: String(fee.feeBps),
      maxFeeBps: MARKET_MAKER_MAX_HUB_SWAP_FEE_BPS,
    });
  }
  return null;
};

/**
 * Build quote commands without scheduling Runtime work.
 *
 * Bootstrap owns the scheduling boundary: it combines every MM Entity into
 * one RuntimeInput, so all `placeSwapOffer` commands first fill their Account
 * mempools and the Entity end-of-input flush proposes every touched Account
 * exactly once. Never reintroduce per-Hub enqueue/wait loops here; they turn a
 * deterministic batch into hundreds of Runtime/Entity frames.
 */
export const planMarketMakerQuoteEntityInputs = (
  env: RuntimeReplica,
  mmEntityId: string,
  mmSignerId: string,
  hubEntityIds: string[],
  tokenIds: number[],
  maxOffersPerAccount = MARKET_MAKER_OFFERS_PER_ACCOUNT_PER_TICK,
  maxNewOffersTotal = MARKET_MAKER_MAX_NEW_OFFERS_PER_TICK,
  samePairIndex?: number,
): EntityInput[] => {
  if (hubEntityIds.length === 0) return [];
  const quoteReadyHubEntityIds = selectMarketMakerRoutedHubEntityIds(env, hubEntityIds).filter(hubEntityId =>
    isMarketMakerConnectivityReady(env, mmEntityId, [hubEntityId], tokenIds),
  );
  if (quoteReadyHubEntityIds.length === 0) {
    return [];
  }
  const desiredOffers = buildMarketMakerOfferSpecs(
    quoteReadyHubEntityIds,
    tokenIds,
    samePairIndex,
  );
  const grouped = new Map<string, MarketMakerOfferSpec[]>();
  for (const spec of desiredOffers) {
    const arr = grouped.get(spec.hubEntityId) ?? [];
    arr.push(spec);
    grouped.set(spec.hubEntityId, arr);
  }

  const entityInputsByEntitySigner = new Map<string, EntityInput>();
  let remainingNewOffers = Math.max(1, Math.floor(maxNewOffersTotal));
  const groupedEntries = Array.from(grouped.entries()).sort(
    (left, right) =>
      countMarketMakerOffersForHub(env, mmEntityId, left[0]) -
        countMarketMakerOffersForHub(env, mmEntityId, right[0]) || compareStableText(left[0], right[0]),
  );

  for (const [hubEntityId, specs] of groupedEntries) {
    if (remainingNewOffers <= 0) break;
    const account = getAccountReplica(env, mmEntityId, hubEntityId);
    if (!account) continue;
    if (String(account.status || 'active') !== 'active') continue;
    if (!isAccountWriteLaneIdle(account)) continue;

    const existingOfferIds = collectOfferIdsForAccount(account);
    for (const offerId of collectQueuedSwapOfferIds(env, mmEntityId, hubEntityId)) {
      existingOfferIds.add(offerId);
    }
    const remainingOpenSlots = Math.max(0, LIMITS.MAX_ACCOUNT_SWAP_OFFERS - existingOfferIds.size);
    const allowedNewOffers = Math.min(
      Math.max(1, Math.floor(maxOffersPerAccount)),
      remainingOpenSlots,
      remainingNewOffers,
    );
    if (allowedNewOffers <= 0) continue;
    const hubSwapFeeBps = resolveMarketMakerHubSwapFeeBps(env, hubEntityId);
    if (hubSwapFeeBps === null) continue;
    const missing = specs
      .filter(spec => !existingOfferIds.has(spec.offerId))
      .filter(
        spec =>
          hasPairMutualCredit(env, mmEntityId, hubEntityId, spec.giveTokenId, spec.giveAmount) &&
          hasPairMutualCredit(env, mmEntityId, hubEntityId, spec.wantTokenId, spec.wantAmount),
      )
      .slice(0, allowedNewOffers);
    if (missing.length === 0) continue;
    for (const spec of missing) {
      const swapNetAuthorization = deriveSwapNetAuthorization(spec.wantAmount, hubSwapFeeBps);
      pushMarketMakerEntityTx(entityInputsByEntitySigner, mmEntityId, mmSignerId, {
        type: 'placeSwapOffer' as const,
        data: {
          counterpartyEntityId: spec.hubEntityId,
          offerId: spec.offerId,
          giveTokenId: spec.giveTokenId,
          giveTokenDecimals: getTokenInfo(spec.giveTokenId).decimals,
          giveAmount: spec.giveAmount,
          wantTokenId: spec.wantTokenId,
          wantTokenDecimals: getTokenInfo(spec.wantTokenId).decimals,
          wantAmount: spec.wantAmount,
          ...swapNetAuthorization,
          priceTicks: spec.priceTicks,
        },
      });
    }
    remainingNewOffers -= missing.length;
  }

  return Array.from(entityInputsByEntitySigner.values()).sort(
    (left, right) =>
      compareStableText(left.entityId, right.entityId) ||
      compareStableText(String(left.signerId || ''), String(right.signerId || '')),
  );
};

export const mergeMarketMakerQuoteEntityInputs = (
  batches: readonly (readonly EntityInput[])[],
): EntityInput[] => {
  const merged = new Map<string, EntityInput & { entityTxs: NonNullable<EntityInput['entityTxs']> }>();
  for (const input of batches.flat()) {
    const key = `${normalizeEntityRef(input.entityId)}:${normalizeEntityRef(String(input.signerId || ''))}`;
    const existing = merged.get(key);
    if (existing) {
      existing.entityTxs.push(...(input.entityTxs ?? []));
    } else {
      merged.set(key, {
        entityId: input.entityId,
        signerId: input.signerId,
        entityTxs: [...(input.entityTxs ?? [])],
      });
    }
  }
  return [...merged.values()].sort(
    (left, right) =>
      compareStableText(left.entityId, right.entityId) ||
      compareStableText(String(left.signerId || ''), String(right.signerId || '')),
  );
};

export const maintainMarketMakerQuotes = async (
  env: RuntimeReplica,
  mmEntityId: string,
  mmSignerId: string,
  hubEntityIds: string[],
  tokenIds: number[],
  maxOffersPerAccount = MARKET_MAKER_OFFERS_PER_ACCOUNT_PER_TICK,
  maxNewOffersTotal = MARKET_MAKER_MAX_NEW_OFFERS_PER_TICK,
  connectivityBudget: MarketMakerConnectivityBudget = { remainingTxs: MARKET_MAKER_CONNECTIVITY_MAX_TXS_PER_TICK },
  shouldContinue: () => boolean = () => true,
  samePairIndex?: number,
): Promise<boolean> => {
  if (hubEntityIds.length === 0) return false;
  if (!shouldContinue()) return false;
  if (await ensureMarketMakerHubConnectivity(env, mmEntityId, mmSignerId, hubEntityIds, tokenIds, connectivityBudget)) {
    return true;
  }
  if (!shouldContinue()) return false;
  const entityInputs = planMarketMakerQuoteEntityInputs(
    env,
    mmEntityId,
    mmSignerId,
    hubEntityIds,
    tokenIds,
    maxOffersPerAccount,
    maxNewOffersTotal,
    samePairIndex,
  );
  if (entityInputs.length > 0) {
    if (!shouldContinue()) return false;
    enqueueRuntimeInput(env, {
      runtimeTxs: [],
      entityInputs,
    });
    await yieldMarketMakerApi();
    return true;
  }
  return false;
};

/**
 * A route record only counts once it has actually left `intent`. A record
 * parked at `intent` proves the submission was accepted somewhere, never that
 * it advanced, and nothing prunes it when the route dies — so counting its mere
 * presence as bootstrap progress made a dead spec permanently ineligible for
 * resubmission. That is the same premature "in flight" verdict that already had
 * to be removed for `crossJurisdictionAuthorizations`, reached through a second
 * door: the wave reported candidateCount 0 and coverageGaps 0 while 135 offers
 * were still unsent.
 */
export const hasCrossRouteRegistered = (env: RuntimeReplica, entityId: string, orderId: string): boolean => {
  const replica = getEntityReplicaById(env, entityId);
  const route = replica?.state?.crossJurisdictionSwaps?.get(orderId);
  return Boolean(route && route.status !== 'intent');
};

const isMatchingCrossOfferRoute = (
  candidate: CrossJurisdictionSwapRoute | null | undefined,
  expected: CrossJurisdictionSwapRoute,
): boolean => {
  if (!candidate) return false;
  return (
    String(candidate.orderId || '') === String(expected.orderId || '') &&
    String(candidate.routeHash || '').toLowerCase() === String(expected.routeHash || '').toLowerCase()
  );
};

const hasCommittedSourceAccountCrossOffer = (env: RuntimeReplica, route: CrossJurisdictionSwapRoute): boolean => {
  const account = getAccountReplica(env, route.source.entityId, route.source.counterpartyEntityId);
  if (!account) return false;
  const committed = account.state.swapOffers?.get(route.orderId);
  return isMatchingCrossOfferRoute(committed?.crossJurisdiction, route);
};

const hasPendingSourceAccountCrossOffer = (env: RuntimeReplica, route: CrossJurisdictionSwapRoute): boolean => {
  const account = getAccountReplica(env, route.source.entityId, route.source.counterpartyEntityId);
  if (!account) return false;
  const pendingTxs = [...(account.mempool ?? []), ...(account.pendingFrame?.accountTxs ?? [])];
  return pendingTxs.some(
    tx =>
      tx?.type === 'swap_offer' &&
      String(tx.data?.offerId || '') === route.orderId &&
      isMatchingCrossOfferRoute(tx.data?.crossJurisdiction, route),
  );
};

const hasSourceAccountCrossOffer = (env: RuntimeReplica, route: CrossJurisdictionSwapRoute): boolean =>
  hasCommittedSourceAccountCrossOffer(env, route) || hasPendingSourceAccountCrossOffer(env, route);

const getCommittedSourceAccountCrossOffer = (
  env: RuntimeReplica,
  route: CrossJurisdictionSwapRoute,
): SwapOffer | null => {
  const account = getAccountReplica(env, route.source.entityId, route.source.counterpartyEntityId);
  const committed = account?.state.swapOffers?.get(route.orderId);
  return isMatchingCrossOfferRoute(committed?.crossJurisdiction, route) ? (committed ?? null) : null;
};

export const collectPendingCrossRequestOrderIds = (env: RuntimeReplica, entityId: string): Set<string> => {
  const normalizedEntityId = normalizeEntityRef(entityId);
  const ids = new Set<string>();
  const replica = getEntityReplicaById(env, normalizedEntityId);
  for (const orderId of replica?.state?.crossJurisdictionSwaps?.keys?.() ?? []) {
    if (orderId) ids.add(String(orderId));
  }
  return ids;
};

export const hasMarketMakerCrossOffer = (env: RuntimeReplica, spec: MarketMakerOfferSpec): boolean => {
  const route = spec.crossJurisdiction;
  if (!route) return false;
  if (hasSourceAccountCrossOffer(env, route)) return true;
  if (hasCrossRouteRegistered(env, route.source.entityId, route.orderId)) return true;
  const bookOwnerEntityId = crossJurisdictionBookOwnerRef(route);
  const bookOwner = bookOwnerEntityId ? getEntityReplicaById(env, bookOwnerEntityId)?.state : null;
  return Boolean(bookOwner && hasCrossJurisdictionBookOrder(bookOwner, route));
};

export const hasFinalizedMarketMakerCrossOffer = (env: RuntimeReplica, spec: MarketMakerOfferSpec): boolean => {
  const route = spec.crossJurisdiction;
  if (!route) return false;
  return Boolean(getCommittedSourceAccountCrossOffer(env, route));
};

export const hasUncommittedMarketMakerCrossOffer = (
  env: RuntimeReplica,
  specs: readonly MarketMakerOfferSpec[],
): boolean => specs.some(spec =>
  hasMarketMakerCrossOffer(env, spec) && !hasFinalizedMarketMakerCrossOffer(env, spec));

export const hasMarketMakerAccountBacklog = (env: RuntimeReplica, entityId: string, hubEntityId: string): boolean => {
  const account = getAccountReplica(env, entityId, hubEntityId);
  return Boolean(account?.pendingFrame) || Number(account?.mempool?.length || 0) > 0;
};

export const hasMarketMakerRuntimeBacklog = (env: RuntimeReplica): boolean => {
  const runtimeMempool = env.runtimeMempool;
  return runtimeBacklogBlocksMarketMakerQuotes({
    processing: Boolean(env.infrastructure?.processingPromise),
    runtimeTxs: Number(runtimeMempool?.runtimeTxs?.length || 0),
    entityInputs: Number(runtimeMempool?.entityInputs?.length || 0),
    inFlightEntityInputs: Number(env.infrastructure?.inFlightEntityInputs || 0),
    jInputs: Number(runtimeMempool?.jInputs?.length || 0),
  });
};

export const getMarketMakerRuntimeBacklogSnapshot = (
  env: RuntimeReplica,
  options: { includeQueuedEntityInputs?: boolean } = {},
): Record<string, unknown> => {
  const snapshot: Record<string, unknown> = {
    processing: Boolean(env.infrastructure?.processingPromise),
    runtimeTxs: Number(env.runtimeMempool?.runtimeTxs?.length || 0),
    entityInputs: Number(env.runtimeMempool?.entityInputs?.length || 0),
    inFlightEntityInputs: Number(env.infrastructure?.inFlightEntityInputs || 0),
    jInputs: Number(env.runtimeMempool?.jInputs?.length || 0),
  };
  if (options.includeQueuedEntityInputs === true) {
    snapshot['queuedEntityInputs'] = (env.runtimeMempool?.entityInputs ?? []).slice(0, 8).map(input => ({
      entityId: input.entityId,
      txCount: Number(input.entityTxs?.length || 0),
      txTypes: (input.entityTxs ?? []).slice(0, 16).map(tx => tx?.type ?? 'unknown'),
    }));
  }
  return snapshot;
};
