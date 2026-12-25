import { RpcTransportUnavailableError, TRANSIENT_RPC_HTTP_STATUSES } from '../../kernel/failure';
import type { RpcBlockRangeReader, RpcReceiptBatch } from '../../receipt/reader';
import { sendRpcBatch } from '../../rpc-utils';
import { createStructuredLogger } from '../../../../support/logger';

const RPC_BLOCK_RANGE_METHOD = 'xln_getBlockRange';
export const RPC_RECEIPT_BATCH_METHOD = 'xln_getReceiptBatch';
export const RPC_RECEIPT_SETTLE_METHOD = 'xln_settleReceipts';
// The gateway deadline includes admission, provider pacing and the response.
const GATEWAY_ARRAY_READ_TIMEOUT_MS = 60_000;
const SETTLE_TIMEOUT_MS = 1_000;
const MAX_PENDING_IDS = 4_096;
const receiptLog = createStructuredLogger('jadapter.rpc');
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const createGatewayArrayReader = (
  rpcUrl: string,
  method: string,
  signal?: AbortSignal,
  timeoutMs = GATEWAY_ARRAY_READ_TIMEOUT_MS,
  watcher?: string,
) => {
  if (!rpcUrl) throw new Error('J_BLOCK_RANGE_RPC_URL_MISSING');
  return async (params: unknown[]) => {
    const replies = await sendRpcBatch(
      rpcUrl,
      [
        {
          jsonrpc: '2.0',
          id: 1,
          method,
          params,
        },
      ],
      timeoutMs,
      signal,
      'exact',
      watcher ? { watcher } : undefined,
    );
    const reply = replies.get(1);
    if (reply?.error?.code === -32090) throw new Error('J_WATCHER_RECEIPT_CACHE_INTEGRITY');
    if (reply?.error?.code !== undefined && TRANSIENT_RPC_HTTP_STATUSES.has(reply.error.code)) {
      throw new RpcTransportUnavailableError(`J_WATCHER_GATEWAY_HTTP_${reply.error.code}:${method}`);
    }
    if (replies.size !== 1 || reply?.error || !Array.isArray(reply?.result)) {
      throw new Error(`J_WATCHER_GATEWAY_REPLY_INVALID:${method}`);
    }
    return reply.result;
  };
};

export const createRpcBlockRangeReader = (rpcUrl: string, signal?: AbortSignal): RpcBlockRangeReader => {
  const read = createGatewayArrayReader(rpcUrl, RPC_BLOCK_RANGE_METHOD, signal);
  return (from, to) => read([from, to]);
};

// A scope spans one poll range or every linked recovery page. Only the
// caller checking the expected parent / final anchor can release its IDs.
type ReceiptScope = { batch: RpcReceiptBatch; settle(confirm: boolean): Promise<void> };
export type WatcherReceiptBatch = RpcReceiptBatch & { openRange?(): ReceiptScope };

const settleReceipts = async (rpcUrl: string, watcher: string, ids: string[], confirm: boolean) => {
  if (!ids.length) return;
  const action = confirm ? 'confirm' : 'cancel';
  try {
    // Cancellation must still reach the Gateway after the read owner aborts.
    const send = createGatewayArrayReader(rpcUrl, RPC_RECEIPT_SETTLE_METHOD, undefined, SETTLE_TIMEOUT_MS, watcher);
    const result = await send([action, ids]);
    if (result.length !== 2 || result.some(n => !Number.isSafeInteger(n) || n < 0) || result[0] + result[1] !== ids.length)
      throw new Error('J_WATCHER_RECEIPT_SETTLEMENT_INVALID');
  } catch (error) {
    // A lost acknowledgement cannot invalidate a verified observation, or
    // mask a proof failure when discarding. Never retry under a new owner.
    receiptLog.warn('watcher.receipt_settlement_failed', {
      action, count: ids.length, reason: error instanceof Error ? error.message : 'unknown',
    });
  }
};

const openReceiptScope = (
  rpcUrl: string, maxBlocks: RpcReceiptBatch['maxBlocks'], token: string, signal?: AbortSignal, timeout?: number,
): ReceiptScope => {
  const watcher = `${token}.${crypto.randomUUID()}`;
  const read = createGatewayArrayReader(rpcUrl, RPC_RECEIPT_BATCH_METHOD, signal, timeout, watcher);
  const ids: string[] = [];
  let closed = false;
  const batch: RpcReceiptBatch = { maxBlocks, async read(blocks) {
    if (closed) throw new Error('J_WATCHER_RECEIPT_SCOPE_CLOSED');
    const reply = await read([blocks]);
    const [results, pending] = reply;
    if (reply.length !== 2 || !Array.isArray(results) || results.length !== blocks.length ||
        !Array.isArray(pending) || pending.length > blocks.length ||
        pending.some(id => typeof id !== 'string' || !idPattern.test(id)) || new Set(pending).size !== pending.length)
      throw new Error('J_WATCHER_RECEIPT_SCOPE_INVALID');
    ids.push(...pending);
    // Long recoveries can outlast the Gateway retention window.
    if (ids.length > MAX_PENDING_IDS) ids.splice(0, ids.length - MAX_PENDING_IDS);
    return results;
  } };
  return { batch, settle: confirm => {
    closed = true;
    return settleReceipts(rpcUrl, watcher, ids.splice(0), confirm && !signal?.aborted);
  } };
};

export const createRpcReceiptBatch = (
  rpcUrl: string, maxBlocks: RpcReceiptBatch['maxBlocks'], signal?: AbortSignal, scalarTimeoutMs?: number,
  token = process.env['XLN_J_WATCHER_RECEIPT_TOKEN'],
): WatcherReceiptBatch => {
  const timeout = maxBlocks === 'individual' ? scalarTimeoutMs : GATEWAY_ARRAY_READ_TIMEOUT_MS;
  const read = createGatewayArrayReader(rpcUrl, RPC_RECEIPT_BATCH_METHOD, signal, timeout);
  const batch: RpcReceiptBatch = { maxBlocks, read: blocks => read([blocks]) };
  if (token === undefined) return batch;
  const url = new URL(rpcUrl);
  if (!/^[0-9a-f]{64}$/.test(token) || url.protocol !== 'http:' || url.username || url.password ||
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    throw new Error('J_WATCHER_RECEIPT_AUTH_INVALID');
  return { ...batch, openRange: () => openReceiptScope(rpcUrl, maxBlocks, token, signal, timeout) };
};
