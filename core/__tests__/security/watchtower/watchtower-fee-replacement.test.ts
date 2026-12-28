import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { Transaction, Wallet, ZeroHash, keccak256, toUtf8Bytes } from 'ethers';
import {
  repriceChainStuckWatchtowerTxs,
  readMaxWatchtowerFeePerGasWei,
} from '../../../node/watchtower/fee-replacement';
import { runWatchtowerSweep } from '../../../node/watchtower/action';
import { createWatchtowerStore } from '../../../node/watchtower/store';
import { buildTowerAppointmentOwnerMessage, encryptTowerPayloadForWatchSeed } from '../../../node/storage/recovery/bundle/crypto';

const makeCandidate = (
  txHash: string,
  actionKind: 'counter_dispute_only' | 'payment_reveal',
  createdAt: number,
  appointmentSequence = 1,
  triggerHint = 'hint-1',
) => ({
  appointment: {} as Parameters<typeof repriceChainStuckWatchtowerTxs>[0]['candidates'][0]['appointment'],
  txHash,
  entry: {
    id: txHash,
    lookupKey: '0x' + 'aa'.repeat(32),
    runtimeId: '0x' + 'bb'.repeat(20),
    towerMode: 'delayed_last_resort' as const,
    actionKind,
    triggerHint,
    appointmentSequence,
    txHash,
    status: 'pending' as const,
    createdAt,
  },
});

describe('watchtower EVM fee replacement (node-4-2)', () => {
  test('reprices stuck tx when baseFee rises above cap, equals cap (zero effective tip), or tip is underpriced, preserving nonce/gasLimit with 2x baseFee headroom', async () => {
    const wallet = Wallet.createRandom();
    const cases = [
      { label: 'baseFee > maxFee', baseFee: 20_000_000_000n, marketTip: 2_000_000_000n, maxFee: 10_000_000_000n, tip: 1_000_000_000n },
      { label: 'baseFee == maxFee (effective tip 0)', baseFee: 10_000_000_000n, marketTip: 2_000_000_000n, maxFee: 10_000_000_000n, tip: 2_000_000_000n },
      { label: 'underpriced initial tip', baseFee: 10_000_000_000n, marketTip: 5_000_000_000n, maxFee: 25_000_000_000n, tip: 100_000_000n },
    ];
    for (const item of cases) {
      const sent: Array<{ nonce: number; gasLimit: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; data: string }> = [];
      const hash = '0x' + '11'.repeat(32);
      const provider = {
        send: async (method: string) => {
          if (method === 'eth_getTransactionReceipt') return null;
          if (method === 'eth_getTransactionByHash') {
            return {
              hash, from: wallet.address, to: '0x1111111111111111111111111111111111111111',
              input: '0xabcdef01', nonce: '0x5', gas: '0x7a120', type: '0x2',
              maxFeePerGas: `0x${item.maxFee.toString(16)}`,
              maxPriorityFeePerGas: `0x${item.tip.toString(16)}`,
              value: '0x0',
            };
          }
          if (method === 'eth_getBlockByNumber') return { baseFeePerGas: `0x${item.baseFee.toString(16)}` };
          if (method === 'eth_maxPriorityFeePerGas') return `0x${item.marketTip.toString(16)}`;
          throw new Error(`unexpected rpc ${method}`);
        },
      };
      const replaced = await repriceChainStuckWatchtowerTxs({
        provider,
        signerAddress: wallet.address,
        isTron: false,
        maxFeePerGasWei: 500_000_000_000n,
        rpcTimeoutMs: 5_000,
        candidates: [makeCandidate(hash, 'counter_dispute_only', 100)],
        recordMined: async () => {},
        recordReplacement: async () => {},
        sendReplacement: async tx => { sent.push(tx); return { hash: '0x' + '99'.repeat(32) }; },
      });
      expect(replaced, item.label).toBe(1);
      expect(sent[0]!.nonce, item.label).toBe(5);
      expect(sent[0]!.gasLimit, item.label).toBe(500_000n);
      expect(sent[0]!.data, item.label).toBe('0xabcdef01');
      expect(sent[0]!.maxFeePerGas, item.label).toBeGreaterThanOrEqual(item.baseFee * 2n + item.marketTip);
      expect(sent[0]!.maxPriorityFeePerGas, item.label).toBeGreaterThanOrEqual(item.marketTip);
    }
  });

  test('skips adequate txs, TRON, already-mined blockNumber, clamps to cap when minViable fits, and skips when minViable exceeds cap', async () => {
    const wallet = Wallet.createRandom();
    const sent: Array<{ maxFeePerGas: bigint }> = [];
    const hash = '0x' + '22'.repeat(32);
    const makeProvider = (baseFee: bigint, extra?: Record<string, unknown>) => ({
      send: async (method: string) => {
        if (method === 'eth_getTransactionReceipt') return null;
        if (method === 'eth_getTransactionByHash') {
          return {
            hash, from: wallet.address, to: '0x1111111111111111111111111111111111111111',
            input: '0x12345678', nonce: '0x2', gas: '0x5208', type: '0x2',
            maxFeePerGas: '0x773594000', // 32 gwei
            maxPriorityFeePerGas: '0x3b9aca00', // 1 gwei
            value: '0x0',
            ...extra,
          };
        }
        if (method === 'eth_getBlockByNumber') return { baseFeePerGas: `0x${baseFee.toString(16)}` };
        if (method === 'eth_maxPriorityFeePerGas') return '0x3b9aca00'; // 1 gwei
        throw new Error(`unexpected rpc ${method}`);
      },
    });
    const runOne = (provider: ReturnType<typeof makeProvider>, isTron: boolean, cap: bigint) =>
      repriceChainStuckWatchtowerTxs({
        provider, signerAddress: wallet.address, isTron, maxFeePerGasWei: cap, rpcTimeoutMs: 5_000,
        candidates: [makeCandidate(hash, 'counter_dispute_only', 100)],
        recordMined: async () => {}, recordReplacement: async () => {},
        sendReplacement: async tx => { sent.push({ maxFeePerGas: tx.maxFeePerGas }); return { hash: '0x' + '88'.repeat(32) }; },
      });

    expect(await runOne(makeProvider(10_000_000_000n), false, 500_000_000_000n)).toBe(0); // adequate
    expect(await runOne(makeProvider(50_000_000_000n), true, 500_000_000_000n)).toBe(0); // TRON
    expect(await runOne(makeProvider(50_000_000_000n, { blockNumber: '0x10' }), false, 500_000_000_000n)).toBe(0); // mined
    expect(await runOne(makeProvider(100_000_000_000n), false, 40_000_000_000n)).toBe(0); // minViable > cap
    // 2x baseFee (80 + 1 = 81 gwei) > cap (45 gwei), but minViable (41 gwei) <= cap -> clamps to 45 gwei!
    expect(await runOne(makeProvider(40_000_000_000n), false, 45_000_000_000n)).toBe(1);
    expect(sent).toEqual([{ maxFeePerGas: 45_000_000_000n }]);
    expect(readMaxWatchtowerFeePerGasWei({ XLN_WATCHTOWER_MAX_FEE_PER_GAS_WEI: '42000000000' })).toBe(42_000_000_000n);
  });

  test('reprices lowest stuck nonce first, isolates per-candidate failures, and skips adequate second pass', async () => {
    const wallet = Wallet.createRandom();
    const sent: Array<{ nonce: number; maxFeePerGas: bigint; gasLimit: bigint }> = [];
    const errors: string[] = [];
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
    const badHash = '0x' + '03'.repeat(32);
    const provider = {
      send: async (method: string, params: unknown[]) => {
        const hash = String(params[0] ?? '').toLowerCase();
        if (method === 'eth_getTransactionReceipt') {
          if (hash === badHash) throw new Error('RPC_FLAKY');
          return null;
        }
        if (method === 'eth_getTransactionByHash') return pendingTxs.get(hash) ?? null;
        if (method === 'eth_getBlockByNumber') return { baseFeePerGas: '0x4a817c800' }; // 20 gwei
        if (method === 'eth_maxPriorityFeePerGas') return '0x77359400'; // 2 gwei
        throw new Error(`unexpected rpc ${method}`);
      },
    };
    const candidates = [
      makeCandidate(badHash, 'counter_dispute_only', 50),
      makeCandidate('0x' + '05'.repeat(32), 'counter_dispute_only', 200),
      makeCandidate('0x' + '04'.repeat(32), 'payment_reveal', 100),
    ];
    let counter = 0;
    const replaced = await repriceChainStuckWatchtowerTxs({
      provider, signerAddress: wallet.address, isTron: false,
      maxFeePerGasWei: 500_000_000_000n, rpcTimeoutMs: 5_000, candidates,
      onCandidateError: target => { errors.push(target); },
      recordMined: async () => {},
      recordReplacement: async (cand, replacementTxHash) => {
        pendingTxs.set(replacementTxHash, {
          ...pendingTxs.get(cand.txHash)!,
          hash: replacementTxHash,
          maxFeePerGas: '0x9c8611400', // 42 gwei (2x baseFee + tip)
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
    expect(errors).toEqual([badHash]);
    expect(replaced).toBe(2);
    expect(sent.map(s => s.nonce)).toEqual([4, 5]);
    expect(sent.map(s => s.gasLimit)).toEqual([200_000n, 500_000n]);
    // Per-nonce send failure isolates cleanly: nonce 4 throws, nonce 5 still gets replaced.
    sent.length = 0;
    errors.length = 0;
    const partial = await repriceChainStuckWatchtowerTxs({
      provider, signerAddress: wallet.address, isTron: false,
      maxFeePerGasWei: 500_000_000_000n, rpcTimeoutMs: 5_000,
      candidates: [
        makeCandidate('0x' + '04'.repeat(32), 'payment_reveal', 100),
        makeCandidate('0x' + '05'.repeat(32), 'counter_dispute_only', 200),
      ],
      onCandidateError: target => { errors.push(target); },
      recordMined: async () => {},
      recordReplacement: async () => {},
      sendReplacement: async tx => {
        if (tx.nonce === 4) throw new Error('replacement transaction underpriced');
        sent.push({ nonce: tx.nonce, maxFeePerGas: tx.maxFeePerGas, gasLimit: tx.gasLimit });
        return { hash: '0x' + 'ee'.repeat(32) };
      },
    });
    expect(errors).toEqual(['nonce:4']);
    expect(partial).toBe(1);
    expect(sent.map(s => s.nonce)).toEqual([5]);
  });

  test('runWatchtowerSweep runs urgent answers before repricing, handles closed disputes, orders nonces across Depositories, preserves receipt sequence, and retires superseded hashes', async () => {
    const towerWallet = Wallet.createRandom();
    const store = createWatchtowerStore({
      dbPath: join(process.cwd(), '.tmp-tests', `tower-sweep-reprice-${Date.now()}`),
      towerPrivateKey: towerWallet.privateKey,
    });
    try {
      const rpcUrl = 'http://127.0.0.1:8545';
      const depA = '0x1111111111111111111111111111111111111111';
      const depB = '0x2222222222222222222222222222222222222222';
      const makeAppt = async (label: string, depositoryAddress: string, sequence: number, owner = Wallet.createRandom()) => {
        const lookupKey = keccak256(toUtf8Bytes(label));
        const bundle = {
          version: 1 as const, runtimeId: owner.address.toLowerCase(), lookupKey, height: 1,
          createdAt: Date.now(), bundleHash: keccak256(toUtf8Bytes(`b:${label}`)), iv: '0x1234', ciphertext: '0xabcd',
        };
        const lastResortPayload = {
          triggerHint: `hint:${label}:seq${sequence}`,
          encryptedRemedy: await encryptTowerPayloadForWatchSeed({ ok: true }, `0x${'11'.repeat(32)}`),
          watch: {
            rpcUrl, chainId: 31337, depositoryAddress,
            watchedEntityId: keccak256(toUtf8Bytes(`w:${label}`)),
            counterentity: keccak256(toUtf8Bytes(`c:${label}`)),
          },
          actionKind: 'counter_dispute_only' as const,
          appointmentSequence: sequence,
          proofNonce: 1,
          proofBodyHash: `0x${'44'.repeat(32)}`,
          responseMode: 'last_resort' as const,
          lastResortWindowSeconds: 10,
        };
        const signedAt = Date.now();
        const msg = buildTowerAppointmentOwnerMessage(owner.address.toLowerCase(), 'delayed_last_resort', lookupKey, 0, bundle, signedAt, lastResortPayload, undefined);
        const appt = {
          type: 'tower_appointment' as const, version: 1 as const, towerMode: 'delayed_last_resort' as const,
          lookupKey, slot: 0, replaces: ZeroHash, bundle, lastResortPayload,
          ownerProof: { runtimeId: owner.address.toLowerCase(), signedAt, signature: await owner.signMessage(msg) },
        };
        await store.upsertAppointment(appt);
        return appt;
      };

      // Appt A updated seq 1 -> 2 while txOldA (nonce 3, seq 1) is stuck on Depository A.
      // Appt B on Depository B has txOldB (nonce 2) stuck even though both disputes are closed (disputeHash == 0).
      const ownerA = Wallet.createRandom();
      const apptA1 = await makeAppt('appt-a', depA, 1, ownerA);
      await makeAppt('appt-a', depA, 2, ownerA);
      const apptB = await makeAppt('appt-b', depB, 1);
      const txOldA = '0x' + 'aa'.repeat(32);
      const txOldB = '0x' + 'bb'.repeat(32);
      await store.appendActionReceipt({
        id: txOldA, lookupKey: apptA1.lookupKey, runtimeId: apptA1.bundle.runtimeId, towerMode: 'delayed_last_resort',
        triggerHint: 'hint:appt-a:seq1', appointmentSequence: 1, actionKind: 'counter_dispute_only',
        status: 'pending', createdAt: 100, txHash: txOldA, blockNumber: 0, payloadDigest: 'digest-a1',
      });
      await store.appendActionReceipt({
        id: txOldB, lookupKey: apptB.lookupKey, runtimeId: apptB.bundle.runtimeId, towerMode: 'delayed_last_resort',
        triggerHint: 'hint:appt-b:seq1', appointmentSequence: 1, actionKind: 'payment_reveal',
        status: 'pending', createdAt: 200, txHash: txOldB, blockNumber: 0, payloadDigest: 'digest-b1',
      });

      const callOrder: string[] = [];
      const probedHashes: string[] = [];
      const replacedHashes = new Map<number, string>();
      const txMap = new Map<string, Record<string, unknown>>([
        [txOldA, { hash: txOldA, from: towerWallet.address, to: depA, input: '0x1111', nonce: '0x3', gas: '0x30d40', type: '0x2', maxFeePerGas: '0x2540be400', maxPriorityFeePerGas: '0x3b9aca00', value: '0x0' }],
        [txOldB, { hash: txOldB, from: towerWallet.address, to: depB, input: '0x2222', nonce: '0x2', gas: '0x30d40', type: '0x2', maxFeePerGas: '0x2540be400', maxPriorityFeePerGas: '0x3b9aca00', value: '0x0' }],
      ]);
      const provider = {
        getBlockNumber: async () => 10,
        send: async (method: string, params: unknown[]) => {
          if (method === 'eth_getBlockByNumber') { callOrder.push('reprice:baseFee'); return { baseFeePerGas: '0x4a817c800' }; }
          if (method === 'eth_maxPriorityFeePerGas') return '0x77359400';
          if (method === 'eth_getTransactionReceipt') { probedHashes.push(String(params[0]).toLowerCase()); return null; }
          if (method === 'eth_getTransactionByHash') return txMap.get(String(params[0]).toLowerCase()) ?? null;
          if (method === 'eth_sendRawTransaction') {
            const parsed = Transaction.from(String(params[0]));
            callOrder.push(`reprice:send:nonce:${parsed.nonce}`);
            const h = parsed.hash!;
            replacedHashes.set(parsed.nonce, h.toLowerCase());
            txMap.set(h.toLowerCase(), {
              hash: h, from: towerWallet.address, to: parsed.to, input: parsed.data,
              nonce: `0x${parsed.nonce.toString(16)}`, gas: `0x${parsed.gasLimit.toString(16)}`, type: '0x2',
              maxFeePerGas: `0x${parsed.maxFeePerGas!.toString(16)}`, maxPriorityFeePerGas: `0x${parsed.maxPriorityFeePerGas!.toString(16)}`, value: '0x0',
            });
            return h;
          }
          throw new Error(`unexpected ${method}`);
        },
      };
      const contractFactory = async (watch: { depositoryAddress: string }) => ({
        _accounts: async () => {
          callOrder.push(`account:${watch.depositoryAddress.toLowerCase()}`);
          return { disputeHash: ZeroHash };
        },
      });

      await runWatchtowerSweep(store, {
        towerPrivateKey: towerWallet.privateKey,
        allowedRpcUrls: [rpcUrl],
        allowedDepositories: {},
        requireDepositoryAllowlist: false,
        providerFactory: () => provider,
        contractFactory: contractFactory as unknown as NonNullable<Parameters<typeof runWatchtowerSweep>[1]>['contractFactory'],
      });

      // Both urgent _accounts reads completed BEFORE baseFee / repricing started,
      // and Depository B (nonce 2) was repriced BEFORE Depository A (nonce 3).
      const firstRepriceIdx = callOrder.indexOf('reprice:baseFee');
      expect(firstRepriceIdx).toBe(2);
      expect(callOrder.slice(0, firstRepriceIdx).sort()).toEqual([`account:${depA}`, `account:${depB}`].sort());
      expect(callOrder.filter(step => step.startsWith('reprice:send:'))).toEqual(['reprice:send:nonce:2', 'reprice:send:nonce:3']);

      // Replacement for apptA keeps sequence=1 and triggerHint='hint:appt-a:seq1', while txOldA is marked skipped.
      const receiptsA = await store.listActionReceipts(apptA1.lookupKey);
      const oldA = receiptsA.find(r => r.txHash?.toLowerCase() === txOldA);
      const newA = receiptsA.find(r => r.txHash?.toLowerCase() === replacedHashes.get(3));
      expect(oldA).toMatchObject({ status: 'skipped', error: 'WATCHTOWER_TX_REPLACED', appointmentSequence: 1, triggerHint: 'hint:appt-a:seq1' });
      expect(newA).toMatchObject({ status: 'pending', appointmentSequence: 1, triggerHint: 'hint:appt-a:seq1' });

      // Second sweep must NOT probe superseded txOldA / txOldB hashes.
      probedHashes.length = 0;
      await runWatchtowerSweep(store, {
        towerPrivateKey: towerWallet.privateKey,
        allowedRpcUrls: [rpcUrl],
        allowedDepositories: {},
        requireDepositoryAllowlist: false,
        providerFactory: () => provider,
        contractFactory: contractFactory as unknown as NonNullable<Parameters<typeof runWatchtowerSweep>[1]>['contractFactory'],
      });
      expect(probedHashes).not.toContain(txOldA);
      expect(probedHashes).not.toContain(txOldB);
    } finally {
      await store.close();
    }
  });
});
