type RateWindow = {
  startedAt: number | null;
  total: number;
  clients: Map<string, number>;
};

export type GossipProfileAdmission = {
  admit: (clientId: string, now?: number) => boolean;
  retryAfterSeconds: number;
};

const normalizeClientId = (clientId: unknown): string => {
  if (typeof clientId !== 'string') return 'unknown';
  const trimmed = clientId.trim();
  return trimmed.length > 0 ? trimmed : 'unknown';
};

export const createGossipProfileAdmission = (
  windowMs = 60_000,
  perClientLimit = 30,
  globalLimit = 300,
): GossipProfileAdmission => {
  if (typeof windowMs !== 'number' || !Number.isFinite(windowMs) || windowMs <= 0) {
    throw new RangeError('GOSSIP_ADMISSION_WINDOW_MS_INVALID');
  }
  if (
    typeof perClientLimit !== 'number' ||
    !Number.isSafeInteger(perClientLimit) ||
    perClientLimit < 0
  ) {
    throw new RangeError('GOSSIP_ADMISSION_PER_CLIENT_LIMIT_INVALID');
  }
  if (
    typeof globalLimit !== 'number' ||
    !Number.isSafeInteger(globalLimit) ||
    globalLimit < 0
  ) {
    throw new RangeError('GOSSIP_ADMISSION_GLOBAL_LIMIT_INVALID');
  }

  let window: RateWindow = { startedAt: null, total: 0, clients: new Map() };
  const retryAfterSeconds = Math.max(1, Math.ceil(windowMs / 1_000));
  return {
    retryAfterSeconds,
    admit: (clientId, now = Date.now()) => {
      if (typeof now !== 'number' || !Number.isFinite(now) || now < 0) {
        return false;
      }
      if (window.startedAt === null) {
        window = { startedAt: now, total: 0, clients: new Map() };
      } else if (now - window.startedAt >= windowMs) {
        window = { startedAt: now, total: 0, clients: new Map() };
      }
      const normalizedClientId = normalizeClientId(clientId);
      const clientCount = window.clients.get(normalizedClientId) ?? 0;
      if (window.total >= globalLimit || clientCount >= perClientLimit) return false;
      window.total += 1;
      window.clients.set(normalizedClientId, clientCount + 1);
      return true;
    },
  };
};
