import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RemoteRuntimeAdapter } from '../../core/node/api/runtime-adapter/remote';
import { decodeRuntimeManifestEntries } from '../../core/scripts/operations/hlt/boundary/worker-boundary';
import { decodeCommittedCrossRoutes } from '../../core/scripts/operations/hlt/cross/cross-boundary';
import { readNativeCrossState } from '../../core/scripts/operations/hlt/cross/cross-hub';

/** Read the engine's existing committed projection; never submit a trade here. */
export async function readMarketRoutes(targetHubId: string, hubLabel: string) {
  if (process.env['XLN_HLT_ENGINE'] === 'rust' && hubLabel === 'H1') {
    const origin = new URL(process.env['UI_E2E_BASE_URL'] ?? '');
    if (origin.hostname !== '127.0.0.1' || !origin.port) throw new Error('NATIVE_MARKET_PRIVATE_ORIGIN_REQUIRED');
    const api = `http://127.0.0.1:${Number(origin.port) + 8}`;
    return (await readNativeCrossState(api, targetHubId)).routes;
  }
  return withHubAdapter(hubLabel, async adapter =>
    decodeCommittedCrossRoutes(await adapter.read<unknown>(`entity/${targetHubId}`)),
  );
}

export async function withHubAdapter<T>(
  hubLabel: string,
  read: (adapter: RemoteRuntimeAdapter) => Promise<T>,
): Promise<T> {
  const standRoot = process.env['XLN_RDB_ROOT'];
  const manifestPath = process.env['XLN_RUNTIME_IMPORT_MANIFEST_PATH'] ?? (standRoot ? join(standRoot, 'prod-mesh', 'runtime-import-manifest.json') : null);
  if (!manifestPath) throw new Error('Cross market observation requires a runtime import manifest');
  const manifest: unknown = JSON.parse(
    readFileSync(manifestPath, 'utf8'),
  );
  const entry = decodeRuntimeManifestEntries(manifest).find(candidate => candidate.label === hubLabel);
  if (!entry) throw new Error('Cross market hub runtime unavailable');
  const adapter = new RemoteRuntimeAdapter();
  try {
    await adapter.connect({ mode: 'remote', wsUrl: entry.wsUrl, authKey: entry.token, requestTimeoutMs: 5000 });
    return await read(adapter);
  } finally {
    adapter.disconnect();
  }
}
