import { consumeToken, createTokenBucket } from '../../../api/runtime-adapter/security/rate-limit';
import { isLocalOperatorRequest } from '../../../api/server/health/redaction';
import { createGossipProfileAdmission } from '../../../api/server/network/gossip-admission';
import { resolveRequestClientIp } from '../../../api/server/network/relay-direct';
import { JSON_HEADERS } from '../../../api/server/utils';

type HubRpcSlot = {
  type: 'rpc';
  release: () => void;
  admitMessage: (raw: string | Uint8Array | ArrayBuffer, now?: number) => boolean;
};

export type HubSocketData = HubRpcSlot | { type: 'direct-runtime' };
type HubHttpSlot = { type: 'http'; operatorAuthorized: boolean; release: () => void };

// Rate windows expire independently of outstanding requests and long-lived RPC sockets.
const slots = (perIp: number, total: number, activePerIp: number, activeTotal: number) => {
  const rate = createGossipProfileAdmission(1_000, perIp, total);
  const byIp = new Map<string, number>();
  let active = 0;
  return (ip: string, now: number) => {
    const count = byIp.get(ip) ?? 0;
    if (active >= activeTotal || count >= activePerIp || !rate.admit(ip, now)) return null;
    byIp.set(ip, count + 1);
    active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      active--;
      const remaining = (byIp.get(ip) ?? 0) - 1;
      if (remaining > 0) byIp.set(ip, remaining);
      else byIp.delete(ip);
    };
  };
};

const budgets = (operator: boolean) => ({
  http: operator ? slots(2_048, 4_096, 256, 512) : slots(128, 1_024, 32, 256),
  health: slots(32, 128, 8, 32),
  // Direct handshakes and established sessions have their own transport limits.
  direct: operator ? slots(8_192, 8_192, 64, 128) : slots(128, 1_024, 16, 128),
  rpc: slots(32, 256, 16, 256),
  messages: createGossipProfileAdmission(1_000, 512, 4_096),
  bytes: createTokenBucket(64 * 1024 * 1024, 64 * 1024 * 1024),
});

const busy = (): Response => Response.json({ error: 'HUB_BUSY' }, {
  status: 429,
  headers: { ...JSON_HEADERS, 'Retry-After': '1' },
});

export const createHubHttpAdmission = (underPressure: () => boolean) => {
  const publicBudget = budgets(false);
  const operatorBudget = budgets(true);
  const authAttempts = createGossipProfileAdmission(1_000, 256, 2_048);
  return (
    request: Request,
    url: URL,
    peer: string | null,
    verifyAdmin: (() => boolean) | null,
    now = Date.now(),
  ): HubHttpSlot | HubRpcSlot | Response => {
    const ip = resolveRequestClientIp(request, peer);
    const local = isLocalOperatorRequest(request, peer);
    if (!local && verifyAdmin && !authAttempts.admit(ip, now)) return busy();
    const operatorAuthorized = local || (verifyAdmin?.() ?? false);
    const budget = operatorAuthorized ? operatorBudget : publicBudget;
    const upgrade = request.headers.get('upgrade') === 'websocket';
    const direct = upgrade && url.pathname === '/ws';
    const rpc = upgrade && url.pathname === '/rpc';
    const health = url.pathname === '/api/health' && (request.method === 'GET' || request.method === 'HEAD');
    if (!operatorAuthorized && !direct && !health && (rpc || request.method !== 'OPTIONS') && underPressure()) {
      return busy();
    }
    const reserve = direct ? budget.direct : rpc ? budget.rpc : health ? budget.health : budget.http;
    const release = reserve(ip, now);
    if (!release) return busy();
    if (!rpc) return { type: 'http', operatorAuthorized, release };
    return {
      type: 'rpc',
      release,
      admitMessage: (raw, at = Date.now()) => budget.messages.admit(ip, at)
        && consumeToken(budget.bytes, typeof raw === 'string' ? Buffer.byteLength(raw) : raw.byteLength),
    };
  };
};
