import { expect, test } from 'bun:test';
import {
  DEFAULT_WALLET_SHELL_ID,
  WALLET_RUNTIME_BRIDGE,
  WALLET_SHELL_PREF_KEY,
  WALLET_SHELLS,
  getWalletShell,
  isWalletShellId,
  readPreferredWalletShell,
  resolveWalletShellUrl,
  savePreferredWalletShell,
} from './registry';

const memoryStorage = () => {
  const store = new Map<string, string>();
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  };
};

test('shared runtime bridge pins one canonical runtime, worker, and all four launch flows', () => {
  expect(WALLET_RUNTIME_BRIDGE.runtimeBundlePath).toBe('/runtime.js');
  expect(WALLET_RUNTIME_BRIDGE.accountWorkerPath).toBe('/account-worker.js');
  expect(WALLET_RUNTIME_BRIDGE.flows).toEqual(['pay', 'same-j-swap', 'cross-swap', 'lending']);
  expect(WALLET_SHELLS.map(shell => [shell.id, shell.path, shell.role])).toEqual([
    ['react', '/ui/', 'flagship'],
    ['svelte', '/app', 'competing'],
    ['ledger', '/ui2/', 'competing'],
  ]);
});

test('shell preference persists valid selections and ignores corrupt values', () => {
  const storage = memoryStorage();
  expect(readPreferredWalletShell(storage)).toBe(DEFAULT_WALLET_SHELL_ID);
  expect(savePreferredWalletShell('svelte', storage).path).toBe('/app');
  expect(readPreferredWalletShell(storage)).toBe('svelte');
  expect(savePreferredWalletShell('ledger', storage).framework).toBe('React');
  expect(readPreferredWalletShell(storage)).toBe('ledger');
  expect(resolveWalletShellUrl('ledger', 'http://localhost:8080')).toBe('http://localhost:8080/ui2/');
  storage.setItem(WALLET_SHELL_PREF_KEY, 'unknown-shell');
  expect(isWalletShellId('unknown-shell')).toBe(false);
  expect(readPreferredWalletShell(storage)).toBe('react');
  expect(getWalletShell('react').path).toBe('/ui/');
  expect(resolveWalletShellUrl('svelte', 'http://localhost:8080')).toBe('http://localhost:8080/app');
  expect(resolveWalletShellUrl('react', 'http://localhost:8080')).toBe('http://localhost:8080/ui/');
});
