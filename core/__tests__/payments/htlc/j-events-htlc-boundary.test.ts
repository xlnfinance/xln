import { describe, expect, test } from 'bun:test';
import { ethers } from 'ethers';

import { decodeDisputeStarterInitialSecrets } from '../../../entity/tx/j-events-htlc';
import { collectKnownDisputeSecretsForHashlocks } from '../../../entity/dispute-arguments';
import { refreshDisputeSecretArguments } from '../../../entity/dispute-secret-arguments';
import { BATCH_ABI } from '../../../protocol/dispute/proof-body';

describe('dynamic dispute transformer arguments', () => {
  test('decodes canonical secret evidence and ignores malformed adversarial bytes', () => {
    const secret = `0x${'42'.repeat(32)}`;
    const transformerArgs = ethers.AbiCoder.defaultAbiCoder().encode(
      ['tuple(tuple(uint256 give, uint256 want)[] swapFills, bytes32[] secrets)'],
      [{ swapFills: [], secrets: [secret] }],
    );
    const starterArgs = ethers.AbiCoder.defaultAbiCoder().encode(
      ['bytes[]'],
      [[transformerArgs]],
    );

    expect(decodeDisputeStarterInitialSecrets(starterArgs)).toEqual([secret]);
    expect(decodeDisputeStarterInitialSecrets('0x1234')).toEqual([]);
    expect(decodeDisputeStarterInitialSecrets('0x')).toEqual([]);
  });

  test('extracts secrets across multiple ClauseEvaluator slots while skipping subcontracts and malformed slots', () => {
    const clauseEvaluator = `0x${'ee'.repeat(20)}`;
    const subcontract = `0x${'dd'.repeat(20)}`;
    const secretSlot2 = `0x${'43'.repeat(32)}`;
    const fakeSubcontractSecret = `0x${'99'.repeat(32)}`;
    const validSlot2Args = ethers.AbiCoder.defaultAbiCoder().encode(
      ['tuple(tuple(uint256 give, uint256 want)[] swapFills, bytes32[] secrets)'],
      [{ swapFills: [], secrets: [secretSlot2] }],
    );
    const subcontractArgs = ethers.AbiCoder.defaultAbiCoder().encode(
      ['tuple(tuple(uint256 give, uint256 want)[] swapFills, bytes32[] secrets)'],
      [{ swapFills: [], secrets: [fakeSubcontractSecret] }],
    );
    const multiArgs = ethers.AbiCoder.defaultAbiCoder().encode(
      ['bytes[]'],
      [['0x', subcontractArgs, '0xdeadbeef', validSlot2Args]],
    );

    const decoded = decodeDisputeStarterInitialSecrets(multiArgs, {
      canonicalClauseEvaluatorAddress: clauseEvaluator,
      transformers: [clauseEvaluator, subcontract, clauseEvaluator, clauseEvaluator],
    });
    expect(decoded).toEqual([secretSlot2]);

    const structDecoded = decodeDisputeStarterInitialSecrets(multiArgs, {
      canonicalClauseEvaluatorAddress: clauseEvaluator,
      transformers: [clauseEvaluator, subcontract, clauseEvaluator, clauseEvaluator].map(transformerAddress => ({
        transformerAddress,
      })),
    });
    expect(structDecoded).toEqual([secretSlot2]);
  });

  test('collectKnownDisputeSecretsForHashlocks matches entity IDs case-insensitively', () => {
    const secret = `0x${'44'.repeat(32)}`;
    const hashlock = ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(['bytes32'], [secret]),
    ).toLowerCase();
    const peerLower = `0x${'ab'.repeat(32)}`;
    const peerUpper = `0x${'AB'.repeat(32)}`;
    const found = collectKnownDisputeSecretsForHashlocks(
      [hashlock],
      key => key === hashlock ? {
        hashlock,
        secret,
        inboundEntity: peerLower,
        outboundEntity: `0x${'cd'.repeat(32)}`,
        secretAckPending: true,
        createdTimestamp: 1_000,
      } : undefined,
      peerUpper,
    );
    expect(found).toEqual([secret]);
  });

  test('refreshDisputeSecretArguments sanitizes oversized output to empty bytes', () => {
    const clauseEvaluator = `0x${'ee'.repeat(20)}`;
    const secret = `0x${'45'.repeat(32)}`;
    const hashlock = ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(['bytes32'], [secret]),
    ).toLowerCase();
    const peer = `0x${'12'.repeat(32)}`;
    const encodedBatch = ethers.AbiCoder.defaultAbiCoder().encode(
      [ethers.ParamType.from(BATCH_ABI)],
      [{
        payment: [{
          deltaIndex: 0n,
          amount: { negative: false, magnitude: 1n },
          revealedUntilTimestamp: 999_999n,
          hash: hashlock,
        }],
        swap: [],
        pull: [],
        loans: [],
      }],
    );
    // Construct existing args > 64 KiB so adding a known secret still exceeds maxDisputeStarterArgumentsBytes.
    const hugeFills = Array.from({ length: 1_100 }, () => ({ give: 1n, want: 1n }));
    const hugeClause = ethers.AbiCoder.defaultAbiCoder().encode(
      ['tuple(tuple(uint256 give, uint256 want)[] swapFills, bytes32[] secrets)'],
      [{ swapFills: hugeFills, secrets: [] }],
    );
    const existing = ethers.AbiCoder.defaultAbiCoder().encode(['bytes[]'], [[hugeClause]]);
    const result = refreshDisputeSecretArguments(
      {
        watchSeed: `0x${'00'.repeat(32)}`,
        leftResponseSeconds: 10,
        rightResponseSeconds: 10,
        offdeltas: [],
        tokenIds: [1n],
        transformers: [{ transformerAddress: clauseEvaluator, encodedBatch }],
      },
      existing,
      key => key === hashlock ? {
        hashlock,
        secret,
        inboundEntity: peer,
        outboundEntity: `0x${'34'.repeat(32)}`,
        secretAckPending: true,
        createdTimestamp: 1_000,
      } : undefined,
      peer,
      clauseEvaluator,
    );
    expect(result).toBe('0x');
  });
});
