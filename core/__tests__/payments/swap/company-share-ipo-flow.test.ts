import { expect, test } from 'bun:test';
import { ethers } from 'ethers';
import { defaultAccountDisputeConfig } from '../../../account/config/dispute-config';
import { getSignerPrivateKey } from '../../../account/crypto';
import { deriveSwapNetAuthorization } from '../../../account/swap/swap-net-authorization';
import { deriveDelta, getSwapPairOrientation, isLeftEntity } from '../../../account/utils';
import { DEFAULT_SPREAD_DISTRIBUTION } from '../../../books/swap';
import { encodeSingleSignerBoard, entityTreasuryAddress } from '../../../entity/factory';
import { buildSingleSignerHanko } from '../../../hanko/batch';
import type { JTokenInfo } from '../../../jurisdiction/adapter/types';
import { processRuntime } from '../../../runtime';
import { normalizeEntitySwapTradingPairs } from '../../../runtime/swap-cmd/swap-pairs';
import { bootScenario, registerEntities, type RegisteredEntity } from '../../../scenarios/harness/boot';
import { converge, findReplica, syncChain } from '../../../scenarios/harness/helpers';
import type { EntityTx } from '../../../types/entity-tx';

// Owner Ruling #2 end-to-end: a newly registered numbered company's CONTROL and DIVIDEND
// shares auto-register in Depository, may be placed directly into the issuer's Account
// collateral for an instant IPO against USDC, trade freely onward, and keep anti-dilution
// and anti-self-voting invariants intact.
test('numbered company auto-registers shares, runs an instant IPO via own R2C collateral, and keeps anti-self-voting intact', async () => {
  const { env, jadapter, jurisdiction } = await bootScenario({
    name: 'Company IPO',
    mode: 'browservm',
    signerIds: ['2', '3', '4', '5'],
    storageEnabled: false,
  });
  try {
    env.quietRuntimeLogs = true;
    const [hub, company, buyer, secondaryBuyer] = await registerEntities(
      env,
      jadapter,
      ['Hub', 'Company', 'Buyer', 'Secondary'].map((name, i) => ({
        name,
        signer: String(i + 2),
        position: { x: i, y: 0, z: 0 },
      })),
      jurisdiction,
    );
    if (!hub || !company || !buyer || !secondaryBuyer) throw new Error('IPO_PARTIES_MISSING');

    const registry = jadapter.entityRegistry;
    const { depository, entityRegistry } = jadapter.addresses;
    const companyNumber = BigInt(company.id);
    expect(companyNumber).toBeGreaterThan(1n);
    const controlExternalId = companyNumber;
    const dividendExternalId = (1n << 255n) | companyNumber;
    const supply = 100_000_000_000n;
    const treasury = entityTreasuryAddress(companyNumber);
    expect(await registry.balanceOf(treasury, controlExternalId)).toBe(supply);
    expect(await registry.balanceOf(treasury, dividendExternalId)).toBe(supply);

    // 1. Auto-registration happens at company registration, BEFORE any releaseControlShares.
    const tokens = await jadapter.getTokenRegistry();
    const control = tokens.find(
      token =>
        token.tokenType === 2 &&
        token.externalTokenId === controlExternalId &&
        token.address.toLowerCase() === entityRegistry.toLowerCase(),
    );
    const dividend = tokens.find(
      token =>
        token.tokenType === 2 &&
        token.externalTokenId === dividendExternalId &&
        token.address.toLowerCase() === entityRegistry.toLowerCase(),
    );
    const quote = tokens.find(token => token.symbol === 'USDC' && token.tokenType === 0)
      ?? tokens.find(token => token.symbol === 'USDT' && token.tokenType === 0);
    if (!control || !dividend || !quote || !jadapter.fundSignerWallet) {
      throw new Error('IPO_TOKENS_NOT_AUTO_REGISTERED');
    }
    expect(control.symbol).toBe(`CONTROL-${companyNumber}`);
    expect(dividend.symbol).toBe(`DIVIDEND-${companyNumber}`);
    expect(control.decimals).toBe(0);
    expect(dividend.decimals).toBe(0);

    // 2. normalizeEntitySwapTradingPairs keeps the company's IPO pair when passed registeredTokenIds.
    const ipoPair = getSwapPairOrientation(control.tokenId, quote.tokenId);
    const pairState = {
      config: { jurisdiction },
      swapTradingPairs: [ipoPair],
    };
    normalizeEntitySwapTradingPairs(pairState, tokens.map(token => token.tokenId));
    expect(pairState.swapTradingPairs.some(pair => pair.pairId === ipoPair.pairId)).toBe(true);

    const send = async (actor: RegisteredEntity, ...entityTxs: EntityTx[]) => {
      await processRuntime(env, [{ entityId: actor.id, signerId: actor.signer, entityTxs }]);
      await converge(env);
    };
    const broadcast = async (actor: RegisteredEntity, ...ops: EntityTx[]) => {
      await send(actor, ...ops, { type: 'j_broadcast', data: {} });
      await syncChain(env);
    };
    const deposit = (peer: RegisteredEntity, token: JTokenInfo, amount: bigint): EntityTx => ({
      type: 'r2c',
      data: { counterpartyId: peer.id, tokenId: token.tokenId, amount },
    });
    const position = (actor: RegisteredEntity, token: JTokenInfo) => {
      const delta = findReplica(env, actor.id)[1].state.accounts.get(hub.id)?.state.deltas.get(token.tokenId);
      if (!delta) throw new Error(`IPO_DELTA_MISSING:${actor.name}:${token.tokenId}`);
      expect(findReplica(env, hub.id)[1].state.accounts.get(actor.id)?.state.deltas.get(token.tokenId)).toEqual(delta);
      expect([delta.leftHold, delta.rightHold]).toEqual([0n, 0n]);
      const { outCollateral, outPeerCredit } = deriveDelta(delta, isLeftEntity(actor.id, hub.id));
      return { secured: outCollateral, credit: outPeerCredit };
    };
    const withdraw = async (actor: RegisteredEntity, peer: RegisteredEntity, token: JTokenInfo, amount: bigint) => {
      await send(actor, {
        type: 'settle_propose',
        data: { counterpartyEntityId: peer.id, ops: [{ type: 'c2r', tokenId: token.tokenId, amount }] },
      });
      await send(actor, { type: 'settle_execute', data: { counterpartyEntityId: peer.id } });
      await broadcast(actor);
    };

    // 3. Company releases CONTROL-N to reserve, then moves them directly into its own Account collateral (no E4 revert).
    const ipoShares = 1_000n;
    const retainedInReserve = 500n;
    const unit = 10n ** BigInt(quote.decimals);
    const ipoCost = 2n * ipoShares * unit; // 2 quote units per share
    await send(company, {
      type: 'entityRegistryReleaseControlShares',
      data: {
        recipientAddress: depository,
        controlAmount: ipoShares + retainedInReserve,
        dividendAmount: 0n,
        purpose: 'IPO float',
      },
    });
    await syncChain(env);
    expect(await jadapter.getReserves(company.id, control.tokenId)).toBe(ipoShares + retainedInReserve);

    // Fund buyer with quote token.
    const buyerKey = getSignerPrivateKey(env, buyer.signer);
    await jadapter.fundSignerWallet(buyer.signer, ipoCost, quote.symbol);
    await jadapter.approveErc20(buyerKey, quote.address, depository, ipoCost);
    await jadapter.externalTokenToReserve(buyerKey, buyer.id, quote.address, ipoCost);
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
    for (const actor of [company, buyer, secondaryBuyer]) {
      await send(actor, {
        type: 'openAccount',
        data: { targetEntityId: hub.id, disputeConfig: defaultAccountDisputeConfig() },
      });
      await send(actor, {
        type: 'extendCredit',
        data: { counterpartyEntityId: hub.id, tokenId: control.tokenId, amount: actor === company ? 0n : ipoShares },
      });
    }
    await send(company, {
      type: 'extendCredit',
      data: { counterpartyEntityId: hub.id, tokenId: quote.tokenId, amount: ipoCost },
    });

    // Issuer R2C directly into Account(Company, Hub) — proves old _requireAllowedCollateral E4() is removed.
    await broadcast(company, deposit(hub, control, ipoShares));
    await broadcast(buyer, deposit(hub, quote, ipoCost));
    expect(await jadapter.getReserves(company.id, control.tokenId)).toBe(retainedInReserve);
    expect(position(company, control)).toEqual({ secured: ipoShares, credit: 0n });
    expect(position(buyer, quote)).toEqual({ secured: ipoCost, credit: 0n });

    // 4. Company posts IPO ask vs quote token; Buyer fills.
    await send(company, {
      type: 'placeSwapOffer',
      data: {
        counterpartyEntityId: hub.id,
        offerId: 'ipo-ask',
        giveTokenId: control.tokenId,
        giveTokenDecimals: control.decimals,
        giveAmount: ipoShares,
        wantTokenId: quote.tokenId,
        wantTokenDecimals: quote.decimals,
        wantAmount: ipoCost,
        ...deriveSwapNetAuthorization(ipoCost, 0),
      },
    });
    await send(buyer, {
      type: 'placeSwapOffer',
      data: {
        counterpartyEntityId: hub.id,
        offerId: 'ipo-bid',
        giveTokenId: quote.tokenId,
        giveTokenDecimals: quote.decimals,
        giveAmount: ipoCost,
        wantTokenId: control.tokenId,
        wantTokenDecimals: control.decimals,
        wantAmount: ipoShares,
        ...deriveSwapNetAuthorization(ipoShares, 0),
      },
    });
    expect(position(company, control)).toEqual({ secured: 0n, credit: 0n });
    expect(position(company, quote)).toEqual({ secured: 0n, credit: ipoCost });
    expect(position(buyer, quote)).toEqual({ secured: 0n, credit: 0n });
    expect(position(buyer, control)).toEqual({ secured: 0n, credit: ipoShares });

    // 5. Settle shares out to Buyer's reserve and verify Buyer can transfer/send them to Secondary freely.
    await withdraw(hub, company, control, ipoShares);
    await broadcast(hub, deposit(buyer, control, ipoShares));
    await withdraw(buyer, hub, control, ipoShares);
    expect(await jadapter.getReserves(buyer.id, control.tokenId)).toBe(ipoShares);

    await send(buyer, {
      type: 'r2r',
      data: { toEntityId: secondaryBuyer.id, tokenId: control.tokenId, amount: 250n },
    });
    await broadcast(buyer);
    expect(await jadapter.getReserves(buyer.id, control.tokenId)).toBe(750n);
    expect(await jadapter.getReserves(secondaryBuyer.id, control.tokenId)).toBe(250n);

    // 6. Security invariants remain intact:
    // (a) Issuer still cannot self-vote its remaining CONTROL reserve.
    const latest = await jadapter.provider.getBlock('latest');
    if (!latest) throw new Error('IPO_BLOCK_MISSING');
    const newBoard = encodeSingleSignerBoard(buyer.signer);
    const newBoardHash = ethers.keccak256(newBoard);
    const boardEpoch = await registry.boardEpochs(company.id);
    const actionNonce = (await registry.controlActionNonces(company.id)) + 1n;
    const proposalHash = await registry.computeBoardProposalHash(company.id, newBoardHash, 1, actionNonce);
    const selfVote = await jadapter.submitTx(
      {
        type: 'entityRegistryProposeControlBoard',
        entityId: company.id,
        timestamp: (latest.timestamp + 1) * 1000,
        data: {
          targetEntityId: company.id,
          encodedBoard: newBoard,
          authority: 1,
          boardEpoch,
          actionNonce,
          proposalHash,
          supporterVotes: [
            {
              entityId: company.id,
              hankoSignature: buildSingleSignerHanko(company.id, proposalHash, getSignerPrivateKey(env, company.signer)),
            },
          ],
        },
      },
      { env, timestamp: (latest.timestamp + 1) * 1000 },
    );
    expect(selfVote.success).toBe(false);
    expect(selfVote.error).toMatch(/TreasuryCannotVote|InvalidShareSupportSignature/);

    // (b) Anti-dilution still blocks unilateral issuer reserve outflow once external shares circulate.
    await send(company, {
      type: 'r2r',
      data: { toEntityId: secondaryBuyer.id, tokenId: control.tokenId, amount: 1n },
    });
    await broadcast(company);
    expect(await jadapter.getReserves(company.id, control.tokenId)).toBe(retainedInReserve);
    expect(await jadapter.getReserves(secondaryBuyer.id, control.tokenId)).toBe(250n);
  } finally {
    await jadapter.close();
  }
}, 20_000);
