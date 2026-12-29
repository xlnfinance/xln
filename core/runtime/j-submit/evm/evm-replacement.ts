import { toUnixS, unixSToUnixMs, type UnixMs } from '../../../protocol/units';
import { validateEvmFeeLimits, withinEvmFeeLimits } from './evm-fee-authorization';
import { ethers } from 'ethers';
import { decodePreparedJWires, type PreparedJWires } from '../../decode/prepared-j-wire';
import { decodeSignedEvmTransaction, type SignedEvmTransaction } from '../../../protocol/wire/tron-transaction';
import type { EntityState } from '../../../entity/types';
import type { RuntimeReplica, RuntimeTx } from '../../types';
import type { JAdapter } from '../../../jurisdiction/adapter/types';
import type { JTx } from '../../../types/jurisdiction-runtime';
import { getLocalSignerPrivateKey } from '../../../account/crypto';
import { findSubmitReplica } from '../../command/submit-identity';
import { markLocalJSubmitRuntimeTx } from '../j-submit-state';
import { createStructuredLogger } from '../../../support/logger';
import { evidenceDeadlines } from './evidence-deadline';
import {
  EVM_PENDING_BUMP_MS,
  EVM_RESPONSE_BUMP_WINDOW_MS,
  suggestReplacementFees,
  validateEvmReplacement,
} from './evm-fees';

const replacementLog = createStructuredLogger('runtime.jsubmit');

type Batch = Extract<JTx, { type: 'batch' }>;
export type JFeeQuote = {
  currentMaxFeeWei: string;
  currentPriorityFeeWei: string;
  suggestedMaxFeeWei: string;
  suggestedPriorityFeeWei: string;
  attemptId: string;
  transactionHash: string;
  ceilingWei: string;
  /** The most that this transaction can cost under the ceiling. */
  ceilingFeeWei: string;
  deadline: UnixMs | null;
  remainingMs: number | null;
};

export const earliestResponseDeadline = (
  { accounts }: Pick<EntityState, 'accounts'>,
  answers: Batch['data']['batch']['counterDisputes'],
): UnixMs | null => {
  const deadlines = answers.flatMap(op => {
    const account = accounts.get(op.counterentity.toLowerCase());
    const active = account?.activeDispute;
    if (!account || !active?.observedOnChain) return [];
    return [unixSToUnixMs(toUnixS(active.disputeTimeout))];
  });
  return deadlines.reduce<UnixMs | null>((earliest, deadline) => earliest === null || deadline < earliest ? deadline : earliest, null);
};

const batchResponseDeadline = (env: RuntimeReplica, batch: Batch): UnixMs | null => {
  const replica = findSubmitReplica(env, batch.entityId, batch.data.signerId ?? '');
  return replica && earliestResponseDeadline(replica.state, batch.data.batch.counterDisputes);
};

/** The first deadline still ahead: evidence that is late already must not stop the fee of evidence that still pays. */
export const nextResponseDeadline = (env: RuntimeReplica, batch: Batch): UnixMs | null => {
  const response = batchResponseDeadline(env, batch);
  const state = findSubmitReplica(env, batch.entityId, batch.data.signerId ?? '')?.state;
  const ahead = [...(response === null ? [] : [response]), ...(state ? evidenceDeadlines(state, batch.data.batch) : [])]
    .filter(deadline => deadline > env.state.timestamp);
  return ahead.reduce<UnixMs | null>((first, deadline) => first === null || deadline < first ? deadline : first, null) ?? response;
};

export const quoteJReplacement = async (
  adapter: JAdapter,
  batch: Batch,
  now: number,
  deadline: UnixMs | null,
): Promise<JFeeQuote> => {
  const attempt = batch.data.runtimeSubmitAttempt;
  if (!attempt?.rawTransaction || adapter.mode === 'tron') throw new Error('EVM_REPLACEMENT_WIRE_MISSING');
  const raw = attempt.rawTransaction;
  const limits = validateEvmFeeLimits(attempt.evmFeeLimits);
  const old = decodeSignedEvmTransaction(raw);
  const fees = suggestReplacementFees(old, await adapter.provider.getFeeData(), Math.max(adapter.replacementMinimumBumpBps ?? 1250, 1250));
  const ceiling = [BigInt(limits.maxFeePerGasWei) * 2n, fees.maxFeePerGas, fees.maxPriorityFeePerGas].reduce((a, b) => a > b ? a : b);
  return {
    attemptId: attempt.attemptId,
    transactionHash: old.hash,
    ceilingWei: String(ceiling),
    ceilingFeeWei: String(ceiling * old.gasLimit),
    currentMaxFeeWei: String(old.maxFeePerGas),
    currentPriorityFeeWei: String(old.maxPriorityFeePerGas),
    suggestedMaxFeeWei: String(fees.maxFeePerGas),
    suggestedPriorityFeeWei: String(fees.maxPriorityFeePerGas),
    deadline,
    remainingMs: deadline === null ? null : Math.max(0, deadline - now),
  };
};

export class EvmFeeReadError extends Error {
  constructor(cause: unknown) {
    super('EVM_REPLACEMENT_RPC_UNAVAILABLE', { cause });
  }
}

const readFeeRpc = async <T>(read: () => Promise<T>): Promise<T> => {
  try {
    return await read();
  } catch (cause) {
    throw new EvmFeeReadError(cause);
  }
};

const signReplacement = async (
  signer: ethers.Signer,
  old: SignedEvmTransaction,
  fees: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint },
): Promise<string> => {
  const unsigned = ethers.Transaction.from({ ...old.toJSON(), signature: null, ...fees });
  return (await signer.signTransaction(unsigned)).toLowerCase();
};

const rejectedByNode = (env: RuntimeReplica, batch: Batch, hash: string): boolean => {
  const local = findSubmitReplica(env, batch.entityId, batch.data.signerId ?? '')?.jSubmitState;
  // Feedback owns one exact wire; a rejected sibling cannot force endless bumps.
  return (
    local?.txHash?.toLowerCase() === hash &&
    /replacement.*underpriced|replacement fee too low/i.test(local.lastFailure?.message ?? '')
  );
};

/** External signing only; the returned RuntimeTx must fsync before any broadcast.
 * Age schedules a market check, never proves absence or alone authorizes a bump.
 * Every sibling hash derives from its durable signed wire, without a second hash store. */
export const prepareEvmFeeReplacement = async (
  env: RuntimeReplica,
  adapter: JAdapter,
  jurisdictionName: string,
  batch: Batch,
  validated?: PreparedJWires,
): Promise<RuntimeTx | null> => {
  const attempt = batch.data.runtimeSubmitAttempt;
  if (!attempt?.rawTransaction || adapter.mode === 'tron') return null;
  const wires = validated ?? decodePreparedJWires(attempt.rawTransaction, attempt.competingTransactions, false);
  if (!wires || wires.raw !== attempt.rawTransaction || !(wires.active instanceof ethers.Transaction)) {
    throw new Error('EVM_REPLACEMENT_WIRE_MISMATCH');
  }
  const old = wires.active;
  const now = env.state.timestamp;
  const last = attempt.feeBumpedAt ?? attempt.attemptedAt;
  const deadline = nextResponseDeadline(env, batch);
  const nodeRejected = rejectedByNode(env, batch, old.hash);
  const manual = (batch.data.feeOverrides?.gasBumpBps ?? 0) !== (attempt.requestedGasBumpBps ?? 0);
  const urgent = deadline !== null && deadline > now && deadline - now <= EVM_RESPONSE_BUMP_WINDOW_MS;
  if (!manual && deadline !== null && deadline <= now) return null;
  if (!manual && !nodeRejected && now - last < (urgent ? 30_000 : EVM_PENDING_BUMP_MS)) return null;
  for (const { hash } of [...wires.siblings, old]) {
    if (await readFeeRpc(() => adapter.provider.getTransactionReceipt(hash))) return null;
  }
  const previousTransactionHash = old.hash;
  const minimumBumpBps = Math.max(adapter.replacementMinimumBumpBps ?? 1250, batch.data.feeOverrides?.gasBumpBps ?? 0);
  const market = await readFeeRpc(() => adapter.provider.getFeeData());
  if (
    !manual &&
    !urgent &&
    !nodeRejected &&
    (market.maxFeePerGas ?? 0n) <= (old.maxFeePerGas ?? 0n) &&
    (market.maxPriorityFeePerGas ?? 0n) <= (old.maxPriorityFeePerGas ?? 0n)
  )
    return null;
  const limits = validateEvmFeeLimits(attempt.evmFeeLimits);
  const fees = suggestReplacementFees(old, market, minimumBumpBps);
  // Cap exhaustion retains every signed sibling for ordinary inclusion reconciliation.
  if (!withinEvmFeeLimits(fees, limits)) return null;
  const signer = await (manual ? evmPayerSigner : findPayerSigner)(env, adapter, batch, old);
  if (!signer) {
    // The operator changed the gas key. The signed wire is still valid, so it goes out again at its own fee.
    replacementLog.warn('replacement.payer_unavailable', { jurisdictionName, attemptId: attempt.attemptId, payer: old.from });
    return null;
  }
  const rawTransaction = await signReplacement(signer, old, fees);
  validateEvmReplacement(old, rawTransaction, previousTransactionHash, minimumBumpBps);
  return markLocalJSubmitRuntimeTx({
    type: 'replaceJPreparedTransaction',
    data: {
      jurisdictionName,
      attemptId: attempt.attemptId,
      previousTransactionHash,
      rawTransaction,
      evidence: { kind: 'evm-fee', minimumBumpBps },
    },
  });
};

/** Select the actual signed wire's payer, never substitute an Entity signer. */
const findPayerSigner = async (
  env: RuntimeReplica, adapter: JAdapter, batch: Batch, signed: SignedEvmTransaction,
): Promise<ethers.Signer | null> => {
  const payer = signed.from.toLowerCase();
  const key = batch.data.signerId ? getLocalSignerPrivateKey(env, batch.data.signerId) : null;
  const local = key ? new ethers.Wallet(ethers.hexlify(key)) : null;
  const signer = local && local.address.toLowerCase() === payer ? local : adapter.signer;
  return (await signer.getAddress()).toLowerCase() === payer ? signer : null;
};

export const evmPayerSigner = async (
  env: RuntimeReplica, adapter: JAdapter, batch: Batch, signed: SignedEvmTransaction,
): Promise<ethers.Signer> => {
  const signer = await findPayerSigner(env, adapter, batch, signed);
  if (!signer) throw new Error('EVM_REPLACEMENT_PAYER_UNAVAILABLE');
  return signer;
};
