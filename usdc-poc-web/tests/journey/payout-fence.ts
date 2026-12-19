import { strict as assert } from 'node:assert';
import { expect } from '@playwright/test';
import type { Page } from 'playwright';
import { safeStringify } from '../../../core/protocol/serialization';
import { api, timeout, type Wallet } from '../metamask-browser';
import { clickUntilIdle } from './flow';
import type { Status } from './payout';
import type { Stand } from './flow/recovery/status';

const spendErrors = {
  catchup: { status: 503, error: 'RUNTIME_COMMAND_NOT_READY:j-catchup' },
  unauthorized: { status: 409, error: 'HOSTED_JOURNEY_AUTHORIZATION_REQUIRED' },
  expired: { status: 409, error: 'HOSTED_JOURNEY_AUTHORITY_EXPIRED' },
};

export async function assertSpendingFenced(wallet: Wallet, page: Page, stand: Stand, reason: keyof typeof spendErrors) {
  await expect(page.getByRole('button', { name: /^(Prepare target withdrawal|Withdraw to MetaMask)$/ })).toHaveCount(0);
  const spend = await wallet.context.request.post(stand.origin + api + 'withdrawal/prepare', {
    headers: { origin: stand.origin },
    data: {},
  });
  const actual = { status: spend.status(), error: (await spend.json()).error };
  assert.deepEqual(actual, spendErrors[reason]);
  return actual;
}

export async function expirePayoutGrant(
  wallet: Wallet,
  page: Page,
  stand: Stand,
  readStatus: () => Promise<Status>,
  elapsedMs: () => number,
) {
  const before = await readStatus();
  const expiresAt = Date.now() + 15_000;
  await page.route(`**${api}journey/terms`, route => route.continue({ postData: { expiresAt } }), { times: 1 });
  assert(await clickUntilIdle(wallet, page, 'Review payout terms'));
  await expect(page.getByTestId('journey-terms').locator('time')).toHaveAttribute('datetime', new Date(expiresAt).toISOString());
  assert(await clickUntilIdle(wallet, page, 'Authorize payout'));
  const granted = await readStatus();
  assert.deepEqual(granted.authorization, { status: 'authorized', expiresAt });
  await expect(page.getByRole('button', { name: 'Prepare target withdrawal', exact: true })).toBeEnabled({ timeout });
  const firstSpendingEligibleMs = elapsedMs();
  await expect.poll(async () => (await readStatus()).authorization.status, { timeout }).toBe('expired');
  const expired = await readStatus();
  assert.equal(expired.runId, stand.runId);
  assert.equal(expired.savedStep, before.savedStep);
  assert.deepEqual(expired.receipts, before.receipts);
  assert.equal(expired.nextAction, 'authorize-payout');
  await expect(page.getByTestId('journey-action')).toHaveText('Review payout terms', { timeout });
  const denied = await assertSpendingFenced(wallet, page, stand, 'expired');
  console.log('PAYOUT_AUTHORITY_EXPIRED', safeStringify({
    runId: stand.runId, expiresAt, firstSpendingEligibleMs, expiryObservedMs: elapsedMs(),
    savedStep: expired.savedStep, receipts: expired.receipts, spendingDenied: denied,
  }));
}
