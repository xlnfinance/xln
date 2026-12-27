import { chromium } from 'playwright';

// The native QR acceptance probe needs a fresh recipient. The ordinary wallet
// approval path is the only way to get one, including on the local test stack.
export async function localTestRecipient() {
  const origin = 'http://127.0.0.1:8087';
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(origin);
    await page.locator('#login-button').click();
    const link = page.locator('#wallet-link');
    await link.waitFor();
    const href = new URL((await link.getAttribute('href'))!);
    if (
      !['http://localhost:8080', 'http://localhost:5183'].includes(href.origin) ||
      !href.hash.startsWith('#xln-login?')
    ) {
      throw new Error('LOCAL_XLN_WALLET_REQUIRED');
    }
    const wallet = await context.newPage();
    await wallet.goto(href.href);
    await wallet.getByTestId('gate-advanced').locator('summary').click();
    await wallet.getByTestId('gate-learn').click();
    const site = wallet.getByTestId('xln-login-origin');
    await site.waitFor({ timeout: 90_000 });
    if ((await site.innerText()) !== origin) throw new Error('CUSTODY_QR_APPROVAL_MISMATCH');
    await wallet.getByTestId('xln-login-approve').click();
    const code = await wallet.getByTestId('xln-login-code').innerText();
    await page.locator('#login-code').fill(code);
    await page.locator('#login-confirm button').click();
    await page.locator('#logout-button').waitFor();
    await wallet.close();
    return {
      dashboard: () => context.request.get(origin + '/api/me'),
      close: () => browser.close(),
    };
  } catch (error) {
    await browser.close();
    throw error;
  }
}
