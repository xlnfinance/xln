import { expect, test } from 'bun:test';
import { createEmptyBatch } from '../../../jurisdiction/machine/batch';
import { createEmptyEnv } from '../../../runtime';
import { hostedDepositAmount } from '../../../runtime/j-submit/evm/hosted-wallet-batch';
import { awaitsHostedEvmWire, isHostedEvmBatch } from '../../../runtime/j-submit/j-submit-state';
import type { JTx } from '../../../types/jurisdiction-runtime';

test('a hosted R2C waits for the wallet wire and retains hosted publication after commit', () => {
  const signerId = `0x${'11'.repeat(20)}`;
  const entityId = `0x${'22'.repeat(32)}`;
  const hub = `0x${'33'.repeat(32)}`;
  const env = createEmptyEnv(null);
  env.infrastructure = { ...env.infrastructure, hostedWalletSignerId: signerId };
  const batch = createEmptyBatch();
  const transfer = { tokenId: 1, receivingEntity: entityId, pairs: [{ entity: hub, amount: hostedDepositAmount }] };
  batch.reserveToCollateral.push(transfer);
  const tx: Extract<JTx, { type: 'batch' }> = {
    type: 'batch', entityId, timestamp: 0, data: { batch, batchSize: 1, signerId },
  };
  expect(awaitsHostedEvmWire(env, 'Source', tx)).toBe(true);
  expect(awaitsHostedEvmWire(env, 'Source', { ...tx, entityId: hub })).toBe(false);
  batch.reserveToCollateral.push(transfer);
  expect(awaitsHostedEvmWire(env, 'Source', tx)).toBe(false);
  batch.reserveToCollateral.pop();
  tx.data.runtimeSubmitAttempt = {
    attemptId: 'published-attempt', attemptNumber: 1, attemptedAt: 0, batchGeneration: 1, rawTransaction: '0x02',
  };
  expect(awaitsHostedEvmWire(env, 'Source', tx)).toBe(false);
  expect(isHostedEvmBatch(env, 'Source', tx)).toBe(true);
});
