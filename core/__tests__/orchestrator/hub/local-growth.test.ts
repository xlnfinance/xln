import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startLocalGrowth } from '../../../node/orchestrator/mesh/local-growth';
import { parseArgs } from '../../../node/orchestrator/orchestrator-config';

test('growth is opt-in and limited to the local three-hub Anvil mesh', () => {
  const prior = process.env['USE_ANVIL'];
  const args = ['--local-growth', '--mm', '--rpc-url', 'http://127.0.0.1:8545'];
  try {
    process.env['USE_ANVIL'] = 'false';
    expect(parseArgs(['--mm']).localGrowth).toBe(false);
    expect(() => parseArgs(args)).toThrow('LOCAL_GROWTH_REQUIRES_LOOPBACK_ANVIL');
    process.env['USE_ANVIL'] = 'true';
    expect(parseArgs(args).localGrowth).toBe(true);
    expect(() => parseArgs(['--local-growth'])).toThrow('LOCAL_GROWTH_REQUIRES_THREE_HUBS_AND_MM');
    for (const flags of [['--host', '0.0.0.0'], ['--relay-url', 'wss://relay.invalid'], ['--rpc2-url', 'https://chain.invalid']]) {
      expect(() => parseArgs([...args, ...flags])).toThrow('LOCAL_GROWTH_REQUIRES_LOOPBACK_ANVIL');
    }
  } finally {
    if (prior === undefined) delete process.env['USE_ANVIL'];
    else process.env['USE_ANVIL'] = prior;
  }
});

test('three backup towers on one host bind different ports, identify themselves and close cleanly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'xln-local-growth-'));
  const growth = await startLocalGrowth(root, [], []);
  try {
    const { towers } = growth.info;
    expect(growth.info.sharedOperator).toBe(true);
    expect(towers.map(t => t.towerId)).toEqual(['WT1', 'WT2', 'WT3']);
    expect(new Set(towers.map(t => t.signerAddress)).size).toBe(3);
    expect(new Set(towers.map(t => t.url)).size).toBe(3);
    for (const { url, towerId, signerAddress, mode } of towers) {
      expect(mode).toBe('backup');
      const response = await fetch(url + '/api/tower/healthz');
      expect(response.ok).toBe(true);
      expect(await response.json()).toMatchObject({ towerId, signerAddress, ok: true, sweep: { enabled: false } });
    }
  } finally {
    await growth.stop();
    rmSync(root, { recursive: true, force: true });
  }
  for (const tower of growth.info.towers) {
    const port = Number(new URL(tower.url).port);
    const probe = Bun.serve({ hostname: '127.0.0.1', port, fetch: () => new Response() });
    expect(probe.port).toBe(port);
    probe.stop(true);
  }
});
