import { safeStringify } from '../../../../protocol/serialization';
import { normalizeRuntimeId } from '../../../../protocol/identity/runtime-id';
import { isLocalOperatorRequest } from '../health/redaction';
import { fetchRpcProxyText } from '../rpc/proxy-safety';
import { isEntityId32, isRecord, JSON_HEADERS } from '../utils';
import { enforceFaucetPolicy } from './policy';

const OFFCHAIN_PATH = '/api/faucet/offchain';
const OFFCHAIN_UPSTREAM = `https://xln.finance${OFFCHAIN_PATH}`;
const OFFCHAIN_TIMEOUT_MS = 20_000;
const HUBS_PATH = '/api/hubs';
// Shorter than the 8 s that a wallet waits for its networks and hubs together.
const HUBS_TIMEOUT_MS = 5_000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

type FaucetProxyEnv = Readonly<Record<string, string | undefined>>;

const failure = (status: number, code: string, error: string): Response =>
  Response.json({ success: false, code, error }, { status, headers: JSON_HEADERS });

/** A node that a person installed for the testnet. It takes its networks, relay and test money from the site already. */
const isPublicTestnetNode = (env: FaucetProxyEnv): boolean =>
  env['XLN_PUBLIC_TESTNET_FAUCET_PROXY'] === '1' && env['XLN_LOCAL_SIMULATION'] === 'false' && Boolean(env['XLN_LOCAL_INSTANCE_ID']);

export async function preparePublicTestnetOffchainFaucet(
  request: Request,
  peerAddress: string | null,
  env: FaucetProxyEnv,
): Promise<Request | Response | null> {
  const url = new URL(request.url);
  if (
    !isPublicTestnetNode(env) ||
    request.method !== 'POST' || url.pathname !== OFFCHAIN_PATH
  ) return null;
  if (!LOOPBACK_HOSTS.has(url.hostname) || !isLocalOperatorRequest(request, peerAddress)) {
    return failure(403, 'FAUCET_LOCAL_REQUEST_REQUIRED', 'Faucet proxy requires a local wallet');
  }

  const denied = await enforceFaucetPolicy(request, false, { ...env, XLN_PUBLIC_FAUCET: '1' }, JSON_HEADERS);
  if (denied) return denied;
  const body: unknown = await request.json();
  if (!isRecord(body)) return failure(400, 'FAUCET_REQUEST_INVALID', 'Invalid faucet request');
  const { userEntityId, hubEntityId, tokenId = 1 } = body;
  const amount = String(body['amount'] ?? '100').trim();
  const userRuntimeId = normalizeRuntimeId(body['userRuntimeId']);
  if (!isEntityId32(userEntityId) || !isEntityId32(hubEntityId) || !userRuntimeId ||
      typeof tokenId !== 'number' || !Number.isSafeInteger(tokenId) || tokenId <= 0) {
    return failure(400, 'FAUCET_REQUEST_INVALID', 'Expected a user, Runtime, hub, token and amount');
  }
  return new Request(OFFCHAIN_UPSTREAM, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json' },
    body: safeStringify({ userEntityId, userRuntimeId, hubEntityId, tokenId, amount }),
  });
}

export async function maybeHandlePublicTestnetOffchainFaucet(
  request: Request,
  peerAddress: string | null,
  env: FaucetProxyEnv = process.env,
): Promise<Response | null> {
  const upstream = await preparePublicTestnetOffchainFaucet(request, peerAddress, env);
  if (!(upstream instanceof Request)) return upstream;
  try {
    const { response, text } = await fetchRpcProxyText(upstream.url, {
      method: upstream.method,
      redirect: upstream.redirect,
      headers: upstream.headers,
      body: await upstream.text(),
    }, OFFCHAIN_TIMEOUT_MS, 'FAUCET_PROXY_TIMEOUT');
    if (!response.headers.get('content-type')?.toLowerCase().includes('application/json')) {
      return failure(502, 'FAUCET_PROXY_FAILED', 'The public testnet faucet returned an invalid response');
    }
    const headers = new Headers(JSON_HEADERS);
    const retryAfter = response.headers.get('retry-after');
    if (response.status === 429 && retryAfter) headers.set('retry-after', retryAfter);
    return new Response(text, { status: response.status, headers });
  } catch {
    return failure(502, 'FAUCET_PROXY_FAILED', 'The public testnet faucet request failed');
  }
}

/**
 * Only the site knows which hubs it runs and which are online, because every hub keeps its connection there.
 * The node asks it, so a new owner gets the same choice of hubs as in the web wallet.
 */
export async function maybeHandlePublicTestnetHubs(
  request: Request,
  peerAddress: string | null,
  env: FaucetProxyEnv = process.env,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (!isPublicTestnetNode(env) || request.method !== 'GET' || url.pathname !== HUBS_PATH) return null;
  if (!LOOPBACK_HOSTS.has(url.hostname) || !isLocalOperatorRequest(request, peerAddress)) {
    return failure(403, 'HUBS_LOCAL_REQUEST_REQUIRED', 'The list of hubs requires a local wallet');
  }
  const upstream = `https://xln.finance${HUBS_PATH}${url.searchParams.get('includeOffline') === '1' ? '?includeOffline=1' : ''}`;
  try {
    const { response, text } = await fetchRpcProxyText(upstream, { redirect: 'error' }, HUBS_TIMEOUT_MS, 'HUBS_PROXY_TIMEOUT');
    if (!response.ok || !response.headers.get('content-type')?.toLowerCase().includes('application/json')) {
      return failure(502, 'HUBS_PROXY_FAILED', 'The testnet returned no list of hubs');
    }
    return new Response(text, { headers: JSON_HEADERS });
  } catch {
    return failure(502, 'HUBS_PROXY_FAILED', 'The testnet did not answer with its list of hubs');
  }
}
