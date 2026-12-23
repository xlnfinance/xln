import { flowStep } from '../../flow/recorder.mts';
import { expect, type Page } from '@playwright/test';
import { formatUnits, parseUnits } from 'ethers';
import type { RuntimeReplica, XLNModule } from '../../../../core/node/api/public/runtime-module';
import { enqueueEntityTxs } from '../../runtime/e2e-runtime-input';
import { requireIsolatedBaseUrl } from '../../runtime/e2e-isolated-env';

const API_BASE_URL = requireIsolatedBaseUrl('E2E_API_BASE_URL');
const WETH_DECIMALS = 18;
type SwapRuntimeWindow = Window & {
  __xln?: { env(): RuntimeReplica | null; xln(): Promise<XLNModule> };
};

async function readWethFunding(page: Page, entityId: string, hubId: string) {
  return page.evaluate(async ({ entityId, hubId }) => {
    const debug = (window as SwapRuntimeWindow).__xln;
    const env = debug?.env();
    if (!debug || !env) throw new Error('SWAP_RUNTIME_UNAVAILABLE');
    const replica = [...env.state.eReplicas.values()].find(item => item.entityId === entityId);
    const account = replica?.state.accounts.get(hubId);
    const delta = account?.state.deltas.get(2);
    if (!replica || !account || !delta || account.currentHeight < 1) return null;
    const side = (await debug.xln()).deriveDelta(delta, entityId.toLowerCase() < hubId.toLowerCase());
    return {
      jurisdiction: replica.state.config.jurisdiction?.name,
      reserve: replica.state.reserves.get(2) ?? 0n,
      outgoing: side.outCollateral,
      incoming: side.inCollateral,
      debt: side.inOwnCredit,
      peerDebt: side.outPeerCredit,
      pending: Boolean(account.pendingFrame || account.mempool.length || replica.state.jBatchState?.sentBatch),
    };
  }, { entityId, hubId });
}

// With no MM, an unsecured WETH transfer would require a quote before the first order.
// Fund both the seller and each hub payout from the seller's real test reserve.
export async function fundIsolatedWeth(
  page: Page,
  seller: { entityId: string; signerId: string },
  hubId: string,
  wholeWeth: bigint,
  buyers: { page: Page; entityId: string }[] = [],
): Promise<void> {
  await flowStep('Get test WETH and make the hub able to pay it out.');
  const sellerAmount = parseUnits(wholeWeth.toString(), WETH_DECIMALS);
  // Includes repeated cross-network payouts to the same buyer, below the hub withdrawal threshold.
  const payout = parseUnits('0.1', WETH_DECIMALS);
  const total = sellerAmount + payout * BigInt(buyers.length);
  const amount = formatUnits(total, WETH_DECIMALS);
  const participants = [
    { page, entityId: seller.entityId },
    ...buyers.filter(buyer => buyer.entityId !== seller.entityId),
  ];
  await Promise.all(participants.map(p =>
    expect.poll(() => readWethFunding(p.page, p.entityId, hubId), {
      timeout: 30_000, message: `Fresh signed WETH account for ${p.entityId}`,
    }).toMatchObject({ pending: false, outgoing: 0n, incoming: 0n, debt: 0n, peerDebt: 0n }),
  ));
  const readSeller = () => readWethFunding(page, seller.entityId, hubId);
  const before = await readSeller();
  if (!before?.jurisdiction) throw new Error('SWAP_JURISDICTION_UNAVAILABLE');
  const { jurisdiction, reserve } = before;
  const gas = await page.request.post(`${API_BASE_URL}/api/faucet/gas`, {
    data: { userAddress: seller.signerId, jurisdiction },
  });
  expect(gas.ok(), await gas.text()).toBe(true);
  expect(await gas.json()).toMatchObject({ success: true, type: 'gas' });
  const funding = await page.request.post(`${API_BASE_URL}/api/faucet/reserve`, {
    data: { userEntityId: seller.entityId, jurisdiction, tokenId: 2, tokenSymbol: 'WETH', amount },
    timeout: 90_000,
  });
  expect(funding.ok(), await funding.text()).toBe(true);
  expect(await funding.json()).toMatchObject({ success: true, amount, tokenId: 2 });
  await expect.poll(readSeller, { timeout: 30_000 }).toMatchObject({ reserve: reserve + total });
  await enqueueEntityTxs(page, seller.entityId, seller.signerId, [
    { type: 'r2c', data: { counterpartyId: hubId, tokenId: 2, amount: sellerAmount } },
    ...buyers.map(({ entityId }) => ({
      type: 'r2c',
      data: { receivingEntityId: hubId, counterpartyId: entityId, tokenId: 2, amount: payout },
    })),
    { type: 'j_broadcast', data: {} },
  ]);
  await Promise.all(participants.map(async participant => {
    const { entityId } = participant;
    const isSeller = entityId === seller.entityId;
    await expect.poll(() => readWethFunding(participant.page, entityId, hubId), {
      timeout: 45_000,
      message: `WETH collateral must settle without debt for ${entityId}`,
    }).toMatchObject({
      jurisdiction,
      ...(isSeller ? { reserve } : {}),
      outgoing: isSeller ? sellerAmount : 0n,
      incoming: buyers.some(buyer => buyer.entityId === entityId) ? payout : 0n,
      debt: 0n,
      peerDebt: 0n,
      pending: false,
    });
  }));
}
