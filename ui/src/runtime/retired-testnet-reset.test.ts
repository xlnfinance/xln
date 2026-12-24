import { describe, expect, test } from 'bun:test';
import { reconcileRetiredTestnetPayload, TestnetRestart } from './retired-testnet-reset';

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
  test('no schema reset for a protected wallet, mixed catalog or missing schema', async () => {
    for (const [version, marker, schema] of [
      ['v1-31337_aaaaaaaaaaaa', '0', 10],
      ['v1-1_aaaaaaaaaaaa.31337_bbbbbbbbbbbb', '1', 10],
      ['v1-31337_aaaaaaaaaaaa', '1', undefined],
    ] as const) {
      const storage = makeMemoryStorage({ 'xln-deploy-version': version, 'xln-deploy-ephemeral': marker });
      const result = await reconcileRetiredTestnetPayload(
        { deployVersion: version, ephemeralTestnet: true, storageSchemaVersion: schema }, PUBLIC,
        { storage, clearRetiredState: async () => { throw new Error('unexpected reset'); } },
      );
      expect(result.resetPerformed).toBe(false);
    }
  });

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
      const storage = makeMemoryStorage({ 'xln-deploy-version': previous, 'xln-ui-vaults': 'saved' });
      await expect(reconcileRetiredTestnetPayload(current, PUBLIC, {
        storage, clearRetiredState: async () => { throw new Error('unexpected reset'); },
      })).rejects.toThrow('DEPLOY_VERSION_CHANGED_REQUIRES_RECOVERY');
      expect(storage.getItem('xln-deploy-version')).toBe(previous);
    }
  });

  test('a testnet that becomes a network with real money is cleared once by itself, and never the other way round', async () => {
    const storage = makeMemoryStorage({ 'xln-deploy-version': 'testnet-v1', 'xln-deploy-ephemeral': '1', 'xln-ui-vaults': 'saved' });
    let cleared = 0;
    const visit = (deployVersion: string, ephemeralTestnet: boolean) => reconcileRetiredTestnetPayload(
      { deployVersion, ephemeralTestnet }, PUBLIC, { storage, clearRetiredState: async () => { cleared += 1; } },
    );
    expect(await visit('mainnet-v1', false)).toEqual({ ephemeralTestnet: false, resetPerformed: true, version: 'mainnet-v1' });
    expect(storage.getItem('xln-deploy-ephemeral')).toBe('0');
    expect(storage.getItem('xln-ui-vaults')).toBe('saved');
    expect((await visit('mainnet-v1', false)).resetPerformed).toBe(false);
    await expect(visit('testnet-v2', true)).rejects.toThrow('DEPLOY_VERSION_CHANGED_REQUIRES_RECOVERY');
    expect(cleared).toBe(1);
  });

  test('never auto-resets real-funds deployments when deployVersion changes or new payload flips ephemeralTestnet', async () => {
    const storage = makeMemoryStorage({ 'xln-deploy-version': 'mainnet-v1', 'xln-deploy-ephemeral': '0', 'xln-ui-vaults': 'saved' });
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

  test('a browser without a saved wallet follows any new network without a question, and only once', async () => {
    for (const ephemeralTestnet of [false, true]) {
      for (const wallets of ['', '[]']) {
        const storage = makeMemoryStorage({ 'xln-deploy-version': 'mainnet-v1', 'xln-deploy-ephemeral': '0' });
        if (wallets) storage.setItem('xln-ui-vaults', wallets);
        const visit = () => reconcileRetiredTestnetPayload({ deployVersion: 'v1-31337_aaaaaaaaaaaa', ephemeralTestnet, storageSchemaVersion: 10 }, PUBLIC, {
          storage, clearRetiredState: async () => { storage.removeItem('xln-deploy-version'); },
        });
        expect(await visit()).toEqual({ ephemeralTestnet, resetPerformed: true, version: 'v1-31337_aaaaaaaaaaaa' });
        expect(storage.getItem('xln-deploy-ephemeral')).toBe(ephemeralTestnet ? '1' : '0');
        // The wallet that is made now must survive the next visit.
        storage.setItem('xln-ui-vaults', 'saved');
        expect((await visit()).resetPerformed).toBe(false);
      }
    }
  });

  test('old short ID on a disposable testnet restarts on one click and preserves wallets', async () => {
    const previous = 'v1-6eb6741a11d6';
    const current = { deployVersion: 'v1-11155111_6a7436afee21.31337_a4d1fe2fbb40.31338_c93b1463dbb2.3448148188_599c76123875.42431_7f1d169d1e66', ephemeralTestnet: true, storageSchemaVersion: 10 };
    const storage = makeMemoryStorage({ 'xln-deploy-version': previous, 'xln-ui-vaults': 'saved' });
    let cleared = 0;
    const deps = { storage, clearRetiredState: async () => { cleared += 1; } };
    const probe = () => reconcileRetiredTestnetPayload(current, PUBLIC, deps);
    const issue = await probe().catch((error: unknown) => error);
    if (!(issue instanceof TestnetRestart)) throw new Error('Expected manual restart');
    expect(cleared).toBe(0);
    expect(storage.getItem('xln-deploy-version')).toBe(previous);
    storage.setItem('xln-deploy-ephemeral', '0');
    const restart = () => reconcileRetiredTestnetPayload(current, PUBLIC, deps, issue);
    await expect(restart()).rejects.toThrow('DEPLOY_VERSION_CHANGED_REQUIRES_RECOVERY');
    await expect(probe()).rejects.toThrow('DEPLOY_VERSION_CHANGED_REQUIRES_RECOVERY');
    storage.removeItem('xln-deploy-ephemeral');
    await expect(reconcileRetiredTestnetPayload({ ...current, ephemeralTestnet: false }, PUBLIC, deps))
      .rejects.toThrow('DEPLOY_VERSION_CHANGED_REQUIRES_RECOVERY');
    expect(cleared).toBe(0);
    await expect(reconcileRetiredTestnetPayload({ ...current, deployVersion: 'v1-31337_a4d1fe2fbb40' }, PUBLIC, deps, issue))
      .rejects.toBeInstanceOf(TestnetRestart);
    expect((await restart()).resetPerformed).toBe(true);
    expect((await probe()).resetPerformed).toBe(false);
    expect(cleared).toBe(1);
    expect(storage.getItem('xln-deploy-version')).toBe(current.deployVersion);
    expect(storage.getItem('xln-deploy-ephemeral')).toBe('1');
    expect(storage.getItem('xln-ui-vaults')).toBe('saved');
  });
});
