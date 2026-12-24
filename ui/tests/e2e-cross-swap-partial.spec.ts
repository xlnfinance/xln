/**
 * Cross-network swap that the market only partly fills, then closed by hand.
 *
 * The wallet sells more WETH on Testnet than the hub's best cross bid (a Tron
 * stablecoin) holds. The bid is consumed, the remainder rests in the hub's
 * public book, and "Cancel rest" closes the order: both legs settle at the
 * hub's committed fill, the remainder returns, and no hold or pull is left.
 *
 * The second test ends the same order without the hub's consent: the person
 * disputes the paying Account, and the two chains pay the same amounts. It
 * moves the clocks of the stand by days, so it runs last.
 */
import { expect, flowStep, test, type Page } from './test';
import { MaxUint256, formatUnits, parseEther, toQuantity, type JsonRpcProvider } from 'ethers';
import { Depository__factory } from '../../jurisdictions/typechain-types/factories/Depository.sol/Depository__factory';
import { crossJCarryAfter, crossJPullWindowEnd } from '../../core/extensions/cross-j/deadlines';
import { decodeUint512 } from '../../core/protocol/crypto/abi-money';
import { ladderHashForPull } from '../../core/protocol/htlc/registry-slot';
import { privateChain } from './dispute-chain';
import { manageDispute } from './dispute-wallet';
import type { RuntimeAdapterViewFrame, RuntimeReplica, XLNModule } from '../../core/node/api/public/runtime-module';
import type { RuntimeAdapter } from '../../core/node/api/runtime-adapter/types';
import { getSwapLotScaleForDecimals, requantizeRemainingSwapAtPriceForDimensions } from '../../core/books/swap';
import { safeStringify } from '../../core/protocol/serialization';
import { enterStack, readWalletCheckpoint } from './stack';
import { expectBilateralCommit, waitForOpeningHub } from './cross-account';

type DebugWindow = Window & {
  __xln?: { env(): RuntimeReplica | null; adapter(): RuntimeAdapter | null; xln(): Promise<XLNModule> };
};
type AccountDoc = NonNullable<RuntimeAdapterViewFrame['activeEntity']>['accounts']['items'][number];
type Leg = { entityId: string; hubId: string; tokenId: number };
type Level = { price: string; size: string; orderIds: string[] };
type Book = { pairId: string; bids: Level[]; asks: Level[] };

const WETH = 2;
/** Six-decimal Tron stablecoins the hub quotes against Testnet WETH. */
const RECEIVE_TOKENS = [
  { tokenId: 1, symbol: 'USDC' },
  { tokenId: 3, symbol: 'USDT' },
] as const;
const WETH_LOT = getSwapLotScaleForDecimals(18);
const REMAINDER = 2_000_000_000_000_000_000n; // 2 WETH beyond the best bid
const FAUCET_SPARE = 1_000_000_000_000_000_000n; // keep a positive balance even while the full offer is held
const PRICE_SCALE = 10_000n;
const MAX_FILL_RATIO = 65_535n;

/** Committed balance, holds and pulls of one leg plus the owner's route view. */
const readLeg = (page: Page, leg: Leg, atHeight?: number) =>
  page.evaluate(
    async ({ entityId, hubId, tokenId, atHeight }) => {
      const debug = (window as DebugWindow).__xln;
      const env = debug?.env();
      const adapter = debug?.adapter();
      if (!debug || !env || !adapter) throw new Error('Wallet diagnostics unavailable');
      const xln = await debug.xln();
      const account = await adapter.read<AccountDoc>(
        `entity/${entityId}/account/${hubId}`,
        atHeight === undefined ? undefined : { atHeight },
      );
      const delta = account.state.deltas.get(tokenId);
      const derived = delta ? xln.deriveDelta(delta, xln.isLeftEntity(entityId, hubId)) : null;
      const core = await adapter.read<NonNullable<RuntimeAdapterViewFrame['activeEntity']>['core']>(
        `entity/${entityId}`,
        atHeight === undefined ? undefined : { atHeight },
      );
      return {
        height: account.currentHeight,
        maxRebalanceFeeBps: account.creditorPolicy?.maxRebalanceFeeBps,
        root: account.currentFrame.accountStateRoot,
        owned: derived ? String(derived.outCollateral + derived.outPeerCredit - derived.inOwnCredit) : '0',
        inCapacity: derived ? String(derived.inCapacity) : '0',
        holds: derived ? String(derived.outTotalHold + derived.inTotalHold) : '0',
        pending: Boolean(account.pendingFrame),
        mempool: account.mempoolCount,
        pulls: account.state.pulls?.size ?? 0,
        routes: [...(core.crossJurisdictionSwaps?.values() ?? [])].map(route => ({
          orderId: route.orderId,
          status: route.status,
          filledSource: String((route.source.amount * BigInt(route.cumulativeFillRatio ?? 0)) / 65_535n),
          filledTarget: String((route.target.amount * BigInt(route.cumulativeFillRatio ?? 0)) / 65_535n),
        })),
      };
    },
    { ...leg, atHeight },
  );

type LegSnapshot = Awaited<ReturnType<typeof readLeg>>;

/** This swap runs with manual collateral. Check every signed frame on both legs. */
async function expectManualRebalance(page: Page, leg: Leg, before: LegSnapshot, after: LegSnapshot) {
  expect(after.maxRebalanceFeeBps).toBe(0);
  expect(after.height).toBeGreaterThan(before.height);
  const frames = await page.evaluate(
    async ({ entityId, hubId, fromHeight, toHeight }) => {
      const debug = (window as DebugWindow).__xln;
      const env = debug?.env();
      if (!debug || !env) throw new Error('Wallet diagnostics unavailable');
      const history = await (
        await debug.xln()
      ).readPersistedAccountFrameHistory(env, entityId, hubId, toHeight, { maxAccountHeight: toHeight });
      return history.filter(frame => frame.height > fromHeight).map(frame => ({
        height: frame.height,
        requests: frame.accountTxs.map(tx => tx.type).filter(type =>
          type === 'request_collateral' || type === 'rebalance_refund'),
      }));
    },
    { ...leg, fromHeight: before.height, toHeight: after.height },
  );
  expect(frames.sort((a, b) => a.height - b.height)).toEqual(
    Array.from({ length: after.height - before.height }, (_, i) => ({ height: before.height + i + 1, requests: [] })),
  );
}

async function stackIds(page: Page) {
  const hubs = (await (await page.request.get('/api/hubs')).json()) as {
    hubs: { name: string; entityId: string; metadata?: { jurisdiction?: { chainId?: number } } }[];
  };
  const catalog = (await (await page.request.get('/api/jurisdictions')).json()) as {
    jurisdictions: Record<string, { chainId: number; contracts: { depository: string } }>;
  };
  // Each hub serves its own public book; the wallet origin proxies only the primary one.
  const health = (await (await page.request.get('/api/health')).json()) as { hubs: { name: string; apiUrl: string }[] };
  const apiUrl = (name: string) => {
    const found = health.hubs.find(entry => entry.name === name);
    if (!found) throw new Error(`${name} API unavailable`);
    return found.apiUrl;
  };
  const hub = (name: string, chainId: number) => {
    const found = hubs.hubs.find(entry => entry.name === name && entry.metadata?.jurisdiction?.chainId === chainId);
    if (!found) throw new Error(`${name} on chain ${chainId} unavailable`);
    return found.entityId.toLowerCase();
  };
  const depository = (chainId: number) => {
    const found = Object.values(catalog.jurisdictions).find(entry => entry.chainId === chainId);
    if (!found) throw new Error(`Chain ${chainId} unavailable`);
    return found.contracts.depository.toLowerCase();
  };
  const pairId = (tokenId: number) =>
    `cross:stack:31337:${depository(31337)}:${WETH}/stack:31338:${depository(31338)}:${tokenId}`;
  // Each Testnet hub quotes cross routes into its same-named Tron sibling.
  const routes = ['H1', 'H2', 'H3'].map(name => ({
    name,
    apiUrl: apiUrl(name),
    sourceHubId: hub(name, 31337),
    targetHubId: hub(name, 31338),
  }));
  return { routes, pairId };
}

/** The hub's public cross book; observation only, never a trade. */
async function readBook(page: Page, apiUrl: string, hubId: string, pairId: string): Promise<Book> {
  const response = await page.request.get(
    `${apiUrl}/api/market/snapshots?hubEntityId=${hubId}&pair=${encodeURIComponent(pairId)}&depth=10`,
  );
  expect(response.ok()).toBe(true);
  const payload = (await response.json()) as { snapshots: Book[] };
  const book = payload.snapshots.find(snapshot => snapshot.pairId === pairId);
  if (!book) throw new Error(`Hub publishes no book for ${pairId}`);
  return book;
}

/** Receive WETH from the hub over a credit line the wallet grants first. */
async function faucetWeth(page: Page, hubId: string, amount: string, severalHubs: boolean) {
  await flowStep(`Get ${amount} test WETH.`);
  await page.getByTestId('nav-manage').locator('visible=true').first().click();
  await page.getByTestId('manage-assets').click();
  if (severalHubs) await page.getByTestId('faucet-hub').selectOption(hubId);
  await page.getByTestId('faucets').getByRole('button', { name: 'WETH', exact: true }).click();
  await page.getByTestId('faucet-amount').fill(amount);
  const spectrum = page.getByTestId('receive-spectrum');
  if (await spectrum.isVisible()) {
    await page.getByRole('button', { name: '0% collateral', exact: true }).click();
    await page.getByTestId('receive-spectrum-confirm').click();
    await expect(spectrum).toHaveCount(0, { timeout: 15_000 });
  }
  await expect(page.getByTestId('faucet-offchain')).toBeEnabled();
  await page.getByTestId('faucet-offchain').click();
}

/** The committed dispute of one Account, and the Pull of the order while the wallet has it. */
const readDispute = (page: Page, leg: Leg, orderId: string) =>
  page.evaluate(
    async ({ entityId, hubId, orderId }) => {
      const adapter = (window as DebugWindow).__xln?.adapter();
      if (!adapter) throw new Error('Wallet diagnostics unavailable');
      const account = await adapter.read<AccountDoc>(`entity/${entityId}/account/${hubId}`);
      const core = await adapter.read<NonNullable<RuntimeAdapterViewFrame['activeEntity']>['core']>(`entity/${entityId}`);
      const pull = [...(core.crossJurisdictionSwaps?.values() ?? [])].find(route => route.orderId === orderId)?.targetPull;
      const depository = core.config.jurisdiction?.depositoryAddress;
      if (!depository) throw new Error('Dispute network unavailable');
      const dispute = account.activeDispute;
      return {
        signerId: core.signerId,
        depository,
        pull: pull ? { fullHash: pull.fullHash, partialRoot: pull.partialRoot } : null,
        startedAt: dispute?.observedOnChain ? (dispute.disputeStartTimestamp ?? 0) : 0,
        timeout: dispute?.disputeTimeout ?? 0,
        closed: account.status === 'disputed' && !dispute,
      };
    },
    { ...leg, orderId },
  );

/** The days of a dispute pass on both chains and in the wallet. The hub keeps its own clock. */
async function passTo(page: Page, second: number, chains: JsonRpcProvider[]) {
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  try {
    for (const chain of chains) {
      await chain.send('evm_setNextBlockTimestamp', [second]);
      await chain.send('evm_mine', []);
    }
    await page.clock.fastForward(second * 1000 - (await page.evaluate(() => Date.now())));
  } finally {
    await page.clock.resume();
  }
}

/** One command in the paying Account. The wallet does the rest on both networks. */
async function disputeToTheMoney(
  page: Page,
  baseURL: string | undefined,
  orderId: string,
  sides: { leg: Leg; chainId: 31337 | 31338; owed: bigint }[],
) {
  const chains = sides.map(({ chainId }) => privateChain(baseURL, chainId));
  try {
    const parts = await Promise.all(
      sides.map(async ({ leg, owed }, index) => {
        const chain = chains[index]!;
        const { signerId, depository, pull } = await readDispute(page, leg, orderId);
        if (!pull) throw new Error(`Cross order has no Pull: ${orderId}`);
        // A mined transfer: a balance written past the blocks breaks every state proof of the watchers.
        const funder = (await chain.send('eth_accounts', []) as string[]).at(-1);
        const funding = await chain.send('eth_sendTransaction', [{ from: funder, to: signerId, value: toQuantity(parseEther('1')) }]);
        await chain.waitForTransaction(funding);
        const contract = Depository__factory.connect(depository, chain);
        return {
          leg,
          owed,
          ratio: () => contract.hashLadderReveals(ladderHashForPull(pull), MaxUint256),
          /** What the chain has paid the person plus what it records as a debt of the hub. */
          received: async () => {
            const debts = await contract.queryFilter(contract.filters.DebtCreated(leg.hubId, leg.entityId, leg.tokenId));
            const open = await Promise.all(
              debts.map(({ args }) => contract._debts(leg.hubId, leg.tokenId, args.debtIndex)),
            );
            const reserve = await contract._reserves(leg.entityId, leg.tokenId);
            return open.reduce((sum, debt) => sum + decodeUint512(debt.amount), reserve);
          },
        };
      }),
    );
    const [paying, receiving] = parts;
    if (!paying || !receiving) throw new Error('Cross dispute needs both networks');
    const disputes = () => Promise.all(parts.map(({ leg }) => readDispute(page, leg, orderId)));
    expect(await Promise.all(parts.map(part => part.received()))).toEqual([0n, 0n]);

    await flowStep('Open the paying Account and start a dispute.');
    await page.getByTestId('nav-home').locator('visible=true').first().click();
    await page.locator(`[data-testid="account-row"][data-counterparty-id="${paying.leg.hubId}"]`).click();
    await manageDispute(page);
    await page.getByTestId('dispute-prepare').click();
    await page.getByTestId('dispute-prepare-confirm').click();
    await flowStep('The wallet starts the dispute on the other network too.');
    await expect
      .poll(async () => (await disputes()).every(({ startedAt }) => startedAt > 0), { timeout: 60_000 })
      .toBe(true);
    await expect(page.getByTestId('account-dispute-state')).toContainText('in the Jurisdiction');

    await flowStep('The hub shows on the paying network how much it sold.');
    await expect.poll(paying.ratio, { timeout: 60_000 }).toBeGreaterThan(0n);
    const sold = await paying.ratio();
    expect(await receiving.ratio()).toBe(0n);

    await flowStep('Two days later the wallet takes this proof to the other network.');
    const started = await disputes();
    await passTo(page, crossJCarryAfter(started[1]!.startedAt) + 2, chains);
    await expect.poll(receiving.ratio, { timeout: 45_000 }).toBe(sold);

    await flowStep('The windows end, and the wallet closes both Accounts.');
    // The longest wait of the contract: the window of the Pulls, then the answer of the other side.
    const closing = started.map(({ startedAt, timeout }) => crossJPullWindowEnd(false, startedAt) + timeout - startedAt + 2);
    await passTo(page, Math.max(...closing), chains);
    await expect
      .poll(async () => (await disputes()).map(({ closed }) => closed), { timeout: 60_000 })
      .toEqual([true, true]);

    await flowStep('Check the money on both networks.');
    expect(await Promise.all(parts.map(part => part.received()))).toEqual(parts.map(({ owed }) => owed));
    for (const { leg } of parts) expect(await readLeg(page, leg)).toMatchObject({ holds: '0', pulls: 0, pending: false });
    await expect(page.getByTestId('account-dispute-state')).toHaveText(
      'Dispute finalized. This account is permanently closed.',
    );
  } finally {
    for (const chain of chains) chain.destroy();
  }
}

const sellMoreThanTheBid =
  (end: 'cancel' | 'dispute') =>
  async ({ page, baseURL }: { page: Page; baseURL: string | undefined }) => {
    test.setTimeout(end === 'cancel' ? 120_000 : 180_000);
    if (end === 'dispute') await page.clock.install();
    const errors: string[] = [];
    const consoleErrors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      if (message.type() === 'error') consoleErrors.push(message.text());
    });
    const started = Date.now();
    await flowStep('Read the public offers of both networks.');
    const { routes, pairId } = await stackIds(page);
    // The first hub, then Tron stablecoin, whose book still bids for Testnet WETH.
    const candidates = routes.flatMap(route => RECEIVE_TOKENS.map(receive => ({ ...route, receive })));
    const books = await Promise.all(
      candidates.map(candidate =>
        readBook(page, candidate.apiUrl, candidate.sourceHubId, pairId(candidate.receive.tokenId)),
      ),
    );
    const index = books.findIndex(book => book.bids.length > 0);
    const chosen = candidates[index];
    const bid = books[index]?.bids[0];
    if (!chosen || !bid) throw new Error(`No live WETH cross bid on any hub: ${safeStringify(books)}`);
    const { name: hubName, apiUrl, sourceHubId, targetHubId, receive } = chosen;
    const bidPrice = BigInt(bid.price);
    const bidWeth = BigInt(bid.size) * WETH_LOT;
    const take = requantizeRemainingSwapAtPriceForDimensions(WETH, receive.tokenId, bidWeth + REMAINDER, bidPrice, {
      giveTokenDecimals: 18,
      wantTokenDecimals: 6,
    });
    if (!take) throw new Error('Order cannot execute at the best bid');
    expect(take.effectiveGive).toBe(bidWeth + REMAINDER);
    // The book executes exactly the bid; both legs then settle at the uint16
    // ladder ratio: the smallest r with floor(want * r / 65535) >= executed
    // target, each leg claiming floor(total * r / 65535). The hub absorbs the step.
    const executedTarget = (bidWeth * bidPrice * 10n ** 6n) / (PRICE_SCALE * 10n ** 18n);
    let ratio = (executedTarget * MAX_FILL_RATIO + take.effectiveWant - 1n) / take.effectiveWant;
    while (ratio > 0n && (take.effectiveWant * (ratio - 1n)) / MAX_FILL_RATIO >= executedTarget) ratio -= 1n;
    const expectedFilledSource = (take.effectiveGive * ratio) / MAX_FILL_RATIO;
    const expectedFilledTarget = (take.effectiveWant * ratio) / MAX_FILL_RATIO;
    console.log(
      'CROSS_PARTIAL_BOOK',
      safeStringify({ hubName, receive, bid, bidWeth, take, ratio, expectedFilledSource, expectedFilledTarget }),
    );

    const wallet = await enterStack(page, undefined, { manualCollateral: true });
    const source: Leg = { entityId: wallet.entityId, hubId: sourceHubId, tokenId: WETH };
    const opened = (await readWalletCheckpoint(page)).accounts.some(account =>
      [account.leftEntity, account.rightEntity].includes(sourceHubId),
    );
    if (!opened) {
      await page.getByRole('button', { name: 'Connect another account', exact: true }).click();
      const sheet = page.getByRole('dialog', { name: 'Open account', exact: true });
      await sheet.getByPlaceholder('or paste an entity id, 0x…').fill(sourceHubId);
      await sheet.getByRole('button', { name: 'Open account', exact: true }).click();
      await expect(page.getByTestId('account-row')).toHaveCount(2, { timeout: 20_000 });
    }
    await faucetWeth(page, sourceHubId, formatUnits(take.effectiveGive + FAUCET_SPARE, 18), !opened);
    await expect
      .poll(async () => BigInt((await readLeg(page, source)).owned) >= take.effectiveGive, { timeout: 20_000 })
      .toBe(true);

    await flowStep('Open Swap across networks.');
    await page.getByTestId('nav-home').locator('visible=true').first().click();
    await page.getByTestId('home-swap').click();
    if (!opened) await page.locator('.chips').getByRole('button', { name: hubName, exact: true }).click();
    await page.getByRole('button', { name: 'Across networks', exact: true }).click();
    const targetOwner = page.locator('.kv').filter({ hasText: 'Your other account' }).locator('select');
    const targetEntityId = await targetOwner.inputValue();
    expect(targetEntityId).not.toBe(wallet.entityId);
    const openingHubId = await waitForOpeningHub(page, targetEntityId, receive.tokenId);
    const openingLeg = { entityId: targetEntityId, hubId: openingHubId, tokenId: receive.tokenId };
    const opening = await readLeg(page, openingLeg);
    const initialCapacity = 50_000n * 1_000_000n;
    expect(opening).toMatchObject({
      owned: '0',
      inCapacity: String(initialCapacity),
      holds: '0',
      pending: false,
      mempool: 0,
      pulls: 0,
      routes: [],
    });
    const effectiveOpeningCapacity = targetHubId === openingHubId ? initialCapacity : 0n;
    const needsTargetCredit = take.effectiveWant > effectiveOpeningCapacity;
    const givePicker = page.getByTestId('swap-give').locator('..').getByRole('button').first();
    const wantPicker = page.getByTestId('swap-want').locator('..').getByRole('button').first();
    await flowStep('Choose WETH to sell and the token to receive.');
    // Cross Flip reverses both jurisdictions and owners. This scenario keeps
    // its funded source leg and changes only the asset being sold.
    await givePicker.click();
    await page.getByRole('option', { name: /^WETH/ }).click();
    await expect(givePicker).toContainText('WETH');
    if (!(await wantPicker.innerText()).includes(receive.symbol)) {
      await wantPicker.click();
      await page.getByRole('option', { name: new RegExp(`^${receive.symbol}`) }).click();
    }
    await expect(wantPicker).toContainText(receive.symbol);
    expect((await readWalletCheckpoint(page)).entityId).toBe(wallet.entityId);
    await flowStep('Choose the hub there and enter more than the offer holds.');
    await expect(targetOwner).toHaveValue(targetEntityId);
    await page.locator('.kv').filter({ hasText: 'Hub there' }).locator('select').selectOption(targetHubId);
    await page.getByTestId('swap-give').fill(formatUnits(take.effectiveGive, 18));
    await page.getByTestId('swap-want').fill(formatUnits(take.effectiveWant, 6));
    const target: Leg = { entityId: targetEntityId, hubId: targetHubId, tokenId: receive.tokenId };
    await expect(
      page.getByText(
        needsTargetCredit
          ? `To receive this, you let ${hubName} owe you up to`
          : `account with ${hubName} is ready to receive ${receive.symbol}`,
        { exact: false },
      ),
    ).toBeVisible();
    await expect(page.getByTestId('swap-submit')).toBeEnabled();
    // This wallet never asked for network coins, so it is told about both networks before it signs.
    await expect(page.getByTestId('gas-warning')).toHaveCount(2);
    await expect(page.getByTestId('gas-warning').first()).toContainText('settle the swap there yourself');
    const sourceBefore = await readLeg(page, source);
    expect(sourceBefore.routes).toEqual([]);
    // Editing must neither raise the signed opening limit nor open another hub.
    const hubsBeforeSubmit = await page.evaluate(entityId => {
      const env = (window as DebugWindow).__xln?.env();
      const replica = env && [...env.state.eReplicas.values()].find(entry => entry.entityId === entityId);
      if (!replica) throw new Error(`Target owner missing: ${entityId}`);
      return [...replica.state.accounts.keys()];
    }, targetEntityId);
    expect(hubsBeforeSubmit).toEqual([openingHubId]);
    expect(await readLeg(page, openingLeg)).toEqual(opening);
    console.log('CROSS_PARTIAL_READY_MS', Date.now() - started);
    await flowStep('Sign the cross-swap: a part fills, the rest waits.');
    await page.getByTestId('swap-submit').click();

    const row = page.getByTestId('cross-order-row');
    await expect(row).toHaveCount(1, { timeout: 20_000 });
    const orderId = await row.getAttribute('data-order-id');
    if (!orderId) throw new Error('Cross order row has no order id');
    // Inspect the actual persisted target just before the paired intent. Live
    // balances may already be locked; they are not a preparation oracle.
    const preparedHeight = await page.evaluate(
      async ({ orderId, targetId, sourceId }) => {
        const debug = (window as DebugWindow).__xln;
        const env = debug?.env();
        if (!debug || !env) throw new Error('Wallet recovery diagnostics unavailable');
        const xln = await debug.xln();
        const latest = await xln.getPersistedLatestHeight(env);
        for (let height = 1; height <= latest; height++) {
          const frame = await xln.readPersistedStorageFrameRecord(env, height);
          if (!frame?.frameHash) throw new Error(`Accepted WAL frame missing: ${height}`);
          const owners = frame.runtimeInput.entityInputs.flatMap(input =>
            (input.entityTxs ?? []).flatMap(tx =>
              tx.type === 'prepareCrossJurisdictionSwap' && tx.data.route.orderId === orderId ? [input.entityId] : [],
            ),
          );
          if (owners.length === 0) continue;
          if (height < 2 || owners.length !== 2 || owners[0] !== targetId || owners[1] !== sourceId)
            throw new Error(`Paired intent order invalid: ${height}:${owners.join(',')}`);
          return height - 1;
        }
        throw new Error(`Accepted cross intent missing: ${orderId}`);
      },
      { orderId, targetId: target.entityId, sourceId: source.entityId },
    );
    const targetBefore = await readLeg(page, target, preparedHeight);
    expect(targetBefore.owned).toBe('0');
    expect(targetBefore.inCapacity).toBe((needsTargetCredit ? take.effectiveWant : effectiveOpeningCapacity).toString());
    expect(targetBefore.holds).toBe('0');
    expect(targetBefore.routes).toEqual([]);
    await flowStep('Check that the rest waits in the book.');
    // The hub consumed the whole bid; the wallet's remainder rests in its book.
    let remainderLots = 0n;
    await expect
      .poll(
        async () => {
          const book = await readBook(page, apiUrl, sourceHubId, pairId(receive.tokenId));
          const own = book.asks.find(level => level.orderIds.some(id => id.endsWith(`:${orderId}`)));
          remainderLots = BigInt(own?.size ?? '0');
          return {
            bidConsumed: !book.bids.some(level => level.orderIds.some(id => bid.orderIds.includes(id))),
            resting: remainderLots > 0n,
          };
        },
        { timeout: 30_000 },
      )
      .toEqual({ bidConsumed: true, resting: true });
    expect(remainderLots * WETH_LOT).toBeLessThanOrEqual(REMAINDER);
    console.log('CROSS_PARTIAL_MATCHED_MS', Date.now() - started, remainderLots);
    // Fill progress stays hub-internal until the close: the wallet still holds
    // the whole order on both legs.
    // Only live account reads expose the fee cap. Historical frames below prove what was actually charged.
    const [sourceOpen, targetOpen] = await Promise.all([readLeg(page, source), readLeg(page, target)]);
    expect(BigInt(sourceOpen.holds)).toBe(take.effectiveGive);
    expect(sourceOpen.maxRebalanceFeeBps).toBe(0);
    expect(targetOpen.maxRebalanceFeeBps).toBe(0);

    await expect(row).toContainText('How much was traded is known when the order closes.');
    if (end === 'dispute') {
      await disputeToTheMoney(page, baseURL, orderId, [
        { leg: source, chainId: 31337, owed: BigInt(sourceBefore.owned) - expectedFilledSource },
        { leg: target, chainId: 31338, owed: BigInt(targetBefore.owned) + expectedFilledTarget },
      ]);
      expect(errors).toEqual([]);
      return;
    }

    await flowStep('Open the other network: the same order stands there. Cancel the rest.');
    const visible = (id: string) => page.getByTestId(id).locator('visible=true').first();
    await visible('nav-home').click();
    await visible('entity-switcher-trigger').click();
    await page.locator(`[data-testid="entity-switcher-entity"][data-entity-id="${targetEntityId}"]`).click();
    await expect(visible('entity-switcher-trigger')).toHaveAttribute('data-entity-id', targetEntityId);
    await page.getByTestId('home-swap').click();
    await expect(row).toHaveAttribute('data-order-id', orderId);
    await expect(row).toContainText(/[\d.]+ WETH on .+ for [\d.]+ \w+ on /);
    // Cancel the rest: the hub closes the order at its committed fill, and the paying Entity asks for it.
    await row.getByTestId('cross-order-cancel-clear').click();
    await expect(page.getByText(/^Swap across networks finished\. You received [\d.,]+ \w+ here\.$/)).toBeVisible({ timeout: 45_000 });
    await expect
      .poll(
        async () => {
          const [s, t] = await Promise.all([readLeg(page, source), readLeg(page, target)]);
          return [s, t].map(leg => ({
            status: leg.routes.find(entry => entry.orderId === orderId)?.status,
            holds: leg.holds,
            pulls: leg.pulls,
            pending: leg.pending,
            mempool: leg.mempool,
          }));
        },
        { timeout: 45_000 },
      )
      .toEqual([
        { status: 'settled', holds: '0', pulls: 0, pending: false, mempool: 0 },
        { status: 'settled', holds: '0', pulls: 0, pending: false, mempool: 0 },
      ]);
    await expect(page.getByTestId('cross-order-row')).toHaveCount(0);
    await flowStep('Check the exact amounts on both networks.');
    // The remainder was cancelled. Removing a row cannot establish a full fill.
    await expect(page.getByText(/settled in [0-9.]+s/i)).toHaveCount(0);
    const book = await readBook(page, apiUrl, sourceHubId, pairId(receive.tokenId));
    expect(book.asks.some(level => level.orderIds.some(id => id.endsWith(`:${orderId}`)))).toBe(false);

    const [sourceAfter, targetAfter] = await Promise.all([readLeg(page, source), readLeg(page, target)]);
    const settled = sourceAfter.routes.find(entry => entry.orderId === orderId);
    expect(settled).toEqual({
      orderId,
      status: 'settled',
      filledSource: expectedFilledSource.toString(),
      filledTarget: expectedFilledTarget.toString(),
    });
    expect(targetAfter.routes.find(entry => entry.orderId === orderId)).toEqual(settled);
    await Promise.all([
      expectManualRebalance(page, source, sourceBefore, sourceAfter),
      expectManualRebalance(page, target, targetBefore, targetAfter),
    ]);
    // No paid collateral was authorized. Only the filled part leaves, and the target receives it in full.
    expect(BigInt(sourceBefore.owned) - BigInt(sourceAfter.owned)).toBe(expectedFilledSource);
    expect(BigInt(targetAfter.owned) - BigInt(targetBefore.owned)).toBe(expectedFilledTarget);
    // Compare current replicas: J finality may advance after the close snapshot.
    // The independent exact close economics above must still hold.
    const bilateral = await Promise.all([
      expectBilateralCommit(page, hubName, source),
      expectBilateralCommit(page, hubName, target),
    ]);
    expect(errors).toEqual([]);
    expect(consoleErrors).toEqual([]);
    console.log(
      'CROSS_PARTIAL_CLEARED',
      Date.now() - started,
      safeStringify({
        route: settled,
        remainderLots,
        sourceBefore,
        sourceAfter,
        targetBefore,
        targetAfter,
        bilateral,
        errors,
        consoleErrors,
      }),
    );
  };

test(
  'partly filled cross-network swap closes manually with exact legs on both chains',
  { tag: '@functional' },
  sellMoreThanTheBid('cancel'),
);

test(
  'a dispute of the paying Account brings the money of a partly filled cross-network swap on both chains',
  { tag: '@functional' },
  sellMoreThanTheBid('dispute'),
);
