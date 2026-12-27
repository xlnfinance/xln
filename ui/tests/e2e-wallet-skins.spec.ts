import { expect, flowStep, test, type Locator, type Page } from './test';
import { openSvelteWallet } from './svelte-wallet';
import { completeWalletSetup, openSection, toggleTutorial, pressTestWallet, openMore } from './wallet-ui';

const svelte = process.env['XLN_LOCAL_PROD_SMOKE_WALLET_UI'] === 'svelte';
// Check the actual destination in each shell independently of the skin registry.
const screens = {
  swap: ['swap-screen', 'swap-ticket-amount'],
  receive: ['receive-amount', 'receive-invoice-amount'],
  pay: ['pay-to', 'payment-amount-input'],
  manage: ['manage-position', 'configure-tab-extend-credit'],
  lend: ['lend-side-lend', 'lending-panel'],
  move: ['move-amount', 'move-workspace-accounts'],
} as const;
const actions = Object.keys(screens);
const skin = { version: 1, name: 'Forest', layout: svelte ? 'rows' : 'tiles', accent: 'lagoon', actions };
const grid = (page: Page) => page.locator('.xln-flow-grid[aria-label="Wallet actions"]');
const dialog = (page: Page) => page.getByRole('dialog', { name: 'Wallet skins' });
const nav = (page: Page, item: string) => page.getByTestId(`nav-${item}`).locator('visible=true').first();
// A phone keeps Settings under More.
const openSettings = (page: Page) => (svelte ? nav(page, 'settings').click() : openSection(page, 'settings'));
const installed = (page: Page) => page.evaluate(() => localStorage.getItem('xln-wallet-skin'));

async function checkOrder(items: Locator) {
  await expect(items).toHaveCount(actions.length);
  expect(await items.evaluateAll(nodes => nodes.map(n => n.getAttribute('data-flow')))).toEqual(actions);
}

async function install(page: Page) {
  await flowStep('Open the skin editor.');
  await page.getByTestId('wallet-skins').click();
  const editor = dialog(page);
  await page.setViewportSize({ width: 360, height: 760 });
  await expect(editor).toBeVisible();
  expect(await editor.evaluate(e => e.scrollWidth <= e.clientWidth)).toBe(true);
  await editor.getByRole('textbox', { name: 'Skin name' }).fill('Morning');
  await expect(editor.getByTestId('skin-source')).toHaveValue(/Morning/);
  const rows = editor.getByRole('button', { name: 'rows', exact: true });
  await flowStep('Try another layout and order without saving.');
  await rows.click();
  await expect(rows).toBeFocused();
  const preview = editor.getByTestId('skin-preview');
  await expect(preview).toHaveAttribute('data-layout', 'rows');
  await editor.getByRole('button', { name: 'tiles', exact: true }).click();
  await preview.locator('[data-flow="pay"]').click();
  await preview.locator('[data-flow="receive"]').click();
  await expect(preview.locator('button').first()).toHaveAttribute('data-flow', 'receive');
  await expect(editor.getByTestId('skin-json')).toBeInViewport({ ratio: 1 });
  await editor.screenshot({ path: test.info().outputPath('phone.png'), animations: 'disabled' });
  await page.keyboard.press('Escape');
  expect(await installed(page)).toBeNull();
  await flowStep('Paste a skin that asks for more than a look: it is refused.');
  await page.getByTestId('wallet-skins').click();
  await editor.getByTestId('skin-json').click();
  const source = editor.getByTestId('skin-source');
  const apply = editor.getByTestId('skin-install');
  await source.fill(JSON.stringify({ ...skin, route: '/pay?amount=50' }));
  await expect(editor.getByTestId('skin-error')).toBeVisible();
  await expect(apply).toBeDisabled();
  expect(await installed(page)).toBeNull();
  await flowStep('Paste a valid skin, download it and load the file.');
  await source.fill(JSON.stringify(skin));
  await checkOrder(editor.getByTestId('skin-preview').locator('[data-flow]'));
  expect(await installed(page)).toBeNull();
  await expect(apply).toBeInViewport({ ratio: 1 });
  await editor.screenshot({ path: test.info().outputPath('skin-editor.png'), animations: 'disabled' });
  const link = await editor.getByRole('link', { name: /Submit on GitHub/ }).getAttribute('href');
  const draft = new URL(link ?? '');
  expect(draft.origin + draft.pathname).toBe('https://github.com/xlnfinance/xln/issues/new');
  expect(draft.searchParams.get('body')).toContain(JSON.stringify(skin, null, 2));
  const download = page.waitForEvent('download');
  await editor.getByRole('button', { name: 'Download JSON' }).click();
  const file = await (await download).path();
  await source.fill('{}');
  await expect(apply).toBeDisabled();
  await editor.locator('input[type="file"]').setInputFiles(file);
  await expect(apply).toBeEnabled();
  expect(JSON.parse(await source.inputValue())).toEqual(skin);
  expect(await installed(page)).toBeNull();
  await flowStep('Apply the skin.');
  await apply.click();
  await expect(editor).toBeHidden();
  expect(JSON.parse((await installed(page)) ?? 'null')).toEqual(skin);
}

async function checkDestinations(page: Page, shell: string) {
  const home = page.url();
  const buttons = grid(page).locator('button[data-flow]');
  await flowStep(`Check the order of the actions in ${shell}.`);
  await expect(grid(page)).toHaveAttribute('data-layout', skin.layout, { timeout: 20_000 });
  await expect(grid(page)).toHaveAttribute('data-accent', skin.accent);
  await checkOrder(buttons);
  if (shell === 'react' || shell === 'svelte') {
    if (svelte) await page.getByTestId('wallet-tutorial').click();
    else await toggleTutorial(page);
    await expect(page.getByTestId('tour')).toBeVisible();
    if (svelte) await page.getByTestId('tour-chapter').selectOption('pay');
    await expect(page.getByTestId(svelte ? 'account-workspace-tab-send' : 'home-pay')).toBeVisible();
    await expect(grid(page)).toHaveCount(0);
    await page.getByTestId(svelte ? 'tour-exit' : 'tour-later').click();
    await checkOrder(buttons);
    expect(JSON.parse((await installed(page)) ?? 'null')).toEqual(skin);
  }
  expect(await grid(page).evaluate(e => e.scrollWidth <= e.clientWidth)).toBe(true);
  await grid(page).screenshot({ path: test.info().outputPath(`${shell}-actions.png`), animations: 'disabled' });
  await flowStep(`Open every action in ${shell}.`);
  for (const [action, targets] of Object.entries(screens)) {
    const button = grid(page).locator(`button[data-flow="${action}"]`);
    await expect(button).toHaveAccessibleName(
      action === 'lend' ? 'Lending' : action[0]!.toUpperCase() + action.slice(1),
    );
    await button.click();
    if (svelte) await expect(button).toHaveAttribute('aria-pressed', 'true');
    else await expect(page).toHaveURL(new URL(action, home).href);
    await expect(page.getByTestId(targets[svelte ? 1 : 0])).toBeVisible();
    if (action === 'pay') {
      await expect(svelte ? page.locator('#payment-invoice-input') : page.getByTestId('pay-to')).toHaveValue('');
      await expect(page.getByTestId(svelte ? 'payment-amount-input' : 'pay-amount')).toHaveValue('');
      if (!svelte) await expect(page.getByTestId('pay-submit')).toBeDisabled();
    }
    if (!svelte) await page.goBack();
  }
}

test(
  `${svelte ? 'Svelte' : 'Overview, Compact and Desk'} wallet skins preserve host actions`,
  { tag: '@functional' },
  async ({ page }) => {
    test.setTimeout(60_000);
    const errors: string[] = [];
    await flowStep('Open the test wallet.');
    page.on('pageerror', error => errors.push(error.message));
    if (svelte) {
      await page.goto('/');
      const start = page.getByTestId('landing-open-react');
      await expect(start).toHaveAccessibleName('Open test wallet');
      await expect(start).toHaveAccessibleDescription(/demo without a password.*Get 100 test USDC/);
      await expect(page.getByRole('heading', { name: 'Your first payment' })).toBeVisible();
      await expect(page.locator('#testnet-start')).toContainText('Test funds have no real value');
      await openSvelteWallet(page);
    } else {
      await page.goto('/');
      await openMore(page);
      await expect(page.getByTestId('gate-learn')).toHaveAccessibleName('Open test wallet');
      await expect(page.getByTestId('gate-learn')).toHaveAccessibleDescription(/Random device key/);
      await pressTestWallet(page);
      await completeWalletSetup(page);
      await expect(page.getByTestId('home-total')).toBeVisible({ timeout: 30_000 });
      await openSettings(page);
      await page.getByTestId('settings-appearance-tab').click();
    }
    const desktop = page.viewportSize();
    await install(page);
    if (desktop) await page.setViewportSize(desktop);
    if (svelte) await page.reload();
    else await nav(page, 'home').click();
    await checkDestinations(page, svelte ? 'svelte' : 'react');
    if (!svelte) {
      await flowStep('Switch to Desk.');
      await openSettings(page);
      await page.getByTestId('settings-appearance-tab').click();
      await page.getByTestId('density-desk').click();
      await nav(page, 'home').click();
      await expect(page.getByTestId('desk')).toBeVisible();
      await checkDestinations(page, 'desk');
      await flowStep('Switch to Compact.');
      await openSettings(page);
      await page.getByTestId('settings-appearance-tab').click();
      await page.getByTestId('density-compact').click();
      await nav(page, 'home').click();
      await expect(page.getByTestId('compact-overview')).toBeVisible();
      await page.reload();
      await checkDestinations(page, 'ledger');
      await openSettings(page);
      await page.getByTestId('settings-appearance-tab').click();
    }
    await flowStep('Reset the skin.');
    await page.getByTestId('wallet-skins').click();
    await dialog(page).getByTestId('skin-reset').click();
    await expect(dialog(page)).toBeHidden();
    expect(await installed(page)).toBeNull();
    if (svelte) await expect(page.getByTestId('account-workspace-tab-send')).toBeVisible();
    else {
      await nav(page, 'home').click();
      await expect(
        page.getByRole('region', { name: 'Payment capacity' }).getByRole('link', { name: 'Receive' }),
      ).toBeVisible();
    }
    await expect(grid(page)).toHaveCount(0);
    await flowStep('Break the saved skin: the standard buttons stay.');
    // A broken saved preference must leave both the standard controls and Reset reachable.
    await page.evaluate(() => localStorage.setItem('xln-wallet-skin', '{"version":99}'));
    await page.reload();
    if (svelte) await expect(page.getByTestId('account-workspace-tab-send')).toBeVisible();
    else {
      await expect(
        page.getByRole('region', { name: 'Payment capacity' }).getByRole('link', { name: 'Receive' }),
      ).toBeVisible();
      await openSettings(page);
      await page.getByTestId('settings-appearance-tab').click();
    }
    await expect(grid(page)).toHaveCount(0);
    await flowStep('Reset the broken skin.');
    await page.getByTestId('wallet-skins').click();
    await dialog(page).getByTestId('skin-reset').click();
    expect(await installed(page)).toBeNull();
    expect(errors).toEqual([]);
  },
);

// A visible element can still be underneath the fixed navigation on a phone.
if (!svelte)
  test('funded phone keeps balances and tile actions above the tab bar', { tag: '@functional' }, async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 760 });
    await flowStep('Open the test wallet on a phone.');
    await page.goto('/');
    await pressTestWallet(page);
    await completeWalletSetup(page);
    await flowStep('Get 100 test USDC.');
    await page.getByTestId('home-faucet').click();
    await expect(page.getByTestId('test-money-status')).toHaveText('100 USDC received', { timeout: 15_000 });
    for (const preset of ['Default', 'Everyday', 'Guided']) {
      await flowStep(`Choose the ${preset} skin and check that nothing is under the tab bar.`);
      if (preset !== 'Default') {
        await openSettings(page);
        await page.getByTestId('settings-appearance-tab').click();
        await page.getByTestId('wallet-skins').click();
        await dialog(page).getByRole('button', { name: preset, exact: true }).click();
        await dialog(page).getByTestId('skin-install').click();
        await nav(page, 'home').click();
      }
      await expect(page.getByTestId('home-total')).toHaveText('$100.00');
      await page.evaluate(() => document.fonts.ready.then(() => window.scrollTo({ top: 0, behavior: 'instant' })));
      const bar = await page.locator('.tabbar').evaluate(el => el.getBoundingClientRect().top);
      const open = page.getByTestId('home-balance-open');
      const credit = page.getByTestId('home-credit');
      await expect(credit).toBeHidden();
      await open.click();
      for (const id of ['available', 'own-funds', 'credit']) {
        const field = page.getByTestId('home-' + id);
        await expect(field).toBeVisible();
        expect(await field.evaluate(el => el.getBoundingClientRect().bottom), preset + ' ' + id).toBeLessThanOrEqual(bar);
      }
      await open.click();
      await expect(credit).toBeHidden();
      const ids = ['total', 'balance-open'];
      if (preset !== 'Guided')
        ids.push('pay', 'receive', 'swap', 'move', 'lend', preset === 'Default' ? 'add-money' : 'manage');
      for (const id of ids) {
        const field = page.getByTestId('home-' + id);
        await expect(field).toBeVisible();
        const bottom = await field.evaluate(el => el.getBoundingClientRect().bottom);
        expect(bottom, preset + ' ' + id).toBeLessThanOrEqual(bar);
      }
      await page.screenshot({ path: test.info().outputPath('wallet-' + preset + '.png'), animations: 'disabled' });
      // A list has an intentional scroll. Both shortcuts must still accept a tap.
      for (const action of ['pay', 'swap'])
        await page.getByTestId('home-' + action).click({ trial: true, timeout: 4_000 });
    }
  });
