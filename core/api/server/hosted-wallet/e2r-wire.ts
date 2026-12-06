import { isError, JsonRpcApiProvider, Transaction, toQuantity } from 'ethers';
import { Depository__factory } from '../../../../jurisdictions/typechain-types';
import { compactHankoForChain } from '../../../hanko/short';
import { batchOpCount } from '../../../jurisdiction/machine/batch';
import { validatePreparedTransaction } from '../../../jurisdiction/adapter/rpc/write/prepared/durable-transaction';
import { requireExactBoundaryKeys } from '../../../protocol/boundary-validation';
import { enqueueRuntimeInput, getRuntimeWalDb, readPersistedFrameJournal, tryOpenRuntimeWalDb } from '../../../runtime';
import { withRuntimeCommittedRead } from '../../../runtime/frame/lifecycle/writer-lock';
import { signedEvmFeeLimits } from '../../../runtime/j-submit/evm/evm-fee-authorization';
import { markLocalJSubmitRuntimeTx } from '../../../runtime/j-submit/j-submit-state';
import { getLiveJAdapterEntries } from '../../../runtime/j-submit/live-jadapters';
import { RuntimeInputCommitTimeoutError, waitForRuntimeInputCommitted } from '../../../runtime/mempool/input-completion';
import type { RuntimeReplica } from '../../../runtime/types';
import { evmAttemptSlot, readEvmAttemptHistory } from '../../../storage/queries/evm-attempts';
import { withStorageConsistentRead } from '../../../storage/runtime-dbs';
import { sleep } from '../../../support/boundary-guards';
import { readRpcProxyRequest, RpcProxyError, type RpcProxyCall } from '../rpc/proxy-safety';
import { getHostedWalletBindings, requireHostedWalletHash } from './command';
import { HostedWalletRequestError, type Session } from './session';

const depository = Depository__factory.createInterface();
const selector = depository.getFunction('processBatch').selector;

const resolveHostedE2RRpc = (env: RuntimeReplica, wallet: string, chainId: number) => {
  const bindings = getHostedWalletBindings(env, wallet).filter(entry => entry.chainId === chainId);
  const entry = getLiveJAdapterEntries(env).find(({ adapter }) =>
    adapter.mode === 'rpc' && adapter.chainId === chainId &&
    bindings.some(entry => entry.depositoryAddress.toLowerCase() === adapter.addresses.depository.toLowerCase()));
  if (!(entry?.adapter.provider instanceof JsonRpcApiProvider)) {
    throw new HostedWalletRequestError(503, 'HOSTED_E2R_STACK_UNAVAILABLE');
  }
  return entry.adapter.provider;
};

const findE2RAttempts = (env: RuntimeReplica, wallet: string, chainId: number) => {
  const entities = new Map(getHostedWalletBindings(env, wallet).filter(entry => entry.chainId === chainId)
    .map(entry => [entry.entityId, entry.depositoryAddress]));
  return (env.infrastructure?.pendingCommittedJOutbox ?? []).flatMap(({ jurisdictionName, jTxs }) =>
    env.state.jReplicas.get(jurisdictionName)?.chainId !== chainId ? [] : jTxs.flatMap(batch => {
      const to = entities.get(batch.entityId);
      if (batch.type !== 'batch' || batch.data.signerId !== wallet || !to ||
        batch.data.batch.externalTokenToReserve.length !== 1 || batchOpCount(batch.data.batch) !== 1) return [];
      const { runtimeSubmitAttempt: attempt, encodedBatch, batchHash, hankoSignature, entityNonce } = batch.data;
      if (!attempt || !encodedBatch || !batchHash || !hankoSignature || entityNonce === undefined) return [];
      const data = depository.encodeFunctionData('processBatch', [
        encodedBatch, compactHankoForChain(hankoSignature, batchHash), BigInt(entityNonce),
      ]);
      return [{ jurisdictionName, entityId: batch.entityId, attempt, to, data }];
    }));
};

export const prepareHostedE2RTransaction = async (
  env: RuntimeReplica, wallet: string, session: Session, body: Record<string, unknown>,
) => {
  try { requireExactBoundaryKeys(body, ['entityId'], [], 'HOSTED_E2R_TRANSACTION_FIELDS_INVALID'); }
  catch { throw new HostedWalletRequestError(400, 'HOSTED_E2R_TRANSACTION_FIELDS_INVALID'); }
  const entityId = requireHostedWalletHash(body['entityId'], 'HOSTED_ENTITY_ID_INVALID');
  const provider = resolveHostedE2RRpc(env, wallet, session.chainId);
  const pending = findE2RAttempts(env, wallet, session.chainId).find(row => row.entityId === entityId);
  if (!pending) throw new HostedWalletRequestError(409, 'HOSTED_E2R_ATTEMPT_NOT_PENDING');
  const { attempt, to, data } = pending;
  if (attempt.rawTransaction) return { status: 'wireCommitted', hash: Transaction.from(attempt.rawTransaction).hash };
  const nonce = await provider.getTransactionCount(wallet, 'pending');
  return { status: 'awaitingTransaction', attemptId: attempt.attemptId, transaction: {
    from: wallet, to, data, nonce: toQuantity(nonce), value: '0x0', chainId: toQuantity(session.chainId),
  } };
};

const readSignedE2R = (raw: string, wallet: string, chainId: number) => {
  let tx: Transaction;
  try {
    tx = Transaction.from(raw);
    signedEvmFeeLimits(raw);
  } catch {
    throw new HostedWalletRequestError(400, 'HOSTED_E2R_WIRE_INVALID');
  }
  if (tx.from?.toLowerCase() !== wallet || tx.serialized !== raw || tx.chainId !== BigInt(chainId) ||
    tx.value !== 0n || !tx.data.startsWith(selector) || tx.gasLimit <= 0n || tx.accessList?.length || !tx.hash) {
    throw new HostedWalletRequestError(403, 'HOSTED_E2R_WIRE_REJECTED');
  }
  return { tx, hash: tx.hash };
};

const enqueueE2RWire = async (
  env: RuntimeReplica, provider: JsonRpcApiProvider, wallet: string, chainId: number, tx: Transaction, raw: string,
) => withRuntimeCommittedRead(env, async () => {
  const pending = findE2RAttempts(env, wallet, chainId).find(row => row.to.toLowerCase() === tx.to?.toLowerCase() && row.data === tx.data);
  if (!pending) return undefined;
  const { jurisdictionName, attempt, to, data } = pending;
  if (attempt.rawTransaction === raw) return null;
  if (attempt.rawTransaction) throw new HostedWalletRequestError(409, 'HOSTED_E2R_WIRE_CONFLICT');
  const nonce = await provider.getTransactionCount(wallet, 'pending');
  try { validatePreparedTransaction(raw, { nativeTron: false, from: wallet, nonce, chainId: BigInt(chainId), to, data, value: 0n }); }
  catch { throw new HostedWalletRequestError(403, 'HOSTED_E2R_WIRE_REJECTED'); }
  const existing = env.runtimeMempool.runtimeTxs.find(item =>
    item.type === 'recordJPreparedTransaction' && item.data.attemptId === attempt.attemptId);
  if (existing?.type === 'recordJPreparedTransaction' && existing.data.rawTransaction !== raw) {
    throw new HostedWalletRequestError(409, 'HOSTED_E2R_WIRE_CONFLICT');
  }
  const record = markLocalJSubmitRuntimeTx({ type: 'recordJPreparedTransaction', data: {
    jurisdictionName, attemptId: attempt.attemptId, rawTransaction: raw,
  } });
  const submitted = { runtimeTxs: [record], entityInputs: [] };
  if (!existing) enqueueRuntimeInput(env, submitted);
  return { submitted, afterHeight: env.state.height };
});

const hasRecordedE2RWire = async (env: RuntimeReplica, chainId: number, wallet: string, nonce: number, hash: string): Promise<boolean> => {
  if (!await tryOpenRuntimeWalDb(env)) return false;
  const slot = evmAttemptSlot(chainId, wallet, nonce);
  const hashes = new Map<string, string[]>();
  const complete = await withStorageConsistentRead(env, () => readEvmAttemptHistory(getRuntimeWalDb(env), new Set([slot]), hashes));
  if (!complete) throw new HostedWalletRequestError(503, 'HOSTED_E2R_RECEIPT_LOOKUP_PENDING');
  return Boolean(hashes.get(slot)?.includes(hash));
};

const acceptHostedE2RWire = async (
  env: RuntimeReplica, provider: JsonRpcApiProvider, wallet: string, chainId: number, raw: string,
): Promise<string> => {
  if (env.runtimeConfig.storage?.enabled === false) throw new HostedWalletRequestError(503, 'HOSTED_FRAME_WAL_REQUIRED');
  const { tx, hash } = readSignedE2R(raw, wallet, chainId);
  const queued = await enqueueE2RWire(env, provider, wallet, chainId, tx, raw);
  if (queued === undefined && !await hasRecordedE2RWire(env, chainId, wallet, tx.nonce, hash)) {
    throw new HostedWalletRequestError(409, 'HOSTED_E2R_ATTEMPT_NOT_PENDING');
  }
  if (queued) {
    await waitForRuntimeInputCommitted({ env, ...queued,
      readPersistedFrame: height => readPersistedFrameJournal(env, height),
    }).catch((error: unknown) => {
      if (!(error instanceof RuntimeInputCommitTimeoutError)) throw error;
      throw new HostedWalletRequestError(503, 'HOSTED_E2R_WAL_PENDING');
    });
  }
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (await provider.getTransaction(hash)) return hash;
    await sleep(50);
  }
  throw new HostedWalletRequestError(503, 'HOSTED_E2R_PUBLICATION_PENDING');
};

const rpcHeaders = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'cache-control': 'no-store',
};

const answerCall = async (
  env: RuntimeReplica, provider: JsonRpcApiProvider, wallet: string, chainId: number, call: RpcProxyCall,
) => {
  const identity = { jsonrpc: '2.0', id: call.id };
  const params = call.params ?? [];
  if (!Array.isArray(params) || (call.method === 'eth_sendRawTransaction' && typeof params[0] !== 'string')) {
    return { ...identity, error: { code: -32602, message: 'HOSTED_RPC_PARAMS_INVALID' } };
  }
  try {
    const result = call.method === 'eth_sendRawTransaction'
      ? await acceptHostedE2RWire(env, provider, wallet, chainId, params[0])
      : await provider.send(call.method, params);
    return { ...identity, result };
  } catch (error) {
    if (error instanceof HostedWalletRequestError) {
      return { ...identity, error: { code: -32000, message: error.message } };
    }
    if (isError(error, 'CALL_EXCEPTION') || isError(error, 'UNKNOWN_ERROR') || isError(error, 'NETWORK_ERROR')) {
      return { ...identity, error: { code: -32000, message: error.shortMessage ?? error.code } };
    }
    throw error;
  }
};

export const handleHostedE2RRpc = async (env: RuntimeReplica, wallet: string, chainId: number, request: Request) => {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: rpcHeaders });
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: rpcHeaders });
  try {
    const { batch, calls, forbiddenMethod } = await readRpcProxyRequest(request);
    if (forbiddenMethod) return Response.json({ jsonrpc: '2.0', id: null,
      error: { code: -32601, message: 'HOSTED_RPC_METHOD_UNAVAILABLE' } }, { headers: rpcHeaders });
    const provider = resolveHostedE2RRpc(env, wallet, chainId);
    const answers = await Promise.all(calls.map(call => answerCall(env, provider, wallet, chainId, call)));
    return Response.json(batch ? answers : answers[0], { headers: rpcHeaders });
  } catch (error) {
    if (!(error instanceof RpcProxyError) && !(error instanceof HostedWalletRequestError)) throw error;
    return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: error.message } },
      { status: error.status, headers: rpcHeaders });
  }
};
