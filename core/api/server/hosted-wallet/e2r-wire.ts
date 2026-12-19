import { getHostedWalletBindings } from '../../../runtime/j-submit/evm/hosted-wallet-binding';
import { isError, JsonRpcApiProvider, Transaction, toQuantity } from 'ethers';
import { Depository__factory } from '../../../../jurisdictions/typechain-types';
import { compactHankoForChain } from '../../../hanko/short';
import { validatePreparedTransaction } from '../../../jurisdiction/adapter/rpc/write/prepared/durable-transaction';
import { requireExactBoundaryKeys } from '../../../protocol/boundary-validation';
import { enqueueRuntimeInput, getRuntimeWalDb, readPersistedFrameJournal, tryOpenRuntimeWalDb } from '../../../runtime';
import { withRuntimeCommittedRead } from '../../../runtime/frame/lifecycle/writer-lock';
import { signedEvmFeeLimits } from '../../../runtime/j-submit/evm/evm-fee-authorization';
import { readHostedEvmBatchOperation } from '../../../runtime/j-submit/evm/hosted-wallet-batch';
import { releaseHeldHostedWire } from '../../../runtime/j-submit/evm/hosted-e2r-recovery';
import { walletApprovalSelector } from '../../../runtime/j-submit/evm/wallet-approval';
import { markLocalJSubmitRuntimeTx } from '../../../runtime/j-submit/j-submit-state';
import { getLiveJAdapterEntries } from '../../../runtime/j-submit/live-jadapters';
import { RuntimeInputCommitTimeoutError, waitForRuntimeInputCommitted } from '../../../runtime/mempool/input-completion';
import type { RuntimeReplica } from '../../../runtime/types';
import { evmAttemptSlot, readEvmAttemptHistory } from '../../../storage/queries/evm-attempts';
import { withStorageConsistentRead } from '../../../storage/runtime-dbs';
import { sleep } from '../../../support/boundary-guards';
import { readRpcProxyRequest, RpcProxyError, type RpcProxyCall } from '../rpc/proxy-safety';
import { requireHostedCommandReady, requireHostedWalletHash } from './command';
import type { HostedIngress } from './e2r';
import type { HostedJourneyTerms } from './journey/authorization';
import { readHostedSessionBinding, HostedWalletRequestError, type Session } from './session';

type HostedWalletBatch = HostedIngress | 'withdrawal';

const depository = Depository__factory.createInterface();
const selector = depository.getFunction('processBatch').selector;

export type HostedIngressAuthority = {
  requireStep: (env: RuntimeReplica, operation: HostedWalletBatch, wire: Transaction) => Promise<HostedJourneyTerms>;
  prepareWire: (env: RuntimeReplica, operation: HostedWalletBatch, call: { to: string; data: string }) => Promise<{
    nonce: number; gasLimit: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; expiresAt: number;
  }>;
};

export const resolveHostedE2RRpc = (env: RuntimeReplica, wallet: string, chainId: number) => {
  const bindings = getHostedWalletBindings(env, wallet).filter(entry => entry.chainId === chainId);
  const entry = getLiveJAdapterEntries(env).find(({ adapter }) =>
    adapter.mode === 'rpc' && adapter.chainId === chainId &&
    bindings.some(entry => entry.depositoryAddress.toLowerCase() === adapter.addresses.depository.toLowerCase()));
  if (!(entry?.adapter.provider instanceof JsonRpcApiProvider)) {
    throw new HostedWalletRequestError(503, 'HOSTED_E2R_STACK_UNAVAILABLE');
  }
  return entry.adapter.provider;
};

export const findHostedIngressAttempts = (env: RuntimeReplica, wallet: string, chainId: number) => {
  const entities = new Map(getHostedWalletBindings(env, wallet).filter(entry => entry.chainId === chainId)
    .map(entry => [entry.entityId, entry.depositoryAddress]));
  return (env.infrastructure?.pendingCommittedJOutbox ?? []).flatMap(({ jurisdictionName, jTxs }) =>
    env.state.jReplicas.get(jurisdictionName)?.chainId !== chainId ? [] : jTxs.flatMap(batch => {
      const to = entities.get(batch.entityId);
      if (batch.type !== 'batch' || batch.data.signerId !== wallet || !to) return [];
      const { batch: operations } = batch.data;
      const operation = readHostedEvmBatchOperation(operations, batch.entityId, wallet);
      // Refunds are scoped by the separate controller. No journey grant,
      // including a renewed withdrawal, can attach their payer wire.
      if (operation !== 'e2r' && operation !== 'r2c' && operation !== 'withdrawal') return [];
      const { runtimeSubmitAttempt: attempt, encodedBatch, batchHash, hankoSignature, entityNonce } = batch.data;
      if (!attempt || !encodedBatch || !batchHash || !hankoSignature || entityNonce === undefined) return [];
      const data = depository.encodeFunctionData('processBatch', [
        encodedBatch, compactHankoForChain(hankoSignature, batchHash), BigInt(entityNonce),
      ]);
      return [{ jurisdictionName, entityId: batch.entityId, attempt, to, data, operation, batch: operations, jTx: batch }];
    }));
};

export const prepareHostedIngressTransaction = async (
  env: RuntimeReplica, wallet: string, session: Session, body: Record<string, unknown>, operation: HostedWalletBatch,
  authority?: HostedIngressAuthority,
) => {
  try { requireExactBoundaryKeys(body, ['entityId'], [], 'HOSTED_E2R_TRANSACTION_FIELDS_INVALID'); }
  catch { throw new HostedWalletRequestError(400, 'HOSTED_E2R_TRANSACTION_FIELDS_INVALID'); }
  const entityId = requireHostedWalletHash(body['entityId'], 'HOSTED_ENTITY_ID_INVALID');
  const binding = readHostedSessionBinding(env, wallet, session, entityId);
  if (!binding || (operation === 'withdrawal' ? binding.boardWeight !== 2n : binding.chainId !== session.chainId))
    throw new HostedWalletRequestError(403, 'HOSTED_ENTITY_NOT_OWNED');
  const { chainId } = binding;
  const provider = resolveHostedE2RRpc(env, wallet, chainId);
  const pending = findHostedIngressAttempts(env, wallet, chainId)
    .find(row => row.entityId === entityId && row.operation === operation);
  if (!pending) throw new HostedWalletRequestError(409, 'HOSTED_E2R_ATTEMPT_NOT_PENDING');
  const { attempt, to, data } = pending;
  if (attempt.rawTransaction) {
    if (operation === 'e2r' && env.infrastructure?.heldHostedWires?.has(pending.jTx.data.batchHash ?? ''))
      return resumeHostedE2R(env, wallet, session, pending, attempt.rawTransaction, authority);
    return { status: 'wireCommitted', hash: Transaction.from(attempt.rawTransaction).hash };
  }
  if (!authority && operation !== 'e2r') throw new HostedWalletRequestError(403, 'HOSTED_R2C_AUTHORITY_REQUIRED');
  const scope = await authority?.prepareWire(env, operation, { to, data });
  const nonce = scope?.nonce ?? await provider.getTransactionCount(wallet, 'pending');
  return { status: 'awaitingTransaction', attemptId: attempt.attemptId, transaction: {
    from: wallet, to, data, nonce: toQuantity(nonce), value: '0x0', chainId: toQuantity(chainId),
    ...(scope ? {
      gas: toQuantity(scope.gasLimit), maxFeePerGas: toQuantity(scope.maxFeePerGas),
      maxPriorityFeePerGas: toQuantity(scope.maxPriorityFeePerGas),
    } : {}),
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

// Only the authenticated transaction control may release a restored wire.
// Login, read-only status and duplicate eth_sendRawTransaction leave the hold intact.
const resumeHostedE2R = async (
  env: RuntimeReplica, wallet: string, session: Session, pending: ReturnType<typeof findHostedIngressAttempts>[number],
  raw: string, authority?: HostedIngressAuthority,
) => {
  if (!authority) throw new HostedWalletRequestError(403, 'HOSTED_JOURNEY_AUTHORIZATION_REQUIRED');
  requireHostedCommandReady(env);
  const { tx, hash } = readSignedE2R(raw, wallet, session.chainId);
  if (tx.to?.toLowerCase() !== pending.to.toLowerCase() || tx.data !== pending.data)
    throw new HostedWalletRequestError(409, 'HOSTED_E2R_WIRE_CONFLICT');
  // requireStep checks the current latest/pending EOA nonce, exact batch,
  // Entity nonce, payer and fee ceilings against the signed journey grant.
  const grant = await authority.requireStep(env, 'e2r', tx);
  if (grant.source.entityId !== pending.entityId || grant.source.chainId !== session.chainId)
    throw new HostedWalletRequestError(409, 'HOSTED_JOURNEY_INGRESS_CHANGED');
  if (Date.now() >= Math.min(grant.expiresAt, session.expiresAt))
    throw new HostedWalletRequestError(409, 'HOSTED_JOURNEY_AUTHORITY_EXPIRED');
  requireHostedCommandReady(env);
  if (!releaseHeldHostedWire(env, pending.jurisdictionName, pending.jTx, hash))
    throw new HostedWalletRequestError(409, 'HOSTED_E2R_ATTEMPT_NOT_PENDING');
  return { status: 'wireCommitted', hash };
};

const enqueueE2RWire = async (
  env: RuntimeReplica, provider: JsonRpcApiProvider, wallet: string, chainId: number, tx: Transaction, raw: string,
  authority?: HostedIngressAuthority,
) => withRuntimeCommittedRead(env, async () => {
  const pending = findHostedIngressAttempts(env, wallet, chainId)
    .find(row => row.to.toLowerCase() === tx.to?.toLowerCase() && row.data === tx.data);
  if (!pending) return undefined;
  const { jurisdictionName, attempt, to, data } = pending;
  if (attempt.rawTransaction === raw) return null;
  if (attempt.rawTransaction) throw new HostedWalletRequestError(409, 'HOSTED_E2R_WIRE_CONFLICT');
  if (!authority && pending.operation !== 'e2r') throw new HostedWalletRequestError(403, 'HOSTED_R2C_AUTHORITY_REQUIRED');
  const grant = await authority?.requireStep(env, pending.operation, tx);
  const nonce = await provider.getTransactionCount(wallet, 'pending');
  try { validatePreparedTransaction(raw, { nativeTron: false, from: wallet, nonce, chainId: BigInt(chainId), to, data, value: 0n }); }
  catch { throw new HostedWalletRequestError(403, 'HOSTED_E2R_WIRE_REJECTED'); }
  const existing = env.runtimeMempool.runtimeTxs.find(item =>
    item.type === 'recordJPreparedTransaction' && item.data.attemptId === attempt.attemptId);
  if (existing?.type === 'recordJPreparedTransaction' && existing.data.rawTransaction !== raw) {
    throw new HostedWalletRequestError(409, 'HOSTED_E2R_WIRE_CONFLICT');
  }
  if (grant && Date.now() >= grant.expiresAt)
    throw new HostedWalletRequestError(409, 'HOSTED_JOURNEY_AUTHORITY_EXPIRED');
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
  authority?: HostedIngressAuthority,
): Promise<string> => {
  if (env.runtimeConfig.storage?.enabled === false) throw new HostedWalletRequestError(503, 'HOSTED_FRAME_WAL_REQUIRED');
  const { tx, hash } = readSignedE2R(raw, wallet, chainId);
  const queued = await enqueueE2RWire(env, provider, wallet, chainId, tx, raw, authority);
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
  acceptApproval: (env: RuntimeReplica, chainId: number, raw: string) => Promise<string>,
  authority?: HostedIngressAuthority,
) => {
  const identity = { jsonrpc: '2.0', id: call.id };
  const params = call.params ?? [];
  if (!Array.isArray(params) || (call.method === 'eth_sendRawTransaction' && typeof params[0] !== 'string')) {
    return { ...identity, error: { code: -32602, message: 'HOSTED_RPC_PARAMS_INVALID' } };
  }
  try {
    const result = call.method === 'eth_sendRawTransaction'
      ? await acceptSignedWire(env, provider, wallet, chainId, params[0], acceptApproval, authority)
      : await provider.send(call.method, params);
    return { ...identity, result };
  } catch (error) {
    if (error instanceof HostedWalletRequestError) {
      return { ...identity, error: { code: -32000, message: error.message } };
    }
    if (isError(error, 'CALL_EXCEPTION') || isError(error, 'UNKNOWN_ERROR') || isError(error, 'NETWORK_ERROR') ||
        isError(error, 'SERVER_ERROR') || isError(error, 'NONCE_EXPIRED') || isError(error, 'INSUFFICIENT_FUNDS')) {
      return { ...identity, error: { code: -32000, message: error.shortMessage ?? error.code } };
    }
    throw error;
  }
};

const acceptSignedWire = (
  env: RuntimeReplica, provider: JsonRpcApiProvider, wallet: string, chainId: number, raw: string,
  acceptApproval: (env: RuntimeReplica, chainId: number, raw: string) => Promise<string>,
  authority?: HostedIngressAuthority,
) => {
  let tx: Transaction;
  try { tx = Transaction.from(raw); }
  catch { throw new HostedWalletRequestError(400, 'HOSTED_E2R_WIRE_INVALID'); }
  return tx.data.startsWith(walletApprovalSelector)
    ? acceptApproval(env, chainId, raw)
    : acceptHostedE2RWire(env, provider, wallet, chainId, raw, authority);
};

export const handleHostedE2RRpc = async (
  env: RuntimeReplica, wallet: string, chainId: number, request: Request,
  acceptApproval: (env: RuntimeReplica, chainId: number, raw: string) => Promise<string>,
  authority?: HostedIngressAuthority,
) => {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: rpcHeaders });
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: rpcHeaders });
  try {
    const { batch, calls, forbiddenMethod } = await readRpcProxyRequest(request);
    if (forbiddenMethod) return Response.json({ jsonrpc: '2.0', id: null,
      error: { code: -32601, message: 'HOSTED_RPC_METHOD_UNAVAILABLE' } }, { headers: rpcHeaders });
    const provider = resolveHostedE2RRpc(env, wallet, chainId);
    const answers = await Promise.all(calls.map(call => answerCall(env, provider, wallet, chainId, call, acceptApproval, authority)));
    return Response.json(batch ? answers : answers[0], { headers: rpcHeaders });
  } catch (error) {
    if (!(error instanceof RpcProxyError) && !(error instanceof HostedWalletRequestError)) throw error;
    return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: error.message } },
      { status: error.status, headers: rpcHeaders });
  }
};
