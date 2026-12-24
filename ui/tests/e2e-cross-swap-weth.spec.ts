/**
 * The first thing a new user tries: swap everything into WETH on one network, let the hub
 * lock collateral for it, then move that WETH to the other network and back at the price the book shows.
 * After that the two cases in which such an order does not open: the person's own limit, and a silent hub.
 */
import { expect, flowStep, test, type Page } from './test';
import type { RuntimeReplica } from '../../core/node/api/public/runtime-module';
import { fundFromHubUi } from './fund-from-hub';
import { hubProcess } from './hub-outage';
import { enterStack } from './stack';
import { expectDeliveryDrained, ticketAtBestLevel } from './swap-evidence';

type DebugWindow = Window & { __xln?: { env(): RuntimeReplica | null } };

/** Every Account of this wallet with what it still waits for, and every cross order it knows. */
const readWallet = (page: Page) => page.evaluate(() => {
  const env = (window as DebugWindow).__xln?.env();
  if (!env) throw new Error('Wallet diagnostics unavailable');
  return [...env.state.eReplicas.values()].map(({ entityId, state }) => ({
    entityId,
    messages: state.messages?.slice(-6),
    waiting: [...(state.crossJurisdictionAuthorizations?.values() ?? [])].map(route => route.orderId),
    orders: [...(state.crossJurisdictionSwaps?.values() ?? [])].map(route => ({ orderId: route.orderId, status: route.status })),
    accounts: [...state.accounts.values()].map(account => ({
      height: account.currentHeight,
      pending: account.pendingFrame?.accountTxs.map(tx => tx.type) ?? [],
      mempool: account.mempool.map(tx => tx.type),
      pulls: account.state.pulls?.size ?? 0,
      deltas: [...account.state.deltas].map(([tokenId, delta]) => ({
        tokenId, collateral: String(delta.collateral), ondelta: String(delta.ondelta), offdelta: String(delta.offdelta),
        holds: [String(delta.leftHold ?? 0n), String(delta.rightHold ?? 0n)],
      })),
    })),
  }));
});

const visible = (page: Page, id: string) => page.getByTestId(id).locator('visible=true').first();

/** A new wallet with one Entity per network. The setup form suggests another hub from run to run, so this names it. */
async function enterWithH1(page: Page) {
  const hub = await hubProcess(page, 'H1');
  const { entityId: here } = await enterStack(page, undefined, { hub: hub.entityId });
  await expect.poll(async () => (await readWallet(page)).length).toBe(2);
  const there = (await readWallet(page)).find(({ entityId }) => entityId !== here)!.entityId;
  return { hub, here, there };
}

/** Shows Home of the Entity on one network. */
async function openEntity(page: Page, entityId: string): Promise<void> {
  await visible(page, 'nav-home').click();
  await visible(page, 'entity-switcher-trigger').click();
  await page.locator(`[data-testid="entity-switcher-entity"][data-entity-id="${entityId}"]`).click();
  await expect(visible(page, 'entity-switcher-trigger')).toHaveAttribute('data-entity-id', entityId);
}

async function openSwap(page: Page): Promise<void> {
  await visible(page, 'nav-home').click();
  await page.getByTestId('home-swap').click();
}

/** The form that pays WETH on this network for WETH on the other one. */
async function openWethTicket(page: Page): Promise<void> {
  await openSwap(page);
  await page.getByRole('button', { name: 'Across networks', exact: true }).click();
  await page.getByTestId('swap-flip').waitFor();
  for (const field of ['swap-give', 'swap-want']) {
    const picker = page.locator('.field-row').filter({ has: page.getByTestId(field) }).getByRole('button');
    if ((await picker.innerText()).includes('WETH')) continue;
    await picker.click();
    await page.getByRole('option', { name: /^WETH/ }).click();
  }
}

/** Pays this much, or everything, at the price of the book. */
async function fillAtBookPrice(page: Page, amount?: string): Promise<void> {
  if (amount) await page.getByTestId('swap-give').fill(amount);
  else await page.getByRole('button', { name: /^Up to / }).click();
  await page.getByTestId('swap-use-cross-quote').click();
}

/** The form empties itself once the order is signed. */
async function sign(page: Page): Promise<void> {
  await page.getByTestId('swap-submit').click();
  await expect(page.getByTestId('swap-give')).toHaveValue('', { timeout: 15_000 });
}

/** The most the hub may owe this Entity in dollars. */
async function setDollarLimit(page: Page, entityId: string, dollars: number): Promise<void> {
  await openEntity(page, entityId);
  await page.getByTestId('account-row').first().click();
  await page.getByTestId('account-credit-limit').click();
  const form = page.getByTestId('account-credit-form');
  await form.getByLabel('Account limit in USD').fill(String(dollars));
  await form.getByRole('button', { name: 'Save limits' }).click();
  await expect(page.getByTestId('account-credit-usage')).toContainText(`/ $${dollars.toLocaleString('en-US')}`);
}

/** The hub locks collateral for a new balance, and its fee comes out of that balance. */
async function expectCollateral(page: Page, entityId: string): Promise<void> {
  await expect.poll(async () => (await readWallet(page)).find(entity => entity.entityId === entityId)
    ?.accounts[0]?.deltas.find(delta => delta.tokenId === 2)?.collateral, { timeout: 30_000 }).not.toBe('0');
  await expectDeliveryDrained(page, expect);
}

/** Both networks closed every order that this wallet signed, and the form lists none any more. */
async function expectSettled(page: Page, orders: number): Promise<void> {
  const settled = { waiting: 0, orders: Array(orders).fill('settled') };
  try {
    await expect.poll(async () => (await readWallet(page)).map(entity => ({
      waiting: entity.waiting.length, orders: entity.orders.map(order => order.status),
    })), { timeout: 20_000 }).toEqual([settled, settled]);
  } finally {
    console.log('CROSS_WETH_WALLET', JSON.stringify(await readWallet(page)));
  }
  await expect(page.getByTestId('cross-orders')).toHaveCount(0);
}

/** The same screen on a phone and on a desk. */
async function picture(page: Page, name: string): Promise<void> {
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 860 });
    await page.screenshot({ path: test.info().outputPath(`${name}-${width}.png`), fullPage: true });
  }
}

test.beforeEach(({ page }) => {
  page.on('console', message => {
    if (message.type() === 'error' || message.type() === 'warning') console.log(`BROWSER_${message.type()}: ${message.text().slice(0, 700)}`);
  });
});

test('all the USDC becomes WETH, and that WETH then moves to the other network and back', { tag: '@functional' }, async ({ page }) => {
  test.setTimeout(150_000);
  const { here, there } = await enterWithH1(page);
  for (let funded = 0; funded < 600; funded += 100) await fundFromHubUi(page, expect);
  await expectDeliveryDrained(page, expect);
  await flowStep('Swap all the USDC into WETH at the best price.');
  await openSwap(page);
  await expect(visible(page, 'orderbook')).toHaveAttribute('data-status', 'live', { timeout: 15_000 });
  await ticketAtBestLevel(page, 'ask');
  await sign(page);
  await expectCollateral(page, here);
  await flowStep('Choose the other network and take the price its book shows.');
  await openWethTicket(page);
  await fillAtBookPrice(page);
  await picture(page, 'ticket');
  await sign(page);
  await flowStep('Wait until both networks hold the result.');
  await expectSettled(page, 1);
  await expectCollateral(page, there);
  await flowStep('Turn the order round and move all of it back.');
  await page.getByTestId('swap-flip').click();
  await expect(page.getByTestId('swap-screen')).toHaveAttribute('data-source-jurisdiction', 'Tron');
  await fillAtBookPrice(page);
  await sign(page);
  await expectSettled(page, 2);
  await flowStep('Look at the WETH on the first network.');
  await openEntity(page, here);
  // 600 USDC buy about 0.24 WETH.
  await expect.poll(async () => Number(await visible(page, 'token-net-WETH').innerText())).toBeGreaterThan(0.23);
});

// Below 500 dollars no collateral is requested, so no fee changes the amounts of the next two tests.
test('an order above the own dollar limit stops at the form, and nothing is signed', { tag: '@functional' }, async ({ page }) => {
  test.setTimeout(90_000);
  const { here, there } = await enterWithH1(page);
  await fundFromHubUi(page, expect, '0.15', 'WETH');
  await flowStep('Let the hub owe at most 75 dollars on the other network.');
  await setDollarLimit(page, there, 75);
  await flowStep('Ask for 0.1 WETH there.');
  await openEntity(page, here);
  await openWethTicket(page);
  await fillAtBookPrice(page, '0.1');
  const reason = page.getByTestId('swap-disabled-reason');
  await expect(reason).toHaveText('H1 would owe you more than your limit of $75. Raise the limit or receive less.');
  await expect(page.getByTestId('swap-submit')).toBeDisabled();
  await picture(page, 'own-limit');
  await flowStep('Receive less.');
  await fillAtBookPrice(page, '0.02');
  await expect(reason).toHaveCount(0);
  await expect(page.getByTestId('swap-submit')).toBeEnabled();
  expect((await readWallet(page)).flatMap(entity => [...entity.waiting, ...entity.orders])).toEqual([]);
});

test('a signed order says what it waits for and keeps its money back until a silent hub answers', { tag: '@functional' }, async ({ page }) => {
  test.setTimeout(120_000);
  const { hub, there } = await enterWithH1(page);
  await fundFromHubUi(page, expect, '0.15', 'WETH');
  await expectDeliveryDrained(page, expect);
  await openWethTicket(page);
  await fillAtBookPrice(page, '0.1');
  await flowStep('Sign 0.1 WETH for the other network while the hub does not answer.');
  const row = page.getByTestId('cross-order-waiting');
  // The process stands still with its connections open, as a hub under load does.
  process.kill(hub.pid, 'SIGSTOP');
  try {
    await sign(page);
    await expect(row).toContainText('0.1 WETH on Testnet for ');
    await expect(row).toContainText(/Waiting for the hub\. Nothing is locked\. It can open until \w+ \d+, \d\d:\d\d\./);
    await flowStep('Try to pay with the same WETH again.');
    await expect(page.getByRole('button', { name: 'Up to 0.05 with H1' })).toBeVisible();
    await page.getByTestId('swap-give').fill('0.1');
    await page.getByTestId('swap-want').fill('0.09');
    await expect(page.getByTestId('swap-disabled-reason'))
      .toHaveText('Your waiting orders need 0.10 WETH of this balance. You can pay up to 0.05 WETH.');
    await expect(page.getByTestId('swap-submit')).toBeDisabled();
    await picture(page, 'waiting');
    await flowStep('Set a limit that is too low for the order on the other network.');
    await setDollarLimit(page, there, 75);
    await openSwap(page);
    await expect(row).toContainText('H1 on Tron would owe you more than your limit of $75. Raise the limit. Nothing is locked.');
    await picture(page, 'waiting-reason');
    await flowStep('Raise the limit again.');
    await setDollarLimit(page, there, 50_000);
    await openSwap(page);
    await expect(row).toContainText('Waiting for the hub. Nothing is locked.');
    for (const { waiting, orders, accounts } of await readWallet(page)) {
      expect({ waiting: waiting.length, orders, pulls: accounts.map(account => account.pulls) })
        .toEqual({ waiting: 1, orders: [], pulls: [0] });
    }
  } finally {
    process.kill(hub.pid, 'SIGCONT');
  }
  await flowStep('The hub answers, and both networks hold the result.');
  await expectSettled(page, 1);
});
