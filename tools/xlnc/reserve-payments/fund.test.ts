import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toBeHex } from 'ethers';
import { genesisProviders } from '../deploy';
import { XLNC } from '../network';
import { fundEntity, sendCoins } from './fund';

test('money goes only to a real Entity or address, and a wrong request stops before a key is read', async () => {
  // The folder is empty: a request that got as far as the key or the chain would fail with another error.
  const root = await mkdtemp(join(tmpdir(), 'xln-fund-'));
  const providers = genesisProviders(XLNC);
  const someone = toBeHex(5n, 32);
  const fund = (entityId?: string, amount?: string, account?: string) =>
    fundEntity(XLNC, root, providers, { entityId, amount, account });
  try {
    await expect(fund()).rejects.toThrow('XLNC_ENTITY');
    await expect(fund('0x1234', '1')).rejects.toThrow('XLNC_ENTITY');
    await expect(fund(toBeHex(1n, 32), '1')).rejects.toThrow('XLNC_ENTITY');
    await expect(fund(someone, '1', someone)).rejects.toThrow('XLNC_ACCOUNT');
    await expect(fund(someone, '1', '0x12')).rejects.toThrow('XLNC_ACCOUNT');
    for (const amount of [undefined, '', '-1', '1e3', '0.0000001', '1,5'])
      await expect(fund(someone, amount)).rejects.toThrow('XLNC_AMOUNT');
    await expect(fund(someone, '1')).rejects.toThrow('XLNC_NO_TEST_TOKENS');
    await expect(sendCoins(XLNC, root, '0x' + 'zz'.repeat(20), '1')).rejects.toThrow('XLNC_ADDRESS');
    for (const amount of [undefined, '0', '-1', '1e3'])
      await expect(sendCoins(XLNC, root, toBeHex(9n, 20), amount)).rejects.toThrow('XLNC_AMOUNT');
  } finally {
    providers.forEach(provider => provider.destroy());
    await rm(root, { recursive: true });
  }
});
