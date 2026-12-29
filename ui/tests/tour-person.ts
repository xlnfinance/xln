import { flowStep } from '../../tests/utils/flow/recorder.mts';
import { expect, type Locator, type Page } from '@playwright/test';
import { LOCAL_PASSWORD, readWalletCheckpoint, type StackWallet } from './stack';
import { selectorOf } from '../src/tour/target';

/** What only this person knows, by the field that asks for it. Some of it comes from a second person. */
type Secrets = Record<string, string | (() => Promise<string>)>;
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

const forms = (page: Page): Promise<string> => page.evaluate(() => JSON.stringify([location.href,
  ...[...document.querySelectorAll<HTMLInputElement>('input, textarea, select')].map(field => `${field.dataset['testid']}=${field.value}`)]));

/** The buttons of the tutorial turn its own pages and touch nothing of the wallet. */
async function turnPage(page: Page): Promise<void> {
  const before = await forms(page);
  await page.getByTestId('tour-more').click();
  await page.getByTestId('tour-next').click();
  expect(await forms(page)).toBe(before);
}

/** Its title and every button are on the screen, between the bars of the wallet, and nothing lies over them. */
export const bubbleFits = (page: Page): Promise<string> => page.evaluate(() => {
  const tour = document.querySelector<HTMLElement>('[data-testid="tour"]');
  if (!tour) return 'no bubble';
  const phone = innerWidth <= 840 && !document.querySelector('dialog[open]');
  const top = phone ? document.querySelector('.ledger-mast')?.getBoundingClientRect().bottom ?? 0 : 0;
  const foot = phone ? document.querySelector('.tabbar')?.getBoundingClientRect() : undefined;
  const bottom = foot?.height ? foot.top : innerHeight;
  const box = tour.getBoundingClientRect();
  if (box.top < top - 1 || box.bottom > bottom + 1 || box.left < 0 || box.right > innerWidth) return `bubble ${Math.round(box.top)}-${Math.round(box.bottom)} outside ${Math.round(top)}-${Math.round(bottom)}`;
  for (const button of tour.querySelectorAll<HTMLElement>('.tour-head h2, .tour-head button, .tour-actions button')) {
    const at = button.getBoundingClientRect();
    if (!tour.contains(document.elementFromPoint(at.left + at.width / 2, at.top + at.height / 2))) return `covered: ${button.textContent || button.dataset['testid']}`;
  }
  return '';
});

/** Does to the highlighted control what the words say, and knows nothing else about the wallet. */
async function obey(page: Page, { target, text }: Seen, secrets: Secrets): Promise<void> {
  const control = page.locator(selectorOf(target)).locator('visible=true').first();
  // A page that still loads moves its controls, and a person presses what stands still.
  let stood = '';
  await expect.poll(async () => {
    const before = stood;
    stood = JSON.stringify(await control.boundingBox());
    return stood === before;
  }, { message: `${target} keeps moving`, intervals: [POLL_MS] }).toBe(true);
  // The bubble moves to a new control within two frames.
  await expect.poll(() => apart(page, control), { message: `the bubble covers ${target}` }).toBe(true);
  const own = secrets[target];
  const said = /(?:Enter|Type) (?:(\d+(?:\.\d+)?)(?=[ ,]|\.?(?:\s|$))|(.+?)(?=\.?$|\. | and | into ))/.exec(text);
  const typed = own === undefined ? said?.[1] ?? said?.[2] : typeof own === 'string' ? own : await own();
  if (await control.evaluate(node => node.matches('input[type=file]'))) {
    if (!typed) throw new Error(`The person has no file for ${target}`);
    await control.setInputFiles(typed);
  } else if (await control.evaluate(node => node.matches('input:not([type=checkbox]), textarea'))) {
    if (!typed) throw new Error(`The tutorial points at a field and does not say what to type: ${text}`);
    await control.click();
    await control.fill(typed);
  } else {
    // A button may be gone right after its press, so what it is gets read before.
    const opensList = await control.getAttribute('aria-haspopup') === 'listbox';
    await control.click();
    // The tutorial names the row in its next words, or leaves the choice to the person.
    const list = control.page().locator(':popover-open [role="option"]:not([aria-disabled])').first();
    if (opensList && !/Open this list and choose/.test(text)) await list.click();
  }
}

/**
 * A person who presses exactly what the tutorial highlights and nothing else, until it stands at `until`.
 * `secrets` is what only this person knows, by the field that asks for it.
 * `meanwhile` is what happens outside this wallet, keyed by the control that was just pressed or by the step that waits.
 */
export async function followTutorial(page: Page, until: string, meanwhile: Record<string, () => Promise<void>> = {}, secrets: Secrets = {}): Promise<void> {
  const happened = new Set<string>();
  const outside = async (key: string): Promise<void> => {
    if (!meanwhile[key] || happened.has(key)) return;
    happened.add(key);
    await meanwhile[key]();
  };
  let last = '';
  let since = Date.now();
  for (;;) {
    // The bubble is away for a moment while it moves into a window of the wallet or out of it.
    await expect(page.getByTestId('tour')).toBeVisible();
    const seen = await see(page);
    if (!seen) continue;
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
    await expect.poll(() => bubbleFits(page), { message: `the bubble of ${seen.step} at ${seen.target}` }).toBe('');
    await flowStep(`${seen.step}: ${seen.text}`);
    if (seen.act === 'read') await turnPage(page);
    else if (seen.act === 'press') { await obey(page, seen, secrets); await outside(seen.target); }
    else { await outside(seen.target); await outside(seen.step); }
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
  // A stand on this computer has no watchtower of its own site, so the person knows an address.
  const tower = process.env['UI_E2E_TOWER_URL'];
  if (!tower) throw new Error('TUTORIAL_TOWER_REQUIRED');
  await followTutorial(page, 'wipe', {}, { 'watchtower-url': tower });
  const before = await readWalletCheckpoint(page);
  await followTutorial(page, 'restore');
  await flowStep('The device holds nothing of the wallet any more.');
  await expect(page.getByTestId('gate-advanced')).toBeVisible();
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
