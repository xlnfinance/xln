import { describe, expect, test } from 'bun:test';
import { ethers } from 'ethers';

import { decodeDisputeStarterInitialSecrets } from '../../../entity/tx/j-events-htlc';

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
});
