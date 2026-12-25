import { safeStringify } from '../../../../core/protocol/serialization';
import { requireBoundaryRecord } from '../../../../core/protocol/boundary-validation';
import { startStandaloneRelayServer } from '../../../../core/network/relay/standalone-server';
import { isPreflightRead, preflightProvider, preflightRpcError, runtimeRpc } from '../provider';
import { networks } from '../identities';
import { sanitizeDeploymentMessage } from '../../deployment/evidence.cjs';
import { readCliOption } from '../../../../core/config/cli';
import { isLoopbackUrl } from '../../../../core/network/p2p/loopback-url';
import { startParentLivenessWatch } from '../../../../core/support/process/parent-watch';
import { openExecutionWriters } from './execution-writer';
import { hostedGate } from './gateway/hosted/rpc';
import { sendRpcBatch, type RpcBatchRequest } from '../../../../core/jurisdiction/adapter/rpc-utils';
import { createHeaderReadQueue, HeaderReadCancelled, requireLiveHeaderClient } from './header-read-queue';
import { createReadPacer, readPacedState, waitForReadDelay } from './read-pacing';
import { readPositiveIntegerEnv } from '../../../../core/config/environment';
import { RPC_RECEIPT_BATCH_METHOD, RPC_RECEIPT_SETTLE_METHOD } from '../../../../core/jurisdiction/adapter/rpc/watcher/rpc-watcher-block-range';
import { beginHeaderTiming } from './gateway/header-timing';
import { CacheIntegrityError } from './gateway/cache/rows';
import { createWatcherReceiptReader } from './gateway/watcher-receipts';
import { createArbitrumHeaderRouter, parseSecondaryHeaderRpc, resolveLogIndex, verifySecondaryHeaderRpc } from './arbitrum-header-rpc';

const requestedApi = readCliOption(process.argv.slice(2), '--api-base', 'http://localhost:8080');
const endpoint = new URL(requestedApi);
if (
  !isLoopbackUrl(requestedApi) ||
  endpoint.protocol !== 'http:' ||
  endpoint.pathname !== '/' ||
  endpoint.username ||
  endpoint.password ||
  endpoint.search ||
  endpoint.hash
)
  throw new Error('USDC_PREFLIGHT_LOCAL_GATEWAY_REQUIRED');
const apiBase = endpoint.origin;
const catalogPath = process.env['XLN_JURISDICTIONS_PATH'] ?? '';
const providers = new Map<string, ReturnType<typeof preflightProvider>>();
const logSources = new Map<number, Awaited<ReturnType<typeof resolveLogIndex>>>();
for (const chain of networks) {
  const archive = process.env[chain.env];
  if (!archive) throw new Error(`USDC_EXECUTION_HISTORY_RPC_REQUIRED:${chain.env}`);
  const { chainId } = chain;
  const source = await resolveLogIndex(chainId, runtimeRpc(chain), process.env[`POC_LOG_INDEX_RPC_${chainId}`]);
  logSources.set(chainId, source);
  providers.set(chain.path, preflightProvider(source.primary, chainId));
  providers.set('/current' + chain.path, providers.get(chain.path)!);
  providers.set('/history' + chain.path, preflightProvider(archive, chainId));
}
const configuredSecondary = process.env['POC_ARBITRUM_SECONDARY_HEADER_RPC'];
const secondaryHeaderRpc = configuredSecondary === undefined ? undefined
  : parseSecondaryHeaderRpc(runtimeRpc(networks[1]), configuredSecondary);
const useSecondaryHeaderRpc = secondaryHeaderRpc === undefined ? undefined : createArbitrumHeaderRouter(
  await verifySecondaryHeaderRpc(runtimeRpc(networks[1]), secondaryHeaderRpc),
);
const executionWriters = await openExecutionWriters(process.argv.slice(2), apiBase, catalogPath, providers);
export const hostedPublication = hostedGate(executionWriters.size);

const reported = new Set<string>();
const watcherMethods = new Set<string>([RPC_RECEIPT_BATCH_METHOD, RPC_RECEIPT_SETTLE_METHOD]);
const currentHeaderMethods = new Set(['eth_chainId', 'eth_blockNumber', 'eth_getBlockByNumber', 'eth_getBlockByHash']);
type GatewayCall = { id: unknown; method: string; params: unknown[] };
const primaryHeaderLane = { queue: createHeaderReadQueue(), cooldownUntilMs: 0 };
const secondaryHeaderLane = { queue: createHeaderReadQueue(), cooldownUntilMs: 0 };
const logIndexLane = { queue: createHeaderReadQueue(), cooldownUntilMs: 0 };
const paceRead = process.env['POC_RPC_READ_PACING'] === '1' ? createReadPacer() : null;
const headerIntervalMs = readPositiveIntegerEnv('POC_RPC_HEADER_INTERVAL_MS', 500);
const receiptIntervalMs = readPositiveIntegerEnv('POC_RPC_RECEIPT_INTERVAL_MS', 1_000);

const readHeaderBatch = async (calls: GatewayCall[], chainId: number, signal: AbortSignal) => {
  const { primary: primaryRpc, index } = logSources.get(chainId)!;
  const indexed = calls.some(call => call.method === 'eth_getLogs');
  const logIndex = indexed ? index : undefined;
  const secondary = !indexed && secondaryHeaderRpc !== undefined && useSecondaryHeaderRpc?.(chainId, calls) === true;
  const rpc = logIndex ?? (secondary ? secondaryHeaderRpc : primaryRpc);
  const lane = logIndex !== undefined ? logIndexLane : secondary ? secondaryHeaderLane : primaryHeaderLane;
  const timing = beginHeaderTiming(calls, chainId, rpc, lane, signal);
  let release: (() => void) | undefined;
  try {
    release = await lane.queue.acquire(signal);
    timing?.mark('admitted');
    requireLiveHeaderClient(signal);
    const cooldown = lane.cooldownUntilMs - performance.now();
    if (cooldown > 0) {
      await waitForReadDelay(cooldown, signal);
      timing?.mark('cooldown-ended');
    }
    const batch: RpcBatchRequest[] = calls.map(call => {
      if (typeof call.id !== 'number' || !Number.isSafeInteger(call.id) || call.id < 0)
        throw new Error('USDC_PREFLIGHT_HEADER_REQUEST_ID_INVALID');
      return { id: call.id, jsonrpc: '2.0', method: call.method, params: call.params };
    });
    if (paceRead) {
      await paceRead(rpc, headerIntervalMs, signal);
      timing?.mark('pacing-ended');
    }
    requireLiveHeaderClient(signal);
    timing?.mark('sent');
    const responses = await sendRpcBatch(rpc, batch, 10_000, signal);
    timing?.mark('upstream-replied');
    return batch.map(call => {
      const reply = responses.get(call.id);
      if (!reply || (!reply.error && !Object.hasOwn(reply, 'result')))
        throw new Error('USDC_PREFLIGHT_HEADER_RESPONSE_MISSING');
      // A provider's JSON-RPC refusal inside HTTP 200 (range limits, pruning)
      // reaches the watcher as a typed error; record the evidence here too.
      if (reply.error)
        process.stderr.write(`USDC_PREFLIGHT_HEADER_CALL_ERROR:${new URL(rpc).host}:${call.method}:${reply.error.code ?? 'rpc-error'}\n`);
      return {
        jsonrpc: '2.0',
        id: call.id,
        ...(reply.error ? { error: preflightRpcError(reply.error) } : { result: reply.result }),
      };
    });
  } catch (error) {
    const failure = preflightRpcError(error);
    if (signal.aborted || error instanceof HeaderReadCancelled) {
      timing?.mark('cancelled');
      return calls.map(call => ({ jsonrpc: '2.0', id: call.id, error: failure }));
    }
    const rawFailure = error instanceof Error ? error.message : '';
    const rateLimited = rawFailure === 'RPC_BATCH_HTTP_429';
    if (rateLimited) lane.cooldownUntilMs = performance.now() + 1_000;
    const rpcTimeout = rawFailure === 'RPC_BATCH_TIMEOUT:10000';
    timing?.mark('failed', rateLimited || rpcTimeout ? rawFailure : failure.message);
    process.stderr.write(`USDC_PREFLIGHT_HEADER_BATCH_REJECTED:${failure.message}\n`);
    const detail =
      error instanceof Error
        ? `${error.message}; cause=${error.cause instanceof Error ? error.cause.message : ''}`
        : 'unknown';
    process.stderr.write(
      `USDC_PREFLIGHT_HEADER_BATCH_EVIDENCE:${new URL(rpc).host}:${sanitizeDeploymentMessage(detail, '', rpc)}\n`,
    );
    return calls.map(call => ({ jsonrpc: '2.0', id: call.id, error: failure }));
  } finally {
    release?.();
    timing?.finish();
  }
};

const readPacedReceipt = async (
  call: GatewayCall,
  rpc: string,
  chainId: number,
  signal: AbortSignal,
  pace: ReturnType<typeof createReadPacer>,
  replyPolicy?: 'exact',
  dispatched?: () => void,
) => {
  await pace(rpc, receiptIntervalMs, signal);
  requireLiveHeaderClient(signal);
  const sentAt = Math.round(performance.now());
  const report = (result: number | string) =>
    process.stderr.write(
      `USDC_PREFLIGHT_PACED_RECEIPT:${safeStringify({ chainId, sentAt, ms: Math.round(performance.now()) - sentAt, result })}\n`,
    );
  // Explicit one-call transport here prevents provider-internal HTTP retries
  // from starting a second upstream read outside the configured pacing.
  try {
    const request = { id: 1, jsonrpc: '2.0' as const, method: call.method, params: call.params };
    dispatched?.();
    const responses = await sendRpcBatch(rpc, [request], 10_000, signal, replyPolicy);
    const reply = responses.get(1);
    if (!reply || (!reply.error && !Object.hasOwn(reply, 'result')))
      throw new Error('USDC_PREFLIGHT_RECEIPT_RESPONSE_MISSING');
    report(reply.error ? (reply.error.code ?? 'rpc-error') : 'reply');
    return reply;
  } catch (error) {
    report(error instanceof Error && error.message === 'RPC_BATCH_HTTP_429' ? 429 : 'transport-error');
    throw error;
  }
};

const readWatcherReceipts = createWatcherReceiptReader(async (chain, call, signal, dispatched) => {
  if (paceRead) {
    const reply = await readPacedReceipt(
      call,
      process.env[chain.env]!,
      chain.chainId,
      signal,
      paceRead,
      'exact',
      dispatched,
    );
    if ('error' in reply) throw reply.error;
    return reply.result;
  }
  const archive = providers.get('/history' + chain.path)!;
  return archive.readForRequest(call.method, call.params, chain.chainId, signal, dispatched);
});

const relay = startStandaloneRelayServer({
  host: '127.0.0.1',
  port: Number(endpoint.port || 80),
  serverId: 'usdc-poc',
  audience: apiBase.replace('http', 'ws') + '/relay',
  httpHandler: async request => {
    const path = new URL(request.url).pathname;
    const observation = path.startsWith('/current/');
    const provider = providers.get(path);
    if (!provider || request.method !== 'POST') return new Response('USDC PoC read-only gateway', { status: 404 });
    const payload = await request.json();
    const calls = (Array.isArray(payload) ? payload : [payload]).map(raw => {
      const call = requireBoundaryRecord(raw, 'USDC_PREFLIGHT_RPC_REQUEST_INVALID');
      if (typeof call['method'] !== 'string' || !Array.isArray(call['params']))
        throw new Error('USDC_PREFLIGHT_RPC_REQUEST_INVALID');
      return { id: call['id'], method: call['method'], params: call['params'] };
    });
    const chain = networks.find(value => value.path === path);
    const readChain = chain ?? networks.find(value => path.endsWith(value.path))!;
    const writer = chain && executionWriters.get(chain.chainId);
    if (chain && hostedPublication.connected() && calls.some(c => c.method === 'eth_sendRawTransaction' || c.method === 'xln_executionAuthority'))
      return hostedPublication.answer(chain.chainId, request.url, payload, calls);
    // Reject the whole envelope before any concurrent dispatch. A mixed write
    // cannot cause a read or a watcher cache settlement on a read-only route.
    if (!writer && calls.some(call => !isPreflightRead(call.method) && !(chain && watcherMethods.has(call.method)))) {
      const error = preflightRpcError(new Error('USDC_PREFLIGHT_READ_ONLY'));
      const rejected = calls.map(({ id }) => ({ jsonrpc: '2.0', id, error }));
      process.stderr.write(`USDC_PREFLIGHT_READ_ONLY:${path}:${calls.length}\n`);
      return Response.json(Array.isArray(payload) ? rejected : rejected[0]);
    }
    const replies =
      // The index, chain id and tip vote travel to the same endpoint.
      chain && calls.every(call => currentHeaderMethods.has(call.method) || call.method === 'eth_getLogs')
        ? await readHeaderBatch(calls, chain.chainId, request.signal)
        : await Promise.all(
            calls.map(async call => {
              try {
                if (watcherMethods.has(call.method)) {
                  if (calls.length !== 1 || !chain) throw new Error('USDC_PREFLIGHT_WATCHER_READ_NOT_CONFIGURED');
                  const result = await readWatcherReceipts.handle(
                    chain, call.params, request, call.method === RPC_RECEIPT_SETTLE_METHOD,
                  );
                  return { jsonrpc: '2.0', id: call.id, result };
                }
                if (writer && call.method === 'xln_executionAuthority')
                  return { jsonrpc: '2.0', id: call.id, result: writer.digest() };
                if (writer && call.method === 'eth_sendRawTransaction') {
                  if (call.params.length !== 1 || typeof call.params[0] !== 'string')
                    throw new Error('USDC_EXECUTION_SIGNED_WIRE_REQUIRED');
                  return { jsonrpc: '2.0', id: call.id, result: await writer.submit(call.params[0]) };
                }
                // Archive receipts and proofs remain authenticated by the selected live header roots.
                const liveNonce = chain && call.method === 'eth_getTransactionCount' &&
                  (call.params[1] === 'latest' || call.params[1] === 'pending');
                const reader =
                  !observation && !liveNonce && !currentHeaderMethods.has(call['method'])
                    ? providers.get(path.startsWith('/history') ? path : '/history' + path)!
                    : provider;
                if (paceRead && call.method === 'eth_getBlockReceipts') {
                  const receiptChain = chain ?? networks.find(value => '/history' + value.path === path)!;
                  const reply = await readPacedReceipt(call, process.env[receiptChain.env]!, receiptChain.chainId, request.signal, paceRead);
                  return { jsonrpc: '2.0', id: call.id, ...(reply.error ? { error: preflightRpcError(reply.error) } : { result: reply.result }) };
                }
                const result = paceRead
                  ? await readPacedState(reader, call.method, call.params, readChain.chainId, request.signal, paceRead)
                  : await reader.readForRequest(call.method, call.params, readChain.chainId, request.signal);
                return { jsonrpc: '2.0', id: call.id, result };
              } catch (error) {
                if (error instanceof CacheIntegrityError)
                  return { jsonrpc: '2.0', id: call.id, error: { code: -32090, message: 'USDC_RECEIPT_CACHE_INTEGRITY' } };
                if (error instanceof HeaderReadCancelled)
                  return { jsonrpc: '2.0', id: call['id'], error: preflightRpcError(error) };
                const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'RPC_ERROR';
                process.stderr.write(`USDC_PREFLIGHT_RPC_REJECTED:${call['method']}:${code}\n`);
                if (!reported.has(`${call['method']}:${code}`)) {
                  reported.add(`${call['method']}:${code}`);
                  let message = error instanceof Error ? error.message : 'RPC_ERROR';
                  message = sanitizeDeploymentMessage(message, '', process.env['POC_HYPERRPC_11155111_RPC']);
                  for (const chain of networks) {
                    message = sanitizeDeploymentMessage(message, '', process.env[chain.env]);
                    message = sanitizeDeploymentMessage(message, '', process.env[`POC_RUNTIME_${chain.chainId}_RPC`]);
                  }
                  process.stderr.write(`USDC_PREFLIGHT_RPC_EVIDENCE:${message}\n`);
                }
                return { jsonrpc: '2.0', id: call['id'], error: preflightRpcError(error) };
              }
            }),
          );
    return new Response(safeStringify(Array.isArray(payload) ? replies : replies[0]), {
      headers: { 'content-type': 'application/json', 'x-xln-log-source': logSources.get(readChain.chainId)!.scope },
    });
  },
});

let stopping = false;
export const closeGateway = async (exit = false) => {
  if (stopping) return;
  stopping = true;
  stopParentWatch();
  relay.close();
  for (const provider of new Set(providers.values())) provider.destroy();
  for (const writer of executionWriters.values()) writer.close();
  await readWatcherReceipts.close();
  if (exit) process.exit(0);
};
const close = () => closeGateway(true);
const stopParentWatch = process.env['XLN_ORCHESTRATOR_PID']
  ? startParentLivenessWatch('PoC gateway', process.env['XLN_ORCHESTRATOR_PID'], close)
  : () => {};
process.on('SIGTERM', close).on('SIGINT', close);
