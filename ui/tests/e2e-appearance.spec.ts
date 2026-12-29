import { expect, flowStep, test } from './test';
import { completeWalletSetup, openSection, pressTestWallet } from './wallet-ui';

test('Liquid Glass persists between screens and respects reduced transparency', { tag: '@functional' }, async ({ page }) => {
  const session = await page.context().newCDPSession(page);
  const transparency = (value: 'reduce' | 'no-preference') => session.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-transparency', value }],
  });
  await transparency('no-preference');
  await page.setViewportSize({ width: 390, height: 844 });
  await flowStep('Open the test wallet on a phone.');
  await page.goto('/');
  await pressTestWallet(page);
  await completeWalletSetup(page);
  await expect(page.getByTestId('home-total')).toBeVisible({ timeout: 20_000 });
  await flowStep('Open the Appearance settings.');
  await openSection(page, 'settings');
  await page.getByTestId('settings-appearance-tab').click();
  await expect(page).toHaveURL(/settings#appearance$/);
  await expect(page.getByTestId('density-comfort')).toHaveAttribute('aria-pressed', 'true');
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
  // The sample is a row of a card, and the card is the glass.
  const sample = page.locator('.card').filter({ has: page.getByTestId('design-sample') }).last();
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
  await openSection(page, 'settings');
  await page.getByTestId('settings-appearance-tab').click();
  await expect(slider).toHaveValue('50');
  await expect(page.getByTestId('design-accent-hex')).toBeVisible();
  await expect(page.getByTestId('design-numbers-sans')).toHaveClass(/active/);
  await flowStep('Ask the system for less transparency: the glass turns off.');
  await transparency('reduce');
  await expect(slider).toBeDisabled();
  await expect(sample).toHaveCSS('backdrop-filter', 'none');
  await page.getByTestId('jurisdiction-banner').click();
  await expect(page.getByTestId('web-security-banner')).toBeVisible();
  await page.keyboard.press('Escape');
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
  await pressTestWallet(page);
  await completeWalletSetup(page);
  const actions = page.getByRole('group', { name: 'Wallet actions' }).getByRole('button');
  await expect(actions.first()).toHaveAccessibleName('Swap', { timeout: 30_000 });
  const home = page.locator('[data-testid="nav-home"]:visible');
  for (const mode of ['Dark', 'Light']) {
    await flowStep(`Switch to ${mode} mode and check the monochrome look.`);
    await openSection(page, 'settings');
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

test('Network View keeps saved display choices when the defaults change', { tag: '@functional' }, async ({ page }) => {
  await flowStep('Open a public recording with saved viewing preferences.');
  await page.goto('./graph3d?recording=ahb');
  const view = page.getByTestId('network-view');
  await expect(view).toHaveClass(/is-dark/);
  const saved = { theme: 'light', reserves: 'stick', bars: 'spread', detail: 'frames', owners: true, turning: false };
  await page.evaluate(settings => localStorage.setItem('xln-network-view-v1', JSON.stringify(settings)), saved);
  await page.reload();
  await expect(view).toHaveClass(/is-light/);
  await page.getByTestId('network-settings').click();
  const choices = page.getByTestId('network-choices');
  for (const name of ['Column', 'At each side', /^Frames,/]) {
    await expect(choices.getByRole('button', { name, exact: true })).toHaveAttribute('aria-pressed', 'true');
  }
  await flowStep('Choose a different reserve shape and reopen the same recording.');
  await choices.getByRole('button', { name: 'Ingots' }).click();
  await page.reload();
  await expect(view).toHaveClass(/is-light/);
  await page.getByTestId('network-settings').click();
  await expect(choices.getByRole('button', { name: 'Ingots' })).toHaveAttribute('aria-pressed', 'true');
  const stored = await page.evaluate(() => localStorage.getItem('xln-network-view-v1'));
  expect(JSON.parse(stored ?? 'null')).toEqual({ ...saved, reserves: 'ingots' });
});

test('Network View settings scroll to the last control on a landscape phone', { tag: '@functional' }, async ({ page }) => {
  await flowStep('Open viewing preferences on a short screen.');
  await page.setViewportSize({ width: 844, height: 390 });
  await page.goto('./graph3d?recording=ahb');
  await page.getByTestId('network-settings').click();
  const choices = page.getByTestId('network-choices');
  await expect(choices).toBeInViewport({ ratio: 0.99 });
  await flowStep('Scroll to Slow turn and start rotating the view.');
  const turn = choices.getByRole('group', { name: 'Slow turn' }).getByRole('button', { name: 'On', exact: true });
  await turn.click();
  await expect(turn).toBeInViewport({ ratio: 0.99 });
  await expect(turn).toHaveAttribute('aria-pressed', 'true');
});
