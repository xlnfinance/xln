import { describe, expect, test } from 'bun:test';
import { Transaction, Wallet } from 'ethers';
import {
  repriceChainStuckWatchtowerTxs,
  repriceStuckWatchtowerTx,
  readMaxWatchtowerFeePerGasWei,
  selectLowestStuckNonceTx,
} from '../../../node/watchtower/fee-replacement';

describe('watchtower EVM fee replacement (node-4-2)', () => {
  test('reprices a stuck pending EVM transaction preserving gasLimit and nonce when base fee rises above its cap', async () => {
    const sent: Array<{ nonce: number; gasLimit: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; data: string; to: string }> = [];
    const wallet = Wallet.createRandom();
    const provider = {
      send: async (method: string, params: unknown[]) => {
        if (method === 'eth_getTransactionReceipt') return null;
        if (method === 'eth_getTransactionByHash') {
          return {
            hash: params[0],
            from: wallet.address,
            to: '0x1111111111111111111111111111111111111111',
            input: '0xabcdef01',
            nonce: '0x5',
            gas: '0x7a120', // 500_000
            type: '0x2',
            maxFeePerGas: '0x2540be400', // 10 gwei
            maxPriorityFeePerGas: '0x3b9aca00', // 1 gwei
            value: '0x0',
          };
        }
        if (method === 'eth_getBlockByNumber') {
          return { baseFeePerGas: '0x4a817c800' }; // 20 gwei (> 10 gwei cap)
        }
        if (method === 'eth_maxPriorityFeePerGas') return '0x77359400'; // 2 gwei
        throw new Error(`unexpected rpc ${method}`);
      },
    };
    const sendReplacement = async (tx: { to: string; data: string; nonce: number; gasLimit: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }) => {
      sent.push(tx);
      return { hash: '0x' + '99'.repeat(32) };
    };

    const result = await repriceStuckWatchtowerTx({
      provider,
      txHash: '0x' + '11'.repeat(32),
      signerAddress: wallet.address,
      isTron: false,
      maxFeePerGasWei: 500_000_000_000n,
      sendReplacement,
      rpcTimeoutMs: 5_000,
    });
    expect(result.status).toBe('replaced');
    if (result.status === 'replaced') expect(result.replacementTxHash).toBe('0x' + '99'.repeat(32));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.nonce).toBe(5);
    expect(sent[0]!.gasLimit).toBe(500_000n);
    expect(sent[0]!.data).toBe('0xabcdef01');
    expect(sent[0]!.maxFeePerGas).toBeGreaterThanOrEqual(22_000_000_000n);
    expect(sent[0]!.maxPriorityFeePerGas).toBeGreaterThan(1_000_000_000n);
  });

  test('does nothing when base fee stays below cap, skips TRON, and respects operator fee cap', async () => {
    let sends = 0;
    const wallet = Wallet.createRandom();
    const baseTx = {
      hash: '0x' + '22'.repeat(32),
      from: wallet.address,
      to: '0x1111111111111111111111111111111111111111',
      input: '0x12345678',
      nonce: '0x2',
      gas: '0x5208',
      type: '0x2',
      maxFeePerGas: '0x773594000', // 32 gwei
      maxPriorityFeePerGas: '0x3b9aca00', // 1 gwei
      value: '0x0',
    };
    const makeProvider = (baseFeeHex: string) => ({
      send: async (method: string) => {
        if (method === 'eth_getTransactionReceipt') return null;
        if (method === 'eth_getTransactionByHash') return baseTx;
        if (method === 'eth_getBlockByNumber') return { baseFeePerGas: baseFeeHex };
        if (method === 'eth_maxPriorityFeePerGas') return '0x3b9aca00';
        throw new Error(`unexpected rpc ${method}`);
      },
    });
    const sendReplacement = async () => {
      sends += 1;
      return { hash: '0x' + '88'.repeat(32) };
    };

    const ok = await repriceStuckWatchtowerTx({
      provider: makeProvider('0x2540be400'), // 10 gwei < 32 gwei cap
      txHash: baseTx.hash,
      signerAddress: wallet.address,
      isTron: false,
      maxFeePerGasWei: 500_000_000_000n,
      sendReplacement,
      rpcTimeoutMs: 5_000,
    });
    expect(ok.status).toBe('adequate');

    const tron = await repriceStuckWatchtowerTx({
      provider: makeProvider('0xba43b7400'), // 50 gwei
      txHash: baseTx.hash,
      signerAddress: wallet.address,
      isTron: true,
      maxFeePerGasWei: 500_000_000_000n,
      sendReplacement,
      rpcTimeoutMs: 5_000,
    });
    expect(tron.status).toBe('skipped_tron');

    const capped = await repriceStuckWatchtowerTx({
      provider: makeProvider('0x174876e800'), // 100 gwei
      txHash: baseTx.hash,
      signerAddress: wallet.address,
      isTron: false,
      maxFeePerGasWei: 40_000_000_000n, // operator cap 40 gwei
      sendReplacement,
      rpcTimeoutMs: 5_000,
    });
    expect(capped.status).toBe('exceeds_cap');
    expect(sends).toBe(0);
    expect(readMaxWatchtowerFeePerGasWei({ XLN_WATCHTOWER_MAX_FEE_PER_GAS_WEI: '42000000000' })).toBe(42_000_000_000n);
  });

  test('reprices lowest stuck nonce first (payment_reveal before counter_dispute_only) and skips superseded/mined nonces', async () => {
    const wallet = Wallet.createRandom();
    const sent: Array<{ nonce: number; maxFeePerGas: bigint; gasLimit: bigint }> = [];
    const minedHashes = new Set<string>();
    const pendingTxs = new Map<string, Record<string, unknown>>([
      ['0x' + '04'.repeat(32), {
        hash: '0x' + '04'.repeat(32), from: wallet.address, to: '0x1111111111111111111111111111111111111111',
        input: '0xaaaa', nonce: '0x4', gas: '0x30d40', type: '0x2', maxFeePerGas: '0x2540be400', maxPriorityFeePerGas: '0x3b9aca00', value: '0x0',
      }],
      ['0x' + '05'.repeat(32), {
        hash: '0x' + '05'.repeat(32), from: wallet.address, to: '0x1111111111111111111111111111111111111111',
        input: '0xbbbb', nonce: '0x5', gas: '0x7a120', type: '0x2', maxFeePerGas: '0x2540be400', maxPriorityFeePerGas: '0x3b9aca00', value: '0x0',
      }],
    ]);
    const recorded: Array<{ oldHash: string; nextHash: string }> = [];
    const provider = {
      send: async (method: string, params: unknown[]) => {
        const hash = String(params[0] ?? '').toLowerCase();
        if (method === 'eth_getTransactionReceipt') return minedHashes.has(hash) ? { blockNumber: '0x10', status: '0x1' } : null;
        if (method === 'eth_getTransactionByHash') return pendingTxs.get(hash) ?? null;
        if (method === 'eth_getBlockByNumber') return { baseFeePerGas: '0x4a817c800' }; // 20 gwei
        if (method === 'eth_maxPriorityFeePerGas') return '0x77359400'; // 2 gwei
        throw new Error(`unexpected rpc ${method}`);
      },
    };
    const dummyAppt = {} as Parameters<typeof repriceChainStuckWatchtowerTxs>[0]['candidates'][0]['appointment'];
    const makeCandidate = (txHash: string, actionKind: 'counter_dispute_only' | 'payment_reveal', createdAt: number) => ({
      appointment: dummyAppt,
      txHash,
      entry: { id: txHash, lookupKey: '0x', runtimeId: '0x', towerMode: 'delayed_last_resort' as const, actionKind, triggerHint: '', appointmentSequence: 1, txHash, status: 'pending' as const, createdAt },
    });
    const candidates = [
      makeCandidate('0x' + '05'.repeat(32), 'counter_dispute_only', 200),
      makeCandidate('0x' + '04'.repeat(32), 'payment_reveal', 100),
    ];
    let counter = 0;
    const replaced = await repriceChainStuckWatchtowerTxs({
      provider,
      signerAddress: wallet.address,
      isTron: false,
      maxFeePerGasWei: 500_000_000_000n,
      rpcTimeoutMs: 5_000,
      candidates,
      recordMined: async () => {},
      recordReplacement: async (cand, replacementTxHash) => {
        recorded.push({ oldHash: cand.txHash, nextHash: replacementTxHash });
        pendingTxs.set(replacementTxHash, {
          ...pendingTxs.get(cand.txHash)!,
          hash: replacementTxHash,
          maxFeePerGas: '0x59682f000', // 24 gwei (> 20 gwei base fee)
          maxPriorityFeePerGas: '0x77359400',
        });
        candidates.push(makeCandidate(replacementTxHash, cand.entry.actionKind, 300 + counter));
      },
      sendReplacement: async tx => {
        counter += 1;
        sent.push({ nonce: tx.nonce, maxFeePerGas: tx.maxFeePerGas, gasLimit: tx.gasLimit });
        const signed = await wallet.signTransaction({ chainId: 1, type: 2, ...tx });
        return { hash: Transaction.from(signed).hash ?? `0x${String(counter).padStart(64, '0')}` };
      },
    });
    expect(replaced).toBe(2);
    expect(sent.map(s => s.nonce)).toEqual([4, 5]);
    expect(sent.map(s => s.gasLimit)).toEqual([200_000n, 500_000n]);

    // Second pass at same base fee: highest fee per nonce is 24 gwei (>= 20 gwei) -> 0 replacements!
    sent.length = 0;
    const secondPass = await repriceChainStuckWatchtowerTxs({
      provider,
      signerAddress: wallet.address,
      isTron: false,
      maxFeePerGasWei: 500_000_000_000n,
      rpcTimeoutMs: 5_000,
      candidates,
      recordMined: async () => {},
      recordReplacement: async () => {},
      sendReplacement: async tx => {
        sent.push({ nonce: tx.nonce, maxFeePerGas: tx.maxFeePerGas, gasLimit: tx.gasLimit });
        return { hash: '0x' + 'ee'.repeat(32) };
      },
    });
    expect(secondPass).toBe(0);
    expect(sent).toHaveLength(0);
    expect(recorded).toHaveLength(2);
  });

  test('selects the lowest stuck nonce across counter_dispute_only and payment_reveal', () => {
    const selected = selectLowestStuckNonceTx([
      { nonce: 9, txHash: '0x09', actionKind: 'counter_dispute_only', createdAt: 300 },
      { nonce: 4, txHash: '0x04a', actionKind: 'payment_reveal', createdAt: 100 },
      { nonce: 4, txHash: '0x04b', actionKind: 'payment_reveal', createdAt: 200 },
      { nonce: 7, txHash: '0x07', actionKind: 'counter_dispute_only', createdAt: 150 },
    ]);
    expect(selected).toEqual({ nonce: 4, txHash: '0x04b', actionKind: 'payment_reveal', createdAt: 200 });
  });
});
