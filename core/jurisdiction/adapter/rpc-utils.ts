import { ethers } from 'ethers';
import { firstUsableContractAddress } from '../machine/contract-address';
import { RpcTransportUnavailableError, TRANSIENT_RPC_HTTP_STATUSES } from './kernel/failure';

export type RpcBatchCall = {
  method: string;
  params: unknown[];
};

export type RpcBatchSend = (calls: readonly RpcBatchCall[]) => Promise<unknown[]>;

/**
 * A JSON-RPC proxy caps how many calls one batch may carry
 * (`MAX_RPC_PROXY_BATCH_CALLS`, core/api/server/rpc/proxy-safety.ts) and
 * answers 413 above it. Split sparse headers and other bulk reads below
 * the proxy limit without making the adapter depend on the server.
 */
export const MAX_RPC_BATCH_CALLS = 128;

export const sendBatchInChunks = async <T, R>(
  sendBatch: (chunk: readonly T[]) => Promise<R[]>,
  calls: readonly T[],
  concurrentChunks: 1 | 2 | 4 | 8,
  batchCalls = MAX_RPC_BATCH_CALLS,
): Promise<R[]> => {
  if (!Number.isSafeInteger(batchCalls) || batchCalls < 1 || batchCalls > MAX_RPC_BATCH_CALLS)
    throw new Error('RPC_BATCH_CALL_LIMIT_INVALID');
  if (calls.length <= batchCalls) return sendBatch(calls);
  const count = Math.ceil(calls.length / batchCalls);
  const results = new Array<PromiseSettledResult<R[]>>(count);
  let next = 0;
  let failed = false;
  // Refill a free slot without waiting for unrelated slower chunks. A failed
  // observation stops dispatch; drain every started request before rejecting
  // in input order. The next complete observation cannot overlap this one.
  const worker = async (): Promise<void> => {
    while (!failed && next < count) {
      const index = next++;
      const offset = index * batchCalls;
      try {
        results[index] = {
          status: 'fulfilled',
          value: await sendBatch(calls.slice(offset, offset + batchCalls)),
        };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
        failed = true;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrentChunks, count) }, worker));
  return results.slice(0, next).flatMap(result => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
};

export type DebugEventEmitter = {
  sendDebugEvent(payload: Record<string, unknown>): void;
};

export type RpcBatchRequest = {
  id: number;
  jsonrpc: '2.0';
  method: string;
  params: unknown[];
};

export type RpcBatchResponse = {
  id?: number;
  result?: unknown;
  error?: { code?: number; message?: string; data?: string };
};

export const decodeRpcResponse = (
  value: unknown,
  InvalidReply: ErrorConstructor | typeof RpcTransportUnavailableError = RpcTransportUnavailableError,
): RpcBatchResponse => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidReply('RPC_BATCH_ITEM_INVALID');
  }
  const item = value as Record<string, unknown>;
  const id = item['id'];
  if (id !== undefined && (!Number.isSafeInteger(id) || Number(id) < 0)) {
    throw new InvalidReply('RPC_BATCH_ITEM_ID_INVALID');
  }
  const error = item['error'];
  if (error !== undefined && (!error || typeof error !== 'object' || Array.isArray(error))) {
    throw new InvalidReply('RPC_BATCH_ITEM_ERROR_INVALID');
  }
  const errorRecord =
    error && typeof error === 'object' && !Array.isArray(error) ? (error as Record<string, unknown>) : undefined;
  const errorMessage = typeof errorRecord?.['message'] === 'string' ? errorRecord['message'] : undefined;
  const errorCode = errorRecord?.['code'];
  if (errorCode !== undefined && (typeof errorCode !== 'number' || !Number.isSafeInteger(errorCode)))
    throw new InvalidReply('RPC_BATCH_ITEM_ERROR_CODE_INVALID');
  return {
    ...(id === undefined ? {} : { id: Number(id) }),
    ...(Object.hasOwn(item, 'result') ? { result: item['result'] } : {}),
    ...(error === undefined
      ? {}
      : {
          error: {
            ...(errorCode === undefined ? {} : { code: errorCode }),
            ...(typeof errorRecord?.['data'] === 'string' ? { data: errorRecord['data'] } : {}),
            ...(errorMessage === undefined ? {} : { message: errorMessage }),
          },
        }),
  };
};

const DEFAULT_RPC_BATCH_TIMEOUT_MS = 5_000;

export class RpcReadHttpError extends RpcTransportUnavailableError {
  constructor(readonly status: number) {
    super(`RPC_READ_HTTP_${status}`);
  }
}

/** Keep the provider's RPC codecs while a read owner controls the HTTP lifetime. */
export const bindRpcReadCancellation = (
  connection: ethers.FetchRequest,
  owner: AbortSignal,
  dispatched?: () => void,
): ethers.FetchRequest => {
  connection.getUrlFunc = async request => {
    const protocol = new URL(request.url).protocol;
    if (
      (protocol !== 'http:' && protocol !== 'https:') ||
      (protocol !== 'https:' && request.credentials && !request.allowInsecureAuthentication)
    )
      throw new Error('RPC_READ_TRANSPORT_UNSUPPORTED');
    const deadline = AbortSignal.timeout(request.timeout);
    const signal = AbortSignal.any([owner, deadline]);
    try {
      if (!signal.aborted) dispatched?.();
      const response = await fetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body ? Uint8Array.from(request.body) : null,
        redirect: 'manual',
        signal,
      });
      if (TRANSIENT_RPC_HTTP_STATUSES.has(response.status)) {
        await response.body?.cancel();
        throw new RpcReadHttpError(response.status);
      }
      return {
        statusCode: response.status,
        statusMessage: response.statusText,
        headers: Object.fromEntries(response.headers),
        body: new Uint8Array(await response.arrayBuffer()),
      };
    } catch (error) {
      if (error instanceof RpcTransportUnavailableError) throw error;
      const reason = owner.aborted ? 'CANCELLED' : deadline.aborted ? 'TIMEOUT' : 'UNREACHABLE';
      throw new RpcTransportUnavailableError(`RPC_READ_${reason}`, { cause: error });
    }
  };
  return connection;
};

export const isDebugEventEmitter = (value: unknown): value is DebugEventEmitter =>
  typeof value === 'object' &&
  value !== null &&
  'sendDebugEvent' in value &&
  typeof value.sendDebugEvent === 'function';

export const firstAddress = (...values: Array<unknown>): string => firstUsableContractAddress(...values) ?? '';

export const sendRpcBatch = async (
  rpcUrl: string,
  batch: RpcBatchRequest[],
  timeoutMs = DEFAULT_RPC_BATCH_TIMEOUT_MS,
  owner?: AbortSignal,
  replyPolicy?: 'exact',
  transport?: { watcher?: string; onHeaders?: (headers: Headers) => void },
): Promise<Map<number, RpcBatchResponse>> => {
  if (batch.length === 0) return new Map();
  const watcher = transport?.watcher;
  const controller = new AbortController();
  const signal = owner ? AbortSignal.any([controller.signal, owner]) : controller.signal;
  const timeoutHandle = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;
  const transportFailure = (error: unknown): RpcTransportUnavailableError =>
    new RpcTransportUnavailableError(
      owner?.aborted
        ? 'RPC_BATCH_CANCELLED'
        : (error as Error)?.name === 'AbortError'
          ? `RPC_BATCH_TIMEOUT:${timeoutMs}`
          : 'RPC_BATCH_UNREACHABLE',
      { cause: error },
    );
  // A malformed exact receipt envelope is a protocol violation. Generic
  // index reads retry unusable responses before publishing a range.
  const InvalidReply = replyPolicy === 'exact' ? Error : RpcTransportUnavailableError;
  let json: unknown;
  // The timeout covers the body too: a server that sends headers and then
  // stalls the body used to hang the poll forever.
  try {
    let response: Response;
    try {
      response = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(watcher ? { 'x-xln-watcher': watcher } : {}) },
        ...(watcher ? { redirect: 'error' } : {}),
        body: JSON.stringify(batch),
        signal,
      });
    } catch (error) {
      throw transportFailure(error);
    }
    if (!response.ok) throw new RpcTransportUnavailableError(`RPC_BATCH_HTTP_${response.status}`);
    try {
      json = await response.json();
    } catch (error) {
      if (signal.aborted || (error as Error)?.name === 'AbortError') throw transportFailure(error);
      throw new InvalidReply('RPC_BATCH_INVALID_RESPONSE', { cause: error });
    }
    transport?.onHeaders?.(response.headers);
  } finally {
    if (timeoutHandle !== null) clearTimeout(timeoutHandle);
  }
  if (!Array.isArray(json)) {
    throw new InvalidReply('RPC_BATCH_INVALID_RESPONSE');
  }
  const byId = new Map<number, RpcBatchResponse>();
  const pending = replyPolicy === 'exact' ? new Set(batch.map(request => request.id)) : undefined;
  for (const rawItem of json) {
    const item = decodeRpcResponse(rawItem, InvalidReply);
    if (
      pending &&
      (item.id === undefined || !pending.delete(item.id) || Object.hasOwn(item, 'result') === Boolean(item.error))
    )
      throw new InvalidReply('RPC_BATCH_INVALID_RESPONSE');
    if (item.id !== undefined) {
      byId.set(item.id, item);
    }
  }
  if (pending?.size) throw new Error('RPC_BATCH_RESPONSE_MISSING');
  return byId;
};

export const linkArtifactBytecode = (bytecode: string, libraries: Record<string, string>): string => {
  let linked = bytecode.startsWith('0x') ? bytecode.slice(2) : bytecode;

  for (const [libraryName, address] of Object.entries(libraries)) {
    if (!address) {
      throw new Error(`Missing linked library address for ${libraryName}`);
    }
    const normalizedAddress = address.replace(/^0x/, '').toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(normalizedAddress)) {
      throw new Error(`Invalid linked library address for ${libraryName}: ${address}`);
    }
    // solc identifies each linked library by the first 34 hex characters of
    // keccak256("source.sol:Library"). Replacing the generic placeholder regex
    // would silently point *every* library at the first supplied address. That
    // happened to work while Depository linked only Account, then became a
    // mainnet deployment failure as soon as Bounds and Registry were split out.
    const placeholderHash = ethers.id(libraryName).slice(2, 36);
    const placeholder = `__$${placeholderHash}$__`;
    if (!linked.includes(placeholder)) {
      throw new Error(`Linked library placeholder not found for ${libraryName}`);
    }
    linked = linked.split(placeholder).join(normalizedAddress);
  }

  if (/__\$[0-9a-fA-F]{34}\$__/.test(linked)) {
    throw new Error('Unresolved library placeholders remain in linked bytecode');
  }

  return `0x${linked}`;
};
