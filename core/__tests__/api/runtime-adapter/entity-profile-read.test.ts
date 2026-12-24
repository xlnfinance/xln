import { expect, test } from 'bun:test';
import type { Proposal } from '../../../entity/types';
import { resolveRuntimeAdapterRead } from '../../../node/api/runtime-adapter/resolve';
import type { RuntimeAdapterEntitySummary } from '../../../node/api/runtime-adapter/types';
import { createEmptyEnv } from '../../../runtime';
import { buildCryptographicProfileFixture, deriveSingleSignerFixtureEntityId } from '../../helpers/cryptographic-profile';
import { createEntityProposalFixture } from '../../helpers/entity-proposal-fixture';

test('explicit peer lookup rejects malformed and unavailable profiles without inventing a role', async () => {
  const env = createEmptyEnv('peer profile boundary');
  await expect(resolveRuntimeAdapterRead({ env }, 'entities', { entityId: 'unknown' })).rejects.toThrow(
    'entity profile lookup requires a 32-byte entity id',
  );
  await expect(resolveRuntimeAdapterRead({ env }, 'entities', { entityId: `0x${'12'.repeat(32)}` })).rejects.toThrow(
    'entity profile is unavailable',
  );
  expect(await resolveRuntimeAdapterRead({ env }, 'entities')).toEqual([]);
});

test('the draft of another director is counted until this seat has voted', async () => {
  const fixture = createEntityProposalFixture('votes wanted', 2n, ['1', '2']);
  const { env, replica, signerId } = fixture.createValidator('1');
  env.state.eReplicas.set(`${fixture.entityId}:${signerId}`, replica);
  const proposer = replica.state.config.validators.find(seat => seat !== signerId)!;
  const votes: Proposal['votes'] = new Map([[proposer, 'yes']]);
  const votesWanted = async () => (await resolveRuntimeAdapterRead<RuntimeAdapterEntitySummary[]>({ env }, 'entities'))
    .find(({ entityId }) => entityId === fixture.entityId)?.votesWanted;
  expect(await votesWanted()).toBeUndefined();
  replica.state.proposals = new Map([['draft', {
    id: 'draft', proposer, votes, created: 1,
    boardHash: `0x${'aa'.repeat(32)}`, boardEpoch: 0, actionHash: `0x${'bb'.repeat(32)}`,
    action: { type: 'collective_message', data: { message: 'Appoint CFO' } },
  }]]);
  expect(await votesWanted()).toBe(1);
  votes.set(signerId, 'yes');
  expect(await votesWanted()).toBeUndefined();
});

test('committed local role does not require a network profile; historical lookup stays offline', async () => {
  const fixture = createEntityProposalFixture('local profile lookup', 1n, ['1']);
  const { env, replica, signerId } = fixture.createValidator('1');
  env.state.height = 1;
  env.state.eReplicas.set(`${fixture.entityId}:${signerId}`, replica);
  const current = await resolveRuntimeAdapterRead<RuntimeAdapterEntitySummary[]>({ env }, 'entities', {
    entityId: fixture.entityId,
  });
  expect(current).toHaveLength(1);
  expect(current[0]).toMatchObject({ entityId: fixture.entityId, signerId, isHub: false });
  const historical = await resolveRuntimeAdapterRead({ env }, 'entities', {
    entityId: `0x${'13'.repeat(32)}`,
    atHeight: 1,
  });
  expect(historical).toEqual(current);
});

test('an explicit admin lookup publishes only the requested hub signer from a matching verified route', async () => {
  const env = createEmptyEnv('verified hub lookup');
  const buildHub = (signingSeed: string) => buildCryptographicProfileFixture({
    signingSeed, entityId: deriveSingleSignerFixtureEntityId(signingSeed), name: signingSeed, isHub: true, lastUpdated: 2,
  });
  const hub = buildHub('requested hub');
  const otherHub = buildHub('other hub');
  env.gossip.announce(hub);
  env.gossip.announce(otherHub);
  const query = { entityId: hub.entityId };
  const admin = { env, includeVerifiedHubSigner: true };
  const read = (context: typeof admin, requested?: typeof query) =>
    resolveRuntimeAdapterRead<RuntimeAdapterEntitySummary[]>(context, 'entities', requested);
  const projectedSigners = (summaries: RuntimeAdapterEntitySummary[]) => summaries.flatMap(summary =>
    summary.signerId ? [{ entityId: summary.entityId, signerId: summary.signerId }] : [],
  );
  expect(projectedSigners(await read(admin, query))).toEqual([]);

  const routes = new Map([hub, otherHub].map(profile => [profile.entityId, {
    runtimeId: profile.runtimeId, runtimeSignerId: profile.runtimeId, runtimeEncPubKey: profile.runtimeEncPubKey,
    lastUpdated: profile.lastUpdated,
  }]));
  env.infrastructure = { ...env.infrastructure, verifiedProfileRoutes: routes };
  expect(projectedSigners(await read({ env, includeVerifiedHubSigner: false }, query))).toEqual([]);
  expect(projectedSigners(await read(admin))).toEqual([]);
  expect(projectedSigners(await read(admin, query))).toEqual([{ entityId: hub.entityId, signerId: hub.runtimeId }]);

  const binding = routes.get(hub.entityId)!;
  routes.set(hub.entityId, { ...binding, lastUpdated: binding.lastUpdated - 1 });
  expect(projectedSigners(await read(admin, query))).toEqual([]);
});
