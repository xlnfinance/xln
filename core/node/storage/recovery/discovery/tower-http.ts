import { rejectFailure } from '../../../../protocol/errors/failure-taxonomy';
import { requireBoundaryRecord } from '../../../../protocol/boundary-validation';
import { safeStringify } from '../../../../protocol/serialization';
import {
  normalizeTowerBaseUrl,
  type RecoveryTowerConfig,
  type TowerRestorePayload,
  type TowerServerInfo,
} from './types';

/**
 * The HTTP half of tower discovery.
 *
 * `pageUrl` is the browsing context that is asking. A page served over TLS
 * cannot call a plain-http local tower directly, so the request is routed
 * through the stack's own fixed-path proxy; every other caller (server, tests,
 * a native shell) passes no page and gets the direct URL.
 */

const RECOVERY_TOWER_INFO_TTL_MS = 60_000;

const recoveryTowerInfoCache = new Map<string, { fetchedAt: number; info: TowerServerInfo }>();

export const buildTowerRequestUrl = (towerUrl: string, towerPath: string, pageUrl?: string): string => {
  const normalizedBaseUrl = normalizeTowerBaseUrl(towerUrl);
  const normalizedPath = towerPath.startsWith('/') ? towerPath : `/${towerPath}`;
  if (pageUrl) {
    const page = new URL(pageUrl);
    const target = new URL(`${normalizedBaseUrl}/`);
    const needsLocalProxy = page.protocol === 'https:' || page.protocol === 'xln:' ||
      (page.protocol === 'http:' && page.origin !== target.origin);
    const isLocalInsecureTower =
      target.protocol === 'http:' && (target.hostname === '127.0.0.1' || target.hostname === 'localhost');
    if (needsLocalProxy && isLocalInsecureTower) {
      const proxyUrl = new URL('/api/watchtower-proxy', page.href);
      proxyUrl.searchParams.set('target', normalizedBaseUrl);
      proxyUrl.searchParams.set('path', normalizedPath);
      return proxyUrl.toString();
    }
  }
  return new URL(normalizedPath, `${normalizedBaseUrl}/`).toString();
};

// The deadline covers both response headers and the JSON body. Caller cancellation
// keeps its own reason, including in shells whose fetch ignores abort during reads.
export async function withTowerDeadline<T>(
  signal: AbortSignal | undefined,
  read: (signal: AbortSignal) => Promise<T>,
  timeoutMs = 10_000,
): Promise<T> {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const cancel = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(() => controller.abort(new Error('RECOVERY_REQUEST_TIMEOUT')), timeoutMs);
  try {
    const stopped = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
    });
    return await Promise.race([stopped, read(controller.signal)]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

// A rejected fetch (offline, DNS, refused, TLS, CORS) and a body cut off halfway are
// transport failures, never evidence about a backup. Code them here, where they are
// known, so the classifier never reads browser- or source-supplied text. Cancellation
// keeps its own reason.
const fetchTower = async (
  url: string,
  init: RequestInit,
): Promise<{ ok: boolean; status: number; json: () => unknown }> => {
  try {
    const response = await fetch(url, init);
    const body = await response.text();
    return { ok: response.ok, status: response.status, json: () => JSON.parse(body) };
  } catch (error) {
    if (init.signal?.aborted) throw error;
    throw new Error(`RECOVERY_TOWER_UNREACHABLE: ${error instanceof Error ? error.message : String(error)}`);
  }
};

const requireOptionalText = (value: unknown, code: string): string | undefined => {
  if (value !== undefined && typeof value !== 'string') throw rejectFailure(code);
  return value;
};

const decodeTowerServerInfo = (value: unknown): TowerServerInfo => {
  const info = requireBoundaryRecord(value, 'TOWER_INFO_PAYLOAD_INVALID');
  const signerAddress = requireOptionalText(info['signerAddress'], 'TOWER_INFO_SIGNER_INVALID');
  return { ok: info['ok'] === true, ...(signerAddress === undefined ? {} : { signerAddress }) };
};

const decodeTowerRestorePayload = (value: unknown): TowerRestorePayload => {
  const payload = requireBoundaryRecord(value, 'TOWER_RESTORE_PAYLOAD_INVALID');
  const error = requireOptionalText(payload['error'], 'TOWER_RESTORE_ERROR_INVALID');
  const receipt = payload['receipt'];
  return {
    ok: payload['ok'] === true,
    bundles: payload['bundles'],
    ...(receipt ? { receipt: requireBoundaryRecord(receipt, 'TOWER_RECEIPT_PAYLOAD_INVALID') } : {}),
    ...(error === undefined ? {} : { error }),
  };
};

export async function fetchTowerServerInfo(towerUrl: string, pageUrl?: string, signal?: AbortSignal): Promise<TowerServerInfo> {
  const normalizedUrl = normalizeTowerBaseUrl(towerUrl);
  const cached = recoveryTowerInfoCache.get(normalizedUrl);
  const now = Date.now();
  if (cached && now - cached.fetchedAt < RECOVERY_TOWER_INFO_TTL_MS) {
    return cached.info;
  }
  const payload = await withTowerDeadline(signal, async requestSignal => {
    const response = await fetchTower(buildTowerRequestUrl(normalizedUrl, '/api/tower/healthz', pageUrl), {
      signal: requestSignal,
      method: 'GET',
      headers: { accept: 'application/json' },
    });
    if (!response.ok) {
      // The status is about the tower, so a 404 here must not read as "no backup".
      throw new Error(`RECOVERY_TOWER_UNHEALTHY: HTTP_${response.status}`);
    }
    const payload = decodeTowerServerInfo(response.json());
    if (!payload.ok) {
      throw new Error(`TOWER_INFO_INVALID:${normalizedUrl}`);
    }
    return payload;
  });
  recoveryTowerInfoCache.set(normalizedUrl, { fetchedAt: now, info: payload });
  return payload;
}

/**
 * Ask before restoring. A tower that holds nothing answers this cheaply, so a
 * device with no backup never produces an expected-404 restore error.
 */
export async function towerHasRecoveryBundle(
  tower: RecoveryTowerConfig,
  lookupKey: string,
  pageUrl?: string,
  signal?: AbortSignal,
): Promise<boolean> {
  return withTowerDeadline<boolean>(signal, async requestSignal => {
    const response = await fetchTower(buildTowerRequestUrl(tower.url, '/api/recovery/discover', pageUrl), {
      signal: requestSignal,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: safeStringify({ lookupKey }),
    });
    if (!response.ok) {
      throw new Error(`HTTP_${response.status}`);
    }
    const payload = requireBoundaryRecord(response.json(), 'TOWER_DISCOVERY_PAYLOAD_INVALID');
    if (typeof payload['ok'] !== 'boolean') throw rejectFailure('TOWER_DISCOVERY_OK_INVALID');
    if (!payload['ok']) {
      if (payload['error'] === 'TOWER_BUNDLE_NOT_FOUND') return false;
      throw new Error(String(payload['error'] || 'unknown'));
    }
    if (typeof payload['available'] !== 'boolean') throw rejectFailure('TOWER_DISCOVERY_AVAILABLE_INVALID');
    return payload['available'];
  });
}

type TowerRestoreOutcome =
  | { ok: true; payload: TowerRestorePayload }
  | { ok: false; message: string };

export async function fetchTowerRecoveryBundles(
  tower: RecoveryTowerConfig,
  lookupKey: string,
  pageUrl?: string,
  signal?: AbortSignal,
): Promise<TowerRestoreOutcome> {
  return withTowerDeadline<TowerRestoreOutcome>(signal, async requestSignal => {
    const response = await fetchTower(buildTowerRequestUrl(tower.url, '/api/tower/restore', pageUrl), {
      signal: requestSignal,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: safeStringify({ lookupKey }),
    });
    if (!response.ok) return { ok: false, message: `HTTP_${response.status}` };
    return { ok: true, payload: decodeTowerRestorePayload(response.json()) };
  });
}
