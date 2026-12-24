import { expect, test, type Page, type WebSocket } from './test';
import { completeWalletSetup } from './wallet-ui';

async function appearance(page: Page) {
  await page.locator('[data-testid="nav-settings"]:visible').click();
  await page.getByTestId('settings-appearance-tab').click();
}

async function compact(page: Page) {
  await appearance(page);
  await page.getByTestId('density-compact').click();
  await page.locator('[data-testid="nav-home"]:visible').click();
}

test('The Ledger bookmark opens a signed hub account and starts a payment', { tag: '@functional' }, async ({ page }) => {
  const liveRelays = new Set<WebSocket>();
  page.on('websocket', socket => {
    if (new URL(socket.url()).pathname !== '/relay') return;
    socket.once('framereceived', () => liveRelays.add(socket));
    socket.once('close', () => liveRelays.delete(socket));
  });

  await page.goto('/ui2/');
  await expect(page.getByRole('heading', { name: 'Open your wallet' })).toBeVisible();
  await page.getByRole('button', { name: 'Open test wallet' }).click();
  await completeWalletSetup(page);
  await compact(page);

  const capacity = page.getByRole('region', { name: 'Payment capacity' });
  await expect(capacity.getByText(/^\$[\d,]+\.\d{2}$/)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('region', { name: 'Transaction journal' })).toBeVisible();
  const funds = page.locator('details.ledger-faucet');
  const toggle = funds.getByText('Test funds', { exact: true });
  const faucet = funds.getByTestId('home-faucet');
  await toggle.click();
  await expect(faucet).toBeVisible();
  await expect(faucet).toBeEnabled({ timeout: 30_000 });
  await toggle.click();
  await expect(faucet).toBeHidden();

  await expect.poll(() => liveRelays.size, { message: 'The wallet must receive data on its live relay', timeout: 15_000 })
    .toBeGreaterThan(0);
  await page.getByRole('link', { name: 'Manage', exact: true }).click();
  const hub = page.getByTestId('manage-account-row').filter({ has: page.getByText('hub', { exact: true }) }).first();
  // A fresh demo's bilateral Account frame advances only after the hub answers.
  await expect(hub, 'The new demo and its hub must commit an opening Account frame')
    .toContainText(/· [1-9][\d,]* frames · open/, { timeout: 30_000 });

  await page.getByRole('link', { name: 'Home', exact: true }).click();
  await capacity.getByRole('button', { name: 'Pay', exact: true }).click();
  await expect(page).toHaveURL(/\/ui2\/pay$/);
  await expect(page.getByTestId('pay-to')).toBeEditable();

  await page.goto('/ui2/settings#networks');
  const networks = page.getByTestId('settings-networks');
  await expect(networks.locator('summary').first()).toBeFocused();
  const rows = networks.locator('details[data-chain-id]');
  await expect(rows.first()).toBeVisible();
  for (const row of await rows.all()) {
    await expect(row).toHaveJSProperty('open', true);
    await expect(row.getByText(/^RPC /)).toBeVisible();
  }
});

async function openDemoReceive(page: Page): Promise<string> {
  await page.goto('/ui2/');
  await page.getByRole('button', { name: 'Open test wallet' }).click();
  await completeWalletSetup(page);
  await compact(page);
  const capacity = page.getByRole('region', { name: 'Payment capacity' });
  await expect(capacity.getByRole('button', { name: 'Pay' })).toBeEnabled({ timeout: 30_000 });
  await capacity.getByRole('link', { name: 'Receive' }).click();
  const id = page.getByRole('button', { name: /^0x[0-9a-f]{64}$/i });
  await expect(id).toBeVisible();
  return (await id.innerText()).trim();
}

test('Overview and Compact share the same wallet across both URLs', { tag: '@functional' }, async ({ browser, page: sender, baseURL }) => {
  const recipientContext = await browser.newContext({ baseURL });
  try {
    const recipient = await recipientContext.newPage();
    const senderId = await openDemoReceive(sender);
    const recipientId = await openDemoReceive(recipient);
    expect(senderId).not.toBe(recipientId);

    await test.step('Sender chooses a skin with Swap first, then deliberately opens Pay', async () => {
      await appearance(sender);
      await sender.getByTestId('wallet-skins').click();
      await sender.getByRole('button', { name: 'Markets', exact: true }).click();
      await sender.getByTestId('skin-install').click();
      await sender.getByRole('link', { name: 'Home', exact: true }).click();
      const actions = sender.getByRole('group', { name: 'Wallet actions' });
      await expect(actions.getByRole('button').first()).toHaveAccessibleName('Swap');
      await actions.getByRole('button', { name: 'Pay' }).click();
      // The payer writes the payment before the credit line exists: the quote must follow the route.
      await sender.getByTestId('pay-to').fill(recipientId);
      await sender.getByTestId('pay-amount').fill('20');
    });

    // The payer's wallet commits the credit line before the recipient publishes the signed profile
    // that makes it routable. A slow recipient device keeps that order whatever the test host's load.
    const recipientCpu = await recipientContext.newCDPSession(recipient);
    await test.step('Recipient grants the sender 50 USDC of credit in React, on a slow device', async () => {
      await appearance(recipient);
      await recipient.getByTestId('density-comfort').click();
      await recipient.goto('/ui/');
      await expect(recipient).toHaveURL(/\/ui\/$/);
      await recipient.getByTestId('home-open-account').click();
      await recipient.getByTestId('open-account-target').fill(senderId);
      await recipient.getByTestId('open-account-credit').fill('50');
      await recipient.getByTestId('open-account-submit').click();
      await recipientCpu.send('Emulation.setCPUThrottlingRate', { rate: 6 });
    });

    await test.step('Sender pays 20 USDC with zero fee and receives a paid receipt', async () => {
      await expect(sender.getByRole('button', { name: 'First hop up to 50.00' })).toBeVisible({ timeout: 25_000 });
      const quote = sender.getByTestId('pay-quote');
      await expect(quote).toHaveAttribute('data-route-path', new RegExp('^' + senderId + ',' + recipientId + '$', 'i'), { timeout: 25_000 });
      await recipientCpu.send('Emulation.setCPUThrottlingRate', { rate: 1 });
      await expect(quote).toHaveAttribute('data-fee-amount', '0');
      await expect(quote).toHaveAttribute('data-sender-amount', '20000000');
      await sender.getByTestId('pay-submit').click();
      await sender.getByTestId('receipt-open').click();
      await expect(sender.getByTestId('receipt-kicker')).toHaveText('Paid', { timeout: 20_000 });
      await sender.getByTestId('receipt-done').click();
    });

    await test.step('Fresh documents show opposite signed amounts in the two journals', async () => {
      await Promise.all([sender.goto('/ui2/'), recipient.goto('/ui2/')]);
      await expect(sender.locator('.xln-flow-grid button').first()).toHaveAccessibleName('Swap');
      await expect(recipient.getByTestId('home-total')).toBeVisible();
      await expect(recipient.locator('.xln-flow-grid')).toHaveCount(0);
      const sent = sender.getByRole('region', { name: 'Transaction journal' });
      await sent.getByRole('button', { name: 'Sent', exact: true }).click();
      await expect(sent.getByText('−20.00 USDC', { exact: true })).toBeVisible({ timeout: 15_000 });
      const received = recipient.getByRole('region', { name: 'Transaction journal' });
      await received.getByRole('button', { name: 'Received', exact: true }).click();
      await expect(received.getByText('+20.00 USDC', { exact: true })).toBeVisible({ timeout: 15_000 });
    });
  } finally {
    await recipientContext.close();
  }
});
