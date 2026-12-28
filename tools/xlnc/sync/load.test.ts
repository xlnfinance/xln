import { describe, expect, test } from 'bun:test';
import { getCreateAddress, toBeHex } from 'ethers';
import { loadContractAddress, rpcWithFailover, sendSignedTransaction } from './load';

test('load starts only after all eight CREATEs and the binding, with no pending transactions', () => {
  const deployer = toBeHex(1, 20);
  expect(loadContractAddress(deployer, 9, 9)).toBe(getCreateAddress({ from: deployer, nonce: 9 }));
  for (const [latest, pending] of [[8, 8], [8, 9], [9, 10], [10, 10]] as const) {
    expect(() => loadContractAddress(deployer, latest, pending)).toThrow('XLNC_LOAD_FRESH_STACK_REQUIRED');
  }
});

describe('xlnc load RPC failover and safe send retry', () => {
  test('stays pinned on the healthy validator port across calls and rotates only on transient failure', async () => {
    const seen: number[] = [];
    const ports = [19451, 19452, 19453];
    const refused = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });

    for (let i = 0; i < 3; i += 1) {
      const value = await rpcWithFailover('eth_blockNumber', [], {
        ports,
        call: async port => {
          seen.push(port);
          return '0x1';
        },
        sleep: async () => {},
      });
      expect(value).toBe('0x1');
    }
    expect(seen).toEqual([19451, 19451, 19451]);

    const failoverSeen: number[] = [];
    let retried = 0;
    const recovered = await rpcWithFailover('eth_blockNumber', [], {
      ports,
      call: async port => {
        failoverSeen.push(port);
        if (port === 19451) throw refused();
        return '0x2';
      },
      onRetry: () => {
        retried += 1;
      },
      sleep: async () => {},
    });
    expect(recovered).toBe('0x2');
    expect(retried).toBe(1);
    expect(failoverSeen).toEqual([19451, 19452]);
  });

  test('sendSignedTransaction accepts already-known and nonce-too-low only when receipt confirms the exact hash', async () => {
    const hash = `0x${'ab'.repeat(32)}`;
    const otherHash = `0x${'cd'.repeat(32)}`;

    for (const message of ['already known', 'known transaction: abc', 'nonce too low']) {
      let receiptCalls = 0;
      const mined = await sendSignedTransaction(
        hash,
        async () => {
          throw new Error(message);
        },
        async txHash => {
          receiptCalls += 1;
          expect(txHash).toBe(hash);
          return { transactionHash: hash, status: '0x1' };
        },
      );
      expect(receiptCalls).toBe(1);
      expect(mined['transactionHash']).toBe(hash);
    }

    // Wrong hash mined for the nonce must still fail loudly.
    await expect(
      sendSignedTransaction(
        hash,
        async () => {
          throw new Error('nonce too low');
        },
        async () => ({ transactionHash: otherHash, status: '0x1' }),
      ),
    ).rejects.toThrow('LOAD_FAILED_TX');

    // Retried broadcast failure falls through to receipt(hash).
    const retriedMined = await sendSignedTransaction(
      hash,
      async onRetry => {
        onRetry();
        throw new Error('connect ETIMEDOUT');
      },
      async () => ({ transactionHash: hash, status: '0x1' }),
    );
    expect(retriedMined['transactionHash']).toBe(hash);

    // Non-retried fatal error never checks receipt.
    let fatalReceiptCalls = 0;
    await expect(
      sendSignedTransaction(
        hash,
        async () => {
          throw new Error('XLNC_RPC_eth_sendRawTransaction_19451');
        },
        async () => {
          fatalReceiptCalls += 1;
          return { transactionHash: hash, status: '0x1' };
        },
      ),
    ).rejects.toThrow('XLNC_RPC_eth_sendRawTransaction_19451');
    expect(fatalReceiptCalls).toBe(0);

    // Wrong tx hash returned on first attempt fails loudly.
    await expect(
      sendSignedTransaction(
        hash,
        async () => otherHash,
        async () => ({ transactionHash: hash, status: '0x1' }),
      ),
    ).rejects.toThrow('LOAD_WRONG_TX_HASH');
  });
});
