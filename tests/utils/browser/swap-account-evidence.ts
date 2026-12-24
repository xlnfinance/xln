import { openAccount } from '../../../ui/tests/open-account';
import { expect, type Page } from '../../global-setup.mts';
import type { RuntimeReplica, RuntimeAdapterViewFrame } from '../../../core/node/api/public/runtime-module';
import { fundFromHubUi } from '../../../ui/tests/fund-from-hub';
import { readAccount, type DebugWindow } from '../../../ui/tests/swap-evidence';

type Account = NonNullable<RuntimeAdapterViewFrame['activeEntity']>['accounts']['items'][number];
export const readAccountCommit = (page: Page, entityId: string, hubId: string) =>
  page.evaluate(
    async ids => {
      const adapter = (window as DebugWindow).__xln?.adapter();
      if (!adapter) throw new Error('SWAP_ADAPTER_MISSING');
      const account = await adapter.read<Account>(`entity/${ids.entityId}/account/${ids.hubId}`);
      const tokens = [1, 2].map(tokenId => {
        const delta = account.state.deltas.get(tokenId);
        if (!delta) throw new Error(`SWAP_DELTA_MISSING:${tokenId}`);
        return {
          tokenId,
          hasDelta: true,
          delta: {
            collateral: String(delta.collateral),
            ondelta: String(delta.ondelta),
            offdelta: String(delta.offdelta),
            leftCreditLimit: String(delta.leftCreditLimit),
            rightCreditLimit: String(delta.rightCreditLimit),
            leftHold: String(delta.leftHold),
            rightHold: String(delta.rightHold),
          },
        };
      });
      return {
        currentHeight: account.currentHeight,
        accountStateRoot: account.currentFrame.accountStateRoot,
        pendingFrameHeight: account.pendingFrame?.height ?? null,
        mempool: account.mempoolCount,
        tokens,
      };
    },
    { entityId, hubId },
  );

/** The UI can show a committed height just before its signed frames reach storage. */
export async function readCommittedHistory<T extends { frames: { height: number }[] }>(
  through: number,
  read: () => Promise<T>,
): Promise<T> {
  let result = await read();
  const latest = () => result.frames.reduce((max, frame) => Math.max(max, frame.height), 0);
  if (latest() < through) {
    await expect.poll(async () => {
      result = await read();
      return latest();
    }, { timeout: 5_000, message: 'last committed Account frame must reach storage' }).toBe(through);
  }
  return result;
}

/** For a wallet set up with manual collateral: a published hub tariff alone must never cause a request. */
export async function expectManualSwapHistory(
  page: Page,
  entityId: string,
  hubId: string,
  snapshot: { height: number; root: string },
) {
  const { maxRebalanceFeeBps, frames } = await readCommittedHistory(snapshot.height, () => page.evaluate(
    async ({ entityId, hubId, height }) => {
      const debug = (window as DebugWindow & { __xln?: { env(): RuntimeReplica | null } }).__xln;
      const env = debug?.env();
      const adapter = debug?.adapter();
      if (!debug || !env || !adapter) throw new Error('SWAP_ACCOUNT_EVIDENCE_MISSING');
      const account = await adapter.read<Account>(`entity/${entityId}/account/${hubId}`);
      const history = await (await debug.xln()).readPersistedAccountFrameHistory(env, entityId, hubId, height + 1, {
        maxAccountHeight: height,
      });
      return {
        maxRebalanceFeeBps: account.creditorPolicy?.maxRebalanceFeeBps,
        frames: history.map(frame => ({
          height: frame.height,
          root: frame.accountStateRoot,
          collateral: frame.accountTxs.map(tx => tx.type).filter(type =>
            type === 'request_collateral' || type === 'rebalance_refund'),
          payments: frame.accountTxs.flatMap(tx => tx.type === 'direct_payment' ? [{
            tokenId: tx.data.tokenId,
            amount: tx.data.amount,
            from: tx.data.fromEntityId.toLowerCase(),
            to: tx.data.toEntityId.toLowerCase(),
          }] : []),
          fills: frame.accountTxs.flatMap(tx => tx.type === 'swap_resolve' ? [tx.data] : []),
        })),
      };
    },
    { entityId, hubId, height: snapshot.height },
  ));
  expect(maxRebalanceFeeBps).toBe(0);
  expect(snapshot.height).toBeGreaterThan(0);
  frames.sort((a, b) => a.height - b.height);
  expect(frames.map(frame => frame.height)).toEqual(Array.from({ length: snapshot.height }, (_, i) => i + 1));
  expect(frames.at(-1)?.root).toBe(snapshot.root);
  expect(frames.flatMap(frame => frame.collateral)).toEqual([]);
  return { maxRebalanceFeeBps, frames };
}

/** Prove the actual faucet payments and the credit they occupy before trading. */
export async function fundManualSwapAccount(page: Page, withWeth: boolean) {
  await page.getByTestId('home-faucet').click();
  await expect(page.getByTestId('test-money-status')).toHaveText('100 USDC received');
  await openAccount(page.getByTestId('account-row').first());
  const hubId = new URL(page.url()).pathname.split('/accounts/')[1];
  if (!hubId || !/^0x[0-9a-f]{64}$/.test(hubId)) throw new Error('SWAP_HUB_ID_MISSING');
  const entityId = await page.evaluate(() => (window as DebugWindow).__xln?.store.getState().activeEntityId);
  if (!entityId) throw new Error('SWAP_ENTITY_MISSING');
  await page.getByTestId('back').click();
  if (withWeth) await fundFromHubUi(page, expect, '1', 'WETH');

  const weth = withWeth ? 10n ** 18n : 0n;
  const usdc = 100_000_000n;
  await expect.poll(async () => {
    const account = await readAccount(page, hubId);
    return {
      pending: account.pending,
      mempool: account.mempool,
      usdc: account.usdc,
      weth: account.weth,
      usedCredit: BigInt(account.wethCredit) - BigInt(account.wethCapacity),
      holdsZero: account.holds.every(hold => hold.incoming === '0' && hold.outgoing === '0'),
    };
  }, { timeout: 25_000 }).toEqual({
    pending: false, mempool: 0, usdc: String(usdc), weth: String(weth), usedCredit: weth, holdsZero: true,
  });
  const before = await readAccount(page, hubId);
  const { frames } = await expectManualSwapHistory(page, entityId, hubId, before);
  const parties = { from: hubId, to: entityId.toLowerCase() };
  expect(frames.flatMap(frame => frame.payments)).toEqual([
    { ...parties, tokenId: 1, amount: usdc },
    ...(withWeth ? [{ ...parties, tokenId: 2, amount: weth }] : []),
  ]);
  return { hubId, entityId, before };
}
