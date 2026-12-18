import type { ConsensusConfig } from '../../entity/types';
import type { JReplica } from '../../types/jurisdiction-runtime';
import { getKnownTokenIds, getTokenInfo } from '../../account/utils';
import { isUsdReferenceAsset } from '../../jurisdiction/machine/config/usd-reference-rate';
import type { UsdReferenceToken } from '../../protocol/config/jurisdiction-config';

/** These EVM unit fixtures use the built-in registry; native cases supply theirs. */
export const catalogTokenRegistry = getKnownTokenIds().map(tokenId => {
  const info = getTokenInfo(tokenId);
  return {
    tokenId,
    tokenType: 1,
    address: `0x${tokenId.toString(16).padStart(40, '0')}`,
    externalTokenId: 0n,
    symbol: info.symbol,
    name: info.name,
    decimals: info.decimals,
  };
});

/**
 * Reference rows of `catalogTokenRegistry`: what a stack's signed configuration
 * states when its deployer listed the development catalog. A unit fixture that
 * expects a USD-priced rule (hub rebalance policy, price band) puts these in the
 * Entity's `config.jurisdiction.usdReferenceTokens`.
 */
export const catalogUsdReferenceTokens: UsdReferenceToken[] = catalogTokenRegistry.flatMap(token =>
  isUsdReferenceAsset(token.symbol) ? [{ asset: token.symbol, tokenId: token.tokenId, address: token.address }] : []);

/** Config of a projection-only Entity fixture bound to a stack that lists the development catalog. */
export const catalogAnchoredConfig: ConsensusConfig = {
  mode: 'proposer-based',
  threshold: 1n,
  validators: ['1'],
  shares: { '1': 1n },
  jurisdiction: {
    name: 'catalog-fixture',
    address: 'rpc://catalog-fixture',
    chainId: 31337,
    depositoryAddress: `0x${'d0'.repeat(20)}`,
    entityRegistryAddress: `0x${'e0'.repeat(20)}`,
    usdReferenceTokens: catalogUsdReferenceTokens,
  },
};

type CanonicalJReplicaFixtureField =
  'blockNumber' | 'stateRoot' | 'mempool' | 'blockDelayMs' | 'lastBlockTimestamp' | 'position';
type TestJReplicaOverrides = Pick<JReplica, 'name'> & Partial<Omit<JReplica, 'name' | CanonicalJReplicaFixtureField>>;

/** Build a complete persisted JReplica while keeping each test's domain fields explicit. */
export const createTestJReplica = (overrides: TestJReplicaOverrides): JReplica => ({
  blockNumber: 0n,
  stateRoot: null,
  mempool: [],
  blockDelayMs: 0,
  lastBlockTimestamp: 0,
  position: { x: 0, y: 0, z: 0 },
  ...overrides,
});
