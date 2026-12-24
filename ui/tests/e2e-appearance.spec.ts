import { expect, flowStep, test } from './test';
import { completeWalletSetup } from './wallet-ui';

test('Liquid Glass persists between screens and respects reduced transparency', { tag: '@functional' }, async ({ page }) => {
  const session = await page.context().newCDPSession(page);
  const transparency = (value: 'reduce' | 'no-preference') => session.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-transparency', value }],
  });
  await transparency('no-preference');
  await page.setViewportSize({ width: 390, height: 844 });
  await flowStep('Open the test wallet on a phone.');
  await page.goto('/');
  await page.getByTestId('gate-learn').click();
  await completeWalletSetup(page);
  await expect(page.getByTestId('home-total')).toBeVisible({ timeout: 20_000 });
  const settings = page.locator('[data-testid="nav-settings"]:visible');
  await flowStep('Open the Appearance settings.');
  await settings.click();
  await page.getByTestId('settings-appearance-tab').click();
  await expect(page).toHaveURL(/settings#appearance$/);
  await expect(page.getByTestId('density-comfort')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('shell-switch-svelte')).toBeVisible();
  await expect(page.getByTestId('shell-switch-ledger')).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('appearance-mobile.png'), animations: 'disabled' });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await flowStep('Choose a custom color and plain numbers.');
  const custom = page.getByTestId('design-accent-custom');
  expect(await custom.evaluate(button => button.getBoundingClientRect().right <= innerWidth)).toBe(true);
  await custom.click();
  await expect(page.getByTestId('design-accent-hex')).toBeVisible();
  await page.getByTestId('design-numbers-sans').click();
  await page.screenshot({ path: test.info().outputPath('appearance-colors.png'), animations: 'disabled' });
  await flowStep('Move the Liquid Glass slider.');
  const slider = page.getByRole('slider', { name: 'Liquid Glass' });
  const sample = page.getByTestId('design-sample');
  await expect(slider).toBeEnabled();
  await expect(slider).toHaveValue('0');
  await expect(sample).toHaveCSS('backdrop-filter', 'none');
  await slider.press('End');
  await expect(slider).toHaveValue('100');
  await slider.press('Home');
  await expect(sample).toHaveCSS('backdrop-filter', 'none');
  await expect(slider).toHaveAttribute('aria-valuetext', 'Opaque');
  for (let i = 0; i < 5; i++) await slider.press('PageUp');
  await expect(sample).toHaveCSS('backdrop-filter', /blur\(14px\)/);
  await flowStep('Leave the settings and return: the choice is kept.');
  await page.locator('[data-testid="nav-home"]:visible').click();
  await settings.click();
  await page.getByTestId('settings-appearance-tab').click();
  await expect(slider).toHaveValue('50');
  await expect(page.getByTestId('design-accent-hex')).toBeVisible();
  await expect(page.getByTestId('design-numbers-sans')).toHaveClass(/active/);
  await flowStep('Ask the system for less transparency: the glass turns off.');
  await transparency('reduce');
  await expect(slider).toBeDisabled();
  await expect(sample).toHaveCSS('backdrop-filter', 'none');
  await expect(page.getByTestId('web-security-banner')).toBeVisible();
  await transparency('no-preference');
  await expect(slider).toBeEnabled();
  await expect(slider).toHaveValue('50');
});

test('Monochrome unifies a saved skin and keeps its shortcuts', { tag: '@functional' }, async ({ page }) => {
  const skin = JSON.stringify({
    version: 1, name: 'Iris', layout: 'tiles', accent: 'iris',
    actions: ['swap', 'move', 'lend', 'pay', 'receive', 'manage'],
  });
  await flowStep('Open the page with a saved skin.');
  await page.goto('/');
  await page.evaluate(value => {
    localStorage.setItem('xln-wallet-skin', value);
    localStorage.setItem('xln-ui-design', JSON.stringify({ accent: 'brass' }));
  }, skin);
  await page.reload();
  await flowStep('Open the test wallet.');
  await page.getByTestId('gate-learn').click();
  await completeWalletSetup(page);
  const actions = page.getByRole('group', { name: 'Wallet actions' }).getByRole('button');
  await expect(actions.first()).toHaveAccessibleName('Swap', { timeout: 30_000 });
  const home = page.locator('[data-testid="nav-home"]:visible');
  for (const mode of ['Dark', 'Light']) {
    await flowStep(`Switch to ${mode} mode and check the monochrome look.`);
    await page.locator('[data-testid="nav-settings"]:visible').click();
    await page.getByTestId('settings-appearance-tab').click();
    await page.getByRole('button', { name: mode, exact: true }).click();
    const mono = page.getByTestId('design-accent-mono');
    if (mode === 'Dark') {
      await expect(page.getByTestId('design-accent-brass')).toHaveAttribute('aria-pressed', 'true');
      await mono.click();
      await page.reload();
      await page.getByTestId('settings-appearance-tab').click();
    }
    await expect(mono).toHaveAttribute('aria-pressed', 'true');
    await home.click();
    await expect(actions.first()).toHaveAccessibleName('Swap');
    await expect(actions.nth(1)).toHaveCSS('border-top-width', '0px');
    await expect(actions.nth(1)).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    const display = await page.getByTestId('home-total').evaluate(el => getComputedStyle(el).color);
    await expect(actions.first()).toHaveCSS('background-color', display);
    expect(await page.evaluate(() => localStorage.getItem('xln-wallet-skin'))).toBe(skin);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(await page.evaluate(() => innerWidth));
  }
});
