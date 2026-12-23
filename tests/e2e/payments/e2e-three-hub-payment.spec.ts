import { flowStep } from '../../utils/flow/recorder.mts';
import { test, expect, type Page } from '../../global-setup.mts';
import { API_BASE_URL, ensureE2EBaseline } from '../../utils/e2e-baseline';
import { connectRuntimeToHub } from '../../utils/e2e-connect';
import {
  prepareUiPayment,
  openPayWorkspace,
  fillUiPaymentIntent,
  chooseVisibleRoute,
} from '../../utils/runtime/e2e-pay-ui';
import { closeRuntimeContext } from '../../utils/runtime/e2e-runtime-shutdown.mts';
import { getPersistedReceiptCursor, waitForPersistedFrameEventMatch } from '../../utils/e2e-runtime-receipts';
import { openHubWallet, reopenHubWallet } from '../../utils/bridge/three-hub-wallet';
import { expectDeliveryDrained, readAccount, type DebugWindow } from '../../../ui/tests/swap-evidence';
import { safeStringify } from '../../../core/protocol/serialization';
import type { RuntimeReplica } from '../../../core/node/api/public/runtime-module';
import type { RuntimeAdapterPaymentRoutesResponse } from '../../../core/node/api/runtime-adapter/types';

const principal = 12_340_000n; // 12.34 USDC, expressed in the committed token's atoms.

async function quotedRoute(page: Page, path: string[]) {
  return page.evaluate(
    async ({ path, principal }) => {
      const debug = (window as DebugWindow & { __xln?: { env(): RuntimeReplica | null } }).__xln;
      const env = debug?.env(),
        adapter = debug?.adapter();
      if (!debug || !env || !adapter) throw new Error('CURRENT_WALLET_RUNTIME_MISSING');
      await (await debug.xln()).ensureGossipProfiles(env, path, { missIsRetried: true });
      const { routes } = await adapter.read<RuntimeAdapterPaymentRoutesResponse>('payment-routes', {
        sourceEntityId: path[0]!,
        targetEntityId: path.at(-1)!,
        tokenId: 1,
        amount: principal.toString(),
      });
      return routes.find(r => r.path.join(',') === path.join(','));
    },
    { path, principal },
  );
}

async function channel(page: Page, hubEntityId: string, counterpartyEntityId: string) {
  const response = await page.request.get(API_BASE_URL + '/api/hub/account-status', {
    params: { hubEntityId, counterpartyEntityId, tokenIds: '1' },
  });
  expect(response.ok()).toBe(true);
  const data = await response.json();
  expect(data).toMatchObject({
    success: true,
    ready: true,
    hubEntityId,
    counterpartyEntityId,
    pendingFrameHeight: null,
    mempool: 0,
    tokens: [{ tokenId: 1, hasDelta: true, delta: { leftHold: '0', rightHold: '0' } }],
  });
  expect(data.accountStateRoot).toMatch(/^0x[0-9a-f]{64}$/i);
  return {
    root: String(data.accountStateRoot),
    height: Number(data.currentHeight),
    capacity: BigInt(data.tokens[0].hubOutCapacity),
  };
}

// Observe both owners of each shared channel. The unused H1→H3 shortcut also
// has credit, so receipts at the two end wallets alone would not prove H2 routed.
async function link(page: Page, left: string, right: string) {
  const [forward, reverse] = await Promise.all([channel(page, left, right), channel(page, right, left)]);
  expect(reverse.root).toBe(forward.root);
  expect(reverse.height).toBe(forward.height);
  return { ...forward, reverse: reverse.capacity };
}

async function mesh(page: Page, h1: string, h2: string, h3: string) {
  return { first: await link(page, h1, h2), second: await link(page, h2, h3), shortcut: await link(page, h1, h3) };
}

function moved(before: Awaited<ReturnType<typeof link>>, after: Awaited<ReturnType<typeof link>>, value: bigint) {
  expect(after.height).toBeGreaterThan(before.height);
  expect(after.root).not.toBe(before.root);
  expect(before.capacity - after.capacity).toBe(value);
  expect(after.reverse - before.reverse).toBe(value);
}

test(
  'manual H1 H2 H3 payment settles every quoted hop and survives both wallet reloads',
  { tag: '@functional' },
  async ({ browser, page }, info) => {
    test.setTimeout(240_000);
    const baseline = await ensureE2EBaseline(page, { requireHubMesh: true, requireMarketMaker: false, minHubCount: 3 });
    const hub = (name: string) => {
      const id = baseline.hubs?.find(value => value.name === name && value.online)?.entityId;
      if (!id) throw new Error('PAYMENT_HUB_MISSING:' + name);
      return id;
    };
    const h1 = hub('H1'),
      h2 = hub('H2'),
      h3 = hub('H3');
    expect(new Set([h1, h2, h3]).size).toBe(3);
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    try {
      const recipient = await context.newPage();
      const payee = await openHubWallet(recipient, 'three-hub-receiver');
      await connectRuntimeToHub(recipient, payee, h3);
      await expectDeliveryDrained(recipient, expect);
      const payer = await openHubWallet(page, 'three-hub-sender');
      await flowStep('The payer gets 100 test USDC.');
      await page.getByTestId('home-faucet').click();
      await expect(page.getByTestId('test-money-status')).toHaveText('100 USDC received');
      await expectDeliveryDrained(page, expect);
      const path = [payer.entityId, h1, h2, h3, payee.entityId];
      await flowStep('Wait for a route through three hubs.');
      await expect(async () => expect(await quotedRoute(page, path)).toBeDefined()).toPass({ timeout: 30_000 });
      const route = await quotedRoute(page, path);
      if (!route) throw new Error('THREE_HUB_QUOTE_UNAVAILABLE');
      expect(route.hops.map(h => [h.from, h.to])).toEqual(path.slice(1).map((to, i) => [path[i], to]));
      const debit = BigInt(route.senderAmount);
      const forwarded = debit - BigInt(route.hops[1]!.fee);
      const outbound = forwarded - BigInt(route.hops[2]!.fee);
      expect(BigInt(route.hops[0]!.fee)).toBe(0n);
      expect(outbound - BigInt(route.hops[3]!.fee)).toBe(principal);
      expect(debit - principal).toBe(BigInt(route.totalFee));
      await prepareUiPayment(page, {
        recipientEntityId: payee.entityId,
        tokenId: 1,
        amount: principal,
        routeEntityIds: path,
      });
      const quote = page.getByTestId('pay-quote');
      await expect(quote).toHaveAttribute('data-route-path', path.join(','));
      await expect(quote).toHaveAttribute('data-sender-amount', route.senderAmount);
      await expect(quote).toHaveAttribute('data-fee-amount', route.totalFee);
      await flowStep('Pay.');
      const before = await mesh(page, h1, h2, h3);
      const sender = await readAccount(page, h1),
        receiver = await readAccount(recipient, h3);
      expect(sender.usdc).toBe('100000000');
      const cursor = await getPersistedReceiptCursor(page);
      await page.getByTestId('pay-submit').click();
      const receipt = await waitForPersistedFrameEventMatch(page, {
        cursor,
        eventName: 'HtlcFinalized',
        entityId: payer.entityId,
        timeoutMs: 60_000,
      });
      expect(receipt.data?.['hashlock']).toMatch(/^0x[0-9a-f]{64}$/i);
      const balances = async () => {
        const paid = await readAccount(page, h1),
          credited = await readAccount(recipient, h3);
        expect(BigInt(sender.usdc) - BigInt(paid.usdc)).toBe(debit);
        expect(BigInt(credited.usdc) - BigInt(receiver.usdc)).toBe(principal);
        for (const account of [paid, credited]) {
          expect(account.pending).toBe(false);
          expect(account.mempool).toBe(0);
          for (const hold of account.holds) expect(hold).toMatchObject({ incoming: '0', outgoing: '0' });
        }
      };
      await flowStep('Check the balances of both wallets and of every hub.');
      await expect(balances).toPass({ timeout: 30_000 });
      const after = await mesh(page, h1, h2, h3);
      moved(before.first, after.first, forwarded);
      moved(before.second, after.second, outbound);
      expect(after.shortcut.capacity).toBe(before.shortcut.capacity);
      expect(after.shortcut.reverse).toBe(before.shortcut.reverse);
      await reopenHubWallet(page, payer, 1);
      await reopenHubWallet(recipient, payee, 2);
      await expectDeliveryDrained(page, expect);
      await expectDeliveryDrained(recipient, expect);
      await balances();
      await compareRealSettlements(page, recipient, path, principal, info);
      await info.attach('confirmed-three-hub-path', {
        body: safeStringify({ route, before, after, hashlock: receipt.data?.['hashlock'] }),
        contentType: 'application/json',
      });
    } finally {
      await closeRuntimeContext(context);
    }
  },
);

// Use real settled transfers on each path, then let the next quote choose.
// Neither the measurements nor the ranking are injected by this test.
async function compareRealSettlements(
  page: Page,
  recipient: Page,
  path: string[],
  amount: bigint,
  info: import('@playwright/test').TestInfo,
) {
  const [sender, h1, , h3, receiver] = path as [string, string, string, string, string];
  const shortcut = [sender, h1, h3, receiver];
  const paths = [path, shortcut];
  const history: { path: string; ms: number; samples: number }[][] = [];
  const expected = [1, 0];
  const quote = page.getByTestId('pay-quote');
  const card = (ids: string[]) => page.getByTestId('pay-route-options').locator('.route-card[data-route-path="' + ids.join(',') + '"]');
  const begin = async () => {
    await openPayWorkspace(page);
    await fillUiPaymentIntent(page, receiver, amount, 1);
    await expect(quote).toHaveAttribute('data-recipient-amount', amount.toString());
    await expect(page.getByTestId('pay-route-auto')).toHaveText('Auto · Fastest measured', { timeout: 10000 });
    const round = [];
    for (const [i, ids] of paths.entries()) {
      const row = card(ids);
      await expect(row).toHaveAttribute('data-latency-samples', String(expected[i]), { timeout: 15000 });
      const ms = Number(await row.getAttribute('data-latency-ms'));
      if (expected[i]) expect(ms).toBeGreaterThan(0);
      round.push({ path: ids === path ? 'H1 H2 H3' : 'H1 H3', ms, samples: expected[i]! });
    }
    history.push(round);
    const fastest = Math.min(...round.filter(t => t.samples).map(t => t.ms));
    await expect(quote).toHaveAttribute('data-latency-ms', String(fastest));
    const key = await quote.getAttribute('data-route-path');
    const winner = paths.findIndex(ids => ids.join(',') === key);
    expect(round[winner]?.ms).toBe(fastest);
    return winner;
  };
  const pay = async (index: number) => {
    const before = await readAccount(page, h1);
    const received = await readAccount(recipient, h3);
    const debit = BigInt((await quote.getAttribute('data-sender-amount'))!);
    const cursor = await getPersistedReceiptCursor(page);
    await page.getByTestId('pay-submit').click();
    await waitForPersistedFrameEventMatch(page, {
      cursor,
      eventName: 'HtlcFinalized',
      entityId: sender,
      timeoutMs: 30000,
    });
    await expect(async () => {
      const after = await readAccount(page, h1),
        credited = await readAccount(recipient, h3);
      expect(BigInt(before.usdc) - BigInt(after.usdc)).toBe(debit);
      expect(BigInt(credited.usdc) - BigInt(received.usdc)).toBe(amount);
      expect(credited.pending || after.pending).toBe(false);
    }).toPass({ timeout: 30000 });
    expected[index] = expected[index]! + 1;
  };
  for (const index of [1, 0, 1, 0, 1]) {
    await begin();
    await chooseVisibleRoute(page, paths[index]!);
    await pay(index);
  }
  const winner = await begin();
  await info.attach('fastest-route-wallet', {
    body: await page.screenshot({ fullPage: true, animations: 'disabled' }),
    contentType: 'image/png',
  });
  await pay(winner);
  await expectDeliveryDrained(page, expect);
  await expectDeliveryDrained(recipient, expect);
  await info.attach('observed-route-latency', {
    body: JSON.stringify({
      unit: 'ms',
      principal: amount.toString(),
      history,
      winner: history.at(-1)![winner],
      automaticSettled: true,
    }),
    contentType: 'application/json',
  });
}
