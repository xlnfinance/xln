/**
 * The way of a new person through the wallet: registration, test money, a payment, swaps on one network and
 * between two, reload. It uses only what this person sees and clicks, because the same file walks through the
 * local stand and through the hosted test network. Only the hosted market is as old as its network: a swap
 * that a fresh stand completes can wait there for ever.
 *
 * Another address: UI_E2E_BASE_URL with the address of the wallet and PW_SKIP_WEBSERVER=1.
 */
import { expect, test, type Page } from './test';
import { completeWalletSetup } from './wallet-ui';

type Asset = 'USDC' | 'WETH';
/** `refused` breaks as soon as the page shows a refusal, so no step waits for something that cannot come. */
type Wallet = Readonly<{ page: Page; refused: Promise<never> }>;

/** Shorter than the limit of the hourly runner, so that even a slow walk ends in a step with a name. */
const WALK_MS = 8 * 60_000;
/** Not refusals: the wallet repeats a failed reading of chain balances by itself, and a missing network fee blocks nothing. */
const REFUSAL = '[role="alert"]:not([data-testid="asset-snapshot-status"], [data-testid="gas-warning"])';
/** What a person would read out on the phone: the refusal, what still waits, where they are. */
const WORDS = [
  REFUSAL, '[data-testid="cross-orders"]', '[data-testid="gate-stack"], [data-testid="gate-busy"]', '[role="status"]', 'h1, h2',
];
/** For answers of a hub or a chain. The limit of the step still ends several such waits together. */
const patient = expect.configure({ timeout: 40_000 });

const visible = (page: Page, id: string) => page.getByTestId(id).locator('visible=true').first();
const upTo = (page: Page) => page.getByRole('button', { name: /^Up to / });
/** The wallet stands open. How long that may take is the limit of the step. */
const opened = (page: Page) => visible(page, 'nav-home').waitFor({ timeout: 0 });
/** The hub has signed the new Account. This wakes the button up, and before it nobody can pay this wallet. */
const hubAnswered = (page: Page) => page.getByTestId('home-faucet').click({ trial: true, timeout: 0 });

const watch = (page: Page): Wallet => ({
  page,
  refused: page.locator(REFUSAL).locator('visible=true').first().waitFor({ timeout: 0 })
    .then(() => { throw new Error('The wallet refused.'); }),
});

/** The words on the screen now. A page that cannot be read says so, because that is a finding too. */
async function words({ page }: Wallet): Promise<string> {
  try {
    const texts = await Promise.race([
      Promise.all(WORDS.map(part => page.locator(part).locator('visible=true').allInnerTexts())),
      page.waitForTimeout(5_000).then(() => [['The page does not answer.']]),
    ]);
    return [...new Set(texts.flat().map(text => text.replace(/\s+/g, ' ').trim()).filter(Boolean))].join(' · ');
  } catch (error) {
    return `The page cannot be read: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** The form of a new person. A friend who only gets paid opens no Account on the other networks. */
async function register(page: Page, name: string, homeOnly = false): Promise<void> {
  await page.goto('./');
  await page.getByTestId('gate-learn').click();
  const form = page.getByTestId('wallet-setup');
  await form.getByTestId('setup-name').fill(name);
  if (homeOnly) for (const network of (await form.getByTestId('setup-network').all()).slice(1)) await network.uncheck();
  await expect(form.getByTestId('setup-auto-collateral')).toBeChecked();
  await form.getByTestId('create-backup').uncheck();
  await completeWalletSetup(page);
  await opened(page);
}

/** The wallet has one Entity per network: the open one and the first of the others. */
async function readNetworks(page: Page): Promise<{ here: string; there: string }> {
  const trigger = visible(page, 'entity-switcher-trigger');
  await trigger.click();
  const read = async (selected: boolean): Promise<string> => {
    const id = await page.locator(`[data-testid="entity-switcher-entity"][aria-selected="${selected}"]`).first().getAttribute('data-entity-id');
    if (!id) throw new Error('The wallet lists a network without an Entity.');
    return id;
  };
  const networks = { here: await read(true), there: await read(false) };
  await trigger.click();
  return networks;
}

/** Shows Home of the wallet on one network. */
async function openNetwork(page: Page, entityId: string): Promise<void> {
  await visible(page, 'nav-home').click();
  const trigger = visible(page, 'entity-switcher-trigger');
  await trigger.click();
  await page.locator(`[data-testid="entity-switcher-entity"][data-entity-id="${entityId}"]`).click();
  await expect(trigger).toHaveAttribute('data-entity-id', entityId);
}

/** What Home shows of one asset. An asset without a row counts as zero once Home lists the others. */
async function balance(page: Page, asset: Asset): Promise<number> {
  const amount = visible(page, `token-net-${asset}`);
  await amount.or(visible(page, 'home-show-zero')).first().waitFor();
  if (!(await amount.isVisible())) return 0;
  // Three dots stand here until the network has named the asset.
  await expect(amount).toHaveText(/\d/, { timeout: 20_000 });
  return Number((await amount.innerText()).replaceAll(',', ''));
}

async function chooseAsset(page: Page, field: 'swap-give' | 'swap-want', asset: Asset): Promise<void> {
  const picker = page.locator('.field-row').filter({ has: page.getByTestId(field) }).getByRole('button');
  await picker.filter({ hasText: /USDC|WETH/ }).waitFor();
  if ((await picker.innerText()).includes(asset)) return;
  await picker.click();
  await page.getByRole('option', { name: new RegExp(`^${asset}`) }).click();
}

/** Swaps an asset for the same asset on another network at the price of the book. Without an amount: all of it. */
async function swapAcross(page: Page, from: string, to: string, asset: Asset, amount?: string): Promise<void> {
  await openNetwork(page, to);
  const before = await balance(page, asset);
  await openNetwork(page, from);
  await page.getByTestId('home-swap').click();
  await page.getByRole('button', { name: 'Across networks', exact: true }).click();
  await page.locator('.kv').filter({ hasText: 'Your other account' }).locator('select').selectOption(to);
  await chooseAsset(page, 'swap-give', asset);
  await chooseAsset(page, 'swap-want', asset);
  if (amount) await page.getByTestId('swap-give').fill(amount);
  else await upTo(page).click();
  await page.getByTestId('swap-use-cross-quote').click();
  await expect(page.getByTestId('swap-want')).not.toHaveValue('');
  const promised = Number(await page.getByTestId('swap-want').inputValue());
  const spendable = (await upTo(page).textContent()) ?? '';
  await page.getByTestId('swap-submit').click();
  // A signed order keeps its part of the balance back at once. From then on an empty list means that it is done.
  await patient(upTo(page)).not.toHaveText(spendable);
  await patient(page.getByTestId('cross-orders')).toHaveCount(0);
  await openNetwork(page, to);
  // The price may move by a step between the estimate and the signature.
  await patient.poll(() => balance(page, asset)).toBeGreaterThanOrEqual(before + promised * 0.99);
}

test('a new person registers, pays, swaps on one network and between two, and keeps the balances after a reload', { tag: '@functional' }, async ({ page, browser, baseURL }) => {
  test.setTimeout(WALK_MS);
  const wallets = [watch(page)];
  /** One thing that the person does. Its error names what was expected and then the words on the screen. */
  const step = async <T>(title: string, seconds: number, body: () => Promise<T>): Promise<T> => {
    try {
      return await test.step(title, () => Promise.race([body(), ...wallets.map(wallet => wallet.refused)]), { timeout: seconds * 1_000 });
    } catch (error) {
      if (error instanceof Error) {
        const screen = (await Promise.all(wallets.map(words))).join(' | ').slice(0, 600);
        const [first, ...rest] = error.message.split('\n');
        error.message = [first, `On the screen: ${screen}`, ...rest].join('\n');
      }
      throw error;
    }
  };

  const { here, there } = await step('Open the wallet and create a new one, without a backup tower.', 120, async () => {
    await register(page, 'Test walk');
    return readNetworks(page);
  });

  await step('Get 100 test USDC.', 90, async () => {
    await hubAnswered(page);
    await page.getByTestId('home-faucet').click();
    await patient(page.getByTestId('test-money-status')).toHaveText('100 USDC received');
    await patient.poll(() => balance(page, 'USDC')).toBe(100);
  });

  const context = await browser.newContext({ baseURL });
  const friend = await context.newPage();
  wallets.push(watch(friend));
  const request = await step('A friend creates a wallet and asks for 1 USDC.', 120, async () => {
    await register(friend, 'Test walk friend', true);
    await hubAnswered(friend);
    await friend.getByTestId('home-receive').click();
    await friend.getByTestId('receive-amount').fill('1');
    const link = friend.getByTestId('receive-copy-link');
    await patient(link).toBeEnabled();
    return (await link.getAttribute('data-href')) ?? '';
  });
  await step('Pay the friend 1 USDC by this link.', 90, async () => {
    await page.getByTestId('home-pay').click();
    await page.getByTestId('pay-to').fill(request);
    await patient(page.getByTestId('pay-amount')).toHaveValue('1');
    await patient(page.getByTestId('pay-submit')).toBeEnabled();
    await page.getByTestId('pay-submit').click();
    await patient(friend.getByTestId('receive-paid')).toContainText('Paid 1.00 USDC');
    await patient.poll(() => balance(page, 'USDC')).toBeLessThanOrEqual(99);
  });
  // Off the list first: a closed page can no longer be watched.
  wallets.pop();
  await context.close();

  await step('Swap 20 USDC to WETH on this network.', 60, async () => {
    await page.getByTestId('home-swap').click();
    await page.getByTestId('swap-give').fill('20');
    const promised = Number.parseFloat(await page.getByTestId('swap-min-net-receive').innerText());
    await page.getByTestId('swap-submit').click();
    await patient(page.getByTestId('swap-give')).toHaveValue('');
    await visible(page, 'nav-home').click();
    await patient.poll(() => balance(page, 'WETH')).toBeGreaterThanOrEqual(promised * 0.99);
    await page.getByTestId('home-swap').click();
    await patient(upTo(page)).toBeEnabled();
    await expect(page.getByTestId('swap-offer-cancel')).toHaveCount(0);
  });

  await step('Swap 10 USDC to USDC on the other network.', 90, () => swapAcross(page, here, there, 'USDC', '10'));
  await step('Swap all the WETH to WETH on the other network.', 90, () => swapAcross(page, here, there, 'WETH'));
  await step('Swap all that WETH back.', 90, () => swapAcross(page, there, here, 'WETH'));

  await step('Reload the page and find the same balances.', 90, async () => {
    const readAll = async (): Promise<number[]> => {
      const amounts: number[] = [];
      for (const network of [here, there]) {
        await openNetwork(page, network);
        for (const asset of ['USDC', 'WETH'] as const) amounts.push(await balance(page, asset));
      }
      return amounts;
    };
    const before = await readAll();
    await page.reload();
    await opened(page);
    await patient.poll(readAll).toEqual(before);
  });
});
