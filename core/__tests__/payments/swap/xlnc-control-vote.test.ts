import { expect, test } from 'bun:test';
import { ethers } from 'ethers';
import { getSignerPrivateKey } from '../../../account/crypto';
import { encodeSingleSignerBoard, entityTreasuryAddress, hashBoard } from '../../../entity/factory';
import { buildSingleSignerHanko, prepareSignedBatch } from '../../../hanko/batch';
import { DEFAULT_PRIVATE_KEY } from '../../../jurisdiction/adapter';
import { batchAddReserveToReserve, initJBatch } from '../../../jurisdiction/machine/batch';
import { bootScenario, registerEntities, type RegisteredEntity } from '../../../scenarios/harness/boot';

test('Foundation CONTROL with 51B founders, 10B buyer and 39B treasury rotates the board only by majority', async () => {
  const { env, jadapter, jurisdiction } = await bootScenario({
    name: 'Foundation control',
    mode: 'browservm',
    signerIds: ['2', '3'],
    storageEnabled: false,
  });
  try {
    const [founders, buyer] = await registerEntities(
      env,
      jadapter,
      ['Founders', 'Buyer'].map((name, i) => ({ name, signer: String(i + 2), position: { x: i, y: 0, z: 0 } })),
      jurisdiction,
    );
    if (!founders || !buyer) throw new Error('CONTROL_HOLDERS_MISSING');
    const registry = jadapter.entityRegistry;
    const foundation = ethers.toBeHex(1n, 32);
    const depository = jadapter.addresses.depository;
    const billion = 1_000_000_000n;
    const issue = 61n * billion;
    const purpose = 'Initial CONTROL allocation';
    const nonce = (await registry.entityActionNonces(foundation)) + 1n;
    const digest = await registry.computeReleaseControlSharesHankoHash(1n, depository, issue, 0n, purpose, nonce);
    const authorization = buildSingleSignerHanko(foundation, digest, DEFAULT_PRIVATE_KEY);
    const release = await registry.releaseControlShares(1n, depository, issue, 0n, purpose, authorization);
    expect((await release.wait())?.status).toBe(1);
    const control = (await jadapter.getTokenRegistry()).find(
      token =>
        token.tokenType === 2 &&
        token.externalTokenId === 1n &&
        token.address.toLowerCase() === jadapter.addresses.entityRegistry.toLowerCase(),
    );
    if (!control) throw new Error('FOUNDATION_CONTROL_MISSING');
    // Only one treasury release. The second movement is from the founders' reserve.
    for (const [from, key, to, amount] of [
      [foundation, DEFAULT_PRIVATE_KEY, founders.id, issue],
      [founders.id, getSignerPrivateKey(env, founders.signer), buyer.id, 10n * billion],
    ] as const) {
      const draft = initJBatch();
      batchAddReserveToReserve(draft, to, control.tokenId, amount);
      const signed = prepareSignedBatch(
        draft.batch,
        from,
        key,
        BigInt(jadapter.chainId),
        depository,
        await jadapter.getEntityNonce(from),
      );
      await jadapter.processBatch(from, signed.encodedBatch, signed.hankoData, signed.nextNonce);
    }
    expect(await registry.balanceOf(entityTreasuryAddress(1n), 1n)).toBe(39n * billion);
    expect(await jadapter.getReserves(foundation, control.tokenId)).toBe(0n);
    const latest = await jadapter.provider.getBlock('latest');
    if (!latest) throw new Error('CONTROL_CHECKPOINT_MISSING');
    const timestamp = (latest.timestamp + 1) * 1000;
    for (const [owner, quantity] of [
      [founders, 51n],
      [buyer, 10n],
    ] as const) {
      expect(await jadapter.depository.reserveBalanceAt(owner.id, control.tokenId, latest.timestamp)).toBe(
        quantity * billion,
      );
    }
    const newBoardHash = (await registry.entities(founders.id)).currentBoardHash;
    const encodedBoard = encodeSingleSignerBoard(founders.signer);
    expect(hashBoard(encodedBoard)).toBe(newBoardHash);
    const original = (await registry.entities(foundation)).currentBoardHash;
    const authority = 1;
    const boardEpoch = await registry.boardEpochs(foundation);
    const actionNonce = (await registry.controlActionNonces(foundation)) + 1n;
    const proposalHash = await registry.computeBoardProposalHash(foundation, newBoardHash, authority, actionNonce);
    const propose = (owner: RegisteredEntity) =>
      jadapter.submitTx(
        {
          type: 'entityRegistryProposeControlBoard',
          entityId: owner.id,
          timestamp,
          data: {
            targetEntityId: foundation,
            encodedBoard,
            authority,
            boardEpoch,
            actionNonce,
            proposalHash,
            supporterVotes: [
              {
                entityId: owner.id,
                hankoSignature: buildSingleSignerHanko(owner.id, proposalHash, getSignerPrivateKey(env, owner.signer)),
              },
            ],
          },
        },
        { env, timestamp },
      );
    const rejected = await propose(buyer);
    expect(rejected.success).toBe(false);
    expect(rejected.error).toContain('InsufficientShareSupport');
    expect((await registry.entities(foundation)).proposedBoardHash).toBe(ethers.ZeroHash);
    expect((await propose(founders)).success).toBe(true);
    const pending = await registry.entities(foundation);
    expect(pending.currentBoardHash).toBe(original);
    expect(pending.proposedBoardHash).toBe(newBoardHash);
    expect(pending.activateAt).toBe(BigInt(timestamp / 1000) + 86_400n);
    const activate = (at: number) =>
      jadapter.submitTx(
        {
          type: 'entityRegistryActivateBoard',
          entityId: founders.id,
          timestamp: at,
          data: { targetEntityId: foundation },
        },
        { env, timestamp: at },
      );
    const activationMs = Number(pending.activateAt) * 1000;
    expect((await activate(activationMs - 1000)).success).toBe(false);
    expect((await activate(activationMs)).success).toBe(true);
    expect((await registry.entities(foundation)).currentBoardHash).toBe(newBoardHash);
    expect(await registry.boardEpochs(foundation)).toBe(boardEpoch + 1n);
  } finally {
    await jadapter.close();
  }
}, 15_000);
