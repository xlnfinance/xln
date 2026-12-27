#!/usr/bin/env bun
/**
 * Audits a copied exchange ledger and compares it with the copied store of its daemon. XLN_DB_PATH names the folder of
 * that store, private stdin holds the daemon's seed. Opening a database can change its files, so this must never run on
 * the live ones.
 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { assertLedgerFitsDaemon, journalHeight } from '../../../../custody/journal';
import { reconcile } from '../../../../custody/reconcile';
import { CustodyStore } from '../../../../custody/store';
import {
  closeInfraDb, closeRuntimeDb, createEmptyEnv, getPersistedLatestHeight, readPersistedRuntimeActivityJournals,
} from '../../../runtime';
import { safeStringify } from '../../../protocol/serialization';
import { errorMessage } from '../../../support/boundary-guards';
import { readInheritedChildSecrets } from '../../../support/process/child-secrets';
import type { FrameLogEntry } from '../../../types/logging';

// One read of the event history covers at most this many frames.
const PAGE = 500;

/** A stored frame holds no events. They are in the event history beside it, which a replay with the seed completes. */
const readLogs = async (
  runtimeId: string, seed: string, cursor: number,
): Promise<{ height: number; logs: FrameLogEntry[] }> => {
  const env = createEmptyEnv(seed);
  env.runtimeId = runtimeId;
  env.dbNamespace = runtimeId;
  try {
    const height = await getPersistedLatestHeight(env);
    const logs: FrameLogEntry[] = [];
    for (let from = cursor + 1; from <= height; from += PAGE) {
      const to = Math.min(height, from + PAGE - 1);
      for await (const frame of readPersistedRuntimeActivityJournals(env, from, to)) {
        if (!frame) throw new Error(`CUSTODY_COPY_DAEMON_FRAMES_MISSING:${from}-${to}`);
        logs.push(...frame.logs);
      }
    }
    return { height, logs };
  } finally {
    await closeRuntimeDb(env);
    await closeInfraDb(env);
  }
};

const main = async (): Promise<void> => {
  const [runtimeId, ledger] = process.argv.slice(2);
  const seed = readInheritedChildSecrets()['runtimeSeed'];
  if (!runtimeId || !ledger || !seed) {
    throw new Error('CUSTODY_COPY_USAGE:<daemon runtime id> <custody.sqlite>, with the runtimeSeed on private stdin');
  }
  const store = new CustodyStore(ledger, { create: false });
  try {
    const siblingRegistry = join(dirname(ledger), 'jurisdictions.json');
    const registryOverride = !process.env['XLN_JURISDICTIONS_PATH']?.trim() && existsSync(siblingRegistry)
      ? siblingRegistry
      : undefined;
    const { ok, mode } = reconcile(store.db, registryOverride);
    const cursor = journalHeight(store);
    const { height, logs } = await readLogs(runtimeId, seed, cursor);
    assertLedgerFitsDaemon(store, height, logs);
    console.log(safeStringify({
      mode, withdrawalsResolved: ok, ledgerReadThrough: cursor, daemonHeight: height, daemonEvents: logs.length,
    }));
  } finally {
    store.close();
  }
};

main().then(
  () => process.exit(0),
  error => {
    console.error(`check-custody-copy failed: ${errorMessage(error)}`);
    process.exit(1);
  },
);
