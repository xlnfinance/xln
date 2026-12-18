/** Protocol assets that carry a committed USD reference rate (`usd-reference-rate.ts`). */
export type UsdReferenceAsset = 'USDC' | 'WETH' | 'USDT' | 'TRX' | 'SUN';

/**
 * One row of a jurisdiction's signed configuration: the token contract at this
 * registry id IS the named reference asset. `asset` is the configuration's own
 * designation, never the ERC-20's self-declared symbol.
 */
export type UsdReferenceToken = Readonly<{ asset: UsdReferenceAsset; tokenId: number; address: string }>;

export interface JurisdictionConfig {
  address: string;
  name: string;
  entityRegistryAddress: string;
  depositoryAddress: string;
  chainId?: number;
  blockTimeMs?: number;
  /** First J block relevant to this registered entity's history. */
  registrationBlock?: number;
  /** Authenticated history scan starts at this EntityRegistry deployment block. */
  entityRegistryDeploymentBlock?: number;
  /**
   * Committed minimum own-side Account response window this Entity accepts
   * when a peer proposes Account genesis. Absent means the role default
   * (hub 1 h, user 24 h). Tests and dev stacks set a lower one explicitly.
   */
  accountDisputeFloorSeconds?: number;
  rebalancePolicyUsd?: {
    r2cRequestSoftLimit: number;
    hardLimit: number;
    maxFee: number;
  };
  /**
   * Committed USD reference assets of this stack, copied from the J replica when
   * the Entity is bound (`resolveRuntimeJurisdictionConfig`). Every USD-priced
   * Entity rule reads these rows; a token without a row is unanchored.
   */
  usdReferenceTokens?: readonly UsdReferenceToken[];
}
