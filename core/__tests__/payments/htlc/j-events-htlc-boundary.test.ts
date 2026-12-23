import { expect, test } from 'bun:test';
import { ethers } from 'ethers';

import { collectKnownProofBodyPaymentRevealSecrets } from '../../../entity/dispute-payment-reveals';
import { BATCH_ABI } from '../../../protocol/dispute/proof-body';

test('payment reveals match entity IDs and evaluator addresses case-insensitively', () => {
  const secret = `0x${'44'.repeat(32)}`;
  const hashlock = ethers.keccak256(secret);
  const clauseEvaluator = `0x${'ee'.repeat(20)}`;
  const encodedBatch = ethers.AbiCoder.defaultAbiCoder().encode([ethers.ParamType.from(BATCH_ABI)], [{
    payment: [{
      deltaIndex: 0n, amount: { negative: false, magnitude: 1n }, revealedUntilTimestamp: 999_999n, hash: hashlock,
    }],
    swap: [], pull: [], loans: [],
  }]);
  const found = collectKnownProofBodyPaymentRevealSecrets(
    {
      watchSeed: ethers.ZeroHash, leftResponseSeconds: 10, rightResponseSeconds: 10, offdeltas: [], tokenIds: [1n],
      transformers: [{ transformerAddress: clauseEvaluator, encodedBatch, allowances: [] }],
    },
    key => key === hashlock ? {
      hashlock, secret, inboundEntity: `0x${'ab'.repeat(32)}`, outboundEntity: `0x${'cd'.repeat(32)}`,
      secretAckPending: true, createdTimestamp: 1_000,
    } : undefined,
    `0x${'AB'.repeat(32)}`,
    clauseEvaluator.toUpperCase().replace('0X', '0x'),
    1,
  );
  expect(found).toEqual([secret]);
});
