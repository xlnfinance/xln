import { afterAll, expect, mock, spyOn, test } from 'bun:test';
import { encodeUsdReferenceTokensRecord } from '@xln/core/jurisdiction/adapter/kernel/jurisdiction-loader';
import { usdReferenceTokens } from '../testing/account';
import type { VaultMeta } from './store';
import type { WalletSetup } from './wallet-setup';

// Bun shares one module registry across test files and a mock.module cannot be
// undone. Only the wallet store, adapter and command bus are replaced: they
// need a browser (storage, document theme) or Vite build defines to load, so
// no Bun test can use the real ones. Every other dependency is the real
// module, spied on, with the spy restored when this file ends.
const shown: string[] = [];
let saved: VaultMeta | null = null;
mock.module('./store', () => ({
  clearVaultSignedOut: () => {},
  isVaultSignedOut: () => false,
  useApp: {
    getState: () => ({
      toast: (text: string) => shown.push(text),
      setChainSync: () => {},
      commandReady: true,
      vaults: saved ? [saved] : [],
      addVault: (vault: VaultMeta) => { saved = vault; },
    }),
  },
}));
type Sent = { entityInputs: Array<{ entityTxs: Array<{ type: string; data: Record<string, unknown> }> }> };
const sends: Sent[] = [];
mock.module('./commands', () => ({
  haltSentence: () => 'halted',
  ACCESS_ENDED: 'adapter-access-ended',
  accessEndedSentence: () => 'ended',
  sendRuntimeInput: async (input: Sent) => {
    sends.push(input);
    return { ok: true };
  },
}));
// An answer that the wallet waits for while it prepares an Account. Tests change the world inside it.
let duringRead: () => void = () => {};
mock.module('./adapter', () => ({
  getAdapter: () => null,
  getEmbeddedEnv: () => null,
  requireAdapter: () => ({
    read: async () => {
      duringRead();
      return [];
    },
  }),
  connectEmbedded: async () => {},
  lockEmbeddedRuntime: async () => {},
}));
const roles = await import('./financial/roles');
const hubRole = spyOn(roles, 'knownHubRole').mockImplementation(() => true);
afterAll(() => hubRole.mockRestore());

const { accountOpenedOrPending, accountReady, assertNetworkGoesOn, openChosenHubAccounts, pickJurisdictions } = await import('./hosted');
const { applyNodeSetup, deriveNodeOwner, onNodeNetwork } = await import('./node-owner');
const { isChainCatchupCancelled } = await import('./chain-catchup');

test('wallet discovery accepts a spaced active status and keeps unannounced XLNC mainnet closed', () => {
  const row = {
    chainId: 31337, currency: 'ETH', rpc: '/rpc', entityRegistryDeploymentBlock: 2,
    contracts: { depository: '0x' + '11'.repeat(20), entityRegistry: '0x' + '22'.repeat(20) },
  };
  const read = (status: string) => pickJurisdictions({ jurisdictions: {
    home: { ...row, status },
    announced: { ...row, chainId: 2050, rpc: '/rpc3', status: 'pending' },
    missing: { ...row, chainId: 2050, rpc: '/rpc3' },
  } }, 'https://xln.finance');
  expect(read(' Active ')).toEqual(read('active'));
  expect(read(' Active ').map(chain => chain.key)).toEqual(['home']);
});

type Xln = Parameters<typeof openChosenHubAccounts>[0];
type Env = Parameters<typeof openChosenHubAccounts>[1];
type Stack = Parameters<typeof openChosenHubAccounts>[2];

const hubId = `0x${'ab'.repeat(32)}`;
const strangerId = `0x${'12'.repeat(32)}`;
const entityId = `0x${'cd'.repeat(32)}`;
const signerId = `0x${'ef'.repeat(20)}`;
const network = { chainId: 31337, depositoryAddress: `0x${'aa'.repeat(20)}` };
const ownHub = { ...network, entityId: hubId, name: 'H1', online: true, operator: true };
const stranger = { ...network, entityId: strangerId, name: 'A', online: true, operator: false };
const stackWith = (...hubs: Stack['hubs']): Stack => ({
  apiBase: 'http://localhost',
  relayUrl: 'ws://localhost/relay',
  jurisdiction: { name: 'Testnet' },
  jurisdictions: [],
  hubs,
}) as unknown as Stack;
const stack = stackWith(ownHub);
/** The Entity of a new wallet: its network names its dollar, as the committed configuration of a real one does. */
const owner = { mempool: [], state: { config: { jurisdiction: { ...network, usdReferenceTokens } }, accounts: new Map() } };
const env = {
  state: { eReplicas: new Map([[`${entityId}:${signerId}`, owner]]) },
  runtimeMempool: { runtimeTxs: [], entityInputs: [] },
} as unknown as Env;
const envWith = (replica: object): Env =>
  ({ ...env, state: { eReplicas: new Map([[`${entityId}:${signerId}`, { mempool: [], ...replica }]]) } }) as unknown as Env;
const xlnWith = (connected: () => boolean, bootstrapEntityRoutes?: (ids: string[], ms: number) => Promise<boolean>) =>
  ({
    getP2P: () => ({ isConnected: connected, bootstrapEntityRoutes }),
    ensureGossipProfiles: async () => {},
    getTokenInfo: () => ({ decimals: 6 }),
  }) as unknown as Xln;

const setup: WalletSetup = {
  name: 'Alice',
  hubIds: [hubId],
  collateral: { mode: 'autopilot', softLimitUsd: 500, hardLimitUsd: 10_000, maxFeeUsd: 15 },
  networks: ['testnet'],
};

/** Returns the error that ended the opening, or null. Every test starts from an empty record. */
async function attempt(xln: Xln, onEnv: Env, onStack: Stack, choice: WalletSetup, owns: () => boolean, onRead = () => {}) {
  sends.length = 0;
  shown.length = 0;
  duringRead = onRead;
  return openChosenHubAccounts(xln, onEnv, onStack, choice, entityId, signerId, owns).then(() => null, (error: unknown) => error);
}

/** What the wallet signs. The session ends with the send, because the hub's answer is not part of these tests. */
async function openingTxs(onStack: Stack, choice: WalletSetup) {
  // A slow handshake leaves the proposal to normal queued delivery.
  const ended = await attempt(xlnWith(() => true, async () => false), env, onStack, choice, () => sends.length === 0);
  expect(isChainCatchupCancelled(ended)).toBe(true);
  expect(sends).toHaveLength(1);
  return sends[0]!.entityInputs[0]!.entityTxs;
}

test('a locally opened pair blocks duplicate credit before and after the first signed frame', () => {
  const account = { currentHeight: 0 };
  const local = envWith({ state: { accounts: new Map([[hubId, account]]) } });
  expect(accountOpenedOrPending(local, entityId, hubId)).toBe(true);
  expect(accountReady(local, entityId, hubId)).toBe(false);
  account.currentHeight = 1;
  expect(accountReady(local, entityId, hubId)).toBe(true);
  expect(accountOpenedOrPending(local, entityId, hubId)).toBe(true);
});

test('a cached hub profile skips the graph fetch but still requires the hub role', async () => {
  const cached = { ...env, gossip: { getProfile: () => ({ entityId: hubId }) } } as unknown as Env;
  const ensureGossipProfiles = mock(async () => true);
  const handshake = mock(async () => true);
  const xln = Object.assign(xlnWith(() => true, handshake), { ensureGossipProfiles });
  hubRole.mockImplementationOnce(() => false);
  expect(await attempt(xln, cached, stack, setup, () => true)).toBeNull();
  expect(ensureGossipProfiles).not.toHaveBeenCalled();
  expect(handshake).toHaveBeenCalledWith([hubId], 750);
  expect(shown[0]).toContain('ACCOUNT_PARTY_ROLE_UNAVAILABLE');
  expect(sends).toEqual([]);
});

test('an operator listing alone does not grant credit to a user or an unknown entity', async () => {
  for (const role of [false, null]) {
    hubRole.mockImplementationOnce(() => role);
    expect(await attempt(xlnWith(() => true), env, stack, setup, () => true)).toBeNull();
    expect(sends).toEqual([]);
    expect(shown[0]).toContain('ACCOUNT_PARTY_ROLE_UNAVAILABLE');
  }
});

test('an Account that is already open gets no second credit line and no handshake', async () => {
  const connected = mock(() => true);
  const existing = envWith({ state: { config: {}, accounts: new Map([[hubId, {}]]) } });
  expect(await attempt(xlnWith(connected), existing, stack, setup, () => true)).toBeNull();
  expect(connected).not.toHaveBeenCalled();
  expect(sends).toEqual([]);
});

test('an Account that the person opened during the preparation is not opened twice', async () => {
  const input = { entityId, signerId, entityTxs: [{ type: 'openAccount', data: { targetEntityId: hubId, tokenId: 1 } }] };
  const entityInputs: (typeof input)[] = [];
  const pending = { ...env, runtimeMempool: { runtimeTxs: [], entityInputs } } as unknown as Env;
  expect(await attempt(xlnWith(() => true), pending, stack, setup, () => true, () => entityInputs.push(input))).toBeNull();
  expect(entityInputs).toHaveLength(1);
  expect(sends).toEqual([]);
});

test('only the chosen hubs are opened, never a stranger or another hub by itself', async () => {
  const routed = async (hubs: Stack['hubs'], hubIds: string[], onEnv = env) => {
    const ids: string[][] = [];
    let session = true;
    const xln = xlnWith(() => true, async requested => {
      ids.push(requested);
      session = false;
      return true;
    });
    await attempt(xln, onEnv, stackWith(...hubs), { ...setup, hubIds }, () => session);
    expect(sends).toEqual([]);
    return ids;
  };
  expect(await routed([stranger, ownHub], [hubId])).toEqual([[hubId]]);
  expect(await routed([stranger, ownHub], [strangerId])).toEqual([[strangerId]]);
  expect(await routed([stranger, ownHub], [])).toEqual([]);
  // A chosen hub that left the directory meanwhile is not replaced by the one that is left.
  expect(await routed([stranger], [hubId])).toEqual([]);
  // Hubs of other networks belong to the other Entities of this wallet.
  const elsewhere = { ...network, chainId: 31338 };
  const here = envWith({ state: { config: { jurisdiction: network }, accounts: new Map() } });
  expect(await routed([ownHub], [hubId], here)).toEqual([[hubId]]);
  expect(await routed([{ ...ownHub, ...elsewhere }], [hubId], here)).toEqual([]);
});

test('a chosen hub that went offline is named and never replaced', async () => {
  const offline = { ...ownHub, online: false };
  const other = { ...ownHub, entityId: `0x${'34'.repeat(32)}`, name: 'H2' };
  expect(await attempt(xlnWith(() => true), env, stackWith(offline, other), setup, () => true)).toBeNull();
  expect(sends).toEqual([]);
  expect(shown).toEqual(['H1 is offline. Open the account from Home once it is online.']);
});

test('a hub that was asked leaves the saved choice, and the next start goes on with the others', async () => {
  const runtimeId = `0x${'aa'.repeat(20)}`;
  const own = { ...env, runtimeId } as unknown as Env;
  const wallet: VaultMeta = { id: runtimeId, name: 'Alice', kind: 'brainvault', createdAt: 1 };
  const choice = { ...setup, hubIds: [hubId, strangerId] };
  saved = { ...wallet, setup: choice };
  // The page closes while the second hub is asked.
  let session = true;
  const hubs = [{ ...ownHub, online: false }, stranger] as const;
  const ended = await attempt(xlnWith(() => true), own, stackWith(...hubs), choice, () => session, () => { session = false; });
  expect(isChainCatchupCancelled(ended)).toBe(true);
  expect(saved).toEqual({ ...wallet, setup: { ...choice, hubIds: [strangerId] } });
  hubRole.mockImplementationOnce(() => false);
  expect(await attempt(xlnWith(() => true), own, stackWith(...hubs), saved.setup!, () => true)).toBeNull();
  expect(shown).toHaveLength(1);
  expect(saved).toEqual(wallet);
  saved = null;
});

test('a backup of an ended test network is refused, and a real network never makes a backup useless', () => {
  type Copy = Parameters<typeof assertNetworkGoesOn>[0];
  const chain = (chainId: number, digit: string) => ({ name: 'Home', chainId, contracts: { depository: `0x${digit.repeat(40)}` } });
  const copyOf = (saved: ReturnType<typeof chain>) => ({ metadataBundle: { checkpoint: { jReplicas: [[saved.name, saved]] } } }) as unknown as Copy;
  const on = (now: ReturnType<typeof chain>) => ({ jurisdictions: [now] }) as unknown as Stack;
  expect(() => assertNetworkGoesOn(copyOf(chain(31337, 'a')), on(chain(31337, 'b')))).toThrow('This backup belongs to a test network that has ended.');
  assertNetworkGoesOn(copyOf(chain(31337, 'a')), on(chain(31337, 'a')));
  // The same name on a test site says nothing about real money: neither side may be a real network.
  assertNetworkGoesOn(copyOf(chain(1, 'a')), on(chain(31337, 'b')));
  assertNetworkGoesOn(copyOf(chain(31337, 'a')), on(chain(1, 'b')));
  assertNetworkGoesOn(copyOf(chain(1, 'a')), on(chain(1, 'b')));
});

test('the first Account opens in the dollar of its network, and not at all where the network names none', async () => {
  const onNetwork = (references: readonly unknown[]) =>
    envWith({ state: { config: { jurisdiction: { ...network, usdReferenceTokens: references } }, accounts: new Map() } });
  const slow = () => xlnWith(() => true, async () => false);
  const ended = await attempt(slow(), onNetwork(usdReferenceTokens.slice(1)), stack, setup, () => sends.length === 0);
  expect(isChainCatchupCancelled(ended)).toBe(true);
  expect(sends[0]!.entityInputs[0]!.entityTxs[0]!.data).toMatchObject({ tokenId: 3, creditAmount: 50_000_000_000n });
  expect(await attempt(slow(), onNetwork(usdReferenceTokens.slice(1, 2)), stack, setup, () => true)).toBeNull();
  expect(sends).toEqual([]);
  expect(shown).toEqual(['This network names no dollar asset, so no account with H1 opened by itself. Open it from Home and choose the currency.']);
});

test('a session replaced during the hub handshake cannot send a proposal', async () => {
  let session = true;
  const handshake = mock(async (ids: string[], ms: number) => {
    expect(ids).toEqual([hubId]);
    expect(ms).toBeGreaterThan(0);
    expect(ms).toBeLessThanOrEqual(1000);
    session = false;
    return true;
  });
  const ended = await attempt(xlnWith(() => true, handshake), env, stack, setup, () => session);
  expect(handshake).toHaveBeenCalledTimes(1);
  expect(isChainCatchupCancelled(ended)).toBe(true);
  expect(sends).toEqual([]);
  expect(shown).toEqual([]);
});

test('a session replaced while the hub role is read sends nothing and shows no toast', async () => {
  let session = true;
  const ended = await attempt(xlnWith(() => true), env, stack, setup, () => session, () => { session = false; });
  expect(isChainCatchupCancelled(ended)).toBe(true);
  expect(sends).toEqual([]);
  expect(shown).toEqual([]);
});

test('a session replaced while waiting for the relay sends nothing and shows no relay toast', async () => {
  let session = true;
  const disconnected = () => {
    session = false;
    return false;
  };
  const ended = await attempt(xlnWith(disconnected), env, stack, setup, () => session);
  expect(isChainCatchupCancelled(ended)).toBe(true);
  expect(sends).toEqual([]);
  expect(shown).toEqual([]);
});

test('the site hub gets the default 50,000 USD credit line in every asset, with the typed limits in each', async () => {
  const typed = { mode: 'autopilot', softLimitUsd: 750, hardLimitUsd: 9_000, maxFeeUsd: 10 } as const;
  const txs = await openingTxs(stack, { ...setup, collateral: typed });
  expect(txs.map(tx => tx.type)).toEqual([
    'openAccount', 'extendCredit', 'extendCredit', 'setAccountCreditPolicy', 'setRebalancePolicy', 'setRebalancePolicy',
  ]);
  expect(txs[0]!.data).toMatchObject({
    targetEntityId: hubId,
    tokenId: 1,
    creditAmount: 50_000_000_000n,
    rebalancePolicy: { r2cRequestSoftLimit: 750_000_000n, hardLimit: 9_000_000_000n, maxAcceptableFee: 10_000_000n },
  });
  expect(txs[1]!.data).toMatchObject({ counterpartyEntityId: hubId, tokenId: 3, amount: 50_000_000_000n });
  expect(txs[2]!.data).toMatchObject({ counterpartyEntityId: hubId, tokenId: 2, amount: 20_000_000_000_000_000_000n });
  // 50 basis points is the 0.5% that the setup form names.
  expect(txs[3]!.data).toMatchObject({ counterpartyEntityId: hubId, usdCreditLimitMinor: 50_000_000_000n, maxRebalanceFeeBps: 50 });
  expect(txs[4]!.data).toEqual({
    counterpartyEntityId: hubId, tokenId: 3,
    r2cRequestSoftLimit: 750_000_000n, hardLimit: 9_000_000_000n, maxAcceptableFee: 10_000_000n,
  });
  // The same dollars in WETH, at the committed 2,500 USD.
  expect(txs[5]!.data).toEqual({
    counterpartyEntityId: hubId, tokenId: 2,
    r2cRequestSoftLimit: 300_000_000_000_000_000n, hardLimit: 3_600_000_000_000_000_000n, maxAcceptableFee: 4_000_000_000_000_000n,
  });
});

test('collateral by hand authorizes no fee and signs no limits', async () => {
  const txs = await openingTxs(stack, { ...setup, collateral: { ...setup.collateral, mode: 'manual' } });
  expect(txs.map(tx => tx.type)).toEqual(['openAccount', 'extendCredit', 'extendCredit', 'setAccountCreditPolicy']);
  expect(txs[0]!.data).not.toHaveProperty('rebalancePolicy');
  expect(txs[3]!.data).toMatchObject({ usdCreditLimitMinor: 50_000_000_000n, maxRebalanceFeeBps: 0 });
});

test('a hub run by a stranger may owe 10,000 USD in one asset', async () => {
  const txs = await openingTxs(stackWith(ownHub, stranger), { ...setup, hubIds: [strangerId] });
  expect(txs.map(tx => tx.type)).toEqual(['openAccount', 'setAccountCreditPolicy']);
  expect(txs[0]!.data).toMatchObject({ targetEntityId: strangerId, tokenId: 1, creditAmount: 10_000_000_000n });
  expect(txs[1]!.data).toMatchObject({ counterpartyEntityId: strangerId, usdCreditLimitMinor: 10_000_000_000n, maxRebalanceFeeBps: 50 });
});

const nodeNetwork = { ...network, key: 'testnet', name: 'Testnet', usdReferenceTokens };
const nodeStack = {
  ...stack,
  jurisdiction: nodeNetwork,
  jurisdictions: [nodeNetwork, { ...nodeNetwork, chainId: 31338 }],
  jurisdictionsPayload: { jurisdictions: { testnet: { tokens: encodeUsdReferenceTokensRecord(usdReferenceTokens) } } },
} as unknown as Stack;
type NodeAdapter = Parameters<typeof applyNodeSetup>[0];
const nodeOwner = { entityId, signerId, jurisdiction: network } as unknown as Parameters<typeof applyNodeSetup>[3];
const nodeAdapter = { read: async () => [] } as unknown as NodeAdapter;

test('an own node signs the same Account opening as the wallet in the browser', async () => {
  const inBrowser = await openingTxs(stack, setup);
  sends.length = 0;
  shown.length = 0;
  await applyNodeSetup(nodeAdapter, nodeStack, setup, nodeOwner);
  expect(shown).toEqual([]);
  expect(sends).toHaveLength(2);
  expect(sends[0]!.entityInputs[0]!.entityTxs).toEqual([
    { type: 'profile-update', data: { profile: { entityId, name: 'Alice', bio: '', website: '' } } },
  ]);
  expect(sends[1]!.entityInputs[0]!.entityTxs).toEqual(inBrowser);
});

test('a node offers only its own network and refuses an owner from another one', async () => {
  const elsewhere = { ...ownHub, entityId: strangerId, chainId: 31338 };
  const offered = onNodeNetwork({ ...nodeStack, hubs: [ownHub, elsewhere] });
  expect(offered.jurisdictions).toEqual([nodeNetwork] as unknown as Stack['jurisdictions']);
  expect(offered.hubs.map(hub => hub.entityId)).toEqual([hubId]);
  sends.length = 0;
  const foreign = { ...nodeOwner, jurisdiction: { ...network, chainId: 31338 } } as typeof nodeOwner;
  await expect(applyNodeSetup(nodeAdapter, nodeStack, setup, foreign)).rejects.toThrow('NODE_OWNER_ON_ANOTHER_NETWORK');
  expect(sends).toEqual([]);
});

test('a node that derived another number of shards than the person chose is refused', async () => {
  const { BRAINVAULT_V1_SPEC_ID: specId } = await import('../../../brainvault/src/core');
  const adapter = { deriveBrainVault: async () => ({ specId, shardCount: 999 }) } as unknown as NodeAdapter;
  const work = { factor: 4, shardCount: 1_000 } as Parameters<typeof deriveNodeOwner>[3];
  await expect(deriveNodeOwner(adapter, 'Alice', 'a test passphrase', work, new AbortController().signal, () => {}))
    .rejects.toThrow('BRAINVAULT_NODE_RESULT_SPEC_MISMATCH');
});
