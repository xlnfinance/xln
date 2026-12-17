import { expect, test } from 'bun:test';
import { bootScenario, registerEntities, type RegisteredEntity } from '../../../scenarios/harness/boot';
import { converge, findReplica, syncChain } from '../../../scenarios/harness/helpers';
import { processRuntime } from '../../../runtime';
import type { EntityTx } from '../../../types/entity-tx';
import { getSignerPrivateKey } from '../../../account/crypto';
import { defaultAccountDisputeConfigForParties } from '../../../account/config/dispute-config';
import { deriveSwapNetAuthorization } from '../../../account/swap/swap-net-authorization';
import { deriveDelta, getSwapPairOrientation, isLeftEntity } from '../../../account/utils';
import { DEFAULT_SPREAD_DISTRIBUTION } from '../../../books/swap';

test('a company sells treasury Dividend shares through a hub and repurchases them for USDC', async () => {
  const { env, jadapter, jurisdiction } = await bootScenario({
    name: 'Dividend swap', mode: 'browservm', signerIds: ['1', '2', '3'], storageEnabled: false,
  });
  try {
    env.quietRuntimeLogs = true;
    const [company, hub, buyer] = await registerEntities(env, jadapter,
      ['Company', 'Hub', 'Buyer'].map((name, i) => ({ name, signer: String(i + 1), position: { x: i, y: 0, z: 0 } })),
      jurisdiction);
    if (!company || !buyer || !hub) throw new Error('SWAP_PARTIES_MISSING');
    const send = async (actor: RegisteredEntity, ...entityTxs: EntityTx[]) => {
      await processRuntime(env, [{ entityId: actor.id, signerId: actor.signer, entityTxs }]);
      await converge(env);
    };
    const shares = 100_000n;
    await send(company, {
      type: 'entityRegistryReleaseControlShares',
      data: { recipientAddress: jadapter.addresses.depository, controlAmount: 0n, dividendAmount: shares, purpose: 'Dividend sale' },
    });
    await syncChain(env);
    const tokens = await jadapter.getTokenRegistry();
    const dividend = tokens.find(t => t.externalTokenId === ((1n << 255n) | BigInt(company.id)));
    const usdc = tokens.find(t => t.symbol === 'USDC');
    if (!dividend || !usdc) throw new Error('SWAP_TOKENS_MISSING:' + tokens.map(t => t.symbol).join(','));
    expect(dividend.tokenType).toBe(2);
    expect(dividend.address.toLowerCase()).toBe(jadapter.addresses.entityRegistry.toLowerCase());
    expect(dividend.decimals).toBe(0);
    expect(await jadapter.getReserves(company.id, dividend.tokenId)).toBe(shares);
    expect(findReplica(env, company.id)[1].state.reserves.get(dividend.tokenId)).toBe(shares);
    const usd = shares * 10n ** BigInt(usdc.decimals);
    const key = getSignerPrivateKey(env, buyer.signer);
    if (!jadapter.fundSignerWallet) throw new Error('BROWSERVM_FAUCET_MISSING');
    await jadapter.fundSignerWallet(buyer.signer, usd, usdc.symbol);
    await jadapter.approveErc20(key, usdc.address, jadapter.addresses.depository, usd);
    await jadapter.externalTokenToReserve(key, buyer.id, usdc.address, usd);
    await syncChain(env);
    expect(await jadapter.getReserves(buyer.id, usdc.tokenId)).toBe(usd);
    await send(hub, { type: 'initOrderbookExt', data: {
      name: 'Hub', spreadDistribution: DEFAULT_SPREAD_DISTRIBUTION,
      referenceTokenId: usdc.tokenId, usdQuoteAuthorityEntityId: hub.id, minTradeSize: 0n,
      supportedPairs: [getSwapPairOrientation(usdc.tokenId, dividend.tokenId).pairId],
    } });
    // Each seller posts its own inventory. Only the receiving leg may draw on the hub.
    const deposits = [
      [company, dividend, shares, usdc, usd], [buyer, usdc, usd, dividend, shares],
    ] as const;
    for (const [actor, asset, amount, receive, limit] of deposits) {
      await send(actor, { type: 'openAccount', data: {
        targetEntityId: hub.id, disputeConfig: defaultAccountDisputeConfigForParties(actor.id, false, hub.id, true),
        tokenId: dividend.tokenId,
      } });
      await send(actor, { type: 'extendCredit', data: {
        counterpartyEntityId: hub.id, tokenId: receive.tokenId, amount: limit,
      } });
      await send(actor, { type: 'r2c', data: { counterpartyId: hub.id, tokenId: asset.tokenId, amount } },
        { type: 'j_broadcast', data: {} });
      await syncChain(env);
      expect(await jadapter.getReserves(actor.id, asset.tokenId)).toBe(0n);
    }
    const balances = (actor: RegisteredEntity) => [dividend, usdc].map(token => {
      const delta = findReplica(env, actor.id)[1].state.accounts.get(hub.id)?.state.deltas.get(token.tokenId);
      if (!delta) throw new Error(`SWAP_DELTA_MISSING:${actor.name}:${token.symbol}`);
      expect(findReplica(env, hub.id)[1].state.accounts.get(actor.id)?.state.deltas.get(token.tokenId)).toEqual(delta);
      expect([delta.leftHold, delta.rightHold]).toEqual([0n, 0n]);
      const view = deriveDelta(delta, isLeftEntity(actor.id, hub.id));
      return view.outCollateral + view.outPeerCredit;
    });
    expect(balances(company)).toEqual([shares, 0n]);
    expect(balances(buyer)).toEqual([0n, usd]);
    for (const [seller, bidder] of [[company, buyer], [buyer, company]] as const) {
      for (const [actor, give, giveAmount, want, wantAmount] of [
        [seller, dividend, shares, usdc, usd], [bidder, usdc, usd, dividend, shares],
      ] as const) {
        await send(actor, { type: 'placeSwapOffer', data: {
          counterpartyEntityId: hub.id, offerId: `${seller.name}-${actor.name}`,
          giveTokenId: give.tokenId, giveTokenDecimals: give.decimals, giveAmount,
          wantTokenId: want.tokenId, wantTokenDecimals: want.decimals, wantAmount,
          ...deriveSwapNetAuthorization(wantAmount, 0),
        } });
        const offers = findReplica(env, hub.id)[1].state.accounts.get(seller.id)?.state.swapOffers;
        expect(offers?.size).toBe(actor === seller ? 1 : 0);
      }
      expect(balances(seller)).toEqual([0n, usd]);
      expect(balances(bidder)).toEqual([shares, 0n]);
    }
    for (const [actor, asset, amount] of deposits) {
      const tokenId = asset.tokenId;
      await send(actor, { type: 'settle_propose', data: {
        counterpartyEntityId: hub.id, ops: [{ type: 'c2r', tokenId, amount }],
      } });
      await send(actor, { type: 'settle_execute', data: { counterpartyEntityId: hub.id } });
      await send(actor, { type: 'j_broadcast', data: {} });
      await syncChain(env);
      expect(await jadapter.getReserves(actor.id, tokenId)).toBe(amount);
      expect(findReplica(env, actor.id)[1].state.reserves.get(tokenId)).toBe(amount);
      expect(balances(actor)).toEqual([0n, 0n]);
    }
  } finally {
    await jadapter.close();
  }
}, 15_000);
