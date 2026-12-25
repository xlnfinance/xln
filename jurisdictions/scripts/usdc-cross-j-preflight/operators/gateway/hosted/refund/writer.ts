import assert from 'node:assert/strict';
import { getAddress } from 'ethers';
import type { RuntimeReplica } from '../../../../../../../core/runtime/types';
import { safeStringify } from '../../../../../../../core/protocol/serialization';
import { assertCommitted } from '../writer';
import { checkBeforeSend } from '../policy';
import { broadcast, publicationUrls } from '../dispatch';
import type { Scope } from '../authority';
import { bindRefundPlan, type RefundInput } from './plan';
import { checkRefundState } from './chain';
import type { Confirmation } from './receipts';
import {
  checkOuterHanko,
  inspectRefundWire,
  refundRecord,
  resumeRefundWire,
  requireApproval,
  type RefundApproval,
} from './wire';

export async function createRefundWriter(binding: Scope, input: RefundInput) {
  const scope = {
    ...binding,
    source: { ...binding.source },
    target: { ...binding.target },
    hosted: { ...binding.hosted },
  };
  const plan = bindRefundPlan(scope, input);
  const independent = input.profile === 'sepolia' ? { ...input.independent } : undefined;
  const urls = await publicationUrls(scope, input.profile);
  if (independent) for (const url of urls.values()) assert.equal(new URL(url).protocol, 'https:');
  let active: RefundApproval | undefined;
  let prior: Confirmation[] = [];
  let submitted: string | undefined;
  let busy = false,
    halted = false;
  const payer = getAddress(scope.owner);

  // The trusted supervisor supplies the certified prefix after each step or
  // restart. Recheck every event, canonical block and WAL slot independently.
  async function reconcile(confirmed: Confirmation[]) {
    assert(confirmed.length <= plan.slots.length && confirmed.length >= prior.length);
    assert.deepEqual(confirmed.slice(0, prior.length), prior);
    if (submitted) assert.equal(confirmed[prior.length]?.hash, submitted, 'REFUND_RECEIPT_REQUIRED');
    assert.equal(new Set(confirmed.map(c => c.hash)).size, confirmed.length);
    for (const [i, c] of confirmed.entries()) {
      const { step, nonce, chainId } = plan.slots[i]!;
      await assertCommitted(scope, { step, nonce, chainId, payer, hash: c.hash });
    }
    await checkRefundState(scope, plan, independent, confirmed);
  }

  async function authorize(grant: RefundApproval, confirmed: readonly Confirmation[]) {
    assert(!busy && !halted && (!active || active.expiresAt <= Date.now()), 'REFUND_UNAVAILABLE');
    const approval = structuredClone(grant),
      prefix = structuredClone([...confirmed]);
    const slot = plan.slots[prefix.length];
    assert(slot, 'REFUND_COMPLETE');
    requireApproval(scope, slot, approval);
    busy = true;
    try {
      await reconcile(prefix);
      assert(!halted, 'REFUND_REVOKED');
      requireApproval(scope, slot, approval);
      prior = prefix;
      submitted = undefined;
      active = approval;
    } finally {
      busy = false;
    }
  }

  function current() {
    const slot = plan.slots[prior.length],
      grant = active;
    assert(slot && grant && !busy && !halted, 'REFUND_INACTIVE');
    requireApproval(scope, slot, grant);
    return { slot, grant };
  }

  async function submit(chainId: number, raw: string) {
    const { slot, grant } = current();
    assert.equal(chainId, slot.chainId, 'REFUND_WRONG_CHAIN');
    const { wire, hanko, tx } = inspectRefundWire(scope, slot, grant, raw);
    const url = urls.get(chainId),
      provider = scope[slot.side].provider;
    assert(url);
    busy = true;
    try {
      await assertCommitted(scope, wire);
      await reconcile(prior);
      await checkOuterHanko(scope, slot, hanko);
      await checkBeforeSend(provider, wire, {
        maximumWei: String(grant.gasLimit * grant.maxFeePerGas),
        call: { to: slot.to, entityId: slot.entityId, entityNonce: String(slot.entityNonce) },
      });
      assert.equal(active, grant, 'REFUND_REVOKED');
      requireApproval(scope, slot, grant);
      // Consume before dispatch. A timeout, malformed reply or missing hash
      // cannot let the same process publish this nonce twice.
      active = undefined;
      console.log(
        'BEFORE_REFUND_PUBLICATION',
        safeStringify({
          ...wire,
          digest: slot.digest,
          entityNonce: slot.entityNonce,
          gasLimit: tx.gasLimit,
          maxFeePerGas: tx.maxFeePerGas,
          walChecked: true,
          previousReceipts: prior.length,
        }),
      );
      requireApproval(scope, slot, grant);
      submitted = await broadcast(url, raw, wire.hash);
      return submitted;
    } catch (error) {
      halted = true;
      throw error;
    } finally {
      busy = false;
    }
  }

  return {
    authorize,
    submit,
    record(env: RuntimeReplica, raw: string) {
      const { slot, grant } = current();
      return refundRecord(env, scope, slot, grant, raw);
    },
    resume(env: RuntimeReplica, raw: string) {
      const { slot, grant } = current();
      resumeRefundWire(env, scope, slot, grant, raw);
    },
    digest: () => current().slot.digest,
    interrupt() {
      active = undefined;
      halted = true;
    },
    async complete(confirmations: readonly Confirmation[]) {
      assert(!busy && !halted && !active && confirmations.length === 5);
      const confirmed = structuredClone([...confirmations]);
      busy = true;
      try {
        await reconcile(confirmed);
        halted = true;
        return { confirmed, recipient: payer, amount: 1000000n };
      } finally {
        busy = false;
      }
    },
  };
}
