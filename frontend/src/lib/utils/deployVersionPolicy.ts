import { isDemoNetwork } from '../config/demo-accounts';

export type DeployVersionAction =
  | 'persist-current'
  | 'continue'
  | 'reset-ephemeral-testnet'
  | 'require-recovery';

/** Only the local development stand is disposable without another confirmation. */
export const isDisposableLocalTestnet = (development: boolean, hostname: string): boolean =>
  development && ['localhost', '127.0.0.1', '[::1]'].includes(hostname);

// A missing marker is recoverable only from a complete test-only catalog.
// An explicit protected marker always wins, even on a testnet hostname.
export const isStoredTestnet = (version: string, marker: string | null): boolean => {
  if (marker !== null) return marker === '1';
  if (!/^v[1-9]\d*-([1-9]\d*_[a-f0-9]{12})(\.[1-9]\d*_[a-f0-9]{12})*$/.test(version)) return false;
  const ids = version.slice(version.indexOf('-') + 1).split('.').map(chain => Number(chain.split('_')[0]));
  return new Set(ids).size === ids.length && isDemoNetwork(ids);
};

// Owner decision: before mainnet a new testnet storage format starts empty, without migration.
// Both catalogs must be disposable. Missing markers on existing testnets predate this check.
export function testnetSchemaChanged(
  storage: Pick<Storage, 'getItem' | 'setItem'>,
  current: { version: string; ephemeralTestnet: boolean; storageSchemaVersion?: unknown },
): boolean {
  const schema = current.storageSchemaVersion;
  if (!current.ephemeralTestnet || !isStoredTestnet(current.version, null)
    || typeof schema !== 'number' || !Number.isSafeInteger(schema) || schema < 1) return false;
  const previous = storage.getItem('xln-deploy-version');
  const marker = storage.getItem('xln-deploy-ephemeral');
  if (marker === '0' || (previous && !isStoredTestnet(previous, marker))) return false;
  const key = 'xln-testnet-storage-schema';
  if (previous) return storage.getItem(key) !== String(schema);
  storage.setItem(key, String(schema));
  return false;
}

// A short fingerprint cannot authorize automatic deletion. Offer a user-initiated
// runtime reset only on a disposable test catalog, never over an explicit protection marker.
export function canRestartTestnet(
  storage: Pick<Storage, 'getItem'>,
  current: { version: string; ephemeralTestnet: boolean },
): boolean {
  return current.ephemeralTestnet && isStoredTestnet(current.version, null)
    && storage.getItem('xln-deploy-ephemeral') === null
    && /^v1-[a-f0-9]{12}$/.test(storage.getItem('xln-deploy-version') ?? '');
}

/**
 * A version names `chainId_contracts` for each chain. Only other contracts under a known chain id
 * mean saved state no longer fits; a chain that was added or is no longer offered leaves the rest valid.
 */
const keepsContractsOf = (stored: string, current: string): boolean => {
  const chains = current.slice(current.indexOf('-') + 1).split('.');
  return stored.slice(stored.indexOf('-') + 1).split('.').every(known => {
    const sameId = chains.filter(chain => chain.split('_')[0] === known.split('_')[0]);
    return known.includes('_') && (sameId.length === 0 || sameId.includes(known));
  });
};

export const resolveDeployVersionAction = (
  storedVersion: string,
  currentVersion: string,
  ephemeralTestnet: boolean,
  storedEphemeralTestnet = false,
): DeployVersionAction => {
  if (!storedVersion) return 'persist-current';
  if (storedVersion === currentVersion) return 'continue';
  if (ephemeralTestnet === storedEphemeralTestnet && keepsContractsOf(storedVersion, currentVersion)) return 'persist-current';
  // What a test network left behind has no value, whatever comes after it. Only its own saved mark says that it was one.
  return storedEphemeralTestnet ? 'reset-ephemeral-testnet' : 'require-recovery';
};
