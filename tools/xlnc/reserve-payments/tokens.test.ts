import { test, expect } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { createBlock } from '@ethereumjs/block';
import { createCustomCommon, Hardfork, Mainnet } from '@ethereumjs/common';
import { createFeeMarket1559Tx } from '@ethereumjs/tx';
import { createVM, runTx } from '@ethereumjs/vm';
import { getBytes, toBeHex } from 'ethers';
import { ERC20Mock__factory } from '../../../jurisdictions/typechain-types';
import { assertAccounting, assertListing, catalog, shouldResumeIssuance } from './tokens';
import { CHAIN_ID, GAS_LIMIT } from '../network';

test('issuance starts on the bound stack and resumes only after all three token CREATEs', () => {
  expect(shouldResumeIssuance(9)).toBe(false);
  expect(shouldResumeIssuance(12)).toBe(true);
  for (const nonce of [8, 10, 11, 13]) {
    expect(() => shouldResumeIssuance(nonce)).toThrow(`XLNC_TOKENS_UNEXPECTED_NONCE:${nonce}`);
  }
});

test('XLNC follows the protocol catalog, rejects a changed asset or decimal scale', () => {
  expect(catalog.map(t => [t.tokenId, t.symbol, Number(t.decimals)])).toEqual([
    [1, 'USDC', 6],
    [2, 'WETH', 18],
    [3, 'USDT', 6],
  ]);
  for (const definition of catalog) {
    const token = { ...definition, address: toBeHex(definition.tokenId, 20) };
    const info = { ...token, tokenType: 0 as const, externalTokenId: 0n };
    assertListing(token, info);
    expect(() => assertListing(token, { ...info, decimals: 8 })).toThrow('XLNC_TOKEN_REGISTRY');
    expect(() => assertListing(token, { ...info, address: toBeHex(4, 20) })).toThrow('XLNC_TOKEN_REGISTRY');
    expect(() => assertListing(token, { ...info, externalTokenId: 1n })).toThrow('XLNC_TOKEN_REGISTRY');
  }
});

test('each reserve increase must be exactly backed by the corresponding ERC20 transfer and consume the allowance', () => {
  for (const token of catalog) {
    const { supply, deposit } = token;
    const balances = {
      supply,
      walletBalance: supply - deposit,
      depositoryBalance: deposit,
      reserveBalance: deposit,
      allowance: 0n,
    };
    assertAccounting(token, balances);
    for (const [field, value] of Object.entries(balances)) {
      expect(() => assertAccounting(token, { ...balances, [field]: value + 1n })).toThrow('XLNC_TOKEN_ACCOUNTING');
    }
  }
});

test('three real ERC20Mock creations and three approvals fit their respective Cancun blocks', async () => {
  const common = createCustomCommon({ chainId: CHAIN_ID }, Mainnet, { hardfork: Hardfork.Cancun });
  const vm = await createVM({ common });
  const cap = BigInt(GAS_LIMIT);
  const block = (number: bigint) => createBlock({ header: { number, gasLimit: cap, baseFeePerGas: 0n } }, { common });
  const key = randomBytes(32);
  const factory = new ERC20Mock__factory();
  const spender = '0x' + '11'.repeat(20);
  const issued = [];
  let creates = 0n;
  for (const token of catalog) {
    const request = await factory.getDeployTransaction(token.name, token.symbol, token.decimals, token.supply);
    if (!request.data) throw new Error('MISSING_INIT_CODE');
    const tx = createFeeMarket1559Tx(
      { nonce: BigInt(issued.length), gasLimit: cap - creates, data: getBytes(request.data) },
      { common },
    ).sign(key);
    const result = await runTx(vm, { block: block(1n), tx });
    if (!result.createdAddress || !('status' in result.receipt) || result.receipt.status !== 1)
      throw new Error('CREATE_FAILED');
    creates += result.totalGasSpent;
    issued.push({ token, to: result.createdAddress });
  }
  let approvals = 0n;
  for (const [index, { token, to }] of issued.entries()) {
    const data = getBytes(factory.interface.encodeFunctionData('approve', [spender, token.deposit]));
    const tx = createFeeMarket1559Tx(
      { nonce: BigInt(issued.length + index), to, gasLimit: cap - approvals, data },
      { common },
    ).sign(key);
    const result = await runTx(vm, { block: block(2n), tx });
    expect('status' in result.receipt && result.receipt.status).toBe(1);
    approvals += result.totalGasSpent;
  }
  console.log(`XLNC_ERC20_GAS:create=${creates}:approve=${approvals}`);
  expect(creates).toBeLessThanOrEqual(cap);
  expect(approvals).toBeLessThanOrEqual(cap);
});
