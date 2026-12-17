import { expect, test, type Locator, type Page } from '@playwright/test';
import { JsonRpcProvider } from 'ethers';
import { generateLazyEntityId } from '../../core/entity/factory';
import type { RuntimeReplica } from '../../core/runtime/types';
import { EntityRegistry__factory } from '../../jurisdictions/typechain-types/factories/EntityRegistry__factory';
import { scanBridgeQr } from './bridge';
import { enterStack } from './stack';
import { readWalletIdentity } from './wallet-ui';

// Keep disposable vault credentials, QR signatures and raw approvals out of failure artifacts.
test.use({ trace: 'off', video: 'off', screenshot: 'off' });

/** Disposable BrainVault, no seed import. One shard is the wallet's explicit test-only setting. */
async function openBrainVault(page: Page) {
  await page.goto('/');
  await expect(page.getByTestId('gate-stack')).toHaveAttribute('data-state', 'online', { timeout: 15_000 });
  await page.getByRole('button', { name: /Create a wallet/ }).click();
  const passphrase = crypto.randomUUID() + 'A!';
  await page.getByLabel('Name', { exact: true }).fill('board' + crypto.randomUUID().slice(0, 8));
  await page.getByLabel('Passphrase', { exact: true }).fill(passphrase);
  await page.getByLabel('Repeat passphrase', { exact: true }).fill(passphrase);
  await page.getByTestId('create-advanced').locator('summary').click();
  await page.getByLabel('Exact shards', { exact: true }).fill('1');
  await expect(page.getByTestId('create-wallet')).toContainText('Do not put money in this wallet');
  await page.getByRole('button', { name: 'Create wallet', exact: true }).click();
  await expect(page.getByTestId('home-total')).toBeVisible({ timeout: 30_000 });
  return { ...await readWalletIdentity(page), passphrase };
}

async function fundRegistration(page: Page) {
  await page.getByTestId('nav-manage').locator('visible=true').first().click();
  await page.getByTestId('manage-assets').click();
  await page.getByTestId('faucet-gas').click();
  await expect.poll(async () => {
    const text = await page.getByTestId('external-wallet').innerText();
    return Number(text.match(/([0-9.]+) ETH/)?.[1] ?? 0);
  }, { timeout: 15_000 }).toBeGreaterThan(0);
}

async function openOwnership(page: Page) {
  await page.getByTestId('nav-manage').locator('visible=true').first().click();
  await page.getByTestId('manage-ownership').click();
}

async function registeredId(page: Page) {
  const result = page.getByTestId('formation-result');
  await expect(result).toHaveAttribute('data-entity-id', /^0x0{55}[0-9a-f]{9}$/i, { timeout: 15_000 });
  await expect(result).toContainText('Save a new encrypted wallet backup');
  const id = await result.getAttribute('data-entity-id');
  if (!id) throw new Error('COMPANY_ID_MISSING');
  return id;
}

async function verifyCharter(page: Page, section: 'entity-formation' | 'corporate-passport') {
  const charter = page.getByTestId(section).getByTestId('entity-charter');
  await expect(charter.getByTestId('authority-order').locator('li b')).toHaveText(['C', 'B', 'D', 'F']);
  await expect(charter.getByTestId('share-supply')).toContainText('One billion is 1% of a full class');
  await expect(charter.locator('dt')).toHaveText(['Control', 'Dividend', 'Foundation']);
  await expect(charter.locator('dd')).toHaveText(['1d', '3d', '10d']);
}

/** A numbered ID must bind the exact ordered board chosen before submission, in both the wallet and the registry. */
async function verifyRegisteredBoard(page: Page, entityId: string, signers: string[]) {
  const { signerId, entityId: active } = await readWalletIdentity(page);
  expect(active).toBe(entityId);
  expect(signerId.toLowerCase()).toBe(signers[0]);
  const local = await page.evaluate(id => {
    const env = (window as Window & { __xln?: { env: () => RuntimeReplica | null } }).__xln?.env();
    const config = [...env?.state.eReplicas.values() ?? []].find(entry => entry.entityId === id)?.state.config;
    if (!config) throw new Error('REGISTERED_ENTITY_MISSING');
    return {
      validators: config.validators.map(address => address.toLowerCase()),
      weights: config.validators.map(address => Number(config.shares[address])),
      threshold: Number(config.threshold),
      entityRegistry: config.jurisdiction?.entityRegistryAddress?.toLowerCase(),
    };
  }, entityId);
  const catalogue = await page.request.get('/api/jurisdictions');
  expect(catalogue.ok()).toBe(true);
  const { jurisdictions } = await catalogue.json() as {
    jurisdictions: Record<string, { chainId: number; contracts: { entityRegistry: string } }>;
  };
  const stack = Object.values(jurisdictions).find(entry => entry.chainId === 31337);
  if (!stack) throw new Error('COMPANY_TESTNET_STACK_MISSING');
  const registry = stack.contracts.entityRegistry.toLowerCase();
  expect(local).toEqual({ validators: signers, weights: signers.map(() => 1), threshold: signers.length, entityRegistry: registry });
  const rpc = new JsonRpcProvider(new URL('/rpc', page.url()).href, 31337, { batchMaxCount: 1 });
  try {
    const chain = await EntityRegistry__factory.connect(registry, rpc).entities(entityId);
    expect(chain.registrationBlock).toBeGreaterThan(0n);
    // A lazy entity's ID is the canonical preimage hash, also stored against a numbered entity.
    expect(chain.currentBoardHash).toBe(generateLazyEntityId(signers, BigInt(signers.length)));
    const { controlDelay, dividendDelay, foundationDelay } = chain.articles;
    expect([controlDelay, dividendDelay, foundationDelay]).toEqual([86_400n, 259_200n, 864_000n]);
  } finally {
    rpc.destroy();
  }
  await verifyCharter(page, 'corporate-passport');
  await expect(page.getByTestId('boardroom-seat-role')).toContainText(`1 / ${signers.length} votes (quorum ${signers.length})`);
}

/** What the wallet itself knows about the share release: the only explanation that a failed CI run can give. */
const releaseState = (page: Page, entityId: string): Promise<string> => page.evaluate(id => {
  const env = (window as Window & { __xln?: { env: () => RuntimeReplica | null } }).__xln?.env();
  const replica = [...env?.state.eReplicas.values() ?? []].find(candidate => candidate.entityId === id);
  const pending = replica?.state.entityRegistryActionState?.pending;
  const submit = replica?.entityRegistryActionSubmitState;
  return JSON.stringify({
    failure: submit?.lastFailure?.message ?? submit?.terminalFailure?.message, outcome: submit?.lastResultOutcome, attempts: submit?.submitAttempts,
    pending: pending && String(pending.actionNonce), now: env?.state.timestamp, sentAt: submit?.lastSubmittedAt, resultAt: submit?.lastResultAt,
    notices: [...document.querySelectorAll('.toast')].map(node => node.textContent?.slice(0, 120)),
    preparing: env?.infrastructure?.jPreparationTasks?.size, height: env?.state.height, jHeight: replica?.state.lastFinalizedJHeight,
  });
}, entityId);

test(
  'company lesson registers a real Entity, releases both share classes, then another wallet can open',
  { tag: '@functional' },
  async ({ page, context }) => {
    test.setTimeout(60_000);
    const consoleErrors: string[] = [];
    page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });
    await enterStack(page);
    const signer = (await readWalletIdentity(page)).signerId.toLowerCase();
    await fundRegistration(page);
    await page.getByTestId('wallet-tutorial').click();
    await page.getByTestId('tour-chapter').selectOption('company');
    await page.getByTestId('entity-formation').locator(':scope > summary').click();
    await expect(page.getByTestId('formation-single')).toHaveAttribute('aria-pressed', 'true');
    await verifyCharter(page, 'entity-formation');
    const checklist = page.getByTestId('entity-formation').locator('details[data-testid="delaware-checklist"]');
    await checklist.locator(':scope > summary').click();
    await expect(checklist).toContainText('Delaware');
    const name = `Tutorial company ${crypto.randomUUID().slice(0, 8)}`;
    await page.getByTestId('formation-name').fill(name);
    await page.getByTestId('formation-submit').click();
    const result = page.getByTestId('formation-result');
    await expect(result).toContainText('Entity created', { timeout: 15_000 });
    const entityId = await registeredId(page);
    await page.getByTestId('nav-home').locator('visible=true').first().click();
    await page.getByTestId('entity-switcher-trigger').click();
    const entry = page.getByTestId('entity-switcher-entity').filter({ hasText: name });
    await expect(entry).toHaveAttribute('data-entity-id', entityId);
    await entry.click();
    await page.getByTestId('tour-chapter').selectOption('shares');
    await expect(page.getByTestId('board')).toContainText('1 of 1 voting weight');
    await verifyRegisteredBoard(page, entityId, [signer]);
    const boardroom = page.getByTestId('boardroom-panel');
    await page.getByTestId('charter-discuss').click();
    await expect(boardroom.getByTestId('boardroom-resolution-input')).toBeFocused();
    const rotate = boardroom.getByTestId('boardroom-toggle-rotation');
    await rotate.click();
    await expect(boardroom.getByLabel('Director 1 address')).toHaveValue(signer);
    await expect(boardroom.getByLabel('Quorum threshold')).toHaveValue('1');
    await rotate.click();
    const company = page.getByTestId('organization-identity');
    await expect(company.getByTestId('organization-name')).toHaveText(name);
    await company.locator('summary').click();
    await company.getByTestId('profile-name').fill(name + ' Studio');
    await company.getByTestId('profile-publish').click();
    await expect(company.getByTestId('organization-name')).toHaveText(name + ' Studio');
    expect((await readWalletIdentity(page)).entityId).toBe(entityId);
    await company.locator('summary').click();
    await page.getByTestId('release-shares').click();
    await expect(page.getByTestId('shares-control')).toHaveText('100,000,000,000', { timeout: 20_000 })
      .catch(async (error: Error) => { throw new Error(`SHARES_NOT_ISSUED:${await releaseState(page, entityId)}`, { cause: error }); });
    await expect(page.getByTestId('shares-dividend')).toHaveText('100,000,000,000');
    for (const stock of ['control', 'dividend']) {
      await expect(page.getByTestId(stock + '-circulating')).toHaveText('0 (0.00%)');
    }
    await expect(page.getByTestId('release-shares')).toBeDisabled();
    // The full registry, not ERC20 wallet balances, defines every screen's units.
    await page.getByTestId('nav-home').locator('visible=true').first().click();
    const number = BigInt(entityId).toString();
    await expect(page.getByTestId(`token-net-CONTROL-${number}`)).toHaveText('100,000,000,000');
    await expect(page.getByTestId(`token-net-DIVIDEND-${number}`)).toHaveText('100,000,000,000');
    await expect(page.getByTestId('token-row-?')).toHaveCount(0);
    await page.setViewportSize({ width: 1280, height: 1100 });
    await page.getByTestId('jurisdiction-banner').scrollIntoViewIfNeeded();
    await page.screenshot({ path: '../output/tutorial-company.png' });
    await page.getByTestId('nav-manage').locator('visible=true').first().click();
    await page.getByTestId('manage-assets').click();
    await expect(page.getByTestId('external-wallet')).toContainText('external NFT and share balances are not shown here');
    await expect(page.getByTestId('external-wallet')).not.toContainText('EXTERNAL_WALLET_SNAPSHOT_RPC_ERROR');
    expect(consoleErrors.filter(message => message.includes('same key'))).toEqual([]);
    // Regression: distinct ERC1155 ids at the same EP must not halt a fresh import.
    const second = await context.browser()!.newContext({ baseURL: new URL(page.url()).origin });
    try {
      await enterStack(await second.newPage());
    } finally {
      await second.close();
    }
  },
);

/** Chain events this device keeps for a board that cannot sign them yet. */
const unsignedBoardEvents = (page: Page, entityId: string): Promise<string[]> => page.evaluate(id => {
  const env = (window as Window & { __xln?: { env: () => RuntimeReplica | null } }).__xln?.env();
  const board = [...env?.state.eReplicas.values() ?? []].find(entry => entry.entityId === id);
  if (!board) throw new Error('BOARD_REPLICA_MISSING');
  return [...board.jHistory?.eventBlocks.values() ?? []]
    .filter(block => block.jHeight > board.state.lastFinalizedJHeight)
    .flatMap(block => block.events.map(event => event.type));
}, entityId);

async function requestApproval(page: Page) {
  const request = page.getByTestId('formation-request');
  await expect(request).toBeEnabled();
  await request.click();
  const payload = page.getByTestId('formation-request-value');
  await expect(payload).toHaveValue(/.+/);
  await expect(page.getByAltText('Board request')).toBeVisible();
  await expect(page.getByTestId('formation-submit')).toBeDisabled();
  const value = await payload.inputValue();
  const { nonce }: { nonce: unknown } = JSON.parse(value);
  expect(nonce).toMatch(/^0x[0-9a-f]{64}$/);
  return { value, nonce };
}

async function scanQr(source: Locator, target: Locator) {
  const png = await source.getAttribute('src');
  if (!png?.startsWith('data:image/png;base64,')) throw new Error('BOARD_QR_MISSING');
  const buffer = Buffer.from(png.slice('data:image/png;base64,'.length), 'base64');
  await target.getByRole('button', { name: 'Scan QR', exact: true }).click();
  const upload = target.page().getByTestId('scan-upload');
  await upload.locator('input[type=file]').setInputFiles({ name: 'board.png', mimeType: 'image/png', buffer });
  await expect(upload).toHaveCount(0);
}

async function approveOnPhone(phone: Page, request: string, name: string) {
  const join = phone.getByTestId('board-join');
  await expect(join.getByTestId('board-invite')).toHaveValue(request);
  await expect(join).toContainText(name);
  await expect(join).toContainText('Required voting weight · 2');
  await join.getByTestId('board-consent-sign').click();
  const signature = join.getByTestId('board-signature');
  await expect(signature).toHaveValue(/^0x[0-9a-f]{130}$/);
  await expect(join.getByAltText('Return this signature to the organizer')).toBeVisible();
  await expect.poll(() => join.evaluate(form => [
    window.innerWidth, document.documentElement.scrollWidth, form.scrollWidth - form.clientWidth,
  ])).toEqual([390, 390, 0]);
  return signature.inputValue();
}

test(
  'two independent BrainVaults form a registered 2-of-2 board that cannot act on one device alone',
  { tag: '@functional' },
  async ({ browser, page, baseURL }, testInfo) => {
    test.setTimeout(60_000);
    if (!baseURL) throw new Error('COMPANY_TESTNET_URL_MISSING');
    const phone = await browser.newPage({ baseURL, viewport: { width: 390, height: 844 } });
    const errors: string[] = [];
    for (const device of [page, phone]) device.on('pageerror', error => errors.push(error.message));
    try {
      const [mac, mobile] = await Promise.all([openBrainVault(page), openBrainVault(phone)]);
      const owner = mac.signerId.toLowerCase();
      const partner = mobile.signerId.toLowerCase();
      expect(mac.runtimeId).not.toBe(mobile.runtimeId);
      expect(owner).not.toBe(partner);
      await fundRegistration(page);
      for (const [device, signer] of [[page, owner], [phone, partner]] as const) {
        await openOwnership(device);
        await device.getByTestId('entity-formation').locator(':scope > summary').click();
        await expect(device.getByTestId('formation-signer')).toHaveAttribute('data-signer-id', signer);
      }
      const name = `Shared company ${crypto.randomUUID().slice(0, 8)}`;
      // Review from the phone as well, but pay for exactly one registration.
      await phone.getByTestId('formation-name').fill(name);
      await phone.getByTestId('formation-dual').click();
      await phone.getByTestId('formation-cosigner').fill(owner);
      await expect(phone.getByTestId('formation-request')).toBeEnabled();
      await expect(phone.getByTestId('formation-submit')).toBeDisabled();
      await verifyCharter(phone, 'entity-formation');
      const mobileForm = phone.getByTestId('entity-formation');
      await expect.poll(() => mobileForm.evaluate(form => [
        window.innerWidth, document.documentElement.scrollWidth, form.scrollWidth - form.clientWidth,
      ])).toEqual([390, 390, 0]);
      await mobileForm.screenshot({ path: testInfo.outputPath('dual-phone.png') });
      await page.getByTestId('formation-name').fill(name);
      await page.getByTestId('formation-dual').click();
      const cosigner = page.getByTestId('formation-cosigner');
      const submit = page.getByTestId('formation-submit');
      const request = page.getByTestId('formation-request');
      for (const invalid of ['', owner, mobile.entityId]) {
        await cosigner.fill(invalid);
        await expect(submit).toBeDisabled();
        await expect(request).toHaveCount(0);
      }
      await cosigner.fill(partner);
      await expect(request).toBeEnabled();
      await expect(submit).toBeDisabled();
      await verifyCharter(page, 'entity-formation');
      const form = page.getByTestId('entity-formation');
      await form.getByTestId('formation-advanced').click();
      await expect(form.getByLabel('Director 1 address')).toHaveValue(owner);
      await expect(form.getByLabel('Director 1 address')).not.toBeEditable();
      await expect(form.getByLabel('Director 2 address')).toHaveValue(partner);
      await expect(form.getByLabel('Quorum threshold')).toHaveValue('2');
      await form.getByLabel('Quorum threshold').fill('3');
      await expect(request).toHaveCount(0);
      await expect(submit).toBeDisabled();
      await form.getByTestId('formation-dual').click();
      await expect(cosigner).toHaveValue(partner);

      const join = mobileForm.getByTestId('board-join');
      await join.locator(':scope > summary').click();
      const previous = await requestApproval(page);
      await join.getByTestId('board-invite').fill(previous.value);
      const oldSignature = await approveOnPhone(phone, previous.value, name);
      // Undoing an edit must not revive an invitation or allow a signature from the previous nonce.
      const companyName = form.getByTestId('formation-name');
      await companyName.fill(name + ' amended');
      await expect(submit).toBeDisabled();
      await expect(form.getByTestId('formation-request-value')).toHaveCount(0);
      await companyName.fill(name);
      await expect(submit).toBeDisabled();
      await expect(form.getByTestId('formation-request-value')).toHaveCount(0);
      const fresh = await requestApproval(page);
      expect(fresh.nonce).not.toBe(previous.nonce);
      const signature = form.getByTestId('formation-signature');
      const verify = form.getByTestId('formation-verify');
      await signature.fill(oldSignature);
      await verify.click();
      await expect(form.getByRole('alert')).toContainText('must hold an invited seat');
      await expect(submit).toBeDisabled();
      await scanQr(form.getByAltText('Board request'), join);
      const freshSignature = await approveOnPhone(phone, fresh.value, name);
      await scanQr(join.getByAltText('Return this signature to the organizer'), form);
      expect(await signature.inputValue() === freshSignature).toBe(true);
      await expect(submit).toBeDisabled();
      await verify.click();
      await expect(submit).toBeEnabled();
      await expect(signature).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath('dual-review.png'), fullPage: true });
      await submit.click();
      await expect(page.getByTestId('formation-pending')).toContainText('Waiting for quorum', { timeout: 15_000 });
      const entityId = await registeredId(page);
      expect(entityId).not.toBe(mac.entityId);
      expect((await readWalletIdentity(page)).entityId).toBe(mac.entityId);
      const pending = page.getByTestId('quorum-pending');
      await expect(pending).toHaveCount(0);
      await page.getByRole('button', { name: 'Open governance', exact: true }).click();
      await expect(page.getByTestId('board')).toContainText('2 of 2 voting weight');
      await verifyRegisteredBoard(page, entityId, [owner, partner]);
      // Board consent registers the charter. The first signer still cannot act alone.
      await expect(page.getByTestId('boardroom-syncing-note')).toContainText('Waiting for quorum');
      await expect(page.getByTestId('release-shares')).toBeDisabled();
      await expect(page.getByTestId('boardroom-toggle-rotation')).toBeDisabled();
      await expect(page.getByTestId('boardroom-propose-resolution')).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath('dual-governance.png'), fullPage: true });
      await page.getByTestId('nav-home').locator('visible=true').first().click();
      const selected = pending.getByTestId('entity-switcher-trigger');
      await expect(selected).toBeVisible();
      await expect(selected).toHaveAttribute('data-entity-id', entityId);
      await expect(page.getByTestId('home-faucet')).toHaveCount(0);
      await page.getByTestId('nav-manage').locator('visible=true').first().click();
      await expect(page).toHaveURL(/\/manage$/);
      await expect(selected).toHaveAttribute('data-entity-id', entityId);
      await expect(page.getByTestId('manage-position')).toHaveCount(0);
      await expect(page.getByTestId('manage-assets')).toHaveCount(0);
      await page.keyboard.press('Control+k');
      await page.getByTestId('palette').getByRole('option', { name: /^Receive\b/ }).click();
      await expect(page).toHaveURL(/\/receive$/);
      await expect(selected).toHaveAttribute('data-entity-id', entityId);
      await expect(page.getByTestId('receive-payment-link-card')).toHaveCount(0);
      await expect(page.getByAltText('Invoice QR')).toHaveCount(0);
      await selected.click();
      await pending.locator(`[data-testid="entity-switcher-entity"][data-entity-id="${mac.entityId}"]`).click();
      await expect(page.getByTestId('home-entity-id')).toHaveText(mac.entityId);
      await expect(page.getByTestId('home-receive')).toBeEnabled();
      await expect(pending).toHaveCount(0);
      // Neither an absent board member nor a stranger's deposit to that board may hold the personal wallet on reopen.
      const deposit = await phone.request.post('/api/faucet/reserve', { data: { userEntityId: entityId, tokenId: 1, amount: '1' } });
      expect(deposit.ok(), await deposit.text()).toBe(true);
      await expect.poll(() => unsignedBoardEvents(page, entityId), { timeout: 10_000 }).toContain('ReserveUpdated');
      await page.reload();
      await page.getByRole('button', { name: 'Continue', exact: true }).click();
      await page.getByLabel('Passphrase', { exact: true }).fill(mac.passphrase);
      await page.getByRole('button', { name: 'Unlock', exact: true }).click();
      await expect(page.getByTestId('home-entity-id')).toHaveText(mac.entityId, { timeout: 12_000 });
      expect((await readWalletIdentity(page)).runtimeId).toBe(mac.runtimeId);
      const faucet = page.getByTestId('home-faucet');
      await expect(faucet).toBeEnabled({ timeout: 7_000 });
      await faucet.click();
      await expect(page.getByTestId('test-money-status')).toHaveText('100 USDC received', { timeout: 10_000 });
      await phone.getByTestId('nav-home').locator('visible=true').first().click();
      await phone.getByTestId('home-receive').click();
      await phone.getByTestId('receive-amount').fill('5');
      await page.getByTestId('home-pay').click();
      await scanBridgeQr(page, phone.getByRole('img', { name: 'Invoice QR', exact: true }));
      await expect(page.getByTestId('pay-to')).toHaveValue(mobile.entityId);
      await expect(page.getByTestId('pay-amount')).toHaveValue('5');
      await page.getByTestId('pay-submit').click();
      await expect(page.getByTestId('payment-notification')).toContainText('Paid 5 USDC');
      await expect(phone.getByTestId('receive-paid')).toContainText('Paid 5.00 USDC');
      await page.getByTestId('nav-home').locator('visible=true').first().click();
      await page.getByTestId('entity-switcher-trigger').click();
      await page.locator(`[data-testid="entity-switcher-entity"][data-entity-id="${entityId}"]`).click();
      await expect(selected).toHaveAttribute('data-entity-id', entityId);
      expect(await unsignedBoardEvents(page, entityId)).toEqual(expect.arrayContaining(['EntityRegistered', 'ReserveUpdated']));
      expect(errors).toEqual([]);
    } finally {
      await phone.close();
    }
  },
);
