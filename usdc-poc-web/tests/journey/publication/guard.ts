import assert from 'node:assert/strict';
import type { Response as BrowserResponse } from 'playwright';
import { readRpcProxyRequest } from '../../../../core/api/server/rpc/proxy-safety';
import { Transaction } from 'ethers';
import { deserializeTaggedJson, safeStringify } from '../../../../core/protocol/serialization';
import { attemptUrl } from '../../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/hosted/writer';
import { hostedGate } from '../../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/hosted/rpc';
import { orderedSlots } from '../../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/hosted/policy';
import type {
  Grant,
  Scope,
  Approval,
  Close,
} from '../../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/hosted/authority';
import { api, type Wallet } from '../../metamask-browser';
import type { localListener } from './listener';
import { estimateTip } from './fee-history';
import { origin } from '../../hosted-daemon';
import { depositRecovery } from './deposit-recovery';
import { collateralRecovery } from './collateral-recovery';

export async function localPublication(
  scope: Scope,
  sepoliaLimits: boolean,
  head: () => number | undefined,
  listener: Awaited<ReturnType<typeof localListener>>,
) {
  for (const leg of [scope.source, scope.target]) {
    assert.equal(new URL(leg.provider._getConnection().url).hostname, '127.0.0.1');
    assert.match(await leg.provider.send('web3_clientVersion', []), /anvil/i);
  }
  const { gate } = listener;
  await listener.checkClosed();
  assert(!gate.connected());
  const profile = sepoliaLimits ? 'sepolia' : 'anvil-backing';
  await assert.rejects(hostedGate(1).open(scope, profile), /already has/);
  const writer = await gate.open(scope, profile);
  const wrongInspect = await hostedGate(0).open(
    { ...scope, hosted: { ...scope.hosted, inspect: scope.hub.inspect } },
    profile,
  );
  await assert.rejects(gate.open(scope, profile), /already has/);
  assert.throws(() => writer.digest(), /No active/);
  const heights = new Map<string, number>();
  const staged = new Map<string, number>();
  let initial: Grant | undefined;
  let initialSignature: string | undefined;
  let recovery: ReturnType<typeof depositRecovery> | ReturnType<typeof collateralRecovery> | undefined;
  let last: BrowserResponse | undefined;
  let lastBody: string | undefined;
  async function watch(wallet: Wallet) {
    // Local Anvil only. Pin the displayed offer separately, before MetaMask
    // signs it. The public controller requires an explicit owner decision.
    wallet.context.on('response', response => {
      if (response.url() === origin + api + 'journey/terms' && response.status() === 200) last = response;
    });
    await wallet.context.route(origin + api + 'journey/authorize', async route => {
      assert(last);
      const offer = deserializeTaggedJson(await last.text()) as Grant;
      if (recovery) return recovery.authorize(offer, route);
      const { stage, digest, terms } = offer;
      assert(offer.status === 'awaitingAuthorization' && (stage === 'approval' || stage === 'withdrawal'));
      const slots = orderedSlots(terms, sepoliaLimits ? 1n : 2n);
      const approval: Approval = {
        runId: scope.runId,
        stage,
        digest,
        expiresAt: terms.expiresAt,
        slots: stage === 'approval' ? slots : slots.slice(4),
      };
      const request = route.request().postDataJSON();
      assert.equal(request.digest, approval.digest);
      const response = await route.fetch({ maxRedirects: 0 });
      if (response.status() === 200) {
        const approved = deserializeTaggedJson(await response.text()) as Grant;
        const { signature } = request;
        const wrong = { ...approval, slots: approval.slots.map(slot => ({ ...slot, nonce: slot.nonce + 1 })) };
        const refusals = [
          { ...approval, expiresAt: Date.now() - 1 },
          { ...approval, runId: scope.runtimeId },
          { ...approval, digest: '0x' + '0'.repeat(64) },
          wrong,
        ];
        for (const negative of refusals) assert.throws(() => writer.authorize(negative, approved, signature));
        assert.throws(() => writer.authorize(approval, approved, '0x'));
        writer.authorize(approval, approved, signature);
        if (stage === 'approval') {
          wrongInspect.authorize(approval, approved, signature);
          initial = approved;
          initialSignature = signature;
        }
        console.log('GRANT_GUARDS', stage, refusals.length + 1);
        console.log(
          'LOCAL_GRANT',
          safeStringify({ runId: scope.runId, stage: approval.stage, digest, expiresAt: approval.expiresAt }),
        );
        last = undefined;
      }
      await route.fulfill({ response });
    });
  }
  function onChain(chainId: number) {
    return async (body: string) => {
      const packet = await readRpcProxyRequest(new Request(origin, { method: 'POST', body }));
      assert.equal(packet.forbiddenMethod, null);
      const parsed = JSON.parse(body);
      const calls = Array.isArray(parsed) ? parsed : [parsed];
      const write = calls.find(c => c.method === 'eth_sendRawTransaction');
      const raw = write?.params[0];
      if (write && recovery) return recovery.dispatch(chainId, parsed, calls);
      if (write) {
        assert(typeof raw === 'string' && raw.length > 2);
        const tx = Transaction.from(raw);
        assert(tx.from && tx.hash);
        const hub = tx.from.toLowerCase() === scope.hubPayer.toLowerCase();
        if (!hub) {
          const height = head();
          assert(height);
          heights.set(tx.hash, height);
        }
        const url = attemptUrl((hub ? scope.hub : scope.hosted).port, { chainId, nonce: tx.nonce, payer: tx.from });
        const unauthorized = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(2000) });
        assert.equal(unauthorized.status, 401);
        assert.equal(calls.length, 1);
        const mixed = [{ jsonrpc: '2.0', id: 9000, method: 'eth_chainId', params: [] }, calls[0]];
        if (!staged.size) {
          await assert.rejects(wrongInspect.submit(chainId, raw), /WAL inspection unavailable/);
          await assert.rejects(wrongInspect.submit(chainId, raw), /halted publication/);
          assert.equal(await scope.source.provider.getTransaction(tx.hash), null);
          console.log('WRONG_INSPECT_BLOCKED', tx.hash);
        }
        await listener.checkRoutes(chainId, parsed, writer.digest());
        const refused = await listener.post(chainId, mixed);
        assert.deepEqual(
          await refused.json(),
          mixed.map(({ id }) => ({
            id,
            jsonrpc: '2.0',
            error: { code: -32000, message: 'USDC_PREFLIGHT_RPC_REJECTED' },
          })),
        );
        const other = chainId === scope.source.chainId ? scope.target.chainId : scope.source.chainId;
        await listener.blocked(other, parsed);
        staged.set(tx.hash, chainId);
        lastBody = body;
      }
      try {
        if (write) {
          const reply = await listener.post(chainId, parsed);
          const answer = await reply.clone().json();
          assert.equal((Array.isArray(answer) ? answer[0] : answer).result, Transaction.from(raw).hash);
          return reply;
        }
        if (sepoliaLimits)
          return await estimateTip(
            chainId === scope.source.chainId ? scope.source.provider : scope.target.provider,
            body,
          );
        return undefined;
      } catch (error) {
        console.error(
          'LOCAL_GUARD_REFUSED',
          chainId,
          Array.isArray(parsed),
          calls.map(c => c.method),
          error instanceof Error ? error.stack?.slice(0, 600) : 'unknown',
        );
        throw new Error('LOCAL_PUBLICATION_REJECTED');
      }
    };
  }
  async function complete() {
    const { sent, receipts } = await writer.complete();
    assert.equal(heights.size, 4);
    assert.equal(staged.size, 5);
    assert(lastBody);
    const sixth = JSON.parse(lastBody);
    const refusal = await listener.post(scope.target.chainId, sixth);
    const rejected = await refusal.json();
    assert.equal((Array.isArray(rejected) ? rejected[0] : rejected).error.code, -32000);
    assert.throws(() => writer.digest(), /No active/);
    console.log(
      'PUBLICATION_GUARDS',
      safeStringify({
        mixed: 5,
        wrongChain: 5,
        anonymous: 5,
        sixth: 1,
        closed: 4,
        blockedReadRoutes: 20,
        digestQueries: 5,
        wrongInspect: 1,
        halted: 1,
        heights: Object.fromEntries(heights),
      }),
    );
    console.log('LOCAL_PUBLICATION_COMPLETE', safeStringify({ runId: scope.runId, receipts }));
    return sent.map(s => {
      assert(s.hash);
      return { ...s, hostedHead: heights.get(s.hash) };
    });
  }
  function matchedCloses(close: Close) {
    assert(close.route && close.remaining && close.hubCommits);
    const invalid = [
      { ...close, runId: scope.runtimeId },
      { ...close, remaining: { ...close.remaining, targetRemaining: 1n } },
      { ...close, sourceClose: { ...close.sourceClose, stateHash: '0x' + '0'.repeat(64) } },
      { ...close, targetClose: { ...close.targetClose, height: close.targetClose.height + 1 } },
    ];
    for (const other of invalid) assert.throws(() => writer.matchedCloses(other));
    writer.matchedCloses(close);
    console.log('CLOSE_GUARDS', invalid.length);
  }
  function interrupt() {
    writer.interrupt();
    assert.throws(() => writer.digest(), /No active/);
    last = undefined;
  }
  async function recoverDeposit(approvalHash: string, depositHash: string) {
    assert(sepoliaLimits && initial && !recovery && writer.digest() === initial.digest);
    assert.deepEqual([...staged.keys()], [approvalHash]);
    last = undefined;
    recovery = depositRecovery(scope, initial, approvalHash, depositHash);
    await listener.close();
    return recovery;
  }
  async function recoverCollateral(raw: string[], stage: 'r2c' | 'cross-j') {
    assert(sepoliaLimits && initial && initialSignature && !recovery);
    assert.equal(raw.length, stage === 'r2c' ? 2 : 3);
    assert.deepEqual(
      [...staged.keys()],
      raw.map(wire => Transaction.from(wire).hash),
    );
    last = undefined;
    recovery = collateralRecovery(scope, initial, initialSignature, raw, stage);
    await listener.close();
    return recovery;
  }
  return { watch, onChain, complete, matchedCloses, interrupt, recoverDeposit, recoverCollateral };
}
