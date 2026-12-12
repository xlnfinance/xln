import { XLN_PROTOCOL_VERSION } from '../../core/protocol/version';
import { expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { deriveBrainVaultNative } from '../../brainvault/src/native/index';
import {
  BRAINVAULT_V1,
  BRAINVAULT_V1_CUSTOM_ALG_ID,
  BRAINVAULT_V1_SPEC_ID,
  combineShardsWithParams,
  createShardSalt,
  deriveKey,
  deriveShardWithParams,
  entropyToMnemonic,
  factorForShardCount,
} from '../../brainvault/src/core/index';
import { validateRuntimeAdapterWireMessage } from '../../core/node/api/runtime-adapter/wire-schema';
import { createBrainVaultOwnerController } from '../../core/node/api/server/ownership/brainvault';
import type { EntityReplica, RuntimeInput, RuntimeReplica } from '../../core/runtime/types';

test('native node backend reproduces the frozen V1 browser wallet', async () => {
  const progress: number[] = [];
  const result = await deriveBrainVaultNative(
    {
      name: 'alice',
      passphrase: 'secret123456',
      shardInput: 1,
      workers: 1,
    },
    {
      onProgress: sample => progress.push(sample.completed),
    },
  );

  expect(result.specId).toBe(BRAINVAULT_V1_SPEC_ID);
  expect(result.mnemonic24).toBe(
    'milk click novel require across cousin good chair street mouse crash movie same daughter air quote total pride crop mention focus sick slice hole',
  );
  expect(result.ethereumAddress).toBe('0x93bAb14eD871462D414a7c0357BF1a76DE741397');
  expect(progress).toEqual([1]);
});

test('isolated native workers reproduce the frozen multi-shard wallet', async () => {
  const result = await deriveBrainVaultNative({
    name: 'alice',
    passphrase: 'secret123456',
    shardInput: 2,
    // Ten shards exercise parallel aggregation with two actual workers; the
    // frozen wallet must not depend on the host having eight available cores.
    workers: 2,
  });

  expect(result.shardCount).toBe(10);
  expect(result.workers).toBe(2);
  expect(result.ethereumAddress).toBe('0xD42C021b40B4ab21Bffdb58837D76734dd9CC66D');
}, 30_000);

test('native backend supports exact 2-shard count and V1 custom memory multiplier with core parity', async () => {
  const twoShardNative = await deriveBrainVaultNative({
    name: 'alice',
    passphrase: 'secret123456',
    shardInput: 1,
    shardCount: 2,
    workers: 2,
  });
  expect(twoShardNative.shardCount).toBe(2);
  const s0 = await deriveShardWithParams('secret123456', await createShardSalt('alice', 0, 2));
  const s1 = await deriveShardWithParams('secret123456', await createShardSalt('alice', 1, 2));
  const root2 = await combineShardsWithParams([s0, s1], factorForShardCount(2));
  const oracle2 = await entropyToMnemonic(await deriveKey(root2, 'bip39/entropy/v1.0', 32));
  expect(twoShardNative.mnemonic24).toBe(oracle2);

  const multNative = await deriveBrainVaultNative({
    name: 'alice',
    passphrase: 'secret123456',
    shardInput: 1,
    shardCount: 1,
    multiplier: 2,
    workers: 1,
  });
  expect(multNative.shardCount).toBe(1);
  expect(multNative.multiplier).toBe(2);
  const shardMemoryKb = BRAINVAULT_V1.SHARD_MEMORY_KB * 2;
  const sm = await deriveShardWithParams(
    'secret123456',
    await createShardSalt('alice', 0, 1, BRAINVAULT_V1_CUSTOM_ALG_ID),
    { algId: BRAINVAULT_V1_CUSTOM_ALG_ID, shardMemoryKb },
  );
  const rootM = await combineShardsWithParams([sm], 1, { algId: BRAINVAULT_V1_CUSTOM_ALG_ID, shardMemoryKb });
  const oracleM = await entropyToMnemonic(await deriveKey(rootM, 'bip39/entropy/v1.0', 32));
  expect(multNative.mnemonic24).toBe(oracleM);
}, 30_000);

test('native derivation rejects a worker built for another BrainVault spec', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'xln-brainvault-stale-worker-'));
  const workerPath = join(directory, 'stale-worker.mjs');
  writeFileSync(
    workerPath,
    [
      "import { parentPort } from 'node:worker_threads';",
      "parentPort.on('message', ({ shardIndex }) => parentPort.postMessage({",
      "  specId: 'brainvault/stale-v0',",
      '  shardIndex,',
      "  result: '00'.repeat(32),",
      '}));',
    ].join('\n'),
    'utf8',
  );

  try {
    await expect(
      deriveBrainVaultNative(
        {
          name: 'alice',
          passphrase: 'secret123456',
          shardInput: 1,
          workers: 1,
        },
        { workerPath },
      ),
    ).rejects.toThrow('BRAINVAULT_WORKER_SPEC_MISMATCH');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('native node backend honors cancellation before allocating Argon memory', async () => {
  const abort = new AbortController();
  abort.abort();
  await expect(
    deriveBrainVaultNative(
      {
        name: 'alice',
        passphrase: 'secret123456',
        shardInput: 1,
        workers: 1,
      },
      { signal: abort.signal },
    ),
  ).rejects.toThrow('BRAINVAULT_DERIVATION_ABORTED');
});

test('native derivation rejects empty names and passphrases without imposing a length policy', async () => {
  await expect(
    deriveBrainVaultNative({
      name: '',
      passphrase: 'a',
      shardInput: 1,
      workers: 1,
    }),
  ).rejects.toThrow('BRAINVAULT_NAME_INVALID');
  await expect(
    deriveBrainVaultNative({
      name: 'a',
      passphrase: '',
      shardInput: 1,
      workers: 1,
    }),
  ).rejects.toThrow('BRAINVAULT_PASSPHRASE_INVALID');
});

test('radapter accepts exact BrainVault messages and rejects secret-bearing drift', () => {
  expect(
    validateRuntimeAdapterWireMessage({
      v: XLN_PROTOCOL_VERSION,
      id: 'derive-1',
      op: 'brainvault-derive',
      jobId: 'brainvault-1',
      input: {
        specId: BRAINVAULT_V1_SPEC_ID,
        name: 'alice',
        passphrase: 'secret123456',
        shardInput: 3,
        workers: 8,
      },
    }),
  ).toMatchObject({ op: 'brainvault-derive' });

  expect(
    validateRuntimeAdapterWireMessage({
      v: XLN_PROTOCOL_VERSION,
      op: 'brainvault-progress',
      jobId: 'brainvault-1',
      progress: { completed: 1, total: 100, elapsedMs: 150, lastShardMs: 150, workers: 8 },
    }),
  ).toMatchObject({ op: 'brainvault-progress' });

  expect(
    validateRuntimeAdapterWireMessage({
      v: XLN_PROTOCOL_VERSION,
      id: 'reveal-1',
      op: 'brainvault-reveal',
    }),
  ).toMatchObject({ op: 'brainvault-reveal' });

  expect(() =>
    validateRuntimeAdapterWireMessage({
      v: XLN_PROTOCOL_VERSION,
      id: 'derive-leak',
      op: 'brainvault-derive',
      jobId: 'brainvault-2',
      input: {
        specId: BRAINVAULT_V1_SPEC_ID,
        name: 'alice',
        passphrase: 'secret123456',
        shardInput: 3,
        workers: 8,
        privateKey: 'forbidden',
      },
    }),
  ).toThrow('RADAPTER_REQUEST_BRAINVAULT_INPUT_FIELDS_INVALID');

  expect(() =>
    validateRuntimeAdapterWireMessage({
      v: XLN_PROTOCOL_VERSION,
      id: 'derive-empty-passphrase',
      op: 'brainvault-derive',
      jobId: 'brainvault-3',
      input: {
        specId: BRAINVAULT_V1_SPEC_ID,
        name: 'alice',
        passphrase: '',
        shardInput: 1,
        workers: 1,
      },
    }),
  ).toThrow('RADAPTER_REQUEST_BRAINVAULT_PASSPHRASE_INVALID');

  expect(
    validateRuntimeAdapterWireMessage({
      v: XLN_PROTOCOL_VERSION,
      id: 'derive-million-custom',
      op: 'brainvault-derive',
      jobId: 'brainvault-4',
      input: {
        specId: BRAINVAULT_V1_SPEC_ID,
        name: 'alice',
        passphrase: 'secret123456',
        shardInput: 1_000_000,
        shardCount: 1_000_000,
        multiplier: 64,
        workers: 8,
      },
    }),
  ).toMatchObject({ op: 'brainvault-derive' });

  expect(() =>
    validateRuntimeAdapterWireMessage({
      v: XLN_PROTOCOL_VERSION,
      id: 'derive-over-million',
      op: 'brainvault-derive',
      jobId: 'brainvault-5',
      input: {
        specId: BRAINVAULT_V1_SPEC_ID,
        name: 'alice',
        passphrase: 'secret123456',
        shardInput: 1,
        shardCount: 1_000_001,
        workers: 1,
      },
    }),
  ).toThrow('RADAPTER_REQUEST_BRAINVAULT_SHARD_COUNT_INVALID');

  expect(() =>
    validateRuntimeAdapterWireMessage({
      v: XLN_PROTOCOL_VERSION,
      id: 'derive-over-mult',
      op: 'brainvault-derive',
      jobId: 'brainvault-6',
      input: {
        specId: BRAINVAULT_V1_SPEC_ID,
        name: 'alice',
        passphrase: 'secret123456',
        shardInput: 1,
        multiplier: 65,
        workers: 1,
      },
    }),
  ).toThrow('RADAPTER_REQUEST_BRAINVAULT_MULTIPLIER_INVALID');
});

const makeOwnerEnv = (): RuntimeReplica =>
  ({
    runtimeSeed: 'brainvault-owner-test-scope',
    runtimeId: '0x0000000000000000000000000000000000000001',
    activeJurisdiction: 'local',
    state: {
      height: 1,
      timestamp: 1,
      jReplicas: new Map([
        [
          'local',
          {
            name: 'local',
            chainId: 31337,
            blockTimeMs: 1_000,
            rpcs: ['http://localhost:8545'],
            contracts: {
              depository: '0x0000000000000000000000000000000000000002',
              entityRegistry: '0x0000000000000000000000000000000000000003',
            },
          },
        ],
      ]),
      eReplicas: new Map(),
    },
  }) as RuntimeReplica;

test('node owner persists recovery secret but ordinary result stays public', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'xln-brainvault-owner-'));
  const path = join(directory, 'owner.json');
  const env = makeOwnerEnv();
  let commitCallback: ((height: number) => void) | null = null;
  const durabilityBoundaries: string[] = [];
  writeFileSync(`${path}.${process.pid}.tmp`, 'stale interrupted predecessor', 'utf8');
  const controller = createBrainVaultOwnerController({
    path,
    profileName: 'test owner',
    timeoutMs: 2_000,
    durability: {
      onBoundary: boundary => {
        durabilityBoundaries.push(boundary);
      },
    },
    onFrameCommit: (_env, callback) => {
      commitCallback = callback;
      return () => {
        commitCallback = null;
      };
    },
    enqueue: (targetEnv, input: RuntimeInput) => {
      const tx = input.runtimeTxs[0];
      if (!tx || tx.type !== 'importReplica') throw new Error('TEST_IMPORT_REPLICA_REQUIRED');
      targetEnv.state.eReplicas.set(`${tx.entityId}:${tx.signerId}`, {
        entityId: tx.entityId,
        signerId: tx.signerId,
        state: { entityId: tx.entityId },
      } as EntityReplica);
      targetEnv.state.height += 1;
      queueMicrotask(() => commitCallback?.(targetEnv.state.height));
    },
  });

  try {
    const result = await controller.deriveAndInstall(
      env,
      {
        specId: BRAINVAULT_V1_SPEC_ID,
        name: 'alice',
        passphrase: 'secret123456',
        shardInput: 1,
        workers: 1,
      },
      { signal: new AbortController().signal, onProgress: () => undefined },
    );
    expect(result.ethereumAddress).toBe('0x93bAb14eD871462D414a7c0357BF1a76DE741397');
    expect('mnemonic24' in result).toBe(false);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(durabilityBoundaries).toEqual([
      'after-file-write',
      'after-file-sync',
      'after-file-rename',
      'before-parent-dir-sync',
      'after-parent-dir-sync',
    ]);
    expect(readdirSync(directory).filter(name => name.endsWith('.tmp'))).toEqual([`owner.json.${process.pid}.tmp`]);
    expect((await controller.revealMnemonic()).mnemonic24).toStartWith('milk click novel');
    const restartedEnv = makeOwnerEnv();
    expect(await controller.prewarm(String(restartedEnv.runtimeSeed))).toBe(true);
    expect((await controller.restore(restartedEnv))?.created).toBe(true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('node owner retries both file and directory durability failures before install', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'xln-brainvault-owner-retry-'));
  const path = join(directory, 'owner.json');
  const env = makeOwnerEnv();
  let failNextFileSync = true;
  let failNextDirectorySync = true;
  let directorySyncAttempts = 0;
  let enqueueCount = 0;
  let commitCallback: ((height: number) => void) | null = null;
  const controller = createBrainVaultOwnerController({
    path,
    profileName: 'retry owner',
    timeoutMs: 2_000,
    durability: {
      syncFile: async handle => {
        if (failNextFileSync) {
          failNextFileSync = false;
          throw Object.assign(new Error('injected owner sync failure'), { code: 'EIO' });
        }
        await handle.sync();
      },
      syncDirectory: async handle => {
        directorySyncAttempts += 1;
        if (failNextDirectorySync) {
          failNextDirectorySync = false;
          throw Object.assign(new Error('injected owner directory sync failure'), { code: 'EIO' });
        }
        await handle.sync();
      },
    },
    onFrameCommit: (_env, callback) => {
      commitCallback = callback;
      return () => {
        commitCallback = null;
      };
    },
    enqueue: (targetEnv, input) => {
      enqueueCount += 1;
      const tx = input.runtimeTxs[0];
      if (!tx || tx.type !== 'importReplica') throw new Error('TEST_IMPORT_REPLICA_REQUIRED');
      targetEnv.state.eReplicas.set(`${tx.entityId}:${tx.signerId}`, {
        entityId: tx.entityId,
        signerId: tx.signerId,
        state: { entityId: tx.entityId },
      } as EntityReplica);
      targetEnv.state.height += 1;
      queueMicrotask(() => commitCallback?.(targetEnv.state.height));
    },
  });
  const input = {
    specId: BRAINVAULT_V1_SPEC_ID,
    name: 'alice',
    passphrase: 'secret123456',
    shardInput: 1,
    workers: 1,
  } as const;
  const options = { signal: new AbortController().signal, onProgress: () => undefined };

  try {
    await expect(controller.deriveAndInstall(env, input, options)).rejects.toThrow('injected owner sync failure');
    expect(enqueueCount).toBe(0);
    expect(existsSync(path)).toBeFalse();
    expect(readdirSync(directory).filter(name => name.endsWith('.tmp'))).toEqual([]);

    await expect(controller.deriveAndInstall(env, input, options)).rejects.toThrow(
      'STORAGE_PARENT_DIR_FSYNC_FAILED:code=EIO',
    );
    expect(enqueueCount).toBe(0);
    expect(existsSync(path)).toBeTrue();
    expect(readdirSync(directory).filter(name => name.endsWith('.tmp'))).toEqual([]);

    expect((await controller.deriveAndInstall(env, input, options)).created).toBe(true);
    expect(enqueueCount).toBe(1);
    expect(directorySyncAttempts).toBe(2);
    expect(existsSync(path)).toBeTrue();
    expect(readdirSync(directory).filter(name => name.endsWith('.tmp'))).toEqual([]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('startup restore excludes a concurrent owner derivation before KDF work', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'xln-brainvault-owner-race-'));
  const path = join(directory, 'owner.json');
  writeFileSync(
    path,
    `${JSON.stringify({
      version: 1,
      specId: BRAINVAULT_V1_SPEC_ID,
      mnemonic24:
        'milk click novel require across cousin good chair street mouse crash movie same daughter air quote total pride crop mention focus sick slice hole',
      ethereumAddress: '0x93bab14ed871462d414a7c0357bf1a76de741397',
    })}\n`,
    { mode: 0o600 },
  );
  const env = makeOwnerEnv();
  let commitCallback: ((height: number) => void) | null = null;
  let releaseCommit: (() => void) | null = null;
  let notifyEnqueued!: () => void;
  const enqueued = new Promise<void>(resolve => {
    notifyEnqueued = resolve;
  });
  const controller = createBrainVaultOwnerController({
    path,
    profileName: 'race owner',
    timeoutMs: 2_000,
    onFrameCommit: (_env, callback) => {
      commitCallback = callback;
      return () => {
        commitCallback = null;
      };
    },
    enqueue: (targetEnv, input) => {
      const tx = input.runtimeTxs[0];
      if (!tx || tx.type !== 'importReplica') throw new Error('TEST_IMPORT_REPLICA_REQUIRED');
      targetEnv.state.eReplicas.set(`${tx.entityId}:${tx.signerId}`, {
        entityId: tx.entityId,
        signerId: tx.signerId,
        state: { entityId: tx.entityId },
      } as EntityReplica);
      targetEnv.state.height += 1;
      releaseCommit = () => commitCallback?.(targetEnv.state.height);
      notifyEnqueued();
    },
  });

  try {
    const restore = controller.restore(env);
    await enqueued;
    await expect(
      controller.deriveAndInstall(
        env,
        {
          specId: BRAINVAULT_V1_SPEC_ID,
          name: 'another owner',
          passphrase: 'another-secret-123',
          shardInput: 1,
          workers: 1,
        },
        { signal: new AbortController().signal, onProgress: () => undefined },
      ),
    ).rejects.toThrow('BRAINVAULT_OWNER_OPERATION_PENDING');
    releaseCommit?.();
    expect((await restore)?.created).toBe(true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('persisted custody fails closed when directory fsync is unsupported', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'xln-brainvault-owner-unsupported-'));
  const path = join(directory, 'owner.json');
  writeFileSync(
    path,
    `${JSON.stringify({
      version: 1,
      specId: BRAINVAULT_V1_SPEC_ID,
      mnemonic24:
        'milk click novel require across cousin good chair street mouse crash movie same daughter air quote total pride crop mention focus sick slice hole',
      ethereumAddress: '0x93bab14ed871462d414a7c0357bf1a76de741397',
    })}\n`,
    { mode: 0o600 },
  );
  const controller = createBrainVaultOwnerController({
    path,
    profileName: 'unsupported fsync owner',
    timeoutMs: 2_000,
    enqueue: () => {
      throw new Error('TEST_ENQUEUE_FORBIDDEN');
    },
    onFrameCommit: () => () => undefined,
    durability: {
      syncDirectory: async () => {
        throw Object.assign(new Error('directory fsync unsupported'), { code: 'EINVAL' });
      },
    },
  });

  try {
    await expect(controller.prewarm('unsupported-fsync-runtime')).rejects.toThrow(
      'BRAINVAULT_OWNER_DIRECTORY_FSYNC_UNSUPPORTED:EINVAL',
    );
    await expect(controller.restore(makeOwnerEnv())).rejects.toThrow(
      'BRAINVAULT_OWNER_DIRECTORY_FSYNC_UNSUPPORTED:EINVAL',
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
