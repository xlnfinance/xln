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
import { attemptUrl } from '../../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/hosted/writer';

type Call = { id: unknown; method: string; params: string[] };

// The original Gateway was closed with its grant. Only the replacement writer
// may consume a recovered Runtime effect, and only after fresh MetaMask consent.
export function depositRecovery(scope: Scope, initial: Grant, approvalHash: string, depositHash: string) {
  const gate = hostedGate(0);
  const { source, hosted } = scope;
  const { terms } = initial;
  const slots = orderedSlots(terms, 1n);
  const url = source.provider._getConnection().url;
  assert.equal(new URL(url).hostname, '127.0.0.1');
  let writer: Awaited<ReturnType<typeof gate.open>>;
  let authorized = false;
  let requested = false;
  const forwarded: string[] = [];

  async function checkAttempts() {
    for (const [index, hash] of [approvalHash, depositHash].entries()) {
      const { chainId, payer, nonce } = slots[index]!;
      const response = await fetch(attemptUrl(hosted.port, { chainId, payer, nonce }), {
        headers: { authorization: 'Bearer ' + hosted.inspect() },
        redirect: 'error',
        signal: AbortSignal.timeout(4000),
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { complete: true, hashes: [hash] });
    }
  }

  async function restore() {
    assert(!gate.connected());
    await checkAttempts();
    writer = await gate.open(scope, 'sepolia');
    await writer.restoreDeposit({ terms, approvalHash, depositHash });
    assert.throws(() => writer.digest(), /No active/);
    await checkHeld();
  }

  async function checkHeld() {
    assert.equal(await source.provider.getTransaction(depositHash), null);
    for (const tag of ['latest', 'pending'])
      assert.equal(await source.provider.getTransactionCount(scope.owner, tag), 1);
    assert.deepEqual(forwarded, []);
    assert(!requested);
  }

  async function authorize(offer: Grant, route: Route) {
    assert(!authorized && writer && offer.stage === 'e2r' && offer.status === 'awaitingAuthorization');
    assert.notEqual(offer.digest, initial.digest);
    checkDepositRecovery(terms, offer.terms);
    const { signature, digest } = route.request().postDataJSON();
    assert.equal(digest, offer.digest);
    const response = await route.fetch({ maxRedirects: 0 });
    assert.equal(response.status(), 200);
    const grant = deserializeTaggedJson(await response.text()) as Grant;
    assert.deepEqual(grant.terms, offer.terms);
    assert.equal(grant.stage, 'e2r');
    const approval: Approval = {
      runId: scope.runId,
      stage: 'e2r',
      slots: slots.slice(1),
      digest,
      expiresAt: grant.terms.expiresAt,
    };
    await checkHeld();
    assert.throws(() => writer.authorize({ ...approval, slots }, grant, signature));
    assert.throws(() => writer.authorize({ ...approval, digest: initial.digest }, grant, signature));
    assert.throws(() => writer.digest(), /No active/);
    writer.authorize(approval, grant, signature);
    assert.equal(writer.digest(), digest);
    authorized = true;
    await route.fulfill({ response });
  }

  async function dispatch(chainId: number, packet: unknown, calls: Call[]) {
    const [call] = calls;
    assert(call && calls.length === 1 && call.method === 'eth_sendRawTransaction');
    const tx = Transaction.from(call.params[0]!);
    assert(tx.hash);
    forwarded.push(tx.hash);
    assert(authorized && requested && chainId === source.chainId);
    assert.deepEqual(forwarded, [depositHash]);
    const result = await gate.answer(chainId, url, packet, calls);
    const body = await result.clone().json();
    assert.equal((Array.isArray(body) ? body[0] : body).result, depositHash);
    return result;
  }

  function resume() {
    assert(authorized && !requested && forwarded.length === 0);
    requested = true;
  }
  async function verify() {
    await checkAttempts();
    assert.deepEqual(forwarded, [depositHash]);
    assert(authorized && requested);
  }
  return { restore, authorize, dispatch, checkHeld, resume, verify };
}
