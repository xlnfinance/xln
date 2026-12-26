import { ethers } from 'ethers';
import type { CrossJurisdictionRevealWitness, CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';

const ZERO_WORD = `0x${'00'.repeat(32)}`;

export const ladderHashForPull = (pull: { fullHash: string; partialRoot: string }): string =>
  ethers.keccak256(ethers.concat([pull.fullHash, pull.partialRoot])).toLowerCase();

/**
 * The registry files a reveal under its ladder and never says for whom. Both legs of a route share the ladder and lie
 * on different chains, so the chain tells which leg this slot pays. The chain goes first, because only a hash costs
 * anything.
 */
export const routeLegOfRegistrySlot = (
  route: CrossJurisdictionSwapRoute,
  stackId: string,
  ladderHash: string,
): 'source' | 'target' | undefined => {
  const normalizedStackId = stackId.toLowerCase();
  const normalizedLadderHash = ladderHash.toLowerCase();
  return (['source', 'target'] as const).find(leg => {
    const pull = leg === 'source' ? route.sourcePull : route.targetPull;
    return pull !== undefined
      && route[leg].jurisdiction.toLowerCase() === normalizedStackId
      && ladderHashForPull(pull) === normalizedLadderHash;
  });
};

/** The form the contract takes: the unused half of a witness is zero. */
export const revealWitness = (
  decoded: { fillRatio: number; fullSecret?: string; reveals?: [string, string, string, string] },
): CrossJurisdictionRevealWitness => ({
  fillRatio: decoded.fillRatio,
  fullSecret: decoded.fullSecret ?? ZERO_WORD,
  reveals: decoded.reveals ?? [ZERO_WORD, ZERO_WORD, ZERO_WORD, ZERO_WORD],
});
