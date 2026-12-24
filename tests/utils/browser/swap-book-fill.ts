import { flowStep } from '../flow/recorder.mts';
import { expectManualSwapHistory, fundManualSwapAccount, readAccountCommit } from './swap-account-evidence';
import { expect, type Page, type TestInfo, type Request } from '../../global-setup.mts';
import { parseUnits } from 'ethers';
import { safeStringify } from '../../../core/protocol/serialization';
import { deriveSwapFillPolicyFee } from '../../../core/account/swap/swap-net-authorization';
import { readAccount, readOrders, expectDeliveryDrained, readTicket, ticketAtBestLevel, type DebugWindow } from '../../../ui/tests/swap-evidence';
import { choose } from '../../../ui/tests/wallet-ui';
import { API_BASE_URL } from '../e2e-baseline';

/** Notes every set of new order notices from now on, so a notice that a fill replaces at once is not missed. */
const watchOrderNotices = (page: Page) => page.evaluateHandle(() => {
  const rows = () => [...document.querySelectorAll('.toasts > .toast')];
  const earlier = new Set(rows());
  const seen: string[][] = [];
  const observer = new MutationObserver(() => {
    const shown = rows().filter(row => !earlier.has(row)).map(row => row.textContent ?? '').filter(text => /\border\b/i.test(text));
    if (shown.length > 0 && shown.join('\n') !== seen.at(-1)?.join('\n')) seen.push(shown);
  });
  observer.observe(document.body, { childList: true, subtree: true });
  return { seen, stop: () => observer.disconnect() };
});

/** One actual book click must bind the ticket, signed fill, balances and both Account owners. */
export async function verifyBookFill(page: Page, info: TestInfo, entityId: string, side: 'ask' | 'bid') {
  const funded = await fundManualSwapAccount(page, side === 'bid');
  expect(funded.entityId).toBe(entityId);
  return executeBookFill(page, info, entityId, funded.hubId, side);
}

/** The second trade uses the existing Account; no faucet or replacement identity is allowed here. */
export async function executeBookFill(
  page: Page,
  info: TestInfo,
  entityId: string,
  hubId: string,
  side: 'ask' | 'bid',
  hubName?: string,
) {
  await flowStep('Take the best price from the book and swap.');
  await page.getByTestId('home-swap').click();
  const book = page.getByTestId('orderbook').locator('visible=true').first();
  if (hubName) {
    await choose(page.getByTestId('swap-hub'), hubId);
    await expect(book.locator('.bk-head .caps')).toHaveText(`WETH/USDC · ${hubName}`);
  }
  await expect(book).toHaveAttribute('data-status', 'live');
  const ask = side === 'ask' ? book.getByTestId('book-row-ask').last() : book.getByTestId('book-row-bid').first();
  await expect(ask).toBeVisible();
  const displayedPrice = await ask.locator('.bk-price').innerText();
  const priceTicks = parseUnits(displayedPrice.replaceAll(',', ''), 4);
  expect(priceTicks).toBeGreaterThan(0n);
  await ticketAtBestLevel(page, side);
  const giveTokenId = side === 'ask' ? 1 : 2;
  const wantTokenId = side === 'ask' ? 2 : 1;
  const ticket = { giveTokenId, wantTokenId, ...await readTicket(page, side) };
  const prepared = await page.evaluate(async amounts => {
    const debug = (window as DebugWindow).__xln;
    if (!debug) throw new Error('SWAP_DIAGNOSTICS_MISSING');
    const xln = await debug.xln();
    const order = xln.prepareSwapOrder(
      amounts.giveTokenId,
      amounts.wantTokenId,
      BigInt(amounts.give),
      BigInt(amounts.want),
    );
    if (!order) throw new Error('SWAP_PREPARATION_FAILED');
    return {
      give: order.effectiveGive.toString(),
      want: order.effectiveWant.toString(),
      priceTicks: order.priceTicks.toString(),
    };
  }, ticket);
  expect(prepared.priceTicks).toBe(String(priceTicks));
  expect(parseUnits(await page.getByTestId('swap-limit-price').inputValue(), 4)).toBe(priceTicks);
  const feeBps = Number(await page.getByTestId('swap-hub-fee').getAttribute('data-fee-bps'));
  expect(feeBps).toBeGreaterThan(0);
  const before = await readAccount(page, hubId);
  const priorOrders = await readOrders(page, hubId);
  const priorIds = new Set(priorOrders.items.map(order => order.offerId));
  expect(before.offers).toBe(0);
  const submit = page.getByTestId('swap-submit');
  await expect(submit).toBeEnabled();
  const started = Date.now();
  const rpcRequests: Array<{ atMs: number; path: string }> = [];
  const onRequest = (request: Request): void => {
    const path = new URL(request.url()).pathname;
    if (/^\/rpc\d*$/.test(path)) rpcRequests.push({ atMs: Date.now() - started, path });
  };
  page.on('request', onRequest);
  try {
    const notices = await watchOrderNotices(page);
    await submit.click();
    let after = before;
    await expect
      .poll(
        async () => {
          after = await readAccount(page, hubId);
          return {
            received:
              side === 'ask' ? BigInt(after.weth) > BigInt(before.weth) : BigInt(after.usdc) > BigInt(before.usdc),
            pending: after.pending,
            mempool: after.mempool,
            offers: after.offers,
            holdsZero: after.holds.every(hold => hold.incoming === '0' && hold.outgoing === '0'),
          };
        },
        { timeout: 20_000 },
      )
      .toEqual({ received: true, pending: false, mempool: 0, offers: 0, holdsZero: true });
    const closedMs = Date.now() - started;
    // The order may wait on screen first. Its one notice ends as the fill with its receipt, and never stands beside it.
    await expect.poll(() => notices.evaluate(({ seen }) => seen.at(-1)?.at(-1) ?? '')).toMatch(/^Order filled: .+Receipt/);
    const orderNotices = await notices.evaluate(({ seen, stop }) => (stop(), seen));
    for (const shown of orderNotices) expect(shown).toHaveLength(1);
    for (const [waiting] of orderNotices.slice(0, -1)) expect(waiting).toMatch(/^Order placed: /);
    const orders = await readOrders(page, hubId);
    expect(orders.items).toHaveLength(priorOrders.items.length + 1);
    expect(orders.items.filter(order => priorIds.has(order.offerId))).toEqual(priorOrders.items);
    const freshOrders = orders.items.filter(order => !priorIds.has(order.offerId));
    expect(freshOrders).toHaveLength(1);
    const [order] = freshOrders;
    if (!order) throw new Error('FILLED_ORDER_MISSING');
    expect(order.closed).toBe(true);
    expect(order.cancelRequested).toBe(false);
    expect(order.priceTicks).toBe(priceTicks);
    expect(order.originalGiveAmount).toBe(BigInt(prepared.give));
    expect(order.originalWantAmount).toBe(BigInt(prepared.want));
    expect(order.resolves).toHaveLength(1);
    const [fill] = order.resolves;
    if (!fill) throw new Error('SIGNED_FILL_AMOUNTS_MISSING');
    expect(fill.giveAmount).toBe(order.originalGiveAmount);
    expect(fill.wantAmount).toBe(order.originalWantAmount);
    const debit = side === 'ask' ? BigInt(before.usdc) - BigInt(after.usdc) : BigInt(before.weth) - BigInt(after.weth);
    const received =
      side === 'ask' ? BigInt(after.weth) - BigInt(before.weth) : BigInt(after.usdc) - BigInt(before.usdc);
    expect(debit).toBe(fill.giveAmount);
    const signed = await expectManualSwapHistory(page, entityId, hubId, after);
    const fills = signed.frames.filter(frame => frame.height > before.height).flatMap(frame => frame.fills);
    expect(fills).toHaveLength(1);
    expect(fills[0]).toMatchObject({
      offerId: order.offerId,
      giveAmount: debit,
      wantAmount: fill.wantAmount,
      giveTokenId: order.giveTokenId,
      wantTokenId,
      feeAmount: fill.feeAmount,
    });
    expect(received).toBe(fill.wantAmount - fill.feeAmount);
    expect(fill.feeAmount).toBe(
      deriveSwapFillPolicyFee(
        { giveAmount: order.originalGiveAmount, wantAmount: order.originalWantAmount },
        fill.giveAmount,
        fill.wantAmount,
        feeBps,
        fill.cancelRemainder,
      ),
    );
    expect(after.height).toBeGreaterThan(before.height);
    await expectDeliveryDrained(page, expect);
    const synchronized: { account?: Awaited<ReturnType<typeof readAccountCommit>> } = {};
    await expect(async () => {
      // Compare both owners at the same current Account height and root.
      const account = await readAccountCommit(page, entityId, hubId);
      expect(account.pendingFrameHeight).toBeNull();
      expect(account.mempool).toBe(0);
      const response = await page.request.get(`${API_BASE_URL}/api/hub/account-status`, {
        params: { hubEntityId: hubId, counterpartyEntityId: entityId, tokenIds: '1,2' },
      });
      expect(response.ok()).toBe(true);
      const body: unknown = await response.json();
      expect(body).toMatchObject({
        success: true,
        hubEntityId: hubId,
        counterpartyEntityId: entityId,
        ready: true,
        currentHeight: account.currentHeight,
        accountStateRoot: account.accountStateRoot,
        mempool: 0,
        pendingFrameHeight: null,
        tokens: account.tokens,
      });
      synchronized.account = account;
    }).toPass({ timeout: 10_000, intervals: [100, 250, 500] });
    if (!synchronized.account) throw new Error('SWAP_ACCOUNT_COMMIT_NOT_SYNCHRONIZED');
    const tokens = synchronized.account.tokens;
    await expect(page.getByTestId('swap-offer-cancel')).toHaveCount(0);
    await page.getByTestId('back').click();
    await page.getByTestId('nav-activity').locator('visible=true').first().click();
    await choose(page.getByTestId('activity-kind'), 'orders');
    if (hubName) {
      await choose(page.getByTestId('swap-history-account'), hubId);
    }
    const historyRows = page.getByTestId('swap-history-order');
    await expect(historyRows).toHaveCount(orders.items.length);
    const history = historyRows.filter({ has: page.getByTitle(`${order.offerId} · tap to copy`, { exact: true }) });
    await expect(history).toHaveCount(1);
    await expect(history.locator('summary')).toContainText('Closed');
    await expect(history.locator('summary')).toContainText('1 trade');
    await history.locator('summary').click();
    await expect(history.locator('[data-field="gave"]')).toHaveAttribute(
      'data-amount',
      String(fill.giveAmount),
    );
    await expect(history.locator('[data-field="received"]')).toHaveAttribute(
      'data-amount',
      String(fill.wantAmount),
    );
    await expect(history.locator('[data-field="fee"]')).toHaveAttribute('data-amount', String(fill.feeAmount));
    const idleStartMs = Date.now() - started;
    await page.waitForTimeout(6_000);
    const idleEndMs = Date.now() - started;
    await info.attach(`current-book-${side}-fill`, {
      body: safeStringify({
        entityId,
        hubId,
        displayedPrice,
        priceTicks,
        ticket,
        prepared,
        feeBps,
        signed,
        before,
        after,
        orders,
        synchronizedAccount: synchronized.account,
        tokens,
        orderNotices,
        closedMs,
        idleStartMs,
        idleEndMs,
        rpcRequests,
      }),
      contentType: 'application/json',
    });
    return {
      hubId,
      before,
      after,
      orders,
      debit,
      received,
      gross: fill.wantAmount,
      swapFee: fill.feeAmount,
      collateralFee: 0n,
    };
  } finally {
    page.off('request', onRequest);
  }
}
