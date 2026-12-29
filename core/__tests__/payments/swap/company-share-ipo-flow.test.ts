import { expect, test } from 'bun:test';
import { ethers } from 'ethers';
import { defaultAccountDisputeConfig } from '../../../account/config/dispute-config';
import { getSignerPrivateKey } from '../../../account/crypto';
import { deriveSwapNetAuthorization } from '../../../account/swap/swap-net-authorization';
import { deriveDelta, isLeftEntity } from '../../../account/utils';
import { DEFAULT_SPREAD_DISTRIBUTION } from '../../../books/swap';
import { encodeSingleSignerBoard, entityTreasuryAddress } from '../../../entity/factory';
import { buildSingleSignerHanko, prepareSignedBatch } from '../../../hanko/batch';
import type { JTokenInfo } from '../../../jurisdiction/adapter/types';
import { batchAddReserveToCollateral, batchAddReserveToReserve, initJBatch } from '../../../jurisdiction/machine/batch';
import { processRuntime } from '../../../runtime';
import { bootScenario, registerEntities, type RegisteredEntity } from '../../../scenarios/harness/boot';
import { converge, findReplica, syncChain } from '../../../scenarios/harness/helpers';
import type { EntityTx } from '../../../types/entity-tx';

// Owner Ruling #2 end-to-end: a newly registered numbered company's CONTROL and DIVIDEND
// shares auto-register in Depository, may be placed directly into the issuer's Account
// collateral for an instant partial IPO against USDC, keep partial-IPO circulating/self-vote/
// anti-dilution invariants intact, and return unsold shares via C2R so external holders retain majority.
test('numbered company auto-registers shares, runs a partial IPO via own R2C collateral, and keeps governance invariants intact', async () => {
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
    const position = (actor: RegisteredEntity, token: JTokenInfo, expectedHold = 0n) => {
      const delta = findReplica(env, actor.id)[1].state.accounts.get(hub.id)?.state.deltas.get(token.tokenId);
      if (!delta) throw new Error(`IPO_DELTA_MISSING:${actor.name}:${token.tokenId}`);
      expect(findReplica(env, hub.id)[1].state.accounts.get(actor.id)?.state.deltas.get(token.tokenId)).toEqual(delta);
      const isLeft = isLeftEntity(actor.id, hub.id);
      expect(isLeft ? delta.leftHold : delta.rightHold).toBe(expectedHold);
      expect(isLeft ? delta.rightHold : delta.leftHold).toBe(0n);
      const { outCollateral, outPeerCredit } = deriveDelta(delta, isLeft);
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

    // 2. Company releases CONTROL-N (1,000 IPO + 500 reserve) and DIVIDEND-N (300) to Depository reserve.
    const ipoShares = 1_000n;
    const soldShares = 400n;
    const unsoldShares = ipoShares - soldShares;
    const retainedInReserve = 500n;
    const releasedDividend = 300n;
    const unit = 10n ** BigInt(quote.decimals);
    const pricePerShare = 2n * unit;
    const partialCost = soldShares * pricePerShare;

    await send(company, {
      type: 'entityRegistryReleaseControlShares',
      data: {
        recipientAddress: depository,
        controlAmount: ipoShares + retainedInReserve,
        dividendAmount: releasedDividend,
        purpose: 'IPO float',
      },
    });
    await syncChain(env);
    expect(await jadapter.getReserves(company.id, control.tokenId)).toBe(ipoShares + retainedInReserve);
    expect(await jadapter.getReserves(company.id, dividend.tokenId)).toBe(releasedDividend);

    // DIVIDEND-N transfers freely from issuer reserve to buyer (no circulation yet) and onward to secondary.
    await send(company, {
      type: 'r2r',
      data: { toEntityId: buyer.id, tokenId: dividend.tokenId, amount: releasedDividend },
    });
    await broadcast(company);
    await send(buyer, {
      type: 'r2r',
      data: { toEntityId: secondaryBuyer.id, tokenId: dividend.tokenId, amount: 100n },
    });
    await broadcast(buyer);
    expect(await jadapter.getReserves(buyer.id, dividend.tokenId)).toBe(200n);
    expect(await jadapter.getReserves(secondaryBuyer.id, dividend.tokenId)).toBe(100n);

    // Fund buyer with quote token.
    const buyerKey = getSignerPrivateKey(env, buyer.signer);
    await jadapter.fundSignerWallet(buyer.signer, partialCost, quote.symbol);
    await jadapter.approveErc20(buyerKey, quote.address, depository, partialCost);
    await jadapter.externalTokenToReserve(buyerKey, buyer.id, quote.address, partialCost);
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
      data: { counterpartyEntityId: hub.id, tokenId: quote.tokenId, amount: ipoShares * pricePerShare },
    });

    // Issuer R2C directly into Account(Company, Hub) — proves old _requireAllowedCollateral E4() is removed.
    await broadcast(company, deposit(hub, control, ipoShares));
    await broadcast(buyer, deposit(hub, quote, partialCost));
    expect(await jadapter.getReserves(company.id, control.tokenId)).toBe(retainedInReserve);
    expect(position(company, control)).toEqual({ secured: ipoShares, credit: 0n });
    expect(position(buyer, quote)).toEqual({ secured: partialCost, credit: 0n });

    // 3. Partial IPO: Company posts ask for 1,000; Buyer buys 400 (40%); Hub settles 400 to Buyer reserve.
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
        wantAmount: ipoShares * pricePerShare,
        ...deriveSwapNetAuthorization(ipoShares * pricePerShare, 0),
      },
    });
    await send(buyer, {
      type: 'placeSwapOffer',
      data: {
        counterpartyEntityId: hub.id,
        offerId: 'ipo-bid-partial',
        giveTokenId: quote.tokenId,
        giveTokenDecimals: quote.decimals,
        giveAmount: partialCost,
        wantTokenId: control.tokenId,
        wantTokenDecimals: control.decimals,
        wantAmount: soldShares,
        ...deriveSwapNetAuthorization(soldShares, 0),
      },
    });
    expect(position(company, control, unsoldShares)).toEqual({ secured: unsoldShares, credit: 0n });
    expect(position(company, quote)).toEqual({ secured: 0n, credit: partialCost });
    expect(position(buyer, quote)).toEqual({ secured: 0n, credit: 0n });
    expect(position(buyer, control)).toEqual({ secured: 0n, credit: soldShares });

    await withdraw(hub, company, control, soldShares);
    await broadcast(hub, deposit(buyer, control, soldShares));
    await withdraw(buyer, hub, control, soldShares);
    expect(await jadapter.getReserves(buyer.id, control.tokenId)).toBe(soldShares);

    // 4. While 600 unsold shares sit in Account(Company, Hub), verify partial-IPO circulating & self-vote invariants:
    const newBoard = encodeSingleSignerBoard(buyer.signer);
    const newBoardHash = ethers.keccak256(newBoard);
    const boardEpoch = await registry.boardEpochs(company.id);
    const actionNonce = (await registry.controlActionNonces(company.id)) + 1n;
    const proposalHash = await registry.computeBoardProposalHash(company.id, newBoardHash, 1, actionNonce);
    const companyKey = getSignerPrivateKey(env, company.signer);

    const submitProposal = async (
      entityId: string,
      hankoKey: string,
      ts: number,
      voterEntityId = entityId,
    ) => jadapter.submitTx(
      {
        type: 'entityRegistryProposeControlBoard',
        entityId,
        timestamp: ts,
        data: {
          targetEntityId: company.id,
          encodedBoard: newBoard,
          authority: 1,
          boardEpoch,
          actionNonce,
          proposalHash,
          supporterVotes: [
            {
              entityId: voterEntityId,
              hankoSignature: buildSingleSignerHanko(voterEntityId, proposalHash, hankoKey),
            },
          ],
        },
      },
      { env, timestamp: ts },
    );

    const blockAfterPartial = await jadapter.provider.getBlock('latest');
    if (!blockAfterPartial) throw new Error('IPO_BLOCK_MISSING');
    const tsPartial = (blockAfterPartial.timestamp + 1) * 1000;

    // 4a. Buyer's 400 / 1,000 shares are below 50% while 600 unsold shares remain in Account(Company, Hub).
    const buyerPartialVote = await submitProposal(buyer.id, buyerKey, tsPartial);
    expect(buyerPartialVote.success).toBe(false);
    expect(buyerPartialVote.error).toContain('InsufficientShareSupport');

    // 4b. Issuer self-vote with valid Hanko reverts EXACT TreasuryCannotVote.
    const selfVote = await submitProposal(company.id, companyKey, tsPartial);
    expect(selfVote.success).toBe(false);
    expect(selfVote.error).toContain('TreasuryCannotVote');

    // 4c. Sign valid HUB_COLLATERAL_VOTE_DOMAIN hubHanko digests (EntityRegistryOps.sol:195-204)
    // and assert exact decoded custom errors for both issuer self-voting and misattributed IPO shares.
    const hubKey = getSignerPrivateKey(env, hub.signer);
    const abiCoder = ethers.AbiCoder.defaultAbiCoder();
    const HUB_COLLATERAL_VOTE_DOMAIN = ethers.keccak256(ethers.toUtf8Bytes('XLN_HUB_COLLATERAL_VOTE_V1'));
    const expiresAt = BigInt(blockAfterPartial.timestamp + 3600);
    const callWithHubAttestation = async (voterEntityId: string): Promise<string> => {
      const allocations = [{ voterEntityId, amount: unsoldShares }];
      const allocationsHash = ethers.keccak256(
        abiCoder.encode(['tuple(bytes32 voterEntityId, uint256 amount)[]'], [allocations]),
      );
      const hubDigest = ethers.keccak256(
        abiCoder.encode(
          ['bytes32', 'uint256', 'address', 'bytes32', 'bytes32', 'bytes32', 'uint48', 'bytes32'],
          [
            HUB_COLLATERAL_VOTE_DOMAIN,
            BigInt(jadapter.chainId),
            entityRegistry,
            company.id,
            proposalHash,
            hub.id,
            expiresAt,
            allocationsHash,
          ],
        ),
      );
      try {
        await registry.proposeBoardWithCollateral.staticCall(
          company.id,
          newBoard,
          1,
          [buildSingleSignerHanko(buyer.id, proposalHash, buyerKey)],
          [
            {
              hubEntityId: hub.id,
              expiresAt,
              hubHanko: buildSingleSignerHanko(hub.id, hubDigest, hubKey),
              allocations,
            },
          ],
          { gasLimit: 3_000_000n },
        );
        return 'NO_REVERT';
      } catch (error) {
        const raw = (error as { data?: unknown; cause?: { data?: unknown } })?.data
          ?? (error as { cause?: { data?: unknown } })?.cause?.data;
        if (typeof raw === 'string' && raw.startsWith('0x') && raw !== '0x') {
          const parsed = registry.interface.parseError(raw);
          return parsed ? `${parsed.name}${parsed.args.length ? `(${parsed.args.join(',')})` : ''}` : raw;
        }
        const msg = error instanceof Error ? error.message : String(error);
        const match = msg.match(/returnData=(0x[0-9a-fA-F]+)/);
        if (match?.[1] && match[1] !== '0x') {
          const parsed = registry.interface.parseError(match[1]);
          return parsed ? `${parsed.name}${parsed.args.length ? `(${parsed.args.join(',')})` : ''}` : match[1];
        }
        return msg;
      }
    };
    expect(await callWithHubAttestation(company.id)).toBe('InvalidShareSupportSignature');
    // Passing buyer.id proves hubHanko cleared signature verification and fails on insufficient collateralized support.
    expect(await callWithHubAttestation(buyer.id)).toBe('InsufficientShareSupport');
    expect((await registry.entities(company.id)).proposedBoardHash).toBe(ethers.ZeroHash);

    // 5. Cancel remaining 600-share ask and return unsold 600 via C2R inflow back to Company ownReserve.
    await send(company, {
      type: 'proposeCancelSwap',
      data: { counterpartyEntityId: hub.id, offerId: 'ipo-ask' },
    });
    expect(position(company, control)).toEqual({ secured: unsoldShares, credit: 0n });
    await withdraw(company, hub, control, unsoldShares);
    expect(await jadapter.getReserves(company.id, control.tokenId)).toBe(retainedInReserve + unsoldShares);

    // 6. One second later, Buyer holds 400 / 400 circulating CONTROL and proposeBoard(CONTROL) SUCCEEDS!
    const blockAfterReturn = await jadapter.provider.getBlock('latest');
    if (!blockAfterReturn) throw new Error('IPO_RETURN_BLOCK_MISSING');
    const tsMajority = (blockAfterReturn.timestamp + 1) * 1000;
    const buyerMajorityVote = await submitProposal(buyer.id, buyerKey, tsMajority);
    expect(buyerMajorityVote.success).toBe(true);
    expect((await registry.entities(company.id)).proposedBoardHash).toBe(newBoardHash);

    // 7. Anti-dilution: direct jadapter.processBatch for BOTH issuer r2r AND issuer r2c MUST revert EXACT E4().
    const expectIssuerOutflowE4 = async (buildOp: (draft: ReturnType<typeof initJBatch>) => void) => {
      const draft = initJBatch();
      buildOp(draft);
      const signed = prepareSignedBatch(
        draft.batch,
        company.id,
        companyKey,
        BigInt(jadapter.chainId),
        depository,
        await jadapter.getEntityNonce(company.id),
      );
      let errMsg = '';
      try {
        await jadapter.processBatch(company.id, signed.encodedBatch, signed.hankoData, signed.nextNonce);
      } catch (error) {
        errMsg = error instanceof Error ? error.message : String(error);
      }
      expect(errMsg).toContain('E4()');
    };
    await expectIssuerOutflowE4(draft => batchAddReserveToReserve(draft, secondaryBuyer.id, control.tokenId, 1n));
    await expectIssuerOutflowE4(draft => batchAddReserveToCollateral(draft, company.id, hub.id, control.tokenId, 1n));
    expect(await jadapter.getReserves(company.id, control.tokenId)).toBe(retainedInReserve + unsoldShares);
  } finally {
    await jadapter.close();
  }
}, 30_000);
