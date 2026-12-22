import { expect, type Page } from '@playwright/test';
import { LOCAL_PASSWORD } from './stack';

export async function requestTowerRestore(page: Page, phrase: string, tower: string): Promise<void> {
  await expect(page.getByTestId('gate-stack')).toHaveAttribute('data-state', 'online');
  await page.getByRole('button', { name: /Restore a wallet/ }).click();
  await page.locator('textarea').fill(phrase);
  await page.getByTestId('restore-from-tower').check();
  await page.getByTestId('restore-tower-url').fill(tower);
  await page.getByRole('button', { name: 'Restore wallet', exact: true }).click();
}

export async function saveTowerRestore(page: Page): Promise<void> {
  await page.getByLabel('Password', { exact: true }).fill(LOCAL_PASSWORD);
  await page.getByLabel('Confirm password', { exact: true }).fill(LOCAL_PASSWORD);
  await page.getByRole('button', { name: 'Save and open', exact: true }).click();
  await expect(page.locator('[data-testid="nav-home"]:visible, .gate-error').first()).toBeVisible({ timeout: 25_000 });
  await expect(page.locator('.gate-error')).toHaveCount(0);
}
