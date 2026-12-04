import { expect, test } from 'bun:test';

import { handleKnownProfileRequest } from '../../../node/api/server/network/gossip-profiles';
import type { Profile } from '../../../entity/profile';
import { safeParse } from '../../../protocol/serialization';
import { createEmptyEnv } from '../../../runtime';
import { createGossipProfileAdmission } from '../../../node/api/server/network/gossip-admission';
import {
  createGossipProfileLookupBatcher,
  GOSSIP_PROFILE_LOOKUP_BATCH_MAX_IDS,
} from '../../../node/api/server/network/gossip-lookup';

const entityId = (index: number): string => `0x${index.toString(16).padStart(64, '0')}`;

const profile = (id: string, peers: string[] = []): Profile =>
  ({
    entityId: id,
    entityEncryptionPublicKey: `0x${'11'.repeat(32)}`,
    runtimeId: `0x${id.slice(2, 42)}`,
    runtimeEncPubKey: `0x${'22'.repeat(32)}`,
    name: id.slice(-8),
    avatar: '',
    bio: '',
    website: '',
    lastUpdated: 1,
    publicAccounts: peers,
    accounts: peers.map(counterpartyId => ({ counterpartyId })),
    wsUrl: null,
    relays: [],
    metadata: { isHub: peers.length > 0 },
  }) as Profile;

test('known-profile inspection resolves a large peer bundle from the keyed Runtime graph', async () => {
  const env = createEmptyEnv('gossip-profile-keyed-lookup');
  const hubId = entityId(10_001);
  const peerIds = Array.from({ length: 2_000 }, (_, index) => entityId(index + 1));
  for (const peerId of peerIds) env.gossip.profiles.set(peerId, profile(peerId));
  env.gossip.profiles.set(hubId, profile(hubId, peerIds));
  env.gossip.getProfiles = () => {
    throw new Error('GOSSIP_PROFILE_ROUTE_MUST_NOT_SCAN_DIRECTORY');
  };

  const response = handleKnownProfileRequest({
    request: new Request(`http://localhost/api/gossip/profile?entityId=${hubId}`),
    env,
    relayStore: null,
    headers: { 'content-type': 'application/json' },
  });
  const payload = safeParse(await response.text()) as { found: boolean; peers: Profile[] };

  expect(response.status).toBe(200);
  expect(payload.found).toBe(true);
  expect(payload.peers).toHaveLength(peerIds.length);
  expect(new Set(payload.peers.map(item => item.entityId)).size).toBe(peerIds.length);
});

test('a profile lookup batch never outgrows the relay cap, and a full batch costs a new admission', async () => {
  // Only the miss that opened a batch was charged, and batches had no size
  // cap: one caller could pile thousands of ids into one relay request, which
  // the relay refused whole, failing every caller riding in it.
  const batcher = createGossipProfileLookupBatcher(createGossipProfileAdmission(60_000, 1, 300));
  const fetched: string[][] = [];
  const fetchProfiles = async (entityIds: string[]) => {
    fetched.push(entityIds);
  };
  const id = (index: number) => `0x${index.toString(16).padStart(64, '0')}`;
  const pending: Array<Promise<void>> = [];
  for (let index = 0; index < GOSSIP_PROFILE_LOOKUP_BATCH_MAX_IDS; index += 1) {
    const lookup = batcher.lookup(id(index), 'client-a', fetchProfiles);
    expect(lookup).not.toBe('rate-limited');
    pending.push(lookup as Promise<void>);
  }
  expect(batcher.lookup(id(GOSSIP_PROFILE_LOOKUP_BATCH_MAX_IDS), 'client-a', fetchProfiles)).toBe('rate-limited');
  const other = batcher.lookup(id(GOSSIP_PROFILE_LOOKUP_BATCH_MAX_IDS), 'client-b', fetchProfiles);
  expect(other).not.toBe('rate-limited');
  await Promise.all([...pending, other as Promise<void>]);
  // Independent quiet-window timers may flush either request first. Neither
  // completion order nor wall-clock scheduling owns financial output order.
  expect(fetched).toHaveLength(2);
  expect(fetched).toContainEqual(Array.from({ length: GOSSIP_PROFILE_LOOKUP_BATCH_MAX_IDS }, (_, index) => id(index)));
  expect(fetched).toContainEqual([id(GOSSIP_PROFILE_LOOKUP_BATCH_MAX_IDS)]);
});
