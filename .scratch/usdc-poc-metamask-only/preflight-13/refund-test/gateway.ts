import assert from 'node:assert/strict';
import { ZeroHash } from 'ethers';
import { freePort } from '../../../../core/__tests__/market/startup/usdc-session/fixture';
import { safeStringify } from '../../../../core/protocol/serialization';
import { findHostedIngressAttempts } from '../../../../core/api/server/hosted-wallet/e2r-wire';
import { holdRestoredHostedWires } from '../../../../core/runtime/j-submit/evm/hosted-e2r-recovery';
import { awaitsHostedEvmWire } from '../../../../core/runtime/j-submit/j-submit-state';
import { hostedGate } from '../../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/hosted/rpc';
import type { Scope } from '../../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/hosted/authority';
import { bindRefundPlan } from '../../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/hosted/refund/plan';
import type { Confirmation } from '../../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/hosted/refund/receipts';
import type { RefundApproval } from '../../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway/hosted/refund/wire';
import { createRefundFixture } from './fixture';
import { openRefundWal } from './wal';

type Fixture = Awaited<ReturnType<typeof createRefundFixture>>;
type Wal = Awaited<ReturnType<typeof openRefundWal>>;
type Op = Fixture['operations'][number];
type Publisher = Awaited<ReturnType<ReturnType<typeof hostedGate>['openRefund']>>;
const method = 'eth_sendRawTransaction';
const call = (raw: string) => ({ id: 1, jsonrpc: '2.0', method, params: [raw] });
const route = (op: Op) => (op.leg === 'source' ? '/rpc' : '/rpc2');

function approval(f: Fixture, op: Op, position: number): RefundApproval {
  const { runId, runtimeId } = f;
  return {
    runId,
    runtimeId,
    position,
    digest: op.batchHash,
    wireHash: op.hash,
    expiresAt: Date.now() + 60000,
    gasLimit: op.gasLimit,
    maxFeePerGas: op.maxFeePerGas,
    maxPriorityFeePerGas: op.maxPriorityFeePerGas,
  };
}

function review(f: Fixture) {
  const { approvalHash, depositHash, collateralHash } = f.prefix;
  return {
    profile: 'anvil-backing' as const,
    prefix: { approvalHash, depositHash, collateralHash },
    encodedBatches: f.operations.map(x => x.encodedBatch),
  };
}

function endpoint(base: string) {
  return async (path: string, body: unknown) => {
    const response = await fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: safeStringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
}

async function start(f: Fixture) {
  const base = 'http://127.0.0.1:' + (await freePort());
  process.argv.push('--api-base', base);
  for (const leg of [f.source, f.target]) {
    const url = leg.provider._getConnection().url;
    assert.equal(new URL(url).hostname, '127.0.0.1');
    process.env[leg.leg === 'source' ? 'ETH_SEPOLIA_RPC' : 'ARB_SEPOLIA_RPC'] = url;
    process.env['POC_RUNTIME_' + leg.chainId + '_RPC'] = url;
  }
  const gateway = await import('../../../../jurisdictions/scripts/usdc-cross-j-preflight/operators/gateway');
  return { ...gateway, request: endpoint(base) };
}

async function negative(f: Fixture, scope: Scope) {
  const input = review(f),
    plan = bindRefundPlan(scope, input);
  const op = f.operations[0]!,
    next = f.operations[1]!,
    cap = approval(f, op, 1);
  assert.deepEqual(
    plan.slots.map(x => x.digest),
    f.operations.map(x => x.batchHash),
  );
  assert.throws(() => bindRefundPlan(scope, { ...input, encodedBatches: [...input.encodedBatches].reverse() }));
  await assert.rejects(hostedGate(1).openRefund(scope, input));
  const guard = hostedGate(0),
    isolated = await guard.openRefund(scope, input);
  await assert.rejects(guard.open(scope, 'anvil-backing'));
  await assert.rejects(isolated.submit(op.chainId, op.raw), /REFUND_INACTIVE/);
  for (const change of [
    { expiresAt: Date.now() - 1 },
    { expiresAt: Date.now() + 600000 },
    { position: 2 },
    { digest: next.batchHash },
    { runId: 'other' },
    { runtimeId: f.owner },
    { gasLimit: 0n },
  ])
    await assert.rejects(isolated.authorize({ ...cap, ...change }, []));
  await isolated.authorize({ ...cap, maxFeePerGas: op.maxFeePerGas - 1n }, []);
  await assert.rejects(isolated.submit(op.chainId, op.raw), /HOSTED_JOURNEY_WIRE_LIMITS_CHANGED/);
  isolated.interrupt();
  await assert.rejects(isolated.authorize(cap, []), /REFUND_UNAVAILABLE/);
  const missing = await hostedGate(0).openRefund(scope, input);
  await missing.authorize(cap, []);
  await assert.rejects(missing.submit(op.chainId, op.raw), /Expected one committed wire/);
  await assert.rejects(missing.submit(op.chainId, op.raw), /REFUND_INACTIVE/);
  assert.equal(await f.source.provider.getTransaction(op.hash), null);
  console.log('REFUND_NO_WAL_NO_SEND');
}

async function arm(f: Fixture, writer: Publisher, op: Op, prior: Confirmation[]) {
  const cap = approval(f, op, prior.length + 1);
  if (prior.length === 2) {
    await assert.rejects(writer.authorize(approval(f, f.operations[4]!, 5), prior), /REFUND_SCOPE/);
    await assert.rejects(writer.authorize(cap, prior), /REFUND_TIMEOUT_PENDING/);
    const timeout = await f.advance();
    console.log('REFUND_TIMEOUT_CHECKED', safeStringify(timeout));
  }
  if (prior.length) {
    await assert.rejects(writer.authorize(cap, []));
    const wrong = structuredClone(prior);
    wrong[wrong.length - 1]!.blockHash = ZeroHash;
    await assert.rejects(writer.authorize(cap, wrong));
  }
  await writer.authorize(cap, prior);
  assert.equal(writer.digest(), op.batchHash);
  await assert.rejects(writer.authorize(cap, prior));
}

async function restore(
  f: Fixture,
  wal: Wal,
  writer: Publisher,
  old: Publisher,
  op: Op,
  prepared: Awaited<ReturnType<Wal['prepare']>>,
) {
  old.interrupt();
  assert.throws(() => old.resume(wal.env, op.raw), /REFUND_INACTIVE/);
  holdRestoredHostedWires(wal.env, false);
  const held = () => awaitsHostedEvmWire(wal.env, prepared.jurisdictionName, prepared.jTx);
  assert(held());
  assert.throws(() => writer.resume(wal.env, op.raw), /REFUND_INACTIVE/);
  await arm(f, writer, op, []);
  assert.throws(() => writer.resume(wal.env, f.operations[1]!.raw), /REFUND_WIRE/);
  assert(held());
  writer.resume(wal.env, op.raw);
  assert(!held());
  assert.throws(() => writer.resume(wal.env, op.raw), /REFUND_RESUME_MISMATCH/);
  console.log('REFUND_HELD_WIRE_RELEASED_ONCE');
}

async function publish(request: ReturnType<typeof endpoint>, op: Op, first: boolean) {
  const path = route(op),
    other = path === '/rpc' ? '/rpc2' : '/rpc',
    packet = call(op.raw);
  assert((await request(other, packet)).error);
  assert((await request('/history' + path, packet)).error);
  assert((await request('/current' + path, packet)).error);
  const mixed = await request(path, [packet, { id: 2, method: 'eth_chainId', jsonrpc: '2.0', params: [] }]);
  assert.equal(mixed.length, 2);
  assert(mixed.every((x: { error: unknown }) => x.error));
  const replies = await Promise.all(Array.from({ length: first ? 2 : 1 }, () => request(path, packet)));
  assert.equal(replies.filter(x => x.result === op.hash).length, 1);
  assert.equal(replies.filter(x => x.error).length, replies.length - 1);
  assert((await request(path, packet)).error);
}

async function exercise(f: Fixture, wal: Wal, gateway: Awaited<ReturnType<typeof start>>) {
  const { owner, runId, runtimeId, source, target } = f;
  const scope = {
    owner,
    runId,
    runtimeId,
    source,
    target,
    hosted: wal.hosted,
    hub: wal.hosted,
    hubPayer: target.hubSignerId,
  };
  const { request, hostedPublication } = gateway;
  assert((await request('/rpc', call(f.operations[0]!.raw))).error);
  await negative(f, scope);
  const old = await hostedGate(0).openRefund(scope, review(f));
  const writer = await hostedPublication.openRefund(scope, review(f)),
    prior: Confirmation[] = [];
  for (const op of f.operations) {
    const prepared = await wal.prepare(op);
    assert.deepEqual(findHostedIngressAttempts(wal.env, owner, op.chainId), []);
    const active = prior.length === 0 ? old : writer;
    await arm(f, active, op, prior);
    if (prior.length === 2) {
      const restored = await hostedGate(0).openRefund(scope, review(f));
      await assert.rejects(restored.authorize(approval(f, op, 3), prior.slice(1)), /REFUND_SCOPE/);
      await restored.authorize(approval(f, op, 3), prior);
      assert.equal(restored.digest(), op.batchHash);
      restored.interrupt();
      console.log('REFUND_PREFIX_RECHECKED', prior.length);
    }
    const record = active.record(wal.env, op.raw);
    assert.equal(prepared.attemptId, record.data.attemptId);
    const committed = await wal.commit(op, record);
    if (prior.length === 0) await restore(f, wal, writer, old, op, prepared);
    assert.throws(() => writer.record(wal.env, op.raw));
    await publish(request, op, prior.length === 0);
    assert.throws(() => writer.digest(), /REFUND_INACTIVE/);
    const receipt = await f[op.leg].provider.getTransactionReceipt(op.hash);
    assert(receipt && receipt.status === 1);
    prior.push({ hash: op.hash, blockNumber: receipt.blockNumber, blockHash: receipt.blockHash });
    console.log('REFUND_MINED', op.kind, op.chainId, committed.height, receipt.blockNumber, op.hash);
  }
  const done = await writer.complete(prior);
  assert.equal(done.confirmed.length, 5);
  assert.equal(done.recipient.toLowerCase(), owner);
  assert.equal(done.amount, 1000000n);
  console.log('REFUND_GATEWAY_OK', done.confirmed.length, done.amount.toString());
}

const f = await createRefundFixture();
try {
  const wal = await openRefundWal(f);
  try {
    const gateway = await start(f);
    try {
      await exercise(f, wal, gateway);
    } finally {
      await gateway.closeGateway();
    }
  } finally {
    await wal.close();
  }
} finally {
  await f.close();
}
