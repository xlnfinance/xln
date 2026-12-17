import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { AbiCoder, computeHmac, isAddress, isHexString, ZeroAddress } from 'ethers';

const hex = (bytes: Uint8Array): string =>
  `0x${Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')}`;

/** A name every signer reads before approving a board: no control or direction-changing characters. */
export const isBoardName = (name: unknown): name is string =>
  typeof name === 'string' && Boolean(name.trim()) && name.length <= 256 && !/[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(name);

/** Bind the initial registration only. Reopening an Entity uses the committed import seed,
 * never a renamed profile, later board, or renewed invitation. Keep the v1 bytes stable. */
export function deriveInitialBoardSeed(
  creatorSeed: string,
  registration: Readonly<{
    chainId: number;
    registry: string;
    name: string;
    members: readonly Readonly<{ name: string; weight: number }>[];
    threshold: number;
  }>,
): string {
  const { chainId, registry, name, members, threshold } = registration;
  if (!isHexString(creatorSeed, 64)) throw new Error('INITIAL_BOARD_CREATOR_SEED_INVALID');
  if (!Number.isSafeInteger(chainId) || chainId < 1 || !isAddress(registry) || registry === ZeroAddress) {
    throw new Error('INITIAL_BOARD_NETWORK_INVALID');
  }
  if (!isBoardName(name)) throw new Error('INITIAL_BOARD_NAME_INVALID');
  const scope = AbiCoder.defaultAbiCoder().encode(
    ['string', 'uint256', 'address', 'string', 'tuple(address name,uint16 weight)[]', 'uint16'],
    ['xln:initial-board-encryption:v1', chainId, registry, name, members, threshold],
  );
  return computeHmac('sha512', creatorSeed, scope);
}

/** Derive one stable Entity secret outside the deterministic reducer. */
export const deriveEntityEncryptionPrivateKey = (
  custodySeed: Uint8Array,
  entityId: string,
): string => {
  const normalizedEntityId = entityId.trim().toLowerCase();
  if (custodySeed.length < 32) throw new Error('ENTITY_ENCRYPTION_CUSTODY_SEED_REQUIRED');
  if (!/^0x[0-9a-f]{64}$/.test(normalizedEntityId)) {
    throw new Error('ENTITY_ENCRYPTION_ENTITY_ID_INVALID');
  }
  return hex(hkdf(
    sha256,
    custodySeed,
    new TextEncoder().encode(normalizedEntityId),
    new TextEncoder().encode('xln:entity-encryption:v1'),
    32,
  ));
};
