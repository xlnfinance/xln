import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ethers } from 'ethers';
import {
  isCanonicalFoundationBoard,
  type FoundationReleaseBoard,
} from '../../frontend/src/lib/releases/release-signature.ts';

export const EIP170_MAX_BYTECODE_BYTES = 24_576;
export const HEADROOM_WARN_THRESHOLD_BYTES = Math.ceil(EIP170_MAX_BYTECODE_BYTES * 0.05); // 1,229 B (5%)
export const DEFAULT_TIMEOUT_MS = 10_000;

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

export type CheckStatus = 'pass' | 'warn' | 'fail';

export type ReadinessCheckResult = {
  id: string;
  scope: 'live' | 'local';
  status: CheckStatus;
  summary: string;
  details?: Record<string, unknown>;
};

export type ReadinessReport = {
  ok: boolean;
  checkedAt: string;
  passCount: number;
  warnCount: number;
  failCount: number;
  checks: ReadinessCheckResult[];
};

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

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
};

type JsonRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isEvmAddress = (value: unknown): value is string =>
  typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value);

const trimSlash = (raw: string): string => raw.replace(/\/+$/, '');

const formatError = (error: unknown): string => {
  if (error instanceof Error) return `${error.name}: ${error.message}`.slice(0, 240);
  return String(error).slice(0, 240);
};

const fetchWithTimeout = async (
  fetchFn: FetchLike,
  url: string,
  timeoutMs: number,
): Promise<Response> => {
  return await fetchFn(url, {
    method: 'GET',
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });
};

const fetchJson = async (
  fetchFn: FetchLike,
  url: string,
  timeoutMs: number,
): Promise<{ status: number; body: unknown }> => {
  const response = await fetchWithTimeout(fetchFn, url, timeoutMs);
  if (response.status !== 200) {
    throw new Error(`HTTP_${response.status}`);
  }
  const body = await response.json();
  return { status: response.status, body };
};

/** Compute EIP-170 deployed bytecode length, normalizing 40-char Solidity link placeholders to 20 bytes. */
export const computeDeployedBytecodeBytes = (deployedBytecode: string): number => {
  const stripped = deployedBytecode.startsWith('0x') ? deployedBytecode.slice(2) : deployedBytecode;
  const normalized = stripped.replace(/__\$[0-9a-fA-F]{34}\$__/g, '0'.repeat(40));
  if (normalized.length === 0 || normalized.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(normalized)) {
    throw new Error(`INVALID_DEPLOYED_BYTECODE_LENGTH:${normalized.length}`);
  }
  return normalized.length / 2;
};

/** Canonical JSON serializer with recursively sorted object keys for deterministic ABI comparison. */
export const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
};

const checkSecurityHeaders = async (
  id: string,
  url: string,
  fetchFn: FetchLike,
  timeoutMs: number,
): Promise<ReadinessCheckResult> => {
  try {
    const response = await fetchWithTimeout(fetchFn, url, timeoutMs);
    if (response.status !== 200) {
      return { id, scope: 'live', status: 'fail', summary: `${url} returned HTTP ${response.status}` };
    }
    const missing: string[] = [];
    const weak: string[] = [];
    for (const header of REQUIRED_SECURITY_HEADERS) {
      const val = response.headers.get(header)?.trim() ?? '';
      if (!val) {
        missing.push(header);
      } else if (header === 'x-content-type-options' && val.toLowerCase() !== 'nosniff') {
        weak.push(`${header}=${val}`);
      }
    }
    if (missing.length > 0 || weak.length > 0) {
      return {
        id,
        scope: 'live',
        status: 'fail',
        summary: `Security header issues on ${url}`,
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
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const siteUrl = trimSlash(options.siteUrl);
  const topupUrl = trimSlash(options.topupUrl);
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
        ? { id: 'site-health', scope: 'live', status: 'pass', summary: 'All core health subsystems OK', details: flags }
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
      if (typeof chainId !== 'number' || !Number.isInteger(chainId) || chainId <= 0) {
        issues.push(`${key}:invalid-chainId`);
      }
      if (!isEvmAddress(depository)) issues.push(`${key}:invalid-depository`);
      if (!isEvmAddress(entityRegistry)) issues.push(`${key}:invalid-entityRegistry`);
      if (typeof rpc !== 'string' || rpc.trim().length === 0) issues.push(`${key}:missing-rpc`);
      if (
        typeof chainId === 'number' &&
        Number.isInteger(chainId) &&
        chainId > 0 &&
        isEvmAddress(depository) &&
        isEvmAddress(entityRegistry) &&
        typeof rpc === 'string' &&
        rpc.trim().length > 0
      ) {
        activeJurisdictions.push({ key, chainId, depository, entityRegistry });
      }
    }
    if (activeJurisdictions.length === 0) {
      checks.push({ id: 'site-jurisdictions', scope: 'live', status: 'fail', summary: 'No active jurisdictions found', details: { issues } });
    } else if (issues.length > 0) {
      checks.push({
        id: 'site-jurisdictions',
        scope: 'live',
        status: 'fail',
        summary: `Invalid active jurisdiction config: ${issues.join(', ')}`,
        details: { issues, activeCount: activeJurisdictions.length },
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
  const onlineHubIds: string[] = [];
  try {
    const { body } = await fetchJson(fetchFn, `${siteUrl}/api/hubs`, timeoutMs);
    if (!isRecord(body) || !Array.isArray(body['hubs'])) throw new Error('INVALID_HUBS_PAYLOAD');
    const hubs = body['hubs'].filter(isRecord);
    for (const hub of hubs) {
      if (hub['online'] === true && typeof hub['entityId'] === 'string' && hub['entityId'].trim().length > 0) {
        onlineHubIds.push(hub['entityId']);
      }
    }
    const missingForJurisdiction: string[] = [];
    for (const j of activeJurisdictions) {
      const matched = hubs.some(hub => {
        if (hub['online'] !== true) return false;
        const meta = isRecord(hub['metadata']) && isRecord(hub['metadata']['jurisdiction'])
          ? hub['metadata']['jurisdiction']
          : null;
        if (!meta) return false;
        if (meta['chainId'] !== j.chainId) return false;
        const dep = meta['depositoryAddress'];
        return typeof dep === 'string' && dep.toLowerCase() === j.depository.toLowerCase();
      });
      if (!matched) missingForJurisdiction.push(`${j.key}:${j.chainId}`);
    }
    if (missingForJurisdiction.length > 0) {
      checks.push({
        id: 'site-hubs',
        scope: 'live',
        status: 'fail',
        summary: `No matching online hub for active jurisdiction(s): ${missingForJurisdiction.join(', ')}`,
        details: { onlineHubCount: onlineHubIds.length, missingForJurisdiction },
      });
    } else if (onlineHubIds.length === 0) {
      checks.push({ id: 'site-hubs', scope: 'live', status: 'fail', summary: 'No online hubs returned' });
    } else {
      checks.push({
        id: 'site-hubs',
        scope: 'live',
        status: 'pass',
        summary: `${onlineHubIds.length} online hub(s) cover all active jurisdictions`,
        details: { onlineHubCount: onlineHubIds.length },
      });
    }
  } catch (error) {
    checks.push({ id: 'site-hubs', scope: 'live', status: 'fail', summary: `Hubs check failed: ${formatError(error)}` });
  }

  // 4. site-hub-tokens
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
        const tokens = body['tokens'].filter(isRecord);
        tokenCounts[entityId] = tokens.length;
        if (tokens.length === 0) {
          failedHubs.push(`${entityId}:empty`);
          continue;
        }
        const hasValidStable = tokens.some(t => {
          const sym = typeof t['symbol'] === 'string' ? t['symbol'].toUpperCase() : '';
          const dec = t['decimals'];
          return (sym === 'USDC' || sym === 'USDT') &&
            isEvmAddress(t['address']) &&
            typeof dec === 'number' &&
            Number.isInteger(dec) &&
            dec >= 0 &&
            dec <= 36;
        });
        if (!hasValidStable) warnedHubs.push(`${entityId}:no-valid-usdc-usdt`);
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

  // 7. Optional watchtower health
  if (options.watchtowerUrl) {
    const watchtowerUrl = trimSlash(options.watchtowerUrl);
    try {
      const response = await fetchWithTimeout(fetchFn, `${watchtowerUrl}/health`, timeoutMs);
      checks.push(
        response.status === 200
          ? { id: 'watchtower-health', scope: 'live', status: 'pass', summary: `${watchtowerUrl}/health returned HTTP 200` }
          : { id: 'watchtower-health', scope: 'live', status: 'fail', summary: `${watchtowerUrl}/health returned HTTP ${response.status}` },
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
      if (!Array.isArray(sol.abi) || !Array.isArray(fe.abi)) {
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
      ? { id: 'frontend-contract-abi-parity', scope: 'local', status: 'pass', summary: `All ${CORE_CONTRACTS.length} frontend ABIs match compiled Solidity artifacts` }
      : { id: 'frontend-contract-abi-parity', scope: 'local', status: 'fail', summary: `ABI mismatch: ${abiMismatches.join(', ')}`, details: { abiMismatches } },
  );

  // 3. foundation-release-board
  const boardPath = join(repoRoot, 'foundation-release-board.json');
  if (!existsSync(boardPath)) {
    checks.push({ id: 'foundation-release-board', scope: 'local', status: 'fail', summary: 'Missing foundation-release-board.json' });
  } else {
    try {
      const board = JSON.parse(readFileSync(boardPath, 'utf8')) as FoundationReleaseBoard;
      if (!isCanonicalFoundationBoard(board)) {
        checks.push({
          id: 'foundation-release-board',
          scope: 'local',
          status: 'fail',
          summary: 'foundation-release-board.json does not match compiled-in canonical trust anchor',
        });
      } else {
        const entityId = ethers.getAddress(board.members[0]!.address);
        checks.push({
          id: 'foundation-release-board',
          scope: 'local',
          status: 'pass',
          summary: `Canonical Foundation release board verified (${board.threshold}-of-${board.members.length})`,
          details: { boardHash: board.boardHash, firstMember: entityId },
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
        checks.push({
          id: 'release-manifest',
          scope: 'local',
          status: 'pass',
          summary: `Release manifest valid (${manifest['releases'].length} release(s), latest=${String(manifest['latest'] ?? 'unknown')})`,
          details: { latest: manifest['latest'], count: manifest['releases'].length },
        });
      }
    } catch (error) {
      checks.push({ id: 'release-manifest', scope: 'local', status: 'fail', summary: `Invalid release manifest: ${formatError(error)}` });
    }
  }

  return checks;
}

export async function runGlobalLaunchReadiness(options: LaunchReadinessOptions): Promise<ReadinessReport> {
  const checks: ReadinessCheckResult[] = [];
  if (options.local) checks.push(...runLocalReadinessChecks(options.local));
  if (options.live) checks.push(...await runLiveReadinessChecks(options.live));
  const passCount = checks.filter(c => c.status === 'pass').length;
  const warnCount = checks.filter(c => c.status === 'warn').length;
  const failCount = checks.filter(c => c.status === 'fail').length;
  return {
    ok: failCount === 0,
    checkedAt: new Date().toISOString(),
    passCount,
    warnCount,
    failCount,
    checks,
  };
}
