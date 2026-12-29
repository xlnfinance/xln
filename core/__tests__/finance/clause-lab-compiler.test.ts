import { describe, expect, test, beforeAll } from 'bun:test';
import { AbiCoder } from 'ethers';
import { compileCustomContract } from '../../runtime/clause-lab/compiler';
import { safeStringify } from '../../protocol/serialization';
import { handleCustomContractsApi } from '../../node/api/server/clause-lab';
import { compileInProcess } from '../../runtime/clause-lab/compile-process';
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
});

describe('the compiler runs beside the server, not inside it', () => {
  const [template] = CUSTOM_CONTRACT_TEMPLATES;
  const compile = (source: string) => handleCustomContractsApi(new Request('http://127.0.0.1:8080/api/clause-lab/compile', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:8080' },
    body: safeStringify({ source, contractName: template.contractName }),
  }), '/api/clause-lab/compile', null);

  test('the server keeps responding during compilation and frees the compiler after an error', async () => {
    expect((await compile('contract Broken {'))?.status).toBe(400);
    let ticks = 0;
    const timer = setInterval(() => { ticks += 1; }, 10);
    try {
      const pending = compile(template.source);
      expect((await compile(template.source))?.status).toBe(429);
      const reply = await pending;
      expect(reply?.status).toBe(200);
      expect(await reply?.text()).toBe(safeStringify({ success: true, artifact: conditional }));
    } finally {
      clearInterval(timer);
    }
    expect(ticks).toBeGreaterThan(5);
  }, 30_000);

  test('a compile over the limit is ended, and the next one works', async () => {
    await expect(compileInProcess(template.source, template.contractName, 1)).rejects.toThrow('CLAUSE_COMPILE_TIMEOUT:1');
    await expect(compileInProcess('contract Broken {', 'Broken')).rejects.toThrow('CLAUSE_COMPILE_FAILED');
    expect((await compileInProcess(template.source, template.contractName)).codeHash).toBe(conditional.codeHash);
  });
  test('a reply over the limit is refused, not buffered', async () => {
    await expect(compileInProcess(template.source, template.contractName, 25_000, 1_000)).rejects.toThrow('CLAUSE_COMPILER_REPLY_TOO_LARGE:1000');
  });
});
