import assert from 'node:assert/strict';
import { getAddress, keccak256, Transaction } from 'ethers';
import { Depository__factory, EntityProvider__factory } from '../../../../../../typechain-types';
import { requireJourneyWire } from '../../../../../../../core/api/server/hosted-wallet/journey/chain';
import { computeBatchHankoHash } from '../../../../../../../core/jurisdiction/machine/batch';
import {
  isHostedEvmBatch,
  completedJSubmitAttempt,
  markLocalJSubmitRuntimeTx,
} from '../../../../../../../core/runtime/j-submit/j-submit-state';
import { validatePreparedJBatch } from '../../../../../../../core/runtime/j-submit/prepared-transaction';
import { releaseHeldHostedWire } from '../../../../../../../core/runtime/j-submit/evm/hosted-e2r-recovery';
import type { RuntimeReplica } from '../../../../../../../core/runtime/types';
import type { Scope } from '../authority';
import type { RefundSlot } from './plan';

// The in-process supervisor supplies one independent approval after wallet
// review. Neither the old HostedJourney nor the unsigned file is an approval.
export type RefundApproval = Readonly<{
  runId: string;
  runtimeId: string;
  position: number;
  digest: string;
  wireHash: string;
  expiresAt: number;
  gasLimit: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}>;

export function requireApproval(scope: Scope, slot: RefundSlot, a: RefundApproval) {
  const now = Date.now();
  assert(
    a.runId === scope.runId &&
      a.runtimeId === scope.runtimeId &&
      a.position === slot.position &&
      a.digest === slot.digest,
    'REFUND_SCOPE',
  );
  assert.match(a.wireHash, /^0x[0-9a-f]{64}$/);
  assert(Number.isSafeInteger(a.expiresAt) && now < a.expiresAt && a.expiresAt <= now + 300000, 'REFUND_GRANT_EXPIRED');
  assert(
    typeof a.gasLimit === 'bigint' && a.gasLimit > 0n && typeof a.maxFeePerGas === 'bigint' && a.maxFeePerGas > 0n,
  );
  assert(
    typeof a.maxPriorityFeePerGas === 'bigint' &&
      a.maxPriorityFeePerGas >= 0n &&
      a.maxPriorityFeePerGas <= a.maxFeePerGas,
  );
}

const abi = Depository__factory.createInterface();
export function inspectRefundWire(scope: Scope, slot: RefundSlot, a: RefundApproval, raw: string) {
  requireApproval(scope, slot, a);
  const tx = Transaction.from(raw);
  assert(tx.isSigned() && tx.serialized === raw && tx.hash === a.wireHash && tx.hash === keccak256(raw), 'REFUND_WIRE');
  const { chainId, nonce, to, step, entityNonce } = slot;
  requireJourneyWire(tx, scope.owner.toLowerCase(), chainId, {
    nonce,
    gasLimit: a.gasLimit,
    maxFeePerGas: a.maxFeePerGas,
    maxPriorityFeePerGas: a.maxPriorityFeePerGas,
  });
  assert(
    tx.to === to &&
      tx.maxFeePerGas !== null &&
      tx.maxPriorityFeePerGas !== null &&
      tx.maxFeePerGas >= tx.maxPriorityFeePerGas,
  );
  const [encoded, hanko, n] = abi.decodeFunctionData('processBatch', tx.data);
  assert(n === BigInt(entityNonce) && typeof hanko === 'string' && hanko.length > 2);
  assert(tx.data === abi.encodeFunctionData('processBatch', [encoded, hanko, n]), 'REFUND_CALL');
  // The domain-separated digest binds every byte of the canonical reviewed
  // batch, including the peer proof, proof nonce, role and withdrawal EOA.
  assert(computeBatchHankoHash(tx.chainId, to, encoded, n) === slot.digest, 'REFUND_BATCH');
  return { wire: { chainId, nonce, step, payer: getAddress(scope.owner), hash: tx.hash }, hanko, tx };
}

export async function checkOuterHanko(scope: Scope, slot: RefundSlot, hanko: string) {
  const leg = scope[slot.side];
  const verifier = EntityProvider__factory.connect(leg.verifier, leg.provider);
  const [entity, valid] = await verifier.verifyCurrentHankoSignature(hanko, slot.digest);
  assert(valid && entity === slot.entityId, 'REFUND_OUTER_HANKO');
}

// Internal controller only. Enqueue through the Runtime under its normal
// committed-read lease. A raw wire can never manufacture an outbox attempt.
function pendingWire(env: RuntimeReplica, scope: Scope, slot: RefundSlot, a: RefundApproval, raw: string) {
  inspectRefundWire(scope, slot, a, raw);
  const infra = env.infrastructure;
  assert(
    env.runtimeId === scope.runtimeId && infra?.hostedWalletSignerId === scope.owner.toLowerCase(),
    'REFUND_RUNTIME',
  );
  const matches = (infra.pendingCommittedJOutbox ?? []).flatMap(({ jurisdictionName, jTxs }) =>
    jTxs.flatMap(jTx =>
      jTx.type === 'batch' &&
      jTx.entityId === slot.entityId &&
      jTx.data.batchHash === slot.digest &&
      isHostedEvmBatch(env, jurisdictionName, jTx)
        ? [{ jurisdictionName, jTx }]
        : [],
    ),
  );
  const [entry] = matches;
  assert(matches.length === 1 && entry, 'REFUND_ATTEMPT_MISSING');
  const { jurisdictionName, jTx } = entry,
    attempt = jTx.data.runtimeSubmitAttempt;
  assert(attempt && !attempt.competingTransactions?.length && !completedJSubmitAttempt(env, jTx));
  assert(
    !env.runtimeMempool.runtimeTxs.some(
      t => t.type === 'recordJPreparedTransaction' && t.data.attemptId === attempt.attemptId,
    ),
  );
  validatePreparedJBatch(env, jurisdictionName, jTx, raw);
  return { jurisdictionName, jTx, attempt };
}

export function refundRecord(env: RuntimeReplica, scope: Scope, slot: RefundSlot, a: RefundApproval, raw: string) {
  const { jurisdictionName, attempt } = pendingWire(env, scope, slot, a, raw);
  assert(!attempt.rawTransaction, 'REFUND_ALREADY_COMMITTED');
  return markLocalJSubmitRuntimeTx({
    type: 'recordJPreparedTransaction',
    data: { jurisdictionName, attemptId: attempt.attemptId, rawTransaction: raw },
  });
}

export function resumeRefundWire(env: RuntimeReplica, scope: Scope, slot: RefundSlot, a: RefundApproval, raw: string) {
  const { jurisdictionName, jTx, attempt } = pendingWire(env, scope, slot, a, raw);
  assert(
    attempt.rawTransaction === raw && releaseHeldHostedWire(env, jurisdictionName, jTx, a.wireHash),
    'REFUND_RESUME_MISMATCH',
  );
}
