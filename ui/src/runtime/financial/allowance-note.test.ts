import { expect, test } from 'bun:test';
import { MaxUint256 } from 'ethers';
import { asTokenDecimals } from '@xln/core/account/tx/units';

test('the standing permission of the contract is always said: none, a sum, everything, or that it could not be read', async () => {
  const g = globalThis as Record<string, unknown>;
  g['__XLN_UI_DIAGNOSTICS__'] ??= false;
  g['localStorage'] ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const { allowanceNote } = await import('./external');
  const usdc = { symbol: 'USDC', decimals: asTokenDecimals(6) };
  expect(allowanceNote({ ...usdc, allowance: 0n })).toBe('The xln contract may take no USDC from here.');
  expect(allowanceNote({ ...usdc, allowance: 1_004_000n })).toBe('The xln contract may take up to 1.004 USDC from here.');
  expect(allowanceNote({ ...usdc, allowance: 2_500_000n })).toBe('The xln contract may take up to 2.50 USDC from here.');
  expect(allowanceNote({ ...usdc, allowance: MaxUint256 })).toBe('The xln contract may take any amount of USDC from here.');
  expect(allowanceNote({ ...usdc, allowance: null, allowanceError: 'no answer' })).toContain('not known: no answer');
  expect(allowanceNote({ ...usdc, allowance: null })).toBeNull();
});
