import { safeStringify } from '../../../../protocol/serialization';
import { normalizeRuntimeId } from '../../../../protocol/identity/runtime-id';
import { isLocalOperatorRequest } from '../health/redaction';
import { fetchRpcProxyText } from '../rpc/proxy-safety';
import { isEntityId32, isRecord, JSON_HEADERS } from '../utils';
import { enforceFaucetPolicy } from './policy';

const OFFCHAIN_PATH = '/api/faucet/offchain';
const OFFCHAIN_UPSTREAM = `https://xln.finance${OFFCHAIN_PATH}`;
const OFFCHAIN_TIMEOUT_MS = 20_000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

type FaucetProxyEnv = Readonly<Record<string, string | undefined>>;

const failure = (status: number, code: string, error: string): Response =>
  Response.json({ success: false, code, error }, { status, headers: JSON_HEADERS });

export async function preparePublicTestnetOffchainFaucet(
  request: Request,
  peerAddress: string | null,
  env: FaucetProxyEnv,
): Promise<Request | Response | null> {
  const url = new URL(request.url);
  if (
    env['XLN_PUBLIC_TESTNET_FAUCET_PROXY'] !== '1' ||
    env['XLN_LOCAL_SIMULATION'] !== 'false' ||
    !env['XLN_LOCAL_INSTANCE_ID'] ||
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
