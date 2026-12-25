// Drive the visible official extension UI for a fresh, local-only test wallet.
import { chromium, type BrowserContext, type Page } from 'playwright';
import { join, resolve } from 'node:path';

const onboardingButtons = /^(No thanks|Maybe later|Remind me later|Got it|Done|All done|Get started|Next)$/i;
const confirmationButtons = /^(Next|Connect|Confirm|Approve|Sign|Add network|Switch network|Switch)$/i;

type BeforeConfirm = (page: Page, label: string) => Promise<void>;
async function clickVisible(page: Page, labels: RegExp, capture?: BeforeConfirm): Promise<string | undefined> {
  for (const button of await page.getByRole('button', { name: labels }).all()) {
    if (!await button.isVisible() || !await button.isEnabled()) continue;
    const label = (await button.innerText({ timeout: 3000 })).trim();
    if (capture) await capture(page, label);
    await button.click({ timeout: 3000 });
    return label;
  }
  return undefined;
}

async function uiState(context: BrowserContext, page: Page): Promise<string> {
  const session = await context.newCDPSession(page);
  try {
    const tree = await session.send('Accessibility.getFullAXTree');
    const route = new URL(page.url());
    return JSON.stringify({ route: route.pathname + route.hash, buttons: tree.nodes
      .filter(node => node.role?.value === 'button')
      .map(node => node.name?.value).slice(0, 18) });
  } finally {
    await session.detach();
  }
}

async function finishOnboarding(context: BrowserContext, page: Page): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const route = new URL(page.url()).hash;
    if (!route.includes('onboarding')) return;
    if (route.startsWith('#/onboarding/completion')) {
      await page.getByTestId('onboarding-complete-done').click({ timeout: 5000 });
      return;
    }
    if (route.startsWith('#/onboarding/metametrics')) {
      const accept = page.getByTestId('metametrics-i-agree');
      if (await accept.isVisible()) {
        for (const id of ['metametrics-checkbox', 'metametrics-data-collection-checkbox']) {
          const option = page.getByTestId(id);
          if (await option.getAttribute('data-checked') === 'true') await option.click();
        }
        await accept.click({ timeout: 3000 });
      }
    } else await clickVisible(page, onboardingButtons);
    await Bun.sleep(150);
  }
  throw Error(`MetaMask onboarding pending: ${await uiState(context, page)}`);
}

async function importWallet(context: BrowserContext, page: Page, phrase: string): Promise<void> {
  await page.getByTestId('onboarding-import-wallet').click({ timeout: 8000 });
  await page.getByRole('button', { name: 'Import using Secret Recovery Phrase' }).click({ timeout: 5000 });
  const [first, ...rest] = phrase.split(' ');
  const entry = page.getByTestId('srp-input-import__srp-note');
  await entry.fill(first!, { timeout: 5000 });
  await entry.press('Space');
  for (const [index, word] of rest.entries()) {
    const next = page.getByTestId(`import-srp__srp-word-${index + 1}`);
    await next.fill(word, { timeout: 5000 });
    if (index < rest.length - 1) await next.press('Space');
  }
  await page.getByRole('button', { name: 'Continue', exact: true }).click({ timeout: 5000 });
  const password = 'XLN local fixture only 34!';
  await page.getByTestId('create-password-new-input').fill(password, { timeout: 6000 });
  await page.getByTestId('create-password-confirm-input').fill(password, { timeout: 5000 });
  const terms = page.getByTestId('create-password-terms');
  if (await terms.isVisible()) await terms.click();
  await page.getByTestId('create-password-submit').click({ timeout: 5000 });
  await finishOnboarding(context, page);
}

// A notification tab may start at about:blank and navigate through several
// confirmation pages. Count each window once, including manually opened ones.
function observePrompts(context: BrowserContext, origin: string) {
  const windows = new Set<Page>();
  const confirmed = new Set<Page>();
  const actions: string[] = [];
  const watch = (page: Page) => {
    const record = () => {
      if (!page.url().startsWith(origin + '/')) return;
      const { pathname, hash } = new URL(page.url());
      if (pathname === '/notification.html' || hash.includes('confirm')) windows.add(page);
    };
    page.on('framenavigated', record);
    record();
  };
  context.on('page', watch);
  context.pages().forEach(watch);
  return {
    recordClick(page: Page, label: string) {
      windows.add(page);
      confirmed.add(page);
      actions.push(label);
    },
    prompts: {
      actions,
      get windows() { return windows.size; },
      get confirmedWindows() { return confirmed.size; },
    },
  };
}

export async function prepareMetaMask(path: string, profile: string, phrase: string) {
  const extensionPath = resolve(path);
  const manifest = await Bun.file(join(extensionPath, 'manifest.json')).json() as { version: string };
  if (manifest.version !== '13.59.0.0') throw Error(`Expected MetaMask 13.59.0, got ${manifest.version}.`);
  const context = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true,
    args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`] });
  let page: Page | undefined;
  try {
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker', { timeout: 12_000 });
    const origin = `chrome-extension://${new URL(worker.url()).hostname}`;
    page = context.pages().find(tab => tab.url().startsWith(origin)) ?? await context.newPage();
    if (!page.url().startsWith(origin)) await page.goto(`${origin}/home.html#/onboarding/welcome`);
    await importWallet(context, page, phrase);
    return { context, origin, version: manifest.version, ...observePrompts(context, origin), beforeConfirm: undefined as BeforeConfirm | undefined };
  } catch (error) {
    if (page && !page.isClosed()) console.error(await uiState(context, page));
    await context.close();
    throw error;
  }
}

export async function confirmInMetaMask<T>(wallet: Awaited<ReturnType<typeof prepareMetaMask>>, result: Promise<T>): Promise<T> {
  let finished = false;
  let opened = false;
  const showPendingAfter = Date.now() + 2000;
  const driveVisibleConfirmations = async () => {
    while (!finished) {
      let confirmationVisible = false;
      for (const page of wallet.context.pages()) {
        if (!page.url().startsWith(wallet.origin) || page.isClosed()) continue;
        const route = new URL(page.url());
        if (route.pathname === '/notification.html' || route.hash.includes('confirm')) {
          confirmationVisible = true;
          const label = await clickVisible(page, confirmationButtons, wallet.beforeConfirm);
          if (label) wallet.recordClick(page, label);
        }
      }
      if (!opened && !confirmationVisible && Date.now() > showPendingAfter) {
        opened = true;
        const page = await wallet.context.newPage();
        await page.goto(`${wallet.origin}/notification.html`);
      }
      await Bun.sleep(100);
    }
  };
  try {
    return await Promise.race([result, driveVisibleConfirmations().then(() => result)]);
  } catch (error) {
    for (const page of wallet.context.pages()) {
      if (page.url().startsWith(wallet.origin) && !page.isClosed()) console.error(await uiState(wallet.context, page));
    }
    throw error;
  } finally {
    finished = true;
  }
}
