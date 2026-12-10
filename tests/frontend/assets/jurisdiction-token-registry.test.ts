import { describe, expect, test } from 'bun:test';

import { loadJurisdictionTokenRegistry } from '../../../frontend/src/lib/view/panels/jurisdiction-token-registry';

describe('Jurisdiction token registry loader', () => {
  test('awaits the asynchronous registry result', async () => {
    const tokens = [{ tokenId: 7, symbol: 'ASSET' }];
    await expect(loadJurisdictionTokenRegistry({
      getTokenRegistry: async () => tokens,
    })).resolves.toEqual(tokens);
  });

  test('reads the committed registry of an observed frame without an adapter', async () => {
    const tokens = [{ tokenId: 9, symbol: 'SNAPSHOT' }];
    await expect(loadJurisdictionTokenRegistry(null, tokens)).resolves.toEqual(tokens);
    await expect(loadJurisdictionTokenRegistry(null, [])).resolves.toEqual([]);
    await expect(loadJurisdictionTokenRegistry(null)).rejects.toThrow('JURISDICTION_TOKEN_REGISTRY_ADAPTER_UNAVAILABLE');
  });

  test('preserves a live RPC error even when a previous catalog exists', async () => {
    await expect(loadJurisdictionTokenRegistry({
      getTokenRegistry: async () => {
        throw new Error('ECONNREFUSED');
      },
    }, [{ tokenId: 9, symbol: 'SNAPSHOT' }])).rejects.toThrow('JURISDICTION_TOKEN_REGISTRY_FAILED:ECONNREFUSED');
  });
});
