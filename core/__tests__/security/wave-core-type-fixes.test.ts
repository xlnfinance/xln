import { expect, test } from 'bun:test';
import { readVerifiedGetProof } from '../../jurisdiction/adapter/rpc/state-anchor/rpc-state-proof';
import { UnfitRpcAnswerError } from '../../protocol/errors/j-adapter-failure';
import { outboundDebit } from '../../entity/tx/handlers/account/orderbook/same/pass';
import type { AccountTx } from '../../types/account';

test('readVerifiedGetProof throws UnfitRpcAnswerError for non-object RPC answers', async () => {
  const root = `0x${'11'.repeat(32)}`;
  const address = `0x${'22'.repeat(20)}`;
  for (const malformed of [null, undefined, 'bad', 42, []]) {
    await expect(
      readVerifiedGetProof(async () => malformed, root, address, [1n], 10),
    ).rejects.toBeInstanceOf(UnfitRpcAnswerError);
  }
});

test('outboundDebit treats rebalance_refund conservatively as all tokens', () => {
  const tx: AccountTx = {
    type: 'rebalance_refund',
    data: {
      requestId: 'req-1',
      requestTokenId: 1,
      amount: 500n,
      reason: 'timeout',
    },
  };
  expect(outboundDebit(tx)).toBe('all');
});
