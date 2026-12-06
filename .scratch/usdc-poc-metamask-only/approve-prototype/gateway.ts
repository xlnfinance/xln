// Throwaway local probe. Use only with the isolated Anvil chain launched by run.ts.
import { Interface, JsonRpcProvider, Transaction } from 'ethers';
import {
  createEmptyEnv,
  enqueueRuntimeInput,
  loadEnvFromStorageByReplay,
  processRuntime,
  readPersistedFrameJournal,
} from '../../../core/runtime';
import { createEvmWalletApprovalTx, decodeEvmWalletApproval, readEvmWalletApproval } from '../../../core/runtime/j-submit/evm/wallet-approval';
import { findPersistedRuntimeInputHeight } from '../../../core/runtime/mempool/input-completion';
import type { RuntimeReplica, RuntimeTx } from '../../../core/runtime/types';

type ImportRequest = Extract<RuntimeTx, { type: 'importJ' }>['data'];
export type Cut = 'before-commit' | 'after-commit' | 'after-upstream' | 'none';
export type ProbeConfig = {
  jurisdiction: ImportRequest;
  payer: string;
  token: string;
  spender: string;
  nonce: number;
  cut: Cut;
};
export type ProbeEvent = { phase: string; hash?: string; raw?: string; height?: number };

const config: ProbeConfig = JSON.parse(process.env['XLN_APPROVE_PROBE_CONFIG']!);
const rpc = config.jurisdiction.rpcs[0]!;
const chainId = config.jurisdiction.chainId;
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(rpc) || chainId !== 31337) {
  throw new Error('The approve prototype requires its local Anvil chain.');
}
const provider = new JsonRpcProvider(rpc, chainId, { cacheTimeout: -1, batchMaxCount: 1 });
const expectedCall = new Interface(['function approve(address,uint256)']).encodeFunctionData('approve', [config.spender, 1_000_000n]);
const events: ProbeEvent[] = [];

const report = ({ raw, ...event }: ProbeEvent): void => {
  events.push(event);
  process.send?.({ ...event, ...(raw ? { raw } : {}) });
};

const restore = async (): Promise<RuntimeReplica> => {
  const restored = await loadEnvFromStorageByReplay(config.payer, null);
  if (restored) return restored.env;
  const env = createEmptyEnv(null);
  env.runtimeId = config.payer;
  env.scenarioMode = true;
  env.runtimeConfig.storage = { ...env.runtimeConfig.storage, enabled: true, materializePeriodFrames: 100 };
  enqueueRuntimeInput(env, { runtimeTxs: [{ type: 'importJ', data: config.jurisdiction }], entityInputs: [] });
  for (let attempt = 0; attempt < 40 && !env.state.jReplicas.get(config.jurisdiction.name); attempt++) {
    await processRuntime(env);
    await Bun.sleep(50);
  }
  if (!env.state.jReplicas.get(config.jurisdiction.name)) throw new Error('Jurisdiction import did not commit.');
  return env;
};

const env = await restore();
env.scenarioMode = true;
const restoredApproval = readEvmWalletApproval(env, chainId);
if (restoredApproval) report({ phase: 'restored', hash: restoredApproval.hash, raw: restoredApproval.rawTransaction });

const stopAt = async (phase: Cut): Promise<void> => {
  if (config.cut !== phase) return;
  report({ phase });
  await new Promise<never>(() => {});
};

const validate = (raw: string) => {
  const approval = decodeEvmWalletApproval(raw, 'PROTOTYPE_APPROVAL');
  const wire = Transaction.from(raw);
  if (
    approval.chainId !== chainId || approval.payer !== config.payer || approval.nonce !== config.nonce ||
    wire.to?.toLowerCase() !== config.token || wire.data !== expectedCall ||
    wire.gasLimit > 100_000n || wire.maxFeePerGas! > 10_000_000_000n
  ) throw new Error('Signature does not match the approved local transaction.');
  return approval;
};

const commit = async (raw: string): Promise<void> => {
  const afterHeight = env.state.height;
  const submitted = { runtimeTxs: [createEvmWalletApprovalTx(raw)], entityInputs: [] };
  enqueueRuntimeInput(env, submitted);
  await processRuntime(env);
  const height = await findPersistedRuntimeInputHeight(h => readPersistedFrameJournal(env, h), submitted, afterHeight, env.state.height);
  const approval = readEvmWalletApproval(env, chainId);
  if (height === null || approval?.rawTransaction !== raw) throw new Error('Committed approval did not match its input.');
  report({ phase: 'committed', hash: approval.hash, height });
};

const publish = async (raw: string, hash: string): Promise<string> => {
  if (await provider.getTransaction(hash)) {
    report({ phase: 'known', hash });
    return hash;
  }
  const [latest, pending] = await Promise.all([
    provider.getTransactionCount(config.payer, 'latest'), provider.getTransactionCount(config.payer, 'pending'),
  ]);
  if (latest !== config.nonce || pending !== config.nonce) throw new Error('Original nonce is unresolved.');
  report({ phase: 'upstream-send', hash });
  const result = await provider.broadcastTransaction(raw);
  if (result.hash !== hash) throw new Error('Upstream returned a different hash.');
  report({ phase: 'upstream-accepted', hash });
  await stopAt('after-upstream');
  return hash;
};

let submitting = false;
const receive = async (raw: string): Promise<string> => {
  if (submitting) throw new Error('An approval is already being processed.');
  submitting = true;
  try {
    const approval = validate(raw);
    report({ phase: 'ingress', hash: approval.hash, raw });
    const previous = readEvmWalletApproval(env, chainId);
    if (previous && previous.rawTransaction !== raw) throw new Error('Nonce already has different committed bytes.');
    if (!previous) {
      await stopAt('before-commit');
      await commit(raw);
    }
    await stopAt('after-commit');
    return await publish(raw, approval.hash);
  } finally {
    submitting = false;
  }
};

const reads = new Set([
  'eth_chainId', 'net_version', 'eth_blockNumber', 'eth_call', 'eth_estimateGas', 'eth_getBalance',
  'eth_getCode', 'eth_getStorageAt', 'eth_getBlockByNumber', 'eth_getBlockByHash', 'eth_getTransactionCount',
  'eth_getTransactionByHash', 'eth_getTransactionReceipt', 'eth_gasPrice', 'eth_maxPriorityFeePerGas',
  'eth_feeHistory', 'eth_getLogs', 'eth_syncing', 'net_listening', 'web3_clientVersion',
]);
type RpcCall = { id: number | string | null; method: string; params?: unknown[] };
const handleRpc = async (call: RpcCall) => {
  try {
    if (call.method === 'eth_sendRawTransaction' && typeof call.params?.[0] === 'string') {
      return { jsonrpc: '2.0', id: call.id, result: await receive(call.params[0]) };
    }
    if (!reads.has(call.method)) return { jsonrpc: '2.0', id: call.id, error: { code: -32601, message: 'Method outside the local probe' } };
    const result = await provider.send(call.method, call.params ?? []);
    return { jsonrpc: '2.0', id: call.id, result };
  } catch (error) {
    return { jsonrpc: '2.0', id: call.id, error: { code: -32000, message: String(error) } };
  }
};

const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
const handle = async (request: Request): Promise<Response> => {
  if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
  const path = new URL(request.url).pathname;
  if (path === '/') return new Response(Bun.file(new URL('./index.html', import.meta.url)), { headers: { 'content-type': 'text/html' } });
  if (path === '/status') {
    const approval = readEvmWalletApproval(env, chainId);
    return Response.json({ chainId, payer: config.payer, token: config.token, call: expectedCall, nonce: config.nonce, height: env.state.height, hash: approval?.hash ?? null, events }, { headers: cors });
  }
  if (path === '/rpc' && request.method === 'POST') {
    const body = await request.json() as RpcCall | RpcCall[];
    const result = Array.isArray(body) ? await Promise.all(body.map(handleRpc)) : await handleRpc(body);
    return Response.json(result, { headers: cors });
  }
  return new Response('Not found', { status: 404 });
};

Bun.serve({ hostname: '127.0.0.1', port: 8080, idleTimeout: 30, fetch: handle });
report({ phase: 'listening', height: env.state.height });
if (restoredApproval) {
  submitting = true;
  try {
    await publish(restoredApproval.rawTransaction, restoredApproval.hash);
  } finally {
    submitting = false;
  }
}
