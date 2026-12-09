import { describe, expect, test } from 'bun:test';
import {
  isDeployVersionMismatchError,
  reconcileRetiredTestnetBeforeConnect,
  reconcileRetiredTestnetPayload,
  RESET_CONFIRMATION_PHRASE,
  resetLocalRuntimeStorage,
} from './retired-testnet-reset';

const makeMemoryStorage = (initial: Record<string, string> = {}) => {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  };
};

describe('React wallet retired-testnet reset parity', () => {
  test('resets retired valueless testnet state while preserving vault keys and updating deployVersion', async () => {
    const storage = makeMemoryStorage({
      'xln-deploy-version': 'testnet-v1',
      'xln-deploy-ephemeral': '1',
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
    expect(storage.getItem('xln-deploy-ephemeral')).toBe('1');
    expect(storage.getItem('xln-ui-vaults')).toBe('[{"id":"v1"}]');
  });

  test('reconciles deploy version directly from an already-fetched jurisdictions payload', async () => {
    const storage = makeMemoryStorage({ 'xln-deploy-version': 'testnet-v1', 'xln-deploy-ephemeral': '1' });
    let cleared = 0;
    const result = await reconcileRetiredTestnetPayload(
      { deployVersion: 'testnet-v2', ephemeralTestnet: true },
      { development: false, hostname: 'xln.finance' },
      { storage, clearRetiredState: async () => { cleared += 1; } },
    );
    expect(result).toEqual({ ephemeralTestnet: true, resetPerformed: true, version: 'testnet-v2' });
    expect(cleared).toBe(1);
    expect(storage.getItem('xln-deploy-version')).toBe('testnet-v2');
    expect(storage.getItem('xln-deploy-ephemeral')).toBe('1');
  });

  test('never auto-resets real-funds deployments when deployVersion changes or new payload flips ephemeralTestnet', async () => {
    const storage = makeMemoryStorage({ 'xln-deploy-version': 'mainnet-v1', 'xln-deploy-ephemeral': '0' });
    let cleared = 0;
    await expect(
      reconcileRetiredTestnetBeforeConnect({
        storage,
        fetchDeployVersion: async () => ({ version: 'mainnet-v2', ephemeralTestnet: false }),
        clearRetiredState: async () => { cleared += 1; },
      }),
    ).rejects.toThrow('DEPLOY_VERSION_CHANGED_REQUIRES_RECOVERY');
    await expect(
      reconcileRetiredTestnetBeforeConnect({
        storage,
        fetchDeployVersion: async () => ({ version: 'testnet-v2', ephemeralTestnet: true }),
        clearRetiredState: async () => { cleared += 1; },
      }),
    ).rejects.toThrow('DEPLOY_VERSION_CHANGED_REQUIRES_RECOVERY');
    expect(cleared).toBe(0);
    expect(storage.getItem('xln-deploy-version')).toBe('mainnet-v1');
    expect(storage.getItem('xln-deploy-ephemeral')).toBe('0');
  });

  test('detects deploy mismatch errors and clears stored deploy markers during manual reset', async () => {
    expect(RESET_CONFIRMATION_PHRASE).toBe('DELETE XLN DATA');
    expect(isDeployVersionMismatchError('DEPLOY_VERSION_CHANGED_REQUIRES_RECOVERY: Deploy version changed')).toBe(true);
    expect(isDeployVersionMismatchError('Network timeout')).toBe(false);
    expect(isDeployVersionMismatchError(null)).toBe(false);

    const storage = makeMemoryStorage({
      'xln-deploy-version': 'v1-old',
      'xln-deploy-ephemeral': '0',
      'xln-ui-vaults': '[{"id":"v1"}]',
    });
    let cleared = 0;
    await expect(
      resetLocalRuntimeStorage({
        confirmPhrase: 'wrong',
        storage,
        clearRetiredState: async () => { cleared += 1; },
      }),
    ).rejects.toThrow('RESET_CONFIRMATION_REQUIRED');
    expect(cleared).toBe(0);
    expect(storage.getItem('xln-deploy-version')).toBe('v1-old');

    await resetLocalRuntimeStorage({
      confirmPhrase: RESET_CONFIRMATION_PHRASE,
      storage,
      clearRetiredState: async () => { cleared += 1; },
    });
    expect(cleared).toBe(1);
    expect(storage.getItem('xln-deploy-version')).toBeNull();
    expect(storage.getItem('xln-deploy-ephemeral')).toBeNull();
    expect(storage.getItem('xln-ui-vaults')).toBe('[{"id":"v1"}]');
  });
});
