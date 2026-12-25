type SessionCreationLimiterOptions = {
  windowMs: number;
  perClientLimit: number;
  globalLimit: number;
  maxTrackedClients: number;
};

type Counter = { startedAt: number; count: number };

export const createSessionCreationLimiter = (options: SessionCreationLimiterOptions) => {
  const clients = new Map<string, Counter>();
  let global: Counter = { startedAt: 0, count: 0 };

  return (clientId: string, at = Date.now()): boolean => {
    if (at - global.startedAt >= options.windowMs) global = { startedAt: at, count: 0 };
    if (global.count >= options.globalLimit) return false;

    let client = clients.get(clientId);
    if (client && at - client.startedAt >= options.windowMs) {
      clients.delete(clientId);
      client = undefined;
    }
    if (!client && clients.size >= options.maxTrackedClients) {
      for (const [id, counter] of clients) {
        if (at - counter.startedAt >= options.windowMs) clients.delete(id);
      }
      if (clients.size >= options.maxTrackedClients) return false;
    }
    client ??= { startedAt: at, count: 0 };
    if (client.count >= options.perClientLimit) return false;
    client.count += 1;
    global.count += 1;
    clients.set(clientId, client);
    return true;
  };
};

const firstForwardedValue = (value: string | null): string => value?.split(',')[0]?.trim() ?? '';
export const isLoopbackCustodyPeer = (address: string): boolean =>
  address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';

/**
 * Normalize client IPs for rate limiting:
 * - Strip `::ffff:` from IPv4-mapped IPv6 addresses.
 * - Collapse IPv6 addresses to their canonical `/64` prefix so rotating host
 *   suffixes inside one allocation cannot bypass per-client limits.
 */
export const normalizeClientIp = (raw: string): string => {
  const trimmed = raw.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!trimmed) return 'unknown';
  const zoneStripped = trimmed.split('%')[0] ?? trimmed;
  if (zoneStripped.startsWith('::ffff:') && zoneStripped.slice(7).includes('.')) {
    return zoneStripped.slice(7);
  }
  if (!zoneStripped.includes(':')) return zoneStripped;
  const halves = zoneStripped.split('::');
  if (halves.length > 2) return zoneStripped;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return zoneStripped;
  const groups = [...left, ...Array.from({ length: Math.max(0, missing) }, () => '0'), ...right];
  if (groups.length !== 8 || !groups.every(g => /^[0-9a-f]{1,4}$/.test(g))) return zoneStripped;
  const prefix = groups.slice(0, 4).map(g => g.replace(/^0+(?=[0-9a-f])/, '') || '0');
  return `${prefix.join(':')}::/64`;
};

export const resolveCustodySessionClientId = (req: Request, directAddress: string): string => {
  // Only trust X-Real-IP from loopback when explicitly running behind a trusted reverse proxy (08 P1-2).
  const trustProxy = process.env['CUSTODY_TRUST_PROXY'] === '1';
  const forwarded = trustProxy && isLoopbackCustodyPeer(directAddress)
    ? firstForwardedValue(req.headers.get('x-real-ip'))
    : '';
  return normalizeClientIp(forwarded || directAddress || 'unknown').slice(0, 64);
};
