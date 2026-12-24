/** What a signer still has today without paying TRX. The node leaves out every field that is zero. */
type TronResources = Readonly<{
  EnergyLimit?: number;
  EnergyUsed?: number;
  NetLimit?: number;
  NetUsed?: number;
  freeNetLimit?: number;
  freeNetUsed?: number;
}>;

/** Owner, contract, fee limit, times and signature around the calldata, and the 64 bytes that TRON adds for the result. */
const TRON_CALL_ENVELOPE_BYTES = 350;
const SUN_PER_TRX = 1_000_000n;

const left = (limit = 0, used = 0): number => Math.max(0, limit - used);

/**
 * The TRX that one contract call takes from its signer. Staked energy is used up first and the rest is bought. Bandwidth
 * is bought for the whole transaction unless the staked or the free one covers all of it.
 * Parity target: rscore/crates/runtime/src/j_submit/tron.rs call_cost.
 */
export const tronCallCostSun = ({ energy, calldataBytes, resources, prices }: Readonly<{
  energy: number;
  calldataBytes: number;
  resources: TronResources;
  prices: Readonly<{ energy: number; bandwidth: number }>;
}>): bigint => {
  const bytes = calldataBytes + TRON_CALL_ENVELOPE_BYTES;
  const boughtEnergy = Math.max(0, energy - left(resources.EnergyLimit, resources.EnergyUsed));
  const isCarried = left(resources.NetLimit, resources.NetUsed) >= bytes
    || left(resources.freeNetLimit, resources.freeNetUsed) >= bytes;
  return BigInt(boughtEnergy) * BigInt(prices.energy) + (isCarried ? 0n : BigInt(bytes) * BigInt(prices.bandwidth));
};

/**
 * The energy that the deployer of a contract pays when somebody else calls it: the share that it chose, as far as its
 * stake and its limit for one call reach. The caller pays the rest.
 * Parity target: rscore/crates/runtime/src/j_submit/tron.rs sponsored_energy.
 */
export const tronSponsoredEnergy = ({ energy, callerPercent, limit, resources }: Readonly<{
  energy: number;
  callerPercent: number;
  limit: number;
  resources: TronResources;
}>): number => Math.min(
  Math.floor(energy * (100 - callerPercent) / 100), limit, left(resources.EnergyLimit, resources.EnergyUsed),
);

export const tronShortfallMessage = (neededSun: bigint, balanceSun: bigint): string =>
  `Not enough TRX for the network fee: ${(neededSun + SUN_PER_TRX - 1n) / SUN_PER_TRX} TRX needed, ` +
  `${balanceSun / SUN_PER_TRX} TRX in the wallet. Nothing was sent and your money is safe. ` +
  'Add TRX to the wallet that signs.';
