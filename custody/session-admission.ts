type SessionCreationLimiterOptions = {
  windowMs: number;
  perClientLimit: number;
  globalLimit: number;
  maxTrackedClients: number;
};

type Counter = { startedAt: number; count: number };

const requirePositiveSafeInt = (value: number, name: string): number => {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`CUSTODY_SESSION_LIMITER_OPTION_INVALID:${name}`);
  }
  return value;
};

export const createSessionCreationLimiter = (options: SessionCreationLimiterOptions) => {
  const windowMs = requirePositiveSafeInt(options.windowMs, 'windowMs');
  const perClientLimit = requirePositiveSafeInt(options.perClientLimit, 'perClientLimit');
  const globalLimit = requirePositiveSafeInt(options.globalLimit, 'globalLimit');
  const maxTrackedClients = requirePositiveSafeInt(options.maxTrackedClients, 'maxTrackedClients');
  const clients = new Map<string, Counter>();
  let global: Counter = { startedAt: 0, count: 0 };

  return (clientId: string, at = Date.now()): boolean => {
    if (!Number.isFinite(at)) return false;
    if (at - global.startedAt >= windowMs) global = { startedAt: at, count: 0 };
    if (global.count >= globalLimit) return false;

    let client = clients.get(clientId);
    if (client && at - client.startedAt >= windowMs) {
      clients.delete(clientId);
      client = undefined;
    }
    if (!client && clients.size >= maxTrackedClients) {
      for (const [id, counter] of clients) {
        if (at - counter.startedAt >= windowMs) clients.delete(id);
      }
      if (clients.size >= maxTrackedClients) return false;
    }
    client ??= { startedAt: at, count: 0 };
    if (client.count >= perClientLimit) return false;
    client.count += 1;
    global.count += 1;
    clients.set(clientId, client);
    return true;
  };
};

const firstForwardedValue = (value: string | null): string => value?.split(',')[0]?.trim() ?? '';
export const isLoopbackCustodyPeer = (address: string): boolean => {
  const normalized = address.trim().toLowerCase();
  return (
    normalized === '127.0.0.1'
    || normalized === '::1'
    || normalized === '::ffff:127.0.0.1'
    || normalized === '::ffff:7f00:1'
  );
};

export const resolveCustodySessionClientId = (req: Request, directAddress: string): string => {
  const forwarded = isLoopbackCustodyPeer(directAddress) ? firstForwardedValue(req.headers.get('x-real-ip')) : '';
  return (forwarded || directAddress || 'unknown').slice(0, 64);
};
