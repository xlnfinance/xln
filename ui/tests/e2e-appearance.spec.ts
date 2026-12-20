import { expect, test } from '@playwright/test';

test('Liquid Glass persists between screens and respects reduced transparency', { tag: '@functional' }, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByTestId('gate-learn').click();
  await expect(page.getByTestId('home-total')).toBeVisible({ timeout: 20_000 });
  const settings = page.locator('[data-testid="nav-settings"]:visible');
  await settings.click();
  await page.getByTestId('settings-appearance-tab').click();
  await expect(page).toHaveURL(/settings#appearance$/);
  await page.screenshot({ path: test.info().outputPath('appearance-mobile.png'), fullPage: true, animations: 'disabled' });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  const slider = page.getByRole('slider', { name: 'Liquid Glass' });
  const sample = page.getByTestId('design-sample');
  await expect(slider).toHaveValue('0');
  await expect(sample).toHaveCSS('backdrop-filter', 'none');
  await slider.press('End');
  await expect(slider).toHaveValue('100');
  await slider.press('Home');
  await expect(sample).toHaveCSS('backdrop-filter', 'none');
  await expect(slider).toHaveAttribute('aria-valuetext', 'Opaque');
  for (let i = 0; i < 5; i++) await slider.press('PageUp');
  await expect(sample).toHaveCSS('backdrop-filter', /blur\(14px\)/);
  await page.locator('[data-testid="nav-home"]:visible').click();
  await settings.click();
  await page.getByTestId('settings-appearance-tab').click();
  await expect(slider).toHaveValue('50');
  const session = await page.context().newCDPSession(page);
  const transparency = (value: string) => session.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-transparency', value }],
  });
  await transparency('reduce');
  await expect(slider).toBeDisabled();
  await expect(sample).toHaveCSS('backdrop-filter', 'none');
  await expect(page.getByTestId('web-security-banner')).toBeVisible();
  await transparency('no-preference');
  await expect(slider).toBeEnabled();
  await expect(slider).toHaveValue('50');
});
