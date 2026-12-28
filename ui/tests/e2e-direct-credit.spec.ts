/**
 * Direct credit account E2E between two unaffiliated entities (MML commercial edge):
 * 1. Fresh Alice and Bob open on the same stack without funding through a hub.
 * 2. Bob opens a direct bilateral Account with Alice and extends a 50 USDC credit line through the visible UI.
 * 3. Alice pays Bob 20 USDC directly over that credit line (zero routing fee, zero hub intermediary).
 * 4. Both sides verify exact bilateral balances (-20 USDC / +20 USDC), Desk MML exposure ($10.00 = 0.5 * $20 unsecured), and survive reload.
 */
import { expect, flowStep, test, type Page } from './test';
import type { RuntimeAdapterViewFrame, RuntimeReplica, XLNModule } from '../../core/node/api/public/runtime-module';
import type { RuntimeAdapter } from '../../core/node/api/runtime-adapter/types';
import { enterStack, reopenStack, type StackWallet } from './stack';

const WAIT = { timeout: 20_000 };

type CreditAccount = NonNullable<RuntimeAdapterViewFrame['activeEntity']>['accounts']['items'][number];
type WalletDebug = {
  adapter(): RuntimeAdapter | null;
  xln(): Promise<XLNModule>;
  env(): RuntimeReplica | null;
  store: { getState(): { activeEntityId: string | null; activeVaultId: string | null } };
};

async function directAccountProbe(page: Page, ownerId: string, peerId: string) {
  return page.evaluate(
    async ({ owner, peer }) => {
      const debug = (window as Window & { __xln?: WalletDebug }).__xln;
      const adapter = debug?.adapter();
      if (!debug || !adapter) throw new Error('Wallet adapter unavailable');
      const view = await adapter.read<RuntimeAdapterViewFrame>('view-frame', { entityId: owner });
      const account = view.activeEntity?.accounts.items.find(item => {
        const left = item.state.leftEntity.toLowerCase();
        const right = item.state.rightEntity.toLowerCase();
        return (left === owner && right === peer) || (left === peer && right === owner);
      });
      const delta = account?.state.deltas.get(1);
      const derived = account && delta
        ? (await debug.xln()).deriveDelta(delta, account.state.leftEntity.toLowerCase() === owner)
        : null;
      return {
        signerId: view.activeEntity?.summary.signerId ?? null,
        runtimeHeight: view.height,
        entityHeight: view.activeEntity?.summary.height ?? null,
        accountHeight: account?.currentHeight ?? null,
        accountRoot: account?.currentFrame.accountStateRoot ?? null,
        balance: account && derived ? {
          signed: String(derived.outCollateral + derived.outPeerCredit - derived.inOwnCredit),
          ownCreditLimit: String(derived.ownCreditLimit),
          peerCreditLimit: String(derived.peerCreditLimit),
          inCapacity: String(derived.inCapacity),
          outCapacity: String(derived.outCapacity),
          pending: Boolean(account.pendingFrame),
          mempool: account.mempoolCount,
        } : null,
      };
    },
    { owner: ownerId.toLowerCase(), peer: peerId.toLowerCase() },
  );
}

type CreditProbe = Awaited<ReturnType<typeof directAccountProbe>>;

async function readRuntimePhase(page: Page) {
  return page.evaluate(() => {
    const env = (window as Window & { __xln?: WalletDebug }).__xln?.env();
    return {
      visibility: document.visibilityState,
      runtimeFramePhase: env?.infrastructure?.runtimeFramePhase ?? null,
      writerActive: Boolean(env?.infrastructure?.processingPromise),
      queuedWriters: env?.infrastructure?.queuedFrameWriters ?? 0,
      activeReaders: env?.infrastructure?.activeCommittedReaders ?? 0,
      outbox: env?.pendingNetworkOutputs?.length ?? 0,
    };
  });
}

async function recoveryEvidence(page: Page, wallet: StackWallet, peer: string, before: CreditProbe, lastPoll?: CreditProbe) {
  const after = lastPoll ?? await directAccountProbe(page, wallet.entityId, peer);
  const { signerId: beforeSigner, ...beforeView } = before;
  const { signerId: afterSigner, ...afterView } = after;
  const storage = await page.evaluate(async ({ owner, peer, vault, runtime }) => {
    const debug = (window as Window & { __xln?: WalletDebug }).__xln;
    const env = debug?.env();
    const adapter = debug?.adapter();
    if (!debug || !env || !adapter) return { available: false };
    const xln = await debug.xln();
    const path = `entity/${owner}/account/${peer}`;
    const [head, point, history] = await Promise.allSettled([
      xln.readPersistedStorageHead(env),
      adapter.read<CreditAccount>(path),
      adapter.read<CreditAccount['currentFrame'][]>(path + '/frames', { limit: 5 }),
    ]);
    const state = debug.store.getState();
    const account = point.status === 'fulfilled' ? point.value : null;
    const delta = account?.state.deltas.get(1);
    return {
      selectedEntityMatches: state.activeEntityId === owner,
      selectedVaultMatches: state.activeVaultId === vault,
      selectedRuntimeMatches: adapter.runtimeId === runtime,
      persistedHeight: head.status === 'fulfilled' ? head.value?.latestHeight ?? null : 'read failed',
      materializedHeight: head.status === 'fulfilled' ? head.value?.latestMaterializedHeight ?? null : 'read failed',
      pendingNetworkOutputs: env.pendingNetworkOutputs?.length ?? 0,
      point: account ? { height: account.currentHeight, root: account.currentFrame.accountStateRoot,
        usdcOffdelta: delta?.offdelta.toString() ?? null } : 'read failed',
      persistedFrames: history.status === 'fulfilled'
        ? history.value.map(frame => ({ height: frame.height, root: frame.accountStateRoot }))
        : 'read failed',
    };
  }, { owner: wallet.entityId, peer, vault: wallet.vaultId, runtime: wallet.runtimeId });
  return { before: beforeView, after: afterView, observedAt: lastPoll ? 'last assertion read' : 'after peer failure', sameSigner: beforeSigner !== null && beforeSigner === afterSigner, storage };
}

const directAccountBalance = async (page: Page, owner: string, peer: string) =>
  (await directAccountProbe(page, owner, peer)).balance;

async function openWithCredit(page: Page, ownId: string, friendId: string): Promise<void> {
  // Opens a direct bilateral Account and extends a 50 USDC credit line.
  await page.getByRole('button', { name: 'Open an Account', exact: true }).click();
  await page.getByTestId('open-account-target').fill(friendId);
  await page.getByTestId('open-account-credit').fill('50');
  await expect(page.getByTestId('open-account-submit')).toBeEnabled(WAIT);
  // Wait until the own runtime discovers the friend's gossiped non-hub profile, so its role is known.
  await expect
    .poll(
      () =>
        page.evaluate(
          async ({ self, target }) => {
            const adapter = (window as Window & { __xln?: { adapter(): RuntimeAdapter | null } }).__xln?.adapter();
            if (!adapter) return false;
            const view = await adapter.read<RuntimeAdapterViewFrame>('view-frame', { entityId: self });
            return view.entities.some(e => e.entityId.toLowerCase() === target && e.isHub === false);
          },
          { self: ownId, target: friendId.toLowerCase() },
        ),
      { ...WAIT, message: 'Bob discovers Alice before opening their direct account' },
    )
    .toBe(true);

  await page.getByTestId('open-account-submit').click();
}

test(
  'two unaffiliated wallets open a direct credit account through the UI and settle a commercial payment',
  { tag: '@functional' },
  async ({ browser, baseURL }) => {
    test.setTimeout(90_000);
    if (!baseURL) throw new Error('Wallet test URL missing');
    const aliceContext = await browser.newContext({ baseURL });
    const bobContext = await browser.newContext({ baseURL });
    const a = await aliceContext.newPage();
    const b = await bobContext.newPage();
    const errors: string[] = [];
    for (const page of [a, b]) page.on('pageerror', error => errors.push(error.message));

    try {
      const [alice, bob] = await Promise.all([enterStack(a), enterStack(b)]);
      expect(alice.entityId).not.toBe(bob.entityId);

      await flowStep('The seller opens an Account with the buyer and gives 50 USDC of credit.');
      await openWithCredit(b, bob.entityId, alice.entityId);

      // Both sides converge on the direct bilateral Account with 50 USDC credit from Bob to Alice.
      await expect
        .poll(() => directAccountBalance(b, bob.entityId, alice.entityId), { ...WAIT, message: 'Bob sees the 50 USDC credit line after opening' })
        .toEqual({
          signed: '0',
          ownCreditLimit: '0',
          peerCreditLimit: '50000000',
          inCapacity: '50000000',
          outCapacity: '0',
          pending: false,
          mempool: 0,
        });
      await expect
        .poll(() => directAccountBalance(a, alice.entityId, bob.entityId), { ...WAIT, message: 'Alice sees the 50 USDC credit line after opening' })
        .toEqual({
          signed: '0',
          ownCreditLimit: '50000000',
          peerCreditLimit: '0',
          inCapacity: '0',
          outCapacity: '50000000',
          pending: false,
          mempool: 0,
        });

      await flowStep('The buyer pays 20 USDC from the credit.');
      // Alice pays Bob 20 USDC directly over the credit line (0 routing fee).
      await expect(a.getByTestId('home-available')).toHaveText('$50.00', WAIT);
      await expect(a.getByTestId('home-credit')).toHaveText('$50.00');
      await expect(a.getByTestId('home-own-funds')).toHaveText('$0.00');
      await a.getByTestId('home-pay').click();
      await a.getByTestId('pay-to').fill(bob.entityId);
      await a.getByTestId('pay-amount').fill('20');
      await expect(a.getByTestId('pay-submit')).toBeEnabled(WAIT);
      const quote = a.getByTestId('pay-quote');
      await expect(quote).toHaveAttribute('data-fee-amount', '0');
      await expect(quote).toHaveAttribute('data-sender-amount', '20000000');
      await a.getByTestId('pay-submit').click();
      await flowStep('The buyer reads the receipt.');
      await a.getByTestId('receipt-open').click();
      await expect(a.getByTestId('receipt-kicker')).toHaveText('Paid', WAIT);
      await a.getByTestId('receipt-done').click();

      await flowStep('Compare both sides of the Account.');
      // Both peers must retain the exact money, authority and settled state after reload.
      const aliceAfterPayment = {
        signed: '-20000000',
        ownCreditLimit: '50000000',
        peerCreditLimit: '0',
        inCapacity: '20000000',
        outCapacity: '30000000',
        pending: false,
        mempool: 0,
      };
      const bobAfterPayment = {
        signed: '20000000',
        ownCreditLimit: '0',
        peerCreditLimit: '50000000',
        inCapacity: '30000000',
        outCapacity: '20000000',
        pending: false,
        mempool: 0,
      };
      // Capture the same reads used by the assertions without another storage read before reload.
      let beforeAlice!: CreditProbe;
      let beforeBob!: CreditProbe;
      await expect.poll(async () => (beforeAlice = await directAccountProbe(a, alice.entityId, bob.entityId)).balance, {
        ...WAIT, message: 'Alice sees the settled 20 USDC balance after payment',
      }).toEqual(aliceAfterPayment);
      await expect.poll(async () => (beforeBob = await directAccountProbe(b, bob.entityId, alice.entityId)).balance, {
        ...WAIT, message: 'Bob sees the settled 20 USDC balance after payment',
      }).toEqual(bobAfterPayment);

      await flowStep('The seller sees the exposure in Desk.');
      // Check Desk MML exposure ($10.00 = 0.5 * $20 unsecured commercial obligation).
      await b.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k');
      await b.getByTestId('palette-input').fill('desk');
      await b.getByRole('option', { name: 'Trading desk all accounts in one table', exact: true }).click();
      await expect(b.getByTestId('desk-revenue')).toContainText('$10.00', WAIT);

      await flowStep('Both reload and unlock.');
      // Reload both wallets and confirm the direct commercial obligation persists.
      await Promise.all([a.reload(), b.reload()]);
      await Promise.all([reopenStack(a, alice), reopenStack(b, bob)]);
      await expect(a.getByTestId('home-available')).toHaveText('$30.00', WAIT);
      await expect(a.getByTestId('home-credit')).toHaveText('$30.00');
      await expect(b.getByTestId('home-available')).toHaveText('$20.00', WAIT);
      await expect(b.getByTestId('home-own-funds')).toHaveText('$20.00');
      await expect(b.getByTestId('home-credit')).toHaveText('$0.00');
      let lastAlice: CreditProbe | undefined;
      let lastBob: CreditProbe | undefined;
      try {
        await expect.poll(async () => (lastAlice = await directAccountProbe(a, alice.entityId, bob.entityId)).balance, {
          ...WAIT, message: 'Alice sees the settled 20 USDC balance after reopening the wallet',
        }).toEqual(aliceAfterPayment);
        await expect.poll(async () => (lastBob = await directAccountProbe(b, bob.entityId, alice.entityId)).balance, {
          ...WAIT, message: 'Bob sees the settled 20 USDC balance after reopening the wallet',
        }).toEqual(bobAfterPayment);
      } catch (error) {
        // A pending browser read may still settle after expect.poll has timed out.
        const aliceAtFailure = lastAlice;
        const bobAtFailure = lastBob;
        type Sample = Partial<Pick<CreditProbe, 'accountHeight' | 'balance'>> | null;
        const numbers = (probe?: Sample) =>
          `${probe?.balance?.signed ?? '?'}/${probe?.accountHeight ?? '?'}/${probe?.balance ? Number(probe.balance.pending) : '?'}`;
        const side = (before: CreditProbe, last: CreditProbe | undefined, sampled?: Sample) =>
          `${numbers(before)}>${numbers(last ?? sampled)}${last ? '' : '*'}`;
        const recoveryLine = (aliceSample?: Sample, bobSample?: Sample) =>
          `CREDIT_REOPEN A=${side(beforeAlice, aliceAtFailure, aliceSample)} B=${side(beforeBob, bobAtFailure, bobSample)}`;
        // The overall test deadline may expire while the optional storage reads are in flight.
        const immediateLine = recoveryLine();
        process.stdout.write(immediateLine + '\n');
        const unavailable = new Promise<null>(resolve => {
          setTimeout(() => resolve(null), 5_000).unref();
        });
        const observe = async (page: Page, wallet: StackWallet, peer: string, before: CreditProbe, atFailure?: CreditProbe) => {
          const [phase, detail] = await Promise.allSettled([
            Promise.race([unavailable, readRuntimePhase(page)]),
            Promise.race([unavailable, recoveryEvidence(page, wallet, peer, before, atFailure)]),
          ]);
          const data = detail.status === 'fulfilled' ? detail.value : null;
          const { signerId: _signer, ...beforeView } = before;
          const { signerId: _afterSigner, ...lastView } = atFailure ?? {};
          return {
            before: beforeView, after: atFailure ? lastView : null,
            ...data,
            completedByFailure: Boolean(atFailure),
            immediate: phase.status === 'fulfilled' ? phase.value : null,
          };
        };
        const [aliceReport, bobReport] = await Promise.all([
          observe(a, alice, bob.entityId, beforeAlice, aliceAtFailure),
          observe(b, bob, alice.entityId, beforeBob, bobAtFailure),
        ]);
        const report = { alice: aliceReport, bob: bobReport };
        const sampledLine = recoveryLine(report.alice.after, report.bob.after);
        if (sampledLine !== immediateLine) process.stdout.write(sampledLine + '\n');
        const evidence = JSON.stringify(report);
        await test.info().attach('direct-credit-reopen-evidence.json', { contentType: 'application/json', body: evidence });
        console.error('DIRECT_CREDIT_REOPEN_EVIDENCE', evidence);
        throw error;
      }

      await flowStep('The buyer pays 1 USDC with Direct delivery: the wallet says when it is sent.');
      await b.getByTestId('home-receive').click();
      await b.getByTestId('receive-amount').fill('1');
      await expect(b.getByTestId('receive-paid')).toHaveCount(0);
      await a.getByTestId('home-pay').click();
      await a.getByTestId('pay-to').fill(bob.entityId);
      await a.getByTestId('pay-amount').fill('1');
      await a.getByRole('radio', { name: /^Direct/ }).check();
      await expect(a.getByTestId('pay-submit')).toBeEnabled(WAIT);
      await a.getByTestId('pay-submit').click();
      const notice = a.locator('.toast').filter({ hasText: 'Payment sent: 1 USDC.' });
      await expect(notice).toBeVisible(WAIT);
      // Its time starts again when the pointer leaves it, so only the change of the screen could remove it here.
      await notice.getByRole('button', { name: 'Dismiss notification' }).hover();
      await a.getByTestId('nav-activity').locator('visible=true').first().click();
      await expect(a.getByTestId('activity-search').locator('visible=true').first()).toBeVisible();
      await expect(notice).toBeVisible();
      const sent = a.getByTestId('activity-row').first();
      await expect(sent).toContainText('Sent', WAIT);
      await expect(sent).toContainText('done');
      await expect(b.getByTestId('receive-paid')).toContainText('Paid 1.00 USDC', WAIT);
      await b.getByTestId('receive-receipt').click();
      await expect(b.getByTestId('receipt-kicker')).toHaveText('Received');
      expect(errors).toEqual([]);
    } finally {
      await Promise.all([aliceContext.close(), bobContext.close()]);
    }
  },
);

test(
  'from Home a person raises the credit line of one friend in two presses, and both wallets show it',
  { tag: '@functional' },
  async ({ browser, baseURL }) => {
    test.setTimeout(90_000);
    if (!baseURL) throw new Error('Wallet test URL missing');
    const aliceContext = await browser.newContext({ baseURL });
    const bobContext = await browser.newContext({ baseURL });
    const a = await aliceContext.newPage();
    const b = await bobContext.newPage();
    const errors: string[] = [];
    for (const page of [a, b]) page.on('pageerror', error => errors.push(error.message));
    const friend = (page: Page, id: string) => page.locator(`[data-testid="account-row"][data-counterparty-id="${id.toLowerCase()}"]`);

    try {
      const [alice, bob] = await Promise.all([enterStack(a), enterStack(b)]);
      await flowStep('Bob opens an Account with Alice and gives 50 USDC of credit.');
      await openWithCredit(b, bob.entityId, alice.entityId);
      await expect
        .poll(async () => (await directAccountBalance(a, alice.entityId, bob.entityId))?.ownCreditLimit, { ...WAIT, message: 'Alice sees the first credit line' })
        .toBe('50000000');

      await flowStep('Bob opens the line of Alice on Home and presses the button that lets them owe more.');
      await b.getByTestId('nav-home').locator('visible=true').first().click();
      const row = friend(b, alice.entityId);
      await row.locator('.vv-press').first().click();
      await row.getByTestId('account-credit-lines').click();
      const form = b.getByTestId('extend-credit-inspector');
      await expect(form.getByTestId('extend-credit-loss')).toContainText('You can lose up to 50.00 USDC');

      await flowStep('Bob raises the line to 120 USDC and reads what can be lost.');
      await form.getByRole('button', { name: '+$100', exact: true }).click();
      await expect(form.getByTestId('credit-change-new')).toHaveText('150.00');
      await form.locator('input').fill('120');
      await expect(form.getByTestId('extend-credit-loss')).toContainText('You can lose up to 120.00 USDC');
      await form.getByTestId('extend-credit-submit').click();
      await expect(form).toHaveCount(0);
      await expect(b.getByTestId('manage-tab-extend')).toContainText('120 USDC', WAIT);
      await expect
        .poll(() => directAccountBalance(b, bob.entityId, alice.entityId), { ...WAIT, message: 'Bob holds the raised line, signed by both' })
        .toMatchObject({ peerCreditLimit: '120000000', signed: '0', pending: false, mempool: 0 });

      await flowStep('Alice sees the raised line in Manage and who can change it.');
      const back = friend(a, bob.entityId);
      await back.locator('.vv-press').first().click();
      await back.getByTestId('account-manage-open').click();
      await expect(a.getByTestId('manage-tab-credit')).toContainText('120 USDC', WAIT);
      await a.getByTestId('manage-tab-credit').click();
      await expect(a.getByTestId('credit-ask-person')).toBeVisible();
      expect((await directAccountBalance(a, alice.entityId, bob.entityId))?.ownCreditLimit).toBe('120000000');
      expect(errors).toEqual([]);
    } finally {
      await Promise.all([aliceContext.close(), bobContext.close()]);
    }
  },
);
