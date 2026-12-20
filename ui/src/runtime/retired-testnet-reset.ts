import { clearRetiredTestnetState } from '../../../frontend/src/lib/utils/control/resetBrowserData';
import { isDisposableLocalTestnet, isStoredTestnet, resolveDeployVersionAction } from '../../../frontend/src/lib/utils/deployVersionPolicy';

const DEPLOY_VERSION_KEY = 'xln-deploy-version';
const DEPLOY_EPHEMERAL_KEY = 'xln-deploy-ephemeral';

export type DeployVersionState = Readonly<{
  version: string;
  ephemeralTestnet: boolean;
}>;

type RetiredTestnetDeps = Readonly<{
  clearRetiredState?: () => Promise<void>;
  storage?: Pick<Storage, 'getItem' | 'setItem'>;
}>;

const parseDeployVersionPayload = (
  payload: unknown,
  development: boolean,
  hostname: string,
): DeployVersionState | null => {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const root = payload as Record<string, unknown>;
  const version = String(root['deployVersion'] || root['networkVersion'] || root['version'] || '').trim();
  if (!version) return null;
  return {
    version,
    ephemeralTestnet: root['ephemeralTestnet'] === true || isDisposableLocalTestnet(development, hostname),
  };
};

export type RetiredTestnetPreflight = Readonly<{
  ephemeralTestnet: boolean;
  resetPerformed: boolean;
  version?: string;
}>;

const applyDeployVersionState = async (
  current: DeployVersionState | null,
  storage: Pick<Storage, 'getItem' | 'setItem'> | undefined,
  clearRetiredState: () => Promise<void>,
): Promise<RetiredTestnetPreflight> => {
  if (!current || !storage) return { ephemeralTestnet: false, resetPerformed: false };

  const storedVersion = String(storage.getItem(DEPLOY_VERSION_KEY) || '').trim();
  const storedEphemeral = isStoredTestnet(storedVersion, storage.getItem(DEPLOY_EPHEMERAL_KEY));
  const action = resolveDeployVersionAction(
    storedVersion,
    current.version,
    current.ephemeralTestnet,
    storedEphemeral,
  );
  if (action === 'persist-current') {
    storage.setItem(DEPLOY_VERSION_KEY, current.version);
    storage.setItem(DEPLOY_EPHEMERAL_KEY, current.ephemeralTestnet ? '1' : '0');
    return { ephemeralTestnet: current.ephemeralTestnet, resetPerformed: false, version: current.version };
  }
  if (action === 'continue') {
    return { ephemeralTestnet: current.ephemeralTestnet, resetPerformed: false, version: current.version };
  }
  if (action === 'reset-ephemeral-testnet') {
    await clearRetiredState();
    storage.setItem(DEPLOY_VERSION_KEY, current.version);
    storage.setItem(DEPLOY_EPHEMERAL_KEY, '1');
    return { ephemeralTestnet: true, resetPerformed: true, version: current.version };
  }
  throw new Error(
    `DEPLOY_VERSION_CHANGED_REQUIRES_RECOVERY: Deploy version changed from ${storedVersion} to ${current.version}. `
    + 'Review recovery coverage before resetting local data.',
  );
};

/**
 * Compare the network this server names with the one this browser last used, once per discovery.
 * A retired valueless testnet loses its local state and keeps its keys (owner 2026-11-14). A real
 * network never resets by itself: it fails here, and a wallet saved on this device still opens
 * from its own state, because its money stays in the contracts it signed for.
 */
export async function reconcileRetiredTestnetPayload(
  payload: unknown,
  context: Readonly<{ development: boolean; hostname: string }>,
  deps: RetiredTestnetDeps = {},
): Promise<RetiredTestnetPreflight> {
  const storage = deps.storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
  const current = parseDeployVersionPayload(payload, context.development, context.hostname);
  return applyDeployVersionState(current, storage, deps.clearRetiredState ?? clearRetiredTestnetState);
}

export const RESET_CONFIRMATION_PHRASE = 'DELETE XLN DATA';

export const isDeployVersionMismatchError = (message: string | null | undefined): boolean =>
  Boolean(message && message.includes('DEPLOY_VERSION_CHANGED_REQUIRES_RECOVERY'));

type ResetStorageDeps = Readonly<{
  confirmPhrase: string;
  clearRetiredState?: () => Promise<void>;
  storage?: Pick<Storage, 'removeItem'>;
}>;

/** Clear local runtime IndexedDB stores and deploy markers once confirmed, preserving saved vault entries. */
export async function resetLocalRuntimeStorage(deps: ResetStorageDeps): Promise<void> {
  if (deps.confirmPhrase !== RESET_CONFIRMATION_PHRASE) {
    throw new Error('RESET_CONFIRMATION_REQUIRED');
  }
  const storage = deps.storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
  await (deps.clearRetiredState ?? clearRetiredTestnetState)();
  storage?.removeItem(DEPLOY_VERSION_KEY);
  storage?.removeItem(DEPLOY_EPHEMERAL_KEY);
}
