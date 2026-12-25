import { expect, test } from 'bun:test';
import { rm } from 'node:fs/promises';

import { LIMITS } from '../../../config/constants';
import { canonicalizeProfile, type Profile } from '../../../entity/profile';
import { HANKO_MAX_BYTES } from '../../../hanko/codec';
import { createGossipLayer } from '../../../runtime/envelope/gossip/layer';
import { loadGossipProfilesFromInfraDb } from '../../../runtime/envelope/gossip-store';
import { encodeCanonicalConsensusBytes } from '../../../protocol/serialization/binary-codec';
import { boardSeatEntityId } from '../../../runtime/delivery/topology/board-seat';
import { ensureRuntimeInfrastructure } from '../../../runtime/envelope/replica-envelope';
import {
  drainInfraDbWrites,
  getRuntimeInfraDb,
  tryOpenRuntimeInfraDb,
} from '../../../runtime/loop/loop-envelope';
import { clearGossip, closeInfraDb, createEmptyEnv, startP2P } from '../../../runtime';
import { resolveDbPath } from '../../../node/storage/runtime-dbs';
import type { RuntimeReplica } from '../../../runtime/types';
import {
  buildCryptographicProfileFixture,
  certifySingleSignerProfileFixture,
  deriveSingleSignerFixtureEntityId,
} from '../../helpers/cryptographic-profile';

const CAP = LIMITS.MAX_GOSSIP_PROFILES;
const PER_RUNTIME = LIMITS.MAX_GOSSIP_PROFILES_PER_RUNTIME;
const INFRA = { tryOpenInfraDb: tryOpenRuntimeInfraDb, getInfraDb: getRuntimeInfraDb };

const template = buildCryptographicProfileFixture({
  entityId: `0x${'00'.repeat(32)}`, signingSeed: 'gossip-cap-template', name: 'Stranger',
});
const hex = (index: number, bytes: number): string => `0x${index.toString(16).padStart(bytes * 2, '0')}`;
const stranger = (index: number, change: Partial<Profile> = {}): Profile => ({
  ...template,
  entityId: hex(index + 1, 32),
  runtimeId: hex(index + 1, 20),
  ...change,
});

/** What a verified announcement stores: the route, then the profile. */
const hear = (env: RuntimeReplica, profile: Profile): void => {
  const infrastructure = ensureRuntimeInfrastructure(env);
  const { runtimeId, runtimeEncPubKey, lastUpdated } = profile;
  (infrastructure.verifiedProfileRoutes ??= new Map())
    .set(profile.entityId, { runtimeId, runtimeSignerId: runtimeId, runtimeEncPubKey, lastUpdated });
  env.gossip.announce(profile);
};

const countRows = async (env: RuntimeReplica): Promise<number> => {
  let rows = 0;
  for await (const _key of getRuntimeInfraDb(env).keys()) rows += 1;
  return rows;
};

const OTHER_SEAT = hex(0x5ea7, 20);

/** Only the fields that name another Entity. */
const nameInState = (env: RuntimeReplica, names: { account: string; route: string; output: string }): void => {
  env.state.eReplicas.set('own', {
    entityId: hex(0xabcdef, 32),
    signerId: env.runtimeId,
    state: {
      entityId: hex(0xabcdef, 32),
      config: { validators: [env.runtimeId, OTHER_SEAT], shares: {}, threshold: 1n },
      accounts: new Map([[names.account, {}]]),
      crossJurisdictionSwaps: new Map([['order', { source: { entityId: names.route }, target: {} }]]),
    },
  } as never);
  env.pendingNetworkOutputs = [{ entityId: names.output } as never];
};

test('60,000 announced profiles stay at the cap in memory and on disk, also after a restart', async () => {
  const seed = `gossip-cap-${process.pid}-${Date.now()}`;
  const env = createEmptyEnv(seed, 1);
  const infraPath = resolveDbPath(env, 'infra');
  let restarted: RuntimeReplica | null = null;
  try {
    expect(await tryOpenRuntimeInfraDb(env)).toBe(true);
    // The oldest are the ones this Runtime still needs, and a hub that nothing here needs.
    const [account, route, output, connected] = [0, 1, 2, 3].map(index => stranger(index).entityId) as
      [string, string, string, string];
    nameInState(env, { account, route, output });
    env.infrastructure!.hasOpenDirectSession = runtimeId => runtimeId === stranger(3).runtimeId;
    const hub = stranger(4, { metadata: { ...template.metadata, isHub: true } });
    const seat = stranger(5, { entityId: String(boardSeatEntityId(OTHER_SEAT)) });
    const needed = [account, route, output, connected, hub.entityId, seat.entityId];
    const announced = 60_000;
    for (let index = 0; index < announced; index += 1) {
      hear(env, index === 4 ? hub : index === 5 ? seat : stranger(index));
      if (index % 2_000 === 0) await drainInfraDbWrites(env);
    }
    await drainInfraDbWrites(env);

    expect(env.gossip.profiles.size).toBeLessThanOrEqual(CAP);
    expect(env.gossip.profiles.size).toBeGreaterThan(CAP - 100);
    expect(env.infrastructure!.verifiedProfileRoutes!.size).toBe(env.gossip.profiles.size);
    expect(await countRows(env)).toBe(env.gossip.profiles.size);
    for (const entityId of needed) {
      expect(env.gossip.getProfile(entityId)?.entityId).toBe(entityId);
      expect(env.infrastructure!.verifiedProfileRoutes!.has(entityId)).toBe(true);
    }
    // The newest stay, the oldest leave, and the index by Runtime follows.
    const newest = stranger(announced - 1);
    const oldest = stranger(6);
    expect(env.gossip.getProfileByRuntimeId(newest.runtimeId)?.entityId).toBe(newest.entityId);
    expect(env.gossip.getProfileByRuntimeId(oldest.runtimeId)).toBeUndefined();
    const held = env.gossip.profiles.size;
    await closeInfraDb(env);

    restarted = createEmptyEnv(seed, 1);
    nameInState(restarted, { account, route, output });
    await loadGossipProfilesFromInfraDb(restarted, INFRA);
    // A start reads the rows; it writes none of them back.
    expect(restarted.infrastructure?.infraDbPendingWrites?.size ?? 0).toBe(0);
    expect(restarted.gossip.profiles.size).toBe(held);
    for (const entityId of needed) expect(restarted.gossip.getProfile(entityId)?.entityId).toBe(entityId);
    expect(await countRows(restarted)).toBe(held);
  } finally {
    await closeInfraDb(env);
    if (restarted) await closeInfraDb(restarted);
    await rm(infraPath, { recursive: true, force: true });
  }
}, 60_000);

const ephemeral = (seed: string): RuntimeReplica => {
  const env = createEmptyEnv(seed, 1);
  env.runtimeConfig = { ...env.runtimeConfig, storage: { ...env.runtimeConfig?.storage, enabled: false } };
  return env;
};

test('strangers with open sessions keep one route each, not the whole list', () => {
  const env = ephemeral('gossip-cap-sessions');
  const crowd = (index: number): string => hex(0xc0de00 + Math.floor(index / PER_RUNTIME), 20);
  const connected = hex(0xa11ce, 20);
  const sessions = new Set([connected]);
  env.infrastructure!.hasOpenDirectSession = runtimeId => sessions.has(runtimeId);
  // Three wallets and a hub without a session, and the first Entity of a connected wallet.
  const honest = [0, 1, 2, 3].map(index => stranger(index, { metadata: { ...template.metadata, isHub: index === 3 } }));
  const wallet = [4, 5, 6, 7].map(index => stranger(index, { runtimeId: connected }));
  for (const profile of [...honest, wallet[0]!]) hear(env, profile);
  for (let index = 0; index < CAP; index += 1) {
    sessions.add(crowd(index));
    hear(env, stranger(100 + index, { runtimeId: crowd(index) }));
  }
  expect(env.gossip.getProfile(wallet[0]!.entityId)).toBeDefined();
  for (const profile of [...honest, ...wallet.slice(1)]) {
    expect(env.gossip.makeRoom(profile)).toBe(true);
    hear(env, profile);
  }
  for (const profile of [...honest, ...wallet]) expect(env.gossip.getProfile(profile.entityId)).toBeDefined();
  for (let index = 0; index < CAP; index += PER_RUNTIME) {
    expect(env.gossip.getProfileByRuntimeId(crowd(index))).toBeDefined();
  }
  expect(env.gossip.profiles.size).toBeLessThanOrEqual(CAP);
}, 30_000);

test('strangers with open sessions cannot keep a connected newcomer out of a full list', () => {
  const env = ephemeral('gossip-cap-newcomer');
  env.infrastructure!.hasOpenDirectSession = () => true;
  for (let index = 0; index < CAP; index += 1) hear(env, stranger(index));
  const newcomer = stranger(CAP);
  const second = stranger(CAP + 1, { runtimeId: newcomer.runtimeId });
  expect(env.gossip.makeRoom(newcomer)).toBe(true);
  env.gossip.announce(newcomer);
  expect(env.gossip.getProfile(newcomer.entityId)).toBeDefined();
  // Its first route is enough to open an Account, and an Account keeps the rest.
  expect(env.gossip.makeRoom(second)).toBe(false);
  expect(env.gossip.profiles.size).toBe(CAP + 1);
}, 30_000);

test('a newcomer finds room while one stranger can leave, however many needed profiles stand before it', () => {
  const needed = 30_000;
  const gossip = createGossipLayer({ viewReferencedEntities: () => entityId => Number(BigInt(entityId)) <= needed });
  for (let index = 0; index < CAP; index += 1) gossip.announce(stranger(index));
  for (let index = CAP; index < CAP + 1_000; index += 1) {
    expect(gossip.makeRoom(stranger(index))).toBe(true);
    gossip.announce(stranger(index));
  }
  expect(gossip.getProfile(stranger(0).entityId)).toBeDefined();
  expect(gossip.getProfile(stranger(needed).entityId)).toBeUndefined();
}, 30_000);

test('a newcomer does not read the needed profiles again to find the only one that can leave', () => {
  let looks = 0;
  const gossip = createGossipLayer({
    viewReferencedEntities: () => entityId => {
      looks += 1;
      return Number(BigInt(entityId)) < CAP;
    },
  });
  for (let index = 0; index < CAP; index += 1) gossip.announce(stranger(index));
  for (let index = CAP; index < CAP + 100; index += 1) {
    expect(gossip.makeRoom(stranger(index))).toBe(true);
    gossip.announce(stranger(index));
  }
  expect(gossip.profiles.size).toBe(CAP);
  expect(gossip.getProfile(stranger(0).entityId)).toBeDefined();
  expect(looks).toBeLessThan(CAP + 100 * 200);
}, 30_000);

test('strangers do not make a full list read every waiting output again until the outbox changes', () => {
  const env = ephemeral('gossip-cap-view');
  let reads = 0;
  const output = (entityId: string) => ({
    get entityId() {
      reads += 1;
      return entityId;
    },
  }) as never;
  env.pendingNetworkOutputs = Array.from({ length: 1_000 }, (_, index) => output(stranger(index).entityId));
  for (let index = 0; index < CAP + 100; index += 1) env.gossip.announce(stranger(index));
  expect(env.gossip.getProfile(stranger(0).entityId)).toBeDefined();
  expect(reads).toBe(1_000);
  // A changed outbox is read again: what it no longer names may leave in its turn.
  env.pendingNetworkOutputs = [output(stranger(999).entityId)];
  for (let index = CAP + 100; index < CAP * 2 + 5_000; index += 1) env.gossip.announce(stranger(index));
  expect(env.gossip.getProfile(stranger(0).entityId)).toBeUndefined();
  expect(env.gossip.getProfile(stranger(999).entityId)).toBeDefined();
  expect(reads).toBe(1_001);
}, 30_000);

test('a list full of needed profiles is read whole once, not for each stranger', () => {
  let looks = 0;
  let needed = CAP;
  const gossip = createGossipLayer({
    viewReferencedEntities: () => entityId => {
      looks += 1;
      return Number(BigInt(entityId)) <= needed;
    },
  });
  for (let index = 0; index < CAP; index += 1) gossip.announce(stranger(index));
  for (let index = CAP; index < CAP + 100; index += 1) expect(gossip.makeRoom(stranger(index))).toBe(false);
  expect(looks).toBeLessThan(CAP + 100 * 100);
  needed = 0;
  expect(gossip.makeRoom(stranger(CAP))).toBe(true);
}, 30_000);

/** The largest profiles that the parser accepts: 1,000 Accounts of 16 tokens each. */
const large = (index: number, change: Partial<Profile> = {}): Profile => stranger(index, {
  accounts: Array.from({ length: 1_000 }, (_, account) => ({
    counterpartyId: hex(account + 1, 32),
    domain: { chainId: 1, depositoryAddress: hex(1, 20) },
    tokenCapacities: Object.fromEntries(Array.from({ length: 16 }, (__, token) => [
      token + 1, { inCapacity: 10n ** 18n + BigInt(token), outCapacity: 10n ** 18n },
    ])),
  })) as never,
  publicAccounts: Array.from({ length: 1_000 }, (_, account) => hex(account + 1, 32)),
  ...change,
});
const bytesOf = (profile: Profile): number => encodeCanonicalConsensusBytes(profile).byteLength;

test('one Runtime brings a bounded number of bytes, also with later versions of its profiles', () => {
  const gossip = createGossipLayer({ viewReferencedEntities: () => entityId => entityId === stranger(500).entityId });
  const announcer = hex(0xfeed, 20);
  const size = bytesOf(large(0, { runtimeId: announcer }));
  expect(size).toBeGreaterThan(400_000);
  const fits = Math.floor(LIMITS.MAX_GOSSIP_PROFILE_BYTES_PER_RUNTIME / size);
  for (let index = 0; index < fits + 20; index += 1) {
    const profile = index % 2 ? large(index, { runtimeId: announcer }) : stranger(index, { runtimeId: announcer });
    gossip.announce(profile);
    if (index % 2 === 0) gossip.announce(large(index, { runtimeId: announcer, lastUpdated: 2 }));
  }
  const held = gossip.getProfiles().reduce((sum, profile) => sum + bytesOf(profile), 0);
  expect(held).toBeLessThanOrEqual(LIMITS.MAX_GOSSIP_PROFILE_BYTES_PER_RUNTIME);
  expect(gossip.getProfiles().filter(profile => profile.accounts.length > 0)).toHaveLength(fits);
  // A refused version leaves the last one in place, a smaller version frees its bytes, and the state's Entities stay.
  expect(gossip.getProfile(stranger(2 * Math.floor((fits + 19) / 2)).entityId)?.lastUpdated).toBe(1);
  expect(gossip.makeRoom(large(499, { runtimeId: announcer }))).toBe(false);
  expect(gossip.makeRoom(large(500, { runtimeId: announcer }))).toBe(true);
  gossip.announce(stranger(0, { runtimeId: announcer, lastUpdated: 3 }));
  expect(gossip.makeRoom(large(499, { runtimeId: announcer }))).toBe(true);
  expect(gossip.makeRoom(large(499))).toBe(true);
  // The Entity of the state goes over the limit. The others still replace what they hold.
  gossip.announce(large(500, { runtimeId: announcer }));
  gossip.announce(large(500, { runtimeId: announcer, lastUpdated: 2 }));
  gossip.announce(large(499, { runtimeId: announcer }));
  expect(gossip.getProfile(stranger(499).entityId)).toBeUndefined();
  gossip.announce(large(1, { runtimeId: announcer, lastUpdated: 9 }));
  expect(gossip.getProfile(stranger(1).entityId)?.lastUpdated).toBe(9);
}, 30_000);

test('the parser forgets large profiles before it holds too many bytes of them', () => {
  const first = large(0);
  const canonical = canonicalizeProfile(first);
  expect(canonicalizeProfile(first)).toBe(canonical);
  const others = Math.ceil(32 * 1024 * 1024 / bytesOf(first));
  for (let index = 1; index <= others; index += 1) canonicalizeProfile(large(index));
  expect(canonicalizeProfile(first)).not.toBe(canonical);
}, 30_000);

test('large profiles of many Runtimes push out the oldest before the list holds too many bytes', () => {
  const gossip = createGossipLayer();
  const profileHanko = `0x${'ab'.repeat(HANKO_MAX_BYTES)}`;
  const heavy = (index: number): Profile => stranger(index, { metadata: { ...template.metadata, profileHanko } });
  const fits = Math.floor(LIMITS.MAX_GOSSIP_PROFILE_BYTES / bytesOf(heavy(0)));
  for (let index = 0; index < fits + 10; index += 1) {
    expect(gossip.makeRoom(heavy(index))).toBe(true);
    gossip.announce(heavy(index));
  }
  expect(gossip.profiles.size).toBeLessThanOrEqual(fits);
  expect(gossip.getProfile(stranger(0).entityId)).toBeUndefined();
  expect(gossip.getProfile(stranger(fits + 9).entityId)).toBeDefined();
  gossip.clearProfiles();
  for (let index = 0; index < fits; index += 1) gossip.announce(heavy(index));
  expect(gossip.profiles.size).toBe(fits);
}, 30_000);

test('one Runtime brings at most 1,000 profiles, and a refused one leaves no route', async () => {
  const env = ephemeral('gossip-cap-per-runtime');
  const p2p = startP2P(env, { relayUrls: [] });
  if (!p2p) throw new Error('TEST_REAL_P2P_NOT_STARTED');
  try {
    const announcer = hex(0xfeed, 20);
    for (let index = 0; index < PER_RUNTIME - 1; index += 1) hear(env, stranger(index, { runtimeId: announcer }));
    const profiles = [1, 2, 3].map(index => {
      const signingSeed = `gossip-cap-per-runtime-${index}`;
      return certifySingleSignerProfileFixture(buildCryptographicProfileFixture({
        entityId: deriveSingleSignerFixtureEntityId(signingSeed), signingSeed, name: 'Many', runtimeId: announcer,
      }), signingSeed);
    });
    await p2p.admitGossipAnnouncement(announcer, { profiles, jurisdictions: [] });
    expect(env.gossip.profiles.size).toBe(PER_RUNTIME);
    expect(env.infrastructure!.verifiedProfileRoutes!.size).toBe(PER_RUNTIME);
  } finally {
    await p2p.closeAndWait();
  }
});

test('a cleared list no longer finds a profile by its Runtime', async () => {
  const env = ephemeral('gossip-cap-clear');
  const [moved, other] = [stranger(1), stranger(2)];
  env.gossip.announce(moved);
  env.gossip.announce(other);
  await clearGossip(env, { runtimeId: moved.runtimeId });
  expect(env.gossip.getProfileByRuntimeId(moved.runtimeId)).toBeUndefined();
  expect(env.gossip.getProfileByRuntimeId(other.runtimeId)?.entityId).toBe(other.entityId);
  await clearGossip(env);
  expect(env.gossip.getProfileByRuntimeId(other.runtimeId)).toBeUndefined();
});
