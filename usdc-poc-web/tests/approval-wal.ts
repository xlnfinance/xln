import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import { Transaction } from 'ethers';
import {
  closeRuntimeDb,
  getPersistedLatestHeight,
  loadEnvFromStorageByReplay,
  readPersistedFrameJournal,
} from '../../core/runtime';
import type { ProbeConfig } from '../../.scratch/usdc-poc-metamask-only/watcher-prototype/worker';
import { payload, snapshot } from '../../.scratch/usdc-poc-metamask-only/watcher-prototype/scan';
import { isolatedEnv, spawnBun } from './hosted-daemon';

async function readWires(config: ProbeConfig, after: number) {
  const restored = await loadEnvFromStorageByReplay(config.runtimeId, null);
  assert(restored, 'Original hosted WAL is missing');
  const { env } = restored;
  try {
    const state = snapshot(env, config);
    assert(!state.walletKeyPresent);
    assert.equal(await getPersistedLatestHeight(env), state.walHeight);
    const approvals = [];
    const deposits = [];
    for (let height = after + 1; height <= state.walHeight; height++) {
      const journal = await readPersistedFrameJournal(env, height);
      assert(journal);
      for (const tx of journal.runtimeInput.runtimeTxs) {
        if (tx.type === 'recordEvmWalletApproval') approvals.push({ height, ...tx.data });
        if (tx.type === 'recordJPreparedTransaction') deposits.push({ height, ...tx.data });
      }
    }
    return { height: state.walHeight, approvals, deposits };
  } finally {
    await closeRuntimeDb(env);
  }
}

export function evidenceFromWires(wires: Awaited<ReturnType<typeof readWires>>) {
  return {
    ...wires,
    approvals: wires.approvals.map(({ rawTransaction, ...record }) => ({
      ...record,
      bytes: (rawTransaction.length - 2) / 2,
      hash: Transaction.from(rawTransaction).hash,
    })),
    deposits: wires.deposits.map(({ rawTransaction, ...record }) => ({
      ...record,
      bytes: (rawTransaction.length - 2) / 2,
      hash: Transaction.from(rawTransaction).hash,
    })),
  };
}

export async function inspectWires(directory: string, config: ProbeConfig, after: number) {
  const child = spawnBun([join(import.meta.dir, 'approval-wal.ts')], {
    ...isolatedEnv(directory),
    XLN_APPROVAL_INSPECTION: JSON.stringify({ config, after }),
  });
  const [out, error, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  assert.equal(code, 0, `Original WAL inspection\n${out}\n${error}`);
  return payload<Awaited<ReturnType<typeof readWires>>>(out, 'APPROVAL_WAL');
}

if (import.meta.main) {
  const input = process.env['XLN_APPROVAL_INSPECTION'];
  assert(input);
  const { config, after } = JSON.parse(input) as { config: ProbeConfig; after: number };
  console.log(`APPROVAL_WAL ${JSON.stringify(await readWires(config, after))}`);
}
