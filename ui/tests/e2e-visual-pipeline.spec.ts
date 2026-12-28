import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { expectAllInReach } from './in-reach';
import { completeWalletSetup, openSection, pressTestWallet } from './wallet-ui';

type ShotRecord = {
  id: string;
  file: string;
  title: string;
  route: string;
  theme: 'light' | 'dark';
  viewport: string;
  glassCount: number;
};

const FORBIDDEN_TEXT = [/EMBEDDED_ENV_MISSING/, /ACCOUNT_FROZEN:0x/i, /WALLET_LOCAL_STATE_MISSING/, /E_INTERNAL/, /\bNaN\b/];

async function setTheme(page: Page, theme: 'light' | 'dark'): Promise<void> {
  await page.evaluate(next => {
    localStorage.setItem('xln-ui-theme', next);
    document.documentElement.dataset['theme'] = next;
  }, theme);
  await page.waitForTimeout(160);
}

async function assertScreenAndCapture(
  page: Page,
  auditDir: string,
  shots: ShotRecord[],
  spec: {
    id: string;
    title: string;
    route: string;
    theme: 'light' | 'dark';
    viewport: { width: number; height: number };
    fullPage?: boolean;
  },
): Promise<void> {
  await page.setViewportSize(spec.viewport);
  await setTheme(page, spec.theme);
  await page.waitForTimeout(220);

  const diagnostics = await page.evaluate(() => {
    const bodyText = document.body.innerText || '';
    const overflow = document.documentElement.scrollWidth - window.innerWidth;
    const glassSelectors = [
      '.gate-sheet',
      '.rail',
      '.tabbar',
      '.hold-card',
      '.card',
      '.field',
      '.sheet',
      '.test-money',
    ];
    let glassCount = 0;
    for (const selector of glassSelectors) {
      for (const node of document.querySelectorAll(selector)) {
        const el = node as HTMLElement;
        const style = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        if (style.display === 'none' || style.visibility === 'hidden' || rect.width <= 0 || rect.height <= 0) continue;
        const filter = style.backdropFilter || style.getPropertyValue('-webkit-backdrop-filter') || '';
        if (filter.includes('blur(')) glassCount += 1;
      }
    }
    return { bodyText, overflow, glassCount };
  });

  for (const pattern of FORBIDDEN_TEXT) {
    expect(diagnostics.bodyText, `${spec.id}: forbidden text ${pattern}`).not.toMatch(pattern);
  }
  expect(diagnostics.overflow, `${spec.id}: horizontal overflow ${diagnostics.overflow}px`).toBeLessThanOrEqual(2);
  await expectAllInReach(page, spec.id);
  for (const role of ['button', 'link'] as const) {
    await expect(page.getByRole(role, { name: '', exact: true }),
      `${spec.id}: every exposed ${role} needs an accessible name`).toHaveCount(0);
  }

  const file = `${spec.id}.png`;
  await page.screenshot({ path: join(auditDir, file), fullPage: spec.fullPage ?? true });
  shots.push({
    id: spec.id,
    file,
    title: spec.title,
    route: spec.route,
    theme: spec.theme,
    viewport: `${spec.viewport.width}x${spec.viewport.height}`,
    glassCount: diagnostics.glassCount,
  });
}

function writeGallery(auditDir: string, shots: ShotRecord[], baseUrl: string): void {
  writeFileSync(join(auditDir, 'manifest.json'), JSON.stringify({ generatedAt: new Date().toISOString(), baseUrl, shots }, null, 2));
  const cards = shots
    .map(
      shot => `
      <figure class="card">
        <a href="${shot.file}" target="_blank"><img src="${shot.file}" alt="${shot.title}" loading="lazy" /></a>
        <figcaption>
          <strong>${shot.id}</strong> · ${shot.title}
          <div class="meta">${shot.route} · ${shot.theme} · ${shot.viewport} · glass:${shot.glassCount}</div>
        </figcaption>
      </figure>`,
    )
    .join('\n');
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>XLN wallet visual audit (${shots.length} screens)</title>
<style>
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, sans-serif; background: #0c1018; color: #eef3f8; padding: 28px; }
  header { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 24px; gap: 16px; flex-wrap: wrap; }
  h1 { margin: 0; font-size: 22px; font-weight: 700; }
  .sub { color: #98a7b8; font-size: 13px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(420px, 1fr)); gap: 20px; }
  .card { margin: 0; border-radius: 18px; overflow: hidden; background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.12); }
  .card img { display: block; width: 100%; height: auto; background: #141a24; }
  figcaption { padding: 12px 16px; font-size: 13px; }
  .meta { color: #98a7b8; font-size: 11.5px; margin-top: 4px; font-family: ui-monospace, monospace; }
</style>
</head>
<body>
  <header>
    <h1>xln · Entry-to-Exit Visual Audit</h1>
    <div class="sub">${shots.length} screens · ${baseUrl} · ${new Date().toISOString()}</div>
  </header>
  <main class="grid">${cards}</main>
</body>
</html>`;
  writeFileSync(join(auditDir, 'index.html'), html);
}

test('entry-to-exit visual audit captures all screens in light, dark, and mobile without errors or overflow', { tag: '@functional' }, async ({ page, baseURL }, info) => {
  if (!baseURL) throw new Error('VISUAL_AUDIT_BASE_URL_REQUIRED');
  const baseUrl = baseURL.replace(/\/?$/, '/');
  const auditDir = process.env['XLN_VISUAL_AUDIT_DIR'] || join(info.outputDir, 'visual-audit');
  mkdirSync(auditDir, { recursive: true });

  const pageErrors: string[] = [];
  page.on('pageerror', error => pageErrors.push(error.message));

  const shots: ShotRecord[] = [];
  const desktop = { width: 1440, height: 900 };
  const mobile = { width: 390, height: 844 };

  await page.goto(`${baseUrl}?gate=1`);
  await expect(page.getByTestId('gate-stack')).toHaveAttribute('data-state', 'online', { timeout: 30_000 });
  await expect(page.getByTestId('gate-advanced')).toBeVisible({ timeout: 30_000 });

  await assertScreenAndCapture(page, auditDir, shots, { id: '01-gate-light-desktop', title: 'Gate Entry', route: '?gate=1', theme: 'light', viewport: desktop });
  await assertScreenAndCapture(page, auditDir, shots, { id: '02-gate-dark-desktop', title: 'Gate Entry Dark', route: '?gate=1', theme: 'dark', viewport: desktop });
  await assertScreenAndCapture(page, auditDir, shots, { id: '03-gate-light-mobile', title: 'Gate Entry Mobile', route: '?gate=1', theme: 'light', viewport: mobile, fullPage: false });

  await pressTestWallet(page);
  await expect(page.getByTestId('wallet-setup')).toBeVisible({ timeout: 30_000 });
  await assertScreenAndCapture(page, auditDir, shots, { id: '03a-setup-light-desktop', title: 'Wallet Setup', route: '/', theme: 'light', viewport: desktop });
  await assertScreenAndCapture(page, auditDir, shots, { id: '03b-setup-dark-mobile', title: 'Wallet Setup Mobile', route: '/', theme: 'dark', viewport: mobile });

  await page.setViewportSize(desktop);
  await setTheme(page, 'light');
  await completeWalletSetup(page);
  await expect(page.getByTestId('home-total')).toBeVisible({ timeout: 90_000 });
  await expect(page.getByTestId('home-faucet')).toBeEnabled({ timeout: 90_000 });
  await assertScreenAndCapture(page, auditDir, shots, { id: '04-home-demo-light', title: 'Home Demo Runtime', route: '/', theme: 'light', viewport: desktop });

  await page.getByTestId('home-faucet').click();
  await expect(page.getByTestId('home-total')).toContainText('100', { timeout: 60_000 });
  await assertScreenAndCapture(page, auditDir, shots, { id: '05-home-funded-light', title: 'Home Funded', route: '/', theme: 'light', viewport: desktop });

  await page.getByTestId('mode-pro').click();
  await assertScreenAndCapture(page, auditDir, shots, { id: '06-home-pro-light', title: 'Home Pro', route: '/', theme: 'light', viewport: desktop });
  await assertScreenAndCapture(page, auditDir, shots, { id: '07-home-dark', title: 'Home Dark Pro', route: '/', theme: 'dark', viewport: desktop });
  await assertScreenAndCapture(page, auditDir, shots, { id: '08-home-mobile', title: 'Home Mobile', route: '/', theme: 'light', viewport: mobile, fullPage: false });

  await page.setViewportSize(desktop);
  await setTheme(page, 'light');
  await page.getByTestId('mode-simple').click();

  /** The same screen on a computer and on a phone. */
  const captureBoth = async (id: string, title: string, route: string): Promise<void> => {
    await assertScreenAndCapture(page, auditDir, shots, { id: `${id}-light`, title, route, theme: 'light', viewport: desktop });
    await assertScreenAndCapture(page, auditDir, shots, { id: `${id}-mobile`, title: `${title} Mobile`, route, theme: 'light', viewport: mobile });
    await page.setViewportSize(desktop);
  };

  const homeFlow = async (testId: string, id: string, title: string, route: string): Promise<void> => {
    await page.getByTestId('nav-home').locator('visible=true').first().click();
    await expect(page.getByTestId(testId)).toBeVisible({ timeout: 15_000 });
    await page.getByTestId(testId).click();
    await page.waitForTimeout(250);
    await captureBoth(id, title, route);
  };

  await homeFlow('home-pay', '09-pay', 'Pay Flow', '/pay');
  await homeFlow('home-swap', '10-swap', 'Swap Flow', '/swap');
  await homeFlow('home-receive', '11-receive', 'Receive Flow', '/receive');
  await homeFlow('home-move', '12-move', 'Move Funds', '/move');
  await homeFlow('home-lend', '13-lend', 'Lending & Savings', '/lend');

  await page.getByTestId('nav-manage').locator('visible=true').first().click();
  await page.waitForTimeout(250);
  await captureBoth('14-manage', 'Manage Accounts', '/manage');

  await page.getByTestId('nav-home').locator('visible=true').first().click();
  await expect(page.getByTestId('home-sovereignty')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('home-sovereignty').click();
  await page.waitForTimeout(250);
  await captureBoth('15-sovereignty', 'Sovereignty & Recovery', '/sovereignty');

  await page.getByTestId('nav-activity').locator('visible=true').first().click();
  await page.waitForTimeout(250);
  await captureBoth('16-activity', 'Activity Ledger', '/activity');

  await openSection(page, 'settings');
  await page.waitForTimeout(250);
  await captureBoth('17-settings', 'Settings', '/settings');

  await page.getByTestId('settings-lock').click();
  await expect(page.getByTestId('gate-advanced')).toBeVisible({ timeout: 30_000 });
  await assertScreenAndCapture(page, auditDir, shots, { id: '18-exit-gate-light', title: 'Locked Return to Gate', route: '/ (locked)', theme: 'light', viewport: desktop });

  writeGallery(auditDir, shots, baseUrl);
  expect(pageErrors, 'no uncaught browser page errors during visual pipeline').toEqual([]);
});
