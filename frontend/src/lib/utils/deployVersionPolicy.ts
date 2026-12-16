export type DeployVersionAction =
  | 'persist-current'
  | 'continue'
  | 'reset-ephemeral-testnet'
  | 'require-recovery';

/** Only the local development stand is disposable without another confirmation. */
export const isDisposableLocalTestnet = (development: boolean, hostname: string): boolean =>
  development && ['localhost', '127.0.0.1', '[::1]'].includes(hostname);

/**
 * A real network names `chainId_contracts` for each chain. Only other contracts under a known chain id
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
  return ephemeralTestnet && storedEphemeralTestnet ? 'reset-ephemeral-testnet' : 'require-recovery';
};
