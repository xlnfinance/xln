import { buildTowerHealthUrl } from '../../core/scripts/operations/production/prod-health-smoke.ts';
import { formatError } from './readiness-shared.ts';
import type { FetchLike, ReadinessCheckResult } from './readiness-checks.ts';

export const DEFAULT_TIMEOUT_MS = 10_000;
export const MIN_TIMEOUT_MS = 50;
export const MAX_TIMEOUT_MS = 120_000;
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB hard cap per HTTP body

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

export const watchtowerHealthUrl = (raw: string): string => {
  const base = normalizeBaseHttpUrl(raw, 'WATCHTOWER_URL');
  const { pathname } = new URL(base);
  // Use the production routes on the public site. A standalone tower serves /healthz at its own base.
  if (pathname === '/api/tower' || pathname === '/api/tower/healthz' || pathname === '/api/watchtower-proxy') {
    return buildTowerHealthUrl(base);
  }
  return pathname.endsWith('/healthz') ? base : `${base}/healthz`;
};

export const assertValidTimeoutMs = (timeoutMs: number): number => {
  if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`INVALID_TIMEOUT_MS:${String(timeoutMs)}`);
  }
  return timeoutMs;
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

export const fetchJson = async (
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

export const checkSecurityHeaders = async (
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
