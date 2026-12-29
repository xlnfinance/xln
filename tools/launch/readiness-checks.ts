import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildTowerHealthUrl } from '../../core/scripts/operations/production/prod-health-smoke.ts';
import {
  isCanonicalFoundationBoard,
  type FoundationReleaseBoard,
} from '../../frontend/src/lib/releases/release-signature.ts';

export const EIP170_MAX_BYTECODE_BYTES = 24_576;
const HEADROOM_WARN_THRESHOLD_BYTES = Math.ceil(EIP170_MAX_BYTECODE_BYTES * 0.05); // 1,229 B (5%)
export const DEFAULT_TIMEOUT_MS = 10_000;
export const MIN_TIMEOUT_MS = 50;
export const MAX_TIMEOUT_MS = 120_000;
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB hard cap per HTTP body

const ZERO_EVM_ADDRESS = '0x0000000000000000000000000000000000000000';

export const CORE_CONTRACTS = [
  'Court',
  'HankoVerifier',
  'EntityRegistryOps',
  'EntityRegistry',
  'ClauseEvaluator',
  'DepositoryOps',
  'Depository',
  'HashLadderRegistry',
] as const;

const REQUIRED_SECURITY_HEADERS = [
  'strict-transport-security',
  'x-content-type-options',
  'content-security-policy',
  'referrer-policy',
] as const;

const ALLOWED_REFERRER_POLICIES = new Set([
  'no-referrer',
  'no-referrer-when-downgrade',
  'origin',
  'origin-when-cross-origin',
  'same-origin',
  'strict-origin',
  'strict-origin-when-cross-origin',
]);

type CheckStatus = 'pass' | 'warn' | 'fail';

export type ReadinessCheckResult = {
  id: string;
  scope: 'live' | 'local';
  status: CheckStatus;
  summary: string;
  details?: Record<string, unknown>;
};

export type ReadinessReport = {
  purpose: 'diagnostic';
  scope: Record<'local' | 'live' | 'watchtower', 'checked' | 'skipped'>;
  releaseDecision: 'not-evaluated';
  failOnWarn: boolean;
  /** Covers the selected checks and warning policy only. */
  ok: boolean;
  checkedAt: string;
  passCount: number;
  warnCount: number;
  failCount: number;
  checks: ReadinessCheckResult[];
};

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type LiveReadinessOptions = {
  siteUrl: string;
  topupUrl: string;
  watchtowerUrl?: string;
  timeoutMs?: number;
  fetchFn?: FetchLike;
};

export type LocalReadinessOptions = {
  repoRoot: string;
};

export type LaunchReadinessOptions = {
  live?: LiveReadinessOptions;
  local?: LocalReadinessOptions;
  failOnWarn?: boolean;
};

type JsonRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isNonZeroEvmAddress = (value: unknown): value is string =>
  typeof value === 'string'
  && /^0x[0-9a-fA-F]{40}$/.test(value)
  && value.toLowerCase() !== ZERO_EVM_ADDRESS;

const isValidRpcEndpoint = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) return false;
  if (/\s/.test(value)) return false;
  if (value.startsWith('/')) return !value.startsWith('//');
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'ws:' || parsed.protocol === 'wss:';
  } catch {
    return false;
  }
};

export const normalizeBaseHttpUrl = (raw: string, label: string): string => {
  if (typeof raw !== 'string' || raw.length === 0 || /\s/.test(raw)) {
    throw new Error(`INVALID_URL_FOR_${label}:${raw}`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`INVALID_URL_FOR_${label}:${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`UNSUPPORTED_PROTOCOL_FOR_${label}:${parsed.protocol}`);
  }
  if (raw.includes('?') || raw.includes('#') || parsed.search || parsed.hash || parsed.username || parsed.password) {
    throw new Error(`DISALLOWED_URL_PARTS_FOR_${label}:${parsed.origin}${parsed.pathname}`);
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
};

const watchtowerHealthUrl = (raw: string): string => {
  const base = normalizeBaseHttpUrl(raw, 'WATCHTOWER_URL');
  const { pathname } = new URL(base);
  // Use the production routes on the public site. A standalone tower serves /healthz at its own base.
  if (pathname === '/api/tower' || pathname === '/api/tower/healthz' || pathname === '/api/watchtower-proxy') {
    return buildTowerHealthUrl(base);
  }
  return pathname.endsWith('/healthz') ? base : `${base}/healthz`;
};

const assertValidTimeoutMs = (timeoutMs: number): number => {
  if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`INVALID_TIMEOUT_MS:${String(timeoutMs)}`);
  }
  return timeoutMs;
};

const formatError = (error: unknown): string => {
  if (error instanceof Error) return `${error.name}: ${error.message}`.slice(0, 240);
  return String(error).slice(0, 240);
};

const cancelBodyQuietly = async (response: Response): Promise<void> => {
  try {
    await response.body?.cancel();
  } catch {
    // Ignore cancel errors on already-closed or errored streams.
  }
};

const fetchWithTimeout = async (
  fetchFn: FetchLike,
  url: string,
  timeoutMs: number,
): Promise<Response> => {
  return await fetchFn(url, {
    method: 'GET',
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  });
};

const readBoundedText = async (response: Response, maxBytes: number): Promise<string> => {
  const rawLength = response.headers.get('content-length');
  if (rawLength !== null) {
    const parsedLength = Number(rawLength);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      await cancelBodyQuietly(response);
      throw new Error(`RESPONSE_TOO_LARGE:${parsedLength}>${maxBytes}`);
    }
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`RESPONSE_TOO_LARGE:${total}>${maxBytes}`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
};

const fetchJson = async (
  fetchFn: FetchLike,
  url: string,
  timeoutMs: number,
): Promise<{ status: number; body: unknown }> => {
  const response = await fetchWithTimeout(fetchFn, url, timeoutMs);
  if (response.status !== 200) {
    await cancelBodyQuietly(response);
    throw new Error(`HTTP_${response.status}`);
  }
  const text = await readBoundedText(response, MAX_RESPONSE_BYTES);
  const body = JSON.parse(text) as unknown;
  return { status: response.status, body };
};

/** Compute EIP-170 deployed bytecode length, normalizing 40-char Solidity link placeholders to 20 bytes. */
export const computeDeployedBytecodeBytes = (deployedBytecode: string): number => {
  const stripped = deployedBytecode.startsWith('0x') ? deployedBytecode.slice(2) : deployedBytecode;
  const normalized = stripped.replace(/__\$[0-9a-fA-F]{34}\$__/g, '0'.repeat(40));
  if (normalized.length === 0 || normalized.length % 2 !== 0) {
    throw new Error(`INVALID_DEPLOYED_BYTECODE_LENGTH:${normalized.length}`);
  }
  if (!/^[0-9a-fA-F]+$/.test(normalized)) {
    throw new Error('INVALID_DEPLOYED_BYTECODE_HEX');
  }
  return normalized.length / 2;
};

/** Canonical JSON serializer with recursively sorted object keys for deterministic ABI comparison. */
export const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) {
    return `[${value.map(item => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
    return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
};

const validateSecurityHeaderValue = (header: (typeof REQUIRED_SECURITY_HEADERS)[number], value: string): string | null => {
  if (header === 'strict-transport-security') {
    const match = value.match(/(?:^|;)\s*max-age\s*=\s*(\d+)\s*(?:;|$)/i);
    if (!match || Number(match[1]) <= 0) return `${header}=${value}`;
    return null;
  }
  if (header === 'x-content-type-options') {
    return value.toLowerCase() === 'nosniff' ? null : `${header}=${value}`;
  }
  if (header === 'content-security-policy') {
    const hasDefaultSrc = /(?:^|;)\s*default-src\s+([^;]+)/i.exec(value);
    const sources = hasDefaultSrc?.[1]?.trim().split(/\s+/).filter(Boolean) ?? [];
    if (sources.length === 0 || sources.includes('*')) return `${header}=${value.slice(0, 64)}`;
    return null;
  }
  const tokens = value.split(',').map(part => part.trim().toLowerCase()).filter(Boolean);
  if (tokens.length === 0 || !tokens.every(token => ALLOWED_REFERRER_POLICIES.has(token))) {
    return `${header}=${value}`;
  }
  return null;
};

const checkSecurityHeaders = async (
  id: string,
  url: string,
  fetchFn: FetchLike,
  timeoutMs: number,
): Promise<ReadinessCheckResult> => {
  try {
    const response = await fetchWithTimeout(fetchFn, url, timeoutMs);
    await cancelBodyQuietly(response);
    if (response.status !== 200) {
      return { id, scope: 'live', status: 'fail', summary: `${url} returned HTTP ${response.status}` };
    }
    const missing: string[] = [];
    const weak: string[] = [];
    for (const header of REQUIRED_SECURITY_HEADERS) {
      const val = response.headers.get(header)?.trim() ?? '';
      if (!val) {
        missing.push(header);
      } else {
        const issue = validateSecurityHeaderValue(header, val);
        if (issue) weak.push(issue);
      }
    }
    if (missing.length > 0 || weak.length > 0) {
      const parts: string[] = [];
      if (missing.length > 0) parts.push(`missing=[${missing.join(', ')}]`);
      if (weak.length > 0) parts.push(`weak=[${weak.join(', ')}]`);
      return {
        id,
        scope: 'live',
        status: 'fail',
        summary: `Security header issues on ${url}: ${parts.join(' ')}`,
        details: { missing, weak },
      };
    }
    return { id, scope: 'live', status: 'pass', summary: `${url} HTTP 200 with all required security headers` };
  } catch (error) {
    return { id, scope: 'live', status: 'fail', summary: `Failed checking ${url}: ${formatError(error)}` };
  }
};

type ParsedActiveJurisdiction = {
  key: string;
  chainId: number;
  depository: string;
  entityRegistry: string;
};

export async function runLiveReadinessChecks(options: LiveReadinessOptions): Promise<ReadinessCheckResult[]> {
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = assertValidTimeoutMs(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const siteUrl = normalizeBaseHttpUrl(options.siteUrl, 'SITE_URL');
  const topupUrl = normalizeBaseHttpUrl(options.topupUrl, 'TOPUP_URL');
  const watchtowerUrl = options.watchtowerUrl !== undefined ? watchtowerHealthUrl(options.watchtowerUrl) : undefined;
  const checks: ReadinessCheckResult[] = [];

  // 1. site-health
  try {
    const { body } = await fetchJson(fetchFn, `${siteUrl}/api/health`, timeoutMs);
    if (!isRecord(body)) throw new Error('EXPECTED_JSON_OBJECT');
    const hubMeshOk = isRecord(body['hubMesh']) && body['hubMesh']['ok'] === true;
    const marketMakerOk = isRecord(body['marketMaker']) && body['marketMaker']['ok'] === true;
    const custodyOk = isRecord(body['custody']) && body['custody']['ok'] === true;
    const flags = {
      coreOk: body['coreOk'] === true,
      systemOk: body['systemOk'] === true,
      hubMeshOk,
      marketMakerOk,
      custodyOk,
    };
    const failing = Object.entries(flags).filter(([, ok]) => !ok).map(([k]) => k);
    checks.push(
      failing.length === 0
        ? { id: 'site-health', scope: 'live', status: 'pass', summary: 'Core, system, hub mesh, market maker and custody reported OK', details: flags }
        : { id: 'site-health', scope: 'live', status: 'fail', summary: `Unhealthy flags: ${failing.join(', ')}`, details: flags },
    );
  } catch (error) {
    checks.push({ id: 'site-health', scope: 'live', status: 'fail', summary: `Health check failed: ${formatError(error)}` });
  }

  // 2. site-jurisdictions
  const activeJurisdictions: ParsedActiveJurisdiction[] = [];
  try {
    const { body } = await fetchJson(fetchFn, `${siteUrl}/api/jurisdictions`, timeoutMs);
    if (!isRecord(body) || !isRecord(body['jurisdictions'])) throw new Error('INVALID_JURISDICTIONS_PAYLOAD');
    const issues: string[] = [];
    for (const [key, raw] of Object.entries(body['jurisdictions'])) {
      if (!isRecord(raw)) {
        issues.push(`${key}:not-an-object`);
        continue;
      }
      if (raw['status'] !== 'active') continue;
      const chainId = raw['chainId'];
      const rpc = raw['rpc'];
      const contracts = isRecord(raw['contracts']) ? raw['contracts'] : null;
      const depository = contracts?.['depository'];
      const entityRegistry = contracts?.['entityRegistry'];
      const validChain = typeof chainId === 'number' && Number.isSafeInteger(chainId) && chainId > 0;
      const validDep = isNonZeroEvmAddress(depository);
      const validReg = isNonZeroEvmAddress(entityRegistry);
      const validRpc = isValidRpcEndpoint(rpc);
      if (!validChain) issues.push(`${key}:invalid-chainId`);
      if (!validDep) issues.push(`${key}:invalid-depository`);
      if (!validReg) issues.push(`${key}:invalid-entityRegistry`);
      if (!validRpc) issues.push(`${key}:invalid-rpc`);
      if (validChain && validDep && validReg && validRpc) {
        activeJurisdictions.push({ key, chainId, depository, entityRegistry });
      }
    }
    if (issues.length > 0) {
      checks.push({
        id: 'site-jurisdictions',
        scope: 'live',
        status: 'fail',
        summary: `Invalid active jurisdiction config: ${issues.join(', ')}`,
        details: { issues, activeCount: activeJurisdictions.length },
      });
    } else if (activeJurisdictions.length === 0) {
      checks.push({
        id: 'site-jurisdictions',
        scope: 'live',
        status: 'fail',
        summary: 'No active jurisdictions found',
        details: { issues },
      });
    } else {
      checks.push({
        id: 'site-jurisdictions',
        scope: 'live',
        status: 'pass',
        summary: `${activeJurisdictions.length} active jurisdiction(s) valid`,
        details: { jurisdictions: activeJurisdictions.map(j => `${j.key}:${j.chainId}`) },
      });
    }
  } catch (error) {
    checks.push({ id: 'site-jurisdictions', scope: 'live', status: 'fail', summary: `Jurisdictions check failed: ${formatError(error)}` });
  }

  // 3. site-hubs
  const onlineHubIdSet = new Set<string>();
  if (activeJurisdictions.length === 0) {
    checks.push({
      id: 'site-hubs',
      scope: 'live',
      status: 'fail',
      summary: 'Skipped: no valid active jurisdictions to verify hub coverage',
    });
  } else {
    try {
      const { body } = await fetchJson(fetchFn, `${siteUrl}/api/hubs`, timeoutMs);
      if (!isRecord(body) || !Array.isArray(body['hubs'])) throw new Error('INVALID_HUBS_PAYLOAD');
      const hubs: JsonRecord[] = [];
      const parsedHubIds = new Set<string>();
      for (const entry of body['hubs']) {
        if (!isRecord(entry)) throw new Error('INVALID_HUB_ENTRY');
        hubs.push(entry);
        const rawId = typeof entry['entityId'] === 'string' ? entry['entityId'].trim() : '';
        if (entry['online'] === true && rawId.length > 0) {
          parsedHubIds.add(rawId);
        }
      }
      for (const id of parsedHubIds) onlineHubIdSet.add(id);
      const missingForJurisdiction: string[] = [];
      for (const j of activeJurisdictions) {
        const matched = hubs.some(hub => {
          if (hub['online'] !== true) return false;
          const entityId = typeof hub['entityId'] === 'string' ? hub['entityId'].trim() : '';
          if (!entityId) return false;
          const meta = isRecord(hub['metadata']) && isRecord(hub['metadata']['jurisdiction'])
            ? hub['metadata']['jurisdiction']
            : null;
          if (!meta) return false;
          if (meta['chainId'] !== j.chainId) return false;
          const dep = meta['depositoryAddress'];
          const reg = meta['entityRegistryAddress'];
          return typeof dep === 'string'
            && dep.toLowerCase() === j.depository.toLowerCase()
            && typeof reg === 'string'
            && reg.toLowerCase() === j.entityRegistry.toLowerCase();
        });
        if (!matched) missingForJurisdiction.push(`${j.key}:${j.chainId}`);
      }
      if (missingForJurisdiction.length > 0) {
        checks.push({
          id: 'site-hubs',
          scope: 'live',
          status: 'fail',
          summary: `No matching online hub for active jurisdiction(s): ${missingForJurisdiction.join(', ')}`,
          details: { onlineHubCount: onlineHubIdSet.size, missingForJurisdiction },
        });
      } else if (onlineHubIdSet.size === 0) {
        checks.push({ id: 'site-hubs', scope: 'live', status: 'fail', summary: 'No online hubs returned' });
      } else {
        checks.push({
          id: 'site-hubs',
          scope: 'live',
          status: 'pass',
          summary: `${onlineHubIdSet.size} online hub(s) cover all active jurisdictions`,
          details: { onlineHubCount: onlineHubIdSet.size },
        });
      }
    } catch (error) {
      checks.push({ id: 'site-hubs', scope: 'live', status: 'fail', summary: `Hubs check failed: ${formatError(error)}` });
    }
  }

  // 4. site-hub-tokens
  const onlineHubIds = [...onlineHubIdSet];
  if (onlineHubIds.length === 0) {
    checks.push({ id: 'site-hub-tokens', scope: 'live', status: 'fail', summary: 'Skipped: no online hubs available' });
  } else {
    const failedHubs: string[] = [];
    const warnedHubs: string[] = [];
    const tokenCounts: Record<string, number> = {};
    for (const entityId of onlineHubIds) {
      try {
        const { body } = await fetchJson(
          fetchFn,
          `${siteUrl}/api/tokens?entityId=${encodeURIComponent(entityId)}`,
          timeoutMs,
        );
        if (!isRecord(body) || !Array.isArray(body['tokens'])) throw new Error('INVALID_TOKENS_PAYLOAD');
        const rawTokens = body['tokens'];
        tokenCounts[entityId] = rawTokens.length;
        if (rawTokens.length === 0) {
          failedHubs.push(`${entityId}:empty`);
          continue;
        }
        let invalidEntry: string | null = null;
        let hasValidStable = false;
        for (const [idx, token] of rawTokens.entries()) {
          if (!isRecord(token)) {
            invalidEntry = `token[${idx}]:not-an-object`;
            break;
          }
          const sym = typeof token['symbol'] === 'string' ? token['symbol'].trim().toUpperCase() : '';
          const dec = token['decimals'];
          const addr = token['address'];
          if (!sym || !isNonZeroEvmAddress(addr) || typeof dec !== 'number' || !Number.isInteger(dec) || dec < 0 || dec > 36) {
            invalidEntry = `token[${idx}]:invalid-entry`;
            break;
          }
          if (sym === 'USDC' || sym === 'USDT') hasValidStable = true;
        }
        if (invalidEntry) {
          failedHubs.push(`${entityId}:${invalidEntry}`);
        } else if (!hasValidStable) {
          warnedHubs.push(`${entityId}:no-valid-usdc-usdt`);
        }
      } catch (error) {
        failedHubs.push(`${entityId}:${formatError(error)}`);
      }
    }
    if (failedHubs.length > 0) {
      checks.push({
        id: 'site-hub-tokens',
        scope: 'live',
        status: 'fail',
        summary: `Token registry failed for hub(s): ${failedHubs.join(', ')}`,
        details: { failedHubs, warnedHubs, tokenCounts },
      });
    } else if (warnedHubs.length > 0) {
      checks.push({
        id: 'site-hub-tokens',
        scope: 'live',
        status: 'warn',
        summary: `Hub(s) missing valid USDC/USDT entry: ${warnedHubs.join(', ')}`,
        details: { warnedHubs, tokenCounts },
      });
    } else {
      checks.push({
        id: 'site-hub-tokens',
        scope: 'live',
        status: 'pass',
        summary: `All ${onlineHubIds.length} online hub(s) list valid tokens incl. USDC/USDT`,
        details: { tokenCounts },
      });
    }
  }

  // 5-6. Security headers for /ui/ and topup
  const [siteUiHeaders, topupHeaders] = await Promise.all([
    checkSecurityHeaders('site-ui-headers', `${siteUrl}/ui/`, fetchFn, timeoutMs),
    checkSecurityHeaders('topup-headers', `${topupUrl}/`, fetchFn, timeoutMs),
  ]);
  checks.push(siteUiHeaders, topupHeaders);

  // 7. Optional watchtower health (/healthz per core/node/watchtower/standalone-server.ts:466)
  if (watchtowerUrl) {
    try {
      const { body } = await fetchJson(fetchFn, watchtowerUrl, timeoutMs);
      if (!isRecord(body)) throw new Error('EXPECTED_JSON_OBJECT');
      const healthy = body['ok'] === true && body['service'] === 'xln-watchtower';
      checks.push(
        healthy
          ? { id: 'watchtower-health', scope: 'live', status: 'pass', summary: `${watchtowerUrl} healthy (ok=true, service=xln-watchtower)` }
          : { id: 'watchtower-health', scope: 'live', status: 'fail', summary: `${watchtowerUrl} unhealthy (ok=${String(body['ok'])}, service=${String(body['service'])})` },
      );
    } catch (error) {
      checks.push({ id: 'watchtower-health', scope: 'live', status: 'fail', summary: `Watchtower health failed: ${formatError(error)}` });
    }
  }

  return checks;
}

export function runLocalReadinessChecks(options: LocalReadinessOptions): ReadinessCheckResult[] {
  const { repoRoot } = options;
  const checks: ReadinessCheckResult[] = [];

  // 1. contract-bytecode-sizes
  const sizes: Record<string, { bytes: number; headroomBytes: number }> = {};
  const sizeFailures: string[] = [];
  const sizeWarnings: string[] = [];
  for (const name of CORE_CONTRACTS) {
    const artifactPath = join(repoRoot, 'jurisdictions', 'artifacts', 'solidity', `${name}.sol`, `${name}.json`);
    if (!existsSync(artifactPath)) {
      sizeFailures.push(`${name}:missing-artifact`);
      continue;
    }
    try {
      const parsed = JSON.parse(readFileSync(artifactPath, 'utf8')) as { deployedBytecode?: unknown };
      if (typeof parsed.deployedBytecode !== 'string') throw new Error('MISSING_DEPLOYED_BYTECODE');
      const bytes = computeDeployedBytecodeBytes(parsed.deployedBytecode);
      const headroomBytes = EIP170_MAX_BYTECODE_BYTES - bytes;
      sizes[name] = { bytes, headroomBytes };
      if (bytes > EIP170_MAX_BYTECODE_BYTES) {
        sizeFailures.push(`${name}:${bytes}B>24576B`);
      } else if (headroomBytes < HEADROOM_WARN_THRESHOLD_BYTES) {
        sizeWarnings.push(`${name}:${headroomBytes}B-headroom`);
      }
    } catch (error) {
      sizeFailures.push(`${name}:${formatError(error)}`);
    }
  }
  if (sizeFailures.length > 0) {
    checks.push({
      id: 'contract-bytecode-sizes',
      scope: 'local',
      status: 'fail',
      summary: `Contract bytecode failure: ${sizeFailures.join(', ')}`,
      details: { sizes, sizeFailures, sizeWarnings },
    });
  } else if (sizeWarnings.length > 0) {
    checks.push({
      id: 'contract-bytecode-sizes',
      scope: 'local',
      status: 'warn',
      summary: `Low EIP-170 headroom (<5%): ${sizeWarnings.join(', ')}`,
      details: { sizes, sizeWarnings },
    });
  } else {
    checks.push({
      id: 'contract-bytecode-sizes',
      scope: 'local',
      status: 'pass',
      summary: `All ${CORE_CONTRACTS.length} core contracts within EIP-170 with >=5% headroom`,
      details: { sizes },
    });
  }

  // 2. frontend-contract-abi-parity
  const abiMismatches: string[] = [];
  for (const name of CORE_CONTRACTS) {
    const solPath = join(repoRoot, 'jurisdictions', 'artifacts', 'solidity', `${name}.sol`, `${name}.json`);
    const fePath = join(repoRoot, 'frontend', 'static', 'contracts', `${name}.json`);
    if (!existsSync(solPath) || !existsSync(fePath)) {
      abiMismatches.push(`${name}:missing-file`);
      continue;
    }
    try {
      const sol = JSON.parse(readFileSync(solPath, 'utf8')) as { abi?: unknown };
      const fe = JSON.parse(readFileSync(fePath, 'utf8')) as { abi?: unknown };
      if (!Array.isArray(sol.abi) || !Array.isArray(fe.abi) || sol.abi.length === 0 || fe.abi.length === 0) {
        abiMismatches.push(`${name}:invalid-abi`);
      } else if (canonicalJson(sol.abi) !== canonicalJson(fe.abi)) {
        abiMismatches.push(`${name}:abi-drift`);
      }
    } catch (error) {
      abiMismatches.push(`${name}:${formatError(error)}`);
    }
  }
  checks.push(
    abiMismatches.length === 0
      ? { id: 'frontend-contract-abi-parity', scope: 'local', status: 'pass', summary: `All ${CORE_CONTRACTS.length} ABIs in frontend/static/contracts match local Solidity artifacts` }
      : { id: 'frontend-contract-abi-parity', scope: 'local', status: 'fail', summary: `ABI mismatch: ${abiMismatches.join(', ')}`, details: { abiMismatches } },
  );

  // 3. foundation-release-board
  const boardPath = join(repoRoot, 'foundation-release-board.json');
  if (!existsSync(boardPath)) {
    checks.push({ id: 'foundation-release-board', scope: 'local', status: 'fail', summary: 'Missing foundation-release-board.json' });
  } else {
    try {
      const board = JSON.parse(readFileSync(boardPath, 'utf8')) as FoundationReleaseBoard;
      if (!isCanonicalFoundationBoard(board) || !Array.isArray(board.members) || board.members.length === 0) {
        checks.push({
          id: 'foundation-release-board',
          scope: 'local',
          status: 'fail',
          summary: 'foundation-release-board.json does not match compiled-in canonical trust anchor',
        });
      } else {
        const firstMember = board.members[0]!.address;
        checks.push({
          id: 'foundation-release-board',
          scope: 'local',
          status: 'pass',
          summary: `Canonical Foundation release board verified (${board.threshold}-of-${board.members.length})`,
          details: { boardHash: board.boardHash, firstMember },
        });
      }
    } catch (error) {
      checks.push({ id: 'foundation-release-board', scope: 'local', status: 'fail', summary: `Invalid release board: ${formatError(error)}` });
    }
  }

  // 4. release-manifest
  const manifestPath = join(repoRoot, 'docs', 'releases', 'manifest.json');
  if (!existsSync(manifestPath)) {
    checks.push({ id: 'release-manifest', scope: 'local', status: 'fail', summary: 'Missing docs/releases/manifest.json' });
  } else {
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown;
      if (!isRecord(manifest) || !Array.isArray(manifest['releases']) || manifest['releases'].length === 0) {
        checks.push({ id: 'release-manifest', scope: 'local', status: 'fail', summary: 'Release manifest has no releases entries' });
      } else {
        const latest = typeof manifest['latest'] === 'string' ? manifest['latest'].trim() : '';
        const versions: string[] = [];
        let badEntry: string | null = null;
        for (const [idx, entry] of manifest['releases'].entries()) {
          if (!isRecord(entry) || typeof entry['version'] !== 'string' || entry['version'].trim().length === 0) {
            badEntry = `releases[${idx}]:invalid-version`;
            break;
          }
          versions.push(entry['version'].trim());
        }
        if (badEntry) {
          checks.push({ id: 'release-manifest', scope: 'local', status: 'fail', summary: `Invalid release manifest entry: ${badEntry}` });
        } else if (!latest) {
          checks.push({ id: 'release-manifest', scope: 'local', status: 'fail', summary: 'Release manifest missing latest version' });
        } else if (!versions.includes(latest)) {
          checks.push({ id: 'release-manifest', scope: 'local', status: 'fail', summary: `Release manifest latest=${latest} not found in releases` });
        } else {
          checks.push({
            id: 'release-manifest',
            scope: 'local',
            status: 'pass',
            summary: `Local manifest lists ${versions.length} release(s) including latest=${latest}`,
            details: { latest, count: versions.length },
          });
        }
      }
    } catch (error) {
      checks.push({ id: 'release-manifest', scope: 'local', status: 'fail', summary: `Invalid release manifest: ${formatError(error)}` });
    }
  }

  return checks;
}

export async function runGlobalLaunchReadiness(options: LaunchReadinessOptions): Promise<ReadinessReport> {
  if (!options.local && !options.live) {
    throw new Error('LAUNCH_READINESS_NO_SCOPE_SELECTED');
  }
  const checks: ReadinessCheckResult[] = [];
  if (options.local) checks.push(...runLocalReadinessChecks(options.local));
  if (options.live) checks.push(...await runLiveReadinessChecks(options.live));
  const passCount = checks.filter(c => c.status === 'pass').length;
  const warnCount = checks.filter(c => c.status === 'warn').length;
  const failCount = checks.filter(c => c.status === 'fail').length;
  const ok = options.failOnWarn ? failCount === 0 && warnCount === 0 : failCount === 0;
  return {
    purpose: 'diagnostic',
    scope: {
      local: options.local ? 'checked' : 'skipped',
      live: options.live ? 'checked' : 'skipped',
      watchtower: options.live?.watchtowerUrl ? 'checked' : 'skipped',
    },
    releaseDecision: 'not-evaluated',
    failOnWarn: options.failOnWarn ?? false,
    ok,
    checkedAt: new Date().toISOString(),
    passCount,
    warnCount,
    failCount,
    checks,
  };
}
