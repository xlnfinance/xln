import type { JReplica } from '../../types/jurisdiction-runtime';
import { getKnownTokenIds, getTokenInfo } from '../../account/utils';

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
