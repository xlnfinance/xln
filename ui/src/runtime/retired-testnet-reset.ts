import { clearRetiredTestnetState } from '../../../frontend/src/lib/utils/control/resetBrowserData';
import { canRestartTestnet, isDisposableLocalTestnet, isStoredTestnet, resolveDeployVersionAction, testnetSchemaChanged } from '../../../frontend/src/lib/utils/deployVersionPolicy';

const DEPLOY_VERSION_KEY = 'xln-deploy-version';
const DEPLOY_EPHEMERAL_KEY = 'xln-deploy-ephemeral';

export type DeployVersionState = Readonly<{
  version: string;
  ephemeralTestnet: boolean;
  storageSchemaVersion?: unknown;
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
    storageSchemaVersion: root['storageSchemaVersion'],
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
  restart?: TestnetRestart,
): Promise<RetiredTestnetPreflight> => {
  if (!current || !storage) return { ephemeralTestnet: false, resetPerformed: false };

  const storedVersion = String(storage.getItem(DEPLOY_VERSION_KEY) || '').trim();
  const storedEphemeral = isStoredTestnet(storedVersion, storage.getItem(DEPLOY_EPHEMERAL_KEY));
  const action = testnetSchemaChanged(storage, current) ? 'reset-ephemeral-testnet' : resolveDeployVersionAction(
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
  // Without a saved wallet there is nothing to recover, so nobody is asked.
  if (action === 'require-recovery' && !['[]', null].includes(storage.getItem('xln-ui-vaults'))) {
    if (!canRestartTestnet(storage, current)) {
      throw new Error(`DEPLOY_VERSION_CHANGED_REQUIRES_RECOVERY: Deploy version changed from ${storedVersion} to ${current.version}`);
    }
    if (restart?.from !== storedVersion || restart.to !== current.version) {
      throw new TestnetRestart(storedVersion, current.version);
    }
  }

  await clearRetiredState();
  // Commit the schema with the catalog after cleanup so a contract reset cannot trigger a second reset.
  const schema = current.storageSchemaVersion;
  if (typeof schema === 'number' && Number.isSafeInteger(schema) && schema > 0) {
    storage.setItem('xln-testnet-storage-schema', String(schema));
  }
  storage.setItem(DEPLOY_VERSION_KEY, current.version);
  storage.setItem(DEPLOY_EPHEMERAL_KEY, current.ephemeralTestnet ? '1' : '0');
  return { ephemeralTestnet: current.ephemeralTestnet, resetPerformed: true, version: current.version };
};

export class TestnetRestart extends Error {
  constructor(readonly from: string, readonly to: string) {
    super('Testnet updated. Your wallet keys stay on this device.');
  }
}

/**
 * Compare the network this server names with the one this browser last used, once per discovery.
 * A retired valueless testnet loses its local state and keeps its keys (owner 2026-11-14). A real
 * network never resets a saved wallet by itself: it fails here, and the wallet still opens from its
 * own state, because its money stays in the contracts it signed for, until its owner clears it.
 */
export async function reconcileRetiredTestnetPayload(
  payload: unknown,
  context: Readonly<{ development: boolean; hostname: string }>,
  deps: RetiredTestnetDeps = {},
  restart?: TestnetRestart,
): Promise<RetiredTestnetPreflight> {
  const storage = deps.storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
  const current = parseDeployVersionPayload(payload, context.development, context.hostname);
  return applyDeployVersionState(current, storage, deps.clearRetiredState ?? clearRetiredTestnetState, restart);
}
