import { describe, expect, test } from 'bun:test';
import { createVM } from '@ethereumjs/vm';
import { getBytes, hexlify, Interface, keccak256 } from 'ethers';

import {
  ONCHAIN_HANKO_GOLDEN_ACTION_RECEIPT,
  ONCHAIN_HANKO_GOLDEN_HASHES,
  ONCHAIN_HANKO_GOLDEN_PAYLOADS,
} from '../../../../../tests/fixtures/onchain-hanko-golden';

import { computeBatchHankoHash } from '../../../../jurisdiction/machine/batch';
import {
  createDisputeProofHashWithNonce,
  createSettlementHashWithNonce,
} from '../../../../protocol/dispute/proof-builder';
import { computeWatchtowerCounterDisputeAuthorizationHash } from '../../../../node/storage/recovery/bundle/crypto';
import {
  ENTITY_REGISTRY_ACTION_KIND,
  encodeBoardProposalCancelHankoPayload,
  encodeBoardProposalHankoPayload,
  encodeCooperativeDisputeProofHankoPayload,
  encodeCancelEntityRegistryActionHankoPayload,
  encodeCooperativeUpdateHankoPayload,
  encodeDepositoryBatchHankoPayload,
  encodeDisputeProofHankoPayload,
  encodeEntityTransferHankoPayload,
  encodeFinalDisputeProofHankoPayload,
  encodeReleaseControlSharesHankoPayload,
  encodeWatchtowerCounterDisputeHankoPayload,
  hashEntityTransferHankoPayload,
  hashBoardProposalCancelHankoPayload,
  hashBoardProposalHankoPayload,
  hashCancelEntityRegistryActionHankoPayload,
  hashCooperativeDisputeProofHankoPayload,
  hashFinalDisputeProofHankoPayload,
  hashReleaseControlSharesHankoPayload,
} from '../../../../hanko/onchain-domain';

const CHAIN_ID = 8453;
const DEPOSITORY = '0x1111111111111111111111111111111111111111';
const ENTITY_REGISTRY = '0x6666666666666666666666666666666666666666';
const BOARD_EPOCH = 11;
const TOWER = '0x2222222222222222222222222222222222222222';
const LEFT = `0x${'11'.repeat(32)}`;
const RIGHT = `0x${'22'.repeat(32)}`;
const WATCH_SEED = `0x${'33'.repeat(32)}`;
const PROOF_BODY_HASH = `0x${'44'.repeat(32)}`;
const STARTER_ARGUMENTS_HASH = `0x${'55'.repeat(32)}`;
const DOMAIN = { chainId: CHAIN_ID, depositoryAddress: DEPOSITORY } as const;
const ENTITY_REGISTRY_DOMAIN = {
  chainId: CHAIN_ID,
  entityRegistryAddress: ENTITY_REGISTRY,
  boardEpoch: BOARD_EPOCH,
} as const;
const ACCOUNT_KEY = `${LEFT}${RIGHT.slice(2)}`;
const ACCOUNT_STATE = {
  leftEntity: LEFT,
  rightEntity: RIGHT,
  watchSeed: WATCH_SEED,
};
const DIFFS = [{
  tokenId: 9,
  leftDiff: -7n,
  rightDiff: 2n,
  collateralDiff: 5n,
  ondeltaDiff: -3n,
}];

const GOLDEN_PAYLOADS = ONCHAIN_HANKO_GOLDEN_PAYLOADS;

describe('on-chain Hanko domain golden vectors', () => {
  test('settlement golden equals compiled Solidity with independent signed-magnitude limbs', async () => {
    const artifact = await Bun.file(new URL(
      '../../../../../jurisdictions/artifacts/solidity/HankoCodec.sol/HankoCodec.json', import.meta.url,
    )).json();
    const codec = new Interface(artifact.abi);
    const method = 'encodeCooperativeUpdateHankoPayloadForDomain';
    // HankoEncoding.sol binds domain, parties, nonce and all four signed
    // changes. Do not derive these limbs from the TS encoder under test.
    const args = [CHAIN_ID, DEPOSITORY, ACCOUNT_KEY, 7, [
      [9, [true, 7n], [false, 2n], [false, 5n], [true, 3n]],
    ], [[true, 12, 0, 1]]];
    const vm = await createVM();
    const result = await vm.evm.runCode({
      code: getBytes(artifact.deployedBytecode), data: getBytes(codec.encodeFunctionData(method, args)),
    });
    if (result.exceptionError) throw result.exceptionError;
    const [payload] = codec.decodeFunctionResult(method, hexlify(result.returnValue));
    expect(payload).toBe(GOLDEN_PAYLOADS.settlement);
    expect(keccak256(payload)).toBe(ONCHAIN_HANKO_GOLDEN_HASHES.settlement);
  });

  test('pins exact bytes for active payloads and the reserved FinalDisputeProof vector', () => {
    expect({
      settlement: encodeCooperativeUpdateHankoPayload(DOMAIN, ACCOUNT_KEY, 7, DIFFS, [{
        leftIsDebtor: true,
        tokenId: 12,
        debtIndex: 0,
        createdSeq: 1n,
      }]),
      dispute: encodeDisputeProofHankoPayload(DOMAIN, ACCOUNT_KEY, 7, true, PROOF_BODY_HASH, WATCH_SEED),
      final: encodeFinalDisputeProofHankoPayload(DOMAIN, ACCOUNT_KEY, 7),
      cooperative: encodeCooperativeDisputeProofHankoPayload(
        DOMAIN,
        ACCOUNT_KEY,
        7,
        PROOF_BODY_HASH,
        STARTER_ARGUMENTS_HASH,
      ),
      batch: encodeDepositoryBatchHankoPayload(DOMAIN, LEFT, '0x1234abcd', 8),
      watchtower: encodeWatchtowerCounterDisputeHankoPayload(DOMAIN, {
        towerAddress: TOWER,
        entityId: LEFT,
        counterentity: RIGHT,
        finalNonce: 9,
        finalProofbodyHash: PROOF_BODY_HASH,
        lastResortWindowSeconds: 16,
        appointmentSequence: 3,
      }),
      entityTransfer: encodeEntityTransferHankoPayload(ENTITY_REGISTRY_DOMAIN, {
        entityNumber: 42,
        to: TOWER,
        tokenId: 9,
        amount: 123,
        actionNonce: 4,
      }),
      releaseControlShares: encodeReleaseControlSharesHankoPayload(ENTITY_REGISTRY_DOMAIN, {
        entityNumber: 42,
        recipientAddress: DEPOSITORY,
        controlAmount: 100,
        dividendAmount: 200,
        purpose: 'Series A',
        actionNonce: 5,
      }),
      cancelEntityRegistryAction: encodeCancelEntityRegistryActionHankoPayload(
        ENTITY_REGISTRY_DOMAIN,
        {
          entityNumber: 42,
          actionNonce: 6,
          cancelledActionHash: `0x${'77'.repeat(32)}`,
          cancelledActionKind: 0,
        },
      ),
      boardProposal: encodeBoardProposalHankoPayload(ENTITY_REGISTRY_DOMAIN, {
        entityId: LEFT,
        newBoardHash: `0x${'88'.repeat(32)}`,
        authority: 1,
        actionNonce: 7,
      }),
      boardProposalCancel: encodeBoardProposalCancelHankoPayload(ENTITY_REGISTRY_DOMAIN, {
        entityId: LEFT,
        proposedBoardHash: `0x${'88'.repeat(32)}`,
        proposedBy: 3,
        cancelledBy: 2,
        actionNonce: 7,
      }),
    }).toEqual(GOLDEN_PAYLOADS);
  });

  test('pins active Account hashes and the reserved FinalDisputeProof slot', () => {
    expect(createSettlementHashWithNonce(ACCOUNT_STATE, DIFFS, [{
      leftIsDebtor: true,
      tokenId: 12,
      debtIndex: 0,
      createdSeq: 1n,
    }], DOMAIN, 7)).toBe(
      ONCHAIN_HANKO_GOLDEN_HASHES.settlement,
    );
    expect(createDisputeProofHashWithNonce(ACCOUNT_STATE, PROOF_BODY_HASH, DOMAIN, 7, true)).toBe(
      ONCHAIN_HANKO_GOLDEN_HASHES.dispute,
    );
    expect(hashFinalDisputeProofHankoPayload(DOMAIN, ACCOUNT_KEY, 7)).toBe(
      ONCHAIN_HANKO_GOLDEN_HASHES.final,
    );
    expect(hashCooperativeDisputeProofHankoPayload(
      DOMAIN,
      ACCOUNT_KEY,
      7,
      PROOF_BODY_HASH,
      STARTER_ARGUMENTS_HASH,
    )).toBe(ONCHAIN_HANKO_GOLDEN_HASHES.cooperative);
  });

  test('pins Depository batch and watchtower Hanko payloads', () => {
    expect(computeBatchHankoHash(8453n, DEPOSITORY, LEFT, '0x1234abcd', 8n)).toBe(
      ONCHAIN_HANKO_GOLDEN_HASHES.batch,
    );
    expect(computeWatchtowerCounterDisputeAuthorizationHash(
      CHAIN_ID,
      DEPOSITORY,
      TOWER,
      LEFT,
      RIGHT,
      9,
      PROOF_BODY_HASH,
      16,
      3,
    )).toBe(ONCHAIN_HANKO_GOLDEN_HASHES.watchtower);
  });

  test('pins every EntityRegistry Hanko payload', () => {
    expect(hashEntityTransferHankoPayload(ENTITY_REGISTRY_DOMAIN, {
      entityNumber: 42,
      to: TOWER,
      tokenId: 9,
      amount: 123,
      actionNonce: 4,
    })).toBe(ONCHAIN_HANKO_GOLDEN_HASHES.entityTransfer);
    expect(hashReleaseControlSharesHankoPayload(ENTITY_REGISTRY_DOMAIN, {
      entityNumber: 42,
      recipientAddress: DEPOSITORY,
      controlAmount: 100,
      dividendAmount: 200,
      purpose: 'Series A',
      actionNonce: 5,
    })).toBe(ONCHAIN_HANKO_GOLDEN_HASHES.releaseControlShares);
    expect(hashCancelEntityRegistryActionHankoPayload(ENTITY_REGISTRY_DOMAIN, {
      entityNumber: 42,
      actionNonce: 6,
      cancelledActionHash: `0x${'77'.repeat(32)}`,
      cancelledActionKind: 0,
    })).toBe(ONCHAIN_HANKO_GOLDEN_HASHES.cancelEntityRegistryAction);
    expect(hashBoardProposalHankoPayload(ENTITY_REGISTRY_DOMAIN, {
      entityId: LEFT,
      newBoardHash: `0x${'88'.repeat(32)}`,
      authority: 1,
      actionNonce: 7,
    })).toBe(ONCHAIN_HANKO_GOLDEN_HASHES.boardProposal);
    expect(hashBoardProposalCancelHankoPayload(ENTITY_REGISTRY_DOMAIN, {
      entityId: LEFT,
      proposedBoardHash: `0x${'88'.repeat(32)}`,
      proposedBy: 3,
      cancelledBy: 2,
      actionNonce: 7,
    })).toBe(ONCHAIN_HANKO_GOLDEN_HASHES.boardProposalCancel);
  });

  test('pins the exact EntityRegistry action kinds', () => {
    expect(ENTITY_REGISTRY_ACTION_KIND).toEqual(ONCHAIN_HANKO_GOLDEN_ACTION_RECEIPT.kinds);
  });

  test('rejects an empty cancellation target before signing', () => {
    expect(() => encodeCancelEntityRegistryActionHankoPayload(ENTITY_REGISTRY_DOMAIN, {
      entityNumber: 42,
      actionNonce: 6,
      cancelledActionHash: `0x${'00'.repeat(32)}`,
      cancelledActionKind: 0,
    })).toThrow('INVALID_HANKO_CANCELLED_ACTION_HASH');
  });

  test('same Depository address and payload produce different account hashes across chains', () => {
    const otherDomain = { ...DOMAIN, chainId: 1 };
    const forgive = [{ leftIsDebtor: true, tokenId: 12, debtIndex: 0, createdSeq: 1n }];
    expect(createSettlementHashWithNonce(ACCOUNT_STATE, DIFFS, forgive, otherDomain, 7)).not.toBe(
      createSettlementHashWithNonce(ACCOUNT_STATE, DIFFS, forgive, DOMAIN, 7),
    );
    expect(createDisputeProofHashWithNonce(ACCOUNT_STATE, PROOF_BODY_HASH, otherDomain, 7, true)).not.toBe(
      createDisputeProofHashWithNonce(ACCOUNT_STATE, PROOF_BODY_HASH, DOMAIN, 7, true),
    );
    expect(hashEntityTransferHankoPayload(
      { ...ENTITY_REGISTRY_DOMAIN, chainId: 1 },
      { entityNumber: 42, to: TOWER, tokenId: 9, amount: 123, actionNonce: 4 },
    )).not.toBe(hashEntityTransferHankoPayload(
      ENTITY_REGISTRY_DOMAIN,
      { entityNumber: 42, to: TOWER, tokenId: 9, amount: 123, actionNonce: 4 },
    ));
  });

  test('same EntityRegistry action cannot replay across board epochs', () => {
    const authorization = {
      entityNumber: 42,
      to: TOWER,
      tokenId: 9,
      amount: 123,
      actionNonce: 4,
    } as const;
    expect(hashEntityTransferHankoPayload(
      { ...ENTITY_REGISTRY_DOMAIN, boardEpoch: BOARD_EPOCH + 1 },
      authorization,
    )).not.toBe(hashEntityTransferHankoPayload(ENTITY_REGISTRY_DOMAIN, authorization));
  });
});
