import { ethers } from 'ethers';
import type { CrossJurisdictionRevealWitness, CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';

const ZERO_WORD = `0x${'00'.repeat(32)}`;

export const ladderHashForPull = (pull: { fullHash: string; partialRoot: string }): string =>
  ethers.keccak256(ethers.concat([pull.fullHash, pull.partialRoot])).toLowerCase();

/**
 * The registry files a reveal under (ladder, deadline) and never says for whom. Both legs of a route share the ladder,
 * so the deadline and the chain tell which leg this slot pays. The deadline goes first: every reveal of the chain is
 * compared with every route, and only a hash costs anything.
 */
export const routeLegOfRegistrySlot = (
  route: CrossJurisdictionSwapRoute,
  stackId: string,
  slot: { ladderHash: string; deadline: number },
): 'source' | 'target' | undefined =>
  (['source', 'target'] as const).find(leg => {
    const pull = leg === 'source' ? route.sourcePull : route.targetPull;
    return pull?.deadline === slot.deadline
      && route[leg].jurisdiction.toLowerCase() === stackId
      && ladderHashForPull(pull) === slot.ladderHash;
  });

/** The form the contract takes: the unused half of a witness is zero. */
export const revealWitness = (
  decoded: { fillRatio: number; fullSecret?: string; reveals?: [string, string, string, string] },
): CrossJurisdictionRevealWitness => ({
  fillRatio: decoded.fillRatio,
  fullSecret: decoded.fullSecret ?? ZERO_WORD,
  reveals: decoded.reveals ?? [ZERO_WORD, ZERO_WORD, ZERO_WORD, ZERO_WORD],
});
