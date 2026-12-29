import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHubSpawner, type HubSpawnerDeps } from '../../../node/orchestrator/process/spawn/hub';
import type { HubChild } from '../../../node/orchestrator/orchestrator-types';

test('a Hub whose process cannot start is a refused spawn, never an uncaught error of the orchestrator', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xln-hub-spawn-'));
  const path = process.env['PATH'];
  const child = {
    name: 'H1', engine: 'typescript', region: 'local', signerLabel: 'h1', apiPort: 1, publicPort: 1,
    dbPath: join(root, 'h1'), deployTokens: false, proc: null, restartTimer: null,
  } as unknown as HubChild;
  const spawnHub = createHubSpawner({
    args: { host: '127.0.0.1', publicWsBaseUrl: 'ws://127.0.0.1', rpcUrl: 'http://127.0.0.1:1', rpcUrls: [], manualDisputeHub: '' },
    relayUrl: 'ws://127.0.0.1:1', shardJurisdictionsPath: join(root, 'jurisdictions.json'), orchestratorOwnerId: 'test',
    startupTimeoutMs: 1_000, getHubIdentities: () => [], getMarketMakerIdentities: () => [], buildSecondaryRpcArgs: () => [],
    buildRpcChildEnv: () => ({}), managedSpecForHub: () => ({}), reapStaleHubProcess: async () => {},
    resetSupervisedChildForSpawn: () => {},
  } as unknown as HubSpawnerDeps);
  try {
    // No `bun` can be found here, so the operating system refuses the start.
    process.env['PATH'] = root;
    await expect(spawnHub(child)).rejects.toThrow('H1_SPAWN_FAILED_NO_PID');
    // The error event comes a tick later. Without a listener it is uncaught and fails this test.
    expect(child.proc?.listenerCount('error')).toBe(1);
    await new Promise(resolve => setTimeout(resolve, 50));
  } finally {
    process.env['PATH'] = path;
    rmSync(root, { recursive: true, force: true });
  }
});
