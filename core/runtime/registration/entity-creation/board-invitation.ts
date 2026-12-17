/**
 * Connects another device to a registered board that has not signed a joint frame yet.
 *
 * Every seat needs the same Entity secret, and only the creator's device has it. The creator
 * seals it to the Runtime key that the seat's own signer published, then signs the whole
 * invitation. The chain vouches for the board, the board's first seat vouches for everything
 * else, so an invitation can travel over any channel and opens on one device only.
 * A later device would also need the board's state, which seats do not transfer.
 */
import { safeStringify } from '../../../protocol/serialization';
import { encodeCanonicalConsensusBytes } from '../../../protocol/serialization/binary-codec';
import { keccakBytesHash } from '../../../protocol/crypto/keccak-text';
import { decryptPayload, deriveEncryptionKeyPair, encryptPayload, hexToPubKey } from '../../../protocol/crypto/p2p-crypto';
import { signDigest, verifyAccountSignature } from '../../../account/crypto';
import { deriveEntityEncryptionPublicKey } from '../../../entity/auth/crypto';
import { buildEntityFrameAuthority, computeEntityFrameAuthorityRoot } from '../../../entity/consensus/state-root';
import { encodeBoard, hashBoard } from '../../../entity/factory';
import { getCertifiedBoardStackKey } from '../../../jurisdiction/machine/board-registry';
import { requireRuntimeJurisdictionConfigByName } from '../../../jurisdiction/machine/jurisdiction-runtime';
import { registrationEvidenceKey } from '../../../jurisdiction/machine/registration-evidence';
import { boardSeatEntityId, resolveBoardSeatRoute } from '../../delivery/topology/board-seat';
import { boardSyncInput } from '../../delivery/topology/board-sync';
import { deriveEntityEncryptionPrivateKey, deriveInitialBoardSeed, isBoardName } from './crypto';
import { canonicalEntitySeed, importEntity } from './index';
import { getBytes, hexlify } from 'ethers';
import type { ConsensusConfig } from '../../../entity/types';
import type { RuntimeInput, RuntimeReplica } from '../../types';

const VERSION = 1;
const MAX_CHARS = 4096;
const FIELDS = ['version', 'stackKey', 'entityId', 'name', 'members', 'threshold', 'seat', 'secret', 'signature'] as const;

type Member = Readonly<{ name: string; weight: number }>;
type BoardInvitation = Readonly<{
  version: typeof VERSION;
  stackKey: string;
  entityId: string;
  name: string;
  members: readonly Member[];
  threshold: number;
  seat: number;
  secret: string;
  signature: string;
}>;

export type ReviewedBoardInvitation = Readonly<{
  entityId: string;
  name: string;
  jurisdiction: string;
  members: readonly Member[];
  threshold: number;
  signerId: string;
  /** One-seat Entities whose profiles route to the other devices of this board. */
  peerEntityIds: string[];
  input: RuntimeInput;
}>;

const refuse = (code: string, sentence: string): Error => new Error(`BOARD_INVITATION_${code}: ${sentence}`);

export const digestBoardInvitation = (
  { stackKey, entityId, name, members, seat, secret }: Omit<BoardInvitation, 'signature'>,
  config: ConsensusConfig,
): string => keccakBytesHash(encodeCanonicalConsensusBytes({
  domain: 'xln.board-invitation.v1',
  stackKey,
  entityId,
  name,
  seat: members[seat]?.name,
  secret,
  // Both devices must start from one genesis: the board and every consensus setting of its network.
  authority: computeEntityFrameAuthorityRoot(buildEntityFrameAuthority({ config } as Parameters<typeof buildEntityFrameAuthority>[0])),
}));

const encryptionPublicKey = (seed: string, entityId: string): string =>
  deriveEntityEncryptionPublicKey(deriveEntityEncryptionPrivateKey(getBytes(seed), entityId), entityId);

/** The creator's side. `seatSignerId` is the board seat whose device receives the invitation. */
export const createBoardInvitation = (env: RuntimeReplica, boardId: string, seatSignerId: string): string => {
  const entityId = boardId.trim().toLowerCase();
  const replica = [...env.state.eReplicas.values()].find(candidate =>
    candidate.entityId === entityId && candidate.signerId === candidate.state.config.validators[0]?.toLowerCase());
  if (!replica || !env.runtimeSeed) throw refuse('CREATOR_ONLY', 'Only the device that created this organization can invite.');
  const { config, height, profile, entityEncryptionPublicKey } = replica.state;
  if (height !== 0) throw refuse('BOARD_STARTED', 'This board has already signed together. A new device cannot join it.');
  const { jurisdiction } = config;
  if (!jurisdiction?.chainId) throw refuse('NETWORK_MISSING', 'This organization has no registered network.');
  const members = config.validators.map(validator => {
    const name = validator.toLowerCase();
    return { name, weight: Number(config.shares[validator] ?? config.shares[name]) };
  });
  const seat = members.findIndex(({ name }) => name === seatSignerId.trim().toLowerCase());
  const invited = members[seat];
  if (seat < 1 || !invited) throw refuse('SEAT_UNKNOWN', 'This signer holds no invited seat on the board.');
  const route = resolveBoardSeatRoute(env, invited.name);
  if (!route) throw refuse('DEVICE_UNKNOWN', 'The other device is not online yet. Open its wallet, then try again.');
  const threshold = Number(config.threshold);
  // Rebuilt, never read from storage: a board imported with this wallet's own seed must not give it away.
  const seed = deriveInitialBoardSeed(canonicalEntitySeed(env.runtimeSeed), {
    chainId: Number(jurisdiction.chainId), registry: jurisdiction.entityRegistryAddress, name: profile.name, members, threshold,
  });
  if (encryptionPublicKey(seed, entityId) !== entityEncryptionPublicKey) {
    throw refuse('SECRET_NOT_SHAREABLE', 'This organization has no secret of its own to share. Create it again in this wallet.');
  }
  const invitation = {
    version: VERSION,
    stackKey: getCertifiedBoardStackKey(jurisdiction),
    entityId,
    name: profile.name,
    members,
    threshold,
    seat,
    secret: hexlify(encryptPayload({ entityId, seed: getBytes(seed) }, hexToPubKey(route.runtimeEncPubKey))),
  } as const;
  const signature = signDigest(env, replica.signerId, digestBoardInvitation(invitation, config));
  return safeStringify({ ...invitation, signature });
};

const isHex = (value: unknown, bytes?: number): value is string =>
  typeof value === 'string' && (bytes === undefined ? /^0x(?:[0-9a-f]{2})+$/ : new RegExp(`^0x[0-9a-f]{${bytes * 2}}$`)).test(value);

const hasExactly = <K extends string>(value: unknown, keys: readonly K[]): value is Record<K, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

const isWeight = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 0xffff;

const isMember = (value: unknown): value is Member =>
  hasExactly(value, ['name', 'weight']) && isHex(value.name, 20) && isWeight(value.weight);

const parseInvitation = (text: string): { invitation: BoardInvitation; creator: string; signerId: string } => {
  const invalid = refuse('INVALID', 'Paste or scan a complete XLN device invitation.');
  if (text.length > MAX_CHARS) throw invalid;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw invalid;
  }
  if (
    !hasExactly(value, FIELDS) || value.version !== VERSION ||
    !isHex(value.stackKey, 32) || !isHex(value.entityId, 32) || !isHex(value.secret) || !isHex(value.signature, 65) ||
    !isBoardName(value.name) || !isWeight(value.threshold) ||
    !Array.isArray(value.members) || !value.members.every(isMember) ||
    typeof value.seat !== 'number' || !(value.seat > 0)
  ) throw invalid;
  const { stackKey, entityId, name, members, threshold, seat, secret, signature } = value;
  const [creator, invited] = [members[0], members[seat]];
  if (!creator || !invited) throw invalid;
  return {
    invitation: { version: VERSION, stackKey, entityId, name, members, threshold, seat, secret, signature },
    creator: creator.name,
    signerId: invited.name,
  };
};

/** The invited side: nothing from the invitation is trusted before the chain and the creator vouch for it. */
export const reviewBoardInvitation = (env: RuntimeReplica, text: string): ReviewedBoardInvitation => {
  const { invitation, creator, signerId } = parseInvitation(text);
  const { stackKey, entityId, name, members, threshold } = invitation;
  if (!env.runtimeSeed || !env.state.eReplicas.has(`${boardSeatEntityId(signerId)}:${signerId}`)) {
    throw refuse('OTHER_DEVICE', 'This invitation is for another device.');
  }
  if (env.state.eReplicas.has(`${entityId}:${signerId}`)) {
    throw refuse('ALREADY_JOINED', 'This device is already connected to the organization.');
  }
  const jurisdiction = [...env.state.jReplicas.keys()]
    .map(network => requireRuntimeJurisdictionConfigByName(env, network))
    .find(candidate => getCertifiedBoardStackKey(candidate) === stackKey);
  if (!jurisdiction) throw refuse('NETWORK_UNKNOWN', 'Connect the network of this organization first.');
  const evidence = env.infrastructure?.certifiedRegistrationEvidence?.get(registrationEvidenceKey(stackKey, entityId));
  if (!evidence) {
    throw refuse('REGISTRATION_UNSEEN', 'This device has not seen the registration yet. Wait for the network to sync, then try again.');
  }
  const config: ConsensusConfig = {
    mode: 'proposer-based',
    threshold: BigInt(threshold),
    validators: members.map(member => member.name),
    shares: Object.fromEntries(members.map(member => [member.name, BigInt(member.weight)])),
    jurisdiction: { ...jurisdiction, registrationBlock: evidence.activationHeight },
  };
  if (hashBoard(encodeBoard(config, env)).toLowerCase() !== evidence.boardHash.toLowerCase()) {
    throw refuse('BOARD_MISMATCH', 'The board in this invitation is not the registered one.');
  }
  if (!verifyAccountSignature(env, creator, digestBoardInvitation(invitation, config), invitation.signature)) {
    throw refuse('SIGNATURE_INVALID', 'The organizer did not sign this invitation, or the two devices use different network settings.');
  }
  return {
    entityId, name, jurisdiction: jurisdiction.name, members, threshold, signerId,
    peerEntityIds: config.validators.filter(member => member !== signerId).flatMap(member => boardSeatEntityId(member) ?? []),
    input: {
      runtimeTxs: [importEntity({
        entityId,
        signerId,
        entitySeed: openSecret(env.runtimeSeed, invitation),
        data: { config, isProposer: false, profileName: name },
      })],
      entityInputs: config.validators.filter(member => member !== signerId).map(member => boardSyncInput(entityId, signerId, member)),
    },
  };
};

const openSecret = (runtimeSeed: Uint8Array | string, { entityId, secret }: BoardInvitation): Uint8Array => {
  let opened: unknown;
  try {
    opened = decryptPayload(getBytes(secret), deriveEncryptionKeyPair(runtimeSeed).privateKey);
  } catch {
    throw refuse('SECRET_UNREADABLE', 'This device cannot open the invitation. Ask the organizer for a new one.');
  }
  // The box names its Entity, so nobody can reseal another organization's secret under their own signature.
  if (!hasExactly(opened, ['entityId', 'seed']) || opened.entityId !== entityId ||
    !(opened.seed instanceof Uint8Array) || opened.seed.length !== 64) {
    throw refuse('SECRET_INVALID', 'The secret in this invitation belongs to another organization.');
  }
  return opened.seed;
};
