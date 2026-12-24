import { expect, test } from 'bun:test';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Wallet } from 'ethers';

import type { AttachedPlan } from '../../../../node/orchestrator/j-select/operator-pair';
import type { TowerState } from '../../../../node/orchestrator/orchestrator-types';
import { createWatchtowerChild } from '../../../../node/orchestrator/process/spawn/watchtower';
import { EVM_ANSWER, eventually, evmChain, startFeeChain, TRON, TRON_ANSWER, tronChain } from './fee-chain';

test('the orchestrator shows a tower that cannot stay up as red, and a running one with its fee money', async () => {
  const dbRoot = mkdtempSync(join(tmpdir(), 'xln-tower-child-'));
  const contracts = { depository: `0x${'11'.repeat(20)}` };
  const native = startFeeChain(tronChain(TRON_ANSWER));
  const plan = {
    env: {},
    primary: { chainId: 1, rpc: startFeeChain(evmChain(3n * EVM_ANSWER)), contracts },
    native: { chainId: TRON, rpc: native, tronFullHost: native, tronSolidityHost: native, contracts },
  } as unknown as AttachedPlan;
  // Something else holds the port, so the tower exits at its start.
  const occupant = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('not a tower') });
  process.env['XLN_WATCHTOWER_PRIVATE_KEY'] = Wallet.createRandom().privateKey;
  process.env['XLN_WATCHTOWER_PORT'] = String(occupant.port);
  const tower = createWatchtowerChild({
    plan, dbRoot, publicOrigin: 'http://127.0.0.1:1',
    stopProcess: async proc => {
      if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
      const exited = once(proc, 'exit');
      proc.kill('SIGTERM');
      await exited;
    },
  });
  const polled = (done: (state: TowerState) => boolean): Promise<TowerState> => eventually(async () => {
    await tower.poll();
    return tower.state();
  }, done);
  try {
    tower.start();
    expect(await polled(({ restartCount }) => restartCount > 0)).toEqual({ ok: false, restartCount: 1, fees: [] });

    await tower.stop();
    occupant.stop(true);
    tower.start();
    expect(await polled(({ ok }) => ok)).toEqual({
      ok: true,
      restartCount: 1,
      fees: [
        { chainId: 1, ok: true, answers: 3, failedReads: 0 },
        { chainId: TRON, ok: true, answers: 1, failedReads: 0 },
      ],
    });

    await tower.stop();
    expect(tower.state().ok).toBe(false);
  } finally {
    await tower.stop();
    occupant.stop(true);
    delete process.env['XLN_WATCHTOWER_PRIVATE_KEY'];
    delete process.env['XLN_WATCHTOWER_PORT'];
    rmSync(dbRoot, { recursive: true, force: true });
  }
}, 30_000);
