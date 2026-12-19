import { strict as assert } from 'node:assert';
import { expect } from '@playwright/test';
import type { Page } from 'playwright';
import { safeStringify } from '../../../../core/protocol/serialization';
import { requireTargetBacking } from '../../../../jurisdictions/scripts/usdc-cross-j-preflight/execution/flow/preflight';
import { Depository__factory } from '../../../../jurisdictions/typechain-types';
import type { R2CStatus } from '../../../src/journey/terms';
import { timeout, type Wallet } from '../../metamask-browser';
import type { observeRpc } from '../../rpc-observer';
import { readHost, type Stand } from './recovery/status';

type Source = { entityId: string; counterpartyId: string };

export async function reloadCertifiedPosition(
  wallet: Wallet,
  page: Page,
  stand: Stand,
  source: Source,
  position: R2CStatus,
) {
  await page.reload();
  assert(position.receipt);
  await expect(page.getByTestId('run-id')).toHaveText(stand.runId, { timeout });
  await expect(page.getByTestId('r2c-hash')).toHaveText(position.receipt.hash, { timeout });
  await expect(page.getByTestId('r2c-status')).toHaveText('certified', { timeout });
  const restored = await readHost<R2CStatus>(wallet, stand, 'r2c/status', source);
  assert.equal(restored.runId, stand.runId);
  assert.equal(restored.status, 'certified');
  assert.equal(restored.collateral, position.collateral);
  assert.deepEqual(restored.receipt, position.receipt);
  const cross = await readHost<{ status: string }>(wallet, stand, 'cross-j/status', { entityId: stand.entityId });
  assert.equal(cross.status, 'notSubmitted');
  return position.receipt.hash;
}

// Spending Hub reserves to provoke a refusal would consume the first Hub Entity nonce reserved for cover.
async function checkBacking(stand: Stand, payout: bigint) {
  const provider = stand.targetProvider;
  const chain = {
    depository: stand.targetDepositoryAddress,
    token: stand.targetTokenAddress,
    hubEntity: stand.targetHub.entityId,
    userEntity: stand.evidence.targetEntityId,
  };
  const providers = { current: provider, historical: provider };
  const depos = Depository__factory.connect(chain.depository, provider);
  assert.equal(payout, 899_801n);
  const state = await requireTargetBacking(chain, providers, payout);
  assert.equal(state.reserve, 5_000_000n);
  assert.equal(state.backing, 5_000_000n);
  assert.equal(await depos.entityNonces(chain.hubEntity, { blockTag: state.block.number }), 0n);
  await assert.rejects(requireTargetBacking(chain, providers, 5_000_001n), {
    message: 'USDC_EXECUTION_TARGET_BACKING_INSUFFICIENT:reserve=5000000:backing=5000000:need=5000001',
  });
  return { depos, state };
}

export async function verifySepoliaBacking(
  wallet: Wallet,
  page: Page,
  stand: Stand,
  source: Source,
  position: R2CStatus,
  ingress: ReturnType<typeof observeRpc>,
  payout: bigint,
) {
  assert.equal(ingress.rawTransactions.length, 3);
  assert.equal(stand.targetUpstream.rawTransactions.length, 0);
  const { depos, state } = await checkBacking(stand, payout);
  const r2cHash = await reloadCertifiedPosition(wallet, page, stand, source, position);
  const hubEntityNonce = await depos.entityNonces(stand.targetHub.entityId);
  assert.equal(hubEntityNonce, 0n);
  assert.equal(ingress.rawTransactions.length, 3);
  assert.equal(stand.targetUpstream.rawTransactions.length, 0);
  console.log(
    'CROSS_J_BACKING_LIMITS',
    safeStringify({
      runId: stand.runId,
      r2cHash,
      block: state.block,
      targetReserve: String(state.reserve),
      targetBacking: String(state.backing),
      hubEntityNonce: String(hubEntityNonce),
      payout: String(payout),
      refused: '5000001',
      newWires: 0,
      reloaded: true,
    }),
  );
}
