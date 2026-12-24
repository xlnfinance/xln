import { flowStep } from '../../tests/utils/flow/recorder.mts';
import { expect, type Page } from '@playwright/test';
import { choose, LOCAL_PASSWORD } from './wallet-ui';

export async function chooseFile(restored: Page, phrase: string) {
  await flowStep('Enter the recovery phrase and choose to restore from a file.');
  await expect(restored.getByTestId('gate-stack')).toHaveAttribute('data-state', 'online');
  await restored.getByRole('button', { name: /Restore a wallet/ }).click();
  await restored.locator('textarea').fill(phrase);
  await restored.getByTestId('restore-from-tower').check();
  await choose(restored.getByTestId('restore-source'), 'file');
}

export async function completeRestore(restored: Page, path: string) {
  await flowStep('Restore from the backup file and set a password.');
  await restored.getByTestId('restore-file').setInputFiles(path);
  await restored.getByRole('button', { name: 'Restore wallet', exact: true }).click();
  await restored.getByLabel('Password', { exact: true }).fill(LOCAL_PASSWORD);
  await restored.getByRole('button', { name: 'Save and open', exact: true }).click();
  await expect(restored.locator('[data-testid="nav-home"]:visible, .gate-error').first()).toBeVisible({
    timeout: 25_000,
  });
  await expect(restored.locator('.gate-error')).toHaveCount(0);
}
