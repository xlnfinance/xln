import { asTokenId } from '../../../protocol/units';
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  DEFAULT_ACCOUNT_TOKEN_IDS,
  getDefaultRebalancePolicyForToken,
  resolveJurisdictionRebalanceDefaults,
} from '../../../account/config/defaults';
import type { EntityState, JurisdictionConfig } from '../../../entity/types';
import { buildInitialHubPolicyTargets } from '../../../entity/tx/handlers/account/committed-input';
import {
  devCatalogUsdReferenceTokens,
  normalizeUsdReferenceTokens,
  requireCatalogAnchor,
  resolveTokenUsdAnchor,
  verifyUsdReferenceTokens,
  type CommittedTokenListing,
} from '../../../jurisdiction/machine/config/usd-reference-rate';
import { entityTokenUsdAnchors } from '../../../jurisdiction/machine/jurisdiction-runtime';
import type { UsdReferenceToken } from '../../../protocol/config/jurisdiction-config';

const anchor = (tokenId: number) => requireCatalogAnchor(asTokenId(tokenId));

const contract = (byte: string): string => `0x${byte.repeat(20)}`;
const listed = (tokenId: number, decimals: number, address: string, tokenType = 0): CommittedTokenListing =>
  ({ tokenId, address, decimals, tokenType, externalTokenId: 0n });

/** A development stack: its deployer listed the catalog and signed which contract is which asset. */
const DEV_REGISTRY = [listed(1, 6, contract('c1')), listed(2, 18, contract('c2')), listed(3, 6, contract('c3'))];
const DEV_ROWS: UsdReferenceToken[] = [
  { asset: 'USDC', tokenId: 1, address: contract('c1') },
  { asset: 'WETH', tokenId: 2, address: contract('c2') },
  { asset: 'USDT', tokenId: 3, address: contract('c3') },
];
/** A production stack after three late listings; ids 2 and 3 equal catalog rows in id and decimals. */
const LATE_LISTED_REGISTRY = [
  listed(1, 6, contract('a1')), listed(2, 18, contract('b2')), listed(3, 6, contract('b3')), listed(4, 8, contract('b4')),
];
const PRODUCTION_ROWS: UsdReferenceToken[] = [{ asset: 'USDT', tokenId: 1, address: contract('a1') }];
const kinds = (rows: readonly UsdReferenceToken[] | undefined, tokenIds: number[]): string[] =>
  tokenIds.map(tokenId => resolveTokenUsdAnchor(rows, asTokenId(tokenId)).kind);

const baseJurisdiction: JurisdictionConfig = {
  name: 'Testnet',
  address: 'http://localhost:8545',
  chainId: 31337,
  depositoryAddress: `0x${'11'.repeat(20)}`,
  entityRegistryAddress: `0x${'22'.repeat(20)}`,
};

const stateWithJurisdiction = (jurisdiction: JurisdictionConfig): EntityState =>
  ({ config: { jurisdiction } } as unknown as EntityState);

test('rebalance defaults fall back to token defaults when the jurisdiction declares no policy', () => {
  const state = stateWithJurisdiction(baseJurisdiction);
  for (const tokenId of DEFAULT_ACCOUNT_TOKEN_IDS) {
    expect(resolveJurisdictionRebalanceDefaults(state.config.jurisdiction, anchor(tokenId)))
      .toEqual(getDefaultRebalancePolicyForToken(asTokenId(tokenId)));
  }
});

test('rebalance defaults scale jurisdiction USD policy into each token precision', () => {
  const state = stateWithJurisdiction({
    ...baseJurisdiction,
    rebalancePolicyUsd: { r2cRequestSoftLimit: 500, hardLimit: 10_000, maxFee: 15 },
  } as JurisdictionConfig);

  // Same USD policy through the committed reference rate: USDC $1 (6 decimals), WETH $2,500 (18).
  expect(resolveJurisdictionRebalanceDefaults(state.config.jurisdiction, anchor(1))).toEqual({
    r2cRequestSoftLimit: 500_000_000n,
    hardLimit: 10_000_000_000n,
    maxAcceptableFee: 15_000_000n,
  });
  expect(resolveJurisdictionRebalanceDefaults(state.config.jurisdiction, anchor(2))).toEqual({
    r2cRequestSoftLimit: 200_000_000_000_000_000n, // 0.2 WETH = $500
    hardLimit: 4_000_000_000_000_000_000n, // 4 WETH = $10,000
    maxAcceptableFee: 6_000_000_000_000_000n, // 0.006 WETH = $15
  });
});

test('rebalance defaults reject an inverted or negative jurisdiction policy', () => {
  const inverted = stateWithJurisdiction({
    ...baseJurisdiction,
    rebalancePolicyUsd: { r2cRequestSoftLimit: 10_000, hardLimit: 500, maxFee: 15 },
  } as JurisdictionConfig);
  expect(() => resolveJurisdictionRebalanceDefaults(inverted.config.jurisdiction, anchor(1)))
    .toThrow('REBALANCE_POLICY_USD_INVALID:token=1');

  const negative = stateWithJurisdiction({
    ...baseJurisdiction,
    rebalancePolicyUsd: { r2cRequestSoftLimit: -1, hardLimit: 500, maxFee: 15 },
  } as JurisdictionConfig);
  expect(() => resolveJurisdictionRebalanceDefaults(negative.config.jurisdiction, anchor(1)))
    .toThrow('REBALANCE_POLICY_USD_INVALID:token=1');
});

/**
 * The opening side seeded its local rebalance policy while the inbound-genesis
 * side left the map empty, and checkAutoRebalance returns early on an empty map.
 * That made auto-rebalance structurally impossible for whichever side did not
 * open the account. Both creation paths must seed from the same resolver.
 */
test('both account creation paths seed the local rebalance policy', () => {
  const source = (path: string): string => readFileSync(join(process.cwd(), path), 'utf8');
  const openAccount = source('core/entity/tx/handlers/account/lifecycle/open-account.ts');
  const inboundAccount = source('core/entity/tx/handlers/account/inbound-account.ts');

  for (const handler of [openAccount, inboundAccount]) {
    expect(handler).toContain('resolveJurisdictionRebalanceDefaults');
    expect(handler).toContain('rebalanceShadowPolicy');
  }
  // Neither side may keep a private copy of the policy maths.
  expect(openAccount).not.toContain('const resolveJurisdictionRebalanceDefaults');
  expect(inboundAccount).toContain('DEFAULT_ACCOUNT_TOKEN_IDS');
});

const HUB_CONFIG = {
  matchingStrategy: 'amount',
  policyVersion: 7,
  routingFeePPM: 0,
  baseFee: 0n,
  rebalanceLiquidityFeeBps: 9n,
} as const;
const GENESIS_FRAME = {
  accountTxs: [
    { type: 'add_delta', data: { tokenId: 3 } },
    { type: 'set_credit_limit', data: { tokenId: 1, amount: 1n } },
    { type: 'add_delta', data: { tokenId: 1 } },
    { type: 'add_delta', data: { tokenId: 3 } },
    { type: 'add_delta', data: { tokenId: 2 } },
    // The opener picks any u16. A token the registry does not list has no
    // policy: no target, instead of a halt after the genesis frame committed.
    { type: 'add_delta', data: { tokenId: 77 } },
  ],
} as Parameters<typeof buildInitialHubPolicyTargets>[2];

const policyTargets = (usdReferenceTokens: readonly UsdReferenceToken[] | undefined) =>
  buildInitialHubPolicyTargets(`0x${'33'.repeat(32)}`, HUB_CONFIG, GENESIS_FRAME,
    entityTokenUsdAnchors({ ...baseJurisdiction, ...(usdReferenceTokens ? { usdReferenceTokens } : {}) }));

test('inbound H1 policies derive from committed add_delta transitions, not a stale H0 shell', () => {
  const targets = policyTargets(DEV_ROWS);

  expect(targets.map(({ tx }) => tx.type === 'rebalance_policy' && tx.data.tokenId))
    .toEqual([1, 2, 3]);
  expect(targets.every(({ tx }) =>
    tx.type === 'rebalance_policy'
    && tx.data.policyVersion === 7
    && tx.data.liquidityFeeBps === 9n,
  )).toBe(true);
});

test('a token id is anchored only by a committed reference row, never by its catalog slot', () => {
  expect(kinds(DEV_ROWS, [1, 2, 3, 4, 77])).toEqual(['anchored', 'anchored', 'anchored', 'unanchored', 'unanchored']);
  // Production genesis: USDT at id 1 is the one anchored token. Ids 2 and 3 hold
  // other assets with the catalog's decimals; id 4 would read as TRX with 6 decimals.
  expect(kinds(PRODUCTION_ROWS, [1, 2, 3, 4])).toEqual(['anchored', 'unanchored', 'unanchored', 'unanchored']);
  expect(resolveTokenUsdAnchor(PRODUCTION_ROWS, asTokenId(1)))
    .toEqual({ kind: 'anchored', tokenId: asTokenId(1), decimals: 6, usdMicros: 1_000_000n });
  // No rows is a state of its own: nothing is anchored, the catalog never stands in.
  expect(kinds([], [1, 2])).toEqual(['unanchored', 'unanchored']);
  expect(kinds(undefined, [1, 2, 6])).toEqual(['unanchored', 'unanchored', 'unanchored']);
});

test('a reference row enters a J replica only when the registry lists that exact contract', () => {
  expect(verifyUsdReferenceTokens(DEV_ROWS, DEV_REGISTRY)).toEqual(DEV_ROWS);
  expect(verifyUsdReferenceTokens(PRODUCTION_ROWS, LATE_LISTED_REGISTRY)).toEqual(PRODUCTION_ROWS);
  // A record written before the listing names id 2 as WETH; a stranger's contract took id 2.
  const predicted: UsdReferenceToken[] = [...PRODUCTION_ROWS, { asset: 'WETH', tokenId: 2, address: contract('c2') }];
  expect(() => verifyUsdReferenceTokens(predicted, LATE_LISTED_REGISTRY)).toThrow('USD_REFERENCE_TOKEN_MISMATCH:WETH:2:address');
  expect(() => verifyUsdReferenceTokens(DEV_ROWS, [])).toThrow('USD_REFERENCE_TOKEN_MISMATCH:USDC:1:unlisted');
  // The pinned contract with other decimals, or listed as a non-ERC-20, is not the asset.
  expect(() => verifyUsdReferenceTokens(PRODUCTION_ROWS, [listed(1, 18, contract('a1'))]))
    .toThrow('USD_REFERENCE_TOKEN_MISMATCH:USDT:1:decimals');
  expect(() => verifyUsdReferenceTokens(PRODUCTION_ROWS, [listed(1, 6, contract('a1'), 2)]))
    .toThrow('USD_REFERENCE_TOKEN_MISMATCH:USDT:1:type');
  expect(() => normalizeUsdReferenceTokens([...PRODUCTION_ROWS, ...PRODUCTION_ROWS])).toThrow('USD_REFERENCE_TOKEN_ID_INVALID:1');
  expect(() => normalizeUsdReferenceTokens([{ asset: 'DOGE' as 'USDT', tokenId: 1, address: contract('a1') }]))
    .toThrow('USD_REFERENCE_TOKEN_ASSET_UNKNOWN:DOGE');
});

test('the deployer of a development stack records the catalog contracts it listed', () => {
  expect(devCatalogUsdReferenceTokens({ chainId: 31337 }, DEV_REGISTRY)).toEqual(DEV_ROWS);
  // A stack that did not list the catalog in catalog order cannot be described this way.
  expect(() => devCatalogUsdReferenceTokens({ chainId: 31337 }, DEV_REGISTRY.slice(0, 2)))
    .toThrow('DEV_CATALOG_REFERENCE_TOKEN_UNLISTED:USDT:3');
  expect(() => devCatalogUsdReferenceTokens({ chainId: 31337 }, LATE_LISTED_REGISTRY.slice(0, 3).map((token, index) =>
    index === 1 ? { ...token, decimals: 8 } : token))).toThrow('USD_REFERENCE_TOKEN_MISMATCH:WETH:2:decimals');
});

test('a hub offers no rebalance policy for a late-listed token that shares a catalog slot', () => {
  // By id alone the hub would price id 2 as WETH at $2,500 and id 3 as USDT.
  expect(policyTargets(PRODUCTION_ROWS).map(({ tx }) => tx.type === 'rebalance_policy' && tx.data.tokenId))
    .toEqual([1]);
  expect(policyTargets(undefined)).toEqual([]);
});
