import { rpcSlotOfPublicPath } from '../../network/rpc-slots';
import { createRequestSlots } from '../../api/server/network/gossip-admission';
import { resolveRequestClientIp } from '../../api/server/network/relay-direct';
import { ORCHESTRATOR_JSON_HEADERS } from '../hub/operator-access';

// A fixed set of services bounds key cardinality. Large recovery bodies, chain
// requests and health polling cannot take the last slot of another service.
export const createOrchestratorAdmission = () => {
  const operator = createRequestSlots(2_048, 4_096, 256, 512);
  const health = createRequestSlots(32, 128, 8, 32);
  const recovery = createRequestSlots(16, 128, 4, 16);
  const rpc = createRequestSlots(128, 1_024, 32, 256);
  const api = createRequestSlots(128, 1_024, 32, 256);
  const web = createRequestSlots(512, 4_096, 96, 512);
  return (request: Request, url: URL, peer: string | null, authorized: boolean, now = Date.now()) => {
    const path = url.pathname;
    const reserve = authorized ? operator
      : path === '/api/health' && !url.searchParams.has('full') ? health
      : path === '/api/watchtower-proxy' ? recovery
      : rpcSlotOfPublicPath(path) !== null || path.startsWith('/api/tron/') ? rpc
      : path.startsWith('/api/') ? api : web;
    return reserve(resolveRequestClientIp(request, peer), now) ?? Response.json({ error: 'SERVICE_BUSY' }, {
      status: 429, headers: { ...ORCHESTRATOR_JSON_HEADERS, 'Retry-After': '1' },
    });
  };
};
