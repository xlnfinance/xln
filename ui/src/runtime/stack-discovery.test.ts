import { expect, test } from 'bun:test';
import type { Stack } from './hosted';
import { chooseFirstTestHub, firstTestHubs, settleStackDiscovery } from './stack-discovery';

const jurisdiction = {
  key: 'testnet', name: 'Testnet', chainId: 31337, rpcUrl: 'http://localhost/rpc',
  blockTimeMs: 10_000, entityRegistryDeploymentBlock: 2,
  contracts: { account: 'account', depository: `0x${'ab'.repeat(20)}`, entityRegistry: 'entityRegistry', clauseEvaluator: 'clauseEvaluator' },
};
const h1 = {
  entityId: `0x${'11'.repeat(32)}`, name: 'H1', online: true,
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

test('selecting H2 preserves discovery order in the source and never substitutes H1 on rediscovery', () => {
  expect(chooseFirstTestHub(stack, h2.entityId).hubs).toEqual([h2, h1]);
  expect(stack.hubs).toEqual([h1, h2]);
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
