export type DeployVersionAction =
  | 'persist-current'
  | 'continue'
  | 'reset-ephemeral-testnet'
  | 'require-recovery';

/** Only the local development stand is disposable without another confirmation. */
export const isDisposableLocalTestnet = (development: boolean, hostname: string): boolean =>
  development && ['localhost', '127.0.0.1', '[::1]'].includes(hostname);

/** A real network names one digest per chain; a chain added later leaves the known ones as they were. */
const servesEveryChainOf = (stored: string, current: string): boolean => {
  const chains = new Set(current.slice(current.indexOf('-') + 1).split('.'));
  return stored.slice(stored.indexOf('-') + 1).split('.').every(chain => chains.has(chain));
};

export const resolveDeployVersionAction = (
  storedVersion: string,
  currentVersion: string,
  ephemeralTestnet: boolean,
  storedEphemeralTestnet = false,
): DeployVersionAction => {
  if (!storedVersion) return 'persist-current';
  if (storedVersion === currentVersion) return 'continue';
  if (ephemeralTestnet === storedEphemeralTestnet && servesEveryChainOf(storedVersion, currentVersion)) return 'persist-current';
  return ephemeralTestnet && storedEphemeralTestnet ? 'reset-ephemeral-testnet' : 'require-recovery';
};
