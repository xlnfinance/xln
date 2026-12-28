import { describe, expect, test, beforeAll } from 'bun:test';
import { AbiCoder } from 'ethers';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileCustomContract } from '../../runtime/clause-lab/compiler';
import { compileClauseInWorker, handleCustomContractsApi } from '../../node/api/server/clause-lab';
import { CUSTOM_CONTRACT_TEMPLATES } from '../../runtime/clause-lab/templates';
import { simulateCustomContract } from '../../runtime/clause-lab/simulation';
import { encodeClauseFields } from '../../protocol/dispute/clause-abi';
import type { CompiledClause } from '../../runtime/clause-lab/types';

const coder = AbiCoder.defaultAbiCoder();
const entity = (byte: string) => `0x${byte.repeat(64)}`;
let conditional: CompiledClause;
beforeAll(async () => {
  const first = CUSTOM_CONTRACT_TEMPLATES[0];
  conditional = await compileCustomContract(first.source, first.contractName);
});
const simulate = (artifact: CompiledClause, params: unknown[], args: string, payerIsLeft = true) =>
  simulateCustomContract({ artifact, encodedBatch: encodeClauseFields(artifact.schemas.params, params),
    tokenIds: [7, 99], deltas: [1n << 300n, 0n], leftArguments: payerIsLeft ? '0x' : args,
    rightArguments: payerIsLeft ? args : '0x', timestamp: 100, leftEntity: entity('1'), rightEntity: entity('2'),
    chainId: 31337, depositoryAddress: `0x${'1'.repeat(40)}`, transformerAddress: `0x${'2'.repeat(40)}` });

describe('wallet-authored Solidity compilation and Int768 execution', () => {
  test('conditional payment follows beneficiary arguments and stable token IDs', async () => {
    expect((await simulate(conditional, [7, 100, true], coder.encode(['bool'], [true]))).deltas).toEqual([(1n << 300n) - 100n, 0n]);
    expect((await simulate(conditional, [7, 100, true], coder.encode(['bool'], [false]))).deltas[0]).toBe(1n << 300n);
    expect((await simulate(conditional, [99, 100, false], coder.encode(['bool'], [true]), false)).deltas[1]).toBe(100n);
  });
  test('treats malformed beneficiary arguments as no-op and fails on unknown token or short return', async () => {
    expect((await simulate(conditional, [7, 100, true], '0x01')).deltas[0]).toBe(1n << 300n);
    expect((await simulate(conditional, [7, 100, true], coder.encode(['uint256'], [2]))).deltas[0]).toBe(1n << 300n);
    await expect(simulate(conditional, [55, 100, true], coder.encode(['bool'], [true]))).rejects.toThrow('CLAUSE_EXECUTION_FAILED');
    await expect(simulate({ ...conditional, runtimeBytecode: '0x60206000f3' }, [7, 100, true], '0x')).rejects.toThrow('CLAUSE_RETURN_SIZE_INVALID');
  });
  test('constructor and storage are rejected before artifact admission', async () => {
    const template = CUSTOM_CONTRACT_TEMPLATES[0];
    await expect(compileCustomContract(template.source.replace('contract ConditionalPayment {', 'contract ConditionalPayment { constructor() {}'), template.contractName)).rejects.toThrow('CLAUSE_CONSTRUCTOR_NOT_SUPPORTED');
    await expect(compileCustomContract(template.source.replace('contract ConditionalPayment {', 'contract ConditionalPayment { uint256 stored;'), template.contractName)).rejects.toThrow('CLAUSE_STATE_VARIABLE_NOT_SUPPORTED');
  });
  test('clause-lab API compiles in a Worker without blocking the event loop and recovers after timeout (node-1-1)', async () => {
    const template = CUSTOM_CONTRACT_TEMPLATES[0];
    let timerFiredBeforeFinish = false;
    const timer = setTimeout(() => { timerFiredBeforeFinish = true; }, 10);
    const req = new Request('http://127.0.0.1:8080/api/clause-lab/compile', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:8080' },
      body: JSON.stringify({ source: template.source, contractName: template.contractName }),
    });
    const res = await handleCustomContractsApi(req, '/api/clause-lab/compile', null);
    clearTimeout(timer);
    expect(res?.status).toBe(200);
    expect(timerFiredBeforeFinish).toBe(true);

    // Timed-out worker fails cleanly with CLAUSE_COMPILE_TIMEOUT and releases compilerBusy.
    const dir = mkdtempSync(join(tmpdir(), 'xln-clause-timeout-'));
    const hangWorker = join(dir, 'hang.ts');
    writeFileSync(hangWorker, 'self.onmessage = () => { const end = Date.now() + 5000; while (Date.now() < end) {} };');
    const silentExitWorker = join(dir, 'exit.ts');
    writeFileSync(silentExitWorker, 'self.onmessage = () => { process.exit(0); };');
    try {
      await expect(
        compileClauseInWorker('contract X {}', 'X', { compileTimeoutMs: 5_000, workerUrl: silentExitWorker }),
      ).rejects.toThrow('CLAUSE_COMPILE_WORKER_CLOSED');
      await expect(
        compileClauseInWorker('contract X {}', 'X', { compileTimeoutMs: 120, workerUrl: hangWorker }),
      ).rejects.toThrow('CLAUSE_COMPILE_TIMEOUT:120');
      const retryReq = new Request('http://127.0.0.1:8080/api/clause-lab/compile', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:8080' },
        body: JSON.stringify({ source: template.source, contractName: template.contractName }),
      });
      const retryRes = await handleCustomContractsApi(retryReq, '/api/clause-lab/compile', null);
      expect(retryRes?.status).toBe(200);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
