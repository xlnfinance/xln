import { expect, test } from 'bun:test';
import { decodePublicHubResponse, hubDirectoryLabel, parseHubDirectory } from '../../../frontend/src/lib/utils/onboarding/hub-directory';
import type { Stack } from './hosted';
import { chooseFirstTestHub, firstTestHubs, settleStackDiscovery } from './stack-discovery';

const jurisdiction = {
  key: 'testnet', name: 'Testnet', chainId: 31337, rpcUrl: 'http://localhost/rpc',
  blockTimeMs: 10_000, entityRegistryDeploymentBlock: 2,
  contracts: { account: 'account', depository: `0x${'ab'.repeat(20)}`, entityRegistry: 'entityRegistry', clauseEvaluator: 'clauseEvaluator' },
};
const h1 = {
  entityId: `0x${'11'.repeat(32)}`, name: 'H1', online: true, operator: true,
  chainId: jurisdiction.chainId, depositoryAddress: jurisdiction.contracts.depository,
};
const h2 = { ...h1, entityId: `0x${'22'.repeat(32)}`, name: 'H2' };
const stack: Stack = {
  apiBase: 'http://localhost', relayUrl: 'ws://localhost/relay',
  jurisdiction, jurisdictions: [jurisdiction], hubs: [h1, h2],
};

test('test hubs require the primary chain and depository, and every active chain must be a testnet', () => {
  for (const wrong of [{ ...h2, chainId: 31338 }, { ...h2, depositoryAddress: `0x${'cd'.repeat(20)}` }]) {
    const discovered = { ...stack, hubs: [h1, wrong] };
    expect(firstTestHubs(discovered)).toEqual([h1]);
    expect(() => chooseFirstTestHub(discovered, h2.entityId)).toThrow('Selected test hub unavailable');
  }
  expect(firstTestHubs({ ...stack, jurisdictions: [jurisdiction, { ...jurisdiction, chainId: 1 }] })).toEqual([]);
});

test('selecting H2 is recorded as an explicit choice and never substitutes H1 on rediscovery', () => {
  expect(chooseFirstTestHub(stack, h2.entityId)).toEqual({ ...stack, firstHubId: h2.entityId });
  expect(chooseFirstTestHub(stack, '')).toBe(stack);
  for (const hubs of [[h1], [h1, { ...h2, online: false }]]) {
    expect(() => chooseFirstTestHub({ ...stack, hubs }, h2.entityId)).toThrow('Selected test hub unavailable');
  }
});

test('discovery rejection ends probing with the original error and no usable stack', async () => {
  expect(await settleStackDiscovery(Promise.reject(new Error('HTTP 503')))).toEqual({
    stack: null, error: 'HTTP 503',
  });
});

test('non-Error discovery rejection is still visible', async () => {
  expect(await settleStackDiscovery(Promise.reject('JURISDICTION_PUBLIC_RPC_UNMAPPED:test'))).toEqual({
    stack: null, error: 'JURISDICTION_PUBLIC_RPC_UNMAPPED:test',
  });
});

test('retry uses a new discovery result and clears the prior failure', async () => {
  const failed = await settleStackDiscovery(Promise.reject(new Error('HTTP 500')));
  expect(failed.stack).toBeNull();
  expect(failed.error).toBe('HTTP 500');
  const retried = await settleStackDiscovery(Promise.resolve(stack));
  expect(retried.stack).toBe(stack);
  expect(retried.error).toBeNull();
});

test('successful discovery with no networks stays offline with no networks invented', async () => {
  expect(await settleStackDiscovery(Promise.resolve(null))).toEqual({ stack: null, error: null });
});

test('display all discovered hubs, recommend only a positive online USDC route and keep atomic amounts exact', () => {
  const routing = { tokenId: 1, peers: 2, reachable: 3, outCapacity: '12000000000000000000000000', recommended: true };
  const entry = { ...h1, roleSource: 'operator-config', metadata: { isHub: true, jurisdiction: h1 }, routing };
  const [live, offline] = parseHubDirectory({ hubs: [
    { ...entry, entityId: h2.entityId, online: false }, entry,
  ] });
  if (!live || !offline) throw new Error('missing hub');
  expect(live.entityId).toBe(h1.entityId);
  expect(live.operator).toBe(true);
  const [stranger] = parseHubDirectory({ hubs: [{ ...entry, roleSource: 'verified-gossip-profile' }] });
  expect(stranger?.operator).toBe(false);
  expect(stranger && hubDirectoryLabel(stranger)).not.toContain('Run by this site');
  expect(hubDirectoryLabel(live)).toContain('Run by this site · Recommended · 2 direct · 3 within two hops');
  expect(hubDirectoryLabel(live)).toContain('12,000,000,000,000,000,000 USDC');
  expect(offline.routing?.recommended).toBe(false);
  expect(hubDirectoryLabel(offline)).toBe('Offline');
  for (const invalid of [{ peers: 0 }, { peers: 4 }, { peers: 1.1 }, { tokenId: 2 }, { outCapacity: '0' },
    { outCapacity: '-1' }, { outCapacity: 1 }, { outCapacity: '1e12' }]) {
    const [row] = parseHubDirectory({ hubs: [{ ...entry, routing: { ...routing, ...invalid } }] });
    expect(row?.routing?.recommended).not.toBe(true);
  }
  expect(() => parseHubDirectory({ hubs: [entry, entry] })).toThrow('HUB_DIRECTORY_DUPLICATE');
});

test('onboarding accepts directory metrics without treating them as evidence of a hub role', () => {
  const identity = { entityId: h1.entityId, roleSource: 'verified-gossip-profile', metadata: {
    isHub: true, jurisdiction: { name: jurisdiction.name, chainId: h1.chainId, depositoryAddress: h1.depositoryAddress },
  } } as const;
  const read = (extra: object) => decodePublicHubResponse({
    ok: true, count: 1, serverTime: 1, hubs: [{ ...identity, ...extra }],
  }).hubs;
  const hints = { routing: { recommended: true }, links: [{ roleSource: 'operator-config' }] };
  expect(read({})).toEqual([identity]);
  expect(read(hints)).toEqual([identity]);
  expect(() => read({ ...hints, roleSource: 'unknown' })).toThrow('PUBLIC_HUB_AUTHORITY_INVALID');
  expect(() => read({ ...hints, unknown: true })).toThrow('PUBLIC_HUB_EXTRA_FIELD');
});
