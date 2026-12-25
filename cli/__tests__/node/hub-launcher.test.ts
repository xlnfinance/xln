import { startStandaloneRelayServer } from '../../../core/node/network/relay/standalone-server';
import { RuntimeP2P } from '../../../core/node/network/p2p/p2p';
import { buildHubDiscoveryPayload } from '../../../core/node/api/server/network/hub-discovery';
import { buildPublicHubDiscoveryPayload } from '../../../core/node/orchestrator/hub/public-discovery';
import { fundEntities } from '../../../core/scenarios/harness/boot';
import { expect, test } from 'bun:test';
import { bootSimulationEconomy, createLazyEntityParty, commitEntityTxs, findReplica, assertAllAccountsCertified, USDC } from '../../../core/__tests__/finance/simulation/economy-harness';
import { startOfficerRpc } from '../../../core/__tests__/orchestrator/credit-officer/rpc-fixture';
import { RemoteRuntimeAdapter } from '../../../core/node/api/runtime-adapter/remote';
import { deriveRuntimeAdapterCapabilityToken } from '../../../core/node/api/runtime-adapter/security/auth';
import { processRuntime } from '../../../core/runtime';
import { transitionRuntimeLifecycle } from '../../../core/runtime/replica/lifecycle';
import { converge } from '../../../core/scenarios/harness/helpers';
import { hubUsage, parseHubCommand as parse, runHubCommand as run } from '../../../packages/npm/xlnfinance/src/hub';

/** What the console line of the install page is on a computer without any installed name. */
const PROGRAM = 'bunx --bun xlnfinance@https://example.test/xlnfinance.tgz';

test('every line that the hub commands print can be typed as it stands', () => {
  expect(() => parse(['connect'], PROGRAM)).toThrow(`Every command begins with: ${PROGRAM}\n`);
  expect(hubUsage(PROGRAM)).not.toMatch(/(?:^|\s)xlnfinance (?:hub|open|dev)/m);
});

test('hub commands separate planning and startup from registration of a named local entity', () => {
  const entity = '0x' + '12'.repeat(32);
  const parseHubCommand = (args: string[]) => parse(args, PROGRAM);
  expect(parseHubCommand([]).action).toBe('start');
  expect(parseHubCommand(['plan']).action).toBe('plan');
  expect(parseHubCommand(['status', '--dev'])).toMatchObject({ action: 'status', dev: true, derive: false });
  for (const args of [
    ['status', '--derive-cli'], ['register'], ['register', entity], ['register', entity, ' '],
    ['register', 'bad', 'name'], ['register', entity, 'name', '--yes'], ['register', entity, 'name', '--derive-cli'], ['status', '--first'],
    ['register', entity, '€'.repeat(43)], ['connect', entity, entity, '1.01'], ['connect', entity, entity, '-1'],
    ['publish', entity], ['publish', entity, entity], ['publish', entity, 'peer'], ['publish', entity, entity, '1'],
  ]) expect(() => parseHubCommand(args)).toThrow();
});

test('actual hub registration needs reserves and a bilateral hub account, and confirms a committed profile once', async () => {
  const sim = await bootSimulationEconomy({
    name: 'hub-registration-cli',
    storageEnabled: true,
    partyDefs: [],
  });
  const { env } = sim;
  const adapter = new RemoteRuntimeAdapter();
  const oldSeed = process.env['XLN_RADAPTER_AUTH_SEED'];
  const seed = crypto.randomUUID();
  process.env['XLN_RADAPTER_AUTH_SEED'] = seed;
  const rpc = startOfficerRpc(env);
  try {
    const peer = await createLazyEntityParty(env, 'peer', 'Peer', sim.jurisdiction, { x: 20, y: 0, z: 0 });
    const applicant = await createLazyEntityParty(env, 'applicant', 'Applicant', sim.jurisdiction, { x: 0, y: 0, z: 0 });
    await fundEntities(env, sim.jadapter, [{ id: applicant.id, tokenId: USDC, amount: 17n }]);
    if (!env.runtimeId || !env.infrastructure) throw new Error('TEST_SETUP_INCOMPLETE');
    transitionRuntimeLifecycle(env.infrastructure, 'running');
    await adapter.connect({
      mode: 'remote', runtimeId: env.runtimeId, wsUrl: `ws://127.0.0.1:${rpc.port}/rpc`,
      authKey: deriveRuntimeAdapterCapabilityToken(seed, 'full', Date.now() + 60_000, { audience: env.runtimeId }),
    });
    const hub = (...args: string[]) => run(adapter, parse(args, PROGRAM), PROGRAM);
    expect(await hub('status', applicant.id)).not.toContain('xlnfinance hub');
    const register = (id: string) => hub('register', id, 'NewHub');
    const registerFirst = (id: string) => hub('register', id, 'Peer', '--first');
    const connect = (token = '1') => hub('connect', applicant.id, peer.id, token);
    const publish = (owner: string, other: string) => hub('publish', owner, other);
    const commit = async (action: Promise<string>) => {
      const [result] = await Promise.all([action, (async () => {
        const until = Date.now() + 2_000;
        while (!env.runtimeMempool?.entityInputs?.length && Date.now() < until) await Bun.sleep(10);
        await processRuntime(env);
        await converge(env, 24);
      })()]);
      return result;
    };
    await expect(register('0x' + '34'.repeat(32))).rejects.toThrow('HUB_ENTITY_NOT_LOCAL');
    await expect(register(peer.id)).rejects.toThrow('HUB_RESERVE_REQUIRED');
    await expect(register(applicant.id)).rejects.toThrow('HUB_PEER_REQUIRED');
    await expect(connect()).rejects.toThrow('HUB_PEER_REQUIRED');
    await expect(registerFirst(peer.id)).rejects.toThrow('HUB_RESERVE_REQUIRED');
    await fundEntities(env, sim.jadapter, [{ id: peer.id, tokenId: USDC, amount: 5n }]);
    expect(await commit(registerFirst(peer.id))).toContain('Hub role committed locally');
    await expect(registerFirst(applicant.id)).rejects.toThrow('HUB_NOT_FIRST');
    await expect(connect('2')).rejects.toThrow('HUB_RESERVE_REQUIRED');
    expect(adapter.nextCommandSequence).toBe(2);
    expect(await hub('status', applicant.id)).toContain(`Next: ${PROGRAM} hub connect ${applicant.id}`);
    expect(await commit(connect())).toContain('Bilateral hub account confirmed');
    await expect(connect()).rejects.toThrow(`You already have an Account with a hub. Next: ${PROGRAM} hub register ${applicant.id} "<name>"`);
    expect(await hub('status', applicant.id)).toContain(`Next: ${PROGRAM} hub register ${applicant.id} "<name>"`);
    await expect(publish(applicant.id, peer.id)).rejects.toThrow('HUB_ROLE_REQUIRED');
    await expect(publish(peer.id, applicant.id)).rejects.toThrow('HUB_PEER_REQUIRED');
    await assertAllAccountsCertified(env, 'before hub registration');
    const account = findReplica(env, applicant.id)[1].state.accounts.get(peer.id);
    expect(account?.state.deltas.get(USDC)).toMatchObject({ leftCreditLimit: 0n, rightCreditLimit: 0n });
    expect(account?.state.disputeConfig).toEqual({ leftResponseSeconds: 86_400, rightResponseSeconds: 86_400 });
    const outcome = await commit(register(applicant.id));
    expect(outcome).toContain('Hub role committed locally');
    expect(outcome).toContain('token #1 = 17');
    expect(env.gossip.getHubs().some(row => row.entityId === applicant.id && row.metadata.hubName === 'NewHub')).toBe(true);
    await expect(register(applicant.id)).rejects.toThrow('HUB_ROLE_ALREADY_ACTIVE_OR_UNKNOWN');
    await expect(publish(applicant.id, peer.id)).rejects.toThrow('HUB_ACCOUNT_ALREADY_PINNED');
    expect(adapter.nextCommandSequence).toBe(4);
    expect(outcome).toContain('token #1 out=0 in=0');
    await commitEntityTxs(env, peer, [{
      type: 'extendCredit', data: { counterpartyEntityId: applicant.id, tokenId: USDC, amount: 3201n },
    }]);
    const status = (owner: string) => hub('status', owner);
    expect(await status(applicant.id)).toContain('token #1 out=3201 in=0');
    expect(await status(peer.id)).toContain('local pin off');
    expect(env.gossip.getProfile(peer.id)?.accounts).toEqual([]);
    expect(await commit(publish(peer.id, applicant.id))).toContain('Public pin committed locally');
    expect(await status(peer.id)).toContain('local pin on');
    await expect(publish(peer.id, applicant.id)).rejects.toThrow('HUB_ACCOUNT_ALREADY_PINNED');
    expect(adapter.nextCommandSequence).toBe(5);
    const relay = startStandaloneRelayServer({ host: '127.0.0.1', port: 0, serverId: 'hub-launcher-test' });
    const p2p = new RuntimeP2P({
      env, runtimeId: env.runtimeId, relayUrls: [`ws://127.0.0.1:${relay.server.port}`],
      advertiseEntityIds: [applicant.id, peer.id], onEntityInputs: () => {}, onGossipProfiles: () => {},
    });
    try {
      p2p.connect();
      const directory = () => buildHubDiscoveryPayload({ env: null, relayStore: relay.store }).hubs;
      const until = Date.now() + 2_500;
      while (directory().length < 2 && Date.now() < until) await Bun.sleep(15);
      expect(directory()).toHaveLength(2);
      const listed = { entityId: applicant.id, name: 'NewHub', online: true };
      expect(directory().find(row => row.entityId === applicant.id)).toMatchObject({
        ...listed, metadata: { hubName: 'NewHub', isHub: true },
      });
      const hubs = buildPublicHubDiscoveryPayload({
        hubChildren: [], relayStore: relay.store, defaultJurisdiction: null, includeOffline: true,
      }).hubs;
      expect(hubs.find(row => row.entityId === applicant.id)).toMatchObject({
        ...listed, roleSource: 'verified-gossip-profile', routing: { peers: 1, outCapacity: '3000' },
      });
    } finally {
      await p2p.closeAndWait();
      relay.close();
    }
    await assertAllAccountsCertified(env, 'after hub registration');
  } finally {
    adapter.disconnect();
    await rpc.stop(true);
    if (oldSeed === undefined) delete process.env['XLN_RADAPTER_AUTH_SEED'];
    else process.env['XLN_RADAPTER_AUTH_SEED'] = oldSeed;
    await sim.close();
  }
}, 20_000);
