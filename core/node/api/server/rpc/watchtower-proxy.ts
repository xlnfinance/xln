import { fetchRpcProxyText } from './proxy-safety';
import { WATCHTOWER_PROXY_BODY_MAX_BYTES } from '../http-body-limit';
import { safeStringify } from '../../../../protocol/serialization';

const ALLOWED_LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost']);
const WATCHTOWER_PROXY_TIMEOUT_MS = 30_000;

const proxyHealth = (payload: string): string => {
  const health: unknown = JSON.parse(payload);
  if (!health || typeof health !== 'object' || !('maxAppointmentBytes' in health)) throw new Error('WATCHTOWER_BODY_LIMIT_INVALID');
  const maximum = health.maxAppointmentBytes;
  if (typeof maximum !== 'number' || !Number.isSafeInteger(maximum) || maximum <= 0) throw new Error('WATCHTOWER_BODY_LIMIT_INVALID');
  return safeStringify({ ...health, maxAppointmentBytes: Math.min(maximum, WATCHTOWER_PROXY_BODY_MAX_BYTES) });
};

const allowedLocalPorts = (): ReadonlySet<string> => new Set(
  String(process.env['XLN_WATCHTOWER_PROXY_PORTS'] || process.env['XLN_WATCHTOWER_PORT'] || '9100')
    .split(',')
    .map(port => port.trim())
    .filter(port => /^\d{1,5}$/.test(port) && Number(port) <= 65_535),
);

const isAllowedTowerPath = (path: string): boolean =>
  path === '/'
  || path === '/healthz'
  || path === '/api/tower/healthz'
  || path === '/api/tower/restore'
  || path === '/api/tower/appointment'
  || path === '/api/recovery/discover'
  || path === '/api/recovery/state'
  || path === '/api/push/register'
  || path === '/api/push/unregister'
  || path.startsWith('/api/tower/receipt/');

const resolveLocalTowerUrl = (target: string, path: string): URL => {
  const baseUrl = new URL(target);
  if (baseUrl.protocol !== 'http:' || !ALLOWED_LOCAL_HOSTS.has(baseUrl.hostname)) {
    throw new Error('WATCHTOWER_PROXY_TARGET_NOT_ALLOWED');
  }
  if (!allowedLocalPorts().has(baseUrl.port || '80')) {
    throw new Error('WATCHTOWER_PROXY_PORT_NOT_ALLOWED');
  }
  const lowerPath = path.toLowerCase();
  if (lowerPath.includes('%2e') || lowerPath.includes('%2f') || lowerPath.includes('%5c')) {
    throw new Error('WATCHTOWER_PROXY_PATH_ENCODING_REJECTED');
  }
  const resolvedUrl = new URL(path, `${baseUrl.toString().replace(/\/+$/, '')}/`);
  if (resolvedUrl.origin !== baseUrl.origin || !isAllowedTowerPath(resolvedUrl.pathname)) {
    throw new Error(`WATCHTOWER_PROXY_PATH_NOT_ALLOWED: ${resolvedUrl.pathname}`);
  }
  return resolvedUrl;
};

export const handleWatchtowerProxy = async (req: Request, clientIp?: string): Promise<Response> => {
  try {
    const requestUrl = new URL(req.url);
    const target = String(requestUrl.searchParams.get('target') || '').trim();
    const path = String(requestUrl.searchParams.get('path') || '').trim() || '/';
    if (!target) {
      return new Response(JSON.stringify({ error: 'WATCHTOWER_PROXY_TARGET_REQUIRED' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    }

    const upstreamUrl = resolveLocalTowerUrl(target, path);
    const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.text();
    const contentType = req.headers.get('content-type');
    const forwardedIp = (clientIp || req.headers.get('x-real-ip') || '').trim();
    const { response: upstream, text: payload } = await fetchRpcProxyText(upstreamUrl.toString(), {
      method: req.method,
      headers: {
        accept: req.headers.get('accept') || 'application/json',
        ...(contentType ? { 'content-type': contentType } : {}),
        ...(forwardedIp ? { 'x-real-ip': forwardedIp } : {}),
      },
      ...(body !== undefined ? { body } : {}),
      redirect: 'error',
    }, WATCHTOWER_PROXY_TIMEOUT_MS, 'WATCHTOWER_PROXY_TIMEOUT');
    // Advertise the effective transport ceiling alongside the tower's storage
    // quota so clients can reject oversized uploads before transferring them.
    const healthPath = upstreamUrl.pathname === '/healthz' || upstreamUrl.pathname === '/api/tower/healthz';
    const responseBody = upstream.ok && healthPath
      ? proxyHealth(payload)
      : payload;
    return new Response(responseBody, {
      status: upstream.status,
      headers: {
        'content-type': upstream.headers.get('content-type') || 'application/json',
        'cache-control': 'no-cache',
      },
    });
  } catch (error) {
    return new Response(JSON.stringify({
      error: 'WATCHTOWER_PROXY_FAILED',
      details: error instanceof Error ? error.message : String(error),
    }), {
      status: 503,
      headers: { 'content-type': 'application/json' },
    });
  }
};
