import { expect, test } from 'bun:test';
import { readVerifiedGetProof } from '../../jurisdiction/adapter/rpc/state-anchor/rpc-state-proof';
import { UnfitRpcAnswerError } from '../../protocol/errors/j-adapter-failure';
import { outboundDebit, queuedTokenDebit } from '../../entity/tx/handlers/account/orderbook/same/pass';
import type { AccountReplica, AccountTx } from '../../types/account';

test('readVerifiedGetProof throws UnfitRpcAnswerError for non-object RPC answers on initial and retry calls', async () => {
  const root = `0x${'11'.repeat(32)}`;
  const address = `0x${'22'.repeat(20)}`;
  for (const malformed of [null, undefined, 'bad', 42, []]) {
    await expect(
      readVerifiedGetProof(async () => malformed, root, address, [1n], 10),
    ).rejects.toThrow('STATE_PROOF_RESPONSE_INVALID');
  }

  // First response proves a different state root; retry returns malformed non-object -> UnfitRpcAnswerError.
  let calls = 0;
  await expect(
    readVerifiedGetProof(
      async () => {
        calls += 1;
        return calls === 1 ? { accountProof: ['0x1234'] } : null;
      },
      root,
      address,
      [1n],
      10,
    ),
  ).rejects.toBeInstanceOf(UnfitRpcAnswerError);
  expect(calls).toBe(2);
});

test('outboundDebit and queuedTokenDebit reserve exact rebalance_refund token and amount', () => {
  const tx: AccountTx = {
    type: 'rebalance_refund',
    data: {
      requestId: 'req-1',
      requestTokenId: 1,
      amount: 500n,
      reason: 'timeout',
    },
  };
  expect(outboundDebit(tx)).toEqual({ tokenId: 1, amount: 500n });

  const left = '0x1111111111111111111111111111111111111111111111111111111111111111';
  const right = '0x2222222222222222222222222222222222222222222222222222222222222222';
  const stubAccount = {
    proofHeader: { fromEntity: left, toEntity: right },
    state: { leftEntity: left, rightEntity: right },
  } as AccountReplica;
  expect(queuedTokenDebit(stubAccount, [tx], 1, true)).toBe(500n);
  expect(queuedTokenDebit(stubAccount, [tx], 2, true)).toBe(0n);
});
