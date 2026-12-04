import { describe, expect, test } from 'bun:test';
import {
  reconcileRetiredTestnetBeforeConnect,
  reconcileRetiredTestnetPayload,
  resetRetiredTestnetOnSchemaMismatch,
} from './retired-testnet-reset';

const makeMemoryStorage = (initial: Record<string, string> = {}) => {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
  };
};

describe('React wallet retired-testnet reset parity', () => {
  test('resets retired valueless testnet state while preserving vault keys and updating deployVersion', async () => {
    const storage = makeMemoryStorage({
      'xln-deploy-version': 'testnet-v1',
      'xln-ui-vaults': '[{"id":"v1"}]',
    });
    let cleared = 0;
    const result = await reconcileRetiredTestnetBeforeConnect({
      storage,
      fetchDeployVersion: async () => ({ version: 'testnet-v2', ephemeralTestnet: true }),
      clearRetiredState: async () => { cleared += 1; },
    });
    expect(result).toEqual({ ephemeralTestnet: true, resetPerformed: true, version: 'testnet-v2' });
    expect(cleared).toBe(1);
    expect(storage.getItem('xln-deploy-version')).toBe('testnet-v2');
    expect(storage.getItem('xln-ui-vaults')).toBe('[{"id":"v1"}]');
  });

  test('reconciles deploy version directly from an already-fetched jurisdictions payload', async () => {
    const storage = makeMemoryStorage({ 'xln-deploy-version': 'testnet-v1' });
    let cleared = 0;
    const result = await reconcileRetiredTestnetPayload(
      { deployVersion: 'testnet-v2', ephemeralTestnet: true },
      { development: false, hostname: 'xln.finance' },
      { storage, clearRetiredState: async () => { cleared += 1; } },
    );
    expect(result).toEqual({ ephemeralTestnet: true, resetPerformed: true, version: 'testnet-v2' });
    expect(cleared).toBe(1);
    expect(storage.getItem('xln-deploy-version')).toBe('testnet-v2');
  });

  test('never auto-resets real-funds deployments when deployVersion changes', async () => {
    const storage = makeMemoryStorage({ 'xln-deploy-version': 'mainnet-v1' });
    let cleared = 0;
    await expect(
      reconcileRetiredTestnetBeforeConnect({
        storage,
        fetchDeployVersion: async () => ({ version: 'mainnet-v2', ephemeralTestnet: false }),
        clearRetiredState: async () => { cleared += 1; },
      }),
    ).rejects.toThrow('DEPLOY_VERSION_CHANGED_REQUIRES_RECOVERY');
    expect(cleared).toBe(0);
    expect(storage.getItem('xln-deploy-version')).toBe('mainnet-v1');
  });

  test('auto-resets storage schema mismatch only on valueless testnets, never on real-funds chains', async () => {
    const schemaError = new Error(
      'STORAGE_SCHEMA_MISMATCH:stored=12:current=13:db=runtime-storage',
    );
    let cleared = 0;
    const clear = async () => { cleared += 1; };

    expect(await resetRetiredTestnetOnSchemaMismatch(schemaError, false, clear)).toBe(false);
    expect(cleared).toBe(0);

    expect(await resetRetiredTestnetOnSchemaMismatch(new Error('NETWORK_TIMEOUT'), true, clear)).toBe(false);
    expect(cleared).toBe(0);

    expect(await resetRetiredTestnetOnSchemaMismatch(schemaError, true, clear)).toBe(true);
    expect(cleared).toBe(1);
  });
});
