import { isError, JsonRpcProvider, toQuantity, type Transaction } from 'ethers';
import { quoteApproval, readApprovalNonce, submitCommittedApproval } from './rpc';
import { jWalletSnapshotAllowance } from './wallet-snapshot';
import { enqueueRuntimeInput, readPersistedFrameJournal } from '../../../../runtime';
import { withRuntimeCommittedRead } from '../../../../runtime/frame/lifecycle/writer-lock';
import { signedEvmFeeLimits, withinEvmFeeLimits } from '../../../../runtime/j-submit/evm/evm-fee-authorization';
import { getHostedWalletBindings } from '../../../../runtime/j-submit/evm/hosted-wallet-binding';
import {
  createEvmWalletApprovalTx,
  decodeEvmWalletApproval,
  readEvmWalletApproval,
  walletApprovalAbi,
  type HostedApprovalAuthority,
} from '../../../../runtime/j-submit/evm/wallet-approval';
import { getLiveJAdapter } from '../../../../runtime/j-submit/live-jadapters';
import {
  RuntimeInputCommitTimeoutError,
  waitForRuntimeInputCommitted,
} from '../../../../runtime/mempool/input-completion';
import type { RuntimeReplica, RuntimeTx } from '../../../../runtime/types';
import { requireHostedCommandReady } from '../command';
import { readHostedE2RIntent } from '../e2r';
import { HostedWalletRequestError, type Session } from '../session';

type Approval = NonNullable<ReturnType<typeof readEvmWalletApproval>>;
type PendingApproval = {
  authority: HostedApprovalAuthority;
  runtimeId: string;
  token: string;
  spender: string;
  nonce: number;
  gas: bigint;
  minGas: bigint;
  limits: ReturnType<typeof signedEvmFeeLimits>;
};
type ApprovalAuthority = Readonly<{
  prepareWire: (env: RuntimeReplica, step: 'approval', call: { to: string; data: string }) => Promise<{
    nonce: number; gasLimit: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; expiresAt: number;
  }>;
  requireStep: (env: RuntimeReplica, step: 'approval', wire: Transaction) => Promise<unknown>;
}>;

const amount = 1_000_000n;

const resolveStack = (env: RuntimeReplica, wallet: string, chainId: number, entityId: string) => {
  const binding = getHostedWalletBindings(env, wallet).find(
    row => row.chainId === chainId && row.entityId === entityId,
  );
  if (!binding) throw new HostedWalletRequestError(403, 'HOSTED_ENTITY_NOT_OWNED');
  const adapter = getLiveJAdapter(env, binding.jurisdictionName);
  if (
    adapter?.mode !== 'rpc' ||
    adapter.chainId !== chainId ||
    !(adapter.provider instanceof JsonRpcProvider) ||
    adapter.addresses.depository.toLowerCase() !== binding.depositoryAddress.toLowerCase()
  ) {
    throw new HostedWalletRequestError(503, 'HOSTED_APPROVAL_STACK_UNAVAILABLE');
  }
  return { adapter, provider: adapter.provider, spender: binding.depositoryAddress.toLowerCase() };
};

const approvalRequest = (wallet: string, chainId: number, attempt: PendingApproval) => ({
  status: 'awaitingTransaction',
  runId: attempt.authority.runId,
  entityId: attempt.authority.entityId,
  tokenAddress: attempt.token,
  transaction: {
    from: wallet,
    to: attempt.token,
    data: walletApprovalAbi.encodeFunctionData('approve', [attempt.spender, amount]),
    chainId: toQuantity(chainId),
    value: '0x0',
    nonce: toQuantity(attempt.nonce),
    gas: toQuantity(attempt.gas),
    maxFeePerGas: toQuantity(attempt.limits.maxFeePerGasWei),
    maxPriorityFeePerGas: toQuantity(attempt.limits.maxPriorityFeePerGasWei),
  },
});

const requireDurability = (env: RuntimeReplica) => {
  if (env.runtimeConfig.storage?.enabled === false)
    throw new HostedWalletRequestError(503, 'HOSTED_FRAME_WAL_REQUIRED');
};

const ownsApproval = (
  wallet: string,
  runId: string,
  record: Approval,
  entityId?: string,
): record is Approval & { hosted: HostedApprovalAuthority } =>
  record.payer === wallet &&
  record.hosted?.runId === runId &&
  (entityId === undefined || record.hosted.entityId === entityId);

const prepareApproval = async (
  env: RuntimeReplica,
  session: Session,
  body: Record<string, unknown>,
  { wallet, runId, pending, authority }: {
    wallet: string; runId: string; pending: Map<number, PendingApproval>; authority: ApprovalAuthority | undefined;
  },
) => {
  requireDurability(env);
  const intent = readHostedE2RIntent(body, false);
  const { chainId } = session;
  const { adapter, provider, spender } = resolveStack(env, wallet, chainId, intent.entityId);
  const token = (await adapter.getTokenRegistry()).find(
    row => row.tokenId === intent.tokenId && row.tokenType === 0 && row.symbol === 'USDC' && row.decimals === 6,
  );
  if (!token || intent.amount !== amount) throw new HostedWalletRequestError(400, 'HOSTED_APPROVAL_INTENT_INVALID');
  const address = token.address.toLowerCase();
  const recorded = readEvmWalletApproval(env, chainId);
  if (
    recorded &&
    (!ownsApproval(wallet, runId, recorded, intent.entityId) ||
      recorded.token !== address ||
      recorded.spender !== spender ||
      recorded.amount !== amount)
  ) {
    throw new HostedWalletRequestError(409, 'HOSTED_APPROVAL_BINDING_CONFLICT');
  }
  const allowance = await jWalletSnapshotAllowance(adapter, wallet, address, spender);
  const scope = { runId, entityId: intent.entityId, tokenAddress: token.address };
  if (allowance === amount && (!authority || recorded)) return { ...scope, status: 'approved', hash: recorded?.hash };
  if (recorded) return { ...scope, status: 'wireCommitted', hash: recorded.hash };
  if (allowance !== 0n) throw new HostedWalletRequestError(409, 'HOSTED_APPROVAL_ALLOWANCE_CONFLICT');
  requireHostedCommandReady(env);
  const data = walletApprovalAbi.encodeFunctionData('approve', [spender, amount]);
  const quote = await quoteApproval(provider, wallet, address, data);
  const authorized = await authority?.prepareWire(env, 'approval', { to: address, data });
  if (authorized && quote.nonce !== authorized.nonce)
    throw new HostedWalletRequestError(409, 'HOSTED_APPROVAL_NONCE_OR_AUTHORITY_CHANGED');
  const existing = pending.get(chainId);
  if (existing && !authority && Date.now() < existing.authority.expiresAt) {
    if (
      existing.authority.entityId !== intent.entityId ||
      existing.token.toLowerCase() !== address ||
      existing.spender !== spender ||
      existing.nonce !== quote.nonce ||
      existing.runtimeId !== session.runtimeId
    )
      throw new HostedWalletRequestError(409, 'HOSTED_APPROVAL_BINDING_CONFLICT');
    return approvalRequest(wallet, chainId, existing);
  }
  if (Date.now() >= session.expiresAt) throw new HostedWalletRequestError(403, 'HOSTED_APPROVAL_AUTHORITY_EXPIRED');
  const attempt = {
    ...quote,
    ...(authorized ? { gas: authorized.gasLimit, limits: {
      maxFeePerGasWei: String(authorized.maxFeePerGas),
      maxPriorityFeePerGasWei: String(authorized.maxPriorityFeePerGas),
    } } : {}),
    runtimeId: session.runtimeId,
    token: token.address,
    spender,
    authority: { runId, entityId: intent.entityId, expiresAt: Math.min(session.expiresAt, authorized?.expiresAt ?? session.expiresAt) },
  };
  pending.set(chainId, attempt);
  return approvalRequest(wallet, chainId, attempt);
};

export const createHostedApproval = (wallet: string, runId: string, authority?: ApprovalAuthority) => {
  const pending = new Map<number, PendingApproval>();
  const publishing = new Map<string, Promise<string>>();

  const publish = (env: RuntimeReplica, approval: Approval): Promise<string> => {
    const current = publishing.get(approval.hash);
    if (current) return current;
    const task = withRuntimeCommittedRead(env, () => {
      if (!ownsApproval(wallet, runId, approval))
        throw new HostedWalletRequestError(403, 'HOSTED_APPROVAL_BINDING_CONFLICT');
      const { provider, spender } = resolveStack(env, wallet, approval.chainId, approval.hosted.entityId);
      if (spender !== approval.spender) throw new HostedWalletRequestError(403, 'HOSTED_APPROVAL_STACK_CHANGED');
      return provider;
    })
      .then(provider => submitCommittedApproval(provider, approval))
      .finally(() => publishing.delete(approval.hash));
    publishing.set(approval.hash, task);
    return task;
  };

  const authorizedSlot = (env: RuntimeReplica, chainId: number, wire: ReturnType<typeof readHostedApproval>) => {
    const committed = readEvmWalletApproval(env, chainId);
    if (committed) {
      if (!ownsApproval(wallet, runId, committed) || committed.rawTransaction !== wire.rawTransaction)
        throw new HostedWalletRequestError(409, 'HOSTED_APPROVAL_WIRE_CONFLICT');
      return { committed };
    }
    const attempt = pending.get(chainId);
    if (!attempt || attempt.runtimeId !== env.runtimeId || attempt.authority.expiresAt <= Date.now())
      throw new HostedWalletRequestError(409, 'HOSTED_APPROVAL_NOT_PREPARED');
    const { provider, spender } = resolveStack(env, wallet, chainId, attempt.authority.entityId);
    validateApprovalAttempt(wire, attempt, spender);
    requireHostedCommandReady(env);
    return { attempt, provider };
  };

  const enqueue = async (env: RuntimeReplica, chainId: number, raw: string) => {
    const wire = readHostedApproval(raw);
    if (wire.payer !== wallet || wire.chainId !== chainId || wire.amount !== amount)
      throw new HostedWalletRequestError(403, 'HOSTED_APPROVAL_WIRE_REJECTED');
    const slot = await withRuntimeCommittedRead(env, () => authorizedSlot(env, chainId, wire));
    if (slot.committed) return { committed: slot.committed };
    const nonce = await readApprovalNonce(slot.provider, wallet, 'pending');
    return withRuntimeCommittedRead(env, async () => {
      const current = authorizedSlot(env, chainId, wire);
      if (current.committed) return { committed: current.committed };
      if (current.attempt !== slot.attempt || current.provider !== slot.provider || nonce !== current.attempt.nonce)
        throw new HostedWalletRequestError(409, 'HOSTED_APPROVAL_NONCE_OR_AUTHORITY_CHANGED');
      if (authority) await authority.requireStep(env, 'approval', wire.wire);
      const existing = env.runtimeMempool.runtimeTxs.find(
        (tx): tx is Extract<RuntimeTx, { type: 'recordEvmWalletApproval' }> =>
          tx.type === 'recordEvmWalletApproval' &&
          tx.data.hosted?.runId === runId &&
          decodeEvmWalletApproval(tx.data.rawTransaction, 'HOSTED_APPROVAL').chainId === chainId,
      );
      if (existing && existing.data.rawTransaction !== raw)
        throw new HostedWalletRequestError(409, 'HOSTED_APPROVAL_WIRE_CONFLICT');
      const tx = existing ?? createEvmWalletApprovalTx(raw, current.attempt.authority);
      const submitted = { runtimeTxs: [tx], entityInputs: [] };
      if (!existing) enqueueRuntimeInput(env, submitted);
      return { submitted, afterHeight: env.state.height };
    });
  };

  const accept = async (env: RuntimeReplica, chainId: number, raw: string) => {
    requireDurability(env);
    const queued = await enqueue(env, chainId, raw);
    if (queued.committed) return publish(env, queued.committed);
    await waitForRuntimeInputCommitted({
      env,
      ...queued,
      readPersistedFrame: height => readPersistedFrameJournal(env, height),
    }).catch((error: unknown) => {
      if (!(error instanceof RuntimeInputCommitTimeoutError)) throw error;
      throw new HostedWalletRequestError(503, 'HOSTED_APPROVAL_WAL_PENDING');
    });
    const committed = await withRuntimeCommittedRead(env, () => readEvmWalletApproval(env, chainId));
    if (!committed || !ownsApproval(wallet, runId, committed) || committed.rawTransaction !== raw)
      throw new Error('HOSTED_APPROVAL_COMMITTED_WIRE_MISMATCH');
    pending.delete(chainId);
    return publish(env, committed);
  };

  const resume = async (env: RuntimeReplica) => {
    const records = await withRuntimeCommittedRead(env, () =>
      [...new Set([...env.state.jReplicas.values()].map(row => row.chainId))].flatMap(chainId => {
        if (chainId === undefined) return [];
        const record = readEvmWalletApproval(env, chainId);
        return record && ownsApproval(wallet, runId, record) ? [record] : [];
      }),
    );
    for (const record of records) {
      try {
        await publish(env, record);
      } catch (error) {
        if (
          !(error instanceof HostedWalletRequestError) &&
          !isError(error, 'NETWORK_ERROR') &&
          !isError(error, 'SERVER_ERROR') &&
          !isError(error, 'UNKNOWN_ERROR') &&
          !isError(error, 'NONCE_EXPIRED') &&
          !isError(error, 'INSUFFICIENT_FUNDS')
        )
          throw error;
        console.warn('HOSTED_APPROVAL_RECOVERY_PENDING', record.hash, error.message);
      }
    }
  };

  return {
    prepare: (env: RuntimeReplica, session: Session, body: Record<string, unknown>) =>
      prepareApproval(env, session, body, { wallet, runId, pending, authority }),
    accept,
    resume,
  };
};

const readHostedApproval = (raw: string) => {
  try {
    signedEvmFeeLimits(raw);
    return decodeEvmWalletApproval(raw, 'HOSTED_APPROVAL');
  } catch {
    throw new HostedWalletRequestError(400, 'HOSTED_APPROVAL_WIRE_INVALID');
  }
};

const validateApprovalAttempt = (
  wire: ReturnType<typeof readHostedApproval>,
  attempt: PendingApproval,
  spender: string,
) => {
  const { gasLimit, maxFeePerGas, maxPriorityFeePerGas } = wire.wire;
  if (
    wire.token !== attempt.token.toLowerCase() ||
    wire.spender !== spender ||
    wire.spender !== attempt.spender ||
    wire.nonce !== attempt.nonce ||
    gasLimit < attempt.minGas ||
    gasLimit > attempt.gas ||
    maxFeePerGas === null ||
    maxPriorityFeePerGas === null ||
    !withinEvmFeeLimits({ maxFeePerGas, maxPriorityFeePerGas }, attempt.limits)
  )
    throw new HostedWalletRequestError(403, 'HOSTED_APPROVAL_WIRE_REJECTED');
};
