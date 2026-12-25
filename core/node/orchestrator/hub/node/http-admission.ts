import { consumeToken, createTokenBucket } from '../../../api/runtime-adapter/security/rate-limit';
import { isLocalOperatorRequest } from '../../../api/server/health/redaction';
import { createGossipProfileAdmission, createRequestSlots } from '../../../api/server/network/gossip-admission';
import { resolveRequestClientIp } from '../../../api/server/network/relay-direct';
import { JSON_HEADERS } from '../../../api/server/utils';

type HubRpcSlot = {
  type: 'rpc';
  release: () => void;
  admitMessage: (raw: string | Uint8Array | ArrayBuffer, now?: number) => boolean;
};

export type HubSocketData = HubRpcSlot | { type: 'direct-runtime' };
type HubHttpSlot = {
  type: 'http';
  operatorAuthorized: boolean;
  operatorAuthSource: 'loopback' | 'bearer' | 'none';
  release: () => void;
};

const budgets = (operator: boolean) => ({
  http: operator ? createRequestSlots(2_048, 4_096, 256, 512) : createRequestSlots(128, 1_024, 32, 256),
  health: createRequestSlots(32, 128, 8, 32),
  // Direct handshakes and established sessions have their own transport limits.
  direct: operator ? createRequestSlots(8_192, 8_192, 64, 128) : createRequestSlots(128, 1_024, 16, 128),
  rpc: createRequestSlots(32, 256, 16, 256),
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
    const operatorAuthSource: 'loopback' | 'bearer' | 'none' = local ? 'loopback' : operatorAuthorized ? 'bearer' : 'none';
    const budget = operatorAuthorized ? operatorBudget : publicBudget;
    const upgrade = request.headers.get('upgrade')?.toLowerCase() === 'websocket';
    const direct = upgrade && url.pathname === '/ws';
    const rpc = upgrade && url.pathname === '/rpc';
    const health = url.pathname === '/api/health' && (request.method === 'GET' || request.method === 'HEAD');
    if (!operatorAuthorized && !direct && !health && (rpc || request.method !== 'OPTIONS') && underPressure()) {
      return busy();
    }
    const reserve = direct ? budget.direct : rpc ? budget.rpc : health ? budget.health : budget.http;
    const release = reserve(ip, now);
    if (!release) return busy();
    if (!rpc) return { type: 'http', operatorAuthorized, operatorAuthSource, release };
    return {
      type: 'rpc',
      release,
      admitMessage: (raw, at = Date.now()) => budget.messages.admit(ip, at)
        && consumeToken(budget.bytes, typeof raw === 'string' ? Buffer.byteLength(raw) : raw.byteLength),
    };
  };
};
