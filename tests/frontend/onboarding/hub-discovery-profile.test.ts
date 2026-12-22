import { expect, test } from 'bun:test';

import {
  HUB_OPEN_ACCOUNT_REQUIRES_ADMIN,
  buildDirectOpenAccountRuntimeInput,
  buildHubOpenAccountRuntimeInput,
  buildHubDiscoveryProjection,
  buildHubDiscoveryRemoteHubsFromRuntimes,
  canSubmitHubOpenAccount,
  ensureHubOpenAccountProfileReady,
  getHubOpenAccountPermissionError,
  hubDiscoveryJurisdictionKey,
  hubDiscoveryChoices,
  emptyHubDiscoveryProjection,
  hubHasPublishedRuntimeRoute,
  isSameEntityId,
} from '../../../frontend/src/lib/components/Entity/onboarding/hub-discovery-profile';
import { fetchRelayObservedQuoteBooksByHub, observedQuoteBook } from '../../../frontend/src/lib/components/Trading/observed-quote-books';
import { getHubOpeningCredit } from '../../../frontend/src/lib/utils/onboarding/onboardingPreferences';
import { normalizeObservedQuoteBooks } from '../../../core/account/credit-policy';
import { asTokenId } from '../../../core/protocol/units';
import { readFileSync } from 'node:fs';

const SOURCE = `0x${'11'.repeat(32)}`;
const SIGNER = `0x${'22'.repeat(20)}`;
const HUB = `0x${'33'.repeat(32)}`;
const RUNTIME = `0x${'44'.repeat(20)}`;
const JURISDICTION = {
  name: 'Testnet',
  chainId: 31337,
  depositoryAddress: `0x${'55'.repeat(20)}`,
};
const REBALANCE_POLICY = {
  r2cRequestSoftLimit: 100n,
  hardLimit: 200n,
  maxAcceptableFee: 3n,
};
const roleInputs = (sourceIsHub: boolean, hubIsHub = true) => ({
  sourceRoleEvidence: { entityId: SOURCE, isHub: sourceIsHub, source: 'committed-profile' as const },
  hubRoleEvidence: { entityId: HUB, isHub: hubIsHub, source: 'verified-gossip-profile' as const },
  committedRoles: new Map([[SOURCE, sourceIsHub]]),
});

const sourceEnv = () => ({
  state: { eReplicas: new Map([
    [
      `${SOURCE}:${SIGNER}`,
      {
        state: {
          entityId: SOURCE,
          config: { jurisdiction: JURISDICTION },
        },
      },
    ],
  ]) },
});

const hub = {
  entityId: HUB,
  runtimeId: RUNTIME,
  metadata: {
    isHub: true,
    jurisdiction: JURISDICTION,
  },
};

test('hub open-account readiness accepts remote snapshots with a published hub route', async () => {
  expect(hubHasPublishedRuntimeRoute(hub)).toBe(true);
  await expect(
    ensureHubOpenAccountProfileReady({
      env: sourceEnv() as never,
      sourceEntityId: SOURCE,
      hub,
      seedProfiles: async () => ({ ready: false }),
      timeoutMs: 100,
    }),
  ).resolves.toBeUndefined();
});

test('hub open-account readiness rejects self-account attempts before profile checks', async () => {
  await expect(
    ensureHubOpenAccountProfileReady({
      env: sourceEnv() as never,
      sourceEntityId: SOURCE,
      hub: { ...hub, entityId: SOURCE },
      seedProfiles: async () => {
        throw new Error('seed should not run for self-account');
      },
      timeoutMs: 100,
    }),
  ).rejects.toThrow('Cannot open an account with the same entity');
  expect(isSameEntityId(SOURCE.toUpperCase(), SOURCE.toLowerCase())).toBe(true);
});

test('hub open-account readiness rejects live runtimes without a usable route', async () => {
  const env = {
    ...sourceEnv(),
    gossip: {
      getProfiles: () => [],
    },
    infrastructure: {
      p2p: {
        ensureProfiles: async () => false,
      },
    },
  };

  await expect(
    ensureHubOpenAccountProfileReady({
      env: env as never,
      sourceEntityId: SOURCE,
      hub,
      seedProfiles: async () => ({ ready: false, error: 'not found' }),
      timeoutMs: 100,
    }),
  ).rejects.toThrow('Hub routing profile is not ready');
});

test('hub open-account actions require admin auth for remote runtimes', () => {
  expect(canSubmitHubOpenAccount({ adapterMode: 'embedded', authLevel: null })).toBe(true);
  expect(canSubmitHubOpenAccount({ adapterMode: 'remote', authLevel: 'inspect' })).toBe(false);
  expect(canSubmitHubOpenAccount({ adapterMode: 'remote', authLevel: null })).toBe(false);
  expect(canSubmitHubOpenAccount({ adapterMode: 'remote', authLevel: 'admin' })).toBe(true);
  expect(getHubOpenAccountPermissionError({ adapterMode: 'remote', authLevel: 'inspect' })).toBe(
    HUB_OPEN_ACCOUNT_REQUIRES_ADMIN,
  );
  expect(HUB_OPEN_ACCOUNT_REQUIRES_ADMIN).toBe('Account opening requires admin runtime access.');
});

test('hub open-account command builds an explicit RuntimeInput batch', () => {
  const input = buildHubOpenAccountRuntimeInput({
    sourceEntityId: SOURCE.toUpperCase(),
    signerId: SIGNER,
    hubEntityId: HUB.toUpperCase(),
    ...roleInputs(false),
    creditAmount: 10_000n,
    tokenId: 7,
    rebalancePolicy: REBALANCE_POLICY,
  });

  expect(input.runtimeTxs).toEqual([]);
  expect(input.entityInputs).toHaveLength(1);
  expect(input.entityInputs[0]?.entityId).toBe(SOURCE.toLowerCase());
  expect(input.entityInputs[0]?.signerId).toBe(SIGNER);
  expect(input.entityInputs[0]?.entityTxs).toEqual([
    {
      type: 'openAccount',
      data: {
        targetEntityId: HUB.toLowerCase(),
        disputeConfig: { leftResponseSeconds: 86_400, rightResponseSeconds: 86_400 },
        creditAmount: 10_000n,
        tokenId: 7,
        rebalancePolicy: REBALANCE_POLICY,
      },
    },
    {
      type: 'setAccountCreditPolicy',
      data: { counterpartyEntityId: HUB.toLowerCase(), usdCreditLimitMinor: null, maxRebalanceFeeBps: 0 },
    },
  ]);
});

test('all onboarding hubs share a bounded creditor read and skip incomplete context', async () => {
  const ref = hubDiscoveryJurisdictionKey(JURISDICTION);
  const hubs = [HUB, `0x${'aa'.repeat(32)}`];
  let reads = 0;
  const stalled = { read: <T>() => { reads++; return new Promise<T>(() => {}); } };
  const result = await fetchRelayObservedQuoteBooksByHub('/relay', hubs, ref, stalled, SOURCE, ['1/2'], 10);
  expect(reads).toBe(1);
  expect(result.size).toBe(0);
  const incomplete = { read: async <T>() => ({ entityId: SOURCE } as T) };
  expect((await fetchRelayObservedQuoteBooksByHub('/relay', hubs, ref, incomplete, SOURCE)).size).toBe(0);
});

test('only the selected hub and chain-qualified depository supply opening credit prices', () => {
  const ref = hubDiscoveryJurisdictionKey(JURISDICTION);
  const source = { hubEntityId: HUB, jurisdictionRef: ref };
  const quote = { ownerId: SOURCE, orderId: SOURCE + ':1', qtyLots: '5', placedAt: 10 };
  const snapshot = {
    pairId: '1/2', jurisdictionRef: ref, sources: [source], asks: [],
    bids: [{ price: '2500', size: '5', total: '5', quotes: [quote] }],
  };
  const stable = { asset: 'USDC', tokenId: 1, address: '0x' + '66'.repeat(20) } as const;
  const weth = { asset: 'WETH', tokenId: 2, address: '0x' + '77'.repeat(20) } as const;
  const jurisdiction = { ...JURISDICTION, usdReferenceTokens: [stable, weth] };
  const creditor = { entityId: SOURCE, timestamp: 10, config: { jurisdiction } };
  const readBook = (book: Parameters<typeof observedQuoteBook>[0], hub: string, stack: string) =>
    observedQuoteBook(book, hub, stack, creditor);
  for (const other of [
    '', 'stack:' + JURISDICTION.depositoryAddress, ref.replace('31337', '1'), ref.replace('5555', 'aaaa'),
  ]) {
    expect(readBook(snapshot, HUB, other)).toBeUndefined();
    expect(readBook({ ...snapshot, jurisdictionRef: other }, HUB, ref)).toBeUndefined();
    expect(readBook({ ...snapshot, sources: [{ ...source, jurisdictionRef: other }] }, HUB, ref)).toBeUndefined();
  }
  expect(readBook(snapshot, SOURCE, ref)).toBeUndefined();
  expect(readBook({ ...snapshot, sources: [source, source] }, HUB, ref)).toBeUndefined();
  const debtOrder = { ...quote, ownerId: HUB, orderId: HUB + ':1' };
  const bids = [{ ...snapshot.bids[0]!, quotes: [debtOrder] }];
  expect(readBook({ ...snapshot, bids }, HUB, ref)).toBeUndefined();
  const book = readBook(snapshot, HUB, ref);
  expect(book?.bids).toEqual([{ ...quote, priceTicks: '2500' }]);
  const observedQuotes = { '1/2': book! };
  const opening = buildHubOpenAccountRuntimeInput({
    sourceEntityId: SOURCE, signerId: SIGNER, hubEntityId: HUB, ...roleInputs(false),
    creditAmount: getHubOpeningCredit(asTokenId(1)), observedQuotes,
  });
  expect(opening.entityInputs[0]?.entityTxs.at(-1)).toMatchObject({
    type: 'setAccountCreditPolicy',
    data: { counterpartyEntityId: HUB, maxRebalanceFeeBps: 0, observedQuotes },
  });
  // Direct observedQuoteBook boundary checks: invalid/empty hub, mixed-case ref, negative pair, extra keys, dup after #64
  expect(readBook({ ...snapshot, sources: [{ hubEntityId: '', jurisdictionRef: ref }] }, '', ref)).toBeUndefined();
  expect(readBook(snapshot, HUB, ref.toUpperCase())?.pairId).toBe('1/2');
  expect(readBook({ ...snapshot, pairId: '-1/2' }, HUB, ref)).toBeUndefined();
  expect(readBook({
    ...snapshot,
    bids: [{ price: '2500', size: '5', total: '5', quotes: [{ ...quote, extraField: 'drop-me' } as never] }],
  }, HUB, ref)?.bids[0]).toEqual({ ...quote, priceTicks: '2500' });
  const sixtyFiveWithDup = Array.from({ length: 65 }, (_, index) => ({
    ...quote,
    orderId: index === 64 ? `${SOURCE}:0` : `${SOURCE}:${index}`,
  }));
  expect(readBook({
    ...snapshot,
    bids: [{ price: '2500', size: '65', total: '65', quotes: sixtyFiveWithDup }],
  }, HUB, ref)).toBeUndefined();
  // Slot 2 may instead be an unverified 8-decimal asset. Never infer 18 from its ID.
  const unverified = { ...jurisdiction, usdReferenceTokens: [stable] };
  expect(observedQuoteBook(snapshot, HUB, ref, { ...creditor, config: { jurisdiction: unverified } })).toBeUndefined();
  const trx = { ...jurisdiction, usdReferenceTokens: [stable, { ...weth, asset: 'TRX' as const }] };
  expect(observedQuoteBook(snapshot, HUB, ref, { ...creditor, config: { jurisdiction: trx } }))
    .toMatchObject({ baseTokenDecimals: 6, quoteTokenDecimals: 6 });
  expect(observedQuoteBook(snapshot, HUB, ref, {
    ...creditor, config: { jurisdiction: { ...jurisdiction, chainId: 1 } },
  })).toBeUndefined();
  // A past frame is not the clock for a new quote. Runtime validation still uses the applying frame.
  const now = Date.now();
  const idle = { ...creditor, timestamp: now - 120_000 };
  const placed = (placedAt: number) => observedQuoteBook({
    ...snapshot,
    bids: [{ ...snapshot.bids[0]!, quotes: [{ ...quote, placedAt }] }],
  }, HUB, ref, idle);
  expect(placed(now - 60_000)?.bids[0]?.placedAt).toBe(now - 60_000);
  expect(placed(now + 60_000)).toBeUndefined();
  expect(() => normalizeObservedQuoteBooks(observedQuotes, jurisdiction, 9)).toThrow('OBSERVED_QUOTES_ORDER_INVALID');
  expect(normalizeObservedQuoteBooks(observedQuotes, jurisdiction, 10)).toEqual(observedQuotes);
  const policies = opening.entityInputs[0]!.entityTxs.filter(tx => tx.type === 'setAccountCreditPolicy');
  expect(policies).toHaveLength(2);
  expect(policies[0]?.data.observedQuotes).toBeUndefined();
  // Explicit committedRoles.get(counterparty) === false veto in opening builders
  expect(() => buildHubOpenAccountRuntimeInput({
    sourceEntityId: SOURCE, signerId: SIGNER, hubEntityId: HUB, ...roleInputs(false),
    committedRoles: new Map([[SOURCE, false], [HUB, false]]),
    creditAmount: 10_000n,
  })).toThrow(`ACCOUNT_DISPUTE_PARTY_ROLE_COMMITTED_CONFLICT:${HUB}`);
  expect(() => buildDirectOpenAccountRuntimeInput({
    sourceEntityId: SOURCE, signerId: SIGNER, targetEntityId: HUB,
    sourceRoleEvidence: { entityId: SOURCE, isHub: false, source: 'committed-profile' },
    targetRoleEvidence: { entityId: HUB, isHub: true, source: 'verified-gossip-profile' },
    committedRoles: new Map([[SOURCE, false], [HUB, false]]),
  })).toThrow(`ACCOUNT_DISPUTE_PARTY_ROLE_COMMITTED_CONFLICT:${HUB}`);
});

test('hub open-account command signs one-hour defaults for a Hub source too', () => {
  const input = buildHubOpenAccountRuntimeInput({
    sourceEntityId: SOURCE,
    signerId: SIGNER,
    hubEntityId: HUB,
    ...roleInputs(true),
    creditAmount: 1n,
  });
  expect(input.entityInputs[0]?.entityTxs[0]).toEqual({
    type: 'openAccount',
    data: {
      targetEntityId: HUB,
      disputeConfig: { leftResponseSeconds: 86_400, rightResponseSeconds: 86_400 },
      creditAmount: 1n,
      tokenId: 1,
    },
  });
});

test('direct open-account command builds an explicit RuntimeInput batch', () => {
  const input = buildDirectOpenAccountRuntimeInput({
    sourceEntityId: SOURCE.toUpperCase(),
    signerId: SIGNER,
    targetEntityId: HUB.toUpperCase(),
    sourceRoleEvidence: { entityId: SOURCE, isHub: false, source: 'committed-profile' },
    targetRoleEvidence: { entityId: HUB, isHub: true, source: 'committed-profile' },
    committedRoles: new Map([[SOURCE, false], [HUB, true]]),
    rebalancePolicy: REBALANCE_POLICY,
  });

  expect(input.runtimeTxs).toEqual([]);
  expect(input.entityInputs).toHaveLength(1);
  expect(input.entityInputs[0]?.entityId).toBe(SOURCE.toLowerCase());
  expect(input.entityInputs[0]?.signerId).toBe(SIGNER);
  expect(input.entityInputs[0]?.entityTxs).toEqual([
    {
      type: 'openAccount',
      data: {
        targetEntityId: HUB.toLowerCase(),
        disputeConfig: { leftResponseSeconds: 86_400, rightResponseSeconds: 86_400 },
        rebalancePolicy: REBALANCE_POLICY,
      },
    },
    {
      type: 'setAccountCreditPolicy',
      data: { counterpartyEntityId: HUB.toLowerCase(), usdCreditLimitMinor: null, maxRebalanceFeeBps: 0 },
    },
  ]);
});

test('direct open-account command rejects malformed command targets', () => {
  expect(() =>
    buildDirectOpenAccountRuntimeInput({
      sourceEntityId: SOURCE,
      signerId: SIGNER,
      targetEntityId: SOURCE,
      ...roleInputs(false),
    }),
  ).toThrow('Cannot open an account with the same entity');
  expect(() =>
    buildDirectOpenAccountRuntimeInput({
      sourceEntityId: SOURCE,
      signerId: '',
      targetEntityId: HUB,
      ...roleInputs(false),
    }),
  ).toThrow('Signer is required');
  expect(() =>
    buildDirectOpenAccountRuntimeInput({
      sourceEntityId: SOURCE,
      signerId: SIGNER,
      targetEntityId: '',
      ...roleInputs(false),
    }),
  ).toThrow('Target entity is required');
});

test('hub open-account command rejects malformed command targets', () => {
  expect(() =>
    buildHubOpenAccountRuntimeInput({
      sourceEntityId: SOURCE,
      signerId: SIGNER,
      hubEntityId: SOURCE,
      ...roleInputs(false),
      creditAmount: 1n,
    }),
  ).toThrow('Cannot open an account with the same entity');
  expect(() =>
    buildHubOpenAccountRuntimeInput({
      sourceEntityId: SOURCE,
      signerId: '',
      hubEntityId: HUB,
      ...roleInputs(false),
      creditAmount: 1n,
    }),
  ).toThrow('Signer is required');
  expect(() =>
    buildHubOpenAccountRuntimeInput({
      sourceEntityId: SOURCE,
      signerId: SIGNER,
      hubEntityId: HUB,
      ...roleInputs(false),
      creditAmount: 0n,
    }),
  ).toThrow('credit amount must be positive');
  expect(() =>
    buildHubOpenAccountRuntimeInput({
      sourceEntityId: SOURCE,
      signerId: SIGNER,
      hubEntityId: HUB,
      ...roleInputs(false, false),
      creditAmount: 1n,
    }),
  ).toThrow(`ACCOUNT_DISPUTE_PARTY_ROLE_UNAVAILABLE:${SOURCE}:${HUB}`);
});

test('hub discovery projection exposes same-jurisdiction hubs and account status', () => {
  const account = {
    state: {
      leftEntity: SOURCE,
      rightEntity: HUB,
    },
    currentFrame: { height: 7 },
    currentHeight: 7,
  };
  const replicas = new Map([
    [
      `${SOURCE}:${SIGNER}`,
      {
        entityId: SOURCE,
        state: {
          entityId: SOURCE,
          config: { jurisdiction: JURISDICTION },
          accounts: new Map([[HUB, account]]),
        },
      },
    ],
    [
      `${HUB}:${SIGNER}`,
      {
        entityId: HUB,
        state: {
          entityId: HUB,
          timestamp: 42,
          config: { jurisdiction: JURISDICTION },
          accounts: new Map([[SOURCE, account]]),
          profile: {
            name: 'H1',
            bio: 'hub',
            isHub: true,
            routingFeePPM: 25,
          },
        },
      },
    ],
    [
      `0x${'66'.repeat(32)}:${SIGNER}`,
      {
        entityId: `0x${'66'.repeat(32)}`,
        state: {
          entityId: `0x${'66'.repeat(32)}`,
          config: {
            jurisdiction: {
              ...JURISDICTION,
              chainId: 31338,
            },
          },
          accounts: new Map(),
          profile: {
            name: 'foreign',
            isHub: true,
          },
        },
      },
    ],
  ]);

  const projection = buildHubDiscoveryProjection({
    entityId: SOURCE,
    runtimeId: RUNTIME,
    replicas: replicas as never,
    formatRawProfile: () => 'raw-profile',
    avatarForEntity: entityId => `avatar:${entityId}`,
  });

  expect(projection.entityJurisdictionKey).toBe(hubDiscoveryJurisdictionKey(JURISDICTION));
  expect(projection.sourceSignerId).toBe(SIGNER);
  expect(projection.discoveryKey).toBe(`${RUNTIME}:${SOURCE.toLowerCase()}:${projection.entityJurisdictionKey}`);
  expect(projection.localHubs).toHaveLength(1);
  expect(projection.localHubs[0]?.entityId).toBe(HUB);
  expect(projection.localHubs[0]?.name).toBe('H1');
  expect(projection.localHubs[0]?.metadata.fee).toBe(25);
  expect(projection.localHubs[0]?.lastSeen).toBe(42);
  expect(projection.localHubs[0]?.raw).toBe('raw-profile');
  expect(projection.localHubs[0]?.isConnected).toBe(true);
  expect(projection.localHubs[0]?.isOpening).toBe(false);
  expect(projection.connectionByHubId.get(HUB.toLowerCase())?.isConnected).toBe(true);
});

test('hub discovery projection exposes same-jurisdiction hub profiles without full hub replicas', () => {
  const replicas = new Map([
    [
      `${SOURCE}:${SIGNER}`,
      {
        entityId: SOURCE,
        state: {
          entityId: SOURCE,
          config: { jurisdiction: JURISDICTION },
          accounts: new Map(),
        },
      },
    ],
  ]);

  const projection = buildHubDiscoveryProjection({
    entityId: SOURCE,
    runtimeId: RUNTIME,
    replicas: replicas as never,
    profiles: [
      {
        entityId: HUB,
        name: 'H1',
        avatar: 'avatar-url',
        bio: 'profile hub',
        website: 'https://hub.example',
        lastUpdated: 99,
        runtimeId: RUNTIME,
        runtimeEncPubKey: '',
        entityEncryptionPublicKey: `0x${'55'.repeat(32)}`,
        publicAccounts: [SOURCE],
        wsUrl: 'ws://127.0.0.1:3333',
        relays: [],
        metadata: {
          isHub: true,
          hubName: 'H1',
          routingFeePPM: 17,
          baseFee: 0n,
          jurisdiction: JURISDICTION,
        },
        accounts: [],
      } as never,
    ],
    formatRawProfile: () => 'raw-profile',
  });

  expect(projection.localHubs).toHaveLength(1);
  expect(projection.localHubs[0]?.entityId).toBe(HUB);
  expect(projection.localHubs[0]?.name).toBe('H1');
  expect(projection.localHubs[0]?.metadata.fee).toBe(17);
  expect(projection.localHubs[0]?.metadata.description).toBe('profile hub');
  expect(projection.localHubs[0]?.runtimeId).toBe(RUNTIME);
  expect(projection.localHubs[0]?.wsUrl).toBe('ws://127.0.0.1:3333');
  expect(projection.localHubs[0]?.lastSeen).toBe(99);
  expect(projection.localHubs[0]?.raw).toBe('raw-profile');
});

test('hub discovery committed user role vetoes Hub profile and remote runtime advertisements', () => {
  const replicas = new Map([
    [`${SOURCE}:${SIGNER}`, {
      entityId: SOURCE,
      signerId: SIGNER,
      state: {
        entityId: SOURCE,
        config: { jurisdiction: JURISDICTION },
        accounts: new Map(),
      },
    }],
    [`${HUB}:0xHubSigner`, {
      entityId: HUB,
      signerId: '0xHubSigner',
      state: {
        entityId: HUB,
        profile: { name: 'Committed User', isHub: false },
        config: { jurisdiction: JURISDICTION },
        accounts: new Map(),
      },
    }],
  ]);
  const advertisedHub = {
    entityId: HUB,
    name: 'Stale Hub',
    avatar: '',
    bio: '',
    website: '',
    lastUpdated: 99,
    runtimeId: RUNTIME,
    runtimeEncPubKey: '',
    entityEncryptionPublicKey: `0x${'55'.repeat(32)}`,
    publicAccounts: [],
    wsUrl: 'ws://127.0.0.1:3333',
    relays: [],
    metadata: {
      isHub: true,
      routingFeePPM: 0,
      baseFee: 0n,
      jurisdiction: JURISDICTION,
    },
    accounts: [],
  };

  const projection = buildHubDiscoveryProjection({
    entityId: SOURCE,
    runtimeId: RUNTIME,
    replicas: replicas as never,
    profiles: [advertisedHub as never],
    remoteHubs: [{
      entityId: HUB,
      name: 'Remote Stale Hub',
      runtimeId: RUNTIME,
      wsUrl: 'ws://127.0.0.1:8092/rpc',
      jurisdiction: JURISDICTION,
      height: 123,
    }],
  });

  expect(projection.localHubs).toEqual([]);
});

test('hub discovery projection exposes same-jurisdiction remote runtime hubs without full hub replicas', () => {
  const replicas = new Map([
    [
      `${SOURCE}:${SIGNER}`,
      {
        entityId: SOURCE,
        state: {
          entityId: SOURCE,
          config: { jurisdiction: JURISDICTION },
          accounts: new Map(),
        },
      },
    ],
  ]);

  const projection = buildHubDiscoveryProjection({
    entityId: SOURCE,
    runtimeId: RUNTIME,
    replicas: replicas as never,
    remoteHubs: [
      {
        entityId: HUB,
        name: 'Remote H1',
        runtimeId: 'radapter:ws://127.0.0.1:8092/rpc',
        wsUrl: 'ws://127.0.0.1:8092/rpc',
        jurisdiction: JURISDICTION,
        height: 123,
      },
    ],
    avatarForEntity: entityId => `avatar:${entityId}`,
  });

  expect(projection.localHubs).toHaveLength(1);
  expect(projection.localHubs[0]?.entityId).toBe(HUB);
  expect(projection.localHubs[0]?.name).toBe('Remote H1');
  expect(projection.localHubs[0]?.metadata.description).toBe('Remote runtime hub');
  expect(projection.localHubs[0]?.runtimeId).toBe('radapter:ws://127.0.0.1:8092/rpc');
  expect(projection.localHubs[0]?.wsUrl).toBe('ws://127.0.0.1:8092/rpc');
  expect(projection.localHubs[0]?.lastSeen).toBe(123);
});

test('hub discovery remote hubs are projected from runtime registry outside EntityPanelTabs', () => {
  const runtimes = [
    {
      id: 'radapter:ws://127.0.0.1:8092/rpc',
      type: 'remote',
      label: 'H1 Runtime',
      env: null,
      wsUrl: 'ws://127.0.0.1:8092/rpc',
      permissions: 'write',
      status: 'connected',
      hubEntities: [
        {
          entityId: HUB,
          label: 'H1',
          height: 123,
          jurisdiction: JURISDICTION,
        },
      ],
      lastSynced: 456,
    },
    {
      id: 'local',
      type: 'local',
      label: 'Local',
      env: null,
      permissions: 'write',
      status: 'connected',
    },
  ];

  const hubs = buildHubDiscoveryRemoteHubsFromRuntimes(runtimes as never);
  expect(hubs).toHaveLength(1);
  expect(hubs[0]).toMatchObject({
    entityId: HUB,
    name: 'H1',
    runtimeId: 'radapter:ws://127.0.0.1:8092/rpc',
    wsUrl: 'ws://127.0.0.1:8092/rpc',
    height: 123,
    lastSeen: 456,
  });
  const tabs = readFileSync('frontend/src/lib/components/Entity/workspace/shell/EntityPanelTabs.svelte', 'utf8');
  expect(tabs).toContain('buildHubDiscoveryRemoteHubsFromRuntimes($runtimes.values())');
  expect(tabs).not.toContain('remoteHubCandidates = Array.from($runtimes.values()).flatMap');
});

test('hub discovery projection tracks connected fetched hubs without local hub replicas', () => {
  const account = {
    state: {
      leftEntity: SOURCE,
      rightEntity: HUB,
    },
    currentFrame: { height: 3 },
  };
  const replicas = new Map([
    [
      `${SOURCE}:${SIGNER}`,
      {
        entityId: SOURCE,
        state: {
          entityId: SOURCE,
          config: { jurisdiction: JURISDICTION },
          accounts: new Map([[HUB, account]]),
        },
      },
    ],
  ]);

  const projection = buildHubDiscoveryProjection({
    entityId: SOURCE,
    runtimeId: RUNTIME,
    replicas: replicas as never,
  });

  expect(projection.localHubs).toHaveLength(0);
  expect(projection.connectionByHubId.get(HUB.toLowerCase())?.isConnected).toBe(true);
  expect(projection.connectionByHubId.get(HUB.toLowerCase())?.isOpening).toBe(false);
});

test('hub discovery projection marks uncommitted account as opening', () => {
  const replicas = new Map([
    [
      `${SOURCE}:${SIGNER}`,
      {
        entityId: SOURCE,
        state: {
          entityId: SOURCE,
          config: { jurisdiction: JURISDICTION },
          accounts: new Map([[HUB, { state: { leftEntity: SOURCE, rightEntity: HUB } }]]),
        },
      },
    ],
    [
      `${HUB}:${SIGNER}`,
      {
        entityId: HUB,
        state: {
          entityId: HUB,
          config: { jurisdiction: JURISDICTION },
          accounts: new Map(),
          profile: { name: 'H1', isHub: true },
        },
      },
    ],
  ]);

  const projection = buildHubDiscoveryProjection({
    entityId: SOURCE,
    runtimeId: RUNTIME,
    replicas: replicas as never,
  });

  expect(projection.localHubs[0]?.isConnected).toBe(false);
  expect(projection.localHubs[0]?.isOpening).toBe(true);
});

test('relay discovery adds compatible rows and liveness but never supplies role evidence', () => {
  const projection = emptyHubDiscoveryProjection();
  projection.entityJurisdictionKey = hubDiscoveryJurisdictionKey(JURISDICTION);
  const listed = { entityId: HUB, name: 'Listed', online: false, operator: true, ...JURISDICTION };
  const blocked = `0x${'66'.repeat(32)}`;
  projection.committedRoles = new Map([[blocked, false]]);
  const choices = hubDiscoveryChoices(projection, SOURCE, [
    listed, { ...listed, entityId: SOURCE }, { ...listed, entityId: blocked },
    { ...listed, entityId: `0x${'77'.repeat(32)}`, chainId: 1 },
  ]);
  expect(choices).toHaveLength(1);
  expect(choices[0]?.profile).toBeUndefined();
  expect(choices[0]?.directory?.online).toBe(false);
  expect(projection.localHubs).toHaveLength(0);
  const known = buildHubDiscoveryProjection({
    entityId: SOURCE,
    replicas: sourceEnv().state.eReplicas as never,
    remoteHubs: [{ entityId: HUB, name: 'Known', runtimeId: RUNTIME, wsUrl: null, jurisdiction: JURISDICTION }],
  });
  const merged = hubDiscoveryChoices(known, SOURCE, [listed]);
  expect(merged).toHaveLength(1);
  expect(merged[0]?.name).toBe('Known');
  expect(merged[0]?.directory?.online).toBe(false);
  expect(merged[0]?.profile).toBe(known.localHubs[0]);
});

test('HubDiscoveryPanel renders a supplied projection instead of scanning eReplicas', () => {
  const source = readFileSync('frontend/src/lib/components/Entity/onboarding/HubDiscoveryPanel.svelte', 'utf8');
  const profile = readFileSync('frontend/src/lib/components/Entity/onboarding/hub-discovery-profile.ts', 'utf8');
  const accountOpen = readFileSync('frontend/src/lib/components/Entity/account/ui/AccountOpenPanel.svelte', 'utf8');
  const accountWorkspace = readFileSync('frontend/src/lib/components/Entity/workspace/AccountWorkspaceView.svelte', 'utf8');
  const tabs = readFileSync('frontend/src/lib/components/Entity/workspace/shell/EntityPanelTabs.svelte', 'utf8');
  expect(source).toContain('export let hubDiscoveryProjection');
  expect(source).toContain('export let canOpenAccounts = true');
  expect(source).toContain('export let submitRuntimeInput');
  expect(source).toContain('hubDiscoveryProjection.sourceSignerId');
  expect(source).toContain('ensureHubOpenAccountProfileReady({');
  expect(source).toContain('await fetchRelayObservedQuoteBooks(');
  expect(source).toContain('...(observedQuotes ? { observedQuotes } : {})');
  expect(source).toContain("import { getRuntimeControllerAdapter, runtimeControllerHandle } from '../../../stores/runtimeControllerStore'");
  expect(source).toContain('adapterMode: $runtimeControllerHandle.mode');
  expect(source).toContain('authLevel: $runtimeControllerHandle.authLevel');
  expect(source).toContain('hubDiscoveryProjection.localHubs');
  expect(source).toContain('hubDiscoveryChoices(hubDiscoveryProjection, entityId, directory)');
  expect(source).not.toContain('mergeHubs(');
  expect(source).not.toContain('let hubs:');
  expect(profile).toContain('profiles?: readonly GossipProfile[]');
  expect(profile).toContain('remoteHubs?: readonly HubDiscoveryRemoteHub[]');
  expect(profile).toContain('for (const profile of input.profiles ?? [])');
  expect(profile).toContain('for (const remoteHub of input.remoteHubs ?? [])');
  expect(source).toContain('projectedConnection?.isConnected || projectedConnection?.isOpening');
  expect(source).toContain('buildHubOpenAccountRuntimeInput');
  expect(source).toContain('hubDiscoveryProjection.localHubs.find');
  expect(source).toContain('await submitRuntimeInput(buildHubOpenAccountRuntimeInput');
  expect(source).toContain('entityId && canOpenHubAccount && profile && hub.directory?.online !== false');
  expect(source).not.toContain("throw new Error('Environment not ready')");
  expect(source).not.toContain('const currentEnv = actionRuntimeEnv;\\n      if (!currentEnv)');
  expect(source).not.toContain('fetch(');
  expect(source).not.toContain('/api/hubs');
  expect(source).not.toContain('/api/gossip/profile');
  expect(source).toContain('loadHubDirectory(resolveConfiguredApiBase(window.location.origin), signal)');
  expect(source).not.toContain('Date.now');
  expect(source).not.toContain('setTimeout');
  expect(source).toContain('return () => lifetime.abort()');
  expect(source).not.toContain('enqueueAndProcess');
  expect(source).not.toContain('Read only');
  expect(source.includes(['Open Account requires', 'runtime access'].join(' full '))).toBe(false);
  expect(accountOpen).toContain('export let canOpenAccounts = true');
  expect(accountOpen).toContain('{#if activeIsLive}');
  expect(accountOpen).toContain('{actionRuntimeEnv}');
  expect(accountOpen).not.toContain("requireRuntimeEnv(actionRuntimeEnv, 'hub-discovery')");
  expect(accountOpen).toContain('{#if canOpenAccounts}');
  expect(accountOpen).toContain('{submitRuntimeInput}');
  expect(accountWorkspace).toContain('export let canOpenAccounts = true');
  expect(accountWorkspace).toContain('{canOpenAccounts}');
  expect(accountWorkspace).toContain('{submitRuntimeInput}');
  expect(tabs).toContain('canOpenAccounts = canSubmitHubOpenAccount');
  expect(tabs).toContain('profiles: panelProfiles');
  expect(tabs).toMatch(/import \{ runtimes \} from ["']\.\.\/\.\.\/\.\.\/\.\.\/stores\/runtimeStore["']/);
  expect(tabs).toContain('remoteHubs: remoteHubCandidates');
  expect(tabs).toContain('if (!canOpenAccounts)');
  expect(tabs).toContain('buildDirectOpenAccountRuntimeInput');
  expect(tabs).toMatch(/await submitPanelRuntimeInput\(\s*buildDirectOpenAccountRuntimeInput/);
  expect(tabs).toContain('{canOpenAccounts}');
  expect(tabs).toContain('submitRuntimeInput={submitPanelRuntimeInput}');
  const directOpenStart = tabs.indexOf('async function openAccountWithFullId');
  const nextFunctionStart = tabs.indexOf('\n}\n', directOpenStart) + 2;
  expect(directOpenStart).toBeGreaterThan(0);
  expect(nextFunctionStart).toBeGreaterThan(directOpenStart);
  const directOpenSource = tabs.slice(directOpenStart, nextFunctionStart);
  expect(directOpenSource).not.toContain('enqueueEntityInputs');
  expect(directOpenSource).not.toContain('buildEntityInput');
  expect(source).not.toContain('enqueueEntityInputs');
  expect(source).not.toContain("type: 'openAccount'");
  expect(source).not.toContain('function collectLocalHubs');
  expect(source).not.toContain('env?.state.eReplicas');
  expect(source).not.toContain('getEntityJurisdictionKey(');
  expect(source).not.toContain('appRuntimeAdapterMode');
  expect(source).not.toContain('runtimeAdapterAuthLevel');
  expect(tabs).toMatch(/import \{ runtimeControllerHandle \} from ["']\.\.\/\.\.\/\.\.\/\.\.\/stores\/runtimeControllerStore["']/);
  expect(tabs).toContain('adapterMode: $runtimeControllerHandle.mode');
  expect(tabs).toContain('authLevel: $runtimeControllerHandle.authLevel');
  expect(tabs).not.toContain('appRuntimeAdapterMode');
  expect(tabs).not.toContain('runtimeAdapterAuthLevel');
});

test('committed hub stays open in both live persistent Accounts and projected Maps', async () => {
  const { PersistentEntityAccountMap } = await import('../../../core/entity/state/persistent-account-map');
  const { computeEntityAccountValueHash } = await import('../../../core/entity/consensus/state-root');
  const { makeAccount } = await import('../../../core/__tests__/helpers/cross-j');
  const account = makeAccount(SOURCE, HUB);
  account.currentHeight = 3;
  account.currentFrame = { ...account.currentFrame, height: 3 };
  const projected = new Map([[HUB, account]]);
  const live = PersistentEntityAccountMap.fromMap(projected, SOURCE, computeEntityAccountValueHash);
  expect(live instanceof Map).toBe(false);
  for (const accounts of [projected, live]) {
    const projection = buildHubDiscoveryProjection({
      entityId: SOURCE,
      runtimeId: RUNTIME,
      replicas: new Map([[`${SOURCE}:${SIGNER}`, {
        entityId: SOURCE,
        state: { entityId: SOURCE, config: { jurisdiction: JURISDICTION }, accounts },
      }]]) as never,
    });
    expect(projection.connectionByHubId.get(HUB)).toEqual({ isConnected: true, isOpening: false });
  }
});

test('RC4: verified-gossip-profile hubs do not receive $50k multi-asset defaults unless explicitly opted in', () => {
  const defaultUsdc = getHubOpeningCredit(asTokenId(1));
  const gossipDefault = buildHubOpenAccountRuntimeInput({
    sourceEntityId: SOURCE,
    signerId: SIGNER,
    hubEntityId: HUB,
    ...roleInputs(false),
    creditAmount: defaultUsdc,
    tokenId: 1,
  });
  expect(gossipDefault.entityInputs[0]?.entityTxs.map(tx => tx.type)).toEqual([
    'openAccount',
    'setAccountCreditPolicy',
  ]);
  expect(gossipDefault.entityInputs[0]?.entityTxs.at(-1)).toMatchObject({
    type: 'setAccountCreditPolicy',
    data: { counterpartyEntityId: HUB, usdCreditLimitMinor: null },
  });

  const operatorDefault = buildHubOpenAccountRuntimeInput({
    sourceEntityId: SOURCE,
    signerId: SIGNER,
    hubEntityId: HUB,
    sourceRoleEvidence: { entityId: SOURCE, isHub: false, source: 'committed-profile' },
    hubRoleEvidence: { entityId: HUB, isHub: true, source: 'operator-config' },
    committedRoles: new Map([[SOURCE, false]]),
    creditAmount: defaultUsdc,
    tokenId: 1,
  });
  expect(operatorDefault.entityInputs[0]?.entityTxs.some(tx => tx.type === 'extendCredit')).toBe(true);
  const policyTx = operatorDefault.entityInputs[0]?.entityTxs.at(-1);
  expect(policyTx?.type).toBe('setAccountCreditPolicy');
  if (policyTx?.type === 'setAccountCreditPolicy') {
    expect(policyTx.data.usdCreditLimitMinor).not.toBeNull();
  }
});

test('RC5: non-operator hub discovery uses $10,000 single-token credit instead of $50,000', async () => {
  const { getNonOperatorHubOpeningCredit } = await import('../../../frontend/src/lib/utils/onboarding/onboardingPreferences');
  expect(getNonOperatorHubOpeningCredit(asTokenId(1))).toBe(10_000_000_000n);
  const panel = readFileSync('frontend/src/lib/components/Entity/onboarding/HubDiscoveryPanel.svelte', 'utf8');
  expect(panel).toContain('getNonOperatorHubOpeningCredit(asTokenId(1))');
});
