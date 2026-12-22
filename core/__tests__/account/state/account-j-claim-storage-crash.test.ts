import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync } from 'fs';
import { join } from 'path';

import {
  closeInfraDb,
  closeRuntimeDb,
  getRuntimeWalDb,
  getRuntimeStorageDb,
  loadEnvFromDB,
} from '../../../runtime';
import { deriveSignerAddressSync } from '../../../account/crypto';
import { generateLazyEntityId } from '../../../entity/factory';
import { canonicalJurisdictionEventsHash } from '../../../jurisdiction/machine/event-observation';
import { dbRootPath } from '../../../runtime/replica/platform';
import { keyLiveAccount } from '../../../node/storage/keys';
import { readAccountStorageLayout } from '../../../node/storage/schema/account-layout';

const fixture = join(import.meta.dir, '../../fixtures/storage/account-j-claim-storage-crash-child.ts');
const namespaces: Array<{ dbRoot: string; runtimeId: string }> = [];

const cleanupRuntimeStorage = (dbRoot: string, runtimeId: string): void => {
  const namespacePath = join(dbRoot, runtimeId);
  rmSync(namespacePath, { recursive: true, force: true });
  rmSync(`${namespacePath}-storage-current`, { recursive: true, force: true });
  rmSync(`${namespacePath}-storage-previous`, { recursive: true, force: true });
  rmSync(`${namespacePath}-wal`, { recursive: true, force: true });
  rmSync(`${namespacePath}-events`, { recursive: true, force: true });
  rmSync(`${namespacePath}-infra`, { recursive: true, force: true });
};

afterEach(() => {
  while (namespaces.length > 0) {
    const namespace = namespaces.pop()!;
    cleanupRuntimeStorage(namespace.dbRoot, namespace.runtimeId);
  }
});

describe('Account J-claim real storage crash recovery', () => {
  for (const boundary of [
    'before-authoritative-history-commit',
    'after-authoritative-commit',
    'after-current-cache-commit',
  ] as const) {
    test(`publishes a pending J-claim with its Account atomically across SIGKILL ${boundary}`, async () => {
      const dbRoot = dbRootPath;
      mkdirSync(dbRoot, { recursive: true });
      const seed = `account J path crash ${process.pid} ${boundary} deterministic seed`;
      const runtimeId = deriveSignerAddressSync(seed, '1').toLowerCase();
      const entityId = generateLazyEntityId([runtimeId], 1n).toLowerCase();
      const counterpartySigner = deriveSignerAddressSync(seed, '2').toLowerCase();
      const counterpartyId = generateLazyEntityId([counterpartySigner], 1n).toLowerCase();
      namespaces.push({ dbRoot, runtimeId });
      cleanupRuntimeStorage(dbRoot, runtimeId);

      const child = Bun.spawn({
        cmd: [process.execPath, fixture, seed, boundary],
        cwd: join(import.meta.dir, '..', '..', '..', '..'),
        env: { ...process.env, XLN_DB_PATH: dbRoot },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const exitCode = await child.exited;
      const stdout = await new Response(child.stdout).text();
      const stderr = await new Response(child.stderr).text();
      expect(exitCode, `${stdout}\n${stderr}`).toBe(137);
      expect(child.signalCode, `${stdout}\n${stderr}`).toBe('SIGKILL');

      const restored = await loadEnvFromDB(runtimeId, seed);
      if (!restored) throw new Error('ACCOUNT_J_CRASH_RESTORE_MISSING');
      try {
        const replica = Array.from(restored.state.eReplicas.values()).find((candidate) => candidate.entityId === entityId);
        const account = replica?.state.accounts.get(counterpartyId);
        if (!account) throw new Error('ACCOUNT_J_CRASH_RESTORED_ACCOUNT_MISSING');
        const pending = account.state.pendingJClaims;
        expect(pending.size).toBe(boundary === 'before-authoritative-history-commit' ? 0 : 1);
        if (pending.size === 0) return;

        const expectedEventsHash = canonicalJurisdictionEventsHash([{
          type: 'AccountSettled',
          data: {
            leftEntity: account.state.leftEntity,
            rightEntity: account.state.rightEntity,
            tokenId: 1,
            leftReserve: '0',
            rightReserve: '0',
            collateral: '0',
            ondelta: '0',
            nonce: 1,
          },
        }]);
        const claim = {
          claimedByLeft: account.state.leftEntity === entityId,
          jBlockHash: `0x${'41'.repeat(32)}`,
          eventsHash: expectedEventsHash,
        };
        expect([...pending.entries()]).toEqual([[7, claim]]);

        // The WAL and the current DB both carry the same claim row.
        const databases = boundary === 'after-current-cache-commit'
          ? [getRuntimeWalDb(restored), getRuntimeStorageDb(restored)]
          : [getRuntimeWalDb(restored)];
        for (const db of databases) {
          const layout = await readAccountStorageLayout(db, entityId, counterpartyId, keyLiveAccount(entityId, counterpartyId));
          if (!layout) throw new Error('ACCOUNT_J_CRASH_PERSISTED_ACCOUNT_MISSING');
          expect([...layout.doc.state.pendingJClaims.entries()]).toEqual([[7, claim]]);
        }
      } finally {
        await closeRuntimeDb(restored);
        await closeInfraDb(restored);
      }
    }, 60_000);
  }
});
