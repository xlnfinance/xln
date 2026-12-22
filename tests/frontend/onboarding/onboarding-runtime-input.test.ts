import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { DEFAULT_ACCOUNT_TOKEN_IDS } from '../../../core/account/config/defaults';
import { getHubOpeningCredit } from '../../../frontend/src/lib/utils/onboarding/onboardingPreferences';
import { buildOnboardingHubOpenRuntimeInput, type BuildOnboardingHubOpenInputRequest } from '../../../frontend/src/lib/components/Entity/onboarding/onboarding-runtime-input';

test('FormationPanel uses injected runtime projection instead of xlnEnvironment', () => {
  const source = readFileSync('frontend/src/lib/components/Entity/onboarding/FormationPanel.svelte', 'utf8');

  expect(source).toContain('export let runtimeProjection: FormationRuntimeProjection');
  expect(source).toContain('emptyFormationRuntimeProjection');
  expect(source).toContain('registerActiveNumberedEntities(');
  expect(source).not.toContain('export let runtimeEnv');
  expect(source).not.toContain('$: env = runtimeEnv');
  expect(source).not.toContain('RuntimeReplica');
  expect(source).not.toContain('jReplicas');
  expect(source).not.toContain('eReplicas');
  expect(source).not.toContain('xlnEnvironment');
  expect(source).not.toContain('xlnFunctions');
});

test('the automatic first hub never extends credit to a hub that only vouches for itself', () => {
  const owner = `0x${'11'.repeat(32)}`;
  const hub = `0x${'22'.repeat(32)}`;
  const open = (source: 'operator-config' | 'verified-gossip-profile', autoCollateral = false) => buildOnboardingHubOpenRuntimeInput({
    target: { entityId: owner, signerId: `0x${'33'.repeat(20)}`, isHub: false, roleSource: 'committed-profile' },
    hubEntityIds: [hub],
    hubRoleEvidenceByEntityId: { [hub]: { entityId: hub, isHub: true, source } },
    committedRolesByEntityId: { [owner]: false },
    creditAmount: 10_000n, autoCollateral,
  });
  const opening = open('operator-config').entityInputs[0]?.entityTxs;
  expect(opening?.map(tx => tx.type)).toEqual(['openAccount', 'setAccountCreditPolicy']);
  expect(opening?.[1]?.data).toMatchObject({ counterpartyEntityId: hub, usdCreditLimitMinor: null, maxRebalanceFeeBps: 0 });
  expect(open('operator-config', true).entityInputs[0]?.entityTxs?.[1]?.data).toMatchObject({ maxRebalanceFeeBps: 50 });
  expect(() => open('verified-gossip-profile')).toThrow('not run by this site');
});

test('operator setup shares one USD limit per hub across default assets and isolates observed books', () => {
  const owner = '0x' + '11'.repeat(32);
  const hub = '0x' + '22'.repeat(32);
  const other = '0x' + '44'.repeat(32);
  const [primary, ...additional] = DEFAULT_ACCOUNT_TOKEN_IDS;
  const observed = {
    '1/2': {
      pairId: '1/2', baseTokenDecimals: 18, quoteTokenDecimals: 6,
      asks: [], bids: [{ orderId: owner + ':1', ownerId: owner, priceTicks: '123', qtyLots: '1', placedAt: 1 }],
    },
  };
  const request: BuildOnboardingHubOpenInputRequest = {
    target: { entityId: owner, signerId: '0x' + '33'.repeat(20), isHub: false, roleSource: 'committed-profile' },
    hubEntityIds: [hub, other, hub],
    hubRoleEvidenceByEntityId: {
      [hub]: { entityId: hub, isHub: true, source: 'operator-config' },
      [other]: { entityId: other, isHub: true, source: 'operator-config' },
    },
    committedRolesByEntityId: { [owner]: false, [hub]: true },
    tokenId: primary, creditAmount: getHubOpeningCredit(primary),
    observedQuotesByHub: new Map([[hub, observed]]),
  };
  const build = (changes: Partial<BuildOnboardingHubOpenInputRequest> = {}) =>
    buildOnboardingHubOpenRuntimeInput({ ...request, ...changes }).entityInputs[0]!.entityTxs;
  expect(build()).toEqual([hub, other].flatMap(id => [
    {
      type: 'openAccount',
      data: {
        targetEntityId: id, tokenId: primary, creditAmount: getHubOpeningCredit(primary),
        disputeConfig: { leftResponseSeconds: 86_400, rightResponseSeconds: 86_400 },
      },
    },
    ...additional.map(tokenId => ({
      type: 'extendCredit', data: { counterpartyEntityId: id, tokenId, amount: getHubOpeningCredit(tokenId) },
    })),
    {
      type: 'setAccountCreditPolicy',
      data: {
        counterpartyEntityId: id, usdCreditLimitMinor: 50_000_000_000n, maxRebalanceFeeBps: 0,
      },
    },
    ...(id === hub ? [{
      type: 'setAccountCreditPolicy',
      data: {
        counterpartyEntityId: id, usdCreditLimitMinor: 50_000_000_000n, maxRebalanceFeeBps: 0,
        observedQuotes: observed,
      },
    }] : []),
  ]));
  expect(build({ autoCollateral: true }).at(-1)).toMatchObject({ data: { maxRebalanceFeeBps: 50 } });
  const single = build({ hubEntityIds: [other], extendMultiAssetDefaults: false });
  expect(single.map(tx => tx.type)).toEqual(['openAccount', 'setAccountCreditPolicy']);
  expect(single[1]).toMatchObject({ data: { usdCreditLimitMinor: null, maxRebalanceFeeBps: 0 } });
  expect(() => build({ committedRolesByEntityId: { [owner]: false, [hub]: false } })).toThrow('COMMITTED_CONFLICT');
  for (const source of ['committed-profile', 'verified-gossip-profile'] as const) {
    expect(() => build({
      hubEntityIds: [hub], hubRoleEvidenceByEntityId: { [hub]: { entityId: hub, isHub: true, source } },
    })).toThrow('not run by this site');
  }
});
