#!/usr/bin/env bun

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isRecord } from '../../../support/boundary-guards';
import { safeStringify } from '../../../protocol/serialization';

type HealthSmokeArgs = {
  baseUrl: string;
  operatorTokenFile: string | null;
  timeoutMs: number;
  allowDegraded: boolean;
  expectedHubs: number | null;
  expectedTowers: number | null;
  requireHubSelfRelay: boolean;
  expectedGitHead: string | null;
  expectedCodeHash: string | null;
  requireCleanSource: boolean;
  expectedChainIds: number[] | null;
  towerUrls: string[];
};

const RELEASED_RUNTIME = resolve(import.meta.dir, '../../../../ui/dist/runtime.js');

const ADVISORY_DEGRADED_REASONS = new Set([
  'bootstrapReserveTargets',
]);

type HealthFailureSignal = {
  category?: unknown;
  code?: unknown;
  message?: unknown;
  retryable?: unknown;
  fatal?: unknown;
};

type PublicHealthFailureSignal = {
  category: string | null;
  code: string;
  retryable: boolean;
  fatal: boolean;
};

type PublicDebugIncident = {
  code: string;
  count: number;
  fingerprint: string;
  runtimeId: string | null;
  state: string;
};

const publicHealthFailureSignal = (value: unknown): PublicHealthFailureSignal | null => {
  if (!isRecord(value)) return null;
  const code = String(value['code'] || '').trim();
  if (!code) return null;
  return {
    category: typeof value['category'] === 'string' ? value['category'] : null,
    code,
    retryable: value['retryable'] === true,
    fatal: value['fatal'] === true,
  };
};

const publicHealthFailureSignals = (failures: unknown): PublicHealthFailureSignal[] =>
  Array.isArray(failures)
    ? failures.map(publicHealthFailureSignal).filter((value): value is PublicHealthFailureSignal => value !== null)
    : [];

const splitUrlList = (value: string | undefined): string[] =>
  String(value || '')
    .split(',')
    .map(part => part.trim())
    .filter(Boolean);

export const parseExpectedChainIds = (raw: string | true | undefined): number[] | null => {
  if (raw === undefined) return null;
  const chainIds = String(raw).split(',').map(Number);
  if (chainIds.some(chainId => !Number.isSafeInteger(chainId) || chainId <= 0)) {
    throw new Error(`Invalid --expected-chain-ids=${String(raw)}`);
  }
  return chainIds;
};

/** An attached stack reports the ids its endpoints answered with; a testnet stack reports none and fails here. */
export const validateAttachedChains = (source: { attachedChainIds?: unknown } | undefined, expected: number[]): string[] => {
  const actual = source?.attachedChainIds;
  return Array.isArray(actual) && actual.length === expected.length && expected.every((chainId, index) => actual[index] === chainId)
    ? [] : [`ATTACHED_CHAIN_IDS_MISMATCH:expected=${expected.join(',')}:actual=${safeStringify(actual ?? null)}`];
};

const readPublicChainId = async (url: string, timeoutMs: number): Promise<number> => {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: safeStringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const payload = await response.json() as { result?: unknown };
  return Number(payload.result);
};

const parseArgs = (): HealthSmokeArgs => {
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  const towerUrls: string[] = [];
  for (let index = 2; index < process.argv.length; index += 1) {
    const current = process.argv[index];
    if (!current) continue;
    if (!current.startsWith('--')) {
      positional.push(current);
      continue;
    }
    const eqIdx = current.indexOf('=');
    const inlineKey = eqIdx >= 0 ? current.slice(0, eqIdx) : current;
    const inlineValue = eqIdx >= 0 ? current.slice(eqIdx + 1) : undefined;
    if (inlineValue !== undefined) {
      if (inlineKey === '--tower-url') {
        towerUrls.push(inlineValue);
        continue;
      }
      flags.set(inlineKey, inlineValue);
      continue;
    }
    const next = process.argv[index + 1];
    if (!next || next.startsWith('--')) {
      if (current === '--tower-url') {
        throw new Error('Missing value for --tower-url');
      }
      flags.set(current, true);
      continue;
    }
    if (current === '--tower-url') {
      towerUrls.push(next);
      index += 1;
      continue;
    }
    flags.set(current, next);
    index += 1;
  }
  const baseUrl = String(flags.get('--url') || positional[0] || process.env['XLN_PROD_HEALTH_URL'] || 'https://xln.finance').replace(/\/+$/, '');
  const timeoutMs = Math.max(1_000, Math.floor(Number(flags.get('--timeout-ms') || 15_000)));
  const expectedHubsRaw = flags.get('--expected-hubs') ?? process.env['XLN_EXPECTED_HUBS'];
  const expectedTowersRaw = flags.get('--expected-towers') ?? process.env['XLN_EXPECTED_TOWERS'];
  const expectedGitHeadRaw = flags.get('--expected-git-head') ?? process.env['XLN_EXPECTED_GIT_HEAD'];
  const expectedCodeHashRaw = flags.get('--expected-code-hash') ?? process.env['XLN_EXPECTED_CODE_HASH'];
  const expectedHubs = expectedHubsRaw === undefined ? null : Math.floor(Number(expectedHubsRaw));
  const expectedTowers = expectedTowersRaw === undefined ? null : Math.floor(Number(expectedTowersRaw));
  if (expectedHubs !== null && (!Number.isFinite(expectedHubs) || expectedHubs < 0)) {
    throw new Error(`Invalid --expected-hubs=${String(expectedHubsRaw)}`);
  }
  if (expectedTowers !== null && (!Number.isFinite(expectedTowers) || expectedTowers < 0)) {
    throw new Error(`Invalid --expected-towers=${String(expectedTowersRaw)}`);
  }
  if (expectedGitHeadRaw === true || expectedCodeHashRaw === true) {
    throw new Error('Missing value for deployed source fingerprint');
  }
  const expectedGitHead = String(expectedGitHeadRaw || '').trim() || null;
  const expectedCodeHash = String(expectedCodeHashRaw || '').trim() || null;
  const requireSourceMatch = flags.has('--require-source-match') || process.env['XLN_REQUIRE_SOURCE_MATCH'] === '1';
  if (requireSourceMatch && (!expectedGitHead || !expectedCodeHash)) {
    throw new Error('PROD_HEALTH_EXPECTED_SOURCE_REQUIRED');
  }
  return {
    baseUrl,
    operatorTokenFile: String(flags.get('--operator-token-file') || process.env['XLN_PROD_HEALTH_OPERATOR_TOKEN_FILE'] || '').trim() || null,
    timeoutMs,
    allowDegraded: flags.has('--allow-degraded'),
    expectedHubs,
    expectedTowers,
    requireHubSelfRelay: flags.has('--require-hub-self-relay') || process.env['XLN_REQUIRE_HUB_SELF_RELAY'] === '1',
    expectedGitHead,
    expectedCodeHash,
    requireCleanSource: flags.has('--require-clean-source') || process.env['XLN_REQUIRE_CLEAN_SOURCE'] === '1',
    expectedChainIds: parseExpectedChainIds(flags.get('--expected-chain-ids')),
    towerUrls: [
      ...towerUrls,
      ...splitUrlList(process.env['XLN_CAPPED_TESTNET_TOWER_URLS']),
      ...splitUrlList(process.env['XLN_WATCHTOWER_PUBLIC_URLS']),
      ...splitUrlList(process.env['XLN_CAPPED_TESTNET_TOWER_URL']),
      ...splitUrlList(process.env['XLN_WATCHTOWER_PUBLIC_URL']),
    ],
  };
};

export const readProdHealthOperatorToken = (path: string | null): string | null => {
  if (path === null) return null;
  const token = readFileSync(path, 'utf8').trim();
  if (token.length < 32 || !/^[\x21-\x7e]+$/.test(token)) throw new Error('PROD_HEALTH_OPERATOR_TOKEN_INVALID');
  return token;
};

/** A supplied capability stays on the explicitly selected API origin, never a redirect or tower. */
export const prodHealthRequestOptions = (url: string, operatorToken: string | null): RequestInit => {
  if (operatorToken === null) return {};
  const target = new URL(url);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname);
  if (
    target.username ||
    target.password ||
    (target.protocol !== 'https:' && !(target.protocol === 'http:' && loopback))
  ) {
    throw new Error('PROD_HEALTH_OPERATOR_TRANSPORT_REQUIRES_TLS_OR_LOOPBACK');
  }
  return { headers: { authorization: `Bearer ${operatorToken}` }, redirect: 'error' };
};

const fetchWithTimeout = async (
  url: string,
  timeoutMs: number,
  operatorToken: string | null = null,
): Promise<Response> => {
  const options = prodHealthRequestOptions(url, operatorToken);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (controller.signal.aborted) {
      throw new Error(`PROD_HEALTH_FETCH_TIMEOUT:url=${url}:timeoutMs=${timeoutMs}:cause=${detail}`);
    }
    throw new Error(`PROD_HEALTH_FETCH_FAILED:url=${url}:cause=${detail}`);
  } finally {
    clearTimeout(timer);
  }
};

function requireCondition(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const readPublicFile = async (url: string, type: string, timeoutMs: number): Promise<Buffer> => {
  const response = await fetchWithTimeout(url, timeoutMs);
  requireCondition(response.ok, `${url} HTTP ${response.status}`);
  const actual = response.headers.get('content-type') || '';
  requireCondition(actual.includes(type), `${url} content-type is not ${type}: ${actual}`);
  return Buffer.from(await response.arrayBuffer());
};

/** A wallet of another build can sign wrong state, so a named release must also be the wallet people open. */
export const checkPublicWallet = async (baseUrl: string, releasedRuntime: string | null, timeoutMs: number): Promise<string> => {
  const page = (await readPublicFile(`${baseUrl}/ui/`, 'text/html', timeoutMs)).toString('utf8');
  const entry = /src="(\/ui\/assets\/[^"]+\.js)"/.exec(page)?.[1];
  requireCondition(entry, `${baseUrl}/ui/ names no script under /ui/assets/`);
  await readPublicFile(`${baseUrl}${entry}`, 'javascript', timeoutMs);
  const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
  const actual = sha256(await readPublicFile(`${baseUrl}/ui/runtime.js`, 'javascript', timeoutMs));
  if (releasedRuntime !== null) {
    const released = sha256(readFileSync(releasedRuntime));
    requireCondition(actual === released, `PUBLIC_WALLET_RUNTIME_MISMATCH:released=${released}:actual=${actual}`);
  }
  return actual;
};

const readMetric = (metrics: string, name: string): number | null => {
  const line = metrics
    .split(/\r?\n/)
    .find(candidate => candidate.startsWith(`${name} `));
  if (!line) return null;
  const value = Number(line.trim().split(/\s+/)[1]);
  return Number.isFinite(value) ? value : null;
};

const readDiagnosticMetricLines = (metrics: string): string[] => {
  const prefixes = [
    'xln_core_ok',
    'xln_system_ok',
    'xln_relay_clients',
    'xln_relay_external_clients',
    'xln_child_online',
    'xln_hub_online',
    'xln_hub_self_relay_presence',
    'xln_hub_mesh_ok',
    'xln_market_maker_ok',
    'xln_custody_ok',
    'xln_bootstrap_reserves_ok',
  ];
  return metrics
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => prefixes.some(prefix => line === prefix || line.startsWith(`${prefix} `) || line.startsWith(`${prefix}{`)));
};

type HubTopologyHealth = {
  hubs?: Array<{ name?: string; online?: boolean; selfRelayPresence?: boolean }>;
};

export const validateHubTopology = (
  health: HubTopologyHealth,
  options: { expectedHubs: number | null; requireHubSelfRelay: boolean },
): string[] => {
  const hubs = Array.isArray(health.hubs) ? health.hubs : [];
  const errors: string[] = [];
  if (options.expectedHubs !== null && hubs.length !== options.expectedHubs) {
    errors.push(`EXPECTED_HUB_COUNT_MISMATCH: expected=${options.expectedHubs} actual=${hubs.length}`);
  }
  const offline = hubs.filter(hub => hub.online !== true).map(hub => String(hub.name || 'unknown'));
  if (offline.length > 0) {
    errors.push(`HUBS_OFFLINE: ${offline.join(',')}`);
  }
  if (options.requireHubSelfRelay) {
    const missing = hubs.filter(hub => hub.selfRelayPresence !== true).map(hub => String(hub.name || 'unknown'));
    if (missing.length > 0) {
      errors.push(`HUB_SELF_RELAY_MISSING: ${missing.join(',')}`);
    }
  }
  return errors;
};

export const buildTowerHealthUrl = (rawTowerUrl: string): string => {
  const trimmed = String(rawTowerUrl || '').trim();
  if (!trimmed) throw new Error('TOWER_URL_EMPTY');
  const parsed = new URL(trimmed);
  if (parsed.pathname === '/api/watchtower-proxy') return parsed.toString();
  if (parsed.pathname === '/api/tower/healthz' || parsed.pathname === '/healthz') {
    return parsed.toString();
  }
  return new URL('/api/tower/healthz', `${parsed.toString().replace(/\/+$/, '')}/`).toString();
};

const validateTowerHealth = async (towerUrl: string, timeoutMs: number): Promise<Record<string, unknown>> => {
  const healthUrl = buildTowerHealthUrl(towerUrl);
  const response = await fetchWithTimeout(healthUrl, timeoutMs);
  requireCondition(response.ok, `tower health HTTP ${response.status}: ${healthUrl}`);
  const payload = await response.json() as Record<string, unknown>;
  requireCondition(payload['ok'] === true, `tower health ok is not true: ${safeStringify(payload)}`);
  requireCondition(payload['service'] === 'xln-watchtower', `tower service is not xln-watchtower: ${safeStringify(payload)}`);
  return payload;
};

export const buildProdHealthFailureSummary = (
  health: {
    coreOk?: boolean;
    systemOk?: boolean;
    degraded?: unknown[];
    failures?: HealthFailureSignal[];
    relay?: { clientCount?: number; activeClientCount?: number };
    storage?: { ok?: boolean };
    hubMesh?: { ok?: boolean };
    marketMaker?: { ok?: boolean; startupPhase?: string | null; cross?: { applicable?: boolean; ok?: boolean; expectedRoutes?: number } };
    custody?: { ok?: boolean };
    hubs?: Array<{ name?: string; online?: boolean; selfRelayPresence?: boolean }>;
  },
  metrics = '',
): string => safeStringify({
  coreOk: health.coreOk,
  systemOk: health.systemOk,
  degraded: health.degraded,
  failures: publicHealthFailureSignals(health.failures),
  relayClientCount: health.relay?.clientCount ?? health.relay?.activeClientCount ?? null,
  storageOk: health.storage?.ok ?? null,
  hubMeshOk: health.hubMesh?.ok ?? null,
  marketMakerOk: health.marketMaker?.ok ?? null,
  startupPhase: health.marketMaker?.startupPhase ?? null,
  cross: health.marketMaker?.cross
    ? {
        applicable: health.marketMaker.cross.applicable ?? null,
        ok: health.marketMaker.cross.ok ?? null,
        expectedRoutes: health.marketMaker.cross.expectedRoutes ?? null,
      }
    : null,
  custodyOk: health.custody?.ok ?? null,
  hubs: Array.isArray(health.hubs)
    ? health.hubs.map(hub => ({
        name: hub.name ?? null,
        online: hub.online ?? null,
        selfRelayPresence: hub.selfRelayPresence ?? null,
      }))
    : [],
  diagnosticMetrics: readDiagnosticMetricLines(metrics),
});

export const getFatalDegradedReasons = (degraded: unknown): string[] => {
  if (!Array.isArray(degraded)) return [];
  return degraded
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .filter((reason) => !ADVISORY_DEGRADED_REASONS.has(reason));
};

export const getFatalHealthFailures = (failures: unknown): PublicHealthFailureSignal[] =>
  publicHealthFailureSignals(failures).filter(failure => failure.fatal === true);

export const getBlockingOpenIncidents = (incidents: unknown): PublicDebugIncident[] => {
  if (!Array.isArray(incidents)) return [];
  return incidents.flatMap((value): PublicDebugIncident[] => {
    if (!isRecord(value)) return [];
    const code = String(value['code'] || '').trim();
    const fingerprint = String(value['fingerprint'] || '').trim();
    const state = String(value['state'] || '').trim();
    if (!code || !fingerprint || !state || state === 'resolved') return [];
    const runtimeId = String(value['runtimeId'] || '').trim();
    return [{
      code,
      count: Math.max(1, Math.floor(Number(value['count'] || 1))),
      fingerprint,
      runtimeId: runtimeId || null,
      state,
    }];
  });
};

export const validateDeployedSource = (
  source: { gitHead?: unknown; codeHash?: unknown; dirty?: unknown } | undefined,
  expected: {
    gitHead: string | null;
    codeHash: string | null;
    requireClean: boolean;
  },
): string[] => {
  const errors: string[] = [];
  if (expected.gitHead !== null && source?.gitHead !== expected.gitHead) {
    errors.push(
      `DEPLOYED_GIT_HEAD_MISMATCH:expected=${expected.gitHead}:actual=${String(source?.gitHead || '')}`,
    );
  }
  if (expected.codeHash !== null && source?.codeHash !== expected.codeHash) {
    errors.push(
      `DEPLOYED_CODE_HASH_MISMATCH:expected=${expected.codeHash}:actual=${String(source?.codeHash || '')}`,
    );
  }
  if (expected.requireClean && source?.dirty !== false) {
    errors.push(`DEPLOYED_SOURCE_DIRTY:${String(source?.dirty)}`);
  }
  return errors;
};

const main = async (): Promise<void> => {
  const args = parseArgs();
  const operatorToken = readProdHealthOperatorToken(args.operatorTokenFile);
  const incidentsRes = await fetchWithTimeout(
    `${args.baseUrl}/api/debug/incidents?state=open&limit=1000`,
    args.timeoutMs,
    operatorToken,
  );
  requireCondition(incidentsRes.ok, `/api/debug/incidents HTTP ${incidentsRes.status}`);
  const incidentsPayload = await incidentsRes.json() as { ok?: unknown; incidents?: unknown };
  requireCondition(
    incidentsPayload.ok === true && Array.isArray(incidentsPayload.incidents),
    `/api/debug/incidents invalid response`,
  );
  const blockingIncidents = getBlockingOpenIncidents(incidentsPayload.incidents);
  requireCondition(
    blockingIncidents.length === 0,
    `OPEN_DEBUG_INCIDENTS_BLOCK_RELEASE:${safeStringify(blockingIncidents)}`,
  );

  const healthRes = await fetchWithTimeout(`${args.baseUrl}/api/health`, args.timeoutMs, operatorToken);
  requireCondition(healthRes.ok, `/api/health HTTP ${healthRes.status}`);
  const health = await healthRes.json() as {
    coreOk?: boolean;
    systemOk?: boolean;
    degraded?: unknown[];
    failures?: HealthFailureSignal[];
    storage?: { ok?: boolean };
    hubMesh?: { ok?: boolean };
    marketMaker?: { ok?: boolean; startupPhase?: string | null };
    custody?: { ok?: boolean };
    hubs?: Array<{ name?: string; online?: boolean; selfRelayPresence?: boolean }>;
    relay?: { clientCount?: number; activeClientCount?: number };
    source?: { gitHead?: unknown; codeHash?: unknown; dirty?: unknown; attachedChainIds?: unknown };
  };

  let metrics = '';
  let metricsHttpStatus: number | null = null;
  try {
    const diagnosticMetricsRes = await fetchWithTimeout(`${args.baseUrl}/api/metrics`, args.timeoutMs, operatorToken);
    metricsHttpStatus = diagnosticMetricsRes.status;
    if (diagnosticMetricsRes.ok) metrics = await diagnosticMetricsRes.text();
  } catch (error) {
    metrics = `metrics fetch failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  const healthSummary = buildProdHealthFailureSummary(health, metrics);

  const sourceErrors = validateDeployedSource(health.source, {
    gitHead: args.expectedGitHead,
    codeHash: args.expectedCodeHash,
    requireClean: args.requireCleanSource,
  });
  requireCondition(sourceErrors.length === 0, sourceErrors.join(';'));
  if (args.expectedChainIds !== null) {
    const chainErrors = validateAttachedChains(health.source, args.expectedChainIds);
    requireCondition(chainErrors.length === 0, chainErrors.join(';'));
    for (const [index, chainId] of args.expectedChainIds.entries()) {
      const path = index === 0 ? '/rpc' : `/rpc${index + 1}`;
      const actual = await readPublicChainId(`${args.baseUrl}${path}`, args.timeoutMs);
      requireCondition(actual === chainId, `PUBLIC_RPC_CHAIN_ID_MISMATCH:${path}:expected=${chainId}:actual=${actual}`);
    }
  }

  requireCondition(health.coreOk === true, `health.coreOk is not true: ${healthSummary}`);
  requireCondition(health.systemOk === true, `health.systemOk is not true: ${healthSummary}`);
  const fatalFailures = getFatalHealthFailures(health.failures);
  requireCondition(
    fatalFailures.length === 0,
    `health.failures has fatal entries: ${safeStringify(fatalFailures)} ${healthSummary}`,
  );
  if (!args.allowDegraded) {
    const fatalDegraded = getFatalDegradedReasons(health.degraded);
    requireCondition(
      fatalDegraded.length === 0,
      `health.degraded has fatal entries: ${safeStringify(fatalDegraded)} (full=${safeStringify(health.degraded)})`,
    );
  }

  const topologyErrors = validateHubTopology(health, {
    expectedHubs: args.expectedHubs,
    requireHubSelfRelay: args.requireHubSelfRelay,
  });
  requireCondition(topologyErrors.length === 0, `hub topology invalid: ${topologyErrors.join('; ')} ${healthSummary}`);

  requireCondition(metricsHttpStatus !== null, `/api/metrics did not return a response: ${healthSummary}`);
  requireCondition(metricsHttpStatus >= 200 && metricsHttpStatus < 300, `/api/metrics HTTP ${metricsHttpStatus}: ${healthSummary}`);
  requireCondition(readMetric(metrics, 'xln_core_ok') === 1, 'xln_core_ok metric is not 1');
  requireCondition(readMetric(metrics, 'xln_system_ok') === 1, 'xln_system_ok metric is not 1');

  // A caller that names the released commit holds its web build; a plain health check has nothing to compare with.
  const walletRuntime = await checkPublicWallet(args.baseUrl, args.expectedGitHead === null ? null : RELEASED_RUNTIME, args.timeoutMs);

  const towerHealth = [];
  if (args.expectedTowers !== null) {
    requireCondition(
      args.towerUrls.length === args.expectedTowers,
      `tower URL count mismatch: expected=${args.expectedTowers} actual=${args.towerUrls.length}`,
    );
    for (const towerUrl of args.towerUrls) {
      towerHealth.push(await validateTowerHealth(towerUrl, args.timeoutMs));
    }
  }

  console.log('✅ prod-health-smoke passed');
  console.log(safeStringify({
    baseUrl: args.baseUrl,
    coreOk: health.coreOk,
    systemOk: health.systemOk,
    degraded: health.degraded,
    failures: publicHealthFailureSignals(health.failures),
    storageOk: health.storage?.ok ?? null,
    hubMeshOk: health.hubMesh?.ok ?? null,
    marketMakerOk: health.marketMaker?.ok ?? null,
    startupPhase: health.marketMaker?.startupPhase ?? null,
    expectedHubs: args.expectedHubs,
    hubCount: Array.isArray(health.hubs) ? health.hubs.length : null,
    expectedTowers: args.expectedTowers,
    towerCount: towerHealth.length,
    openIncidents: blockingIncidents.length,
    walletRuntime,
    source: health.source ?? null,
  }, 2));
};

if (import.meta.main) {
  main().catch((error) => {
    console.error('❌ prod-health-smoke failed:', error instanceof Error ? error.stack || error.message : String(error));
    process.exit(1);
  });
}
