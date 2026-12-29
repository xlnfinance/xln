import {
  DEFAULT_TIMEOUT_MS,
  assertValidTimeoutMs,
  checkSecurityHeaders,
  fetchJson,
  normalizeBaseHttpUrl,
  watchtowerHealthUrl,
} from './readiness-http.ts';
import {
  formatError,
  isRecord,
  type JsonRecord,
} from './readiness-shared.ts';
import type { LiveReadinessOptions, ReadinessCheckResult } from './readiness-checks.ts';

const ZERO_EVM_ADDRESS = '0x0000000000000000000000000000000000000000';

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
