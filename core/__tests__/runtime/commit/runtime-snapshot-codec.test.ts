import { describe, expect, test } from 'bun:test';

import { createEmptyEnv } from '../../../runtime';
import {
  buildCanonicalEnvSnapshot,
  buildCanonicalEntityReplicaSnapshot,
  buildDurableRuntimeMachineSnapshot,
  hydratePersistedEntityReplicaSnapshot,
  restoreDurableRuntimeSnapshot,
} from '../../../node/storage/wal/snapshot';
import { makeJSubmitDurabilityFixture } from '../../fixtures/jurisdiction/j-submit-durability-fixture';

describe('runtime snapshot codec', () => {
  test('Entity mempool never enters persisted bytes and restore rebuilds it empty', () => {
    const { replica } = makeJSubmitDurabilityFixture();
    replica.mempool.push({
      type: 'scheduledWake',
      data: {
        version: 1,
        proposerSignerId: replica.signerId,
        dueAt: 1_234,
        jobs: [],
      },
    });

    const persisted = buildCanonicalEntityReplicaSnapshot(replica);
    expect(Object.hasOwn(persisted, 'mempool')).toBe(false);
    expect(hydratePersistedEntityReplicaSnapshot(persisted).mempool).toEqual([]);
  });

  test('time-machine snapshots preserve complete runtime input and routed output metadata', () => {
    const env = createEmptyEnv('runtime-snapshot-complete-input');
    const runtimeInput = {
      runtimeTxs: [],
      entityInputs: [],
      jInputs: [{ jurisdictionName: 'Testnet', jTxs: [] }],
      timestamp: 123,
      queuedAt: 120,
    };
    const runtimeOutputs = [{
      entityId: `0x${'11'.repeat(32)}`,
      signerId: `0x${'22'.repeat(20)}`,
      runtimeId: `0x${'33'.repeat(20)}`,
      from: `0x${'44'.repeat(20)}`,
      entityTxs: [],
    }];

    const snapshot = buildCanonicalEnvSnapshot(env, {
      runtimeInput,
      runtimeOutputs,
      description: 'complete-input',
    });

    expect(snapshot.runtimeInput).toEqual(runtimeInput);
    expect(snapshot.runtimeOutputs).toEqual(runtimeOutputs);
  });

  test('durable runtime snapshot helper restores queues config and failover outbox', () => {
    const env = createEmptyEnv('durable-runtime-snapshot');
    env.runtimeConfig = { minFrameDelayMs: 25 };
    env.runtimeMempool = {
      runtimeTxs: [],
      entityInputs: [],
      jInputs: [{ jurisdictionName: 'Testnet', jTxs: [] }],
      queuedAt: 120,
    };
    env.pendingOutputs = [{
      entityId: `0x${'11'.repeat(32)}`,
      signerId: `0x${'22'.repeat(20)}`,
      runtimeId: `0x${'33'.repeat(20)}`,
      entityTxs: [],
    }];
    env.infrastructure = {
      verifiedProfileRoutes: new Map([[
        `0x${'44'.repeat(32)}`,
        {
          runtimeId: `0x${'55'.repeat(20)}`,
          runtimeEncPubKey: `0x${'56'.repeat(32)}`,
          lastUpdated: 123,
        },
      ]]),
      runtimeAdapterCommandFrontiers: new Map([[
        `0x${'65'.repeat(32)}`,
        {
          lastContiguousSequence: 7,
          lastInputHash: `0x${'66'.repeat(32)}`,
          lastCommandId: 'durable-command-0001',
          observedHeight: 7,
          expiresAtMs: 123_000,
        },
      ]]),
    };
    env.state.jReplicas.set('Testnet', {
      name: 'Testnet',
      blockNumber: 44n,
      stateRoot: new Uint8Array(32).fill(7),
      mempool: [],
      blockDelayMs: 300,
      lastBlockTimestamp: 123,
      position: { x: 0, y: 50, z: 0 },
    });
    const checkpoint = buildDurableRuntimeMachineSnapshot(env);
    const restored = createEmptyEnv('durable-runtime-snapshot-restored');

    expect(checkpoint.infrastructure).toBeDefined();

    restoreDurableRuntimeSnapshot(restored, checkpoint);

    expect(restored.runtimeMempool).toEqual({ runtimeTxs: [], entityInputs: [] });
    expect(restored.runtimeConfig).toEqual(env.runtimeConfig);
    expect(restored.pendingOutputs).toEqual([]);
    // Authenticated gossip routes are a rebuildable transport cache. They are
    // deliberately excluded from the durable Runtime machine: P2P can update
    // them between frames, so persisting them would make replay depend on
    // nondeterministic network timing.
    expect(checkpoint.infrastructure?.verifiedProfileRoutes).toBeUndefined();
    expect(restored.infrastructure?.verifiedProfileRoutes).toBeUndefined();
    expect(restored.infrastructure?.runtimeAdapterCommandFrontiers).toEqual(env.infrastructure.runtimeAdapterCommandFrontiers);
    expect(restored.state.jReplicas.get('Testnet')).toEqual(expect.objectContaining({
      blockNumber: 44n,
      stateRoot: new Uint8Array(32).fill(7),
      lastBlockTimestamp: 0,
    }));
    expect('jadapter' in (restored.state.jReplicas.get('Testnet') ?? {})).toBe(false);
  });

  test('durable runtime snapshot never persists pending Runtime inputs', () => {
    const env = createEmptyEnv('durable-runtime-empty-trigger');
    const entityId = `0x${'71'.repeat(32)}`;
    const signerId = `0x${'72'.repeat(20)}`;
    const emptyTrigger = { entityId, signerId, entityTxs: [] };
    env.runtimeMempool = {
      runtimeTxs: [],
      entityInputs: [emptyTrigger, {
        entityId,
        signerId,
        entityTxs: [{
          type: 'scheduledWake',
          data: {
            version: 1,
            proposerSignerId: signerId,
            dueAt: 123,
            jobs: [],
          },
        }],
      }],
    };

    const checkpoint = buildDurableRuntimeMachineSnapshot(env);
    const restored = createEmptyEnv('durable-runtime-empty-trigger-restored');
    restoreDurableRuntimeSnapshot(restored, checkpoint);

    expect(restored.runtimeMempool?.entityInputs).toEqual([]);
  });

  test('durable runtime snapshot rejects corrupted jurisdiction block numbers', () => {
    const env = createEmptyEnv('durable-runtime-invalid-j-height');
    env.state.jReplicas.set('Corrupt', {
      name: 'Corrupt',
      blockNumber: 'not-a-height' as never,
      stateRoot: new Uint8Array(32),
      mempool: [],
      blockDelayMs: 300,
      lastBlockTimestamp: 0,
      position: { x: 0, y: 0, z: 0 },
    });

    expect(() => buildDurableRuntimeMachineSnapshot(env))
      .toThrow('RUNTIME_MACHINE_J_BLOCK_NUMBER_INVALID:not-a-height');
    env.state.jReplicas.get('Corrupt')!.blockNumber = -1n;
    expect(() => buildDurableRuntimeMachineSnapshot(env))
      .toThrow('RUNTIME_MACHINE_J_BLOCK_NUMBER_INVALID:-1');
  });

  test('runtime snapshots reject a missing jurisdiction replica map', () => {
    const env = createEmptyEnv('durable-runtime-missing-j-replicas');
    Reflect.deleteProperty(env.state, 'jReplicas');

    expect(() => buildDurableRuntimeMachineSnapshot(env))
      .toThrow('RUNTIME_SNAPSHOT_J_REPLICAS_MISSING');
    expect(() => buildCanonicalEnvSnapshot(env, {
      runtimeInput: { runtimeTxs: [], entityInputs: [] },
      runtimeOutputs: [],
      description: 'missing jurisdiction replicas',
    }))
      .toThrow('RUNTIME_SNAPSHOT_J_REPLICAS_MISSING');
  });
});

test('storage deadline rejects malformed explicit configuration before starting a write', async () => {
  const { withStorageWriteDeadline } = await import('../../../node/storage/commit/commit-deadline');
  const previous = process.env['XLN_STORAGE_WRITE_TIMEOUT_MS'];
  let writes = 0;
  try {
    for (const value of ['', 'abc', '0', '-1', '1.5']) {
      process.env['XLN_STORAGE_WRITE_TIMEOUT_MS'] = value;
      await expect(withStorageWriteDeadline(createEmptyEnv('deadline-invalid', 1), async () => { writes++; }))
        .rejects.toThrow('STORAGE_WRITE_TIMEOUT_INVALID');
    }
    expect(writes).toBe(0);
  } finally {
    if (previous === undefined) delete process.env['XLN_STORAGE_WRITE_TIMEOUT_MS'];
    else process.env['XLN_STORAGE_WRITE_TIMEOUT_MS'] = previous;
  }
});

test('checkpoint state roots accept only null or exactly 32 bytes', () => {
  const env = createEmptyEnv('invalid-checkpoint-root', 1);
  const replica = {
    name: 'Test', blockNumber: 0n, stateRoot: null,
    mempool: [], blockDelayMs: 300, lastBlockTimestamp: 0, position: { x: 0, y: 0, z: 0 },
  };
  env.state.jReplicas.set('Test', replica);
  for (const stateRoot of [undefined, '0x00', [], new Uint8Array(0), new Uint8Array(31), new Uint8Array(33)]) {
    Object.assign(replica, { stateRoot });
    expect(() => buildDurableRuntimeMachineSnapshot(env)).toThrow('RUNTIME_MACHINE_J_STATE_ROOT_INVALID');
  }
  Object.assign(replica, { stateRoot: null });
  expect(() => buildDurableRuntimeMachineSnapshot(env)).not.toThrow();
});
