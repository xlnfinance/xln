import { afterEach, expect, test } from 'bun:test';
import * as utils from '../../../core/account/utils';
import { chainTokens, xlnFunctions, xlnInstance, type FrontendXlnFunctions } from '../../../frontend/src/lib/stores/xlnStore';

const functions = (): FrontendXlnFunctions => {
  let current: FrontendXlnFunctions | undefined;
  xlnFunctions.subscribe(value => { current = value; })();
  if (!current) throw new Error('XLN_FUNCTIONS_MISSING');
  return current;
};

afterEach(() => { chainTokens.set([]); xlnInstance.set(null); });

test('the open chain names its own assets; the local catalog names them only before any list is known', () => {
  xlnInstance.set(utils as unknown as Parameters<typeof xlnInstance.set>[0]);
  expect(functions().getTokenInfo(1).symbol).toBe('USDC');
  chainTokens.set([{ tokenId: 1, symbol: 'USDT' }, { tokenId: 2, symbol: 'WETH' }, { tokenId: 3, symbol: 'USDC' }]);
  expect([1, 2, 3].map(id => functions().getTokenInfo(id).symbol)).toEqual(['USDT', 'WETH', 'USDC']);
  expect(functions().formatTokenAmount(1, 5_000_000n)).toBe('5 USDT');
  chainTokens.set([{ tokenId: 1, symbol: 'USDT' }]);
  expect(functions().getKnownTokenIds()).toEqual([1]);
});
