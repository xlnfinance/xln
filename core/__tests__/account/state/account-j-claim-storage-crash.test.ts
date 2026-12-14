import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync } from 'fs';
import { join } from 'path';

import {
  closeInfraDb,
  closeRuntimeDb,
  createEmptyEnv,
  getRuntimeWalDb,
  getRuntimeStorageDb,
  loadEnvFromDB,
} from '../../../runtime';
import { deriveSignerAddressSync } from '../../../account/crypto';
import {
  createAccountJClaimProof,
  verifyAccountJClaimProof,
} from '../../../account/j-claims/j-claim-accumulator';
import { getAccountJClaimNodeStore } from '../../../entity/account/account-j-claim-node-store';
import { generateLazyEntityId } from '../../../entity/factory';
import { canonicalJurisdictionEventsHash } from '../../../jurisdiction/machine/event-observation';
import { dbRootPath } from '../../../runtime/replica/platform';
import { decodeBuffer, encodeBuffer } from '../../../node/storage/codec/codec';
import { keyAccountJClaimPathNode, keyLiveAccount } from '../../../node/storage/keys';
import { hydrateAccountJClaimRootNodesFromStorage } from '../../../node/storage/read/read';
import { readAccountStorageLayout } from '../../../node/storage/schema/account-layout';
import { validatePersistedAccountJClaimPathNode } from '../../../node/storage/schema/authoritative-schema';
import type { AccountJClaimNode, AccountJClaimRecord } from '../../../types/finance/account-j-claims';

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
    test(`publishes Account root and path-keyed nodes atomically across SIGKILL ${boundary}`, async () => {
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
        const side = account.state.leftEntity === entityId ? 'left' as const : 'right' as const;
        const state = side === 'left' ? account.state.leftPendingJClaims : account.state.rightPendingJClaims;
        const expectedCount = boundary === 'before-authoritative-history-commit' ? 0n : 1n;
        expect(state.count).toBe(expectedCount);
        if (expectedCount === 0n) return;

        const restoredNode = getAccountJClaimNodeStore(restored).get(state.root);
        if (!restoredNode || restoredNode.type !== 'leaf') {
          throw new Error('ACCOUNT_J_CRASH_RESTORED_LEAF_MISSING');
        }
        const record: AccountJClaimRecord = restoredNode.record;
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
        expect(record).toMatchObject({
          side,
          jHeight: 7,
          jBlockHash: `0x${'41'.repeat(32)}`,
          eventsHash: expectedEventsHash,
        });
        const proof = createAccountJClaimProof(getAccountJClaimNodeStore(restored), state.root, record);
        expect(verifyAccountJClaimProof(state.root, record, proof)).toEqual({ status: 'member', record });

        const historyDb = getRuntimeWalDb(restored);
        const pathKey = keyAccountJClaimPathNode(
          entityId,
          counterpartyId,
          side === 'left' ? 0 : 1,
          { kind: 'leaf', key: restoredNode.key },
        );
        const persistedRow = validatePersistedAccountJClaimPathNode(
          decodeBuffer(await historyDb.get(pathKey)),
        );
        const persistedNode = persistedRow.node;
        const accountDoc = await readAccountStorageLayout(
          historyDb,
          entityId,
          counterpartyId,
          keyLiveAccount(entityId, counterpartyId),
        );
        if (!accountDoc) throw new Error('ACCOUNT_J_CRASH_PERSISTED_ACCOUNT_MISSING');
        expect(
          side === 'left'
            ? accountDoc.doc.state.leftPendingJClaims
            : accountDoc.doc.state.rightPendingJClaims,
        ).toEqual(state);
        expect(persistedNode).toEqual(getAccountJClaimNodeStore(restored).get(state.root));

        if (boundary === 'after-current-cache-commit') {
          const currentDb = getRuntimeStorageDb(restored);
          const original = await currentDb.get(pathKey);
          const missingBatch = currentDb.batch();
          if (typeof missingBatch.del !== 'function') throw new Error('ACCOUNT_J_CRASH_DB_DELETE_UNSUPPORTED');
          missingBatch.del(pathKey);
          await missingBatch.write();
          await expect(hydrateAccountJClaimRootNodesFromStorage(
            createEmptyEnv(`${seed}:missing`),
            currentDb,
            [{ entityId, counterpartyId, side: side === 'left' ? 0 : 1, state }],
          )).rejects.toThrow(`ACCOUNT_J_CLAIM_PATH_NODE_MISSING:${state.root}`);

          const corruptNode: AccountJClaimNode = persistedNode.type === 'leaf'
            ? {
                ...persistedNode,
                record: { ...persistedNode.record, eventsHash: `0x${'ff'.repeat(32)}` },
              }
            : { ...persistedNode, bit: (persistedNode.bit + 1) % 256 };
          const corruptBatch = currentDb.batch();
          corruptBatch.put(pathKey, encodeBuffer({ ...persistedRow, node: corruptNode }));
          await corruptBatch.write();
          await expect(hydrateAccountJClaimRootNodesFromStorage(
            createEmptyEnv(`${seed}:corrupt`),
            currentDb,
            [{ entityId, counterpartyId, side: side === 'left' ? 0 : 1, state }],
          )).rejects.toThrow('ACCOUNT_J_CLAIM_PATH_NODE_CORRUPT');

          const restoreBatch = currentDb.batch();
          restoreBatch.put(pathKey, original);
          await restoreBatch.write();
        }
      } finally {
        await closeRuntimeDb(restored);
        await closeInfraDb(restored);
      }
    }, 60_000);
  }
});
