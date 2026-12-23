import { expect, flowStep, type Page } from './test';

export async function fundRegistration(page: Page) {
  await flowStep('Get gas for the registration.');
  await page.getByTestId('nav-manage').locator('visible=true').first().click();
  await page.getByTestId('manage-assets').click();
  await page.getByTestId('faucet-gas').click();
  await expect.poll(async () => {
    const text = await page.getByTestId('external-wallet').innerText();
    return Number(text.match(/([0-9.]+) ETH/)?.[1] ?? 0);
  }, { timeout: 15_000 }).toBeGreaterThan(0);
}

export async function openOwnership(page: Page) {
  await page.getByTestId('nav-manage').locator('visible=true').first().click();
  await page.getByTestId('manage-ownership').click();
}

export async function registeredId(page: Page) {
  const result = page.getByTestId('formation-result');
  await expect(result).toHaveAttribute('data-entity-id', /^0x0{55}[0-9a-f]{9}$/i, { timeout: 15_000 });
  await expect(result).toContainText('Save a new encrypted wallet backup');
  const id = await result.getAttribute('data-entity-id');
  if (!id) throw new Error('COMPANY_ID_MISSING');
  return id;
}
