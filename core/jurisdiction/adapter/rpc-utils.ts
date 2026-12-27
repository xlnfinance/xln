import { ethers } from 'ethers';
import { firstUsableContractAddress } from '../machine/contract-address';
import { RpcAnswerError, RpcTransportUnavailableError } from '../../protocol/errors/j-adapter-failure';

export type RpcBatchCall = {
  method: string;
  params: unknown[];
};

export type RpcBatchSend = (calls: readonly RpcBatchCall[]) => Promise<unknown[]>;

export const mapConcurrent = async <T, R>(
  values: readonly T[],
  concurrency: number,
  mapper: (value: T, index: number) => Promise<R>,
): Promise<R[]> => {
  const results = new Array<R>(values.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < values.length) {
      const index = next;
      next += 1;
      const item = values[index];
      if (item === undefined) continue;
      results[index] = await mapper(item, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, () => worker()));
  return results;
};

/**
 * A JSON-RPC proxy caps how many calls one batch may carry
 * (`MAX_RPC_PROXY_BATCH_CALLS`, core/node/api/server/rpc/proxy-safety.ts) and
 * answers 413 above it, and the same read would never succeed. A poll reads its
 * whole block range at once, so send it as several batches instead of letting
 * the range dictate the batch size. Kept as a local constant because the
 * adapter must not import the server surface; it only has to stay at or below
 * it.
 */
export const MAX_RPC_BATCH_CALLS = 128;

export const sendBatchInChunks = async (
  sendBatch: RpcBatchSend,
  calls: readonly RpcBatchCall[],
  concurrentChunks: 1 | 2 | 4 | 8,
): Promise<unknown[]> => {
  if (calls.length <= MAX_RPC_BATCH_CALLS) return sendBatch(calls);
  const count = Math.ceil(calls.length / MAX_RPC_BATCH_CALLS);
  const results = new Array<PromiseSettledResult<unknown[]>>(count);
  let next = 0;
  let failed = false;
  // Refill a free slot without waiting for unrelated slower chunks. A failed
  // observation stops dispatch; drain every started request before rejecting
  // in input order. The next complete observation cannot overlap this one.
  const worker = async (): Promise<void> => {
    while (!failed && next < count) {
      const index = next++;
      const offset = index * MAX_RPC_BATCH_CALLS;
      try {
        results[index] = {
          status: 'fulfilled',
          value: await sendBatch(calls.slice(offset, offset + MAX_RPC_BATCH_CALLS)),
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
  error?: { message?: string };
};

export const EVEN_HEX_RE = /^0x(?:[0-9a-fA-F]{2})*$/;

export type JsonRpcBatchSender = (batch: RpcBatchRequest[]) => Promise<Map<number, RpcBatchResponse>>;

export type BatchCapableRpcProvider = ethers.JsonRpcProvider & {
  sendJsonRpcBatch: JsonRpcBatchSender;
};

export const getJsonRpcBatchSender = (provider: ethers.Provider): JsonRpcBatchSender | undefined => {
  const candidate = provider as Partial<BatchCapableRpcProvider>;
  const sender = candidate.sendJsonRpcBatch;
  return typeof sender === 'function'
    ? (batch: RpcBatchRequest[]) => sender.call(candidate, batch)
    : undefined;
};

export const decodeRpcResponse = (value: unknown): RpcBatchResponse => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new RpcTransportUnavailableError('RPC_BATCH_ITEM_INVALID');
  }
  const item = value as Record<string, unknown>;
  const id = item['id'];
  if (id !== undefined && (!Number.isSafeInteger(id) || Number(id) < 0)) {
    throw new RpcTransportUnavailableError('RPC_BATCH_ITEM_ID_INVALID');
  }
  const error = item['error'];
  if (error !== undefined && (!error || typeof error !== 'object' || Array.isArray(error))) {
    throw new RpcTransportUnavailableError('RPC_BATCH_ITEM_ERROR_INVALID');
  }
  const hasResult = Object.hasOwn(item, 'result');
  if (hasResult && error !== undefined) {
    throw new RpcTransportUnavailableError('RPC_BATCH_ITEM_BOTH_RESULT_AND_ERROR');
  }
  const errorMessage = (error as { message?: unknown } | undefined)?.message;
  return {
    ...(id === undefined ? {} : { id: Number(id) }),
    ...(hasResult ? { result: item['result'] } : {}),
    ...(error === undefined ? {} : { error: typeof errorMessage === 'string' ? { message: errorMessage } : {} }),
  };
};

/** Sends the calls as one batch and requires a result for each of them. */
export const readRpcBatch = async (
  calls: readonly RpcBatchCall[],
  send: (batch: RpcBatchRequest[]) => Promise<Map<number, RpcBatchResponse>>,
): Promise<unknown[]> => {
  if (calls.length === 0) return [];
  const batch = calls.map(({ method, params }, index): RpcBatchRequest => ({ id: index + 1, jsonrpc: '2.0', method, params }));
  const responses = await send(batch);
  return batch.map(({ id, method }) => {
    const response = responses.get(id);
    if (!response) throw new RpcTransportUnavailableError(`J_RECEIPT_BATCH_RESPONSE_MISSING:${id}:${method}`);
    if (response.error) {
      throw new RpcAnswerError(`J_RECEIPT_BATCH_CALL_FAILED:${id}:${method}:${String(response.error.message || 'unknown')}`);
    }
    if (!Object.hasOwn(response, 'result')) {
      throw new RpcTransportUnavailableError(`J_RECEIPT_BATCH_RESULT_MISSING:${id}:${method}`);
    }
    return response.result;
  });
};

const DEFAULT_RPC_BATCH_TIMEOUT_MS = 5_000;

/** A node without a limit lists the logs of any gap in one answer. Ours counts as a limit of the node: the page is
 * halved, so memory follows the step and not the gap. A single block cannot be halved and is read whole. */
const MAX_LOG_PAGE_BYTES = 4 * 1024 * 1024;

const isWideLogPage = ({ method, params }: RpcBatchCall): boolean => {
  const query = method === 'eth_getLogs' ? params[0] as { fromBlock?: unknown; toBlock?: unknown } | undefined : undefined;
  return query !== undefined && query.fromBlock !== query.toBlock;
};

/** Reads the answer to these calls, and gives up a page of logs as soon as it is too large. */
export const readRpcBody = async (response: Response, calls: readonly RpcBatchCall[]): Promise<unknown> => {
  if (!response.body || !calls.some(isWideLogPage)) return response.json();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return JSON.parse(text + decoder.decode()) as unknown;
    bytes += value.byteLength;
    if (bytes > MAX_LOG_PAGE_BYTES) {
      await reader.cancel();
      throw new RpcAnswerError(`RPC_LOG_PAGE_TOO_LARGE:${MAX_LOG_PAGE_BYTES}`);
    }
    text += decoder.decode(value, { stream: true });
  }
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
): Promise<Map<number, RpcBatchResponse>> => {
  if (batch.length === 0) return new Map();
  const controller = new AbortController();
  const timeoutHandle = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null;
  const transportFailure = (error: unknown): RpcTransportUnavailableError =>
    new RpcTransportUnavailableError(
      (error as Error)?.name === 'AbortError' ? `RPC_BATCH_TIMEOUT:${timeoutMs}` : 'RPC_BATCH_UNREACHABLE',
      { cause: error },
    );
  let json: unknown;
  // The timeout covers the body too: a server that sends headers and then
  // stalls the body used to hang the poll forever.
  try {
    let response: Response;
    try {
      response = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(batch),
        signal: controller.signal,
      });
    } catch (error) {
      throw transportFailure(error);
    }
    // Under 400 a node may still answer each call with an error, for example that a range of logs is too wide for it.
    if (!response.ok && response.status !== 400) throw new RpcTransportUnavailableError(`RPC_BATCH_HTTP_${response.status}`);
    try {
      json = await readRpcBody(response, batch);
    } catch (error) {
      if (error instanceof RpcAnswerError) throw error;
      if ((error as Error)?.name === 'AbortError') throw transportFailure(error);
      throw new RpcTransportUnavailableError('RPC_BATCH_INVALID_RESPONSE', { cause: error });
    }
  } finally {
    if (timeoutHandle !== null) clearTimeout(timeoutHandle);
  }
  if (!Array.isArray(json)) {
    throw new RpcTransportUnavailableError('RPC_BATCH_INVALID_RESPONSE');
  }
  const expectedIds = new Set(batch.map(item => item.id));
  const byId = new Map<number, RpcBatchResponse>();
  for (const rawItem of json) {
    const item = decodeRpcResponse(rawItem);
    if (item.id === undefined) {
      throw new RpcTransportUnavailableError('RPC_BATCH_ITEM_ID_MISSING');
    }
    if (!expectedIds.has(item.id)) {
      throw new RpcTransportUnavailableError(`RPC_BATCH_ITEM_ID_UNEXPECTED:${item.id}`);
    }
    if (byId.has(item.id)) {
      throw new RpcTransportUnavailableError(`RPC_BATCH_ITEM_ID_DUPLICATE:${item.id}`);
    }
    byId.set(item.id, item);
  }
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
