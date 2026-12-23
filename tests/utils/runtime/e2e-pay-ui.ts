import { flowStep } from '../flow/recorder.mts';
import { expect, type Page } from '@playwright/test';
import { ethers } from 'ethers';
import { getTokenInfo } from '../../../core/account/utils';

export type UiPaymentIntent = {
  recipientEntityId: string;
  amount: bigint;
  tokenId: number;
  routeEntityIds: string[];
};

type PreparedUiPayment = {
  fee: bigint;
};

export async function openPayWorkspace(page: Page): Promise<void> {
  await page.getByTestId('nav-home').locator('visible=true').first().click();
  await page.getByTestId('home-pay').click();
  await expect(page.getByTestId('pay-to')).toBeVisible();
}

export async function fillUiPaymentIntent(
  page: Page,
  recipientEntityId: string,
  amount: bigint,
  tokenId: number,
): Promise<void> {
  await page.getByTestId('pay-to').fill(recipientEntityId);
  const amountInput = page.getByTestId('pay-amount');
  await amountInput.locator('..').getByRole('button').click();
  await page.getByRole('option', { name: new RegExp(`^${getTokenInfo(tokenId).symbol}\\b`) }).click();
  await amountInput.fill(ethers.formatUnits(amount, getTokenInfo(tokenId).decimals));
}

async function activeEntityId(page: Page): Promise<string> {
  const id = await page.evaluate(() =>
    (window as Window & { __xln?: { store: { getState(): { activeEntityId: string | null } } } })
      .__xln?.store.getState().activeEntityId,
  );
  if (!id) throw new Error('CURRENT_WALLET_ENTITY_MISSING');
  return id.toLowerCase();
}

export async function chooseVisibleRoute(page: Page, routeEntityIds: string[]): Promise<bigint> {
  const quote = page.getByTestId('pay-quote');
  await expect(quote).toBeVisible();
  const self = await activeEntityId(page);
  const path = routeEntityIds.map(id => id.toLowerCase());
  const expected = (path[0] === self ? path : [self, ...path]).join(',');
  const routes = page.getByTestId('pay-route-options');
  const route = routeEntityIds.length
    ? routes.locator('button[data-route-path="' + expected + '"]')
    : routes.locator('button[data-route-path]');
  // With no explicit route, exactly one option must be available.
  await expect(route).toHaveCount(1);
  await expect(route).toBeVisible();
  if (routeEntityIds.length && (await route.getAttribute('aria-pressed')) !== 'true') await route.click();
  await expect(route).toHaveAttribute('aria-pressed', 'true');
  await expect(quote).toHaveAttribute('data-route-path', routeEntityIds.length ? expected : (await route.getAttribute('data-route-path'))!);
  await expect(quote).toHaveAttribute('data-fee-amount', /^[0-9]+$/);
  return BigInt((await quote.getAttribute('data-fee-amount'))!);
}

export async function prepareUiPayment(page: Page, intent: UiPaymentIntent): Promise<PreparedUiPayment> {
  await flowStep('Enter the recipient and the amount.');
  await openPayWorkspace(page);
  await fillUiPaymentIntent(page, intent.recipientEntityId, intent.amount, intent.tokenId);
  const fee = await chooseVisibleRoute(page, intent.routeEntityIds);
  const quote = page.getByTestId('pay-quote');
  await expect(quote).toHaveAttribute('data-recipient-amount', intent.amount.toString());
  await expect(quote).toHaveAttribute('data-sender-amount', (intent.amount + fee).toString());
  const modes = page.getByRole('group', { name: 'Delivery' });
  await expect(modes.getByRole('radio')).toHaveCount(4);
  await expect(modes.getByRole('radio', { name: /^Instant/ })).toBeChecked();
  for (const name of [/^Async/, /^Direct/, /^Trusted/]) {
    const radio = modes.getByRole('radio', { name });
    await expect(radio).toHaveCount(1);
    await expect(radio).not.toBeChecked();
  }
  await expect(page.getByTestId('pay-submit')).toBeVisible();
  return { fee };
}

export async function expectUiPaymentNoRoute(
  page: Page,
  intent: Omit<UiPaymentIntent, 'routeEntityIds'> & { senderEntityId: string },
): Promise<void> {
  await flowStep('Try to pay more than there is: no route is offered.');
  await openPayWorkspace(page);
  await fillUiPaymentIntent(page, intent.recipientEntityId, intent.amount, intent.tokenId);

  // Relay discovery returns a page, without the old gossip retry warning. Verify the actual refusal.
  await expect(page.getByTestId('pay-source-relay')).toHaveAttribute('aria-pressed', 'true');
  expect(await activeEntityId(page)).toBe(intent.senderEntityId.toLowerCase());
  const reason = 'No route can carry this amount right now, fees included. Try a smaller amount or top up.';
  await expect(page.getByText(reason, { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('pay-route-options').locator('button[data-route-path]')).toHaveCount(0);
  await expect(page.getByTestId('pay-quote')).toHaveCount(0);
  await expect(page.getByTestId('pay-submit')).toBeDisabled();
}

export async function submitUiPayment(
  page: Page,
  intent: UiPaymentIntent,
): Promise<PreparedUiPayment> {
  const prepared = await prepareUiPayment(page, intent);
  const sendPaymentBtn = page.getByTestId('pay-submit');
  await expect(sendPaymentBtn).toBeEnabled({ timeout: 10_000 });
  await sendPaymentBtn.click();
  await page.waitForTimeout(200);
  return prepared;
}
