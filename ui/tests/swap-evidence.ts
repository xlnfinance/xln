import { parseUnits } from 'ethers';
import type { Page, expect as PlaywrightExpect } from '@playwright/test';
import type { RuntimeAdapterViewFrame, XLNModule } from '../../core/node/api/public/runtime-module';
import type { RuntimeAdapter, RuntimeAdapterSwapHistoryPage } from '../../core/node/api/runtime-adapter/types';

export type DebugWindow = Window & {
  __xln?: {
    adapter: () => RuntimeAdapter | null;
    xln: () => Promise<XLNModule>;
    store: { getState: () => { activeEntityId: string | null } };
  };
};

/** Read the same committed Account as the wallet; all financial actions still use real UI controls. */
export const readAccount = (page: Page, hubId: string) =>
  page.evaluate(async counterpartyId => {
    const debug = (window as DebugWindow).__xln;
    if (!debug) throw new Error('Wallet diagnostics unavailable');
    const adapter = debug.adapter();
    const entityId = debug.store.getState().activeEntityId;
    if (!adapter || !entityId) throw new Error('Wallet Account owner unavailable');
    const account = await adapter.read<
      NonNullable<RuntimeAdapterViewFrame['activeEntity']>['accounts']['items'][number]
    >(`entity/${entityId}/account/${counterpartyId}`);
    const xln = await debug.xln();
    const isLeft = xln.isLeftEntity(entityId, counterpartyId);
    const usdcDelta = account.state.deltas.get(1);
    if (!usdcDelta) throw new Error('Swap USDC delta unavailable');
    const signed = (tokenId: number) => {
      const delta = account.state.deltas.get(tokenId);
      if (!delta) return '0';
      const derived = xln.deriveDelta(delta, isLeft);
      return (derived.outCollateral + derived.outPeerCredit - derived.inOwnCredit).toString();
    };
    const incoming = xln.readAccountCapacity({
      account: account.state,
      ownerEntityId: entityId,
      counterpartyEntityId: counterpartyId,
      tokenId: 2,
    });
    return {
      height: account.currentHeight,
      root: account.currentFrame.accountStateRoot,
      pending: Boolean(account.pendingFrame),
      mempool: account.mempoolCount,
      offers: account.state.swapOffers.size,
      usdc: signed(1),
      weth: signed(2),
      wethCredit: incoming.peerCreditLimit.toString(),
      wethCapacity: incoming.inCapacity.toString(),
      usdcSpendable: xln.deriveDelta(usdcDelta, isLeft).outCapacity.toString(),
      holds: [...account.state.deltas].map(([tokenId, delta]) => {
        const derived = xln.deriveDelta(delta, isLeft);
        return { tokenId, outgoing: String(derived.outTotalHold), incoming: String(derived.inTotalHold) };
      }),
    };
  }, hubId);

export const readOrders = (page: Page, hubId: string) =>
  page.evaluate(async hub => {
    const debug = (window as DebugWindow).__xln;
    const adapter = debug?.adapter();
    const entityId = debug?.store.getState().activeEntityId;
    if (!adapter || !entityId) throw new Error('Wallet history unavailable');
    return adapter.read<RuntimeAdapterSwapHistoryPage>(`entity/${entityId}/account/${hub}/swap-history`, { limit: 25 });
  }, hubId);

export const expectDeliveryDrained = async (page: Page, expect: typeof PlaywrightExpect): Promise<void> => {
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const debug = (
            window as Window & {
              __xln?: { env(): import('../../core/node/api/public/runtime-module').RuntimeReplica | null };
            }
          ).__xln;
          const env = debug?.env();
          if (!env) throw new Error('SWAP_RUNTIME_UNAVAILABLE');
          const entities = [...env.state.eReplicas.values()];
          const accounts = entities.flatMap(entity => [...entity.state.accounts.values()]);
          return {
            network: env.pendingNetworkOutputs?.length ?? 0,
            outputs: env.pendingOutputs?.length ?? 0,
            inbox: env.networkInbox?.length ?? 0,
            entityInputs: env.runtimeMempool.entityInputs.length,
            pendingAccounts: accounts.filter(account => account.pendingFrame || account.pendingAccountInput).length,
            accountMempool: accounts.reduce((count, account) => count + account.mempool.length, 0),
          };
        }),
      { timeout: 15_000 },
    )
    .toEqual({ network: 0, outputs: 0, inbox: 0, entityInputs: 0, pendingAccounts: 0, accountMempool: 0 });
};

/** A tapped level sets only the price: the side comes from Flip and the amount from the spendable limit. */
export async function ticketAtBestLevel(page: Page, side: 'ask' | 'bid'): Promise<void> {
  const picker = page.locator('.field-row').filter({ has: page.getByTestId('swap-give') }).getByRole('button');
  // The book may be live before the jurisdiction catalog resolves. A placeholder
  // symbol must never decide which side of a trade to submit.
  const desired = side === 'ask' ? 'USDC' : 'WETH';
  await picker.filter({ hasText: /USDC|WETH/ }).waitFor({ state: 'visible' });
  if (!(await picker.innerText()).includes(desired)) await page.getByTestId('swap-flip').click();
  await picker.filter({ hasText: desired }).waitFor({ state: 'visible' });
  await page.getByRole('button', { name: /^Up to / }).click();
  const rows = page.getByTestId('orderbook').locator('visible=true').first().getByTestId(`book-row-${side}`);
  await (side === 'ask' ? rows.last() : rows.first()).click();
}

/** What a WETH/USDC ticket signs: the amount to receive as shown, and the payment its limit price makes of it. */
export async function readTicket(page: Page, side: 'ask' | 'bid'): Promise<{ give: string; want: string }> {
  const value = (id: string) => page.getByTestId(id).inputValue();
  const priceTicks = parseUnits(await value('swap-limit-price'), 4);
  const want = parseUnits(await value('swap-want'), side === 'ask' ? 18 : 6);
  const scale = 10n ** 16n;
  const give = side === 'ask' ? (want * priceTicks) / scale : (want * scale) / priceTicks;
  if (give > parseUnits(await value('swap-give'), side === 'ask' ? 6 : 18)) throw new Error('SWAP_TICKET_PAYS_MORE_THAN_TYPED');
  return { give: give.toString(), want: want.toString() };
}
