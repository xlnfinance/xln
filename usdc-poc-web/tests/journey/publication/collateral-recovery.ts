import assert from 'node:assert/strict';
import { Transaction } from 'ethers';
import type { Route } from 'playwright';
import { deserializeTaggedJson } from '../../../../core/protocol/serialization';
import {
  checkDepositRecovery,
  type Approval,
  type Grant,
  type Scope,
} from '../../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/hosted/authority';
import { orderedSlots } from '../../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/hosted/policy';
import { hostedGate } from '../../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/hosted/rpc';

export function collateralRecovery(
  scope: Scope,
  initial: Grant,
  signature: string,
  wires: string[],
  stage: 'r2c' | 'cross-j',
) {
  const gate = hostedGate(0);
  const { terms } = initial;
  const slots = orderedSlots(terms, 1n);
  const start = stage === 'r2c' ? 2 : 3;
  const remaining = slots.slice(start);
  const hashes = wires.map(raw => Transaction.from(raw).hash);
  const [approvalHash, depositHash, collateralHash] = hashes;
  assert(approvalHash && depositHash && hashes.length === start && new Set(hashes).size === start);
  const restored = { terms, approvalHash, depositHash };
  assert(terms.sourceGas.approvalGasLimit > 0n && initial.stage === 'approval');
  assert.deepEqual(
    remaining.map(s => s.step),
    stage === 'r2c' ? ['r2c', 'cover', 'withdrawal'] : ['cover', 'withdrawal'],
  );
  const { source, target } = scope;
  let writer: Awaited<ReturnType<typeof gate.open>>;
  let authorized: string | undefined;
  const attempted: number[] = [];

  async function checkMined() {
    assert.deepEqual(attempted, []);
    for (const tag of ['latest', 'pending']) {
      assert.equal(await source.provider.getTransactionCount(scope.owner, tag), start);
      assert.equal(await target.provider.getTransactionCount(scope.owner, tag), 0);
      assert.equal(await target.provider.getTransactionCount(scope.hubPayer, tag), 0);
    }
    for (const [nonce, hash] of hashes.entries()) {
      assert(hash);
      const tx = await source.provider.getTransaction(hash);
      const receipt = await source.provider.getTransactionReceipt(hash);
      assert(tx && tx.nonce === nonce && Transaction.from(tx).serialized === wires[nonce]);
      assert(receipt && receipt.status === 1 && receipt.hash === hash);
      const header = await source.provider.getBlock(receipt.blockNumber);
      assert(header && header.hash === receipt.blockHash && header.transactions[receipt.index] === hash);
    }
  }

  async function restore() {
    await checkMined();
    writer = await gate.open(scope, 'sepolia');
    if (stage === 'r2c') {
      await assert.rejects(writer.restoreReserve({ ...restored, depositHash: restored.approvalHash }));
      await assert.rejects(
        writer.restoreReserve({ ...restored, depositHash: restored.approvalHash, approvalHash: restored.depositHash }),
      );
      await writer.restoreReserve(restored);
    } else {
      assert(collateralHash);
      await writer.restoreCollateral({ ...restored, collateralHash });
    }
    const old: Approval = {
      runId: scope.runId,
      stage: 'approval',
      digest: initial.digest,
      slots,
      expiresAt: terms.expiresAt,
    };
    // The old signature may still be within its deadline. Its source nonces
    // are spent, so even the exact initial grant cannot reopen those slots.
    assert.throws(() => writer.authorize(old, initial, signature));
    assert.throws(() => writer.digest(), /No active/);
  }

  function grantRecovery(offer: Grant, grant: Grant, freshSignature: string) {
    assert.equal(grant.stage, stage);
    assert.equal(grant.digest, offer.digest);
    assert.deepEqual(grant.terms, offer.terms);
    const approval: Approval = {
      runId: scope.runId,
      stage,
      digest: grant.digest,
      expiresAt: grant.terms.expiresAt,
      slots: remaining,
    };
    for (const changed of [slots, remaining.slice(1), remaining.toReversed()]) {
      assert.throws(() => writer.authorize({ ...approval, slots: changed }, grant, freshSignature));
    }
    assert.throws(() => writer.authorize({ ...approval, digest: initial.digest }, grant, freshSignature));
    assert.throws(() => writer.authorize(approval, grant, signature));
    assert.throws(() => writer.digest(), /No active/);
    writer.authorize(approval, grant, freshSignature);
    authorized = writer.digest();
    assert.equal(authorized, offer.digest);
  }

  async function authorize(offer: Grant, route: Route) {
    assert(writer && !authorized && offer.stage === stage && offer.status === 'awaitingAuthorization');
    assert.notEqual(offer.digest, initial.digest);
    checkDepositRecovery(terms, offer.terms);
    assert.deepEqual(orderedSlots(offer.terms, 1n).slice(start), remaining);
    assert.equal(route.request().postDataJSON().digest, offer.digest);
    const response = await route.fetch({ maxRedirects: 0 });
    assert.equal(response.status(), 200);
    const grant = deserializeTaggedJson(await response.text()) as Grant;
    grantRecovery(offer, grant, route.request().postDataJSON().signature);
    await route.fulfill({ response });
  }

  async function dispatch(chainId: number, packet: unknown, calls: { id: unknown }[]) {
    attempted.push(chainId);
    const leg = chainId === source.chainId ? source : target;
    return gate.answer(chainId, leg.provider._getConnection().url, packet, calls);
  }

  async function verify(digest: string) {
    assert.equal(authorized, digest);
    if (stage === 'cross-j')
      for (const raw of wires) await assert.rejects(writer.submit(source.chainId, raw), /No active slot/);
    assert.equal(writer.digest(), digest);
    await checkMined();
    return {
      previousDigest: initial.digest,
      digest,
      hashes,
      rejectedSourceReplays: stage === 'cross-j' ? wires.length : 0,
      remaining,
    };
  }
  return { restore, authorize, dispatch, verify };
}
