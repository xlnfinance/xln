import { clearRetiredTestnetState } from '../../../frontend/src/lib/utils/control/resetBrowserData';
import { isDisposableLocalTestnet, resolveDeployVersionAction } from '../../../frontend/src/lib/utils/deployVersionPolicy';

const DEPLOY_VERSION_KEY = 'xln-deploy-version';
const DEPLOY_EPHEMERAL_KEY = 'xln-deploy-ephemeral';

export type DeployVersionState = Readonly<{
  version: string;
  ephemeralTestnet: boolean;
}>;

type RetiredTestnetDeps = Readonly<{
  fetchDeployVersion?: () => Promise<DeployVersionState | null>;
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

const defaultFetchDeployVersion = async (): Promise<DeployVersionState | null> => {
  if (typeof window === 'undefined' || typeof fetch !== 'function') return null;
  try {
    const url = new URL(`/api/jurisdictions?ts=${Date.now()}`, window.location.origin);
    const response = await fetch(url, {
      cache: 'no-store',
      headers: { 'cache-control': 'no-cache, no-store, must-revalidate', pragma: 'no-cache' },
    });
    if (!response.ok) return null;
    const contentType = String(response.headers.get('content-type') || '').toLowerCase();
    if (!contentType.includes('json')) return null;
    return parseDeployVersionPayload(await response.json(), Boolean(import.meta.env?.DEV), window.location.hostname);
  } catch {
    return null;
  }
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
  const storedEphemeral = storage.getItem(DEPLOY_EPHEMERAL_KEY) === '1';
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
 * Reconcile an already-fetched `/api/jurisdictions` payload once during stack discovery,
 * avoiding a duplicate HTTP round-trip inside `connectEmbedded`.
 */
export async function reconcileRetiredTestnetPayload(
  payload: unknown,
  context: Readonly<{ development: boolean; hostname: string }>,
  deps: Pick<RetiredTestnetDeps, 'clearRetiredState' | 'storage'> = {},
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

/**
 * Mirror Svelte's keys-preserving reset for retired valueless testnets (owner 2026-11-14).
 * Real-funds chains (`ephemeralTestnet === false`) never auto-reset and throw loudly
 * so the user reviews recovery coverage before touching local state.
 */
export async function reconcileRetiredTestnetBeforeConnect(
  deps: RetiredTestnetDeps = {},
): Promise<RetiredTestnetPreflight> {
  const storage = deps.storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
  const current = await (deps.fetchDeployVersion ?? defaultFetchDeployVersion)();
  return applyDeployVersionState(current, storage, deps.clearRetiredState ?? clearRetiredTestnetState);
}
