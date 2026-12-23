import { afterAll, expect, mock, spyOn, test } from 'bun:test';

// Bun shares one module registry across test files and a mock.module cannot be
// undone. Only the wallet store, adapter and command bus are replaced: they
// need a browser (storage, document theme) or Vite build defines to load, so
// no Bun test can use the real ones. Every other dependency is the real
// module, spied on, with each spy restored when this file ends.
const shown: string[] = [];
mock.module('./store', () => ({
  useApp: { getState: () => ({ toast: (text: string) => shown.push(text), setChainSync: () => {} }) },
}));
const sends: unknown[] = [];
mock.module('./commands', () => ({
  haltSentence: () => 'halted',
  sendRuntimeInput: async (input: unknown) => {
    sends.push(input);
    return { ok: true };
  },
}));
mock.module('./adapter', () => ({
  getAdapter: () => null,
  getEmbeddedEnv: () => null,
  requireAdapter: () => ({ read: async () => [] }),
  connectEmbedded: async () => {},
  lockEmbeddedRuntime: async () => {},
}));
const roles = await import('./financial/roles');
const onboarding = await import('@xln/frontend/lib/utils/onboarding/onboardingPreferences');
let releaseHydration: () => void = () => {};
const hydration = spyOn(onboarding, 'hydrateJurisdictionPolicyDefaults').mockImplementation(
  () => new Promise(resolve => (releaseHydration = () => resolve({ softLimitUsd: 1, hardLimitUsd: 1, maxFeeUsd: 0 }))),
);
const hubRole = spyOn(roles, 'knownHubRole').mockImplementation(() => true);
const spies = [
  hubRole,
  spyOn(onboarding, 'getOpenAccountRebalancePolicyData').mockImplementation(() => null),
  hydration,
];
afterAll(() => {
  for (const spy of spies) spy.mockRestore();
});

const { accountOpenedOrPending, accountReady, openFirstHubAccount } = await import('./hosted');
const { isChainCatchupCancelled } = await import('./chain-catchup');

const hubId = `0x${'ab'.repeat(32)}`;
const entityId = `0x${'cd'.repeat(32)}`;
const stack = {
  apiBase: 'http://localhost',
  relayUrl: 'ws://localhost/relay',
  jurisdiction: { name: 'Testnet' },
  jurisdictions: [],
  hubs: [{ entityId: hubId, name: 'H1', online: true, operator: true }],
} as unknown as Parameters<typeof openFirstHubAccount>[2];
const env = { state: { eReplicas: new Map() }, runtimeMempool: { runtimeTxs: [], entityInputs: [] } } as unknown as Parameters<
  typeof openFirstHubAccount
>[1];
const xlnWith = (connected: () => boolean, bootstrapEntityRoutes?: (ids: string[], ms: number) => Promise<boolean>) =>
  ({
    getP2P: () => ({ isConnected: connected, bootstrapEntityRoutes }),
    ensureGossipProfiles: async () => {},
    getTokenInfo: () => ({ decimals: 6 }),
  }) as unknown as Parameters<typeof openFirstHubAccount>[0];

const settle = (promise: Promise<void>) => promise.then(() => null, (error: unknown) => error);

const absentHub = `0x${'12'.repeat(32)}`;
const signerId = `0x${'ef'.repeat(20)}`;

test('a locally opened pair blocks duplicate credit before and after the first signed frame', () => {
  const account = { currentHeight: 0 };
  const replica = { state: { accounts: new Map([[hubId, account]]) }, mempool: [] };
  const local = { ...env, state: { eReplicas: new Map([[`${entityId}:${signerId}`, replica]]) } } as unknown as typeof env;
  expect(accountOpenedOrPending(local, entityId, hubId)).toBe(true);
  expect(accountReady(local, entityId, hubId)).toBe(false);
  account.currentHeight = 1;
  expect(accountReady(local, entityId, hubId)).toBe(true);
  expect(accountOpenedOrPending(local, entityId, hubId)).toBe(true);
});

test('a cached hub profile skips the graph fetch but still requires the hub role', async () => {
  sends.length = 0;
  shown.length = 0;
  const cached = { ...env, gossip: { getProfile: () => ({ entityId: hubId }) } } as unknown as typeof env;
  const ensureGossipProfiles = mock(async () => true);
  const handshake = mock(async () => true);
  const xln = Object.assign(xlnWith(() => true, handshake), { ensureGossipProfiles });
  hubRole.mockImplementationOnce(() => false);
  await openFirstHubAccount(xln, cached, stack, entityId, signerId, () => true);
  expect(ensureGossipProfiles).not.toHaveBeenCalled();
  expect(handshake).toHaveBeenCalledWith([hubId], 750);
  expect(shown[0]).toContain('ACCOUNT_PARTY_ROLE_UNAVAILABLE');
  expect(sends).toEqual([]);
});

test('an operator listing alone does not grant credit to a user or an unknown entity', async () => {
  for (const role of [false, null]) {
    sends.length = 0;
    shown.length = 0;
    hydration.mockClear();
    hubRole.mockImplementationOnce(() => role);
    await openFirstHubAccount(xlnWith(() => true), env, stack, entityId, signerId, () => true);
    expect(hydration).not.toHaveBeenCalled();
    expect(sends).toEqual([]);
    expect(shown[0]).toContain('ACCOUNT_PARTY_ROLE_UNAVAILABLE');
  }
});

test('an existing account with a hub missing from discovery prevents another automatic credit line', async () => {
  sends.length = 0;
  const replica = { state: { config: {}, accounts: new Map([[absentHub, {}]]) }, mempool: [] };
  const existing = { ...env, state: { eReplicas: new Map([[`${entityId}:${signerId}`, replica]]) } } as unknown as typeof env;
  const connected = mock(() => true);
  await openFirstHubAccount(xlnWith(connected), existing, stack, entityId, signerId, () => true);
  expect(connected).not.toHaveBeenCalled();
  expect(sends).toEqual([]);
});

test('an open to another hub queued during policy hydration prevents automatic credit', async () => {
  sends.length = 0;
  const input = { entityId, signerId, entityTxs: [{ type: 'openAccount', data: { targetEntityId: absentHub, tokenId: 1 } }] };
  const entityInputs: (typeof input)[] = [];
  const pending = { ...env, runtimeMempool: { runtimeTxs: [], entityInputs } } as unknown as typeof env;
  hydration.mockImplementationOnce(async () => {
    entityInputs.push(input);
    return { softLimitUsd: 1, hardLimitUsd: 1, maxFeeUsd: 0 };
  });
  const jurisdictionsPayload = { jurisdictions: {} };
  await openFirstHubAccount(xlnWith(() => true), pending, { ...stack, jurisdictionsPayload }, entityId, signerId, () => true);
  expect(hydration).toHaveBeenCalledWith(stack.jurisdiction.name, expect.any(Function), jurisdictionsPayload);
  expect(entityInputs).toHaveLength(1);
  expect(sends).toEqual([]);
});

test('only an operator hub opens by itself; a stranger needs an explicit choice', async () => {
  const stranger = { entityId: absentHub, name: 'A', online: true, operator: false };
  const routed = async (candidate: typeof stack) => {
    const ids: string[][] = [];
    let session = true;
    const xln = xlnWith(() => true, async requested => {
      ids.push(requested);
      session = false;
      return true;
    });
    await settle(openFirstHubAccount(xln, env, candidate, entityId, signerId, () => session));
    return ids;
  };
  expect(await routed({ ...stack, hubs: [stranger, ...stack.hubs] })).toEqual([[hubId]]);
  expect(await routed({ ...stack, hubs: [stranger] })).toEqual([]);
  expect(await routed({ ...stack, hubs: [stranger, ...stack.hubs], firstHubId: absentHub })).toEqual([[absentHub]]);
});

test('a session replaced during the first hub handshake cannot send a proposal', async () => {
  sends.length = 0;
  shown.length = 0;
  let session = true;
  const handshake = mock(async (ids: string[], ms: number) => {
    expect(ids).toEqual([hubId]);
    expect(ms).toBeGreaterThan(0);
    expect(ms).toBeLessThanOrEqual(1000);
    session = false;
    return true;
  });
  const xln = xlnWith(() => true, handshake);
  const result = await settle(openFirstHubAccount(xln, env, stack, entityId, `0x${'ef'.repeat(20)}`, () => session));
  expect(handshake).toHaveBeenCalledTimes(1);
  expect(isChainCatchupCancelled(result)).toBe(true);
  expect(sends).toEqual([]);
  expect(shown).toEqual([]);
});

test('a session replaced during policy hydration sends nothing and shows no toast', async () => {
  sends.length = 0;
  shown.length = 0;
  let session = true;
  const run = settle(openFirstHubAccount(xlnWith(() => true), env, stack, entityId, `0x${'ef'.repeat(20)}`, () => session));
  await new Promise(resolve => setTimeout(resolve, 20));
  session = false;
  releaseHydration();
  expect(isChainCatchupCancelled(await run)).toBe(true);
  expect(sends).toEqual([]);
  expect(shown).toEqual([]);
});

test('a session replaced while waiting for the relay sends nothing and shows no relay toast', async () => {
  sends.length = 0;
  shown.length = 0;
  let session = true;
  const run = settle(openFirstHubAccount(xlnWith(() => false), env, stack, entityId, `0x${'ef'.repeat(20)}`, () => session));
  await new Promise(resolve => setTimeout(resolve, 150));
  session = false;
  expect(isChainCatchupCancelled(await run)).toBe(true);
  expect(sends).toEqual([]);
  expect(shown).toEqual([]);
});

test('the first hub Account extends the default 50,000 USD multi-asset credit line and policy to the hub', async () => {
  sends.length = 0;
  shown.length = 0;
  let session = true;
  // A slow handshake leaves the proposal to normal queued delivery.
  const xln = xlnWith(
    () => true,
    async () => false,
  );
  const run = settle(openFirstHubAccount(xln, env, stack, entityId, `0x${'ef'.repeat(20)}`, () => session));
  await new Promise(resolve => setTimeout(resolve, 20));
  releaseHydration();
  while (sends.length === 0) await new Promise(resolve => setTimeout(resolve, 5));
  session = false;
  expect(isChainCatchupCancelled(await run)).toBe(true);
  const input = sends[0] as { entityInputs: Array<{ entityTxs: Array<{ type: string; data: Record<string, unknown> }> }> };
  const txs = input.entityInputs[0]!.entityTxs;
  expect(txs.map(tx => tx.type)).toEqual(['openAccount', 'extendCredit', 'extendCredit', 'setAccountCreditPolicy']);
  expect(txs[0]!.data['creditAmount']).toBe(50_000_000_000n);
  expect(txs[0]!.data['tokenId']).toBe(1);
  expect(txs[1]!.data).toMatchObject({ counterpartyEntityId: hubId, tokenId: 3, amount: 50_000_000_000n });
  expect(txs[2]!.data).toMatchObject({ counterpartyEntityId: hubId, tokenId: 2, amount: 20_000_000_000_000_000_000n });
  expect(txs[3]!.data).toMatchObject({
    counterpartyEntityId: hubId,
    usdCreditLimitMinor: 50_000_000_000n,
    maxRebalanceFeeBps: 0,
  });
});
