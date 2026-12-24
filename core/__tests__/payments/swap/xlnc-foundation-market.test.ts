import { expect, test } from 'bun:test';
import { ethers } from 'ethers';
import { defaultAccountDisputeConfig } from '../../../account/config/dispute-config';
import { getSignerPrivateKey, registerSignerKey } from '../../../account/crypto';
import { deriveSwapNetAuthorization } from '../../../account/swap/swap-net-authorization';
import { deriveDelta, isLeftEntity } from '../../../account/utils';
import { DEFAULT_SPREAD_DISTRIBUTION } from '../../../books/swap';
import { entityTreasuryAddress } from '../../../entity/factory';
import { prepareSignedBatch } from '../../../hanko/batch';
import { DEFAULT_PRIVATE_KEY } from '../../../jurisdiction/adapter';
import type { JTokenInfo } from '../../../jurisdiction/adapter/types';
import { batchAddReserveToReserve, initJBatch } from '../../../jurisdiction/machine/batch';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';
import { processRuntime } from '../../../runtime';
import { readRefusals } from '../../../runtime/observability/refusals';
import { bootScenario, registerEntities, type RegisteredEntity } from '../../../scenarios/harness/boot';
import { commitRuntimeInput, converge, findReplica, syncChain } from '../../../scenarios/harness/helpers';
import type { EntityTx } from '../../../types/entity-tx';

// BrowserVM runs the EVM contracts with test USDT. This checks the market mechanics
// proposed for XLNC without assuming its live deployment, backing or market prices.
test('Founders sell Foundation #1 C and D through a hub and the buyer pays the relaying hub in settled D', async () => {
  const { env, jadapter, jurisdiction } = await bootScenario({
    name: 'Foundation market',
    mode: 'browservm',
    signerIds: ['2', '3', '4', '5'],
    storageEnabled: false,
  });
  try {
    env.quietRuntimeLogs = true;
    const [hub, buyer, recipient, seller] = await registerEntities(
      env,
      jadapter,
      ['Hub', 'Buyer', 'Recipient', 'Founders'].map((name, i) => ({
        name,
        signer: String(i + 2),
        position: { x: i, y: 0, z: 0 },
      })),
      jurisdiction,
    );
    if (!hub || !buyer || !recipient || !seller) throw new Error('FOUNDATION_MARKET_PARTIES_MISSING');
    // The deployer is the 1/1 board committed by the BrowserVM Registry constructor.
    const signer = new ethers.Wallet(DEFAULT_PRIVATE_KEY).address.toLowerCase();
    const issuer = { id: ethers.toBeHex(1n, 32), name: 'Foundation', signer };
    registerSignerKey(env, signer, ethers.getBytes(DEFAULT_PRIVATE_KEY));
    jadapter.registerEntityWallet?.(issuer.id, DEFAULT_PRIVATE_KEY);
    await commitRuntimeInput(env, {
      runtimeTxs: [
        createTestEntityImportRuntimeTx(env, {
          entityId: issuer.id,
          signerId: signer,
          data: {
            isProposer: true,
            profileName: issuer.name,
            position: { x: -1, y: 0, z: 0 },
            config: {
              mode: 'proposer-based',
              threshold: 1n,
              validators: [signer],
              shares: { [signer]: 1n },
              jurisdiction,
            },
          },
        }),
      ],
      entityInputs: [],
    });
    await syncChain(env);

    const send = async (actor: RegisteredEntity, ...entityTxs: EntityTx[]) => {
      await processRuntime(env, [{ entityId: actor.id, signerId: actor.signer, entityTxs }]);
      await converge(env);
    };
    const broadcast = async (actor: RegisteredEntity, ...ops: EntityTx[]) => {
      await send(actor, ...ops, { type: 'j_broadcast', data: {} });
      await syncChain(env);
    };
    const retained = 51_000_000_000n;
    const controlAmount = 10_000_000_000n;
    const dividendAmount = 200_000n;
    const { depository, entityRegistry } = jadapter.addresses;
    const treasury = entityTreasuryAddress(1n);
    const supply = 100_000_000_000n;
    const controlId = BigInt(issuer.id);
    const dividendId = (1n << 255n) | controlId;
    for (const id of [controlId, dividendId]) {
      expect(await jadapter.entityRegistry.balanceOf(treasury, id)).toBe(supply);
    }
    await send(issuer, {
      type: 'entityRegistryReleaseControlShares',
      data: {
        recipientAddress: depository,
        controlAmount: retained + controlAmount,
        dividendAmount,
        purpose: 'Genesis allocation',
      },
    });
    await syncChain(env);
    const tokens = await jadapter.getTokenRegistry();
    const quote = tokens.find(t => t.symbol === 'USDT' && t.tokenType === 0);
    if (!quote || !jadapter.fundSignerWallet) throw new Error('BROWSERVM_TEST_USDT_MISSING');
    const unit = 10n ** BigInt(quote.decimals);
    const shares = [
      { externalId: controlId, amount: controlAmount, cost: 3n * controlAmount * unit },
      { externalId: dividendId, amount: dividendAmount, cost: dividendAmount * unit },
    ].map(({ externalId, ...terms }) => {
      const token = tokens.find(
        t =>
          t.tokenType === 2 &&
          t.externalTokenId === externalId &&
          t.address.toLowerCase() === entityRegistry.toLowerCase(),
      );
      if (!token) throw new Error('FOUNDATION_SHARE_MISSING:' + externalId);
      expect(token.decimals).toBe(0);
      return { token, ...terms };
    });
    // Allocate before opening the book. The founders retain a voting majority.
    // This is an initial signed distribution, followed by two secondary sales.
    const allocation = initJBatch();
    for (const { token, amount } of shares) {
      const issued = amount + (token.externalTokenId === controlId ? retained : 0n);
      batchAddReserveToReserve(allocation, seller.id, token.tokenId, issued);
    }
    const initial = prepareSignedBatch(
      allocation.batch,
      issuer.id,
      DEFAULT_PRIVATE_KEY,
      BigInt(jadapter.chainId),
      depository,
      await jadapter.getEntityNonce(issuer.id),
    );
    await jadapter.processBatch(issuer.id, initial.encodedBatch, initial.hankoData, initial.nextNonce);
    await syncChain(env);
    const total = shares.reduce((sum, row) => sum + row.cost, 0n);
    const buyerKey = getSignerPrivateKey(env, buyer.signer);
    await jadapter.fundSignerWallet(buyer.signer, total, quote.symbol);
    await jadapter.approveErc20(buyerKey, quote.address, depository, total);
    await jadapter.externalTokenToReserve(buyerKey, buyer.id, quote.address, total);
    await syncChain(env);

    await send(hub, {
      type: 'initOrderbookExt',
      data: {
        name: hub.name,
        spreadDistribution: DEFAULT_SPREAD_DISTRIBUTION,
        referenceTokenId: quote.tokenId,
        usdQuoteAuthorityEntityId: hub.id,
        minTradeSize: 0n,
      },
    });
    for (const actor of [seller, buyer]) {
      await send(actor, {
        type: 'openAccount',
        data: {
          targetEntityId: hub.id,
          disputeConfig: defaultAccountDisputeConfig(),
        },
      });
      // Establish both signed share deltas. Only the buyer accepts hub credit in shares.
      for (const { token, amount } of shares) {
        await send(actor, {
          type: 'extendCredit',
          data: {
            counterpartyEntityId: hub.id,
            tokenId: token.tokenId,
            amount: actor === buyer ? amount : 0n,
          },
        });
      }
    }
    await send(seller, {
      type: 'extendCredit',
      data: {
        counterpartyEntityId: hub.id,
        tokenId: quote.tokenId,
        amount: total,
      },
    });
    const deposit = (peer: RegisteredEntity, token: JTokenInfo, amount: bigint): EntityTx => ({
      type: 'r2c',
      data: { counterpartyId: peer.id, tokenId: token.tokenId, amount },
    });
    await broadcast(seller, ...shares.map(({ token, amount }) => deposit(hub, token, amount)));
    await broadcast(buyer, deposit(hub, quote, total));

    const position = (actor: RegisteredEntity, token: JTokenInfo) => {
      const delta = findReplica(env, actor.id)[1].state.accounts.get(hub.id)?.state.deltas.get(token.tokenId);
      if (!delta) throw new Error('MARKET_DELTA_MISSING:' + actor.name + ':' + token.tokenId);
      expect(findReplica(env, hub.id)[1].state.accounts.get(actor.id)?.state.deltas.get(token.tokenId)).toEqual(delta);
      expect([delta.leftHold, delta.rightHold]).toEqual([0n, 0n]);
      const { outCollateral, outPeerCredit } = deriveDelta(delta, isLeftEntity(actor.id, hub.id));
      return { secured: outCollateral, credit: outPeerCredit };
    };
    expect(position(buyer, quote)).toEqual({ secured: total, credit: 0n });
    // Nobody sells yet, so the hub refuses an order that must be filled at once.
    const [control] = shares;
    if (!control) throw new Error('FOUNDATION_SHARE_MISSING');
    await send(buyer, {
      type: 'placeSwapOffer',
      data: {
        counterpartyEntityId: hub.id,
        offerId: 'at-once',
        giveTokenId: quote.tokenId,
        giveTokenDecimals: quote.decimals,
        giveAmount: control.cost,
        wantTokenId: control.token.tokenId,
        wantTokenDecimals: control.token.decimals,
        wantAmount: control.amount,
        ...deriveSwapNetAuthorization(control.amount, 0),
        timeInForce: 2,
      },
    });
    expect(position(buyer, quote)).toEqual({ secured: total, credit: 0n });
    expect(readRefusals(env, env.state.timestamp)).toEqual([
      { what: 'swap', why: 'It could not be filled completely at once', count: 1 },
    ]);
    let paid = 0n;
    for (const { token, amount, cost } of shares) {
      expect(position(seller, token)).toEqual({ secured: amount, credit: 0n });
      for (const [actor, give, giveAmount, want, wantAmount] of [
        [seller, token, amount, quote, cost],
        [buyer, quote, cost, token, amount],
      ] as const) {
        await send(actor, {
          type: 'placeSwapOffer',
          data: {
            counterpartyEntityId: hub.id,
            offerId: actor.name + '-' + token.tokenId,
            giveTokenId: give.tokenId,
            giveTokenDecimals: give.decimals,
            giveAmount,
            wantTokenId: want.tokenId,
            wantTokenDecimals: want.decimals,
            wantAmount,
            ...deriveSwapNetAuthorization(wantAmount, 0),
          },
        });
        const orders = findReplica(env, hub.id)[1].state.accounts.get(seller.id)?.state.swapOffers;
        expect(orders?.size).toBe(actor === seller ? 1 : 0);
      }
      paid += cost;
      expect(position(buyer, quote)).toEqual({ secured: total - paid, credit: 0n });
      expect(position(seller, quote)).toEqual({ secured: 0n, credit: paid });
      expect(position(seller, token)).toEqual({ secured: 0n, credit: 0n });
      expect(position(buyer, token)).toEqual({ secured: 0n, credit: amount });
      expect(await jadapter.getReserves(buyer.id, token.tokenId)).toBe(0n);
    }

    // Move the hub's earned collateral from each selling Account to the receiving Account.
    const withdraw = async (actor: RegisteredEntity, peer: RegisteredEntity, token: JTokenInfo, amount: bigint) => {
      const counterpartyEntityId = peer.id;
      await send(actor, {
        type: 'settle_propose',
        data: {
          counterpartyEntityId,
          ops: [{ type: 'c2r', tokenId: token.tokenId, amount }],
        },
      });
      await send(actor, { type: 'settle_execute', data: { counterpartyEntityId } });
      await broadcast(actor);
      expect(await jadapter.getReserves(actor.id, token.tokenId)).toBe(amount);
      expect(findReplica(env, actor.id)[1].state.reserves.get(token.tokenId)).toBe(amount);
    };
    for (const { token, amount } of shares) {
      await withdraw(hub, seller, token, amount);
      await broadcast(hub, deposit(buyer, token, amount));
      expect(position(buyer, token)).toEqual({ secured: amount, credit: 0n });
      await withdraw(buyer, hub, token, amount);
      expect(position(buyer, token)).toEqual({ secured: 0n, credit: 0n });
    }
    await withdraw(hub, buyer, quote, total);
    await broadcast(hub, deposit(seller, quote, total));
    await withdraw(seller, hub, quote, total);
    expect(position(seller, quote)).toEqual({ secured: 0n, credit: 0n });
    const block = await jadapter.provider.getBlock('latest');
    if (!block) throw new Error('MISSING_SETTLEMENT_BLOCK');
    for (const { token, amount } of shares) {
      const { tokenId, externalTokenId } = token;
      const kept = externalTokenId === controlId ? retained : 0n;
      expect(await jadapter.entityRegistry.balanceOf(treasury, externalTokenId)).toBe(supply - amount - kept);
      expect(await jadapter.entityRegistry.balanceOf(depository, externalTokenId)).toBe(amount + kept);
      expect(await jadapter.depository.reserveBalanceAt(buyer.id, tokenId, block.timestamp)).toBe(amount);
      expect(await jadapter.getReserves(hub.id, tokenId)).toBe(0n);
      expect(await jadapter.getReserves(seller.id, tokenId)).toBe(kept);
      expect(await jadapter.getReserves(issuer.id, tokenId)).toBe(0n);
    }

    // The buyer signs both R2R transfers. The hub signs and funds the outer EVM
    // transaction. The D fee is an agreed payment, independent of the gas price.
    const dividend = shares.find(row => row.token.externalTokenId === dividendId);
    const gasBalance = jadapter.getEthBalance;
    if (!dividend || !gasBalance) throw new Error('RELAY_FIXTURE_MISSING');
    const tokenId = dividend.token.tokenId;
    const fee = 2n;
    await jadapter.fundSignerWallet(hub.signer, 0n);
    const relayer = new ethers.Wallet(ethers.hexlify(getSignerPrivateKey(env, hub.signer)), jadapter.provider);
    const contract = jadapter.depository.connect(new ethers.NonceManager(relayer));
    const before = await jadapter.getEntityNonce(buyer.id);
    const buyerGas = await gasBalance(buyer.signer);
    const relay = async (payment: bigint) => {
      const draft = initJBatch();
      batchAddReserveToReserve(draft, hub.id, tokenId, fee);
      batchAddReserveToReserve(draft, recipient.id, tokenId, payment);
      const signed = prepareSignedBatch(draft.batch, buyer.id, buyerKey, BigInt(jadapter.chainId), depository, before);
      const gasBefore = await gasBalance(hub.signer);
      const tx = await contract.processBatch(buyer.id, signed.encodedBatch, signed.hankoData, signed.nextNonce, {
        type: 0,
        gasLimit: 1_000_000n,
        gasPrice: 10n,
      });
      const receipt = await jadapter.provider.getTransactionReceipt(tx.hash);
      if (!receipt) throw new Error('MISSING_RELAY_RECEIPT');
      expect(receipt.from.toLowerCase()).toBe(hub.signer);
      expect(receipt.from.toLowerCase()).not.toBe(buyer.signer);
      expect(receipt.gasUsed).toBeGreaterThan(0n);
      expect(gasBefore - (await gasBalance(hub.signer))).toBe(receipt.gasUsed * tx.gasPrice);
      expect(await gasBalance(buyer.signer)).toBe(buyerGas);
      return receipt.status;
    };
    // Paying the whole balance plus the fee overdraws the buyer. The first
    // transfer rolls back too, but the relayer still spent native gas.
    expect(await relay(dividendAmount)).toBe(0);
    expect(await jadapter.getEntityNonce(buyer.id)).toBe(before);
    expect(await jadapter.getReserves(buyer.id, tokenId)).toBe(dividendAmount);
    expect(await jadapter.getReserves(hub.id, tokenId)).toBe(0n);
    expect(await jadapter.getReserves(recipient.id, tokenId)).toBe(0n);
    const payment = 100n;
    expect(await relay(payment)).toBe(1);
    await syncChain(env);
    expect(await jadapter.getEntityNonce(buyer.id)).toBe(before + 1n);
    for (const [actor, expected] of [
      [buyer, dividendAmount - payment - fee],
      [recipient, payment],
      [hub, fee],
    ] as const) {
      expect(await jadapter.getReserves(actor.id, tokenId)).toBe(expected);
      expect(findReplica(env, actor.id)[1].state.reserves.get(tokenId)).toBe(expected);
    }
  } finally {
    await jadapter.close();
  }
}, 30_000);
