import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ethers } from 'ethers';

import { initialEvmFeeLimits } from '../../../runtime/j-submit/evm/evm-fee-authorization';
import { ensureRuntimeInfrastructure } from '../../../runtime/envelope/replica-envelope';
import { submitRuntimeJOutbox } from '../../../runtime/j-submit/j-submit';
import { broadcastPreparedRpcTransaction } from '../../../jurisdiction/adapter/rpc/write/prepared/prepared-broadcast';
import { makeJAdapterFailureResult } from '../../../jurisdiction/adapter/kernel/failure';
import type { JAdapter } from '../../../jurisdiction/adapter/types';
import type { RuntimeTx } from '../../../runtime/types';
import type { JTx } from '../../../types/jurisdiction-runtime';
import { createEmptyEnv } from '../../../runtime';
import { Depository__factory, EntityRegistry__factory } from '../../../../jurisdictions/typechain-types';
import { commitJSubmitAttempt, jurisdictionName } from '../../fixtures/jurisdiction/j-submit-durability-fixture';

test('runtime j-submit side-effect logs use structured logging', () => {
  const source = readFileSync(join(process.cwd(), 'core/runtime/j-submit/j-submit.ts'), 'utf8');

  expect(source).toContain("const jSubmitLog = createStructuredLogger('runtime.jsubmit');");
  expect(source).toContain("jSubmitLog.debug('outbox.submit_start'");
  expect(source).toContain("jSubmitLog.debug('tx.submit_start'");
  expect(source).toContain("jSubmitLog.debug('tx.submit_ok'");
  expect(source).toContain("jSubmitLog.error('tx.submit_failed'");
  expect(source).toContain("jSubmitLog.warn('sealed_batch.non_local_skipped'");
  expect(source).not.toContain('console.');
  expect(source).not.toContain('[J-SUBMIT]');
  expect(source).not.toContain('[SIDE-EFFECT]');
});

const payer = new ethers.Wallet(`0x${'21'.repeat(32)}`);

test('S3-2: unknown eth_sendRawTransaction RPC errors stay transient instead of quarantining signed batch', async () => {
  const fixture = await commitJSubmitAttempt();
  const batch = fixture.jOutbox[0]?.jTxs[0];
  if (batch?.type !== 'batch' || !batch.data.runtimeSubmitAttempt) throw new Error('TEST_FIXTURE_INVALID');
  const raw = (await payer.signTransaction({
    type: 2,
    chainId: 31_337,
    nonce: 7,
    to: `0x${'22'.repeat(20)}`,
    data: '0x',
    value: 0n,
    gasLimit: 21_000n,
    maxFeePerGas: 2n,
    maxPriorityFeePerGas: 1n,
  })).toLowerCase();
  batch.data.runtimeSubmitAttempt.rawTransaction = raw;
  batch.data.runtimeSubmitAttempt.evmFeeLimits = initialEvmFeeLimits(raw);
  const provider = new ethers.JsonRpcProvider('http://127.0.0.1:9', 31_337, { staticNetwork: true });
  const rpcError = provider.getRpcError(
    { method: 'eth_sendRawTransaction', params: [raw], id: 1, jsonrpc: '2.0' },
    { id: 1, error: { code: -32_000, message: 'txpool is full' } },
  );
  provider.destroy();
  const fakeProvider = {
    getFeeData: async () => ({ maxFeePerGas: 2n, maxPriorityFeePerGas: 1n }),
    getTransactionReceipt: async () => null,
    getTransaction: async () => null,
    broadcastTransaction: async () => { throw rpcError; },
  };
  fixture.env.state.jReplicas = new Map([[jurisdictionName, {
    name: jurisdictionName,
    chainId: 31_337,
    blockNumber: 0n,
    stateRoot: null,
    mempool: [],
    blockDelayMs: 0,
    lastBlockTimestamp: 0,
    position: { x: 0, y: 0, z: 0 },
  }]]);
  ensureRuntimeInfrastructure(fixture.env).liveJAdapters = new Map([[jurisdictionName, {
    mode: 'rpc',
    pollNow: async () => {},
    signer: payer,
    depository: Depository__factory.connect(`0x${'22'.repeat(20)}`, payer),
    entityRegistry: EntityRegistry__factory.connect(`0x${'23'.repeat(20)}`, payer),
    provider: fakeProvider,
    broadcastPreparedTransaction: (wire: string) =>
      broadcastPreparedRpcTransaction({ mode: 'rpc', chainId: 31_337 } as never, fakeProvider as never, wire),
  } as unknown as JAdapter]]);

  const queued: RuntimeTx[] = [];
  await submitRuntimeJOutbox(fixture.env, fixture.jOutbox, {
    enqueueRuntimeInputs: (_t: unknown, _i: unknown, runtimeTxs?: RuntimeTx[]) => queued.push(...(runtimeTxs ?? [])),
  } as never);
  expect(queued).toHaveLength(1);
  expect(queued[0]).toMatchObject({
    type: 'recordJSubmitResult',
    data: { outcome: 'transientFailure', adapterFailure: { category: 'transient' } },
  });
});

test('S3-3: failed entityRegistryActivateBoard maintenance tx logs without halting Runtime loop', async () => {
  const env = createEmptyEnv('s3-3');
  env.quietRuntimeLogs = true;
  env.state.jReplicas = new Map([['Testnet', {
    name: 'Testnet',
    chainId: 31_337,
    blockNumber: 0n,
    stateRoot: null,
    mempool: [],
    blockDelayMs: 0,
    lastBlockTimestamp: 0,
    position: { x: 0, y: 0, z: 0 },
  }]]);
  ensureRuntimeInfrastructure(env).liveJAdapters = new Map([['Testnet', {
    mode: 'rpc',
    pollNow: async () => {},
    submitTx: async () => makeJAdapterFailureResult(new Error('board activation staticCall failed: execution reverted')),
  } as unknown as JAdapter]]);
  const activate: JTx = {
    type: 'entityRegistryActivateBoard',
    entityId: `0x${'22'.repeat(32)}`,
    data: { targetEntityId: `0x${'33'.repeat(32)}`, signerId: `0x${'44'.repeat(20)}` },
    timestamp: 1,
  };
  await expect(submitRuntimeJOutbox(env, [{ jurisdictionName: 'Testnet', jTxs: [activate] }], {
    enqueueRuntimeInputs: () => { throw new Error('maintenance should not queue retries'); },
  } as never)).resolves.toBeUndefined();
});
