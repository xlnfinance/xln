import { broadcastHardResetRequest } from './activeTabLock';

export const RESET_CONFIRMATION = 'DELETE XLN DATA';
export const RESET_WARNING = `This permanently deletes all local XLN data, including encrypted vaults and recovery keys. Make sure you have a working backup. Type ${RESET_CONFIRMATION} to continue.`;

// Only these two application databases and the named canonical Runtime stores
// belong to this reset. BrowserLevel adds "level-js-" to runtime-db-path names.
const DATABASE_NAMES = new Set(['xln-vault-keys-v1', 'xln-runtime-command-journal-v1']);
// A page closed during a backup import leaves the "recovery-stage" store behind.
const RUNTIME_DATABASE =
  /^level-js-db-(?:default|0x[0-9a-f]{40}|recovery-stage-[0-9a-f-]{36})-(?:storage-current|storage-previous|wal|infra|history-views)$/;
// A replacement testnet starts signed out with default settings. Keep credentials and tab coordination.
const RETIRED_DEPLOYMENT_STORAGE_KEYS = new Set([
  'xln-deploy-version',
  'xln-deploy-ephemeral',
  'xln-testnet-storage-schema',
  'xln-network-machine-config-v1',
  'xln-locale',
  'xln-remote-runtime-imports',
  'xln-remote-runtime-import-last-result',
  'xln-watchtower-urls',
  'xln-ui-active-vault',
  'xln-ui-recovery',
  'xln-ui-backups',
  'xln-runtime-adapter-mode',
  'xln-runtime-adapter-ws',
  'xln-entity-tabs',
  'xln-settings',
  'xlnComponentStates',
  'xln-jmachines',
  'xln-time-state',
  'xln-push-wake-registrations-v1',
  'xln-display-name',
  'xln-collateral-policy',
  'xln-hub-join-preference',
  'xln-observer-layout',
  'xln-workspace-layout',
  'xln-view-settings',
  'xln-graph-canonicity',
  'xln-ui-theme',
  'xln-ui-density',
  'xln-ui-tour-progress',
  'xln-ui-kept-terms',
  'xln-ui-guide-visible',
  'xln-ui-guide-dock',
  'xln-ui-usd-per-px',
  'xln-ui-scale-mode',
  'xln-ui-places',
  'xln-ui-hidden-orders',
  'xln-ui-signed-transfers',
  // The name of these records before the wallet kept the signed bytes. Returning browsers still hold it.
  'xln-ui-direct-transfers',
  'xln.wallet.settlement-times.v1',
  'xln-graph-position-overrides-v1',
  'xln-ui-design',
  'xln-ui-glass',
  'xln-ui-pro-mode',
  'xln-ui-route-discovery',
  'xln-wallet-skin',
  'xln-wallet-shell-preference',
  'xln-web-security-banner-dismissed',
  'xln-ui-copilot-threads',
]);
const STORAGE_KEYS = new Set([
  ...RETIRED_DEPLOYMENT_STORAGE_KEYS,
  'xln-vaults',
  'xln-ui-vaults',
  'xln-ui-vaults-damaged',
  'xln-ui-plain-bars',
  'xln-embedded-runtime-seed-v1',
  'xln-runtime-adapter-access',
  'xln-runtime-adapter-key',
  'xln-tab-id',
  'xln-active-tab-owned',
  'xln-inactive-tab-standby',
  'xln-hard-reset',
  'xln-reset-notice',
  'xln-ui-copilot-mode',
  'xln-ui-copilot-width',
  'xln-ui-copilot-provider',
  'xln-ui-copilot-share-context',
  'xln-ui-signed-out-vaults',
  'xln-ui-screen-locked-vault',
  'xln-ui-inactivity-lock-minutes',
  'xln-ui-tutorial',
  'xln-auth-scheme',
  'xln-brainvault-ms-per-shard',
  'xln-brainvault-worker-cap-v1',
  'xln-graph-table-settings',
  'xln-network-view-v1',
  'xln-view-mode',
  'xln.orderbook.price-step-overrides.v1',
]);
const FIRST_OPEN = 'xln-first-testnet-open:';
export const firstTestnetOpenKey = (vaultId: string) => FIRST_OPEN + vaultId;

const STORAGE_PREFIXES = [
  FIRST_OPEN,
  'xln-ui-protection:',
  'xln-password-vault:',
  'xln-onboarding-complete:',
  'xln-remote-runtime-accepted:',
  'xln-runtime-recovery-discovery:',
  'xln-ui-copilot-threads:',
  'xln-ui-copilot-key:',
  'xln-wallet-tutorial-',
];

const RETIRED_DEPLOYMENT_DATABASES = new Set(['xln-runtime-command-journal-v1']);
const RETIRED_DEPLOYMENT_STORAGE_PREFIXES = [
  FIRST_OPEN,
  'xln-ui-protection:',
  'xln-onboarding-complete:',
  'xln-remote-runtime-accepted:',
  'xln-runtime-recovery-discovery:',
  'xln-ui-copilot-threads:',
];

/** Another tab gets this long to close its databases. A deletion that waits for it goes on by itself. */
const OTHER_TAB_WAIT_MS = 5_000;

const deleteIndexedDb = (name: string): Promise<void> =>
  new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error(`RESET_INDEXED_DB_DELETE_FAILED:${name}`));
    request.onblocked = () => {
      setTimeout(() => reject(new Error(`RESET_INDEXED_DB_DELETE_BLOCKED:${name}`)), OTHER_TAB_WAIT_MS);
    };
  });

function clearStorageKeys(storage: Storage, names: ReadonlySet<string>, prefixes: readonly string[]): void {
  const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index));
  for (const key of keys) {
    if (key !== null && (names.has(key) || prefixes.some(prefix => key.startsWith(prefix)))) {
      storage.removeItem(key);
    }
  }
}

async function deleteOwnedDatabases(owned: (name: string) => boolean): Promise<void> {
  if (typeof indexedDB === 'undefined' || typeof indexedDB.databases !== 'function') {
    throw new Error('RESET_INDEXED_DB_ENUMERATION_UNAVAILABLE');
  }
  const databases = await indexedDB.databases();
  await Promise.all(databases.flatMap(({ name }) => (name && owned(name) ? [deleteIndexedDb(name)] : [])));
}

/** The state of one wallet on this device. Its keys, password and name stay. */
export const clearWalletState = (runtimeId: string): Promise<void> =>
  deleteOwnedDatabases(name => RUNTIME_DATABASE.test(name) && name.startsWith(`level-js-db-${runtimeId.toLowerCase()}-`));

export async function clearRetiredTestnetState(): Promise<void> {
  if (typeof window !== 'undefined') {
    broadcastHardResetRequest();
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  await deleteOwnedDatabases(name => RETIRED_DEPLOYMENT_DATABASES.has(name) || RUNTIME_DATABASE.test(name));
  const vaults: unknown = JSON.parse(localStorage.getItem('xln-ui-vaults') ?? '[]');
  for (const storage of [localStorage, sessionStorage]) {
    clearStorageKeys(storage, RETIRED_DEPLOYMENT_STORAGE_KEYS, RETIRED_DEPLOYMENT_STORAGE_PREFIXES);
  }
  // One empty start per saved wallet. The catalog can change before the wallet reopens.
  if (Array.isArray(vaults) && vaults.length > 0) {
    for (const vault of vaults) {
      if (typeof vault?.id !== 'string') continue;
      // The Entity last looked at and the hubs still to be asked belong to the old chain. Everything else is the wallet itself.
      delete vault.entityId;
      delete vault.setup;
      if (vault.kind !== 'remote' && vault.kind !== 'sandbox') localStorage.setItem(firstTestnetOpenKey(vault.id), '1');
    }
    localStorage.setItem('xln-ui-vaults', JSON.stringify(vaults));
  }
}

/**
 * A network with real money never clears by itself. Its owner does it, with the same typed words as the full reset,
 * but keys, passwords and wallet names stay: each saved wallet then starts empty once, as after a testnet reset.
 */
export async function clearReplacedNetwork(confirmation: string): Promise<void> {
  if (confirmation !== RESET_CONFIRMATION) throw new Error('RESET_CONFIRMATION_REQUIRED');
  await clearRetiredTestnetState();
}

export async function clearBrowserRuntimeData(confirmation: string): Promise<void> {
  if (confirmation !== RESET_CONFIRMATION) throw new Error('RESET_CONFIRMATION_REQUIRED');
  await deleteOwnedDatabases(name => DATABASE_NAMES.has(name) || RUNTIME_DATABASE.test(name));
  for (const storage of [localStorage, sessionStorage]) clearStorageKeys(storage, STORAGE_KEYS, STORAGE_PREFIXES);
}
