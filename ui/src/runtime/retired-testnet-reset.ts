import { clearRetiredTestnetState } from '../../../frontend/src/lib/utils/control/resetBrowserData';
import { isDisposableLocalTestnet, resolveDeployVersionAction } from '../../../frontend/src/lib/utils/deployVersionPolicy';
import { parseStorageSchemaMismatch } from '../../../frontend/src/lib/utils/recovery/storageSchemaRecovery';

const DEPLOY_VERSION_KEY = 'xln-deploy-version';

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
  const action = resolveDeployVersionAction(storedVersion, current.version, current.ephemeralTestnet);
  if (action === 'persist-current') {
    storage.setItem(DEPLOY_VERSION_KEY, current.version);
    return { ephemeralTestnet: current.ephemeralTestnet, resetPerformed: false, version: current.version };
  }
  if (action === 'continue') {
    return { ephemeralTestnet: current.ephemeralTestnet, resetPerformed: false, version: current.version };
  }
  if (action === 'reset-ephemeral-testnet') {
    await clearRetiredState();
    storage.setItem(DEPLOY_VERSION_KEY, current.version);
    return { ephemeralTestnet: true, resetPerformed: true, version: current.version };
  }
  throw new Error(
    `DEPLOY_VERSION_CHANGED_REQUIRES_RECOVERY: deploy version changed from ${storedVersion} to ${current.version}. `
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

/**
 * When embedded storage boot fails with a schema mismatch on a valueless testnet,
 * drop only the retired Runtime stores while preserving vault keys and passwords.
 * Real-funds chains stay fail-closed and rethrow the original error.
 */
export async function resetRetiredTestnetOnSchemaMismatch(
  error: unknown,
  ephemeralTestnet: boolean,
  clearRetiredState: () => Promise<void> = clearRetiredTestnetState,
): Promise<boolean> {
  if (!ephemeralTestnet || !parseStorageSchemaMismatch(error)) return false;
  await clearRetiredState();
  return true;
}
