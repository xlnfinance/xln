/**
 * Dual-Runtime Dual-BrowserVM Cross-J Swap Economy & Deterministic 40-Round Multi-Agent Fuzz.
 * Proves strict cross-runtime owner separation, authentic RuntimeP2P envelope auth across
 * hubs/users Runtimes, per-chain Depository parity, cross-J settlement/cancellation, and
 * 40-round economic equity conservation with zero stranded holds.
 */
import { describe, expect, test } from 'bun:test';
import { getDefaultRebalancePolicyForToken } from '../../../account/config/defaults';
import { defaultAccountDisputeConfigForParties } from '../../../account/config/dispute-config';
import { deriveSignerAddressSync } from '../../../account/crypto';
import { deriveSwapNetAuthorization } from '../../../account/swap/swap-net-authorization';
import { DEFAULT_SPREAD_DISTRIBUTION, getBookOrders, getStaticSwapTokenDimensions } from '../../../books/swap';
import { quoteHtlcPaymentRoute } from '../../../pathfinding/htlc-quote';
import { withDeterministicHtlcTestSecret } from '../../../protocol/htlc/test-secret-capability';
import { deriveAccountWatchSeed } from '../../../protocol/identity/account-watch-seed';
import { createEmptyEnv, processRuntime, submitCrossJurisdictionSwap } from '../../../runtime';
import type { RuntimeReplica } from '../../../runtime/types';
import {
  bindScenarioJReplica,
  createJReplica,
  createJurisdictionConfig,
  ensureJAdapter,
  fundEntities,
  type RegisteredEntity,
} from '../../../scenarios/harness/boot';
import { readScenarioJurisdictionUnix } from '../../../scenarios/harness/helpers';
import {
  USDC,
  USDT,
  WETH,
  accountTokenEquity,
  assertAllAccountsCertified,
  assertOnchainDepositoryParity,
  bootSimulationEconomy,
  checkCombinedFinancialConservation,
  checkFullFinancialConservation,
  commitEntityTxs,
  convergeTwoRuntimes,
  createLazyEntityParty,
  findReplica,
  openCreditAccount,
  shareCertifiedProfilesAcrossRuntimes,
  tokenUnits,
  wireDirectRuntimeBridge,
} from './economy-harness';

function createDeterministicPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

function getAllActiveOfferIds(env: RuntimeReplica, party: RegisteredEntity, hub: RegisteredEntity): string[] {
  const account = findReplica(env, party.id)[1].state.accounts.get(hub.id);
  return account?.state.swapOffers ? [...account.state.swapOffers.keys()] : [];
}

async function openBridgedAccount(
  hubsEnv: RuntimeReplica,
  usersEnv: RuntimeReplica,
  user: RegisteredEntity,
  hub: RegisteredEntity,
  grants: ReadonlyArray<{ tokenId: number; userToHub: bigint; hubToUser: bigint }>,
): Promise<void> {
  const [first, ...rest] = grants;
  if (!first) throw new Error('SIM_BRIDGED_ACCOUNT_TOKEN_MISSING');
  const watchSeed = deriveAccountWatchSeed({
    runtimeSeed: 'cross-j-bridged-seed',
    runtimeId: 'cross-j-bridged-runtime',
    entityId: user.id,
    counterpartyId: hub.id,
  });
  await processRuntime(usersEnv, [{
    entityId: user.id,
    signerId: user.signer,
    entityTxs: [{
      type: 'openAccount',
      data: {
        targetEntityId: hub.id,
        tokenId: first.tokenId,
        creditAmount: first.userToHub,
        watchSeed,
        disputeConfig: defaultAccountDisputeConfigForParties(user.id, false, hub.id, false),
      },
    }],
  }]);
  await processRuntime(hubsEnv, [{
    entityId: hub.id,
    signerId: hub.signer,
    entityTxs: [{
      type: 'openAccount',
      data: {
        targetEntityId: user.id,
        tokenId: first.tokenId,
        creditAmount: first.hubToUser,
        watchSeed,
        disputeConfig: defaultAccountDisputeConfigForParties(hub.id, false, user.id, false),
      },
    }],
  }]);
  await convergeTwoRuntimes(hubsEnv, usersEnv);

  for (const grant of [first, ...rest]) {
    await processRuntime(usersEnv, [{
      entityId: user.id,
      signerId: user.signer,
      entityTxs: [{ type: 'extendCredit', data: { counterpartyEntityId: hub.id, tokenId: grant.tokenId, amount: grant.userToHub } }],
    }]);
    await processRuntime(hubsEnv, [{
      entityId: hub.id,
      signerId: hub.signer,
      entityTxs: [{ type: 'extendCredit', data: { counterpartyEntityId: user.id, tokenId: grant.tokenId, amount: grant.hubToUser } }],
    }]);
    await convergeTwoRuntimes(hubsEnv, usersEnv);
  }
}

describe('cross-jurisdiction BrowserVM economy & seeded financial fuzz', () => {
  test(
    'executes dual-Runtime dual-BrowserVM cross-J swap settle and cancel with per-chain parity',
    async () => {
      const sim = await bootSimulationEconomy({
        name: 'cross-j-src',
        partyDefs: [],
      });

      const usersSeed = `cross-j-users-${process.pid}-${Date.now()}`;
      const usersEnv = createEmptyEnv(usersSeed);
      usersEnv.runtimeId = deriveSignerAddressSync(new TextEncoder().encode(usersSeed), '1').toLowerCase();
      usersEnv.dbNamespace = usersEnv.runtimeId;
      usersEnv.scenarioMode = true;
      usersEnv.quietRuntimeLogs = true;

      let targetAdapter: Awaited<ReturnType<typeof ensureJAdapter>> | null = null;
      try {
        const { env: hubsEnv, jadapter: sourceAdapter, jurisdiction: sourceJurisdiction, expectedByToken } = sim;

        targetAdapter = await ensureJAdapter(hubsEnv, 'browservm', { deployStack: true, chainId: 31338 });
        const targetReplica = createJReplica(hubsEnv, 'cross-j-tgt', targetAdapter.addresses.depository);
        await bindScenarioJReplica(hubsEnv, targetReplica, targetAdapter);
        targetAdapter.startWatching(hubsEnv);
        const targetJurisdiction = createJurisdictionConfig(
          'cross-j-tgt',
          targetAdapter.addresses.depository,
          targetAdapter.addresses.entityRegistry,
          'browservm://',
          31338,
        );
        hubsEnv.state.timestamp = Math.max(
          hubsEnv.state.timestamp,
          (await readScenarioJurisdictionUnix(targetAdapter)) * 1000,
        );
        usersEnv.state.timestamp = hubsEnv.state.timestamp;
        if (!usersEnv.infrastructure || !hubsEnv.infrastructure) throw new Error('CROSS_J_INFRA_MISSING');
        usersEnv.infrastructure.lifecyclePhase = 'running';
        usersEnv.infrastructure.maxEntityInputsPerFrame = 8;

        // Mirror read-only jurisdiction metadata into usersEnv (no live JAdapters attached on usersEnv).
        for (const [name, srcRep] of hubsEnv.state.jReplicas) {
          const mirrored = createJReplica(usersEnv, name, srcRep.depositoryAddress);
          Object.assign(mirrored, {
            chainId: srcRep.chainId,
            watcherConfirmationDepth: srcRep.watcherConfirmationDepth,
            entityRegistryAddress: srcRep.entityRegistryAddress,
            entityRegistryDeploymentBlock: srcRep.entityRegistryDeploymentBlock,
            contracts: { ...srcRep.contracts },
            tokenRegistry: structuredClone(srcRep.tokenRegistry),
            blockTimeMs: srcRep.blockTimeMs,
          });
        }
        usersEnv.activeJurisdiction = sourceJurisdiction.name;

        const hubSrc = await createLazyEntityParty(hubsEnv, 'cross-j-hub-src', 'HubSrc', sourceJurisdiction, { x: -10, y: 0, z: 0 });
        const srcHubUsdc = tokenUnits(USDC, 50_000);
        const srcHubWeth = tokenUnits(WETH, 25);
        await fundEntities(hubsEnv, sourceAdapter, [
          { id: hubSrc.id, tokenId: USDC, amount: srcHubUsdc },
          { id: hubSrc.id, tokenId: WETH, amount: srcHubWeth },
        ]);
        expectedByToken.set(USDC, (expectedByToken.get(USDC) ?? 0n) + srcHubUsdc);
        expectedByToken.set(WETH, (expectedByToken.get(WETH) ?? 0n) + srcHubWeth);

        const hubTgt = await createLazyEntityParty(hubsEnv, 'cross-j-hub-tgt', 'HubTgt', targetJurisdiction, { x: 80, y: 0, z: 0 });
        const tgtHubWeth = tokenUnits(WETH, 20);
        await fundEntities(hubsEnv, targetAdapter, [{ id: hubTgt.id, tokenId: WETH, amount: tgtHubWeth }]);
        expectedByToken.set(WETH, (expectedByToken.get(WETH) ?? 0n) + tgtHubWeth);

        const mm = await createLazyEntityParty(usersEnv, 'cross-j-mm-src', 'MM', sourceJurisdiction, { x: -40, y: 0, z: 0 });
        const taker = await createLazyEntityParty(usersEnv, 'cross-j-taker-src', 'Taker', sourceJurisdiction, { x: -20, y: 0, z: 0 });
        const mmt = await createLazyEntityParty(usersEnv, 'cross-j-mm-tgt', 'MMt', targetJurisdiction, { x: 40, y: 0, z: 0 });
        const takerTgt = await createLazyEntityParty(usersEnv, 'cross-j-taker-tgt', 'TakerTgt', targetJurisdiction, { x: 60, y: 0, z: 0 });

        for (const hub of [hubSrc, hubTgt]) {
          await commitEntityTxs(hubsEnv, hub, [
            {
              type: 'setHubConfig',
              data: {
                termNoticePeriodSeconds: 2,
                matchingStrategy: 'amount',
                policyVersion: 1,
                routingFeePPM: 1,
                baseFee: 0n,
                swapTakerFeeBps: 0,
                rebalanceLiquidityFeeBps: 0n,
                rebalanceTimeoutMs: 600_000,
              },
            },
            {
              type: 'initOrderbookExt',
              data: {
                name: `${hub.name} Book`,
                spreadDistribution: DEFAULT_SPREAD_DISTRIBUTION,
                referenceTokenId: USDC,
                usdQuoteAuthorityEntityId: hub.id,
                minTradeSize: 0n,
                supportedPairs: ['1/2'],
              },
            },
          ]);
        }
        for (const user of [mm, taker, mmt, takerTgt]) {
          await commitEntityTxs(usersEnv, user, [{ type: 'chat', data: { from: user.signer, message: 'init profile' } }]);
        }

        const combinedOnline = (ids: readonly string[]) => {
          const allLocal = new Set([
            ...[...hubsEnv.state.eReplicas.values()].map(replica => replica.entityId.toLowerCase()),
            ...[...usersEnv.state.eReplicas.values()].map(replica => replica.entityId.toLowerCase()),
          ]);
          return new Set(ids.map(id => id.toLowerCase()).filter(id => allLocal.has(id)));
        };
        hubsEnv.infrastructure.observeOnlineEntityIds = combinedOnline;
        usersEnv.infrastructure.observeOnlineEntityIds = combinedOnline;

        await shareCertifiedProfilesAcrossRuntimes(hubsEnv, usersEnv);
        await shareCertifiedProfilesAcrossRuntimes(usersEnv, hubsEnv);
        wireDirectRuntimeBridge(hubsEnv, usersEnv);

        const lineUsdc = tokenUnits(USDC, 50_000);
        const lineWeth = tokenUnits(WETH, 20);
        await openBridgedAccount(hubsEnv, usersEnv, mm, hubSrc, [{ tokenId: USDC, userToHub: lineUsdc, hubToUser: lineUsdc }]);
        await openBridgedAccount(hubsEnv, usersEnv, taker, hubSrc, [
          { tokenId: USDC, userToHub: lineUsdc, hubToUser: lineUsdc },
          { tokenId: WETH, userToHub: lineWeth, hubToUser: lineWeth },
        ]);
        await openBridgedAccount(hubsEnv, usersEnv, mmt, hubTgt, [{ tokenId: WETH, userToHub: lineWeth, hubToUser: lineWeth }]);
        await openBridgedAccount(hubsEnv, usersEnv, takerTgt, hubTgt, [
          { tokenId: USDC, userToHub: lineUsdc, hubToUser: lineUsdc },
          { tokenId: WETH, userToHub: lineWeth, hubToUser: lineWeth },
        ]);

        for (const [owner, hub, tok] of [
          [mm, hubSrc, USDC],
          [taker, hubSrc, USDC],
          [mmt, hubTgt, WETH],
          [takerTgt, hubTgt, WETH],
        ] as const) {
          await processRuntime(usersEnv, [{
            entityId: owner.id,
            signerId: owner.signer,
            entityTxs: [{
              type: 'setRebalancePolicy',
              data: {
                counterpartyEntityId: hub.id,
                tokenId: tok,
                r2cRequestSoftLimit: tokenUnits(tok, 100_000),
                hardLimit: tokenUnits(tok, 150_000),
                maxAcceptableFee: tokenUnits(tok, 50),
              },
            }],
          }]);
          await convergeTwoRuntimes(hubsEnv, usersEnv);
        }

        const mmUsdcBefore = accountTokenEquity(usersEnv, mm, hubSrc, USDC);
        const mmtWethBefore = accountTokenEquity(usersEnv, mmt, hubTgt, WETH);
        const crossAmountUsdc = tokenUnits(USDC, 2_500);
        const crossAmountWeth = tokenUnits(WETH, 1);

        const submitted = await submitCrossJurisdictionSwap(usersEnv, {
          orderId: 'sim-cross-1',
          sourceUserEntityId: mm.id,
          sourceHubEntityId: hubSrc.id,
          targetHubEntityId: hubTgt.id,
          targetUserEntityId: mmt.id,
          sourceTokenId: USDC,
          sourceAmount: crossAmountUsdc,
          targetTokenId: WETH,
          targetAmount: crossAmountWeth,
          sourceUserSignerId: mm.signer,
          sourceHubSignerId: hubSrc.signer,
          targetHubSignerId: hubTgt.signer,
          targetUserSignerId: mmt.signer,
        });
        await convergeTwoRuntimes(hubsEnv, usersEnv);

        const bookOwner = submitted.route.bookOwnerEntityId.toLowerCase() === hubSrc.id.toLowerCase() ? hubSrc : hubTgt;
        expect(findReplica(hubsEnv, hubSrc.id)[1].state.crossJurisdictionSwaps?.get('sim-cross-1')?.status).toBe('resting');
        expect(findReplica(hubsEnv, hubTgt.id)[1].state.crossJurisdictionSwaps?.get('sim-cross-1')?.status).toBe('resting');
        checkCombinedFinancialConservation([hubsEnv, usersEnv], expectedByToken, 'cross-j-resting');

        // Counter-cross-J swap on the opposite direction matches & settles both legs atomically:
        await submitCrossJurisdictionSwap(usersEnv, {
          orderId: 'sim-cross-counter-1',
          sourceUserEntityId: takerTgt.id,
          sourceHubEntityId: hubTgt.id,
          targetHubEntityId: hubSrc.id,
          targetUserEntityId: taker.id,
          sourceTokenId: WETH,
          sourceAmount: crossAmountWeth,
          targetTokenId: USDC,
          targetAmount: crossAmountUsdc,
          sourceUserSignerId: takerTgt.signer,
          sourceHubSignerId: hubTgt.signer,
          targetHubSignerId: hubSrc.signer,
          targetUserSignerId: taker.signer,
        });
        await convergeTwoRuntimes(hubsEnv, usersEnv);

        for (const oid of ['sim-cross-1', 'sim-cross-counter-1']) {
          await processRuntime(hubsEnv, [{
            entityId: bookOwner.id,
            signerId: bookOwner.signer,
            entityTxs: [{ type: 'requestCrossJurisdictionClear', data: { orderId: oid, cancelRemainder: true } }],
          }]);
        }
        await convergeTwoRuntimes(hubsEnv, usersEnv);

        const finalSrcStatus = findReplica(hubsEnv, hubSrc.id)[1].state.crossJurisdictionSwaps?.get('sim-cross-1')?.status;
        const finalTgtStatus = findReplica(hubsEnv, hubTgt.id)[1].state.crossJurisdictionSwaps?.get('sim-cross-1')?.status;
        expect(finalSrcStatus).toBe('settled');
        expect(finalTgtStatus).toBe('settled');
        expect(mmUsdcBefore - accountTokenEquity(usersEnv, mm, hubSrc, USDC)).toBe(crossAmountUsdc);
        expect(accountTokenEquity(usersEnv, mmt, hubTgt, WETH) - mmtWethBefore).toBe(crossAmountWeth);

        // Unfilled cross-J cancel path releases bilateral pulls cleanly:
        const cancelSub = await submitCrossJurisdictionSwap(usersEnv, {
          orderId: 'sim-cross-cancel-1',
          sourceUserEntityId: mm.id,
          sourceHubEntityId: hubSrc.id,
          targetHubEntityId: hubTgt.id,
          targetUserEntityId: mmt.id,
          sourceTokenId: USDC,
          sourceAmount: tokenUnits(USDC, 500),
          targetTokenId: WETH,
          targetAmount: tokenUnits(WETH, 1),
          sourceUserSignerId: mm.signer,
          sourceHubSignerId: hubSrc.signer,
          targetHubSignerId: hubTgt.signer,
          targetUserSignerId: mmt.signer,
        });
        await convergeTwoRuntimes(hubsEnv, usersEnv);
        const cancelBookOwner = cancelSub.route.bookOwnerEntityId.toLowerCase() === hubSrc.id.toLowerCase() ? hubSrc : hubTgt;
        await processRuntime(hubsEnv, [{
          entityId: cancelBookOwner.id,
          signerId: cancelBookOwner.signer,
          entityTxs: [{ type: 'requestCrossJurisdictionClear', data: { orderId: 'sim-cross-cancel-1', cancelRemainder: true } }],
        }]);
        await convergeTwoRuntimes(hubsEnv, usersEnv);
        expect(findReplica(hubsEnv, hubSrc.id)[1].state.crossJurisdictionSwaps?.get('sim-cross-cancel-1')?.status).toBe('cancelled');

        for (const [offerUser, offerHub] of [[taker, hubSrc], [takerTgt, hubTgt]] as const) {
          for (const offerId of getAllActiveOfferIds(usersEnv, offerUser, offerHub)) {
            await processRuntime(usersEnv, [{
              entityId: offerUser.id,
              signerId: offerUser.signer,
              entityTxs: [{ type: 'proposeCancelSwap', data: { counterpartyEntityId: offerHub.id, offerId } }],
            }]);
            await convergeTwoRuntimes(hubsEnv, usersEnv);
          }
        }

        await assertOnchainDepositoryParity(hubsEnv, sourceAdapter, [USDC, WETH], 'cross-j-src-parity', {
          jurisdictionName: sourceJurisdiction.name,
        });
        await assertOnchainDepositoryParity(hubsEnv, targetAdapter, [WETH], 'cross-j-tgt-parity', {
          jurisdictionName: targetJurisdiction.name,
        });
        checkCombinedFinancialConservation([hubsEnv, usersEnv], expectedByToken, 'cross-j-final', { requireZeroStrandedHolds: true });
        await assertAllAccountsCertified(hubsEnv, 'cross-j-hubs-final');
        await assertAllAccountsCertified(usersEnv, 'cross-j-users-final');
      } finally {
        if (targetAdapter) await targetAdapter.close();
        await sim.close();
      }
    },
    45_000,
  );

  test(
    'holds conservation and safety across 40 deterministic seeded multi-agent economy rounds',
    async () => {
      const sim = await bootSimulationEconomy({
        name: 'fuzz-economy',
        partyDefs: [
          { name: 'Hub', signer: '1' },
          { name: 'MM', signer: '2' },
          { name: 'Alice', signer: '3' },
          { name: 'Bob', signer: '4' },
          { name: 'Carol', signer: '5' },
        ],
        reserves: [
          { partyIndex: 0, tokenId: USDC, amount: tokenUnits(USDC, 100_000) },
          { partyIndex: 0, tokenId: WETH, amount: tokenUnits(WETH, 50) },
          { partyIndex: 0, tokenId: USDT, amount: tokenUnits(USDT, 100_000) },
          { partyIndex: 2, tokenId: USDC, amount: tokenUnits(USDC, 15_000) },
          { partyIndex: 3, tokenId: USDT, amount: tokenUnits(USDT, 15_000) },
        ],
      });

      try {
        const { env, jadapter, parties, expectedByToken } = sim;
        const [hub, ...users] = parties;
        if (!hub || users.length !== 4) throw new Error('FUZZ_PARTIES_MISSING');
        const defaultRebalance = getDefaultRebalancePolicyForToken(USDC);

        await commitEntityTxs(env, hub, [
          {
            type: 'setHubConfig',
            data: {
              termNoticePeriodSeconds: 2,
              matchingStrategy: 'amount',
              routingFeePPM: 500,
              baseFee: 0n,
              minCollateralThreshold: 0n,
              rebalanceLiquidityFeeBps: 0n,
              rebalanceTimeoutMs: 600_000,
            },
          },
          {
            type: 'initOrderbookExt',
            data: {
              name: 'Fuzz Hub',
              spreadDistribution: DEFAULT_SPREAD_DISTRIBUTION,
              referenceTokenId: USDC,
              usdQuoteAuthorityEntityId: hub.id,
              minTradeSize: 0n,
              supportedPairs: ['1/2', '1/3', '2/3'],
            },
          },
        ]);

        const lineUsdc = tokenUnits(USDC, 80_000);
        const lineWeth = tokenUnits(WETH, 40);
        const lineUsdt = tokenUnits(USDT, 80_000);
        for (const user of users) {
          await openCreditAccount(env, hub, user, [
            { tokenId: USDC, leftToRight: lineUsdc, rightToLeft: lineUsdc },
            { tokenId: WETH, leftToRight: lineWeth, rightToLeft: lineWeth },
            { tokenId: USDT, leftToRight: lineUsdt, rightToLeft: lineUsdt },
          ]);
          await commitEntityTxs(env, user, [{
            type: 'setRebalancePolicy',
            data: {
              counterpartyEntityId: hub.id,
              tokenId: USDC,
              r2cRequestSoftLimit: tokenUnits(USDC, 200_000),
              hardLimit: tokenUnits(USDC, 250_000),
              maxAcceptableFee: defaultRebalance.maxAcceptableFee,
            },
          }]);
        }

        const rand = createDeterministicPrng(0x584c4e31);
        for (let round = 0; round < 40; round += 1) {
          const sender = users[round % users.length];
          const receiver = users[(round + 1 + Math.floor(rand() * 3)) % users.length];
          if (!sender || !receiver) throw new Error('FUZZ_USER_INDEX_MISSING');
          const op = round % 6;

          if (op === 0 || op === 1) {
            const tokenId = round % 2 === 0 ? USDC : USDT;
            const amount = tokenUnits(tokenId, 25 + Math.floor(rand() * 200));
            const fromHub = round % 3 === 0 ? hub : sender;
            const toTarget = fromHub.id === hub.id ? sender.id : hub.id;
            await commitEntityTxs(env, fromHub, [{
              type: 'directPayment',
              data: { targetEntityId: toTarget, tokenId, amount, route: [fromHub.id, toTarget], deliveryMode: 'direct' },
            }], 12);
          } else if (op === 2) {
            const amount = tokenUnits(USDC, 40 + Math.floor(rand() * 120));
            const route = [sender.id, hub.id, receiver.id];
            const quote = quoteHtlcPaymentRoute(env.gossip.getProfiles(), route, USDC, amount);
            const secretHex = `0x${(round + 1).toString(16).padStart(64, 'a')}`;
            await commitEntityTxs(env, sender, [
              withDeterministicHtlcTestSecret(
                {
                  type: 'htlcPayment',
                  data: {
                    targetEntityId: receiver.id,
                    tokenId: USDC,
                    amount,
                    maxSenderDebit: quote.senderLockAmount,
                    route,
                    deliveryMode: 'instant',
                    description: `fuzz-htlc-${round}`,
                  },
                },
                secretHex,
              ),
            ], 20);
          } else if (op === 3) {
            const sellBase = rand() < 0.5;
            const giveTokenId = sellBase ? WETH : USDC;
            const wantTokenId = sellBase ? USDC : WETH;
            const wholeWeth = BigInt(1 + (round % 2));
            const price = BigInt(2_400 + (round % 3) * 100);
            const giveAmount = sellBase ? tokenUnits(WETH, wholeWeth) : tokenUnits(USDC, wholeWeth * price);
            const wantAmount = sellBase ? tokenUnits(USDC, wholeWeth * price) : tokenUnits(WETH, wholeWeth);
            await commitEntityTxs(env, sender, [{
              type: 'placeSwapOffer',
              data: {
                counterpartyEntityId: hub.id,
                offerId: `fuzz-offer-${round}`,
                giveTokenId,
                giveAmount,
                wantTokenId,
                ...getStaticSwapTokenDimensions(giveTokenId, wantTokenId),
                wantAmount,
                ...deriveSwapNetAuthorization(wantAmount, 1),
              },
            }], 20);
          } else if (op === 4) {
            const targetOffer = getAllActiveOfferIds(env, sender, hub)[0];
            if (targetOffer) {
              await commitEntityTxs(env, sender, [{
                type: 'proposeCancelSwap',
                data: { counterpartyEntityId: hub.id, offerId: targetOffer },
              }], 16);
            } else {
              await commitEntityTxs(env, sender, [{
                type: 'extendCredit',
                data: { counterpartyEntityId: hub.id, tokenId: USDT, amount: tokenUnits(USDT, 100) },
              }], 12);
            }
          } else {
            await commitEntityTxs(env, sender, [
              {
                type: 'directPayment',
                data: { targetEntityId: hub.id, tokenId: USDC, amount: tokenUnits(USDC, 999_999), route: [sender.id, hub.id], deliveryMode: 'direct' },
              },
              {
                type: 'placeSwapOffer',
                data: {
                  counterpartyEntityId: hub.id,
                  offerId: 'bad offer id!',
                  giveTokenId: USDC,
                  giveAmount: 50n,
                  wantTokenId: WETH,
                  ...getStaticSwapTokenDimensions(USDC, WETH),
                  wantAmount: 1n,
                  ...deriveSwapNetAuthorization(1n, 0),
                },
              },
            ], 12);
          }

          expect(findReplica(env, hub.id)[1].halted).not.toBe(true);
          checkFullFinancialConservation(env, expectedByToken, `fuzz-round-${round}`);
        }

        for (const user of users) {
          for (const offerId of getAllActiveOfferIds(env, user, hub)) {
            await commitEntityTxs(env, user, [{
              type: 'proposeCancelSwap',
              data: { counterpartyEntityId: hub.id, offerId },
            }], 16);
          }
        }
        const finalBook = findReplica(env, hub.id)[1].state.orderbookExt?.books.get('1/2');
        expect(finalBook ? getBookOrders(finalBook).length : 0).toBe(0);
        await assertOnchainDepositoryParity(env, jadapter, [USDC, WETH, USDT], 'fuzz-final');
        checkFullFinancialConservation(env, expectedByToken, 'fuzz-final', { requireZeroStrandedHolds: true });
        await assertAllAccountsCertified(env, 'fuzz-final');
      } finally {
        await sim.close();
      }
    },
    60_000,
  );
});
