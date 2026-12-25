import { safeStringify } from '../../../../protocol/serialization';
import { parsePositiveDecimal } from '../../../../protocol/boundary/positive-decimal';
import { normalizeRuntimeId } from '../../../../protocol/identity/runtime-id';
import { isLocalOperatorRequest } from '../health/redaction';
import { fetchRpcProxyText } from '../rpc/proxy-safety';
import { isEntityId32, isRecord, JSON_HEADERS } from '../utils';
import { enforceFaucetPolicy, NO_TEST_MONEY } from './policy';

const SITE = 'https://xln.finance';
/** The checked value that is passed on, or null for a value that is refused. */
type Field = (value: unknown) => string | number | null;
const words = (maximum: number): Field => value =>
  typeof value === 'string' && value.trim() && value.trim().length <= maximum ? value.trim() : null;
const entity: Field = value => (isEntityId32(value) ? value : null);
const address: Field = value => (typeof value === 'string' && /^0x[0-9a-f]{40}$/i.test(value) ? value : null);
const runtime: Field = value => normalizeRuntimeId(value) || null;
const token: Field = (value = 1) => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null);
const amount: Field = value => (parsePositiveDecimal(value ?? '100') ? String(value ?? '100').trim() : null);
const symbol = words(32);
const jurisdiction = words(128);
/** Everything that a request for test money may carry to the site. The site itself waits up to 30 s for its chain. */
const FAUCETS: Readonly<Record<string, { timeoutMs: number; fields: Readonly<Record<string, Field>> }>> = {
  '/api/faucet/offchain': {
    timeoutMs: 20_000,
    fields: { userEntityId: entity, userRuntimeId: runtime, hubEntityId: entity, tokenId: token, amount },
  },
  '/api/faucet/reserve': {
    timeoutMs: 35_000,
    fields: { userEntityId: entity, tokenId: token, tokenSymbol: symbol, amount, jurisdiction },
  },
  '/api/faucet/erc20': { timeoutMs: 35_000, fields: { userAddress: address, tokenSymbol: symbol, amount, jurisdiction } },
  '/api/faucet/gas': { timeoutMs: 35_000, fields: { userAddress: address, jurisdiction } },
};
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

export async function preparePublicTestnetFaucet(
  request: Request,
  peerAddress: string | null,
  env: FaucetProxyEnv,
): Promise<Request | Response | null> {
  const url = new URL(request.url);
  const faucet = FAUCETS[url.pathname];
  if (!isPublicTestnetNode(env) || request.method !== 'POST' || !faucet) return null;
  if (!LOOPBACK_HOSTS.has(url.hostname) || !isLocalOperatorRequest(request, peerAddress)) {
    return failure(403, 'FAUCET_LOCAL_REQUEST_REQUIRED', 'Faucet proxy requires a local wallet');
  }

  const denied = await enforceFaucetPolicy(request, false, { ...env, XLN_PUBLIC_FAUCET: '1' }, JSON_HEADERS);
  if (denied) return denied;
  const body: unknown = await request.json();
  if (!isRecord(body)) return failure(400, 'FAUCET_REQUEST_INVALID', 'Invalid faucet request');
  const passed: Record<string, string | number> = {};
  for (const [name, read] of Object.entries(faucet.fields)) {
    const value = read(body[name]);
    if (value === null) return failure(400, 'FAUCET_REQUEST_INVALID', `The request for test money has no valid ${name}`);
    passed[name] = value;
  }
  return new Request(`${SITE}${url.pathname}`, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json' },
    body: safeStringify(passed),
  });
}

export async function maybeHandlePublicTestnetFaucet(
  request: Request,
  peerAddress: string | null,
  env: FaucetProxyEnv = process.env,
): Promise<Response | null> {
  const faucet = FAUCETS[new URL(request.url).pathname];
  if (!faucet) return null;
  const upstream = await preparePublicTestnetFaucet(request, peerAddress, env);
  if (!(upstream instanceof Request)) return upstream;
  try {
    const { response, text } = await fetchRpcProxyText(upstream.url, {
      method: upstream.method,
      redirect: upstream.redirect,
      headers: upstream.headers,
      body: await upstream.text(),
      // A connection that is used again can make fetch send the request twice, and the first one may have paid.
      keepalive: false,
    }, faucet.timeoutMs, 'FAUCET_PROXY_TIMEOUT');
    if (!response.headers.get('content-type')?.toLowerCase().includes('application/json')) {
      return failure(502, 'FAUCET_PROXY_FAILED', 'The public testnet faucet returned an invalid response');
    }
    if (!response.ok && text.includes('FAUCET_JURISDICTION_UNKNOWN')) return failure(404, 'FAUCET_JURISDICTION_UNKNOWN', NO_TEST_MONEY);
    if (!response.ok && text.includes('FAUCET_JURISDICTION_UNAVAILABLE')) {
      return failure(503, 'FAUCET_JURISDICTION_UNAVAILABLE', 'The test network is not reachable right now. Try again in a minute.');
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
  const upstream = `${SITE}${HUBS_PATH}${url.searchParams.get('includeOffline') === '1' ? '?includeOffline=1' : ''}`;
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
