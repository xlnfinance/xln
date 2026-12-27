import { flowStep } from '../../tests/utils/flow/recorder.mts';
import type { Locator, Page } from '@playwright/test';
import type { RuntimeReplica } from '../../core/runtime/types';

// No test-framework runtime import: both browser runners use this public UI flow.
export const BOOT_TIMEOUT = 180_000;
export const LOCAL_PASSWORD = 'e2e-local-wallet-password';

/** A wide screen names the section in its column. On a phone the page More does. */
export async function openSection(page: Page, section: 'assets' | 'lend' | 'ownership' | 'settings'): Promise<void> {
  const phone = (page.viewportSize()?.width ?? 1280) <= 840;
  if (phone) await page.getByTestId('nav-more').locator('visible=true').click();
  await page.getByTestId(`${phone ? 'manage' : 'nav'}-${section}`).locator('visible=true').click();
}

/**
 * Choose a hub, an Account, a token or a network as a person does: press the picker, then the row. The row is told by its
 * value, the id of the Entity or token, or by its name. A picker that already shows the value needs no press.
 */
export async function choose(picker: Locator, row: string | RegExp): Promise<void> {
  const page = picker.page();
  const [shown, option] = typeof row === 'string'
    ? [page.locator(`[data-value="${row}"]`), page.locator(`[role="option"][data-value="${row}"]`)]
    : [page.getByRole('button', { name: row }).or(page.getByRole('group', { name: row })), page.getByRole('option', { name: row }).first()];
  await picker.waitFor();
  if (await picker.and(shown).isVisible()) return;
  await picker.click();
  await option.click();
  await picker.and(shown).waitFor();
}

/**
 * Open the hub list of the setup form, change its marks if asked, and close it.
 * Returns the site names and the Entities of the marked rows.
 */
export async function setupHubs(page: Page, change?: (rows: Locator) => Promise<void>): Promise<{ names: (string | null)[]; ids: string[] }> {
  await page.getByTestId('setup-hubs-picker').click();
  const rows = page.getByTestId('setup-hub');
  await change?.(rows);
  const marked = await rows.and(page.locator('[aria-selected="true"]')).evaluateAll(found => found.map(row => {
    const { siteHub, hubIds } = (row as HTMLElement).dataset;
    return { name: siteHub ?? null, ids: hubIds!.split(' ') };
  }));
  await page.getByTestId('setup-hubs-done').click();
  return { names: marked.map(row => row.name), ids: marked.flatMap(row => row.ids) };
}

/** Take the first hub that the sheet "Open account" offers. The bank in the corner of the mark tells a hub from a person. */
export async function chooseFirstHub(sheet: Locator): Promise<void> {
  await sheet.getByTestId('open-account-choice').click();
  await sheet.getByTestId('open-account-choice-option').filter({ has: sheet.page().locator('.mark-corner') }).first().click();
}

/** The J-batch page is the only place that signs. The column leads there, on a phone the strip above the bar. */
export async function openBatch(page: Page): Promise<void> {
  if (new URL(page.url()).pathname.endsWith('/batch')) return;
  await page.locator('[data-testid="nav-batch"]:visible, [data-testid="batch-strip"]:visible').first().click();
}

/** One listed operation. The links under "Add another operation" name the same acts, so the words alone prove nothing. */
export const batchOperation = (page: Page, act: string): Locator =>
  page.getByTestId('pending-batch').locator('ol > li').filter({ hasText: act });

export async function signBatch(page: Page): Promise<void> {
  await openBatch(page);
  await page.getByTestId('batch-broadcast').click();
}

/** What a test answers in the setup form. Everything left out stays as the form suggests it, except the hub. */
export type WalletSetupAnswers = Readonly<{
  /**
   * The only hub to open Accounts with: a hub of this site by its name, or any hub by the id of its Entity.
   * The form suggests a hub by its live links, so the suggestion changes from run to run. Routes, fees and
   * order books depend on the hub, so a test that says nothing opens with H1.
   */
  hub?: string;
  /** Leave the hubs as they are marked now: by the form's own suggestion, or by the test itself. */
  keepHubs?: true;
  /** Start on the first network alone. */
  firstNetworkOnly?: true;
  /** Collateral only by hand: the wallet pays for none by itself. */
  manualCollateral?: true;
  /** Back up to this tower. */
  towerUrl?: string;
}>;

/** Every new wallet passes this one form before it opens anything. Returns the Entities of the chosen hub, home network first. */
export async function completeWalletSetup(page: Page, answers: WalletSetupAnswers = {}): Promise<string[]> {
  await flowStep('Answer how to set up the new wallet and accept the rules.');
  const form = page.getByTestId('wallet-setup');
  await form.waitFor({ state: 'visible', timeout: 30_000 });
  const { hub = 'H1', keepHubs, firstNetworkOnly, manualCollateral, towerUrl } = answers;
  const { ids: hubIds } = await setupHubs(page, keepHubs ? undefined : async rows => {
    const marked = rows.and(page.locator('[aria-selected="true"]'));
    while ((await marked.count()) > 0) await marked.first().click();
    await rows.and(page.locator(`[data-site-hub="${hub}"], [data-hub-ids~="${hub}"]`)).click();
  });
  if (firstNetworkOnly) for (const network of (await form.getByTestId('setup-network').all()).slice(1)) await network.uncheck();
  if (manualCollateral) await form.getByTestId('setup-auto-collateral').uncheck();
  if (towerUrl) {
    await form.getByTestId('create-backup').check();
    await form.getByTestId('create-tower-url').fill(towerUrl);
  }
  await form.getByTestId('setup-accept').check();
  await form.getByTestId('setup-open').click();
  return hubIds;
}

/** What stands behind More on the first page: the test wallet, a restore, a remote runtime. */
export async function openMore(page: Page, timeout = BOOT_TIMEOUT): Promise<void> {
  const more = page.getByTestId('gate-advanced');
  await more.waitFor({ state: 'visible', timeout });
  if (!(await more.evaluate(node => (node as HTMLDetailsElement).open))) await more.locator('summary').click();
}

export async function pressTestWallet(page: Page, timeout = BOOT_TIMEOUT): Promise<void> {
  await openMore(page, timeout);
  await page.getByTestId('gate-learn').click({ timeout });
}

export async function pressRestore(page: Page): Promise<void> {
  await openMore(page);
  await page.getByTestId('gate-restore').click();
}

/** Import through the public wallet UI, including production builds without diagnostics. Returns the Entities of the chosen hub. */
export async function importStackPhraseUi(page: Page, phrase: string, answers?: WalletSetupAnswers): Promise<string[]> {
  await page.locator('[data-testid="gate-stack"][data-state="online"]').waitFor({ state: 'attached', timeout: 20_000 });
  await pressRestore(page);
  await page.locator('textarea').fill(phrase);
  await page.locator('button[type="submit"]').click();
  const hubIds = await completeWalletSetup(page, answers);
  await page
    .getByRole('heading', { name: 'Set a local password' })
    .waitFor({ state: 'visible', timeout: BOOT_TIMEOUT });
  await page.getByLabel('Password', { exact: true }).fill(LOCAL_PASSWORD);
  await page.getByRole('button', { name: 'Save and open', exact: true }).click();
  await waitForWalletBoot(page);
  return hubIds;
}

/** The caller's scenario deadline also bounds bootstrap after import or unlock. */
export async function waitForWalletBoot(page: Page): Promise<void> {
  // Surface the first recovery invariant immediately instead of timing out on Home.
  await page
    .locator('[data-testid="nav-home"]:visible, [role="alert"]')
    .first()
    .waitFor({ state: 'visible', timeout: BOOT_TIMEOUT });
  const errors = await page.getByRole('alert').allTextContents();
  if (errors.length > 0) throw new Error(`WALLET_BOOT_FAILED:${errors.join('\n')}`);
}

export async function createWalletIdentity(
  page: Page,
  label: string,
  mnemonic: string,
  answers?: WalletSetupAnswers,
): Promise<{ entityId: string; signerId: string; runtimeId: string }> {
  await flowStep(`Create a wallet named ${label}.`);
  await importStackPhraseUi(page, mnemonic.trim().split(/\s+/).join(' '), answers);
  await page.waitForFunction(
    () => {
      const debug = (
        window as Window & {
          __xln?: { env: () => RuntimeReplica | null; store: { getState: () => { activeEntityId: string | null } } };
        }
      ).__xln;
      return Boolean(debug && debug.env()?.runtimeId && debug.store.getState().activeEntityId);
    },
    undefined,
    { timeout: 150_000 },
  );
  const identity = await readWalletIdentity(page);
  if (!/^0x[a-fA-F0-9]{40}$/.test(identity.runtimeId)) {
    throw new Error(`WALLET_RUNTIME_ID_INVALID:${label}:${identity.runtimeId}`);
  }
  return identity;
}

/** Observe the active owner using the same authority checks before and after reload. */
export async function readWalletIdentity(
  page: Page,
): Promise<{ entityId: string; signerId: string; runtimeId: string }> {
  return page.evaluate(() => {
    const debug = (
      window as Window & {
        __xln?: { env: () => RuntimeReplica | null; store: { getState: () => { activeEntityId: string | null } } };
      }
    ).__xln;
    if (!debug) throw new Error('WALLET_DIAGNOSTICS_UNAVAILABLE');
    const env = debug.env();
    const entityId = debug.store.getState().activeEntityId;
    if (!env || !entityId || !env.runtimeId) throw new Error('WALLET_IDENTITY_UNAVAILABLE');
    const replicas = [...env.state.eReplicas.values()].filter(replica => replica.entityId === entityId);
    const [replica] = replicas;
    if (replicas.length !== 1 || !replica) throw new Error(`WALLET_SIGNER_NOT_UNIQUE:${entityId}:${replicas.length}`);
    return { entityId, signerId: replica.signerId, runtimeId: env.runtimeId };
  });
}

/** The tutorial starts and stops at the foot of the column. On a phone it stands under More. */
export async function toggleTutorial(page: Page): Promise<void> {
  const phone = (page.viewportSize()?.width ?? 1280) <= 840;
  if (phone) await page.getByTestId('nav-more').locator('visible=true').click();
  await page.locator('[data-testid="wallet-tutorial"]:visible').click();
  if (phone) await page.goBack();
}
