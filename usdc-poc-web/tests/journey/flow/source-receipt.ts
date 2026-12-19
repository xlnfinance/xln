import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import type { Page } from 'playwright';
import { timeout } from '../../metamask-browser';
import type { Stand } from './recovery/status';

export async function waitSourceReceipt(
  page: Page,
  stand: Stand,
  action: string,
  afterSubmission?: () => Promise<void>,
) {
  const step = action === 'Approve 1 USDC' ? 'approval' : action === 'Deposit 1 USDC' ? 'deposit' : null;
  if (!step) return;
  const hashField = page.getByTestId(`${step}-hash`);
  await expect(hashField).toHaveText(/^0x[0-9a-f]{64}$/, { timeout });
  const hash = (await hashField.textContent())!;
  await afterSubmission?.();
  const receipt = await stand.provider.waitForTransaction(hash, 1, timeout);
  assert(receipt?.status === 1);
  console.log(
    'JOURNEY_SOURCE_RECEIPT',
    JSON.stringify({
      runId: stand.runId,
      step,
      hash,
      status: receipt.status,
      blockNumber: receipt.blockNumber,
      gasUsed: receipt.gasUsed.toString(),
      gasPriceWei: receipt.gasPrice.toString(),
    }),
  );
  return receipt;
}
