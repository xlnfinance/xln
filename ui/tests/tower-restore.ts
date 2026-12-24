import { flowStep } from '../../tests/utils/flow/recorder.mts';
import { expect, type Page } from '@playwright/test';
import { LOCAL_PASSWORD } from './stack';

/** Returns the moment of the last typed word, where the promised time of a restore begins. */
export async function requestTowerRestore(page: Page, phrase: string, tower: string): Promise<number> {
  await flowStep('Enter the recovery phrase and ask the tower for the backup.');
  await expect(page.getByTestId('gate-stack')).toHaveAttribute('data-state', 'online');
  await page.getByRole('button', { name: /Restore a wallet/ }).click();
  await page.locator('textarea').fill(phrase);
  const typedAt = Date.now();
  await page.getByTestId('restore-from-tower').check();
  await page.getByTestId('restore-tower-url').fill(tower);
  await page.getByRole('button', { name: 'Restore wallet', exact: true }).click();
  return typedAt;
}

export async function saveTowerRestore(page: Page): Promise<void> {
  await flowStep('Set a password and open the restored wallet.');
  await page.getByLabel('Password', { exact: true }).fill(LOCAL_PASSWORD);
  await page.getByRole('button', { name: 'Save and open', exact: true }).click();
  await expect(page.locator('[data-testid="nav-home"]:visible, .gate-error').first()).toBeVisible({ timeout: 25_000 });
  await expect(page.locator('.gate-error')).toHaveCount(0);
}
