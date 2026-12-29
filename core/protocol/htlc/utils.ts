import { paymentRevealHeightDeltaBlocks } from '../../types/finance/payment';
/**
 * HTLC Utility Functions
 * Fee calculation, timelock derivation, lock ID generation
 */

import { ethers } from 'ethers';
import { resolveHtlcTimingProfile } from '../../config/constants';

/**
 * Minimal inbound amount whose forward, after `baseFee + floor(in * ppm / 1e6)`,
 * still reaches `desiredForwardAmount`. Parity: Rust `required_htlc_inbound`
 * (entity-kernel prepared_context/htlc.rs).
 */
export function calculateRequiredInboundForDesiredForward(
  desiredForwardAmount: bigint,
  feePPM: number,
  baseFee: bigint,
): bigint {
  if (
    desiredForwardAmount <= 0n
    || !Number.isSafeInteger(feePPM) || feePPM < 0 || feePPM >= 1_000_000
    || baseFee < 0n
  ) {
    throw new Error('HTLC_QUOTE_FEE_INVALID');
  }
  // `in - floor(in * ppm / 1e6)` is `ceil(in * keptPpm / 1e6)`, so the smallest `in` that reaches
  // `needed` is the first one whose exact kept share exceeds `needed - 1`.
  const keptPpm = 1_000_000n - BigInt(feePPM);
  const needed = desiredForwardAmount + baseFee;
  return ((needed - 1n) * 1_000_000n) / keptPpm + 1n;
}

/** No Entity may appear twice, except a payer that pays itself through at least two others. */
export const routeHasLoop = (route: readonly string[]): boolean => {
  const paysItself = route[0] === route.at(-1);
  const distinct = paysItself ? route.slice(1) : route;
  return new Set(distinct).size !== distinct.length || (paysItself && distinct.length < 3);
};

/**
 * Hash HTLC secret using the on-chain convention (keccak256(abi.encode(secret))).
 */
// abi.encode(bytes32) is the 32 bytes themselves; the generic ABI coder plus a
// fresh keccak per call ran on every resolve, deadline check and route lookup
// (~2% of Hub CPU at 500 users). Bounded memo on the secret string.
const htlcSecretHashes = new Map<string, string>();
const HTLC_SECRET_HASH_MEMO_MAX = 65_536;

/** Drop references to the secrets used as memo keys when the wallet locks. */
export const clearHtlcSecretHashes = (): void => htlcSecretHashes.clear();

export function hashHtlcSecret(secret: string): string {
  const memoized = htlcSecretHashes.get(secret);
  if (memoized !== undefined) return memoized;
  if (!ethers.isHexString(secret, 32)) {
    throw new Error(`HTLC secret must be 32-byte hex (got ${secret.length} chars)`);
  }
  const hashed = ethers.keccak256(secret);
  if (htlcSecretHashes.size >= HTLC_SECRET_HASH_MEMO_MAX) htlcSecretHashes.clear();
  htlcSecretHashes.set(secret, hashed);
  return hashed;
}

/**
 * Calculate timelock for hop (decreases per hop for griefing protection)
 * Alice gets most time (prevents Sprite/Blitz attack)
 *
 * Alice: baseTimelock - 0ms
 * Hub:   baseTimelock - 10s
 * Bob:   baseTimelock - 20s
 */
export function calculateHopTimelock(
  baseTimelock: bigint,
  hopIndex: number,  // 0 = Alice (first), 1 = Hub, 2 = Bob
  chainId?: number,
): bigint {
  if (!Number.isSafeInteger(hopIndex) || hopIndex < 0) {
    throw new Error(`HTLC_HOP_INDEX_INVALID:${hopIndex}`);
  }
  const { minTimelockDeltaMs } = resolveHtlcTimingProfile(chainId);
  // Source owns the full window. Each actual forward applies exactly one
  // delta; pre-reducing by the route tail here would charge every hop twice.
  const reduction = BigInt(hopIndex) * BigInt(minTimelockDeltaMs);
  return baseTimelock - reduction;
}

/**
 * Calculate revealBeforeHeight for hop
 * Alice gets most blocks (highest deadline)
 *
 * Adjacent hops are separated by a fixed multi-block enforcement reserve.
 * A one-block ladder is unsafe when the watcher advances between downstream
 * commit and the upstream Account reveal.
 */
export function calculateHopRevealHeight(
  baseHeight: number,
  hopIndex: number,  // 0 = Alice, 1 = Hub, 2 = Bob
  totalHops: number,
  blockTimeMs: number | undefined,
  chainId?: number,
): number {
  return baseHeight
    + (totalHops - hopIndex) * paymentRevealHeightDeltaBlocks(blockTimeMs, chainId);
}
