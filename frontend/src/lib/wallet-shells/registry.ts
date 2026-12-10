/**
 * Shared Wallet Runtime Bridge & Competitive Shell Registry.
 *
 * One canonical browser Runtime, jurisdiction watcher, and storage layer
 * (`/runtime.js` + `/account-worker.js` + IndexedDB/LevelDB) powers multiple
 * independent frontend shells so UX can compete directly without forking core.
 */

export type WalletShellId = 'react' | 'svelte' | 'ledger';

export interface WalletRuntimeBridgeContract {
  readonly version: 1;
  readonly runtimeBundlePath: '/runtime.js';
  readonly accountWorkerPath: '/account-worker.js';
  readonly watcherModel: 'shared-jurisdiction-watcher';
  readonly storageModel: 'browser-level-idb';
  readonly flows: readonly ['pay', 'same-j-swap', 'cross-swap', 'lending'];
}

export interface WalletShellDescriptor {
  readonly id: WalletShellId;
  readonly name: string;
  readonly framework: 'React' | 'Svelte';
  readonly path: '/ui/' | '/app' | '/ui2/';
  readonly switchLabel: string;
  readonly role: 'flagship' | 'competing';
  readonly badge: string;
  readonly summary: string;
}

export const WALLET_RUNTIME_BRIDGE: WalletRuntimeBridgeContract = Object.freeze({
  version: 1,
  runtimeBundlePath: '/runtime.js',
  accountWorkerPath: '/account-worker.js',
  watcherModel: 'shared-jurisdiction-watcher',
  storageModel: 'browser-level-idb',
  flows: Object.freeze(['pay', 'same-j-swap', 'cross-swap', 'lending'] as const),
});

export const WALLET_SHELLS: readonly WalletShellDescriptor[] = Object.freeze([
  Object.freeze({
    id: 'react',
    name: 'XLN Flagship',
    switchLabel: 'React',
    framework: 'React',
    path: '/ui/',
    role: 'flagship',
    badge: 'Flagship',
    summary: 'Clean fintech wallet with unified capacity bar, Pro toggle, and live Watchtower recovery status.',
  }),
  Object.freeze({
    id: 'svelte',
    name: 'XLN Classic',
    switchLabel: 'Svelte',
    framework: 'Svelte',
    path: '/app',
    role: 'competing',
    badge: 'Competing',
    summary: 'Classic Svelte power-user shell running on the exact same Runtime, watcher, and vault storage.',
  }),
  Object.freeze({
    id: 'ledger',
    name: 'XLN Ledger',
    switchLabel: 'Ledger',
    framework: 'React',
    path: '/ui2/',
    role: 'competing',
    badge: 'Ledger',
    summary: 'Account balances, payment capacity and the transaction journal.',
  }),
]);

export const DEFAULT_WALLET_SHELL_ID: WalletShellId = 'react';
export const WALLET_SHELL_PREF_KEY = 'xln-wallet-shell-preference';

export function isWalletShellId(value: unknown): value is WalletShellId {
  return WALLET_SHELLS.some(shell => shell.id === value);
}

export function getWalletShell(id: WalletShellId): WalletShellDescriptor {
  const match = WALLET_SHELLS.find(shell => shell.id === id);
  if (!match) throw new Error(`WALLET_SHELL_UNKNOWN:${id}`);
  return match;
}

export function readPreferredWalletShell(storage?: Pick<Storage, 'getItem'>): WalletShellId {
  const target = storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
  if (!target) return DEFAULT_WALLET_SHELL_ID;
  const stored = target.getItem(WALLET_SHELL_PREF_KEY);
  return isWalletShellId(stored) ? stored : DEFAULT_WALLET_SHELL_ID;
}

export function savePreferredWalletShell(
  id: WalletShellId,
  storage?: Pick<Storage, 'setItem'>,
): WalletShellDescriptor {
  const shell = getWalletShell(id);
  const target = storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
  target?.setItem(WALLET_SHELL_PREF_KEY, shell.id);
  return shell;
}

export function resolveWalletShellUrl(id: WalletShellId, origin?: string): string {
  const shell = getWalletShell(id);
  if (!origin) return shell.path;
  return new URL(shell.path, origin).href;
}
