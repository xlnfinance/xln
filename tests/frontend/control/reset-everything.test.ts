import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  clearBrowserRuntimeData,
  clearReplacedNetwork,
  clearRetiredTestnetState,
  clearWalletState,
  RESET_CONFIRMATION,
  RESET_WARNING,
} from '../../../frontend/src/lib/utils/control/resetBrowserData';
import { resetEverything } from '../../../frontend/src/lib/utils/control/resetEverything';

const appLayoutSource = readFileSync(join(import.meta.dir, '../../../frontend/src/routes/app/+layout.svelte'), 'utf8');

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
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    key: (index: number) => [...values.keys()][index] ?? null,
    removeItem: (key: string) => values.delete(key),
  };
};

const databases = (names: string[], deleted: string[]) => ({
  databases: async () => names.map(name => ({ name })),
  deleteDatabase: (name: string) => {
    const request: Record<string, unknown> = {};
    deleted.push(name);
    queueMicrotask(() => (request['onsuccess'] as () => void)());
    return request;
  },
});

test('reset deletes only named XLN stores and preserves other applications, caches and workers', async () => {
  const runtime = `level-js-db-0x${'1'.repeat(40)}-storage-current`;
  const owned = ['xln-vault-keys-v1', 'xln-runtime-command-journal-v1', runtime, 'level-js-db-default-wal'];
  const unrelated = ['vault', 'runtime', 'other-app', 'xln-unrecognized', 'level-js-db-other-app-wal'];
  const local = storage({
    'xln-vaults': 'vault',
    'xln-password-vault:alice': 'secret',
    'xln-ui-vaults': '[]',
    'xln-deploy-version': 'old',
    'xln-remote-runtime-imports': 'secret',
    'xln-ui-plain-bars': 'false',
    'xln-ui-copilot-threads:alice': '[]',
    'xln-ui-signed-out-vaults': '[]',
    'xln-ui-screen-locked-vault': 'alice',
    'xln-ui-inactivity-lock-minutes': '5',
    'xln-ui-tutorial': '{}',
    'xln-brainvault-ms-per-shard': '3000',
    'xln-wallet-tutorial-alice': 'done',
    'other-app': 'keep',
    'xln-unrecognized': 'keep',
  });
  const session = storage({
    'xln-runtime-adapter-key': 'secret',
    'xln-ui-copilot-key:anthropic': 'secret',
    'other-session': 'keep',
  });
  const deleted: string[] = [];
  const untouched: string[] = [];
  const restore = [
    replaceGlobal('localStorage', local),
    replaceGlobal('sessionStorage', session),
    replaceGlobal('indexedDB', databases([...owned, ...unrelated], deleted)),
    replaceGlobal('caches', {
      keys: async () => {
        untouched.push('cache');
        return [];
      },
    }),
    replaceGlobal('navigator', {
      serviceWorker: {
        getRegistrations: async () => {
          untouched.push('workers');
          return [];
        },
      },
    }),
  ];
  try {
    await clearBrowserRuntimeData(RESET_CONFIRMATION);
    expect(deleted).toEqual(owned);
    expect([...local.values]).toEqual([
      ['other-app', 'keep'],
      ['xln-unrecognized', 'keep'],
    ]);
    expect([...session.values]).toEqual([['other-session', 'keep']]);
    expect(untouched).toEqual([]);
  } finally {
    restore.reverse().forEach(restoreGlobal => restoreGlobal());
  }
});

test('a retired testnet deployment clears preferences but keeps vault keys and passwords', async () => {
  const runtime = `level-js-db-0x${'1'.repeat(40)}-storage-current`;
  const retired = ['xln-runtime-command-journal-v1', runtime, 'level-js-db-default-wal'];
  const local = storage({
    'xln-vaults': 'vault',
    'xln-ui-vaults': '[]',
    'xln-password-vault:alice': 'secret',
    'xln-settings': 'prefs',
    'xln-deploy-version': 'old',
    'xln-jmachines': 'old chain',
    'xln-onboarding-complete:alice': '1',
    'other-app': 'keep',
  });
  const deleted: string[] = [];
  const restore = [
    replaceGlobal('localStorage', local),
    replaceGlobal('sessionStorage', storage({ 'xln-runtime-adapter-key': 'secret' })),
    replaceGlobal('indexedDB', databases(['xln-vault-keys-v1', ...retired, 'other-app'], deleted)),
  ];
  try {
    await clearRetiredTestnetState();
    expect(deleted).toEqual(retired);
    expect([...local.values.keys()]).toEqual([
      'xln-vaults',
      'xln-ui-vaults',
      'xln-password-vault:alice',
      'other-app',
    ]);
  } finally {
    restore.reverse().forEach(restoreGlobal => restoreGlobal());
  }
});

test('the state of one wallet is deleted alone: its keys, its records and the other wallets stay', async () => {
  const alice = `0x${'a1'.repeat(20)}`;
  const own = ['storage-current', 'storage-previous', 'wal', 'infra', 'history-views'].map(store => `level-js-db-${alice}-${store}`);
  const others = ['xln-vault-keys-v1', `level-js-db-0x${'b2'.repeat(20)}-wal`, 'level-js-db-default-wal'];
  const local = storage({ 'xln-ui-vaults': `[{"id":"${alice}"}]`, [`xln-password-vault:${alice}`]: 'secret' });
  const before = [...local.values];
  const deleted: string[] = [];
  const restore = [
    replaceGlobal('localStorage', local),
    replaceGlobal('indexedDB', databases([...others, ...own], deleted)),
  ];
  try {
    await clearWalletState(`0x${'A1'.repeat(20)}`);
    expect(deleted).toEqual(own);
    expect([...local.values]).toEqual(before);
  } finally {
    restore.reverse().forEach(restoreGlobal => restoreGlobal());
  }
});

test('a replaced network is cleared only by the typed words, and each saved wallet keeps its key for one empty start', async () => {
  const runtime = `level-js-db-0x${'1'.repeat(40)}-wal`;
  const wallets = JSON.stringify([{ id: 'alice', kind: 'mnemonic' }, { id: 'far', kind: 'remote' }]);
  const local = storage({
    'xln-ui-vaults': wallets,
    'xln-password-vault:alice': 'secret',
    'xln-ui-backups': 'backups of the replaced network',
    'xln-deploy-version': 'mainnet-v1',
    'xln-deploy-ephemeral': '0',
  });
  const deleted: string[] = [];
  const restore = [
    replaceGlobal('localStorage', local),
    replaceGlobal('sessionStorage', storage({})),
    replaceGlobal('indexedDB', databases(['xln-vault-keys-v1', runtime], deleted)),
  ];
  try {
    const before = [...local.values];
    for (const typed of ['', 'delete xln data', 'DELETE XLN DATA ']) {
      await expect(clearReplacedNetwork(typed)).rejects.toThrow('RESET_CONFIRMATION_REQUIRED');
    }
    expect(deleted).toEqual([]);
    expect([...local.values]).toEqual(before);
    await clearReplacedNetwork(RESET_CONFIRMATION);
    expect(deleted).toEqual([runtime]);
    expect([...local.values]).toEqual([
      ['xln-ui-vaults', wallets],
      ['xln-password-vault:alice', 'secret'],
      ['xln-first-testnet-open:alice', '1'],
    ]);
  } finally {
    restore.reverse().forEach(restoreGlobal => restoreGlobal());
  }
});

test('browser reset waits for another tab and fails loudly when that tab keeps a database open', async () => {
  const local = storage({ 'xln-vaults': 'keep on failure' });
  let otherTabCloses = false;
  const restore = [
    replaceGlobal('setTimeout', (expire: () => void, wait: number) => {
      expect(wait).toBe(5_000);
      if (!otherTabCloses) queueMicrotask(expire);
    }),
    replaceGlobal('localStorage', local),
    replaceGlobal('sessionStorage', storage({})),
    replaceGlobal('indexedDB', {
      databases: async () => [{ name: 'xln-vault-keys-v1' }],
      deleteDatabase: () => {
        const request: Record<string, unknown> = {};
        queueMicrotask(() => {
          (request['onblocked'] as () => void)();
          if (otherTabCloses) queueMicrotask(request['onsuccess'] as () => void);
        });
        return request;
      },
    }),
  ];
  try {
    await expect(clearBrowserRuntimeData(RESET_CONFIRMATION)).rejects.toThrow(
      'RESET_INDEXED_DB_DELETE_BLOCKED:xln-vault-keys-v1',
    );
    expect(local.values.get('xln-vaults')).toBe('keep on failure');
    otherTabCloses = true;
    await clearBrowserRuntimeData(RESET_CONFIRMATION);
    expect(local.values.size).toBe(0);
  } finally {
    restore.reverse().forEach(restoreGlobal => restoreGlobal());
  }
});

test('cancelled, absent or incorrect typed confirmation never touches data or starts shutdown', async () => {
  expect(RESET_WARNING).toContain('encrypted vaults');
  for (const confirmation of [null, '', 'yes', 'delete xln data', 'DELETE XLN DATA ']) {
    const restore = replaceGlobal('window', {
      prompt: (warning: string) => {
        expect(warning).toBe(RESET_WARNING);
        return confirmation;
      },
    });
    try {
      await resetEverything({ reason: 'test' });
      await expect(clearBrowserRuntimeData(confirmation ?? '')).rejects.toThrow('RESET_CONFIRMATION_REQUIRED');
    } finally {
      restore();
    }
  }
});

test('hashes and deploy-version changes cannot trigger a reset', () => {
  expect(appLayoutSource).not.toContain('maybeHandleResetHash');
  expect(appLayoutSource).not.toContain('isResetHashActive');
  expect(appLayoutSource).not.toContain("reason: 'hash-reset'");
  expect(appLayoutSource).not.toContain("reason: 'deploy-version-change-testnet'");
  for (const source of [
    appLayoutSource,
    readFileSync(join(import.meta.dir, '../../../frontend/src/routes/testnet/+page.svelte'), 'utf8'),
    readFileSync(
      join(import.meta.dir, '../../../frontend/src/lib/components/Entity/workspace/shell/ContextSwitcher.svelte'),
      'utf8',
    ),
  ])
    expect(source).not.toContain('confirmed: true');
});
