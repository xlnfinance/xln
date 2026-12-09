import type { EntityFrame } from '../types';

/**
 * Honest multi-validator commit notifications attach at least the Entity-frame
 * quorum Hanko. This classifies transport envelopes only; consensus still
 * verifies the collected signatures and voting power before applying a frame.
 */
export const hasEntityCommitCertificate = (frame: EntityFrame | undefined): boolean => {
  if (!frame || typeof frame !== 'object' || !Array.isArray(frame.hankos)) return false;
  if (frame.hankos.length !== 1 || !Object.prototype.hasOwnProperty.call(frame.hankos, 0)) return false;
  const hanko = frame.hankos[0];
  return typeof hanko === 'string' && hanko.trim().length > 0;
};
