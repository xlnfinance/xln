import { ethers } from 'ethers';
import type { CrossJurisdictionRevealWitness, CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';

const ZERO_WORD = `0x${'00'.repeat(32)}`;

export const ladderHashForPull = (pull: { fullHash: string; partialRoot: string }): string =>
  ethers.keccak256(ethers.concat([pull.fullHash, pull.partialRoot])).toLowerCase();

/**
 * The registry files a reveal under (ladder, deadline) and never says for whom. Both legs of a route share the ladder,
 * so the deadline and the chain tell which leg this slot pays. Anyone can write any deadline: compare it as text, before
 * it is ever turned into a number.
 */
export const routeLegOfRegistrySlot = (
  route: CrossJurisdictionSwapRoute,
  stackId: string,
  slot: { ladderHash: unknown; deadline: unknown },
): 'source' | 'target' | undefined =>
  (['source', 'target'] as const).find(leg => {
    const pull = leg === 'source' ? route.sourcePull : route.targetPull;
    return pull !== undefined
      && String(pull.deadline) === String(slot.deadline)
      && route[leg].jurisdiction.toLowerCase() === stackId
      && ladderHashForPull(pull) === String(slot.ladderHash).toLowerCase();
  });

/** The form the contract takes: the unused half of a witness is zero. */
export const revealWitness = (
  decoded: { fillRatio: number; fullSecret?: string; reveals?: [string, string, string, string] },
): CrossJurisdictionRevealWitness => ({
  fillRatio: decoded.fillRatio,
  fullSecret: decoded.fullSecret ?? ZERO_WORD,
  reveals: decoded.reveals ?? [ZERO_WORD, ZERO_WORD, ZERO_WORD, ZERO_WORD],
});
