import {
  loadJurisdictionsAsync,
  validateJurisdictionsDataValue,
  type JurisdictionsData,
} from '../../../../jurisdiction/adapter/kernel/jurisdiction-loader';
import { isActiveJurisdictionStatus } from '../../../../jurisdiction/adapter/kernel/config';
import { isLoopbackUrl } from '../../../network/p2p/loopback-url';
import { createStructuredLogger } from '../../../../support/logger';
import { safeStringify } from '../../../../protocol/serialization';
import { fetchRpcProxyText, readBoundedProxyRequest, RpcProxyError } from './proxy-safety';

// Only SDK read/build calls and already-signed broadcasts. Never expose node signing,
// account management, arbitrary paths or caller-selected upstream URLs.
const FULL_METHODS = new Map([
  ['getnowblock', ['GET', 'POST']],
  ['getblock', ['POST']],
  ['getblockbynum', ['POST']],
  ['getchainparameters', ['POST']],
  ['gettransactioninfobyid', ['POST']],
  ['triggerconstantcontract', ['POST']],
  ['estimateenergy', ['POST']],
  ['getaccountresource', ['POST']],
  ['getcontract', ['POST']],
  ['triggersmartcontract', ['POST']],
  ['broadcasthex', ['POST']],
]);

// Solidified reads: wallet balances/allowances remain on the same safe head,
// and included transaction raw_data binds dispute calldata to its sha256 txID.
// Signing, transaction construction and broadcasts never enter this read lane.
const SOLIDITY_METHODS = new Map([
  ['getnowblock', ['GET', 'POST']],
  ['gettransactionbyid', ['POST']],
  ['gettransactioninfobyid', ['POST']],
  ['getaccount', ['POST']],
  ['triggerconstantcontract', ['POST']],
]);

export function nativeRestUpstream(data: JurisdictionsData, pathname: string, method: string): string {
  const match = /^\/api\/tron\/(\d+)\/(wallet|walletsolidity)\/([a-z]+)$/.exec(pathname);
  if (!match) throw new RpcProxyError(400, 'TRON_PROXY_PATH_DENIED', pathname);
  const [, chain, lane, operation] = match;
  const allowed = operation ? (lane === 'walletsolidity' ? SOLIDITY_METHODS : FULL_METHODS).get(operation) : undefined;
  if (!allowed?.includes(method)) throw new RpcProxyError(400, 'TRON_PROXY_METHOD_DENIED', method);
  const configs = Object.values(data.jurisdictions).filter(
    config => config.chainId === Number(chain) && config.mode === 'tron' && isActiveJurisdictionStatus(config.status, config.chainId),
  );
  const config = configs[0];
  if (configs.length !== 1 || !config || config.mode !== 'tron')
    throw new RpcProxyError(400, 'TRON_PROXY_JURISDICTION_UNKNOWN', String(chain));
  const host = lane === 'walletsolidity' ? (config.tronSolidityHost ?? config.tronFullHost) : config.tronFullHost;
  return `${host.replace(/\/$/, '')}/${lane}/${operation}`;
}

export function nativeRestProxyHost(chainId: number): string {
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error('TRON_PROXY_CHAIN_ID_INVALID');
  return `/api/tron/${chainId}`;
}

export function publicNativeTransports(payload: string): string {
  const data = validateJurisdictionsDataValue(JSON.parse(payload));
  for (const config of Object.values(data['jurisdictions'] as Record<string, Record<string, unknown>>)) {
    if (config['mode'] !== 'tron') continue;
    const host = nativeRestProxyHost(Number(config['chainId']));
    config['tronFullHost'] = host;
    config['tronSolidityHost'] = host;
  }
  return safeStringify(data);
}

export function validateNativeRestBody(pathname: string, body: string): void {
  // TronWeb serializes an empty argument object as an absent HTTP body. These
  // parameterless reads are required by the chain-bound TAPOS/expiry checks;
  // parameterized reads, transaction construction and broadcast still require JSON.
  if (
    body === '' &&
    /^\/api\/tron\/\d+\/(?:wallet\/(?:getchainparameters|getnowblock)|walletsolidity\/getnowblock)$/.test(pathname)
  )
    return;
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new RpcProxyError(400, 'TRON_PROXY_JSON_INVALID', 'invalid JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new RpcProxyError(400, 'TRON_PROXY_JSON_INVALID', 'object required');
  }
}

export async function handleNativeRestProxy(
  req: Request,
  headers: HeadersInit,
  readJurisdictions: () => JurisdictionsData | Promise<JurisdictionsData> = loadJurisdictionsAsync,
): Promise<Response> {
  try {
    const url = new URL(req.url);
    if (url.search) throw new RpcProxyError(400, 'TRON_PROXY_QUERY_DENIED', 'query');
    const upstream = nativeRestUpstream(await readJurisdictions(), url.pathname, req.method);
    if (
      isLoopbackUrl(upstream) &&
      (process.env['BLOCK_LOCAL_RPC_PROXY'] === 'true' ||
        (process.env['NODE_ENV'] === 'production' && process.env['XLN_ALLOW_LOCAL_RPC_PROXY'] !== '1'))
    ) {
      return new Response(safeStringify({ error: 'Local RPC upstream is blocked in this environment' }), {
        status: 503,
        headers,
      });
    }
    const body = req.method === 'POST' ? await readBoundedProxyRequest(req) : undefined;
    if (body !== undefined) validateNativeRestBody(url.pathname, body);
    const tronApiKey = typeof process !== 'undefined'
      ? (process.env['TRONGRID_API_KEY'] || process.env['TRON_PRO_API_KEY'])
      : undefined;
    const result = await fetchRpcProxyText(
      upstream,
      {
        method: req.method,
        headers: {
          'content-type': 'application/json',
          ...(tronApiKey ? { 'TRON-PRO-API-KEY': tronApiKey } : {}),
        },
        ...(body === undefined ? {} : { body }),
        redirect: 'error',
      },
      5_000,
    );
    return new Response(result.text, { status: result.response.status, headers });
  } catch (error) {
    const log = createStructuredLogger('server.tron-proxy');
    const status = error instanceof RpcProxyError ? error.status : 502;
    const code = error instanceof RpcProxyError ? error.code : 'TRON_PROXY_UPSTREAM_FAILED';
    // A rejected client request never reached the node. Keep upstream failures actionable.
    if (status < 500) log.warn('request_rejected', { code, status });
    else log.error('request_failed', {
      path: new URL(req.url).pathname, code, status,
      error: error instanceof Error ? error.message : String(error),
    });
    return new Response(
      safeStringify({ error: code }),
      { status, headers },
    );
  }
}
