/**
 * The packed Chrome extension on a real stand: the same wallet in the panel and in a tab, payments that arrive while no
 * window of it is open, and the same balance after a restart of Chrome.
 */
import { XLN_EXTENSION_ORIGIN } from '../../core/support/site-origin';
import { badge, buildForStand, contexts, expectBalance, followHiddenPage, openWallet, refused, runsWallet, startChrome } from './extension';
import { expect, flowStep, test, type Page } from './test';
import { BOOT_TIMEOUT, LOCAL_PASSWORD, completeWalletSetup, openSection, waitForWalletBoot, pressTestWallet } from './wallet-ui';

const SITE = process.env['UI_E2E_BASE_URL'];
const pictures = 'tests/test-results';

async function createTestWallet(page: Page): Promise<void> {
  await pressTestWallet(page, 30_000);
  await completeWalletSetup(page);
  await waitForWalletBoot(page);
}

async function getTestMoney(page: Page): Promise<void> {
  await expect(page.getByTestId('home-faucet')).toBeEnabled({ timeout: 60_000 });
  await page.getByTestId('home-faucet').click();
  await expect(page.getByTestId('test-money-status')).toHaveText('100 USDC received', { timeout: 60_000 });
}

/** The link of a page of this stand, whichever address the wallet puts before the invoice. */
async function paymentLink(page: Page, amount: string): Promise<string> {
  await page.getByTestId('home-receive').click();
  await page.getByTestId('receive-amount').fill(amount);
  const button = page.getByTestId('receive-copy-link');
  await expect(button).toBeEnabled({ timeout: 30_000 });
  const href = await button.getAttribute('data-href');
  if (!href) throw new Error('PAYMENT_LINK_MISSING');
  await page.getByTestId('nav-home').locator('visible=true').first().click();
  return href;
}

/** One attempt. An older notice is dismissed first, because its receipt would pass for the one of this payment. */
async function tryToPay(page: Page, link: string, amount: string): Promise<boolean> {
  const notice = page.getByTestId('payment-notification');
  const refusal = page.locator('.toast-danger');
  for (const button of [notice.getByRole('button', { name: 'Dismiss payment notification' }), refusal.getByRole('button', { name: 'Dismiss notification' })])
    while (await button.first().isVisible()) await button.first().click();
  await page.getByTestId('home-pay').click();
  await page.getByTestId('pay-to').fill(link);
  await expect(page.getByTestId('pay-submit')).toBeEnabled({ timeout: 30_000 });
  await page.getByTestId('pay-submit').click();
  await expect(notice.or(refusal).first()).toBeVisible({ timeout: 60_000 });
  const paid = await notice.isVisible();
  if (paid) {
    await page.getByTestId('receipt-open').click();
    await expect(page.getByTestId('receipt-kicker')).toHaveText('Paid');
    await expect(page.getByTestId('receipt-amount')).toHaveText(`${amount}.00 USDC`);
    await page.getByTestId('sheet-close').click();
  }
  await page.getByTestId('nav-home').locator('visible=true').first().click();
  return paid;
}

const pay = async (page: Page, link: string, amount: string): Promise<void> => expect(await tryToPay(page, link, amount)).toBe(true);

/** The hidden page starts some seconds after the last window closes. Until then a payment is refused and costs nothing. */
async function payClosedWallet(page: Page, link: string, amount: string): Promise<void> {
  const from = Date.now();
  await expect.poll(() => tryToPay(page, link, amount), { timeout: 60_000 }).toBe(true);
  console.log(`The closed wallet took ${amount} USDC after ${Math.round((Date.now() - from) / 1000)} s.`);
}

test('the extension pays, receives while it is closed and keeps its balance after a restart', { tag: '@functional' }, async ({ page: peer }) => {
  test.setTimeout(900_000);
  if (!SITE) throw new Error('EXTENSION_STAND_REQUIRED');
  const built = buildForStand(SITE);
  let chrome = await startChrome(built.profile, built.folder);
  const hidden: string[] = [];
  try {
    await followHiddenPage(chrome, hidden);
    await flowStep('Another person opens a wallet on the site and gets test money.');
    await peer.goto('/');
    await createTestWallet(peer);
    await getTestMoney(peer);

    await flowStep('Open the panel of the extension: it is light.');
    const panel = await openWallet(chrome, XLN_EXTENSION_ORIGIN, true);
    await expect(panel.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect(panel.locator('[data-testid="gate-stack"][data-state="online"]')).toBeAttached({ timeout: 30_000 });
    await panel.screenshot({ path: `${pictures}/ext-panel-start-light.png` });

    await flowStep('Create a wallet with an Account, and get test money.');
    await createTestWallet(panel);
    await getTestMoney(panel);
    await expectBalance(panel, 100);
    await panel.screenshot({ path: `${pictures}/ext-panel-light.png` });

    await flowStep('Pay the other person by their link.');
    await pay(panel, await paymentLink(peer, '10'), '10');
    const paid = Number(((await panel.getByTestId('token-net-USDC').textContent()) ?? '').replace(/[^0-9.]/g, ''));
    expect(paid).toBeLessThanOrEqual(90);
    expect(paid).toBeGreaterThan(89);
    const [first, second, third] = [await paymentLink(panel, '5'), await paymentLink(panel, '7'), await paymentLink(panel, '3')];

    await flowStep('A reload of an inner page stays in the wallet.');
    await panel.getByTestId('home-pay').click();
    await panel.reload();
    await expect(panel.getByTestId('pay-to')).toBeVisible({ timeout: BOOT_TIMEOUT });

    await flowStep('Close the panel. The other person pays, and the icon counts the payment.');
    await panel.close();
    await expect.poll(() => contexts(chrome)).toEqual(['BACKGROUND', 'OFFSCREEN_DOCUMENT']);
    await expect.poll(() => runsWallet(chrome), { timeout: 60_000 }).toBe(true);
    await payClosedWallet(peer, first, '5');
    await expect.poll(() => badge(chrome), { timeout: 60_000 }).toBe('1');

    await flowStep('Open the wallet in a full tab: the money is there, and the count is gone.');
    const tab = await openWallet(chrome, XLN_EXTENSION_ORIGIN);
    await waitForWalletBoot(tab);
    await expectBalance(tab, paid + 5);
    await expect.poll(() => badge(chrome)).toBe('');
    await tab.screenshot({ path: `${pictures}/ext-tab-light.png` });

    await flowStep('Settings name the version, the commit, the checksum and the mode.');
    await openSection(tab, 'settings');
    await expect(tab.getByTestId('extension-version')).toBeVisible();
    await expect(tab.getByTestId('extension-mode')).toContainText('Developer mode');
    await expect(tab.getByTestId('extension-background')).toContainText('When Chrome is closed, nothing arrives');
    await tab.getByTestId('extension-mode').scrollIntoViewIfNeeded();
    await tab.screenshot({ path: `${pictures}/ext-settings-light.png` });
    await tab.goto(`${XLN_EXTENSION_ORIGIN}/ui/settings#appearance`);
    await tab.getByRole('button', { name: 'Dark', exact: true }).click({ timeout: BOOT_TIMEOUT });
    await tab.getByTestId('nav-home').locator('visible=true').first().click();
    await expectBalance(tab, paid + 5);
    await tab.screenshot({ path: `${pictures}/ext-tab-dark.png` });

    await flowStep('A second window takes the wallet over. It never runs twice.');
    const other = await openWallet(chrome, XLN_EXTENSION_ORIGIN, true);
    await waitForWalletBoot(other);
    await expectBalance(other, paid + 5);
    await expect(tab.getByTestId('gate-taken-over')).toBeVisible({ timeout: 30_000 });
    await other.screenshot({ path: `${pictures}/ext-panel-dark.png` });

    await flowStep('Restart Chrome and open no window. The other person pays again.');
    await chrome.close();
    chrome = await startChrome(built.profile, built.folder);
    await followHiddenPage(chrome, hidden);
    await expect.poll(() => runsWallet(chrome), { timeout: 60_000 }).toBe(true);
    await payClosedWallet(peer, second, '7');
    await expect.poll(() => badge(chrome), { timeout: 120_000 }).toBe('1');

    await flowStep('Open the wallet: the balance is right.');
    const reopened = await openWallet(chrome, XLN_EXTENSION_ORIGIN);
    await waitForWalletBoot(reopened);
    await expectBalance(reopened, paid + 12);

    await flowStep('Set a password and close the wallet: it still receives, because it was unlocked in this start of Chrome.');
    await openSection(reopened, 'settings');
    await reopened.getByRole('button', { name: 'Set a local password' }).click();
    await reopened.getByLabel('Password', { exact: true }).fill(LOCAL_PASSWORD);
    await reopened.getByRole('button', { name: 'Save and open', exact: true }).click();
    // The password is saved after some work, and a window closed before that leaves the wallet without one.
    await expect(reopened.getByTestId('settings-lock-screen')).toBeVisible({ timeout: 30_000 });
    await expect(reopened.getByTestId('extension-mode')).toBeVisible();
    await reopened.close();
    await expect.poll(() => runsWallet(chrome), { timeout: 60_000 }).toBe(true);
    await payClosedWallet(peer, third, '3');
    await expect.poll(() => badge(chrome), { timeout: 60_000 }).toBe('1');

    await flowStep('A new window auto-resumes by default; Lock screen requires the password; Sign out stops background receiving.');
    const reopenedWithPassword = await openWallet(chrome, XLN_EXTENSION_ORIGIN);
    await waitForWalletBoot(reopenedWithPassword);
    await expectBalance(reopenedWithPassword, paid + 15);
    await openSection(reopenedWithPassword, 'settings');
    await reopenedWithPassword.getByTestId('settings-lock-screen').click();
    await expect(reopenedWithPassword.getByTestId('screen-lock')).toBeVisible({ timeout: 15_000 });
    await reopenedWithPassword.getByTestId('screen-lock-password').fill(LOCAL_PASSWORD);
    await reopenedWithPassword.getByTestId('screen-lock-unlock').click();
    await expect(reopenedWithPassword.getByTestId('screen-lock')).toBeHidden({ timeout: 15_000 });
    await openSection(reopenedWithPassword, 'settings');
    await reopenedWithPassword.getByTestId('settings-lock').click();
    await expect(reopenedWithPassword.getByRole('button', { name: 'Continue', exact: true })).toBeVisible({ timeout: 30_000 });
    await reopenedWithPassword.close();
    // The hidden page looks every two seconds and would have opened the wallet by now.
    await new Promise(resolve => setTimeout(resolve, 12_000));
    expect(await runsWallet(chrome)).toBe(false);
    expect(refused).toEqual([]);
  } finally {
    await test.info().attach('hidden page console', { body: hidden.join('\n'), contentType: 'text/plain' });
    if (hidden.length) console.log('HIDDEN PAGE\n' + hidden.slice(-15).join('\n').slice(0, 4_000));
    await chrome.close();
    built.remove();
  }
});
