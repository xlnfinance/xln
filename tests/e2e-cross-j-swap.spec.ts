import { flowStep } from './utils/flow/recorder.mts';
import type { Page } from '@playwright/test';
import type { AccountCreditorEvaluation } from '../core/account/credit-policy/types';
import type { RuntimeAdapterInspection } from '../ui/src/runtime/adapter';
import { createWalletIdentity } from '../ui/tests/wallet-ui';
import { Wallet, formatUnits } from 'ethers';
import {
  API_BASE_URL,
  APP_BASE_URL,
  CrossRuntimeWindow,
  DEFAULT_USDC_REBALANCE_SOFT_LIMIT,
  INIT_TIMEOUT,
  SWAP_TOKENS,
  USDC,
  USDT,
  WETH,
  attachBrowserConsoleGuard,
  aggregateExpectedCrossBookDepth,
  configurePair,
  configureTokens,
  dismissSwapCompletionModal,
  ensureDirectHubAccount,
  expectBrowserConsoleClean,
  expectExactConfiguredDepth,
  expectExactTenByTen,
  expectMarketMakerSameAndCrossBooksHealthy,
  faucetOffchain,
  flushRuntime,
  getIsolatedHubRuntimeSeed,
  getPrimaryHubApiBaseUrl,
  getPrimaryHubId,
  getPrimaryHubName,
  getSecondaryHubInfo,
  importRpc2SiblingEntity,
  inCap,
  normalizeId,
  openSwapWorkspace,
  readFullMeshHealth,
  readHubPairSnapshot,
  readOpenDebugIncidents,
  selectCounterpartyInSwap,
  selectCrossRoute,
  selectSourceChainInSwap,
  tokenAmount,
  waitForAccountReady,
  waitForDefaultJurisdictionReplicas,
  waitForOutCapAtLeast,
  waitForRebalancePolicy,
  waitForRebalanceSecured,
} from './e2e-cross-j-swap-helpers-a';
import {
  clickCrossOrderbookLevel,
  expectCrossLevelSetsOnlyPrice,
  expectCrossOrderbookReady,
  expectCrossTransfer,
  readRebalanceConsent,
  signedRebalanceFees,
  expectDirectCrossOrderbookReady,
  expectSwapAssetRoute,
  expectSwapTokens,
  placeCrossOrder,
  readCrossState,
  readHubCrossDeltas,
  visibleOrderbookRow,
  waitForCrossOffersCleared,
  waitForCrossPullFlow,
  waitForCrossRouteMaterialized,
  waitForCrossRouteStatus,
  waitForCrossCloseSnapshot,
} from './e2e-cross-j-swap-helpers-b';
import { allowDebugIncident, expect, test, type BrowserContext } from './global-setup.mts';
import { fundIsolatedWeth } from './utils/browser/market/isolated-weth';
import { ensureE2EBaseline } from './utils/e2e-baseline';
import { connectRuntimeToHubWithCredit } from './utils/e2e-connect';
import { gotoApp } from './utils/e2e-demo-users';
import { enqueueEntityTxs } from './utils/runtime/e2e-runtime-input';
import { hasSilentRelayMarketSubscribe, installSilentRelayWebSocket } from './utils/e2e-silent-relay';
import { timedStep } from './utils/e2e-timing.mts';

// New wallets do not authorize paid collateral. Only these fixtures opt in.
// The same revision check as the wallet retains the signed account's observed quotes.
async function authorizePaidRebalance(
  page: Page,
  { entityId, signerId }: { entityId: string; signerId: string },
  hubId: string,
  credit?: { tokenId: number; amount: bigint },
) {
  await flowStep('Allow the hub to lock collateral for a fee.');
  const readPolicy = () => page.evaluate(async ({ entityId, hubId }) => {
    const adapter = (window as Window & { __xln?: { adapter(): RuntimeAdapterInspection | null } }).__xln?.adapter();
    if (!adapter) throw new Error('CROSS_J_WALLET_ADAPTER_MISSING');
    return adapter.read<AccountCreditorEvaluation>(`entity/${entityId}/account-credit-policy`, { accountId: hubId });
  }, { entityId, hubId });
  const before = await readPolicy();
  const usdCreditLimitMinor = credit ? 100_000_000_000n : before.usdCreditLimitMinor;
  expect(usdCreditLimitMinor).not.toBeNull();
  const tokenHardLimits = Object.fromEntries(before.tokens.flatMap(token =>
    token.hardLimitMinor === null ? [] : [[token.tokenId, token.hardLimitMinor]],
  ));
  await enqueueEntityTxs(page, entityId, signerId, [
    {
      type: 'setAccountCreditPolicy',
      data: {
        counterpartyEntityId: hubId, usdCreditLimitMinor, tokenHardLimits, maxRebalanceFeeBps: 50,
        expectedPolicyFingerprint: before.policyFingerprint,
        ...(before.maxQuoteAgeMs === null ? {} : { maxQuoteAgeMs: before.maxQuoteAgeMs }),
      },
    },
    ...(credit ? [{ type: 'extendCredit', data: { counterpartyEntityId: hubId, ...credit } }] : []),
  ]);
  await expect.poll(async () => {
    await flushRuntime(page, 2);
    const updated = await readPolicy();
    const token = credit && updated.tokens.find(row => row.tokenId === credit.tokenId);
    return {
      limit: updated.usdCreditLimitMinor,
      feeBps: updated.maxRebalanceFeeBps,
      granted: token?.peerCreditLimitMinor,
      // The WETH faucet needs an actual fresh quote for the whole amount.
      priced: credit?.tokenId !== WETH || (token?.availableReceiveMinor ?? 0n) >= credit.amount,
    };
  }, { timeout: 30_000, message: 'paid collateral and priced credit must be committed before funding' })
    .toEqual({ limit: usdCreditLimitMinor, feeBps: 50, granted: credit?.amount, priced: true });
  const consent = await readRebalanceConsent(page, { entityId, signerId }, hubId, credit?.tokenId ?? USDC);
  expect(consent.maxRebalanceFeeBps).toBe(50);
  return consent;
}

test.describe('E2E Cross-J Swap Isolated Flow', () => {
  test.setTimeout(360_000);

  test(
    'completion modal dismissal fails loud when the overlay remains visible',
    { tag: '@functional' },
    async ({ page }) => {
      await flowStep('Close the message about a finished swap: a stuck one must be reported.');
      await page.setContent('<button data-testid="swap-completion-close" type="button">Close</button>');
      let rejection: unknown;
      try {
        await dismissSwapCompletionModal(page);
      } catch (error) {
        rejection = error;
      }
      expect(rejection).toBeInstanceOf(Error);
    },
  );

  test(
    'market maker prepublishes same-chain and ETH/TRON cross-chain books before user swaps',
    { tag: '@functional' },
    async ({ page }) => {
      await flowStep('Look at the offers of the market maker on both networks.');
      const baseline = await timedStep('cross_j_mm_books.ensure_baseline', () =>
        ensureE2EBaseline(page, {
          apiBaseUrl: API_BASE_URL,
          requireMarketMaker: true,
          requireHubMesh: true,
          minHubCount: 3,
        }),
      );
      expectMarketMakerSameAndCrossBooksHealthy(baseline);
    },
  );

  test(
    'H2 process replacement restores authoritative health and exact configured public books',
    { tag: '@resilience' },
    async ({ page }) => {
      allowDebugIncident({
        source: 'orchestrator',
        code: 'CHILD_UNEXPECTED_EXIT',
        message: 'child.unexpected_exit',
      });
      allowDebugIncident({
        source: 'orchestrator',
        code: 'H2_UNEXPECTED_EXIT',
        message: 'H2_UNEXPECTED_EXIT code=null signal=SIGKILL',
      });
      await flowStep('Look at the offers of hub H2.');
      const baseline = await ensureE2EBaseline(page, {
        apiBaseUrl: API_BASE_URL,
        requireMarketMaker: true,
        requireHubMesh: true,
        minHubCount: 3,
      });
      expectMarketMakerSameAndCrossBooksHealthy(baseline);

      const before = await readFullMeshHealth(page);
      const h2Process = before.process?.children?.find(child => child.role === 'hub' && child.name === 'H2');
      const h2Hub = before.hubs?.find(hub => hub.name === 'H2');
      expect(h2Process?.online, `H2 process missing before replacement: ${JSON.stringify(before.process ?? {})}`).toBe(
        true,
      );
      expect(h2Process?.pid, 'H2 PID must be visible to the isolated local operator test').toBeGreaterThan(0);
      expect(h2Hub?.entityId, `H2 hub identity missing: ${JSON.stringify(before.hubs ?? [])}`).toMatch(
        /^0x[0-9a-f]{64}$/i,
      );
      const oldPid = Number(h2Process!.pid);
      const oldRestartCount = Number(h2Process!.restartCount ?? 0);
      const beforeSnapshot = await readHubPairSnapshot(page, h2Hub!, '1/2');
      expectExactTenByTen(beforeSnapshot, 'H2 pre-restart USDC/WETH book');
      const h2CrossPairs =
        before.marketMaker?.cross?.routes
          ?.flatMap(route => route.pairs ?? [])
          .filter(pair => normalizeId(pair.bookOwnerEntityId) === normalizeId(h2Hub!.entityId)) ?? [];
      const h2CrossPair = h2CrossPairs.find(pair => Number(pair.expectedOffers ?? 0) > 0);
      const h2CrossPairId = h2CrossPair?.pairId;
      expect(h2CrossPairId, 'H2 must publish a configured cross-j pair before restart').toBeTruthy();
      const h2CrossBookDepth = aggregateExpectedCrossBookDepth(h2CrossPairs, h2CrossPairId!);
      const beforeCrossSnapshot = await readHubPairSnapshot(page, h2Hub!, h2CrossPairId!);
      expectExactConfiguredDepth(beforeCrossSnapshot, h2CrossBookDepth, 'H2 pre-restart cross-j book');

      process.kill(oldPid, 'SIGKILL');

      await flowStep('Stop the process of H2 and wait for a new one.');
      await expect
        .poll(
          async () => {
            const health = await readFullMeshHealth(page);
            return health.systemOk;
          },
          {
            timeout: 15_000,
            intervals: [50, 100, 250],
            message: 'global health must become non-ready while H2 is unavailable',
          },
        )
        .toBe(false);

      let h2IncidentFingerprint = '';
      await expect
        .poll(
          async () => {
            const incidents = await readOpenDebugIncidents(page);
            const incident = incidents.find(
              candidate =>
                candidate.code.includes('H2_UNEXPECTED_EXIT') || candidate.message.includes('H2_UNEXPECTED_EXIT'),
            );
            h2IncidentFingerprint = incident?.fingerprint ?? '';
            return h2IncidentFingerprint;
          },
          {
            timeout: 15_000,
            intervals: [50, 100, 250],
            message: 'H2 failure must be durable in the parent incident registry before replacement',
          },
        )
        .toMatch(/^h2_unexpected_exit-/);

      await expect
        .poll(
          async () => {
            const health = await readFullMeshHealth(page);
            const child = health.process?.children?.find(
              candidate => candidate.role === 'hub' && candidate.name === 'H2',
            );
            const hub = health.hubs?.find(candidate => candidate.name === 'H2');
            return {
              replaced: Number(child?.pid ?? 0) > 0 && Number(child?.pid) !== oldPid,
              restarted: Number(child?.restartCount ?? 0) > oldRestartCount,
              processOnline: child?.online === true,
              hubOnline: hub?.online === true,
              systemOk: health.systemOk === true,
            };
          },
          {
            timeout: 90_000,
            intervals: [250, 500, 1000],
            message: 'orchestrator must replace H2 and restore authoritative live health',
          },
        )
        .toEqual({
          replaced: true,
          restarted: true,
          processOnline: true,
          hubOnline: true,
          systemOk: true,
        });

      await flowStep('The offers of H2 are back.');
      const restored = await readFullMeshHealth(page);
      expectMarketMakerSameAndCrossBooksHealthy(restored);
      expect(
        (await readOpenDebugIncidents(page)).some(incident => incident.fingerprint === h2IncidentFingerprint),
        'H2 root incident must remain queryable after managed replacement',
      ).toBe(true);
      const restoredH2 = restored.hubs?.find(hub => hub.name === 'H2');
      expect(restoredH2?.entityId).toBe(h2Hub!.entityId);
      const restoredSnapshot = await readHubPairSnapshot(page, restoredH2!, '1/2');
      expectExactTenByTen(restoredSnapshot, 'H2 restored USDC/WETH book');
      expect(restoredSnapshot.entityHeight).toBeGreaterThanOrEqual(beforeSnapshot.entityHeight);
      const restoredCrossSnapshot = await readHubPairSnapshot(page, restoredH2!, h2CrossPairId!);
      expectExactConfiguredDepth(restoredCrossSnapshot, h2CrossBookDepth, 'H2 restored cross-j book');
      expect(restoredCrossSnapshot.entityHeight).toBeGreaterThanOrEqual(beforeCrossSnapshot.entityHeight);
    },
  );

  test(
    'current React wallet admits explicit hub credit and reads committed account collections',
    { tag: '@functional' },
    async ({ page }) => {
      const baseline = await ensureE2EBaseline(page, {
        apiBaseUrl: API_BASE_URL,
        requireMarketMaker: true,
        requireHubMesh: true,
        minHubCount: 3,
      });
      const hubId = getPrimaryHubId(baseline);
      const hubApi = getPrimaryHubApiBaseUrl(baseline, hubId);
      const targetHub = await getSecondaryHubInfo(page, hubId, getPrimaryHubName(baseline, hubId), hubApi);
      await gotoApp(page, { appBaseUrl: APP_BASE_URL, initTimeoutMs: INIT_TIMEOUT, settleMs: 1200 });
      const phrase = Wallet.createRandom().mnemonic?.phrase;
      if (!phrase) throw new Error('TEST_WALLET_PHRASE_MISSING');
      const source = await createWalletIdentity(page, 'current-account-setup', phrase);
      await waitForDefaultJurisdictionReplicas(page, 'current-account-setup');
      const target = await importRpc2SiblingEntity(page, phrase, 'current-account-setup');
      // Same production setup as the full MM lifecycle below; this regression
      // isolates explicit USDC consent and persistent Account collection reads.
      await connectRuntimeToHubWithCredit(page, source, hubId, '10000', SWAP_TOKENS);
      await ensureDirectHubAccount(page, target, targetHub.entityId, SWAP_TOKENS);
      await faucetOffchain(page, hubApi, source.entityId, hubId, USDC, '300');
      await waitForOutCapAtLeast(page, source.entityId, hubId, USDC, tokenAmount(USDC, 300n));
      await openSwapWorkspace(page);
      await selectSourceChainInSwap(page, source.entityId);
      await selectCounterpartyInSwap(page, hubId);
      await configureTokens(page, USDC, USDT);
      await flowStep('Look at the swap form.');
      await expect(page.getByTestId('swap-give')).toBeVisible();
      await expect(page.getByTestId('swap-submit')).toBeDisabled();
    },
  );

  test(
    'real MM full fill auto-closes and partial fill closes manually on both legs',
    { tag: '@functional' },
    async ({ page }, testInfo) => {
      const { getSwapLotScale }: typeof import('../core/books/swap/types') = require('../core/books/swap/types');
      const baseline = await timedStep('cross_j_mm_fill.ensure_baseline', () =>
        ensureE2EBaseline(page, {
          apiBaseUrl: API_BASE_URL,
          requireMarketMaker: true,
          requireHubMesh: true,
          minHubCount: 3,
        }),
      );
      expectMarketMakerSameAndCrossBooksHealthy(baseline);
      const hubId = getPrimaryHubId(baseline);
      const primaryHubApiBaseUrl = getPrimaryHubApiBaseUrl(baseline, hubId);
      const primaryHubName = getPrimaryHubName(baseline, hubId);
      const targetHub = await getSecondaryHubInfo(page, hubId, primaryHubName, primaryHubApiBaseUrl);
      const primaryHubCrossPairs =
        baseline.marketMaker?.cross?.routes
          ?.flatMap(route => route.pairs ?? [])
          .filter(pair => normalizeId(pair.bookOwnerEntityId) === normalizeId(hubId)) ?? [];
      const usdcCrossPair = primaryHubCrossPairs.find(
        pair => pair.sourceTokenIds?.includes(USDC) && pair.targetTokenIds?.includes(USDC),
      );
      expect(usdcCrossPair?.pairId, 'primary hub must publish a configured USDC/USDC cross-j book').toBeTruthy();
      const usdcCrossBookDepth = aggregateExpectedCrossBookDepth(primaryHubCrossPairs, usdcCrossPair!.pairId);
      const wethUsdcCrossPair = primaryHubCrossPairs.find(
        pair => pair.sourceTokenIds?.includes(WETH) && pair.targetTokenIds?.includes(USDC),
      );
      expect(wethUsdcCrossPair?.pairId, 'primary hub must publish a WETH/USDC cross-j book').toBeTruthy();
      const sourceHubProfile = baseline.hubs?.find(hub => normalizeId(hub.entityId) === normalizeId(hubId));
      if (!sourceHubProfile) throw new Error(`CROSS_J_SOURCE_HUB_PROFILE_MISSING:${hubId}`);

      await gotoApp(page, { appBaseUrl: APP_BASE_URL, initTimeoutMs: INIT_TIMEOUT, settleMs: 1200 });
      const mnemonic = Wallet.createRandom().mnemonic!.phrase;
      const source = await createWalletIdentity(page, 'cross-real-mm', mnemonic);
      await waitForDefaultJurisdictionReplicas(page, 'cross-real-mm');
      const target = await importRpc2SiblingEntity(page, mnemonic, 'cross-real-mm');
      await connectRuntimeToHubWithCredit(page, source, hubId, '10000', SWAP_TOKENS);
      await ensureDirectHubAccount(page, target, targetHub.entityId, SWAP_TOKENS, 150_000);
      await faucetOffchain(page, primaryHubApiBaseUrl, source.entityId, hubId, USDC, '300');
      await waitForOutCapAtLeast(page, source.entityId, hubId, USDC, tokenAmount(USDC, 300n));
      const [fullSourceBefore, fullTargetBefore] = await Promise.all([
        readCrossState(page, source, hubId),
        readCrossState(page, target, targetHub.entityId),
      ]);
      expect(fullSourceBefore.deltas[String(USDC)], 'source USDC delta must exist before full fill').toBeDefined();
      expect(fullTargetBefore.deltas[String(USDC)], 'target USDC delta must exist before full fill').toBeDefined();

      const usdcBook = await readHubPairSnapshot(page, sourceHubProfile, usdcCrossPair!.pairId);
      expectExactConfiguredDepth(usdcBook, usdcCrossBookDepth, 'published USDC cross market');
      const fullBid = usdcBook.bids[0];
      if (!fullBid) throw new Error('USDC_CROSS_BID_MISSING');
      const orderId = await placeCrossOrder(page, {
        source,
        hubId,
        targetEntityId: target.entityId,
        side: 'sell',
        fromTokenId: USDC,
        toTokenId: USDC,

        amount: '300',
        price: formatUnits(BigInt(fullBid.price), 4),
        screenshotPath: testInfo.outputPath('cross-j-mm-explicit-minimum.png'),
      });
      await flowStep('Wait until both networks have the exact result.');
      await waitForCrossPullFlow(page, source, target, hubId, targetHub.entityId, {
        sourceRouteId: orderId,
        targetRouteId: orderId,
      });
      await waitForCrossOffersCleared(page, source, hubId, 'real MM USDC fill', { orderId });
      await expect
        .poll(
          async () => {
            await flushRuntime(page, 3);
            const [sourceState, targetState] = await Promise.all([
              readCrossState(page, source, hubId),
              readCrossState(page, target, targetHub.entityId),
            ]);
            return {
              sourcePulls: sourceState.pulls,
              targetPulls: targetState.pulls,
              sourcePending: sourceState.hasPendingFrame,
              targetPending: targetState.hasPendingFrame,
              sourceMempool: sourceState.mempoolTxs,
              targetMempool: targetState.mempoolTxs,
            };
          },
          {
            timeout: 75_000,
            intervals: [250, 500, 1000],
            message: 'real MM cross-j fill must leave no pulls, pending frames, or Account mempool residue',
          },
        )
        .toEqual({
          sourcePulls: 0,
          targetPulls: 0,
          sourcePending: false,
          targetPending: false,
          sourceMempool: [],
          targetMempool: [],
        });
      const [filledSourceState, filledTargetState] = await Promise.all([
        readCrossState(page, source, hubId),
        readCrossState(page, target, targetHub.entityId),
      ]);
      expect(
        filledSourceState.routeSummaries.find(route => route.orderId === orderId)?.status,
        'a fully matched source route must close automatically',
      ).toBe('settled');
      expect(
        filledTargetState.routeSummaries.find(route => route.orderId === orderId)?.status,
        'a fully matched target route must close automatically',
      ).toBe('settled');
      const filledSourceRoute = filledSourceState.routeSummaries.find(route => route.orderId === orderId);
      const filledTargetRoute = filledTargetState.routeSummaries.find(route => route.orderId === orderId);
      expect(filledSourceRoute, 'full source route must remain inspectable in Account history').toBeDefined();
      expect(filledTargetRoute, 'full target route must remain inspectable in Account history').toBeDefined();
      expect(filledTargetRoute?.filledSourceAmount).toBe(filledSourceRoute?.filledSourceAmount);
      expect(filledTargetRoute?.filledTargetAmount).toBe(filledSourceRoute?.filledTargetAmount);
      expect(BigInt(filledSourceRoute!.filledSourceAmount), 'full fill must consume the selected 300 USDC').toBe(
        tokenAmount(USDC, 300n),
      );
      const fullSourceAfter = filledSourceState.deltas[String(USDC)];
      const fullTargetAfter = filledTargetState.deltas[String(USDC)];
      await flowStep('Check the history and both balances.');
      await expect
        .poll(
          async () => {
            const [sourceHubDeltas, targetHubDeltas] = await Promise.all([
              readHubCrossDeltas(page, hubId, source.entityId, [USDC]),
              readHubCrossDeltas(page, targetHub.entityId, target.entityId, [USDC]),
            ]);
            return {
              source: sourceHubDeltas[String(USDC)],
              target: targetHubDeltas[String(USDC)],
            };
          },
          {
            timeout: 20_000,
            intervals: [100, 250, 500],
            message: 'both Hubs must commit the exact paired Account ACKs after full fill',
          },
        )
        .toEqual({ source: fullSourceAfter, target: fullTargetAfter });
      expectCrossTransfer(
        fullSourceBefore.deltas[String(USDC)],
        fullSourceAfter,
        BigInt(filledSourceRoute!.filledSourceAmount),
        fullSourceBefore.ownerIsLeft,
        'spend',
        'full source Account',
      );
      expectCrossTransfer(
        fullTargetBefore.deltas[String(USDC)],
        fullTargetAfter,
        BigInt(filledTargetRoute!.filledTargetAmount),
        fullTargetBefore.ownerIsLeft,
        'receive',
        'full target Account',
      );
      await expect(page.getByTestId('cross-order-row')).toHaveCount(0, { timeout: 15_000 });

      // The 26 WETH faucet and the 25 WETH order both exceed the opening
      // $50k budget. Authorize only this pair after the 300 USDC full fill.
      const sourceConsent = await authorizePaidRebalance(page, source, hubId, {
        tokenId: WETH, amount: tokenAmount(WETH, 26n),
      });
      const targetConsent = await authorizePaidRebalance(page, target, targetHub.entityId, {
        tokenId: USDC, amount: tokenAmount(USDC, 100_000n),
      });
      const wethUsdcBook = await readHubPairSnapshot(page, sourceHubProfile, wethUsdcCrossPair!.pairId);
      const bestBidSize = BigInt(wethUsdcBook.bids[0]?.size ?? 0);
      const orderLots = tokenAmount(WETH, 25n) / getSwapLotScale(WETH);
      expect(bestBidSize, 'the MM best bid must have executable WETH liquidity').toBeGreaterThan(0n);
      expect(bestBidSize, '25 WETH must exceed the best bid and leave a partial remainder').toBeLessThan(
        orderLots,
      );
      // Fund 26 WETH so the 25 WETH partial order keeps >=25 WETH outbound capacity
      // even after H1 auto-collateralizes and deducts its 1 bps + base collateral fee.
      await faucetOffchain(page, primaryHubApiBaseUrl, source.entityId, hubId, WETH, '26');
      await waitForOutCapAtLeast(page, source.entityId, hubId, WETH, tokenAmount(WETH, 25n));
      const [partialSourceBefore, partialTargetBefore] = await Promise.all([
        readCrossState(page, source, hubId),
        readCrossState(page, target, targetHub.entityId),
      ]);
      expect(
        partialSourceBefore.deltas[String(WETH)],
        'source WETH delta must exist before partial fill',
      ).toBeDefined();
      expect(
        partialTargetBefore.deltas[String(USDC)],
        'target USDC delta must exist before partial fill',
      ).toBeDefined();
      const partialOrderId = await placeCrossOrder(page, {
        source,
        hubId,
        targetEntityId: target.entityId,
        side: 'sell',
        fromTokenId: WETH,
        toTokenId: USDC,

        amount: '25',
        price: formatUnits(BigInt(wethUsdcBook.bids[0]!.price), 4),
      });
      const partial = { routeId: partialOrderId };
      await flowStep('A part is filled and the rest waits.');
      await expect
        .poll(
          async () => {
            const book = await readHubPairSnapshot(page, sourceHubProfile, wethUsdcCrossPair!.pairId);
            const ownAsk = book.asks.find(level => level.orderIds?.some(id => id.endsWith(`:${partialOrderId}`)));
            return {
              makerBidConsumed: book.bids.every(level => level.price !== wethUsdcBook.bids[0]?.price),
              remaining:
                BigInt(ownAsk?.size ?? 0) > 0n &&
                BigInt(ownAsk?.size ?? 0) < orderLots,
            };
          },
          {
            timeout: 30_000,
            intervals: [250, 500, 1000],
            message: 'Hub must commit a partial match and leave the user remainder in the book',
          },
        )
        .toEqual({ makerBidConsumed: true, remaining: true });
      await waitForCrossRouteMaterialized(
        page,
        target,
        targetHub.entityId,
        partial.routeId,
        'real MM target partial financial leg',
      );
      const [pendingSourceState, pendingTargetState] = await Promise.all([
        readCrossState(page, source, hubId),
        readCrossState(page, target, targetHub.entityId),
      ]);
      expect(
        BigInt(pendingSourceState.deltas[String(WETH)].leftHold) +
          BigInt(pendingSourceState.deltas[String(WETH)].rightHold),
        'partial source remainder must remain held until explicit Clear',
      ).toBeGreaterThan(0n);
      expect(
        BigInt(pendingTargetState.deltas[String(USDC)].leftHold) +
          BigInt(pendingTargetState.deltas[String(USDC)].rightHold),
        'partial target remainder must remain held until explicit Clear',
      ).toBeGreaterThan(0n);
      const clearButton = page
        .locator(`[data-testid="cross-order-row"][data-order-id="${partialOrderId}"]`)
        .getByTestId('cross-order-cancel-clear');
      await flowStep('Close the rest.');
      await expect(clearButton, 'real MM partial remainder must expose Clear + Close').toBeVisible({ timeout: 20_000 });
      await clearButton.click();
      await flushRuntime(page, 5);
      await Promise.all([
        waitForCrossRouteStatus(page, source, hubId, partial.routeId, ['settled'], 'real MM source clear'),
        waitForCrossRouteStatus(page, target, targetHub.entityId, partial.routeId, ['settled'], 'real MM target clear'),
      ]);
      await waitForCrossOffersCleared(page, source, hubId, 'real MM partial clear', { orderId: partial.routeId });
      await flowStep('Check the exact amounts on both networks.');
      await expect
        .poll(
          async () => {
            await flushRuntime(page, 3);
            const [sourceState, targetState] = await Promise.all([
              readCrossState(page, source, hubId),
              readCrossState(page, target, targetHub.entityId),
            ]);
            const sourceWeth = sourceState.deltas[String(WETH)];
            const targetUsdc = targetState.deltas[String(USDC)];
            return {
              sourcePulls: sourceState.pulls,
              targetPulls: targetState.pulls,
              sourcePending: sourceState.hasPendingFrame,
              targetPending: targetState.hasPendingFrame,
              sourceMempool: sourceState.mempoolTxs,
              targetMempool: targetState.mempoolTxs,
              sourceHoldsZero: (sourceWeth?.leftHold ?? '0') === '0' && (sourceWeth?.rightHold ?? '0') === '0',
              targetHoldsZero: (targetUsdc?.leftHold ?? '0') === '0' && (targetUsdc?.rightHold ?? '0') === '0',
            };
          },
          {
            timeout: 75_000,
            intervals: [250, 500, 1000],
            message: 'real MM Clear + Close must release both pull legs, settlement holds, and every Account queue',
          },
        )
        .toEqual({
          sourcePulls: 0,
          targetPulls: 0,
          sourcePending: false,
          targetPending: false,
          sourceMempool: [],
          targetMempool: [],
          sourceHoldsZero: true,
          targetHoldsZero: true,
        });
      const [partialSourceAfter, partialTargetAfter] = await Promise.all([
        readCrossState(page, source, hubId),
        readCrossState(page, target, targetHub.entityId),
      ]);
      const partialSourceRoute = partialSourceAfter.routeSummaries.find(route => route.orderId === partial.routeId);
      const partialTargetRoute = partialTargetAfter.routeSummaries.find(route => route.orderId === partial.routeId);
      expect(partialSourceRoute, 'cleared source route must remain inspectable in Account history').toBeDefined();
      expect(partialTargetRoute, 'cleared target route must remain inspectable in Account history').toBeDefined();
      expect(partialSourceRoute?.cumulativeFillRatio).toBeGreaterThan(0);
      expect(partialSourceRoute?.cumulativeFillRatio).toBeLessThan(65_535);
      expect(partialSourceRoute?.filledSourceAmount).toBe(partialTargetRoute?.filledSourceAmount);
      expect(partialSourceRoute?.filledTargetAmount).toBe(partialTargetRoute?.filledTargetAmount);
      expect(BigInt(partialSourceRoute!.filledSourceAmount)).toBeGreaterThan(0n);
      expect(BigInt(partialSourceRoute!.filledSourceAmount)).toBeLessThan(tokenAmount(WETH, 25n));
      await expect
        .poll(
          async () => {
            const [sourceHubDeltas, targetHubDeltas, sourceNow, targetNow] = await Promise.all([
              readHubCrossDeltas(page, hubId, source.entityId, [WETH]),
              readHubCrossDeltas(page, targetHub.entityId, target.entityId, [USDC]),
              readCrossState(page, source, hubId),
              readCrossState(page, target, targetHub.entityId),
            ]);
            // J collateral updates can commit after the close snapshot. Compare
            // both current replicas; exact close economics remain checked below.
            return {
              source: isDeepStrictEqual(sourceHubDeltas[String(WETH)], sourceNow.deltas[String(WETH)]),
              target: isDeepStrictEqual(targetHubDeltas[String(USDC)], targetNow.deltas[String(USDC)]),
            };
          },
          {
            timeout: 20_000,
            intervals: [100, 250, 500],
            message: 'both Hubs must commit the exact paired Account ACKs after partial Clear',
          },
        )
        .toEqual({
          source: true,
          target: true,
        });
      const [sourceFees, targetFees] = await Promise.all([
        signedRebalanceFees(page, sourceConsent, partialSourceBefore, partialSourceAfter),
        signedRebalanceFees(page, targetConsent, partialTargetBefore, partialTargetAfter),
      ]);
      // The fee for the faucet's 26 WETH commits before the order or while it is open.
      expect(targetFees, 'exactly one rebalance fee on the target leg').toHaveLength(1);
      expect(targetFees[0]!, 'partial target signed rebalance fee').toBeGreaterThan(0n);
      expectCrossTransfer(
        partialSourceBefore.deltas[String(WETH)],
        partialSourceAfter.deltas[String(WETH)],
        BigInt(partialSourceRoute!.filledSourceAmount),
        partialSourceBefore.ownerIsLeft,
        'spend',
        'partial source Account',
        sourceFees[0],
      );
      expectCrossTransfer(
        partialTargetBefore.deltas[String(USDC)],
        partialTargetAfter.deltas[String(USDC)],
        BigInt(partialTargetRoute!.filledTargetAmount),
        partialTargetBefore.ownerIsLeft,
        'receive',
        'partial target Account',
        targetFees[0],
      );
    },
  );

  test(
    'cross USDT/USDT orderbook resolves terminal no-market when the selected route relay has no snapshots',
    { tag: '@resilience' },
    async ({ page }) => {
      const baseline = await timedStep('cross_j_no_market.ensure_baseline', () =>
        ensureE2EBaseline(page, {
          apiBaseUrl: API_BASE_URL,
          requireMarketMaker: false,
          requireHubMesh: true,
          minHubCount: 3,
        }),
      );
      const hubId = getPrimaryHubId(baseline);
      const primaryHubApiBaseUrl = getPrimaryHubApiBaseUrl(baseline, hubId);
      const primaryHubName = getPrimaryHubName(baseline, hubId);
      const targetHub = await timedStep('cross_j_no_market.resolve_rpc2_hub', () =>
        getSecondaryHubInfo(page, hubId, primaryHubName, primaryHubApiBaseUrl),
      );

      await timedStep('cross_j_no_market.goto', () =>
        gotoApp(page, { appBaseUrl: APP_BASE_URL, initTimeoutMs: INIT_TIMEOUT, settleMs: 1200 }),
      );
      const mnemonic = Wallet.createRandom().mnemonic!.phrase;
      const source = await timedStep('cross_j_no_market.create_runtime', () =>
        createWalletIdentity(page, 'cross-no-market', mnemonic),
      );
      await timedStep('cross_j_no_market.default_jurisdictions', () =>
        waitForDefaultJurisdictionReplicas(page, 'cross-no-market'),
      );
      const target = await timedStep('cross_j_no_market.import_rpc2_sibling', () =>
        importRpc2SiblingEntity(page, mnemonic, 'cross-no-market'),
      );
      await timedStep('cross_j_no_market.connect_primary', () =>
        connectRuntimeToHubWithCredit(page, source, hubId, '10000', SWAP_TOKENS),
      );
      await timedStep('cross_j_no_market.connect_rpc2', () =>
        ensureDirectHubAccount(page, target, targetHub.entityId, SWAP_TOKENS, 150_000),
      );

      await timedStep('cross_j_no_market.install_silent_relay', () =>
        installSilentRelayWebSocket(page, { currentPage: true }),
      );
      await timedStep('cross_j_no_market.open_swap', async () => {
        await openSwapWorkspace(page);
        await selectSourceChainInSwap(page, source.entityId);
        await selectCounterpartyInSwap(page, hubId);
        await selectCrossRoute(page, target.entityId);
        await configureTokens(page, USDT, USDT);
      });

      const orderbook = page.getByTestId('orderbook').locator('visible=true').first();
      const panel = orderbook;
      await flowStep('Look at the empty market: it must say so and not load forever.');
      await expect(
        orderbook,
        'cross route must keep the right-side orderbook mounted when stream is silent',
      ).toBeVisible({ timeout: 20_000 });
      await expect(panel, 'cross no-market state must still render the orderbook panel').toBeVisible({
        timeout: 20_000,
      });
      await expect
        .poll(async () => String((await panel.getAttribute('data-pair-id')) || ''), {
          timeout: 10_000,
          intervals: [100, 250, 500],
          message: 'silent cross route must subscribe to a cross venue id',
        })
        .toMatch(/^cross:/);
      await expect
        .poll(async () => hasSilentRelayMarketSubscribe(page, ['cross:']), {
          timeout: 10_000,
          intervals: [100, 250, 500],
          message: 'cross orderbook must actually send market_subscribe before terminal no-market is accepted',
        })
        .toBe(true);
      await expect
        .poll(async () => String((await panel.getAttribute('data-status')) || ''), {
          timeout: 12_000,
          intervals: [250, 500, 1000],
          message: 'silent cross relay must resolve to no-market instead of hanging in syncing',
        })
        .toBe('no-market');
      await expect(orderbook.getByTestId('orderbook-source-status').first()).toContainText(/No market/i, {
        timeout: 5_000,
      });
      await expect(orderbook.getByTestId('orderbook-source-status').first()).not.toContainText(/syncing|loading/i, {
        timeout: 5_000,
      });
      const recommendation = page.getByTestId('swap-route-recommendation').first();
      await expect(
        recommendation,
        'terminal no-market direct cross route should show manual route candidates',
      ).toBeVisible({ timeout: 10_000 });
      await expect
        .poll(async () => await page.getByTestId('swap-route-recommendation-row').count(), {
          timeout: 5_000,
          intervals: [100, 250, 500],
        })
        .toBeGreaterThan(0);
      await expect
        .poll(
          async () => ({
            asks: await orderbook.getByTestId('book-row-ask').count(),
            bids: await orderbook.getByTestId('book-row-bid').count(),
          }),
          {
            timeout: 5_000,
            intervals: [100, 250, 500],
          },
        )
        .toEqual({ asks: 0, bids: 0 });
    },
  );

  test(
    'Tron sibling inherits rebalance policy and auto-collateralizes USDC after faucet',
    { tag: '@functional' },
    async ({ page }) => {
      const baseline = await timedStep('cross_j_tron_rebalance.ensure_baseline', () =>
        ensureE2EBaseline(page, {
          apiBaseUrl: API_BASE_URL,
          requireMarketMaker: false,
          requireHubMesh: true,
          minHubCount: 3,
        }),
      );
      const hubId = getPrimaryHubId(baseline);
      const primaryHubApiBaseUrl = getPrimaryHubApiBaseUrl(baseline, hubId);
      const primaryHubName = getPrimaryHubName(baseline, hubId);
      const targetHub = await timedStep('cross_j_tron_rebalance.resolve_rpc2_hub', () =>
        getSecondaryHubInfo(page, hubId, primaryHubName, primaryHubApiBaseUrl),
      );

      await timedStep('cross_j_tron_rebalance.goto', () =>
        gotoApp(page, { appBaseUrl: APP_BASE_URL, initTimeoutMs: INIT_TIMEOUT, settleMs: 1200 }),
      );
      const mnemonic = Wallet.createRandom().mnemonic!.phrase;
      await timedStep('cross_j_tron_rebalance.create_runtime', () =>
        createWalletIdentity(page, 'cross-tron-rebalance', mnemonic),
      );
      await timedStep('cross_j_tron_rebalance.default_jurisdictions', () =>
        waitForDefaultJurisdictionReplicas(page, 'cross-tron-rebalance'),
      );
      const target = await timedStep('cross_j_tron_rebalance.import_rpc2_sibling', () =>
        importRpc2SiblingEntity(page, mnemonic, 'cross-tron-rebalance'),
      );
      expect(
        /tron|rpc2/i.test(target.jurisdictionName),
        `target sibling must be in Tron/rpc2 jurisdiction, got ${target.jurisdictionName}`,
      ).toBe(true);

      await timedStep('cross_j_tron_rebalance.connect_rpc2', () =>
        ensureDirectHubAccount(page, target, targetHub.entityId, SWAP_TOKENS, 150_000),
      );
      await flowStep('Wait for the limits of the Account.');
      const policySnapshot = await timedStep('cross_j_tron_rebalance.wait_policy', () =>
        waitForRebalancePolicy(page, target, targetHub.entityId, USDC),
      );
      expect(policySnapshot.jurisdiction).toMatch(/tron|rpc2/i);
      expect(BigInt(policySnapshot.policy?.r2cRequestSoftLimit || '0')).toBe(DEFAULT_USDC_REBALANCE_SOFT_LIMIT);

      const consent = await authorizePaidRebalance(page, target, targetHub.entityId);
      await timedStep('cross_j_tron_rebalance.faucet_usdc_over_soft_limit', () =>
        faucetOffchain(page, primaryHubApiBaseUrl, target.entityId, targetHub.entityId, USDC, '700'),
      );
      await flowStep('The hub locks collateral by itself.');
      const secured = await timedStep('cross_j_tron_rebalance.wait_secured', () =>
        waitForRebalanceSecured(page, target, targetHub.entityId, USDC),
      );
      const fees = await signedRebalanceFees(page, consent, policySnapshot, secured);
      expect(fees, 'one authorized Tron collateral request must be committed').toHaveLength(1);
      expect(fees[0]!).toBeGreaterThan(0n);
      expect(fees[0]! * 10_000n).toBeLessThan(tokenAmount(USDC, 700n) * 50n);
      expect(
        BigInt(secured.collateral),
        `Tron USDC collateral must be positive: ${JSON.stringify(secured)}`,
      ).toBeGreaterThan(0n);
      expect(BigInt(secured.uncollateralized), `Tron USDC debt must be secured: ${JSON.stringify(secured)}`).toBe(0n);
      expect(
        secured.lastFinalizedJHeight,
        `Tron jwatch must finalize AccountSettled: ${JSON.stringify(secured)}`,
      ).toBeGreaterThan(0);
    },
  );

  const checkOneClickTarget =
    (existing: boolean) =>
    async ({ page }: { page: Page }) => {
      const browserConsole = attachBrowserConsoleGuard(page);
      page.on('console', message => {
        if (message.text().includes('[INFO][p2p] ingress.entity_inputs')) {
          console.log(`[E2E-P2P] ${message.text()}`);
        }
      });
      const baseline = await timedStep('cross_j_auto_setup.ensure_baseline', () =>
        ensureE2EBaseline(page, {
          apiBaseUrl: API_BASE_URL,
          requireMarketMaker: false,
          requireHubMesh: true,
          minHubCount: 3,
        }),
      );
      // The wallet opens H1 on both networks at boot. H2 has the same
      // cross-network market but no target Account until the swap starts.
      const hubId = existing ? getPrimaryHubId(baseline) : baseline.hubs?.find(hub => hub.name === 'H2')?.entityId;
      if (!hubId) throw new Error('CROSS_SETUP_HUB_MISSING');
      const primaryHubApiBaseUrl = getPrimaryHubApiBaseUrl(baseline, hubId);
      const primaryHubName = getPrimaryHubName(baseline, hubId);
      const targetHub = await timedStep('cross_j_auto_setup.resolve_rpc2_hub', () =>
        getSecondaryHubInfo(page, hubId, primaryHubName, primaryHubApiBaseUrl),
      );

      await timedStep('cross_j_auto_setup.goto', () =>
        gotoApp(page, { appBaseUrl: APP_BASE_URL, initTimeoutMs: INIT_TIMEOUT, settleMs: 1200 }),
      );
      const mnemonic = Wallet.createRandom().mnemonic!.phrase;
      const source = await timedStep('cross_j_auto_setup.create_runtime', () =>
        createWalletIdentity(page, 'cross-auto-setup', mnemonic),
      );
      await timedStep('cross_j_auto_setup.default_jurisdictions', () =>
        waitForDefaultJurisdictionReplicas(page, 'cross-auto-setup'),
      );
      const target = await timedStep('cross_j_auto_setup.import_rpc2_sibling', () =>
        importRpc2SiblingEntity(page, mnemonic, 'cross-auto-setup'),
      );
      await timedStep('cross_j_auto_setup.connect_primary', () =>
        connectRuntimeToHubWithCredit(page, source, hubId, '10000', SWAP_TOKENS),
      );
      await timedStep('cross_j_auto_setup.faucet_source_weth', () =>
        fundIsolatedWeth(page, source, hubId, 1n),
      );
      await timedStep('cross_j_auto_setup.wait_source_weth', () =>
        waitForOutCapAtLeast(page, source.entityId, hubId, WETH, 1n * 10n ** 16n),
      );
      await timedStep('cross_j_auto_setup.install_synthetic_relay', () =>
        installSilentRelayWebSocket(page, {
          currentPage: true,
          marketSnapshots: [
            {
              bids: [{ price: '24900000', size: 1000 }],
              asks: [{ price: '25100000', size: 1000 }],
            },
          ],
        }),
      );

      await page.evaluate(() => {
        const view = window as CrossRuntimeWindow & { __crossJClickAt?: number };
        const browserProcess = (
          globalThis as typeof globalThis & {
            process?: { env?: Record<string, string | undefined> };
          }
        ).process;
        if (browserProcess?.env) {
          browserProcess.env.XLN_P2P_INGRESS_PROFILE = '1';
        }
        const longTasks: Array<{ startTime: number; duration: number; name: string }> = [];
        (view as typeof view & { __crossJLongTasks?: typeof longTasks }).__crossJLongTasks = longTasks;
        if (typeof PerformanceObserver === 'function') {
          const observer = new PerformanceObserver(list => {
            for (const entry of list.getEntries()) {
              longTasks.push({
                startTime: Math.round(entry.startTime),
                duration: Math.round(entry.duration),
                name: entry.name,
              });
            }
          });
          observer.observe({ entryTypes: ['longtask'] });
        }
      });

      const expectedTargetAmount = 24_900_000n;
      // H1 on the target network is opened at wallet boot. Only the source uses the explicit 10k fixture.
      const openingCredit = tokenAmount(USDC, 50_000n);
      const readTargetCredit = () =>
        page.evaluate(
          ({ entityId, hubId, tokenId }) => {
            const env = (window as CrossRuntimeWindow).__xln?.env();
            const owner = String(entityId).toLowerCase();
            const counterparty = String(hubId).toLowerCase();
            const replica = Array.from(env?.state.eReplicas?.values?.() || []).find(
              (candidate: any) =>
                String(candidate?.state?.entityId || candidate?.entityId || '').toLowerCase() === owner,
            );
            if (!replica) throw new Error('CROSS_TARGET_REPLICA_MISSING');
            const account = replica.state.accounts.get(counterparty);
            const delta = account?.state?.deltas?.get?.(tokenId);
            if (!account) return null;
            if (!delta) return { peerCreditLimit: 'uninitialized', inboundHold: 'uninitialized' };
            const ownerIsLeft = owner === String(account.state.leftEntity || '').toLowerCase();
            return {
              peerCreditLimit: String(ownerIsLeft ? delta.rightCreditLimit : delta.leftCreditLimit),
              inboundHold: String(ownerIsLeft ? delta.rightHold : delta.leftHold),
            };
          },
          {
            entityId: target.entityId,
            hubId: targetHub.entityId,
            tokenId: USDC,
          },
        );
      if (existing) {
        await waitForAccountReady(page, target, targetHub.entityId, [USDC], 90_000);
        await expect.poll(readTargetCredit, { timeout: 30_000 }).toEqual({
          peerCreditLimit: openingCredit.toString(),
          inboundHold: '0',
        });
        expect(await inCap(page, target.entityId, targetHub.entityId, USDC)).toBe(openingCredit);
      } else {
        expect(await readTargetCredit(), 'the destination Account must be absent before the swap').toBeNull();
      }

      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Profiler.enable');
      await cdp.send('Profiler.start');
      await timedStep('cross_j_auto_setup.submit_one_click_swap', () =>
        placeCrossOrder(page, {
          source,
          hubId,
          targetEntityId: target.entityId,
          side: 'sell',
          amount: '0.01',
          price: '2490.0000',
        }),
      );
      const { profile } = (await cdp.send('Profiler.stop')) as {
        profile: {
          nodes: Array<{
            id: number;
            callFrame: { functionName: string; url: string; lineNumber: number };
            children?: number[];
          }>;
          samples?: number[];
          timeDeltas?: number[];
        };
      };
      await cdp.detach();
      const cpuByNode = new Map<number, number>();
      for (const [index, nodeId] of (profile.samples ?? []).entries()) {
        cpuByNode.set(nodeId, (cpuByNode.get(nodeId) ?? 0) + Number(profile.timeDeltas?.[index] ?? 0) / 1000);
      }
      const nodeById = new Map(profile.nodes.map(node => [node.id, node]));
      const parentById = new Map<number, number>();
      for (const node of profile.nodes) {
        for (const childId of node.children ?? []) parentById.set(childId, node.id);
      }
      const inclusiveCpuByNode = new Map<number, number>();
      for (const [index, sampleNodeId] of (profile.samples ?? []).entries()) {
        const sampleMs = Number(profile.timeDeltas?.[index] ?? 0) / 1000;
        let nodeId: number | undefined = sampleNodeId;
        while (nodeId !== undefined) {
          inclusiveCpuByNode.set(nodeId, (inclusiveCpuByNode.get(nodeId) ?? 0) + sampleMs);
          nodeId = parentById.get(nodeId);
        }
      }
      const cpuTop = [...cpuByNode]
        .map(([nodeId, selfMs]) => ({ node: nodeById.get(nodeId), selfMs: Math.round(selfMs) }))
        .filter(row => row.node && row.node.callFrame.functionName !== '(idle)')
        .sort((left, right) => right.selfMs - left.selfMs)
        .slice(0, 20)
        .map(row => ({
          functionName: row.node!.callFrame.functionName,
          selfMs: row.selfMs,
          url: row.node!.callFrame.url,
          lineNumber: row.node!.callFrame.lineNumber + 1,
        }));
      const longTasks = await page.evaluate(
        () =>
          (
            window as CrossRuntimeWindow & {
              __crossJLongTasks?: Array<{ startTime: number; duration: number; name: string }>;
            }
          ).__crossJLongTasks ?? [],
      );
      console.log(`[E2E-CROSS-J-CPU] ${JSON.stringify(cpuTop)}`);
      const inclusiveCpuTop = [...inclusiveCpuByNode]
        .map(([nodeId, inclusiveMs]) => ({ node: nodeById.get(nodeId), inclusiveMs: Math.round(inclusiveMs) }))
        .filter(row => row.node && !['(root)', '(idle)', '(program)'].includes(row.node.callFrame.functionName))
        .sort((left, right) => right.inclusiveMs - left.inclusiveMs)
        .slice(0, 40)
        .map(row => ({
          functionName: row.node!.callFrame.functionName,
          inclusiveMs: row.inclusiveMs,
          url: row.node!.callFrame.url,
          lineNumber: row.node!.callFrame.lineNumber + 1,
        }));
      console.log(`[E2E-CROSS-J-CPU-INCLUSIVE] ${JSON.stringify(inclusiveCpuTop)}`);
      console.log(`[E2E-CROSS-J-LONG-TASKS] ${JSON.stringify(longTasks.slice(-30))}`);
      await timedStep('cross_j_auto_setup.wait_target_account', () =>
        waitForAccountReady(page, target, targetHub.entityId, [USDC], 90_000),
      );
      const targetLimit = existing ? openingCredit : expectedTargetAmount;
      await expect
        .poll(readTargetCredit, {
          timeout: 30_000,
          intervals: [250, 500, 1000],
          message: 'reserve only the requested USDC and preserve any existing target credit',
        })
        .toEqual({
          peerCreditLimit: targetLimit.toString(),
          inboundHold: expectedTargetAmount.toString(),
        });
      expect(
        await inCap(page, target.entityId, targetHub.entityId, USDC),
        'the remaining inbound capacity excludes exactly the amount on hold',
      ).toBe(targetLimit - expectedTargetAmount);
      expectBrowserConsoleClean(browserConsole, 'cross_j_auto_setup');
    };

  test(
    'cross swap one-click prepares missing target account and inbound credit',
    { tag: '@functional' },
    checkOneClickTarget(false),
  );

  test(
    'cross swap one-click preserves existing target credit and holds only the requested amount',
    { tag: '@functional' },
    checkOneClickTarget(true),
  );

  test(
    'cross WETH/USDC ignores non-takeable orderbook side before filling the takeable side',
    { tag: '@resilience' },
    async ({ page }, testInfo) => {
      console.log(`[E2E-BUDGET] cross_j_wrong_side timeoutMs=${testInfo.timeout}`);
      const baseline = await timedStep('cross_j_wrong_side.ensure_baseline', () =>
        ensureE2EBaseline(page, {
          apiBaseUrl: API_BASE_URL,
          requireMarketMaker: false,
          requireHubMesh: true,
          minHubCount: 3,
        }),
      );
      const hubId = getPrimaryHubId(baseline);
      const primaryHubApiBaseUrl = getPrimaryHubApiBaseUrl(baseline, hubId);
      const primaryHubName = getPrimaryHubName(baseline, hubId);
      const targetHub = await timedStep('cross_j_wrong_side.resolve_rpc2_hub', () =>
        getSecondaryHubInfo(page, hubId, primaryHubName, primaryHubApiBaseUrl),
      );

      await timedStep('cross_j_wrong_side.goto', () =>
        gotoApp(page, { appBaseUrl: APP_BASE_URL, initTimeoutMs: INIT_TIMEOUT, settleMs: 1200 }),
      );
      const mnemonic = Wallet.createRandom().mnemonic!.phrase;
      const source = await timedStep('cross_j_wrong_side.create_runtime', () =>
        createWalletIdentity(page, 'cross-wrong-side', mnemonic),
      );
      await timedStep('cross_j_wrong_side.default_jurisdictions', () =>
        waitForDefaultJurisdictionReplicas(page, 'cross-wrong-side'),
      );
      const target = await timedStep('cross_j_wrong_side.import_rpc2_sibling', () =>
        importRpc2SiblingEntity(page, mnemonic, 'cross-wrong-side'),
      );
      await timedStep('cross_j_wrong_side.connect_primary', () =>
        connectRuntimeToHubWithCredit(page, source, hubId, '10000', SWAP_TOKENS),
      );
      await timedStep('cross_j_wrong_side.connect_rpc2', () =>
        ensureDirectHubAccount(page, target, targetHub.entityId, SWAP_TOKENS, 150_000),
      );
      await timedStep('cross_j_wrong_side.faucet_source_weth', () =>
        fundIsolatedWeth(page, source, hubId, 1n),
      );
      await timedStep('cross_j_wrong_side.wait_source_weth', () =>
        waitForOutCapAtLeast(page, source.entityId, hubId, WETH, 1n * 10n ** 16n),
      );

      await timedStep('cross_j_wrong_side.install_synthetic_relay', () =>
        installSilentRelayWebSocket(page, {
          currentPage: true,
          marketSnapshots: [
            {
              bids: [{ price: '24900000', size: 1000 }],
              asks: [{ price: '25100000', size: 1000 }],
            },
          ],
        }),
      );
      await timedStep('cross_j_wrong_side.open_swap', () => openSwapWorkspace(page));
      await timedStep('cross_j_wrong_side.select_source', () => selectSourceChainInSwap(page, source.entityId));
      await timedStep('cross_j_wrong_side.select_counterparty', () => selectCounterpartyInSwap(page, hubId));
      await timedStep('cross_j_wrong_side.configure_pair', () => configurePair(page, 'sell'));
      await timedStep('cross_j_wrong_side.select_cross_route', () => selectCrossRoute(page, target.entityId));

      await flowStep('Read the offers of both sides.');
      await expectCrossOrderbookReady(page);
      await expectSwapTokens(page, WETH, USDC);
      await expectDirectCrossOrderbookReady(page);
      await expectCrossOrderbookReady(page);
      await expectSwapTokens(page, WETH, USDC);
      await expect(visibleOrderbookRow(page, 'ask'), 'synthetic cross book must show a non-takeable ask').toBeVisible({
        timeout: 10_000,
      });
      await expect(visibleOrderbookRow(page, 'bid'), 'synthetic cross book must show a takeable bid').toBeVisible({
        timeout: 10_000,
      });

      await flowStep('Click an offer that cannot be taken, then one that can.');
      await expectCrossLevelSetsOnlyPrice(page, 'ask', WETH, USDC);
      await clickCrossOrderbookLevel(page, 'bid', WETH, USDC);
    },
  );

  test(
    'cross WETH/USDT displays prices as stable quote per WETH for Tron source',
    { tag: '@functional' },
    async ({ page }) => {
      const baseline = await timedStep('cross_j_stable_quote.ensure_baseline', () =>
        ensureE2EBaseline(page, {
          apiBaseUrl: API_BASE_URL,
          requireMarketMaker: false,
          requireHubMesh: true,
          minHubCount: 3,
        }),
      );
      const testnetHubId = getPrimaryHubId(baseline);
      const primaryHubApiBaseUrl = getPrimaryHubApiBaseUrl(baseline, testnetHubId);
      const primaryHubName = getPrimaryHubName(baseline, testnetHubId);
      const tronHub = await timedStep('cross_j_stable_quote.resolve_rpc2_hub', () =>
        getSecondaryHubInfo(page, testnetHubId, primaryHubName, primaryHubApiBaseUrl),
      );

      await timedStep('cross_j_stable_quote.goto', () =>
        gotoApp(page, { appBaseUrl: APP_BASE_URL, initTimeoutMs: INIT_TIMEOUT, settleMs: 1200 }),
      );
      const mnemonic = Wallet.createRandom().mnemonic!.phrase;
      const testnetEntity = await timedStep('cross_j_stable_quote.create_runtime', () =>
        createWalletIdentity(page, 'cross-stable-quote', mnemonic),
      );
      await timedStep('cross_j_stable_quote.default_jurisdictions', () =>
        waitForDefaultJurisdictionReplicas(page, 'cross-stable-quote'),
      );
      const tronEntity = await timedStep('cross_j_stable_quote.import_rpc2_sibling', () =>
        importRpc2SiblingEntity(page, mnemonic, 'cross-stable-quote'),
      );
      await timedStep('cross_j_stable_quote.connect_testnet', () =>
        connectRuntimeToHubWithCredit(page, testnetEntity, testnetHubId, '10000', SWAP_TOKENS),
      );
      await timedStep('cross_j_stable_quote.connect_tron', () =>
        ensureDirectHubAccount(page, tronEntity, tronHub.entityId, SWAP_TOKENS, 150_000),
      );

      await timedStep('cross_j_stable_quote.install_synthetic_relay', () =>
        installSilentRelayWebSocket(page, {
          currentPage: true,
          marketSnapshots: [
            {
              bids: [{ price: '25000000', size: 1000 }],
              asks: [{ price: '25100000', size: 1000 }],
            },
          ],
        }),
      );
      await timedStep('cross_j_stable_quote.open_swap', async () => {
        await timedStep('cross_j_stable_quote.workspace', () => openSwapWorkspace(page));
        await timedStep('cross_j_stable_quote.source', () => selectSourceChainInSwap(page, tronEntity.entityId));
        await timedStep('cross_j_stable_quote.hub', () => selectCounterpartyInSwap(page, tronHub.entityId));
        await timedStep('cross_j_stable_quote.tokens', () => configureTokens(page, WETH, USDT));
        await timedStep('cross_j_stable_quote.route', () => selectCrossRoute(page, testnetEntity.entityId));
      });

      await flowStep('Read the names of the networks and the tokens.');
      await expectCrossOrderbookReady(page, {
        titlePattern: /WETH\s*\(Tron\)\s*-\s*USDT\s*\(Testnet\)/,
        pairIdPattern: /^cross:stack:31338:[^/]+:2\/stack:31337:[^/]+:3$/,
      });
      const expectCatalogs = async (tronInput: 'swap-give' | 'swap-want'): Promise<void> => {
        for (const inputId of ['swap-give', 'swap-want'] as const) {
          const trigger = page.getByTestId(inputId).locator('..').getByRole('button');
          await trigger.click();
          const options = page.getByRole('listbox');
          await expect(options).toBeVisible();
          for (const symbol of ['TRX', 'SUN']) {
            await expect(
              options.getByRole('option', { name: new RegExp(`^${symbol}\\b`) }),
              `${inputId} must use its own jurisdiction's token catalog`,
            ).toHaveCount(inputId === tronInput ? 1 : 0);
          }
          await trigger.click();
          await expect(options).toHaveCount(0);
        }
      };
      await expectCatalogs('swap-give');
      await expectSwapAssetRoute(page, WETH, 'Tron', USDT, 'Testnet');
      await expect(page.getByTestId('swap-give').locator('..').getByRole('button')).toHaveAccessibleName('WETH Tron');
      await expect(page.getByTestId('swap-want').locator('..').getByRole('button')).toHaveAccessibleName(
        'USDT Testnet',
      );
      await expect(
        visibleOrderbookRow(page, 'bid').locator('.bk-price'),
        'cross WETH/USDT price must be displayed as USDT per WETH, not inverted WETH per USDT',
      ).toHaveText('2,500.0000', { timeout: 10_000 });
      await expectSwapTokens(page, WETH, USDT);

      await flowStep('Choose USDT on both networks.');
      await timedStep('cross_j_stable_quote.select_stable_assets', () => configureTokens(page, USDT, USDT));
      await expectSwapTokens(page, USDT, USDT);
      await expectCrossOrderbookReady(page, {
        titlePattern: /USDT\s*\(Testnet\)\s*-\s*USDT\s*\(Tron\)/i,
        pairIdPattern: /^cross:stack:31337:[^/]+:3\/stack:31338:[^/]+:3$/,
      });
      await expectSwapAssetRoute(page, USDT, 'Tron', USDT, 'Testnet');

      await flowStep('Reverse the swap and return.');
      await timedStep('cross_j_stable_quote.reverse_same_symbol_asset_identity', async () => {
        await page.getByTestId('swap-flip').click();
      });
      await expectSwapAssetRoute(page, USDT, 'Testnet', USDT, 'Tron');
      await expectCatalogs('swap-want');
      await expectCrossOrderbookReady(page, {
        titlePattern: /USDT\s*\(Testnet\)\s*-\s*USDT\s*\(Tron\)/,
        pairIdPattern: /^cross:stack:31337:[^/]+:3\/stack:31338:[^/]+:3$/,
      });

      await timedStep('cross_j_stable_quote.restore_original_cross_direction', async () => {
        await page.getByTestId('swap-flip').click();
      });
      await expectSwapAssetRoute(page, USDT, 'Tron', USDT, 'Testnet');

      await expectCatalogs('swap-give');

      await flowStep('Sell USDT for WETH.');
      await timedStep('cross_j_stable_quote.configure_reverse_stable_source', async () => {
        await configureTokens(page, USDT, WETH);
        await selectCrossRoute(page, testnetEntity.entityId);
      });
      await expectCrossOrderbookReady(page, {
        titlePattern: /WETH\s*\(Testnet\)\s*-\s*USDT\s*\(Tron\)/,
        pairIdPattern: /^cross:stack:31337:[^/]+:2\/stack:31338:[^/]+:3$/,
      });
      await expect(
        visibleOrderbookRow(page, 'bid').locator('.bk-price'),
        'cross USDT/WETH must still display stable quote per WETH, not inverted WETH per USDT',
      ).toHaveText('2,500.0000', { timeout: 10_000 });
      await expectSwapTokens(page, USDT, WETH);
    },
  );

  test(
    'two users can place full, partial, and disputed cross-j swaps through the shared swap builder',
    { tag: '@resilience' },
    async ({ browser, page }) => {
      let aliceContext: BrowserContext | null = null;
      let bobContext: BrowserContext | null = null;

      try {
        const baseline = await timedStep('cross_j_swap.ensure_baseline', () =>
          ensureE2EBaseline(page, {
            apiBaseUrl: API_BASE_URL,
            requireMarketMaker: false,
            requireHubMesh: true,
            minHubCount: 3,
          }),
        );
        const hubId = getPrimaryHubId(baseline);
        const primaryHubApiBaseUrl = getPrimaryHubApiBaseUrl(baseline, hubId);
        const primaryHubName = getPrimaryHubName(baseline, hubId);
        const primaryHubRuntimeSeed = getIsolatedHubRuntimeSeed(primaryHubName);
        const targetHub = await timedStep('cross_j_swap.resolve_rpc2_hub', () =>
          getSecondaryHubInfo(page, hubId, primaryHubName, primaryHubApiBaseUrl),
        );
        const targetHubId = targetHub.entityId;

        const sourceHubProfile = baseline.hubs?.find(hub => normalizeId(hub.entityId) === normalizeId(hubId));
        if (!sourceHubProfile) throw new Error(`CROSS_J_SOURCE_HUB_PROFILE_MISSING:${hubId}`);
        const sourceAskSize = async (orderId: string, pairId: string): Promise<bigint> => {
          const book = await readHubPairSnapshot(page, sourceHubProfile, pairId);
          const level = book.asks.find(ask => ask.orderIds?.some(id => id.endsWith(`:${orderId}`)));
          return level ? BigInt(level.size) : 0n;
        };

        aliceContext = await browser.newContext({ ignoreHTTPSErrors: true });
        bobContext = await browser.newContext({ ignoreHTTPSErrors: true });
        const alicePage = await aliceContext.newPage();
        const bobPage = await bobContext.newPage();

        await Promise.all([
          timedStep('cross_j_swap.alice.goto', () =>
            gotoApp(alicePage, { appBaseUrl: APP_BASE_URL, initTimeoutMs: INIT_TIMEOUT, settleMs: 1200 }),
          ),
          timedStep('cross_j_swap.bob.goto', () =>
            gotoApp(bobPage, { appBaseUrl: APP_BASE_URL, initTimeoutMs: INIT_TIMEOUT, settleMs: 1200 }),
          ),
        ]);

        // Cross-j tests reset the hub mesh aggressively. Reusing demo mnemonics
        // reuses runtimeId/entityId, so a fresh browser can accidentally pair a
        // local restored account with a reset hub or receive stale relay frames.
        // New mnemonics keep every run in a distinct bilateral namespace.
        const aliceMnemonic = Wallet.createRandom().mnemonic!.phrase;
        const bobMnemonic = Wallet.createRandom().mnemonic!.phrase;
        const alice = await timedStep('cross_j_swap.alice.create_runtime', () =>
          createWalletIdentity(alicePage, 'alice-cross', aliceMnemonic),
        );
        const bob = await timedStep('cross_j_swap.bob.create_runtime', () =>
          createWalletIdentity(bobPage, 'bob-cross', bobMnemonic),
        );
        await Promise.all([
          timedStep('cross_j_swap.alice.default_jurisdictions', () =>
            waitForDefaultJurisdictionReplicas(alicePage, 'alice'),
          ),
          timedStep('cross_j_swap.bob.default_jurisdictions', () => waitForDefaultJurisdictionReplicas(bobPage, 'bob')),
        ]);

        const [aliceRpc2, bobRpc2] = await Promise.all([
          timedStep('cross_j_swap.alice.import_rpc2_sibling', () =>
            importRpc2SiblingEntity(alicePage, aliceMnemonic, 'alice'),
          ),
          timedStep('cross_j_swap.bob.import_rpc2_sibling', () => importRpc2SiblingEntity(bobPage, bobMnemonic, 'bob')),
        ]);

        await Promise.all([
          timedStep('cross_j_swap.alice.connect_primary', () =>
            connectRuntimeToHubWithCredit(alicePage, alice, hubId, '10000', SWAP_TOKENS),
          ),
          timedStep('cross_j_swap.bob.connect_primary', () =>
            connectRuntimeToHubWithCredit(bobPage, bob, hubId, '10000', SWAP_TOKENS),
          ),
        ]);
        await Promise.all([
          timedStep('cross_j_swap.alice.connect_rpc2', () =>
            ensureDirectHubAccount(alicePage, aliceRpc2, targetHubId, SWAP_TOKENS, 150_000),
          ),
          timedStep('cross_j_swap.bob.connect_rpc2', () =>
            ensureDirectHubAccount(bobPage, bobRpc2, targetHubId, SWAP_TOKENS, 150_000),
          ),
        ]);

        // Pre-fund both 1 WETH tranches and the hub's payouts to Bob before any order.
        await fundIsolatedWeth(alicePage, alice, hubId, 2n, [{ page: bobPage, entityId: bob.entityId }]);
        await Promise.all([
          faucetOffchain(alicePage, primaryHubApiBaseUrl, alice.entityId, hubId, USDT, '100'),
          faucetOffchain(bobPage, primaryHubApiBaseUrl, bobRpc2.entityId, targetHubId, USDC, '200'),
          faucetOffchain(bobPage, primaryHubApiBaseUrl, bobRpc2.entityId, targetHubId, USDT, '100'),
        ]);
        await Promise.all([
          waitForOutCapAtLeast(alicePage, alice.entityId, hubId, WETH, tokenAmount(WETH, 3n) / 100n),
          waitForOutCapAtLeast(alicePage, alice.entityId, hubId, USDT, tokenAmount(USDT, 25n)),
          waitForOutCapAtLeast(bobPage, bobRpc2.entityId, targetHubId, USDC, tokenAmount(USDC, 78n)),
          waitForOutCapAtLeast(bobPage, bobRpc2.entityId, targetHubId, USDT, tokenAmount(USDT, 25n)),
        ]);

        const aliceUsdtOrderId = await timedStep('cross_j_swap.usdt.alice_eth_to_tron_offer', () =>
          placeCrossOrder(alicePage, {
            source: alice,
            hubId,
            targetEntityId: aliceRpc2.entityId,
            side: 'sell',
            fromTokenId: USDT,
            toTokenId: USDT,
            amount: '25',
            price: '1',
          }),
        );
        const bobUsdtOrderId = await timedStep('cross_j_swap.usdt.bob_tron_to_eth_offer', () =>
          placeCrossOrder(bobPage, {
            source: bobRpc2,
            hubId: targetHubId,
            targetEntityId: bob.entityId,
            side: 'sell',
            fromTokenId: USDT,
            toTokenId: USDT,

            amount: '25',
            price: '1',
          }),
        );
        await flowStep('Wait for the USDT trade on both networks.');
        await Promise.all([
          waitForCrossPullFlow(alicePage, alice, aliceRpc2, hubId, targetHubId, {
            sourceRouteId: aliceUsdtOrderId,
            targetRouteId: aliceUsdtOrderId,
          }),
          waitForCrossPullFlow(bobPage, bobRpc2, bob, targetHubId, hubId, {
            sourceRouteId: bobUsdtOrderId,
            targetRouteId: bobUsdtOrderId,
          }),
        ]);
        await Promise.all([
          waitForCrossOffersCleared(alicePage, alice, hubId, 'Alice USDT/USDT', { orderId: aliceUsdtOrderId }),
          waitForCrossOffersCleared(bobPage, bobRpc2, targetHubId, 'Bob USDT/USDT', { orderId: bobUsdtOrderId }),
        ]);

        const bobFullBefore = await readCrossState(bobPage, bobRpc2, targetHubId);

        const aliceFullOrderId = await timedStep('cross_j_swap.full.alice_offer', () =>
          placeCrossOrder(alicePage, {
            source: alice,
            hubId,
            targetEntityId: aliceRpc2.entityId,
            side: 'sell',

            amount: '0.03',
            price: '2500',
          }),
        );
        const bobFullOrderId = await timedStep('cross_j_swap.full.bob_offer', () =>
          placeCrossOrder(bobPage, {
            source: bobRpc2,
            hubId: targetHubId,
            targetEntityId: bob.entityId,
            side: 'buy',

            amount: '78',
            price: '2600',
          }),
        );

        await flowStep('The orders meet: both receive the money.');
        await Promise.all([
          waitForCrossPullFlow(alicePage, alice, aliceRpc2, hubId, targetHubId, {
            sourceRouteId: aliceFullOrderId,
            targetRouteId: aliceFullOrderId,
          }),
          waitForCrossPullFlow(bobPage, bobRpc2, bob, targetHubId, hubId, {
            sourceRouteId: bobFullOrderId,
            targetRouteId: bobFullOrderId,
          }),
        ]);

        await Promise.all([
          waitForCrossOffersCleared(alicePage, alice, hubId, 'Alice full', { orderId: aliceFullOrderId }),
          waitForCrossOffersCleared(bobPage, bobRpc2, targetHubId, 'Bob full', { orderId: bobFullOrderId }),
        ]);
        const bobFullResolve = await timedStep('cross_j_swap.full.bob_price_improvement', () =>
          waitForCrossCloseSnapshot(bobPage, bobRpc2.entityId, targetHubId, bobFullOrderId),
        );
        expect(bobFullResolve.binary, 'the full ladder secret closes the whole order').toMatch(/^0x[0-9a-f]{64}$/);
        expect(bobFullResolve.orderId, 'signed close belongs to Bob’s exact full order').toBe(bobFullOrderId);
        expect(bobFullResolve.sourceAmount, 'The route retains the signed 78 USDC dispute ceiling').toBe(
          tokenAmount(USDC, 78n).toString(),
        );
        expect(bobFullResolve.targetAmount, 'Bob receives exactly the committed 0.03 WETH target').toBe(
          (tokenAmount(WETH, 3n) / 100n).toString(),
        );
        const bobFullAfter = await readCrossState(bobPage, bobRpc2, targetHubId);
        expectCrossTransfer(
          bobFullBefore.deltas[String(USDC)],
          bobFullAfter.deltas[String(USDC)],
          tokenAmount(USDC, 75n),
          bobFullBefore.ownerIsLeft,
          'spend',
          'Bob cooperative cross-j source',
        );

        await Promise.all([
          waitForOutCapAtLeast(alicePage, aliceRpc2.entityId, targetHubId, USDC, tokenAmount(USDC, 25n)),
          waitForOutCapAtLeast(bobPage, bob.entityId, hubId, WETH, tokenAmount(WETH, 1n) / 100n),
        ]);
        const aliceReverseOrderId = await timedStep('cross_j_swap.reverse.alice_offer', () =>
          placeCrossOrder(alicePage, {
            source: aliceRpc2,
            hubId: targetHubId,
            targetEntityId: alice.entityId,
            side: 'buy',
            amount: '25',
            price: '2500',
          }),
        );
        const bobReverseOrderId = await timedStep('cross_j_swap.reverse.bob_offer', () =>
          placeCrossOrder(bobPage, {
            source: bob,
            hubId,
            targetEntityId: bobRpc2.entityId,
            side: 'sell',

            amount: '0.01',
            price: '2500',
          }),
        );
        await flowStep('The reverse orders meet: both receive the money.');
        await Promise.all([
          waitForCrossPullFlow(alicePage, aliceRpc2, alice, targetHubId, hubId, {
            sourceRouteId: aliceReverseOrderId,
            targetRouteId: aliceReverseOrderId,
          }),
          waitForCrossPullFlow(bobPage, bob, bobRpc2, hubId, targetHubId, {
            sourceRouteId: bobReverseOrderId,
            targetRouteId: bobReverseOrderId,
          }),
        ]);
        await Promise.all([
          waitForCrossOffersCleared(alicePage, aliceRpc2, targetHubId, 'Alice reverse', {
            orderId: aliceReverseOrderId,
          }),
          waitForCrossOffersCleared(bobPage, bob, hubId, 'Bob reverse', { orderId: bobReverseOrderId }),
        ]);

        await faucetOffchain(bobPage, primaryHubApiBaseUrl, bobRpc2.entityId, targetHubId, USDC, '100');
        await Promise.all([
          waitForOutCapAtLeast(alicePage, alice.entityId, hubId, WETH, tokenAmount(WETH, 6n) / 100n),
          waitForOutCapAtLeast(bobPage, bobRpc2.entityId, targetHubId, USDC, tokenAmount(USDC, 75n)),
        ]);

        const alicePartialOrderId = await timedStep('cross_j_swap.partial.alice_offer', () =>
          placeCrossOrder(alicePage, {
            source: alice,
            hubId,
            targetEntityId: aliceRpc2.entityId,
            side: 'sell',
            amount: '0.04',
            price: '2500',
          }),
        );
        await waitForCrossRouteMaterialized(alicePage, alice, hubId, alicePartialOrderId, 'Alice partial');
        const alicePartialRoute = (await readCrossState(alicePage, alice, hubId)).routeSummaries.find(
          route => route.orderId === alicePartialOrderId,
        );
        if (!alicePartialRoute?.venueId) throw new Error(`CROSS_J_PARTIAL_VENUE_MISSING:${alicePartialOrderId}`);
        await expect
          .poll(() => sourceAskSize(alicePartialOrderId, alicePartialRoute.venueId), {
            timeout: 45_000,
            message: 'Alice ask must reach the Hub book before Bob matches',
          })
          .toBeGreaterThan(0n);
        const aliceInitialAskSize = await sourceAskSize(alicePartialOrderId, alicePartialRoute.venueId);
        const bobPartialFirstOrderId = await timedStep('cross_j_swap.partial.bob_offer', () =>
          placeCrossOrder(bobPage, {
            source: bobRpc2,
            hubId: targetHubId,
            targetEntityId: bob.entityId,
            side: 'buy',

            amount: '25',
            price: '2500',
          }),
        );
        await waitForCrossRouteMaterialized(bobPage, bobRpc2, targetHubId, bobPartialFirstOrderId, 'Bob partial');
        await flowStep('A part is filled and the rest waits.');
        await expect
          .poll(() => sourceAskSize(alicePartialOrderId, alicePartialRoute.venueId), {
            timeout: 45_000,
            message: 'Bob first fill must reduce Alice ask on the Hub book',
          })
          .toBeLessThan(aliceInitialAskSize);
        const aliceFirstAskSize = await sourceAskSize(alicePartialOrderId, alicePartialRoute.venueId);
        expect(aliceFirstAskSize).toBeGreaterThan(0n);
        await waitForCrossRouteStatus(
          bobPage,
          bobRpc2,
          targetHubId,
          bobPartialFirstOrderId,
          ['settled'],
          'Bob first partial',
        );

        await timedStep('cross_j_swap.partial.dismiss_bob_fill_modal', () => dismissSwapCompletionModal(bobPage));
        const bobPartialSecondOrderId = await timedStep('cross_j_swap.partial.bob_second_offer', () =>
          placeCrossOrder(bobPage, {
            source: bobRpc2,
            hubId: targetHubId,
            targetEntityId: bob.entityId,
            side: 'buy',

            amount: '25',
            price: '2500',
          }),
        );

        await flowStep('Another part is filled.');
        await expect
          .poll(() => sourceAskSize(alicePartialOrderId, alicePartialRoute.venueId), {
            timeout: 45_000,
            message: 'Bob second fill must further reduce Alice ask on the Hub book',
          })
          .toBeLessThan(aliceFirstAskSize);
        expect(await sourceAskSize(alicePartialOrderId, alicePartialRoute.venueId)).toBeGreaterThan(0n);

        await timedStep('cross_j_swap.partial.bob_second_cleared', () =>
          waitForCrossOffersCleared(bobPage, bobRpc2, targetHubId, 'Bob second partial counter-order', {
            orderId: bobPartialSecondOrderId,
          }),
        );
        await waitForCrossRouteStatus(
          bobPage,
          bobRpc2,
          targetHubId,
          bobPartialSecondOrderId,
          ['settled'],
          'Bob second taker full close',
        );

        await flowStep('Alice closes the rest.');
        await timedStep('cross_j_swap.partial.alice_cancel_clear_button', async () => {
          const beforeClear = await readCrossState(alicePage, alice, hubId);
          expect(beforeClear.pulls, 'Alice partial source pull must be locked before Clear + Close').toBeGreaterThan(0);
          const clearButton = alicePage
            .locator(`[data-testid="cross-order-row"][data-order-id="${alicePartialOrderId}"]`)
            .getByTestId('cross-order-cancel-clear');
          await expect(clearButton).toBeVisible({ timeout: 20_000 });
          await clearButton.click();
          await flushRuntime(alicePage, 5);
        });

        await Promise.all([
          timedStep('cross_j_swap.partial.alice_source_settled', () =>
            waitForCrossRouteStatus(alicePage, alice, hubId, alicePartialOrderId, ['settled'], 'Alice source clear'),
          ),
          timedStep('cross_j_swap.partial.alice_target_settled', () =>
            waitForCrossRouteStatus(
              alicePage,
              aliceRpc2,
              targetHubId,
              alicePartialOrderId,
              ['settled'],
              'Alice target clear',
            ),
          ),
        ]);
        await timedStep('cross_j_swap.partial.alice_remainder_removed', () =>
          waitForCrossOffersCleared(alicePage, alice, hubId, 'Alice partial cancel-clear', {
            orderId: alicePartialOrderId,
          }),
        );
        const aliceCleared = await readCrossState(alicePage, alice, hubId);
        const aliceClearedRoute = aliceCleared.routeSummaries.find(route => route.orderId === alicePartialOrderId);
        expect(aliceClearedRoute?.cumulativeFillRatio).toBeGreaterThan(0);
        expect(aliceClearedRoute?.cumulativeFillRatio).toBeLessThan(65_535);
        await timedStep('cross_j_swap.partial.alice_source_remainder_released', () =>
          expect
            .poll(
              async () => {
                await flushRuntime(alicePage, 3);
                const state = await readCrossState(alicePage, alice, hubId);
                return {
                  pulls: state.pulls,
                  hasPendingFrame: state.hasPendingFrame,
                  mempoolTxs: state.mempoolTxs,
                };
              },
              {
                timeout: 45_000,
                intervals: [250, 500, 1000],
                message: 'Alice partial Clear + Close must release the source pull remainder',
              },
            )
            .toMatchObject({ pulls: 0, hasPendingFrame: false, mempoolTxs: [] }),
        );
        await timedStep('cross_j_swap.partial.alice_target_remainder_released', () =>
          expect
            .poll(
              async () => {
                await flushRuntime(alicePage, 3);
                const state = await readCrossState(alicePage, aliceRpc2, targetHubId);
                return {
                  pulls: state.pulls,
                  hasPendingFrame: state.hasPendingFrame,
                  mempoolTxs: state.mempoolTxs,
                };
              },
              {
                timeout: 45_000,
                intervals: [250, 500, 1000],
                message: 'Alice partial Clear + Close must release the target pull remainder',
              },
            )
            .toMatchObject({ pulls: 0, hasPendingFrame: false, mempoolTxs: [] }),
        );

        const aliceDisputeOrderId = await timedStep('cross_j_swap.dispute.alice_offer', () =>
          placeCrossOrder(alicePage, {
            source: alice,
            hubId,
            targetEntityId: aliceRpc2.entityId,
            side: 'sell',
            amount: '0.04',
            price: '2500',
          }),
        );
        await waitForCrossRouteMaterialized(alicePage, alice, hubId, aliceDisputeOrderId, 'Alice dispute');
        const aliceDisputeRoute = (await readCrossState(alicePage, alice, hubId)).routeSummaries.find(
          route => route.orderId === aliceDisputeOrderId,
        );
        if (!aliceDisputeRoute?.venueId) throw new Error(`CROSS_J_DISPUTE_VENUE_MISSING:${aliceDisputeOrderId}`);
        await expect
          .poll(() => sourceAskSize(aliceDisputeOrderId, aliceDisputeRoute.venueId), {
            timeout: 45_000,
            message: 'Alice dispute ask must reach the Hub book before Bob matches',
          })
          .toBeGreaterThan(0n);
        const disputeInitialAskSize = await sourceAskSize(aliceDisputeOrderId, aliceDisputeRoute.venueId);
        const bobDisputeOrderId = await timedStep('cross_j_swap.dispute.bob_offer', () =>
          placeCrossOrder(bobPage, {
            source: bobRpc2,
            hubId: targetHubId,
            targetEntityId: bob.entityId,
            side: 'buy',

            amount: '25',
            price: '2500',
          }),
        );
        await expect
          .poll(() => sourceAskSize(aliceDisputeOrderId, aliceDisputeRoute.venueId), {
            timeout: 45_000,
            message: 'Bob dispute fill must reduce Alice ask on the Hub book',
          })
          .toBeLessThan(disputeInitialAskSize);
        expect(await sourceAskSize(aliceDisputeOrderId, aliceDisputeRoute.venueId)).toBeGreaterThan(0n);
        await waitForCrossRouteStatus(bobPage, bobRpc2, targetHubId, bobDisputeOrderId, ['settled'], 'Bob dispute');

        await flowStep('Bob goes offline. The trade must still finish for Alice.');
        // Bob can disappear after submitting the counter-order. Recovery is driven by Alice's own
        // Source and Target state and must not require the counterparty browser.
        await bobContext.close();
        bobContext = null;

        await timedStep('cross_j_swap.dispute.target_route_ready', () =>
          waitForCrossRouteMaterialized(
            alicePage,
            aliceRpc2,
            targetHubId,
            aliceDisputeOrderId,
            'Alice target dispute sibling',
          ),
        );

        // A disputed-fill route stays recoverable with the counterparty browser gone. How a reveal
        // reaches the second chain is proven on real chains in cross-jurisdiction-reveal-carrier.test.ts.
      } finally {
        await Promise.all([
          aliceContext ? aliceContext.close().catch(() => {}) : Promise.resolve(),
          bobContext ? bobContext.close().catch(() => {}) : Promise.resolve(),
        ]);
      }
    },
  );
});
import { isDeepStrictEqual } from 'node:util';
