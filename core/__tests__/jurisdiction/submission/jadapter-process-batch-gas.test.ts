import { describe, expect, test } from 'bun:test';

import { transactionGasCap } from '../../../jurisdiction/adapter/chain-ids';
import { createEmptyBatch } from '../../../jurisdiction/machine/batch';
import {
  PROCESS_BATCH_TRANSFORMER_GAS_LIMIT,
  resolveProcessBatchGasLimit,
} from '../../../jurisdiction/adapter/rpc-public';

const rpc = { mode: 'rpc', chainId: 1 } as const;
const tron = { mode: 'tron', chainId: 728126428 } as const;
const ZERO_BYTES32 = `0x${'00'.repeat(32)}`;
const finalization = (withTransformer = true) => ({
  counterentity: ZERO_BYTES32,
  initialNonce: 1,
  finalNonce: 1,
  initialProofbodyHash: ZERO_BYTES32,
  finalProofbody: {
    watchSeed: ZERO_BYTES32,
    offdeltas: [],
    tokenIds: [],
    transformers: withTransformer
      ? [{
        transformerAddress: '0x0000000000000000000000000000000000000001',
        encodedBatch: '0x',
        allowances: [],
      }]
      : [],
  },
  starterArguments: '0x',
  otherArguments: '0x',
  sig: '0x',
  startedByLeft: true,
  cooperative: false,
});

describe('processBatch transformer gas limit', () => {
  test('rejects the estimator cheap-success no-op path for dispute finalization', () => {
    expect(PROCESS_BATCH_TRANSFORMER_GAS_LIMIT).toBe(5_000_000n);
    const batch = createEmptyBatch();
    batch.disputeFinalizations.push(finalization());
    expect(resolveProcessBatchGasLimit(267_000n, batch, rpc))
      .toBe(PROCESS_BATCH_TRANSFORMER_GAS_LIMIT);
    expect(resolveProcessBatchGasLimit(PROCESS_BATCH_TRANSFORMER_GAS_LIMIT - 1n, batch, rpc))
      .toBe(PROCESS_BATCH_TRANSFORMER_GAS_LIMIT);
  });

  // Hostile starter evidence raised the measured finalization above the 5M
  // admission budget; refusing to send it left the Account locked.
  test('submits a finalization whose estimate exceeds the admission budget', () => {
    const batch = createEmptyBatch();
    batch.disputeFinalizations.push(finalization());
    expect(resolveProcessBatchGasLimit(8_600_000n, batch, rpc)).toBe(8_600_000n);
    expect(resolveProcessBatchGasLimit(8_600_000n, batch, tron)).toBe(8_600_000n);
    expect(resolveProcessBatchGasLimit(20_000_000n, batch, rpc)).toBe(1n << 24n);
  });

  test('does not over-reserve gas when no finalization executes transformers', () => {
    const batch = createEmptyBatch();
    batch.disputeFinalizations.push(finalization(false));
    expect(resolveProcessBatchGasLimit(267_000n, batch, rpc)).toBe(267_000n);
  });

  test('a plain dispute is limited only by the network transaction cap', () => {
    const batch = createEmptyBatch();
    batch.disputeFinalizations.push(finalization(false));
    expect(resolveProcessBatchGasLimit(5_000_001n, batch, rpc)).toBe(5_000_001n);
    expect(resolveProcessBatchGasLimit(20_000_000n, batch, rpc)).toBe(1n << 24n);
  });

  test('the cap is the chain\'s own: Tempo admits 30M, an XLNC block holds 6M', () => {
    const batch = createEmptyBatch();
    batch.disputeFinalizations.push(finalization(false));
    const tempo = { mode: 'rpc', chainId: 42431 } as const;
    expect(resolveProcessBatchGasLimit(20_000_000n, batch, tempo)).toBe(20_000_000n);
    expect(resolveProcessBatchGasLimit(31_000_000n, batch, tempo)).toBe(30_000_000n);
    expect(resolveProcessBatchGasLimit(7_000_000n, batch, { mode: 'rpc', chainId: 391337 })).toBe(6_000_000n);
    // An unlisted chain is held to the same cap a deployment gets there.
    expect(resolveProcessBatchGasLimit(20_000_000n, batch, { mode: 'rpc', chainId: 31337 })).toBe(transactionGasCap(31337));
  });

  test('rejects multiple transformer finalizations that cannot fit the tx gas cap', () => {
    const batch = createEmptyBatch();
    batch.disputeFinalizations.push(finalization(), finalization());
    expect(() => resolveProcessBatchGasLimit(1n, batch, rpc)).toThrow(
      'J_TRANSFORMER_FINALIZATION_BATCH_LIMIT',
    );
  });

  test('one production finalization remains below the EIP-7825 transaction cap', () => {
    const batch = createEmptyBatch();
    batch.disputeFinalizations.push(finalization());
    expect(resolveProcessBatchGasLimit(1n, batch, rpc)).toBeLessThan(1n << 24n);
  });

  test('the public resolver counts transformer clauses across RPC and Tron', () => {
    const batch = createEmptyBatch();
    batch.disputeFinalizations.push(finalization());
    expect(resolveProcessBatchGasLimit(267_000n, batch, rpc))
      .toBe(PROCESS_BATCH_TRANSFORMER_GAS_LIMIT);
    expect(resolveProcessBatchGasLimit(267_000n, batch, tron))
      .toBe(PROCESS_BATCH_TRANSFORMER_GAS_LIMIT);
    batch.disputeFinalizations.push(finalization());
    expect(() => resolveProcessBatchGasLimit(267_000n, batch, rpc)).toThrow(
      'J_TRANSFORMER_FINALIZATION_BATCH_LIMIT',
    );
  });

  test('every reachable RPC processBatch path uses the canonical resolver', async () => {
    const writeMethods = await Bun.file(
      new URL('../../../jurisdiction/adapter/rpc/write/rpc-write-methods.ts', import.meta.url),
    ).text();
    const submission = await Bun.file(
      new URL('../../../jurisdiction/adapter/rpc/write/rpc-submission.ts', import.meta.url),
    ).text();
    expect(writeMethods.match(/resolveProcessBatchGasLimit/g)).toHaveLength(3);
    expect(submission.match(/resolveProcessBatchGasLimit/g)).toHaveLength(2);
  });
});
