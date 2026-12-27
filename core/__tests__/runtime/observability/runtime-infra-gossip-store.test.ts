import { expect, test } from 'bun:test';
import { existsSync, readdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, dirname } from 'node:path';

import { clearInfraGossipProfiles, loadGossipProfilesFromInfraDb } from '../../../runtime/envelope/gossip-store';
import {
  getRuntimeInfraDb,
  tryOpenRuntimeInfraDb,
} from '../../../runtime/loop/loop-envelope.ts';
import { serializeTaggedJson } from '../../../protocol/serialization';
import { encodeBinaryPayload } from '../../../protocol/serialization/binary-codec';
import { clearGossip, closeInfraDb, createEmptyEnv, saveEnvToDB } from '../../../runtime';
import { resolveDbPath, resolveStorageWriterLockPath } from '../../../node/storage/runtime-dbs';
import type { RuntimeReplica } from '../../../runtime/types';
import {
  buildCryptographicProfileFixture,
  deriveSingleSignerFixtureEntityId,
} from '../../helpers/cryptographic-profile';
import { createGossipLayer } from '../../../node/network/p2p/gossip';

const keyText = (key: Buffer | string): string => Buffer.isBuffer(key) ? key.toString() : String(key);

class FakeBatch {
  private readonly writes: Array<() => void> = [];

  constructor(private readonly store: Map<string, Buffer>) {}

  put(key: Buffer, value: Buffer): this {
    this.writes.push(() => this.store.set(keyText(key), value));
    return this;
  }

  del(key: Buffer): this {
    this.writes.push(() => this.store.delete(keyText(key)));
    return this;
  }

  async write(): Promise<void> {
    for (const write of this.writes) write();
  }
}

class FakeInfraDb {
  readonly store = new Map<string, Buffer>();

  async get(key: Buffer): Promise<Buffer> {
    const value = this.store.get(keyText(key));
    if (!value) throw new Error(`not found: ${keyText(key)}`);
    return value;
  }

  batch(): FakeBatch {
    return new FakeBatch(this.store);
  }

  async *keys(options: { gte?: Buffer; lt?: Buffer } = {}): AsyncGenerator<Buffer> {
    const gte = options.gte?.toString() ?? '';
    const lt = options.lt?.toString() ?? '\uffff';
    for (const key of [...this.store.keys()].sort()) {
      if (key >= gte && key < lt) yield Buffer.from(key);
    }
  }
}

test('snapshot profile hydration rebuilds indexes without re-persisting profiles', () => {
  const entityId = deriveSingleSignerFixtureEntityId('gossip-hydration-profile');
  const runtimeId = `0x${'12'.repeat(20)}`;
  const runtimeEncPubKey = `0x${'34'.repeat(32)}`;
  let persisted = 0;
  const gossip = createGossipLayer({ onAnnounce: () => { persisted += 1; } });
  gossip.setProfiles?.([{
    ...buildCryptographicProfileFixture({
      entityId,
      signingSeed: 'gossip-hydration-profile',
      name: 'Hydrated',
    }),
    runtimeId,
    runtimeEncPubKey,
  }]);

  expect(persisted).toBe(0);
  expect(gossip.getProfile(entityId)?.runtimeId).toBe(runtimeId);
  expect(gossip.getProfileByRuntimeId(runtimeId)?.entityId).toBe(entityId);
});

test('ephemeral Runtime never opens an infra gossip database', async () => {
  const seed = `infra-gossip-ephemeral-${process.pid}-${Date.now()}`;
  const env = createEmptyEnv(seed);
  env.dbNamespace = `${String(env.runtimeId)}-ephemeral`;
  env.runtimeConfig = {
    ...env.runtimeConfig,
    storage: { ...env.runtimeConfig?.storage, enabled: false },
  };
  const infraPath = resolveDbPath(env, 'infra');

  expect(existsSync(infraPath)).toBe(false);
  expect(await tryOpenRuntimeInfraDb(env)).toBe(false);
  expect(env.infrastructure?.infraDb).toBeUndefined();
  expect(existsSync(infraPath)).toBe(false);
});

test('ephemeral Runtime commit never acquires a durable writer lock', async () => {
  const seed = `runtime-storage-ephemeral-${process.pid}-${Date.now()}`;
  const env = createEmptyEnv(seed, 1);
  env.dbNamespace = `${String(env.runtimeId)}-ephemeral-commit`;
  env.runtimeConfig = {
    ...env.runtimeConfig,
    storage: { ...env.runtimeConfig?.storage, enabled: false },
  };
  const lockPath = resolveStorageWriterLockPath(env);
  const lockDirectory = dirname(lockPath);
  const lockName = basename(lockPath);
  const lockArtifacts = (): string[] => existsSync(lockDirectory)
    ? readdirSync(lockDirectory).filter(name => name === lockName || name.startsWith(`${lockName}.`))
    : [];

  expect(lockArtifacts()).toEqual([]);
  expect(await saveEnvToDB(env, { runtimeTxs: [], entityInputs: [] }, [], new Map()))
    .toEqual({ staleWriterStopped: false });
  expect(lockArtifacts()).toEqual([]);
});

test('loadGossipProfilesFromInfraDb prunes malformed persisted profile', async () => {
  const previousLogLevel = process.env['XLN_LOG_LEVEL'];
  process.env['XLN_LOG_LEVEL'] = 'error';
  const entityId = `0x${'aa'.repeat(32)}`;
  const db = new FakeInfraDb();
  db.store.set(`gossip:profile:${entityId}`, Buffer.from(serializeTaggedJson({ entityId })));

  const announced: unknown[] = [];
  const env = {
    gossip: {
      announce: (profile: unknown) => {
        announced.push(profile);
      },
    },
  } as RuntimeReplica;

  try {
    await loadGossipProfilesFromInfraDb(env, {
      tryOpenInfraDb: async () => true,
      getInfraDb: () => db as never,
    });

    expect(announced).toHaveLength(0);
    expect(db.store.has(`gossip:profile:${entityId}`)).toBe(false);
  } finally {
    if (previousLogLevel === undefined) delete process.env['XLN_LOG_LEVEL'];
    else process.env['XLN_LOG_LEVEL'] = previousLogLevel;
  }
});

test('infra gossip restore discovers every durable profile when the retired index lost a concurrent update', async () => {
  const firstSeed = 'infra-gossip-index-race-first';
  const secondSeed = 'infra-gossip-index-race-second';
  const firstEntityId = deriveSingleSignerFixtureEntityId(firstSeed);
  const secondEntityId = deriveSingleSignerFixtureEntityId(secondSeed);
  const db = new FakeInfraDb();

  // The old read/modify/write index could publish only one id even though both
  // profile records had already committed in independent LevelDB batches.
  db.store.set(
    `gossip:profile:${firstEntityId}`,
    Buffer.from(encodeBinaryPayload(buildCryptographicProfileFixture({
      entityId: firstEntityId,
      signingSeed: firstSeed,
      name: 'First',
    }))),
  );
  db.store.set(
    `gossip:profile:${secondEntityId}`,
    Buffer.from(encodeBinaryPayload(buildCryptographicProfileFixture({
      entityId: secondEntityId,
      signingSeed: secondSeed,
      name: 'Second',
    }))),
  );

  const restored = createEmptyEnv('infra-gossip-index-race-probe');
  await loadGossipProfilesFromInfraDb(restored, {
    tryOpenInfraDb: async () => true,
    getInfraDb: () => db as never,
  });

  expect(restored.gossip.getProfiles().map(({ entityId }) => entityId).sort()).toEqual(
    [firstEntityId, secondEntityId].sort(),
  );
});

test('infra gossip restore prunes non-msgpack JSON rows without crashing Runtime', async () => {
  const seed = 'infra-gossip-non-msgpack-json';
  const entityId = deriveSingleSignerFixtureEntityId(seed);
  const key = `gossip:profile:${entityId}`;
  const db = new FakeInfraDb();
  db.store.set(
    key,
    Buffer.from(serializeTaggedJson(buildCryptographicProfileFixture({
      entityId,
      signingSeed: seed,
      name: 'JsonRow',
    }))),
  );

  const restored = createEmptyEnv('infra-gossip-non-msgpack-probe');
  await loadGossipProfilesFromInfraDb(restored, {
    tryOpenInfraDb: async () => true,
    getInfraDb: () => db as never,
  });

  expect(restored.gossip.getProfiles()).toEqual([]);
  expect(db.store.has(key)).toBe(false);
});

test('clearInfraGossipProfiles with runtimeId prunes non-msgpack JSON rows without throwing', async () => {
  const seed = 'infra-gossip-clear-non-msgpack-json';
  const entityId = deriveSingleSignerFixtureEntityId(seed);
  const key = `gossip:profile:${entityId}`;
  const db = new FakeInfraDb();
  db.store.set(
    key,
    Buffer.from(serializeTaggedJson(buildCryptographicProfileFixture({
      entityId,
      signingSeed: seed,
      name: 'JsonRowClear',
    }))),
  );

  const env = createEmptyEnv('infra-gossip-clear-non-msgpack-probe');
  await clearInfraGossipProfiles(
    env,
    { tryOpenInfraDb: async () => true, getInfraDb: () => db as never },
    { runtimeId: '0x1111111111111111111111111111111111111111' },
  );

  expect(db.store.has(key)).toBe(false);
});

test('relocation clear drains pending profile writes before deleting durable gossip', async () => {
  const seed = `infra-gossip-relocation-${process.pid}-${Date.now()}`;
  const entityId = deriveSingleSignerFixtureEntityId(seed);
  const env = createEmptyEnv(seed);
  env.dbNamespace = `${String(env.runtimeId)}-relocation-clear`;
  const infraPath = resolveDbPath(env, 'infra');
  const restoredProfiles: unknown[] = [];
  let probe: RuntimeReplica | null = null;

  try {
    expect(await tryOpenRuntimeInfraDb(env)).toBe(true);
    env.gossip.announce({
      ...buildCryptographicProfileFixture({ entityId, signingSeed: seed, name: 'Relocated runtime' }),
      wsUrl: 'ws://127.0.0.1:19711/ws',
      relays: ['ws://127.0.0.1:19704/relay'],
    });
    expect(env.infrastructure?.infraDbPendingWrites?.size).toBe(1);

    const clearing = clearGossip(env);
    expect(clearing).toBeInstanceOf(Promise);
    await clearing;
    expect(env.gossip.getProfiles()).toHaveLength(0);
    expect(env.infrastructure?.infraDbPendingWrites?.size ?? 0).toBe(0);
    await closeInfraDb(env);

    probe = createEmptyEnv(seed);
    probe.dbNamespace = env.dbNamespace;
    await loadGossipProfilesFromInfraDb(probe, {
      tryOpenInfraDb: tryOpenRuntimeInfraDb,
      getInfraDb: getRuntimeInfraDb,
    });
    restoredProfiles.push(...probe.gossip.getProfiles());
    expect(restoredProfiles).toHaveLength(0);
  } finally {
    await closeInfraDb(env);
    if (probe) await closeInfraDb(probe);
    await rm(infraPath, { recursive: true, force: true });
  }
});

test('relocation clear removes only profiles owned by the moved runtime', async () => {
  const localSeed = `infra-gossip-local-relocation-${process.pid}-${Date.now()}`;
  const remoteSeed = `${localSeed}-remote`;
  const localEntityId = deriveSingleSignerFixtureEntityId(localSeed);
  const remoteEntityId = deriveSingleSignerFixtureEntityId(remoteSeed);
  const env = createEmptyEnv(localSeed);
  env.dbNamespace = `${String(env.runtimeId)}-scoped-relocation-clear`;
  const infraPath = resolveDbPath(env, 'infra');
  let probe: RuntimeReplica | null = null;

  try {
    expect(await tryOpenRuntimeInfraDb(env)).toBe(true);
    env.gossip.announce(buildCryptographicProfileFixture({
      entityId: localEntityId,
      signingSeed: localSeed,
      runtimeId: String(env.runtimeId),
      name: 'Local moved runtime',
    }));
    env.gossip.announce(buildCryptographicProfileFixture({
      entityId: remoteEntityId,
      signingSeed: remoteSeed,
      name: 'Remote peer',
    }));

    await clearGossip(env, { runtimeId: String(env.runtimeId) });
    expect(env.gossip.getProfiles().map(({ entityId }) => entityId)).toEqual([remoteEntityId]);
    await closeInfraDb(env);

    probe = createEmptyEnv(localSeed);
    probe.dbNamespace = env.dbNamespace;
    await loadGossipProfilesFromInfraDb(probe, {
      tryOpenInfraDb: tryOpenRuntimeInfraDb,
      getInfraDb: getRuntimeInfraDb,
    });
    expect(probe.gossip.getProfiles().map(({ entityId }) => entityId)).toEqual([remoteEntityId]);
  } finally {
    await closeInfraDb(env);
    if (probe) await closeInfraDb(probe);
    await rm(infraPath, { recursive: true, force: true });
  }
});

test('gossip publication failure leaves the profile retryable', () => {
  let fails = true;
  const gossip = createGossipLayer({ onAnnounce: () => { if (fails) throw new Error('publication failed'); } });
  const profile = buildCryptographicProfileFixture({
    entityId: deriveSingleSignerFixtureEntityId('publication-retry'),
    signingSeed: 'publication-retry', name: 'Retry',
  });
  expect(() => gossip.announce(profile)).toThrow('publication failed');
  expect(gossip.getProfile(profile.entityId)).toBeUndefined();
  fails = false;
  gossip.announce(profile);
  expect(gossip.getProfile(profile.entityId)?.entityId).toBe(profile.entityId);
});

test('infra write rejection halts the owning Runtime', async () => {
  const { trackInfraDbWrite, drainInfraDbWrites } = await import('../../../runtime/loop/loop-envelope');
  const env = createEmptyEnv('infra-write-failure', 1);
  trackInfraDbWrite(env, Promise.reject(new Error('disk unavailable')));
  await drainInfraDbWrites(env);
  expect(env.infrastructure?.operatorStatus).toBe('HALTED_REQUIRES_OPERATOR');
  expect(env.infrastructure?.fatalDebugPayload?.message).toBe('disk unavailable');
});

test('a storage read failure preserves the durable profile and rejects restore', async () => {
  const entityId = `0x${'aa'.repeat(32)}`;
  const db = new FakeInfraDb();
  const key = `gossip:profile:${entityId}`;
  db.store.set(key, Buffer.from('persisted evidence'));
  const error = new Error('storage read unavailable');
  db.get = async () => { throw error; };
  await expect(loadGossipProfilesFromInfraDb(createEmptyEnv('gossip-read-failure', 1), {
    tryOpenInfraDb: async () => true, getInfraDb: () => db as never,
  })).rejects.toBe(error);
  expect(db.store.get(key)?.toString()).toBe('persisted evidence');
});
