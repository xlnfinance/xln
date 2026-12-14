import { expect, test } from 'bun:test';
import { computeAddress, getAddress, zeroPadValue } from 'ethers';

import { generateLazyEntityId } from '../../../entity/factory';
import { prepareSignedBatch } from '../../../hanko/batch';
import { verifyCanonicalHanko } from '../../../hanko/claims';
import { computeBatchHankoHash, decodeJBatch } from '../../../jurisdiction/machine/batch';
import { deriveDrillParties } from '../../../../scripts/tron/flows/watchtower-appointment';
import { fundWatchedReserve, RESERVE, TOKEN_ID } from '../../../../scripts/tron/flows/watchtower-funding';
import { LOCAL_STAND, STAND_KEY, type VerifiedStand } from '../../../../scripts/tron/flows/watchtower-stand-guard';

const stand: VerifiedStand = {
  ...LOCAL_STAND,
  chainId: 2414086651,
  entityRegistryDeploymentBlock: 19,
  tokenEvm: `0x${'ab'.repeat(20)}`,
  contracts: {
    account: `0x${'71'.repeat(20)}`,
    depository: `0x${'72'.repeat(20)}`,
    entityRegistry: `0x${'73'.repeat(20)}`,
    clauseEvaluator: `0x${'74'.repeat(20)}`,
  },
};

for (const initialAllowance of [0n, 10_000n]) {
  test(`Foundation funds the offline owner with its own Hanko and nonce (allowance ${initialAllowance})`, async () => {
    const foundation = zeroPadValue('0x01', 32);
    const key = `0x${STAND_KEY}`;
    const payer = computeAddress(key);
    const foundationBoard = generateLazyEntityId([payer], 1n);
    const validateBoardAuthority = (id: string, hash: string) => id === foundation && hash === foundationBoard;
    const { watched } = deriveDrillParties();
    const { depository } = stand.contracts;
    let approved = false;
    let deposited = false;
    await fundWatchedReserve({
      getTokenRegistry: async () => [{
        tokenId: TOKEN_ID, tokenType: 0, address: stand.tokenEvm, externalTokenId: 0n,
        symbol: 'TRC', name: 'Test token', decimals: 6,
      }],
      getErc20Balance: async (token, owner) => {
        expect([token, owner]).toEqual([stand.tokenEvm, payer]);
        return deposited ? 0n : RESERVE;
      },
      getErc20Allowance: async () => initialAllowance,
      approveErc20: async (_, token, spender, amount) => {
        expect([token, spender, amount]).toEqual([stand.tokenEvm, depository, RESERVE]);
        approved = true;
        return [];
      },
      getReserves: async (target, id) => {
        expect([target, id]).toEqual([watched.entityId, TOKEN_ID]);
        return deposited ? RESERVE : 0n;
      },
      getEntityNonce: async entity => {
        expect(entity).toBe(foundation);
        return 2n;
      },
      processBatch: async (signer, encoded, hanko, nonce) => {
        expect([signer, nonce, approved]).toEqual([foundation, 3n, initialAllowance < RESERVE]);
        const batch = decodeJBatch(encoded);
        expect(batch.externalTokenToReserve).toEqual([{
          entity: watched.entityId, tokenType: 0, contractAddress: getAddress(stand.tokenEvm),
          externalTokenId: 0n, internalTokenId: TOKEN_ID, amount: RESERVE,
        }]);
        const chainId = BigInt(stand.chainId);
        const digest = computeBatchHankoHash(chainId, depository, signer, encoded, nonce);
        expect(foundation).toBe(verifyCanonicalHanko({ digest, hanko, validateBoardAuthority }).targetEntityId);
        // The old helper signed the recipient's batch with Foundation's key.
        const foreign = prepareSignedBatch(batch, watched.entityId, key, chainId, depository, 0n);
        expect(() => verifyCanonicalHanko({
          digest: foreign.batchHash, hanko: foreign.hankoData, validateBoardAuthority,
        })).toThrow('HANKO_BOARD_AUTHORITY_INVALID');
        deposited = true;
        return { txHash: '0x01', blockNumber: 40, events: [{
          name: 'ReserveUpdated', args: { entity: watched.entityId, tokenId: 1n, newBalance: RESERVE },
          transactionHash: '0x01', blockNumber: 40, blockHash: '0x02',
        }] };
      },
    }, stand);
    expect(deposited).toBe(true);
  });
}
