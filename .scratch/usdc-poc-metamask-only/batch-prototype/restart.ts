import { strict as assert } from 'node:assert';
import { cp } from 'node:fs/promises';
import { join } from 'node:path';
import { Transaction, type JsonRpcProvider } from 'ethers';
import type { WalletGrant } from './wal';
import type { WorkerReport, WorkerRequest } from './worker';

type RpcCall = { method: string; params?: unknown[] };

export function trackAnvilSends(upstream: string) {
  const rawTransactions: string[] = [];
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const body = await request.text();
    const calls = JSON.parse(body) as RpcCall | RpcCall[];
    for (const call of Array.isArray(calls) ? calls : [calls]) {
      if (call.method !== 'eth_sendRawTransaction') continue;
      const raw = call.params?.[0];
      assert(typeof raw === 'string');
      rawTransactions.push(raw);
    }
    return fetch(upstream, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  } });
  return { server, rpc: `http://127.0.0.1:${server.port}`, rawTransactions };
}

function startWorker(db: string, workers: 1 | 4, request: WorkerRequest) {
  const { promise, resolve } = Promise.withResolvers<WorkerReport>();
  const child = Bun.spawn([process.execPath, join(import.meta.dir, 'worker.ts')], {
    stdin: new Blob([JSON.stringify(request)]), stdout: 'inherit', stderr: 'inherit',
    env: { PATH: process.env['PATH'], TMPDIR: process.env['TMPDIR'], XLN_DB_PATH: db,
      XLN_TS_ACCOUNT_WORKERS: String(workers), XLN_EVM_FEE_CEILING_WEI: '0' },
    ipc: resolve,
  });
  const report = Promise.race([promise, child.exited.then(() => {
    throw Error(`E2R ${request.kind} worker exited before reporting: ${child.exitCode ?? child.signalCode}`);
  })]);
  return { child, report };
}

async function cutAfterCommit(db: string, provider: JsonRpcProvider, grant: WalletGrant, raw: string, sent: readonly string[]) {
  const { child, report } = startWorker(db, 1, { kind: 'commit', grant, raw });
  let committed;
  try {
    committed = await report;
    assert.equal(committed.pid, child.pid);
    assert.equal(committed.prepared.hash, Transaction.from(raw).hash);
    assert.equal(committed.prepared.height, grant.checkpoint + 1);
    assert.deepEqual(sent, []);
    assert.equal(child.exitCode, null);
  } finally {
    child.kill('SIGKILL');
    await child.exited;
  }
  assert.equal(child.signalCode, 'SIGKILL');
  assert.equal(await provider.getTransaction(committed.prepared.hash), null);
  assert.equal(await provider.getTransactionCount(grant.payer, 'pending'), grant.nonce);
  assert.deepEqual(sent, []);
  return committed;
}

async function runWorker(db: string, workers: 1 | 4, kind: 'inspect' | 'recover', payer: string) {
  const { child, report } = startWorker(db, workers, { kind, payer });
  const [result, exitCode] = await Promise.all([report, child.exited]);
  assert.equal(exitCode, 0);
  assert.equal(result.pid, child.pid);
  assert.equal(result.workers, workers);
  return result;
}

async function resume(root: string, provider: JsonRpcProvider, grant: WalletGrant, raw: string, sent: readonly string[]) {
  const original = join(root, 'db');
  const committed = await cutAfterCommit(original, provider, grant, raw, sent);
  const copy = join(root, 'w4');
  await cp(original, copy, { recursive: true, errorOnExist: true, force: false });
  const inspected = await runWorker(copy, 4, 'inspect', grant.payer);
  assert.equal(inspected.checkpoint, grant.checkpoint);
  assert.deepEqual(inspected.prepared, committed.prepared);
  assert.deepEqual(sent, []);
  const recovered = await runWorker(original, 1, 'recover', grant.payer);
  assert.notEqual(recovered.pid, committed.pid);
  assert.equal(recovered.checkpoint, grant.checkpoint);
  assert.deepEqual(recovered.prepared, inspected.prepared);
  assert(recovered.replay && inspected.replay);
  assert.deepEqual(recovered.replay, inspected.replay);
  assert.deepEqual(sent, [raw]);
  return { committed, recovered, inspected, signal: 'SIGKILL', upstreamBeforeRestart: 0 };
}

export function connectPreparedE2R(root: string, provider: JsonRpcProvider, grant: WalletGrant, sent: readonly string[]) {
  let active: { raw: string; response: Promise<string> } | undefined;
  let evidence: Awaited<ReturnType<typeof resume>> | undefined;
  return { evidence: () => evidence, publish: async (raw: string) => {
    if (active) {
      assert.equal(raw, active.raw, 'Conflicting wire for the prepared E2R attempt');
      return active.response;
    }
    const response = resume(root, provider, grant, raw, sent).then(result => {
      evidence = result;
      return evidence.recovered.prepared.hash;
    });
    active = { raw, response };
    return response;
  } };
}
