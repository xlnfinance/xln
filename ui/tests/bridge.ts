import type { Locator, Page } from '@playwright/test';

export function localBridgeOrigin(): string {
  const port = Number(process.env['CUSTODY_PORT']);
  if (!process.env['XLN_LOCAL_PROD_SMOKE_WALLET_TESTS'] || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Bridge needs its private stand. From the repo root run XLN_LOCAL_PROD_SMOKE_WALLET_TESTS=e2e-bridge-login.spec.ts,e2e-bridge-shop.spec.ts bun run prod:smoke:local');
  }
  return 'http://127.0.0.1:' + port;
}

export async function scanBridgeQr(wallet: Page, qr: Locator) {
  await qr.evaluate((image: HTMLImageElement) => image.decode());
  const buffer = await qr.screenshot();
  await wallet.bringToFront();
  await wallet.getByTestId('pay-scan').click();
  await wallet.getByTestId('scan-upload').locator('input[type=file]').setInputFiles({ name: 'bridge.png', mimeType: 'image/png', buffer });
}
