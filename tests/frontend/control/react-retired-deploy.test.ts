import { expect, test } from 'bun:test';
import { reconcileRetiredTestnetPayload as reconcileRetiredDeployVersion } from '../../../ui/src/runtime/retired-testnet-reset';

const replaceGlobal = (key: string, value: unknown): (() => void) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  return () => (previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key));
};

const storage = (entries: Record<string, string>) => {
  const values = new Map(Object.entries(entries));
  return {
    values,
    get length() {
      return values.size;
    },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
};

const wallets = JSON.stringify([{ id: 'alice', kind: 'test' }, { id: 'bob', kind: 'brainvault' }]);

const publicTestnet = { development: false, hostname: 'xln.finance' };

test('a retired testnet deploy drops React chain state and keeps vault keys and passwords', async () => {
  const runtime = `level-js-db-0x${'1'.repeat(40)}-storage-current`;
  // A backup import that the closed page never finished leaves its own store.
  const stage = 'level-js-db-recovery-stage-0b9d5c1e-2f64-4c7a-9a51-7d3e8f60a1b2-storage-current';
  const retired = ['xln-runtime-command-journal-v1', runtime, stage, 'level-js-db-default-wal'];
  const local = storage({
    'xln-vaults': 'vault',
    'xln-ui-vaults': JSON.stringify([
      { id: 'alice', kind: 'test', entityId: 'entity of the old chain' },
      { id: 'bob', kind: 'brainvault', setup: { hubIds: ['hub of the old chain'] } },
    ]),
    'xln-password-vault:alice': 'secret',
    'xln-settings': 'prefs',
    'xln-ui-theme': 'dark',
    'xln-ui-active-vault': 'alice',
    'xln-ui-design': 'brass',
    'xln-wallet-skin': 'iris',
    'xln-ui-glass': '50',
    'xln-ui-pro-mode': '1',
    'xln-deploy-version': 'old',
    'xln-deploy-ephemeral': '1',
    'xln-jmachines': 'old chain',
    'xln-ui-protection:alice': 'appointments of the old chain',
    'xln-ui-recovery': 'old tower',
    'xln-ui-backups': 'backup of the old chain',
    'xln-ui-direct-transfers': 'transfer on the old chain',
    'xln-ui-signed-transfers': 'signed bytes for the old chain',
    'xln.wallet.settlement-times.v1': 'routes of the old chain',
    'xln-graph-position-overrides-v1': 'entities of the old chain',
    'other-app': 'keep',
  });
  const deleted: string[] = [];
  const restore = [
    replaceGlobal('localStorage', local),
    replaceGlobal('sessionStorage', storage({ 'xln-runtime-adapter-key': 'secret' })),
    replaceGlobal('indexedDB', {
      databases: async () => ['xln-vault-keys-v1', ...retired, 'other-app'].map(name => ({ name })),
      deleteDatabase: (name: string) => {
        const request: Record<string, unknown> = {};
        deleted.push(name);
        queueMicrotask(() => (request['onsuccess'] as () => void)());
        return request;
      },
    }),
  ];
  try {
    await reconcileRetiredDeployVersion({ deployVersion: 'new', ephemeralTestnet: true }, publicTestnet);
    expect(deleted).toEqual(retired);
    expect(local.values.get('xln-deploy-version')).toBe('new');
    expect(local.values.get('xln-deploy-ephemeral')).toBe('1');
    expect(local.values.get('xln-ui-vaults')).toBe(wallets);
    expect([...local.values.keys()]).toEqual([
      'xln-vaults',
      'xln-ui-vaults',
      'xln-password-vault:alice',
      'other-app',
      'xln-first-testnet-open:alice',
      'xln-first-testnet-open:bob',
      'xln-deploy-version',
      'xln-deploy-ephemeral',
    ]);
    local.values.delete('xln-first-testnet-open:alice');
    local.values.set('xln-deploy-version', 'v1-31337_aaaaaaaaaaaa');
    const catalog = { deployVersion: 'v1-31337_aaaaaaaaaaaa.31338_bbbbbbbbbbbb', ephemeralTestnet: true };
    expect((await reconcileRetiredDeployVersion(catalog, publicTestnet)).resetPerformed).toBe(false);
    expect(local.values.get('xln-first-testnet-open:bob')).toBe('1');
    expect(local.values.has('xln-first-testnet-open:alice')).toBe(false);
    expect(deleted).toEqual(retired);
  } finally {
    restore.reverse().forEach(restoreGlobal => restoreGlobal());
  }
});

test('a matching or first-seen deploy version does not delete wallet data', async () => {
  const local = storage({
    'xln-ui-vaults': wallets,
    'xln-password-vault:alice': 'secret',
    'xln-deploy-version': 'same',
  });
  const deleted: string[] = [];
  const restore = [
    replaceGlobal('localStorage', local),
    replaceGlobal('sessionStorage', storage({})),
    replaceGlobal('indexedDB', {
      databases: async () => [{ name: 'level-js-db-default-wal' }],
      deleteDatabase: (name: string) => {
        deleted.push(name);
        return {};
      },
    }),
  ];
  try {
    await reconcileRetiredDeployVersion({ deployVersion: 'same', ephemeralTestnet: true }, publicTestnet);
    expect(deleted).toEqual([]);
    expect(local.values.get('xln-deploy-version')).toBe('same');
    local.values.delete('xln-deploy-version');
    await reconcileRetiredDeployVersion({ deployVersion: 'first', ephemeralTestnet: true }, publicTestnet);
    expect(deleted).toEqual([]);
    expect(local.values.get('xln-ui-vaults')).toBe(wallets);
    expect(local.values.get('xln-password-vault:alice')).toBe('secret');
    expect(local.values.get('xln-deploy-version')).toBe('first');
  } finally {
    restore.reverse().forEach(restoreGlobal => restoreGlobal());
  }
});

test('local development treats an ephemeral version change as a disposable testnet', async () => {
  const local = storage({
    'xln-ui-vaults': wallets,
    'xln-deploy-version': 'old',
    'xln-deploy-ephemeral': '1',
  });
  const deleted: string[] = [];
  const restore = [
    replaceGlobal('localStorage', local),
    replaceGlobal('sessionStorage', storage({})),
    replaceGlobal('indexedDB', {
      databases: async () => [{ name: 'level-js-db-default-wal' }],
      deleteDatabase: (name: string) => {
        const request: Record<string, unknown> = {};
        deleted.push(name);
        queueMicrotask(() => (request['onsuccess'] as () => void)());
        return request;
      },
    }),
  ];
  try {
    await reconcileRetiredDeployVersion(
      { deployVersion: 'new', ephemeralTestnet: false },
      { development: true, hostname: 'localhost' },
    );
    expect(deleted).toEqual(['level-js-db-default-wal']);
    expect(local.values.get('xln-ui-vaults')).toBe(wallets);
    expect(local.values.get('xln-deploy-version')).toBe('new');
  } finally {
    restore.reverse().forEach(restoreGlobal => restoreGlobal());
  }
});

test('a real-funds deploy mismatch keeps the old chain and asks for recovery', async () => {
  const local = storage({
    'xln-ui-vaults': wallets,
    'xln-password-vault:alice': 'secret',
    'xln-deploy-version': 'old',
  });
  const deleted: string[] = [];
  const restore = [
    replaceGlobal('localStorage', local),
    replaceGlobal('sessionStorage', storage({})),
    replaceGlobal('indexedDB', {
      databases: async () => [{ name: 'level-js-db-default-wal' }],
      deleteDatabase: (name: string) => {
        deleted.push(name);
        return {};
      },
    }),
  ];
  try {
    await expect(
      reconcileRetiredDeployVersion({ deployVersion: 'new', ephemeralTestnet: false }, publicTestnet),
    ).rejects.toThrow('Deploy version changed from old to new');
    expect(deleted).toEqual([]);
    expect(local.values.get('xln-deploy-version')).toBe('old');
    expect(local.values.get('xln-ui-vaults')).toBe(wallets);
    expect(local.values.get('xln-password-vault:alice')).toBe('secret');
  } finally {
    restore.reverse().forEach(restoreGlobal => restoreGlobal());
  }
});

test('a non-ephemeral or unknown prior deploy is never wiped even if the new catalog claims ephemeralTestnet', async () => {
  for (const prior of [{}, { 'xln-deploy-ephemeral': '0' }]) {
    const local = storage({
      'xln-ui-vaults': wallets,
      'xln-password-vault:alice': 'secret',
      'xln-deploy-version': 'mainnet-v1',
      ...prior,
    });
    const deleted: string[] = [];
    const restore = [
      replaceGlobal('localStorage', local),
      replaceGlobal('sessionStorage', storage({})),
      replaceGlobal('indexedDB', {
        databases: async () => [{ name: 'level-js-db-default-wal' }],
        deleteDatabase: (name: string) => {
          deleted.push(name);
          return {};
        },
      }),
    ];
    try {
      await expect(
        reconcileRetiredDeployVersion({ deployVersion: 'testnet-v2', ephemeralTestnet: true }, publicTestnet),
      ).rejects.toThrow('Deploy version changed from mainnet-v1 to testnet-v2');
      expect(deleted).toEqual([]);
      expect(local.values.get('xln-deploy-version')).toBe('mainnet-v1');
    } finally {
      restore.reverse().forEach(restoreGlobal => restoreGlobal());
    }
  }
});

test('a changed testnet schema clears the old state once and keeps every saved wallet for one empty start', async () => {
  const version = 'v1-31337_aaaaaaaaaaaa';
  const retiredApp = JSON.stringify({ activeRuntimeId: 'demo', runtimes: { demo: { loginType: 'demo' } } });
  const local = storage({
    'xln-deploy-version': version,
    'xln-deploy-ephemeral': '1',
    'xln-ui-vaults': wallets,
    'xln-vaults': retiredApp,
    'xln-ui-active-vault': 'alice',
    'xln-ui-design': 'old',
    'xln-password-vault:bob': 'keep',
    unrelated: 'keep',
  });
  const restore = [
    replaceGlobal('localStorage', local),
    replaceGlobal('sessionStorage', storage({})),
    replaceGlobal('indexedDB', { databases: async () => [] }),
  ];
  try {
    const discover = (storageSchemaVersion: number) => reconcileRetiredDeployVersion(
      { deployVersion: version, ephemeralTestnet: true, storageSchemaVersion }, publicTestnet,
    );
    expect((await discover(10)).resetPerformed).toBe(true);
    expect(local.getItem('xln-ui-active-vault')).toBeNull();
    expect(local.getItem('xln-ui-design')).toBeNull();
    expect(local.getItem('xln-vaults')).toBe(retiredApp);
    expect(local.getItem('xln-ui-vaults')).toBe(wallets);
    for (const id of ['alice', 'bob']) expect(local.getItem(`xln-first-testnet-open:${id}`)).toBe('1');
    expect(local.getItem('xln-password-vault:bob')).toBe('keep');
    expect(local.getItem('unrelated')).toBe('keep');
    expect((await discover(10)).resetPerformed).toBe(false);
    local.setItem('xln-ui-density', 'compact');
    expect((await discover(10)).resetPerformed).toBe(false);
    expect(local.getItem('xln-ui-density')).toBe('compact');
    const replacement = { deployVersion: 'v1-31337_bbbbbbbbbbbb', ephemeralTestnet: true, storageSchemaVersion: 10 };
    expect((await reconcileRetiredDeployVersion(replacement, publicTestnet)).resetPerformed).toBe(true);
    expect((await reconcileRetiredDeployVersion(replacement, publicTestnet)).resetPerformed).toBe(false);
    expect(local.getItem('xln-ui-vaults')).toBe(wallets);
    expect((await discover(11)).resetPerformed).toBe(true);
    expect(local.getItem('xln-ui-density')).toBeNull();
  } finally {
    restore.reverse().forEach(restoreGlobal => restoreGlobal());
  }
});
