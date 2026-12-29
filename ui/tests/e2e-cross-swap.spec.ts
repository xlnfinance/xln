import { openAccount } from './open-account';
import { expectCrossActivity } from './cross-activity';
import { readMarketRoutes } from './cross-market';
import { expectBilateralCommit, waitForOpeningHub } from './cross-account';
import { expect, flowStep, test, type Page } from './test';
import { formatUnits } from 'ethers';
import type { RuntimeAdapterViewFrame, RuntimeReplica, XLNModule } from '../../core/node/api/public/runtime-module';
import type { RuntimeAdapter } from '../../core/node/api/runtime-adapter/types';
import { normalizeSwapOfferForOrderbook } from '../../core/books/swap/swap-execution';
import { crossJurisdictionBookOwnerRef } from '../../core/extensions/cross-j/market';
import { buildCrossJurisdictionMarketOffer, crossJurisdictionRouteOffer, getCrossJurisdictionRouteRemainingAmounts } from '../../core/extensions/cross-j/orderbook';
import { requantizeRemainingSwapAtPriceForDimensions } from '../../core/books/swap';
import { safeStringify } from '../../core/protocol/serialization';
import { selectMarketMakerCrossRoutes } from '../../core/scripts/operations/hlt/cross/cross-boundary';
import { enterStack, fundFromHub, reopenStack } from './stack';
import { choose } from './wallet-ui';

type DebugWindow = Window & {
  __xln?: { env: () => RuntimeReplica | null; adapter: () => RuntimeAdapter | null; xln: () => Promise<XLNModule> };
};
type CrossParties = {
  sourceEntityId: string;
  sourceHubId: string;
  targetEntityId: string;
  targetHubId: string;
  receiveTokenId: number;
};

async function readOppositeMarket(parties: Pick<CrossParties, 'sourceHubId' | 'targetHubId'>, hubLabel: string) {
  const routes = await readMarketRoutes(parties.targetHubId, hubLabel);
  return selectMarketMakerCrossRoutes(routes, parties.targetHubId, parties.sourceHubId).map(route => {
    // The book derives the limit from the original signed amounts, never the rounded remainder.
    const offer = normalizeSwapOfferForOrderbook(crossJurisdictionRouteOffer(route), route.source.entityId);
    const quote = buildCrossJurisdictionMarketOffer(offer, crossJurisdictionBookOwnerRef(route));
    return {
      orderId: route.orderId,
      status: route.status,
      priceTicks: quote?.priceTicks,
      source: route.source,
      target: route.target,
      remaining: getCrossJurisdictionRouteRemainingAmounts(route),
    };
  });
}

/** Observe committed account balances and route state. No setup or financial mutation bypasses the UI. */
const readCross = (page: Page, parties: CrossParties, atHeight?: number) =>
  page.evaluate(
    async ({ ids, atHeight }) => {
      const debug = (window as DebugWindow).__xln;
      const runtime = debug?.env();
      const adapter = debug?.adapter();
      if (!debug || !runtime || !adapter) throw new Error('Wallet runtime diagnostics unavailable');
      const xln = await debug.xln();
      const readLeg = async (entityId: string, counterpartyEntityId: string, tokenId: number) => {
        const account = await adapter.read<
          NonNullable<RuntimeAdapterViewFrame['activeEntity']>['accounts']['items'][number]
        >(`entity/${entityId}/account/${counterpartyEntityId}`, atHeight === undefined ? undefined : { atHeight });
        const delta = account.state.deltas.get(tokenId);
        const isLeft = xln.isLeftEntity(entityId, counterpartyEntityId);
        const derived = delta ? xln.deriveDelta(delta, isLeft) : null;
        const policy = account.shadow.rebalance.policy.get(tokenId);
        const snapshot = account.state.rebalanceFeePolicies?.get(tokenId)?.[isLeft ? 'right' : 'left'];
        if (!policy || !snapshot) throw new Error(`Committed collateral policy unavailable: ${entityId}:${tokenId}`);
        const tariff = snapshot.previous && account.currentFrame.timestamp < snapshot.effectiveAt
          ? snapshot.previous
          : snapshot;
        const capacity = xln.readAccountCapacity({
          account: account.state,
          ownerEntityId: entityId,
          counterpartyEntityId,
          tokenId,
        });
        const core = await adapter.read<NonNullable<RuntimeAdapterViewFrame['activeEntity']>['core']>(
          `entity/${entityId}`,
          atHeight === undefined ? undefined : { atHeight },
        );
        const routes = [...(core.crossJurisdictionSwaps?.values() ?? [])]
          .filter(
            route =>
              route.source.entityId === ids.sourceEntityId && route.target.counterpartyEntityId === ids.targetEntityId,
          )
          .map(route => ({
            orderId: route.orderId,
            status: route.status,
            filledSource: String((route.source.amount * BigInt(route.cumulativeFillRatio ?? 0)) / 65_535n),
            filledTarget: String((route.target.amount * BigInt(route.cumulativeFillRatio ?? 0)) / 65_535n),
          }));
        return {
          height: account.currentHeight,
          root: account.currentFrame.accountStateRoot,
          // Funding can be rebalanced on-chain. Count the canonical owned collateral
          // and receivable, never undrawn credit or signed Δ alone for the right owner.
          balance: derived ? (derived.outCollateral + derived.outPeerCredit).toString() : '0',
          uncollateralized: derived?.outPeerCredit.toString() ?? '0',
          debt: derived?.inOwnCredit.toString() ?? '0',
          collateral: delta?.collateral.toString() ?? '0',
          ondelta: delta?.ondelta.toString() ?? '0',
          offdelta: delta?.offdelta.toString() ?? '0',
          incoming: capacity.inCapacity.toString(),
          credit: capacity.peerCreditLimit.toString(),
          pending: Boolean(account.pendingFrame),
          mempool: account.mempoolCount,
          pulls: account.state.pulls?.size ?? 0,
          rebalancePolicy: {
            r2cRequestSoftLimit: policy.r2cRequestSoftLimit.toString(),
            hardLimit: policy.hardLimit.toString(),
            maxAcceptableFee: policy.maxAcceptableFee.toString(),
          },
          feePolicy: {
            policyVersion: tariff.policyVersion,
            baseFee: tariff.baseFee.toString(),
            gasFee: tariff.gasFee.toString(),
            liquidityFeeBps: tariff.liquidityFeeBps.toString(),
          },
          routeCount: core.crossJurisdictionSwaps?.size ?? 0,
          routes,
        };
      };
      return {
        source: await readLeg(ids.sourceEntityId, ids.sourceHubId, 1),
        target: await readLeg(ids.targetEntityId, ids.targetHubId, ids.receiveTokenId),
      };
    },
    { ids: parties, atHeight },
  );

/** Persisted WAL and signed bilateral frames prove recovery without using current roots as a historical oracle. */
const readCrossRecoveryProof = (page: Page, parties: CrossParties, orderId: string, atHeight?: number) =>
  page.evaluate(
    async ({ parties: ids, orderId, atHeight }) => {
      const debug = (window as DebugWindow).__xln;
      const env = debug?.env();
      const adapter = debug?.adapter();
      if (!debug || !env || !adapter) throw new Error('Cross recovery storage unavailable');
      const xln = await debug.xln();
      const height = atHeight ?? (await xln.getPersistedLatestHeight(env));
      const frame = await xln.readPersistedStorageFrameRecord(env, height);
      if (!frame?.frameHash) throw new Error(`Cross recovery WAL frame missing: ${height}`);
      const preparations: { height: number; entityId: string; frameHash: string; orderId: string }[] = [];
      for (let cursor = 1; cursor <= height; cursor++) {
        const accepted = await xln.readPersistedStorageFrameRecord(env, cursor);
        if (!accepted?.frameHash) throw new Error(`Cross accepted WAL frame missing: ${cursor}`);
        for (const input of accepted.runtimeInput.entityInputs)
          for (const tx of input.entityTxs ?? []) {
            if (tx.type === 'prepareCrossJurisdictionSwap' && tx.data.route.orderId === orderId) {
              preparations.push({ height: cursor, entityId: input.entityId, frameHash: accepted.frameHash, orderId });
            }
          }
      }
      const accounts = [];
      for (const [entityId, hubId] of [
        [ids.sourceEntityId, ids.sourceHubId],
        [ids.targetEntityId, ids.targetHubId],
      ] as const) {
        const account = await adapter.read<
          NonNullable<RuntimeAdapterViewFrame['activeEntity']>['accounts']['items'][number]
        >(`entity/${entityId}/account/${hubId}`, { atHeight: height });
        const frames = await xln.readPersistedAccountFrameHistory(env, entityId, hubId, account.currentHeight, {
          maxAccountHeight: account.currentHeight,
        });
        const executions = frames.flatMap(signed =>
          signed.accountTxs.flatMap(tx => {
            if (tx.type !== 'cross_pull_lock' && tx.type !== 'cross_pull_close') return [];
            const binding = tx.type === 'cross_pull_lock' ? tx.data.route : tx.data.crossJurisdiction;
            if (binding.orderId !== orderId) return [];
            const leg = tx.type === 'cross_pull_lock' ? tx.data.leg : tx.data.crossJurisdiction.leg;
            const pullId = tx.type === 'cross_pull_lock' ? tx.data.route[`${leg}Pull`]?.pullId : tx.data.pullId;
            return [{ height: signed.height, stateHash: signed.stateHash, root: signed.accountStateRoot, type: tx.type, leg, pullId }];
          }),
        );
        accounts.push({
          entityId,
          hubId,
          height: account.currentHeight,
          root: account.currentFrame.accountStateRoot,
          executions,
        });
      }
      return {
        runtimeId: adapter.runtimeId,
        frame: { height, frameHash: frame.frameHash, postStateHash: frame.postStateHash },
        preparations,
        accounts,
      };
    },
    { parties, orderId, atHeight },
  );

// Observe the real maker through its authenticated runtime import manifest.
const missingCrossSwapManifest =
  !process.env['XLN_RDB_ROOT'] && !process.env['XLN_RUNTIME_IMPORT_MANIFEST_PATH'];
const isCi = Boolean(process.env['CI']) && process.env['CI'] !== '0' && process.env['CI'] !== 'false';
test.beforeAll(() => {
  if (isCi && missingCrossSwapManifest) {
    throw new Error('CI_STRICT_STAND_ENV_REQUIRED: XLN_RDB_ROOT or XLN_RUNTIME_IMPORT_MANIFEST_PATH');
  }
});
test.skip(
  !isCi && missingCrossSwapManifest,
  'requires the running stand runtime import manifest',
);

for (const scenario of [
  {
    receiveTokenId: 3,
    giveAmount: 50_000_000n,
    funding: '100',
    title: 'cross-network swap prepares target incoming capacity before both bilateral legs commit',
  },
  {
    receiveTokenId: 1,
    giveAmount: 300_000_000n,
    funding: '300',
    title: 'cross-network same-asset swap prepares target capacity and commits both legs',
  },
])
  test(scenario.title, { tag: '@functional' }, async ({ page }) => {
    test.setTimeout(90_000);
    const errors: string[] = [];
    const authErrors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      if (message.type() !== 'error' && message.type() !== 'warning') return;
      console.log(`BROWSER_${message.type()}: ${message.text().slice(0, 500)}`);
      if (/MAC.*(?:INVALID|FAIL|MISMATCH)|(?:INVALID|FAIL|MISMATCH).*MAC|WS_MESSAGE_AUTH/i.test(message.text()))
        authErrors.push(message.text());
    });
    const wallet = await enterStack(page);
    const sourceEntityId = (await page.getByTestId('home-entity-id').textContent())?.trim();
    if (!sourceEntityId) throw new Error('Primary wallet Entity unavailable');
    const setup = await page.evaluate(() => {
      const runtime = (window as DebugWindow).__xln?.env();
      if (!runtime) throw new Error('Wallet runtime diagnostics unavailable');
      return {
        networks: [...runtime.state.jReplicas.keys()],
        owners: [...runtime.state.eReplicas.values()].map(replica => ({
          entityId: replica.entityId,
          jurisdiction: replica.state.config.jurisdiction?.name,
        })),
      };
    });
    expect(setup.networks).toHaveLength(2);
    console.log(
      `CROSS_SETUP networks=${setup.networks.join(',')} ownedEntities=${setup.owners.map(owner => `${owner.entityId}@${owner.jurisdiction}`).join(',')}`,
    );
    // Keep the real 300-USDC case within the public faucet's 100/request policy.
    const fundingNotice = page.getByTestId('payment-notification');
    for (let funded = 0; funded < Number(scenario.funding); funded += 100) {
      await fundFromHub(page, '100');
      // Each faucet payment gets its own receipt. Leave the swap preview clear of funding notices.
      await expect(fundingNotice).toContainText('Received 100 USDC', { timeout: 15_000 });
      await fundingNotice.getByRole('button', { name: 'Dismiss payment notification', exact: true }).click();
      await expect(fundingNotice).toHaveCount(0);
    }
    await flowStep('Look at the hub Account.');
    await openAccount(page.getByTestId('account-row').first());
    const sourceHubId = new URL(page.url()).pathname.split('/accounts/')[1];
    if (!sourceHubId || !/^0x[0-9a-f]{64}$/.test(sourceHubId)) throw new Error('Primary hub Account unavailable');
    await page.getByTestId('back').click();
    await page.getByTestId('home-swap').click();
    const across = page.getByTestId('swap-cross-mode');
    await flowStep('Choose the network to receive on.');
    await expect(across).toBeEnabled({ timeout: 5_000 });
    await across.click();
    const target = page.getByTestId('swap-other-account');
    await expect(target).toBeVisible();
    expect(new Set(setup.owners.map(owner => owner.jurisdiction))).toEqual(new Set(setup.networks));
    const targetEntityId = (await target.getAttribute('data-value'))!;
    expect(targetEntityId).not.toBe(sourceEntityId);
    const targetHubId = await waitForOpeningHub(page, targetEntityId, scenario.receiveTokenId);
    const parties = {
      sourceEntityId,
      sourceHubId,
      targetEntityId,
      targetHubId,
      receiveTokenId: scenario.receiveTokenId,
    };
    const baseline = await readCross(page, parties);
    const openingCredit = 50_000n * 1_000_000n;
    expect(baseline.target).toMatchObject({
      balance: '0',
      debt: '0',
      credit: String(openingCredit),
      incoming: String(openingCredit),
      pending: false,
      mempool: 0,
    });
    expect([baseline.source.routeCount, baseline.target.routeCount]).toEqual([0, 0]);
    await flowStep('Enter a draft and choose the hub there.');
    await page.getByTestId('swap-give').fill('100');
    await page.getByTestId('swap-want').fill('0.03');
    const sourceHubLabel = (await page.locator('.hop.me').innerText()).trim();
    await choose(page.getByTestId('swap-target-hub'), targetHubId);
    const market = await readOppositeMarket({ sourceHubId, targetHubId }, sourceHubLabel);
    console.log(`CROSS_OPPOSITE_MARKET ${safeStringify(market)}`);
    const maker = market.find(
      route =>
        route.status === 'resting' &&
        route.target.tokenId === 1 &&
        route.source.tokenId === scenario.receiveTokenId &&
        route.remaining.targetRemaining > scenario.giveAmount &&
        route.remaining.sourceRemaining > 0n,
    );
    if (!maker) throw new Error(`No executable cross-token USDC opposite quote: ${safeStringify(market)}`);
    const receiveTokenId = maker.source.tokenId;
    const receiveToken = await page.evaluate(async tokenId => {
      const debug = (window as DebugWindow).__xln;
      if (!debug) throw new Error('Wallet runtime diagnostics unavailable');
      return (await debug.xln()).getTokenInfo(tokenId);
    }, receiveTokenId);
    if (!receiveToken) throw new Error(`Receive token unavailable: ${receiveTokenId}`);
    if (maker.priceTicks === undefined) throw new Error(`Resting cross quote has no price: ${maker.orderId}`);
    // Use the live maker's exact execution quantum, as swap-command-plan does.
    // A complete user order takes only part of this larger resting MM order.
    const take = requantizeRemainingSwapAtPriceForDimensions(1, receiveTokenId, scenario.giveAmount, maker.priceTicks, {
      giveTokenDecimals: 6,
      wantTokenDecimals: receiveToken.decimals,
    });
    if (!take)
      throw new Error(
        `Resting cross quote cannot execute within ${scenario.giveAmount} source units: ${maker.orderId}`,
      );
    expect(take.effectiveGive).toBeGreaterThan(0n);
    expect(take.effectiveGive).toBeLessThanOrEqual(scenario.giveAmount);
    expect(take.effectiveGive).toBeLessThan(maker.remaining.targetRemaining);
    expect(take.effectiveWant).toBeGreaterThan(0n);
    expect(take.effectiveWant).toBeLessThan(maker.remaining.sourceRemaining);
    await flowStep('Enter the exact amounts of the live offer.');
    await page.getByTestId('swap-want').locator('..').getByRole('button').click();
    await expect(page.getByRole('option', { name: new RegExp(`^${receiveToken.symbol}`) })).toBeVisible({
      timeout: 5_000,
    });
    await page.getByRole('option', { name: new RegExp(`^${receiveToken.symbol}`) }).click();
    await page.getByTestId('swap-give').fill(formatUnits(take.effectiveGive, 6));
    await page.getByTestId('swap-want').fill(formatUnits(take.effectiveWant, receiveToken.decimals));
    if (receiveTokenId === 1) {
      await page.getByTestId('swap-same-mode').click();
      await expect(page.getByTestId('swap-want')).toHaveValue('');
      await page.getByTestId('swap-want').fill(formatUnits(take.effectiveWant, receiveToken.decimals));
      await expect(page.getByTestId('swap-submit')).toBeDisabled();
      await expect(page.getByText('Choose two different currencies', { exact: true })).toBeVisible();
      await page.getByTestId('swap-cross-mode').click();
      await expect(page.getByTestId('swap-want')).toHaveValue('');
      await page.getByTestId('swap-want').fill(formatUnits(take.effectiveWant, receiveToken.decimals));
      await expect(page.getByTestId('swap-submit')).toBeEnabled();
    }
    const needsCredit = BigInt(baseline.target.incoming) < take.effectiveWant;
    expect(needsCredit).toBe(false);
    const feeDisclosure = page.getByTestId('swap-receive-fees');
    await flowStep('Read the fee of the receiving Account.');
    const tariff = feeDisclosure.getByTestId('swap-rebalance-tariff');
    const tariffText = `Collateral from ${sourceHubLabel} costs 0.1 ${receiveToken.symbol} + 0 ${receiveToken.symbol} for the Jurisdiction + 0.01%`;
    await expect(tariff).toContainText(tariffText);
    await expect(tariff).toHaveAttribute('data-policy-version', String(baseline.target.feePolicy.policyVersion));
    const disclosedPolicyVersion = await tariff.getAttribute('data-policy-version');
    const submit = page.getByTestId('swap-submit');
    await expect(submit).toBeEnabled();
    const preview = needsCredit
      ? `To receive this, you let ${sourceHubLabel} owe you up to`
      : `account with ${sourceHubLabel} is ready to receive ${receiveToken.symbol}`;
    await expect(page.getByText(preview, { exact: false })).toBeVisible();
    await expect(feeDisclosure).toContainText(
      `You receive ${formatUnits(take.effectiveWant, receiveToken.decimals).replace(/\.0$/, '')} ${receiveToken.symbol}`,
    );
    await expect(feeDisclosure).toContainText('If your account asks for collateral by itself after the swap');
    await expect(feeDisclosure).toContainText(
      'How much it is depends on your limits and balance at that time.',
    );
    const preSwapDisclosure = await feeDisclosure.innerText();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(feeDisclosure).toBeVisible();
    // The notice of the faucet payment stays for 15 seconds, and on a fast machine that payment is younger than that here.
    await expect(page.locator('.toasts')).toHaveCount(0, { timeout: 20_000 });
    const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(mobileOverflow).toBeLessThanOrEqual(1);
    const mobileFeeBox = await feeDisclosure.boundingBox();
    const mobileSubmitBox = await submit.boundingBox();
    if (!mobileFeeBox || !mobileSubmitBox) throw new Error('Mobile receive fees or Swap control has no layout box');
    expect(mobileSubmitBox.y).toBeGreaterThanOrEqual(mobileFeeBox.y + mobileFeeBox.height);
    await page.screenshot({ path: '/tmp/xln-cross-receive-fees-mobile.png', fullPage: true });
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.screenshot({ path: '/tmp/xln-cross-receive-fees-desktop.png', fullPage: true });
    // Editing a draft must neither change the receiving account nor submit a route.
    const before = await readCross(page, parties);
    expect(BigInt(before.source.balance)).toBeGreaterThanOrEqual(take.effectiveGive);
    expect(BigInt(before.source.balance)).toBeLessThanOrEqual(BigInt(scenario.funding) * 1_000_000n);
    expect(before.source.debt).toBe('0');
    expect(before.target).toEqual(baseline.target);
    expect([before.source.routeCount, before.target.routeCount]).toEqual([0, 0]);
    await flowStep('Sign the cross-swap.');
    await submit.click();
    await expect(page.getByTestId('swap-give')).toHaveValue('', { timeout: 15_000 });
    // A fresh unsent draft should still disclose the same committed tariff.
    await page.getByTestId('swap-give').fill('1');
    await page.getByTestId('swap-want').fill('1');
    await expect(tariff).toBeVisible({ timeout: 15_000 });
    await expect(tariff).toContainText(tariffText);
    await expect(tariff).toHaveAttribute('data-policy-version', String(disclosedPolicyVersion));
    let observedProgress = '';
    await flowStep('Wait until both networks hold the exact result.');
    await expect
      .poll(
        async () => {
          const state = await readCross(page, parties);
          const progress = safeStringify([state.source.routes, state.target.routes]);
          if (progress !== observedProgress) {
            console.log(`CROSS_ROUTE_PROGRESS ${safeStringify(state)}`);
            observedProgress = progress;
          }
          return {
            source: state.source.routes.map(route => route.status),
            target: state.target.routes.map(route => route.status),
          };
        },
        { timeout: 15_000 },
      )
      .toEqual({ source: ['settled'], target: ['settled'] });
    await expect
      .poll(
        async () => {
          const state = await readCross(page, parties);
          return [state.source, state.target].map(leg => ({
            pending: leg.pending,
            mempool: leg.mempool,
            pulls: leg.pulls,
          }));
        },
        { timeout: 10_000 },
      )
      .toEqual([
        { pending: false, mempool: 0, pulls: 0 },
        { pending: false, mempool: 0, pulls: 0 },
      ]);
    const after = await readCross(page, parties);
    const completedRoute = after.source.routes[0];
    if (!completedRoute) throw new Error('Committed cross route missing');
    const recoveryBefore = await readCrossRecoveryProof(page, parties, completedRoute.orderId);
    const intentHeight = recoveryBefore.preparations[0]?.height;
    if (intentHeight === undefined || intentHeight < 2) throw new Error('Cross intent WAL boundary missing');
    // Read the actual persisted state immediately before the paired intent,
    // after bilateral target setup. Never infer it from today's balance.
    const prepared = await readCross(page, parties, intentHeight - 1);
    expect(prepared.source.balance).toBe(before.source.balance);
    expect(prepared.target.balance).toBe('0');
    expect(prepared.target.incoming).toBe(needsCredit ? String(take.effectiveWant) : baseline.target.incoming);
    expect(prepared.target.credit).toBe(needsCredit ? String(take.effectiveWant) : baseline.target.credit);
    expect(prepared.target.rebalancePolicy.r2cRequestSoftLimit).not.toBe(prepared.target.rebalancePolicy.hardLimit);
    expect(prepared.source.routes).toEqual([]);
    expect(prepared.target.routes).toEqual([]);
    expect(prepared.target.feePolicy).toEqual({
      policyVersion: Number(disclosedPolicyVersion),
      baseFee: '100000',
      gasFee: '0',
      liquidityFeeBps: '1',
    });
    expect(take.effectiveWant).toBeLessThan(BigInt(prepared.target.rebalancePolicy.r2cRequestSoftLimit));
    const sourceDebit = BigInt(before.source.balance) - BigInt(after.source.balance);
    const targetReceived = BigInt(after.target.balance) - BigInt(prepared.target.balance);
    const feeEvidence = await page.evaluate(
      async ids => {
        const debug = (window as DebugWindow).__xln;
        const runtime = debug?.env();
        if (!debug || !runtime) throw new Error('Wallet runtime diagnostics unavailable');
        const frames = await (
          await debug.xln()
        ).readPersistedAccountFrameHistory(runtime, ids.targetEntityId, ids.targetHubId, ids.afterHeight, {
          maxAccountHeight: ids.afterHeight,
        });
        return frames
          .filter(frame => frame.height > ids.preparedHeight)
          .flatMap(frame =>
            frame.accountTxs
              .filter(tx => tx.type === 'request_collateral')
              .map(tx => ({
                height: frame.height,
                stateHash: frame.stateHash,
                root: frame.accountStateRoot,
                tokenId: tx.data.tokenId,
                feeTokenId: tx.data.feeTokenId ?? tx.data.tokenId,
                amount: tx.data.amount.toString(),
                fee: tx.data.feeAmount.toString(),
                policyVersion: tx.data.policyVersion,
              })),
          );
      },
      { ...parties, preparedHeight: prepared.target.height, afterHeight: after.target.height },
    );
    // checkAutoRebalance triggers on outPeerCredit, not the gross owned balance.
    // This real partial fill remains below the committed automatic threshold:
    // no collateral request and no prepaid fee are permitted in these frames.
    expect(after.target.rebalancePolicy).toEqual(prepared.target.rebalancePolicy);
    expect(after.target.feePolicy).toEqual(prepared.target.feePolicy);
    expect(after.target.uncollateralized).toBe(take.effectiveWant.toString());
    expect(BigInt(after.target.uncollateralized)).toBeLessThan(
      BigInt(after.target.rebalancePolicy.r2cRequestSoftLimit),
    );
    expect(feeEvidence).toEqual([]);
    const collateralFeePaid = feeEvidence.reduce((sum, fee) => sum + BigInt(fee.fee), 0n);
    expect(collateralFeePaid).toBe(0n);
    expect(after.source.debt).toBe('0');
    expect(after.target.debt).toBe('0');
    expect(sourceDebit).toBe(take.effectiveGive);
    expect(after.source.routes[0]?.filledSource).toBe(take.effectiveGive.toString());
    expect(after.source.routes[0]?.filledTarget).toBe(take.effectiveWant.toString());
    expect(targetReceived + collateralFeePaid).toBe(take.effectiveWant);
    expect(after.source.root).not.toBe(prepared.source.root);
    expect(after.target.root).not.toBe(prepared.target.root);
    expect(after.target.credit).toBe(prepared.target.credit);
    expect(after.source.routes).toEqual(after.target.routes);
    const bilateral = await Promise.all([
      expectBilateralCommit(page, sourceHubLabel, { entityId: sourceEntityId, hubId: sourceHubId, tokenId: 1 }),
      expectBilateralCommit(page, sourceHubLabel, {
        entityId: targetEntityId,
        hubId: targetHubId,
        tokenId: receiveTokenId,
      }),
    ]);
    await flowStep('Open the receiving Account and its collateral settings.');
    // Open the actual receiving Account only after proving the trade. Filling a
    // new draft must not send it, and navigation makes no draft-preservation claim.
    await page.getByTestId('swap-give').fill('1');
    await page.getByTestId('swap-want').fill('1');
    await expect(feeDisclosure.getByRole('link')).toHaveAttribute('href', `${new URL(page.url()).pathname.startsWith('/ui/') ? '/ui' : ''}/accounts/${targetHubId}`);
    await feeDisclosure.getByRole('link').click();
    await expect(page).toHaveURL(new RegExp(`/accounts/${targetHubId}$`));
    await expect(page.getByTestId('account-manage')).toBeEnabled();
    await page.getByTestId('account-manage').click();
    const collateralSettings = page.getByRole('region', { name: `Manage · ${sourceHubLabel}`, exact: true });
    await expect(collateralSettings).toBeVisible();
    await collateralSettings.getByTestId('manage-tab-collateral').click();
    await expect(collateralSettings.getByTestId('manage-tab-collateral')).toHaveAttribute('aria-expanded', 'true');
    await expect(collateralSettings.getByTestId('collateral-token')).toContainText(receiveToken.symbol);
    const afterSettings = await readCross(page, parties);
    // J finality may move the same owned value into collateral while browsing.
    // Navigation must preserve balances, debt, permanent credit and the exact trade.
    for (const side of ['source', 'target'] as const) {
      expect(afterSettings[side].balance).toBe(after[side].balance);
      expect(afterSettings[side].debt).toBe(after[side].debt);
      expect(afterSettings[side].credit).toBe(after[side].credit);
      expect(afterSettings[side].routes).toEqual(after[side].routes);
    }
    const accountUrl = page.url();
    expect(recoveryBefore.runtimeId).toBe(wallet.runtimeId);
    expect(recoveryBefore.preparations.map(input => input.entityId)).toEqual([targetEntityId, sourceEntityId]);
    expect(new Set(recoveryBefore.preparations.map(input => input.frameHash)).size).toBe(1);
    for (const account of recoveryBefore.accounts) {
      expect(account.executions.map(execution => execution.type)).toEqual(['cross_pull_lock', 'cross_pull_close']);
      const leg = account.entityId === sourceEntityId ? 'source' : 'target';
      expect(account.executions.map(execution => execution.leg)).toEqual([leg, leg]);
      const [lock, close] = account.executions;
      expect(lock!.pullId).toBeTruthy();
      expect(close!.pullId).toBe(lock!.pullId);
    }
    await flowStep('Reload the page.');
    await page.reload({ waitUntil: 'domcontentloaded' });
    // The wallet opens where its owner left it: on the Entity whose Account was open before the reload.
    await reopenStack(page, { ...wallet, entityId: targetEntityId });
    const recoveredHistory = await readCrossRecoveryProof(
      page,
      parties,
      completedRoute.orderId,
      recoveryBefore.frame.height,
    );
    expect(recoveredHistory).toEqual(recoveryBefore);
    await flowStep('Check that money, debts and the trade are the same.');
    await expect
      .poll(
        async () => {
          const state = await readCross(page, parties);
          return [state.source, state.target].map(leg => ({
            pending: leg.pending,
            mempool: leg.mempool,
            pulls: leg.pulls,
          }));
        },
        { timeout: 10_000 },
      )
      .toEqual([
        { pending: false, mempool: 0, pulls: 0 },
        { pending: false, mempool: 0, pulls: 0 },
      ]);
    const afterRecovery = await readCross(page, parties);
    for (const side of ['source', 'target'] as const) {
      expect(afterRecovery[side].balance).toBe(afterSettings[side].balance);
      expect(afterRecovery[side].debt).toBe(afterSettings[side].debt);
      expect(afterRecovery[side].credit).toBe(afterSettings[side].credit);
      expect(afterRecovery[side].routes).toEqual(afterSettings[side].routes);
      expect(afterRecovery[side].rebalancePolicy).toEqual(afterSettings[side].rebalancePolicy);
      expect(afterRecovery[side].feePolicy).toEqual(afterSettings[side].feePolicy);
    }
    const recoveryCurrent = await readCrossRecoveryProof(page, parties, completedRoute.orderId);
    expect(recoveryCurrent.frame.height).toBeGreaterThanOrEqual(recoveryBefore.frame.height);
    expect(recoveryCurrent.runtimeId).toBe(recoveryBefore.runtimeId);
    expect(recoveryCurrent.preparations).toEqual(recoveryBefore.preparations);
    expect(recoveryCurrent.accounts.map(account => account.executions)).toEqual(
      recoveryBefore.accounts.map(account => account.executions),
    );
    await flowStep('Find the cross-swap in Activity.');
    const activity = await expectCrossActivity(page, {
      entityId: sourceEntityId,
      orderId: completedRoute.orderId,
      status: completedRoute.status,
    });
    const evidence = safeStringify(
      {
        scope: 'two local EVM jurisdictions; not native TVM',
        activity,
        parties,
        maker,
        take,
        faucetRequested: (BigInt(scenario.funding) * 1_000_000n).toString(),
        faucetNetAfterRebalance: before.source.balance,
        faucetDifference: (BigInt(scenario.funding) * 1_000_000n - BigInt(before.source.balance)).toString(),
        baseline,
        before,
        prepared,
        after,
        afterSettings,
        afterRecovery,
        bilateral,
        recoveryBefore,
        recoveredHistory,
        recoveryCurrent,
        sourceDebit,
        targetReceived,
        feeEvidence,
        collateralFeePaid,
        noCollateralRequestReason: 'uncollateralized peer credit remains below the committed automatic threshold',
        preSwapDisclosure,
        disclosedPolicyVersion,
        collateralSettings: { accountUrl, token: receiveToken.symbol },
        mobileOverflow,
        mobileLayout: { fee: mobileFeeBox, submit: mobileSubmitBox },
      },
      2,
    );
    await test.info().attach('cross-swap-committed-balances', { body: evidence, contentType: 'application/json' });
    console.log(`CROSS_SWAP_COMMITTED ${evidence}`);
    expect(errors).toEqual([]);
    expect(authErrors).toEqual([]);
  });
