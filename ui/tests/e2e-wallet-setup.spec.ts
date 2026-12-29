/**
 * The one step between a new key and an open wallet. Nothing opens or connects before the person
 * accepts the rules, and then exactly what they chose opens: name, hubs, networks, limits, backup.
 */
import { HDNodeWallet } from 'ethers';
import { expect, flowStep, test, type Locator, type Page } from './test';
import type { RuntimeReplica } from '../../core/node/api/public/runtime-module';
import { wholeUsdToTokenAmount } from '../../core/jurisdiction/machine/config/usd-reference-rate';
import { asTokenId } from '../../core/protocol/units';
import { BOOT_TIMEOUT, LOCAL_PASSWORD, completeWalletSetup, setupHubs, pressTestWallet, pressRestore } from './wallet-ui';

type DebugWindow = Window & {
  __xln?: { env(): RuntimeReplica | null; store: { getState(): { openingFirstHub: string[] } } };
};

const TOKENS = [1, 2, 3];
/** Nothing listens here. */
const DEAD_TOWER = 'http://127.0.0.1:9';

async function askForTestWallet(page: Page): Promise<Locator> {
  await pressTestWallet(page);
  const form = page.getByTestId('wallet-setup');
  await expect(form).toBeVisible({ timeout: 30_000 });
  return form;
}

/** The form of a wallet that is not a test one, asked for by its recovery phrase. */
async function askForImportedWallet(page: Page, phrase: string): Promise<Locator> {
  await page.locator('textarea').fill(phrase);
  await page.getByRole('button', { name: 'Restore keys', exact: true }).click();
  const form = page.getByTestId('wallet-setup');
  await expect(form).toBeVisible({ timeout: 30_000 });
  return form;
}

/** Marks or unmarks what is marked now, in the open list. */
const unmark = (page: Page) => async (rows: Locator): Promise<void> => rows.and(page.locator('[aria-selected="true"]')).click();

/** The Entities of the open wallet, home network first, once every chosen Account had its chance to open. */
async function readOpened(page: Page) {
  await expect(page.getByTestId('home-total')).toBeVisible({ timeout: BOOT_TIMEOUT });
  await expect
    .poll(() => page.evaluate(() => (window as DebugWindow).__xln?.store.getState().openingFirstHub), { timeout: 60_000 })
    .toEqual([]);
  return page.evaluate(tokens => {
    const env = (window as DebugWindow).__xln?.env();
    if (!env) throw new Error('WALLET_RUNTIME_MISSING');
    return [...env.state.eReplicas.values()]
      .map(({ entityId, state }) => ({
        entityId,
        chainId: state.config.jurisdiction?.chainId ?? 0,
        accounts: [...state.accounts].map(([hubId, account]) => ({
          hubId,
          signed: account.currentHeight > 0,
          feeCapBps: state.accountCreditPolicies?.[hubId]?.maxRebalanceFeeBps,
          limits: tokens.map(tokenId => {
            const policy = account.shadow.rebalance.policy.get(tokenId);
            return policy && [policy.r2cRequestSoftLimit, policy.hardLimit, policy.maxAcceptableFee].map(String);
          }),
        })),
      }))
      .sort((left, right) => left.chainId - right.chainId);
  }, TOKENS);
}

/** What anyone else on the network reads about this Entity. */
async function publishedName(page: Page, entityId: string): Promise<unknown> {
  const answer = await page.request.get(`/api/gossip/profile?entityId=${entityId}`);
  return (await answer.json()).profile?.name;
}

test('nothing opens before the rules are accepted, and neither Back nor an error loses an answer', { tag: '@functional' }, async ({ page }) => {
  const relays: string[] = [];
  page.on('websocket', socket => {
    if (new URL(socket.url()).pathname === '/relay') relays.push(socket.url());
  });
  await flowStep('Bring a wallet by its recovery phrase.');
  await page.goto('/');
  await pressRestore(page);
  const phrase = HDNodeWallet.createRandom().mnemonic!.phrase;
  const form = await askForImportedWallet(page, phrase);
  // The suggestion follows live links, so it can be any hub of the stand. The person takes another one.
  const { names: suggested } = await setupHubs(page);
  expect(suggested).toHaveLength(1);
  const otherHub = suggested[0] === 'H2' ? 'H1' : 'H2';
  const name = form.getByTestId('setup-name');
  const secondNetwork = form.getByTestId('setup-network').nth(1);
  const soft = form.getByTestId('setup-softLimitUsd');
  const fee = form.getByTestId('setup-maxFeeUsd');
  const tower = form.getByTestId('create-tower-url');
  const accept = form.getByTestId('setup-accept');
  const open = form.getByTestId('setup-open');
  await expect(form.getByTestId('setup-auto-collateral')).toBeChecked();
  await expect(accept).not.toBeChecked();
  await expect(open).toBeDisabled();

  await flowStep('Answer everything except the rules.');
  await name.fill('Mira');
  await setupHubs(page, async rows => {
    await unmark(page)(rows);
    await rows.and(page.locator(`[data-site-hub="${otherHub}"]`)).click();
  });
  await secondNetwork.uncheck();
  await form.getByText('Limits', { exact: true }).click();
  await soft.fill('900');
  // A zero fee would switch the protection off without a word.
  await fee.fill('0');
  await expect(form.getByTestId('setup-problem')).toBeVisible();
  await fee.fill('20');
  await expect(form.getByTestId('setup-problem')).toHaveCount(0);
  // The fee of a hub is more than 0.5% of a small debt, so the form names the real start.
  await soft.fill('10');
  await expect(form.getByTestId('setup-collateral-range')).toContainText('between $21 and $199,000');
  await soft.fill('900');
  await form.getByTestId('create-backup').check();
  await tower.fill(DEAD_TOWER);
  await expect(open).toBeDisabled();
  const expectAnswers = async () => {
    await expect(name).toHaveValue('Mira');
    expect((await setupHubs(page)).names).toEqual([otherHub]);
    await expect(secondNetwork).not.toBeChecked();
    await expect(soft).toHaveValue('900');
    await expect(fee).toHaveValue('20');
    await expect(tower).toHaveValue(DEAD_TOWER);
  };

  await flowStep('Go back and forward again.');
  await form.getByRole('button', { name: 'Back', exact: true }).click();
  await askForImportedWallet(page, phrase);
  await expectAnswers();

  await flowStep('Accept the rules. The backup tower does not answer, so nothing opens.');
  await accept.check();
  await open.click();
  await expect(form.getByTestId('tower-error')).toBeInViewport();
  await expectAnswers();
  await expect(accept).toBeChecked();
  expect(relays).toEqual([]);
  expect(await page.evaluate(() => ({
    wallets: localStorage.getItem('xln-ui-vaults') ?? '[]',
    runtime: Boolean((window as DebugWindow).__xln?.env()),
  }))).toEqual({ wallets: '[]', runtime: false });
});

test('a test wallet opens at once although its backup tower is silent, and says that the backup failed', { tag: '@functional' }, async ({ page }) => {
  await flowStep('Set up a test wallet with a tower that does not answer.');
  await page.goto('/');
  await askForTestWallet(page);
  await completeWalletSetup(page, { keepHubs: true, towerUrl: DEAD_TOWER });

  await flowStep('The wallet is open, and it names the tower that took no copy.');
  await expect(page.getByTestId('home-total')).toBeVisible({ timeout: BOOT_TIMEOUT });
  await expect(page.locator('.toast-danger')).toContainText(`Backup failed: ${DEAD_TOWER}`, { timeout: 30_000 });
});

test('the wallet opens with the typed name and limits, and with the hub only on the chosen network', { tag: '@functional' }, async ({ page }) => {
  await flowStep('Set up a test wallet with the suggested hub on one network.');
  await page.goto('/');
  const form = await askForTestWallet(page);
  await form.getByTestId('setup-name').fill('Mira of Riga');
  await form.getByTestId('setup-network').nth(1).uncheck();
  await form.getByText('Limits', { exact: true }).click();
  // Above the hard limit that the network publishes. Equal signed limits would mean "by hand".
  await form.getByTestId('setup-softLimitUsd').fill('12000');
  await form.getByTestId('setup-maxFeeUsd').fill('20');
  const [hubId] = await completeWalletSetup(page, { keepHubs: true });

  await flowStep('Check what opened and what others see.');
  const opened = await readOpened(page);
  const limits = TOKENS.map(tokenId => [12_000n, 12_001n, 20n].map(usd => String(wholeUsdToTokenAmount(asTokenId(tokenId), usd))));
  // The other network has no wallet until its owner opens one there.
  expect(opened.map(entity => entity.accounts)).toEqual([[{ hubId, signed: true, feeCapBps: 50, limits }]]);
  await expect.poll(() => publishedName(page, opened[0]!.entityId), { timeout: 15_000 }).toBe('Mira of Riga');
});

test('without automatic collateral no Account of the wallet allows a fee', { tag: '@functional' }, async ({ page }) => {
  await flowStep('Set up a test wallet and turn automatic collateral off.');
  await page.goto('/');
  await askForTestWallet(page);
  const hubIds = await completeWalletSetup(page, { keepHubs: true, manualCollateral: true });
  expect(hubIds).toHaveLength(2);

  await flowStep('Check the Account on each network.');
  const opened = await readOpened(page);
  expect(opened.map(entity => entity.accounts.map(({ hubId, signed, feeCapBps }) => ({ hubId, signed, feeCapBps }))))
    .toEqual(hubIds.map(hubId => [{ hubId, signed: true, feeCapBps: 0 }]));
});

test('an imported wallet opens under its typed name without a hub and with a backup', { tag: '@functional' }, async ({ page }) => {
  const tower = process.env['UI_E2E_TOWER_URL'];
  if (!tower) throw new Error('WALLET_SETUP_TOWER_REQUIRED');
  const phrase = HDNodeWallet.createRandom().mnemonic!.phrase;
  await flowStep('Enter a recovery phrase, type a name, and go back once.');
  await page.goto('/');
  await pressRestore(page);
  const words = page.locator('textarea');
  const next = page.getByRole('button', { name: 'Restore keys', exact: true });
  const form = page.getByTestId('wallet-setup');
  await words.fill(phrase);
  await next.click();
  await form.getByTestId('setup-name').fill('Mira again');
  await form.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(words).toHaveValue(phrase);
  await next.click();
  await expect(form.getByTestId('setup-name')).toHaveValue('Mira again');

  await flowStep('Choose no hub, and a backup tower.');
  await setupHubs(page, unmark(page));
  await expect(form.getByTestId('setup-hub-result')).toContainText('No account opens now.');
  await completeWalletSetup(page, { keepHubs: true, towerUrl: tower });
  await page.getByLabel('Password', { exact: true }).fill(LOCAL_PASSWORD);
  await page.getByRole('button', { name: 'Save and open', exact: true }).click();

  await flowStep('Check that no Account opened and that the tower holds the backup.');
  await expect(page.getByTestId('test-money-choose-hub')).toBeVisible({ timeout: BOOT_TIMEOUT });
  await page.getByTestId('home-sovereignty').click();
  await expect(page.getByTestId('sovereignty-watchtower')).toHaveAttribute('data-covered', 'yes', { timeout: 30_000 });
  await page.getByTestId('nav-home').locator('visible=true').first().click();
  const opened = await readOpened(page);
  expect(opened.map(entity => entity.accounts)).toEqual([[], []]);
  await expect.poll(() => publishedName(page, opened[0]!.entityId), { timeout: 15_000 }).toBe('Mira again');
});
