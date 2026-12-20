import { describe, expect, test } from 'bun:test';
import {
  isDeployVersionMismatchError,
  reconcileRetiredTestnetPayload,
  RESET_CONFIRMATION_PHRASE,
  resetLocalRuntimeStorage,
} from './retired-testnet-reset';

const PUBLIC = { development: false, hostname: 'xln.finance' };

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
    const result = await reconcileRetiredTestnetPayload({ deployVersion: 'testnet-v2', ephemeralTestnet: true }, PUBLIC, {
      storage, clearRetiredState: async () => { cleared += 1; },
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
      PUBLIC,
      { storage, clearRetiredState: async () => { cleared += 1; } },
    );
    expect(result).toEqual({ ephemeralTestnet: true, resetPerformed: true, version: 'testnet-v2' });
    expect(cleared).toBe(1);
    expect(storage.getItem('xln-deploy-version')).toBe('testnet-v2');
    expect(storage.getItem('xln-deploy-ephemeral')).toBe('1');
  });

  test('recognizes a retired public simulation by its saved chain fingerprints even without a flag', async () => {
    const before = 'v1-11155111_6a7436afee21.31337_f259e8f54187.31338_b9e864ab448b';
    const after = 'v1-11155111_6a7436afee21.31337_c259e8f54187.31338_b9e864ab448b';
    const storage = makeMemoryStorage({ 'xln-deploy-version': before, 'xln-ui-vaults': 'saved' });
    let cleared = 0;
    const check = (deployVersion: string) => reconcileRetiredTestnetPayload(
      { deployVersion, ephemeralTestnet: true }, PUBLIC,
      { storage, clearRetiredState: async () => { cleared += 1; } },
    );
    expect((await check(before)).resetPerformed).toBe(false);
    expect((await check(after)).resetPerformed).toBe(true);
    expect((await check(after)).resetPerformed).toBe(false);
    expect(cleared).toBe(1);
    expect(storage.getItem('xln-ui-vaults')).toBe('saved');
    expect(storage.getItem('xln-deploy-version')).toBe(after);
  });

  test('never infers permission from mixed, unrecognised or incomplete chain fingerprints', async () => {
    const current = { deployVersion: 'v1-31337_c259e8f54187', ephemeralTestnet: true };
    for (const previous of [
      'v1-1_6a7436afee21.31337_f259e8f54187',
      'v1-31337_f259e8f54187.99999999_6a7436afee21',
      'v1-31337_f259',
      'v1-31337_f259e8f54187.',
    ]) {
      const storage = makeMemoryStorage({ 'xln-deploy-version': previous });
      await expect(reconcileRetiredTestnetPayload(current, PUBLIC, {
        storage, clearRetiredState: async () => { throw new Error('unexpected reset'); },
      })).rejects.toThrow('DEPLOY_VERSION_CHANGED_REQUIRES_RECOVERY');
      expect(storage.getItem('xln-deploy-version')).toBe(previous);
    }
  });

  test('never auto-resets real-funds deployments when deployVersion changes or new payload flips ephemeralTestnet', async () => {
    const storage = makeMemoryStorage({ 'xln-deploy-version': 'mainnet-v1', 'xln-deploy-ephemeral': '0' });
    let cleared = 0;
    await expect(
      reconcileRetiredTestnetPayload({ deployVersion: 'mainnet-v2', ephemeralTestnet: false }, PUBLIC, {
        storage, clearRetiredState: async () => { cleared += 1; },
        }),
    ).rejects.toThrow('DEPLOY_VERSION_CHANGED_REQUIRES_RECOVERY');
    await expect(
      reconcileRetiredTestnetPayload({ deployVersion: 'testnet-v2', ephemeralTestnet: true }, PUBLIC, {
        storage, clearRetiredState: async () => { cleared += 1; },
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
