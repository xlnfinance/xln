import { expect, flowStep, test, type Page } from './test';
import { enterStack, readWalletCheckpoint } from './stack';
import { fundThroughAssets, openMove, readRoutes } from './move-wallet';
import { readWalletIdentity } from './wallet-ui';

const banner = (page: Page) => page.getByTestId('jurisdiction-banner');
const rows = (page: Page) => page.getByTestId('network-option');

/** A second Entity can have a hub of its own. Compare the actual Accounts, even when both totals are zero. */
async function expectLocalHome(page: Page, owner: string) {
  await expect(page.getByTestId('home-open-account')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('home-entity-id')).toHaveText(owner);
  await expect(async () => {
    const { entityId, accounts } = await readWalletCheckpoint(page);
    expect(entityId).toBe(owner);
    const local = accounts.map(({ leftEntity, rightEntity }) => {
      const pair = [leftEntity.toLowerCase(), rightEntity.toLowerCase()];
      expect(pair).toContain(owner);
      return pair.find(id => id !== owner);
    });
    const visible = await page.getByTestId('account-row').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-counterparty-id')));
    expect(visible.sort()).toEqual(local.sort());
  }).toPass({ timeout: 10_000 });
  await expect(page.getByTestId('home-network-accounts')).toHaveCount(0);
  await expect(page.getByTestId('network-account-row')).toHaveCount(0);
  await expect(page.getByTestId('home-jurisdiction-chips')).toHaveCount(0);
}

async function chooseNetwork(page: Page, name: string): Promise<void> {
  await flowStep(`Choose ${name} in the list of networks.`);
  await banner(page).click();
  await rows(page).and(page.locator(`[data-value="${name}"]`)).click();
  await expect(banner(page)).toHaveAttribute('data-value', name, { timeout: 45_000 });
}

test('choosing a network shows the wallet there and leaves money, a form and the batch where they were', { tag: '@functional' }, async ({ page }, info) => {
  test.setTimeout(150_000);
  // The other networks have no wallet yet: the first press in the list opens it.
  const home = await enterStack(page, undefined, { firstNetworkOnly: true });
  const first = (await banner(page).getAttribute('data-value'))!;
  await expectLocalHome(page, home.entityId);
  const faucet = page.getByTestId('home-faucet');
  await expect(faucet).toBeEnabled({ timeout: 20_000 });
  await expect(faucet).toHaveClass(/\btest-money-action\b/);
  await expect(faucet).not.toHaveClass(/\bprimary\b/);
  await expect(page.getByText(/over your credit line\. No real value/i)).toHaveCount(0);

  await flowStep('Read the two balance explanations with the mouse and keyboard.');
  const tip = page.getByRole('tooltip');
  await page.getByTestId('holdings-reserve').locator('h2 button').hover();
  await expect(tip).toContainText('XLN Depository contract');
  await page.keyboard.press('Escape');
  await expect(tip).toHaveCount(0);
  await page.getByTestId('holdings-onchain').locator('h2 button').press('Enter');
  await expect(tip).toContainText('at your wallet address');
  await page.keyboard.press('Escape');
  await expect(tip).toHaveCount(0);

  await fundThroughAssets(page, 'reserve', expect);
  await openMove(page, 'reserve', 'external');
  await page.getByTestId('move-amount').fill('10');
  await page.getByTestId('move-external-recipient').fill('0x00000000000000000000000000000000000a11ce');
  await page.getByTestId('move-draft').click();
  await page.getByTestId('withdraw-confirm').click();
  await expect.poll(async () => (await readRoutes(page)).batch.draftOperations).toBe(1);

  await flowStep('Fill in half a payment.');
  await page.getByTestId('nav-home').locator('visible=true').first().click();
  await page.getByTestId('home-pay').click();
  await page.getByTestId('pay-to').fill('nobody-yet');
  await page.getByTestId('pay-amount').fill('12.34');

  await banner(page).click();
  await expect(rows(page).first()).toBeVisible();
  await page.screenshot({ path: info.outputPath('networks.png'), animations: 'disabled' });
  const open = rows(page).and(page.locator(':not([aria-disabled])'));
  const names = await open.evaluateAll(found => found.map(row => (row as HTMLElement).dataset['value']!));
  const other = names.find(name => name !== first)!;
  await expect(rows(page).and(page.locator(`[data-value="${other}"]`))).toContainText('No wallet here yet');
  // A network that does not run yet is named and cannot be pressed.
  const closed = rows(page).and(page.locator('[aria-disabled]'));
  if (await closed.count()) {
    await expect(closed.first()).toContainText('Not open yet');
    await closed.first().click({ force: true });
    await expect(banner(page)).toHaveAttribute('data-value', first);
  }
  await page.getByTestId('jurisdiction-stack').click();
  await expect(page.getByTestId('jurisdiction-chain')).toHaveText(/^\d+$/);
  await expect(page.getByTestId('web-security-banner')).toBeVisible();
  await page.keyboard.press('Escape');

  await chooseNetwork(page, other);
  const there = await readWalletIdentity(page);
  expect(there.entityId).not.toBe(home.entityId);
  await expect(page.getByTestId('home-total')).toHaveText('$0.00', { timeout: 20_000 });
  expect(await readRoutes(page)).toMatchObject({ reserve: '0', batch: { draftOperations: 0, sent: false } });
  await expectLocalHome(page, there.entityId);
  await expect(page.getByTestId('home-batch-open')).toHaveCount(0);
  await expect(page.getByTestId('holdings-reserve').getByTestId('token-row-USDC')).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('other-network.png'), animations: 'disabled' });
  await page.getByTestId('home-pay').click();
  await expect(page.getByTestId('pay-amount')).toHaveValue('');
  await expect(page.getByTestId('pay-to')).toHaveValue('');

  await chooseNetwork(page, first);
  await expect(page).toHaveURL(/\/pay$/);
  await expect(page.getByTestId('pay-amount')).toHaveValue('12.34');
  await expect(page.getByTestId('pay-to')).toHaveValue('nobody-yet');
  expect(await readRoutes(page)).toMatchObject({ reserve: '100000000', batch: { draftOperations: 1, sent: false } });

  await chooseNetwork(page, other);
  await flowStep('Reload the page.');
  await page.reload();
  await expect(banner(page)).toHaveAttribute('data-value', other, { timeout: 60_000 });
  expect((await readWalletIdentity(page)).entityId).toBe(there.entityId);
  await page.getByTestId('nav-home').locator('visible=true').first().click();
  await expectLocalHome(page, there.entityId);
  await expect(page.getByTestId('home-total')).toHaveText('$0.00');
  await chooseNetwork(page, first);
  await expectLocalHome(page, home.entityId);
  await expect(page.getByTestId('holdings-reserve').getByTestId('token-row-USDC')).toContainText('100.00 USDC');
  expect(await readRoutes(page)).toMatchObject({ reserve: '100000000', batch: { draftOperations: 1, sent: false } });
});

test('Jurisdictions shows the live gas price and opens a shared network for review without connecting it', { tag: '@functional' }, async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 960 });
  await enterStack(page, undefined, { firstNetworkOnly: true });
  await flowStep('Read the saved block, scan progress and gas price on the running EVM network.');
  await page.getByTestId('nav-jurisdictions').locator('visible=true').first().click();
  const view = page.getByTestId('jurisdictions-page');
  await expect(view).toBeVisible();
  const networks = view.getByTestId('jurisdiction-row');
  const evm = networks.filter({ hasText: /\d[\d.,]*\s*gwei/i }).first();
  await expect(evm).toBeVisible({ timeout: 30_000 });
  for (const label of ['Saved block', 'Last scan advance', 'Gas price']) await expect(evm).toContainText(label);
  const originalCount = await networks.count();

  await flowStep('Share the contract addresses and leave the local RPC out of the link.');
  await view.locator('summary').filter({ hasText: /^Add a network$/ }).click();
  const fields = {
    name: 'review-network',
    chainId: '845321',
    ticker: 'TST',
    blockTimeMs: '3000',
    deploymentBlock: '42',
    'contract-depository': '0x' + '11'.repeat(20),
    'contract-entityRegistry': '0x' + '22'.repeat(20),
    'contract-account': '0x' + '33'.repeat(20),
    'contract-clauseEvaluator': '0x' + '44'.repeat(20),
  };
  const input = (key: string) => view.getByTestId(`network-${key}`);
  for (const [key, value] of Object.entries(fields)) await input(key).fill(value);
  await input('rpc').fill('https://wallet-rpc.invalid/rpc');
  await view.getByTestId('network-copy-link').click();
  const shared = view.getByTestId('network-share-url');
  await expect(shared).toHaveValue(/#network=/);
  await expect(shared).not.toBeEditable();
  const link = new URL(await shared.inputValue());
  expect(link.origin).toBe(new URL(page.url()).origin);
  expect(link.pathname).toBe(new URL(page.url()).pathname);
  expect(link.href).not.toContain('wallet-rpc.invalid');
  expect(new URLSearchParams(link.hash.slice(1)).has('rpc')).toBe(false);

  await flowStep('Review the catalog issue draft without opening GitHub.');
  await view.getByTestId('network-propose').click();
  const proposal = view.getByRole('link', { name: 'Open draft on GitHub' });
  const href = await proposal.getAttribute('href');
  if (!href) throw new Error('Missing catalog draft');
  const issue = new URL(href);
  expect(issue.origin + issue.pathname).toBe('https://github.com/xlnfinance/xln/issues/new');
  expect(issue.searchParams.get('body')).toContain(fields['contract-depository']);
  expect(issue.href).not.toContain('wallet-rpc.invalid');

  await flowStep('Reload the wallet, then open the link and review the proposal before connecting.');
  await page.reload();
  await expect(view).toBeVisible({ timeout: 60_000 });
  await page.goto(link.href);
  await expect(input('name')).toBeVisible({ timeout: 60_000 });
  for (const [key, value] of Object.entries(fields)) await expect(input(key)).toHaveValue(value);
  await expect(input('rpc')).toHaveValue('');
  await expect(view.getByTestId('network-connect')).toBeVisible();
  await expect(networks).toHaveCount(originalCount);
  await expect(networks.filter({ hasText: fields.name })).toHaveCount(0);
});

test('Jurisdictions connects a second EVM network by invitation from another wallet', { tag: '@functional' }, async ({ page, browser, baseURL }) => {
  test.setTimeout(240_000);
  if (!baseURL || !['localhost', '127.0.0.1'].includes(new URL(baseURL).hostname))
    throw new Error('A local two-chain test stand is required');
  const catalog = await page.request.get('/api/jurisdictions');
  expect(catalog.ok()).toBe(true);
  const { jurisdictions, ephemeralTestnet } = await catalog.json() as {
    ephemeralTestnet: boolean;
    jurisdictions: Record<string, { name: string; chainId: number; rpc: string; contracts: { depository: string } }>;
  };
  expect(ephemeralTestnet).toBe(true);
  // The isolated stand names its second Anvil chain Tron. Both wallets use its same-origin RPC.
  const second = Object.values(jurisdictions).find(network => network.chainId === 31338);
  if (!second || second.rpc !== '/rpc2') throw new Error('Second local EVM network missing');
  expect(second.contracts.depository).toMatch(/^0x[0-9a-f]{40}$/i);
  const rpc = new URL(second.rpc, baseURL);
  const chain = (wallet: Page, id: number) =>
    wallet.getByTestId('jurisdiction-row').filter({ has: wallet.getByText(new RegExp(`^Chain ${id}\\b`)) });
  const openNetworks = async (wallet: Page) => {
    await wallet.getByTestId('nav-jurisdictions').locator('visible=true').first().click();
    await expect(chain(wallet, 31337)).toBeVisible();
  };

  await flowStep('Start the receiving wallet on the first network alone.');
  const recipient = await enterStack(page, undefined, { firstNetworkOnly: true });
  const homeName = await banner(page).getAttribute('data-value');
  if (!homeName) throw new Error('Missing primary network');
  await openNetworks(page);
  const imported = chain(page, second.chainId);
  await expect(imported).toHaveCount(0);

  const context = await browser.newContext({ baseURL });
  try {
    await flowStep('Invite the recipient from another wallet already connected to both networks.');
    const sender = await context.newPage();
    const owner = await enterStack(sender);
    expect(owner.runtimeId).not.toBe(recipient.runtimeId);
    await openNetworks(sender);
    const source = chain(sender, second.chainId);
    await source.getByText('Contracts and RPC', { exact: true }).click();
    await source.getByRole('button', { name: 'Invite or propose this network' }).click();
    await sender.getByTestId('network-name').fill('changed');
    await sender.getByText('Review network details', { exact: true }).click();
    await source.getByRole('button', { name: 'Invite or propose this network' }).click();
    await expect(sender.getByTestId('network-name')).toHaveValue('tron');
    await sender.getByTestId('network-rpc').fill('https://rpc.example.org');
    await sender.getByRole('button', { name: 'Dismiss', exact: true }).click();
    await sender.getByText('Add a network', { exact: true }).click();
    await expect(sender.getByTestId('network-name')).toHaveValue('');
    await expect(sender.getByTestId('network-rpc')).toHaveValue('');
    await source.getByRole('button', { name: 'Invite or propose this network' }).click();
    await sender.getByTestId('network-copy-link').click();
    const shared = sender.getByTestId('network-share-url');
    await expect(shared).toHaveValue(/#network=/);
    const link = new URL(await shared.inputValue());
    expect(link.origin).toBe(rpc.origin);
    expect(new URLSearchParams(link.hash.slice(1)).has('rpc')).toBe(false);

    await flowStep('Check the invitation against the stand and enter the second RPC by hand.');
    await page.bringToFront();
    await page.goto(link.href);
    await expect(page.getByTestId('network-chainId')).toHaveValue(String(second.chainId));
    const depository = new RegExp(second.contracts.depository, 'i');
    await expect(page.getByTestId('network-contract-depository')).toHaveValue(depository);
    const address = page.getByTestId('network-rpc');
    await expect(address).toHaveValue('');
    await address.fill(rpc.href);
    await expect(imported).toHaveCount(0);

    await flowStep('Reject a different deployment on the same chain and Depository.');
    const deployment = page.getByTestId('network-deploymentBlock');
    const block = await deployment.inputValue();
    await deployment.fill(String(Number(block) + 1));
    await page.getByTestId('network-connect').click();
    await expect(page.getByTestId('network-notice')).toContainText('do not match the catalog');
    await expect(imported).toHaveCount(0);
    await deployment.fill(block);
    const account = page.getByTestId('network-contract-account');
    const original = await account.inputValue();
    await account.fill(second.contracts.depository);
    await page.getByTestId('network-connect').click();
    await expect(page.getByTestId('network-notice')).toContainText('do not match the catalog');
    await account.fill(original);

    await flowStep('Keep the catalog name reserved for the matching deployment.');
    const depositoryField = page.getByTestId('network-contract-depository');
    await depositoryField.fill(original);
    await page.getByTestId('network-connect').click();
    await expect(page.getByTestId('network-notice')).toContainText('name belongs to another network');
    await expect(imported).toHaveCount(0);
    await depositoryField.fill(second.contracts.depository);

    await flowStep('Confirm the import and check the actual connected network and its Depository.');
    await page.getByTestId('network-connect').click();
    await expect(page.getByTestId('network-notice')).toContainText(' connected.', { timeout: 60_000 });
    await expect(imported).toHaveCount(1);
    await expect(imported).toContainText(rpc.href);
    await imported.getByText('Contracts and RPC', { exact: true }).click();
    await expect(imported.getByTitle(depository)).toBeVisible();
    await expect(chain(page, 31337)).toBeVisible();
    await expect(imported).toHaveAttribute('aria-label', second.name);
    expect((await readWalletIdentity(page)).entityId).toBe(recipient.entityId);

    await flowStep('Open the invited network through the catalog menu and return to the original wallet.');
    await chooseNetwork(page, second.name);
    const there = await readWalletIdentity(page);
    expect(there.runtimeId).toBe(recipient.runtimeId);
    expect(there.entityId).not.toBe(recipient.entityId);
    await chooseNetwork(page, homeName);
    expect((await readWalletIdentity(page)).entityId).toBe(recipient.entityId);
  } finally {
    await context.close();
  }
});
