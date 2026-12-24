import { flowStep } from '../../tests/utils/flow/recorder.mts';
import { expect, type Locator, type Page } from '@playwright/test';
import { LOCAL_PASSWORD, readWalletCheckpoint, type StackWallet } from './stack';
import { selectorOf } from '../src/tour/target';

type Seen = { step: string; act: string; target: string; text: string };
const POLL_MS = 150;
/** A control that was pressed and changed nothing is a broken step. */
const ANSWER_MS = 45_000;

const see = (page: Page): Promise<Seen | null> => page.evaluate(() => {
  const tour = document.querySelector<HTMLElement>('[data-testid="tour"]');
  const { step = '', act = '', target = '' } = tour?.dataset ?? {};
  return tour ? { step, act, target, text: tour.querySelector('[data-testid="tour-text"]')?.textContent ?? '' } : null;
});
const apart = async (page: Page, control: Locator): Promise<boolean> => {
  const [bubble, box] = await Promise.all([page.getByTestId('tour').boundingBox(), control.boundingBox()]);
  if (!bubble || !box) return false;
  return bubble.x >= box.x + box.width || box.x >= bubble.x + bubble.width || bubble.y >= box.y + box.height || box.y >= bubble.y + bubble.height;
};

/** Does to the highlighted control what the words say, and knows nothing else about the wallet. */
async function obey(page: Page, { target, text }: Seen, secrets: Record<string, string>): Promise<void> {
  const control = page.locator(selectorOf(target)).locator('visible=true').first();
  // The bubble moves to a new control within two frames.
  await expect.poll(() => apart(page, control), { message: `the bubble covers ${target}` }).toBe(true);
  const typed = secrets[target] ?? /(?:Enter|Type) (\d+(?:\.\d+)?|.+?)(?:\.| and )/.exec(text)?.[1];
  if (await control.evaluate(node => node.matches('input, textarea'))) {
    if (!typed) throw new Error(`The tutorial points at a field and does not say what to type: ${text}`);
    await control.click();
    await control.fill(typed);
  } else {
    await control.click();
    const list = control.page().locator(':popover-open [role="option"]:not([aria-disabled])').first();
    if (await control.getAttribute('aria-haspopup') === 'listbox') await list.click();
  }
}

/**
 * A person who presses exactly what the tutorial highlights and nothing else, until it stands at `until`.
 * `secrets` is what only this person knows, by the field that asks for it.
 * `meanwhile` is what happens outside this wallet, keyed by the control that was just pressed or by the step that waits.
 */
export async function followTutorial(page: Page, until: string, meanwhile: Record<string, () => Promise<void>> = {}, secrets: Record<string, string> = {}): Promise<void> {
  const happened = new Set<string>();
  const outside = async (key: string): Promise<void> => {
    if (!meanwhile[key] || happened.has(key)) return;
    happened.add(key);
    await meanwhile[key]();
  };
  let last = '';
  let since = Date.now();
  for (;;) {
    const seen = await see(page);
    if (!seen) throw new Error('The tutorial is not on the screen');
    if (seen.step === until) return;
    const now = `${seen.step} | ${seen.act} | ${seen.target} | ${seen.text}`;
    if (now === last) {
      if (Date.now() - since > ANSWER_MS) throw new Error(`Nothing happened after the tutorial said: ${now}`);
      await page.waitForTimeout(POLL_MS);
      continue;
    }
    // The words of a step can change once more while a screen opens.
    await page.waitForTimeout(POLL_MS);
    if (JSON.stringify(await see(page)) !== JSON.stringify(seen)) continue;
    last = now;
    since = Date.now();
    await flowStep(`${seen.step}: ${seen.text}`);
    if (seen.act === 'read') await page.getByTestId('tour-next').click();
    else if (seen.act === 'press') { await obey(page, seen, secrets); await outside(seen.target); }
    else await outside(seen.step);
  }
}

export const startTutorial = async (page: Page, tutorial: 'basic' | 'advanced'): Promise<void> => {
  await flowStep('Open the tutorials and choose one.');
  if ((page.viewportSize()?.width ?? 1280) <= 840) await page.getByTestId('nav-more').locator('visible=true').click();
  await page.locator('[data-testid="wallet-tutorial"]:visible').click();
  await page.getByTestId(`tour-start-${tutorial}`).click();
};

/** The chapter that forgets the wallet and brings it back, on a wallet that stands at its first step. */
export async function forgetAndRestore(page: Page, wallet: StackWallet): Promise<void> {
  await followTutorial(page, 'wipe');
  const before = await readWalletCheckpoint(page);
  await followTutorial(page, 'restore');
  await flowStep('The device holds nothing of the wallet any more.');
  await expect(page.getByTestId('gate-restore')).toBeVisible();
  expect(await page.evaluate(async id => ({
    listed: (localStorage.getItem('xln-ui-vaults') ?? '').includes(id),
    databases: (await indexedDB.databases()).filter(({ name }) => name?.includes(id.toLowerCase())).length,
  }), wallet.vaultId)).toEqual({ listed: false, databases: 0 });
  await followTutorial(page, 'finish', {}, { 'gate-phrase': wallet.phrase, 'wallet-password': LOCAL_PASSWORD });
  await expect(page.getByTestId('tour-result')).toContainText('Your wallet is back');
  const after = await readWalletCheckpoint(page);
  expect({ entityId: after.entityId, runtimeId: after.runtimeId, accounts: after.accounts })
    .toEqual({ entityId: before.entityId, runtimeId: before.runtimeId, accounts: before.accounts });
}
