/**
 * Connects another device to a registered board: at its start, after a loss of the device, or after a change of members.
 *
 * Every seat needs the same Entity secret. A member seals it to the Runtime key that the invited seat's own signer
 * published, then signs the whole invitation. The chain vouches for the board on both devices, so the secret goes only
 * to a seat of the board that is active there. An invitation can travel over any channel and opens on one device only.
 *
 * The books are not in the invitation. The invited device asks the other seats for them and signs nothing before it
 * has them (entity/consensus/authority/member-sync.ts). A false secret cannot pass that check. Only before the first
 * frame nothing certifies the secret, so there the creator of the board must be the one who invites. The invitation
 * says only whether there is a first frame: its height would be the word of one member, and only a frame proves it.
 */
import { safeStringify } from '../../../protocol/serialization';
import { encodeCanonicalConsensusBytes } from '../../../protocol/serialization/binary-codec';
import { keccakBytesHash } from '../../../protocol/crypto/keccak-text';
import { decryptPayload, deriveEncryptionKeyPair, encryptPayload, hexToPubKey } from '../../../protocol/crypto/p2p-crypto';
import { signDigest, verifyAccountSignature } from '../../../account/crypto';
import { getObservedBoards } from '../../../entity/consensus/authority/board-activation';
import { buildEntityFrameAuthority, computeEntityFrameAuthorityRoot } from '../../../entity/consensus/state-root';
import { encodeBoard, hashBoard } from '../../../entity/factory';
import { getCertifiedBoardStackKey } from '../../../jurisdiction/machine/board-registry';
import { requireRuntimeJurisdictionConfigByName } from '../../../jurisdiction/machine/jurisdiction-runtime';
import { getChainBoardHashes, registrationEvidenceKey } from '../../../jurisdiction/machine/registration-evidence';
import { boardSeatEntityId, resolveBoardSeatRoute } from '../../delivery/topology/board-seat';
import { isBoardName } from './crypto';
import { canonicalEntitySeed, importEntity } from './index';
import { getBytes, hexlify } from 'ethers';
import type { ConsensusConfig, EntityReplica } from '../../../entity/types';
import type { RuntimeInput, RuntimeReplica } from '../../types';

const MAX_CHARS = 8192;
const FIELDS = ['stackKey', 'entityId', 'name', 'boards', 'signed', 'inviter', 'seat', 'secret', 'signature'] as const;

type Member = Readonly<{ name: string; weight: number }>;
type Board = Readonly<{ members: readonly Member[]; threshold: number }>;
type BoardInvitation = Readonly<{
  stackKey: string;
  entityId: string;
  name: string;
  /** The active board and, while it has not signed a frame yet, the one before it. */
  boards: readonly Board[];
  /** Has the board signed a frame? Then the invited seat needs one before it signs. */
  signed: boolean;
  inviter: string;
  seat: string;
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
  { stackKey, entityId, name, boards, signed, inviter, seat, secret }: Omit<BoardInvitation, 'signature'>,
  config: ConsensusConfig,
): string => keccakBytesHash(encodeCanonicalConsensusBytes({
  domain: 'xln.board-invitation',
  stackKey,
  entityId,
  name,
  boards,
  signed,
  inviter,
  seat,
  secret,
  // Both devices must start from one genesis: the board and every consensus setting of its network.
  authority: computeEntityFrameAuthorityRoot(buildEntityFrameAuthority({ config } as Parameters<typeof buildEntityFrameAuthority>[0])),
}));

const describeBoard = ({ validators, shares, threshold }: ConsensusConfig): Board => ({
  members: validators.map(validator => {
    const name = validator.toLowerCase();
    return { name, weight: Number(shares[validator] ?? shares[name]) };
  }),
  threshold: Number(threshold),
});

const findLocalReplica = (env: RuntimeReplica, entityId: string): EntityReplica | undefined =>
  [...env.state.eReplicas.values()]
    .filter(replica => replica.entityId === entityId)
    .sort((left, right) => right.state.height - left.state.height)[0];

/** Seats of the active board that are not on this device. */
export const listInvitableBoardSeats = (env: RuntimeReplica, boardId: string): string[] => {
  const entityId = boardId.trim().toLowerCase();
  const replica = findLocalReplica(env, entityId);
  const active = replica && getObservedBoards(env, replica)[0];
  return (active?.validators ?? []).map(seat => seat.toLowerCase())
    .filter(seat => !env.state.eReplicas.has(`${entityId}:${seat}`));
};

/** The member's side. `seatSignerId` is the board seat whose device receives the invitation. */
export const createBoardInvitation = (env: RuntimeReplica, boardId: string, seatSignerId: string): string => {
  const entityId = boardId.trim().toLowerCase();
  const seat = seatSignerId.trim().toLowerCase();
  const replica = findLocalReplica(env, entityId);
  if (!replica || !env.runtimeSeed) throw refuse('MEMBER_ONLY', 'Only a member of this organization can invite.');
  const { signerId, state: { height, profile } } = replica;
  const observed = getObservedBoards(env, replica);
  const config = observed.at(-1);
  if (!config?.jurisdiction?.chainId) throw refuse('NETWORK_MISSING', 'This organization has no registered network.');
  if (height === 0 && config.validators[0]?.toLowerCase() !== signerId) {
    throw refuse('CREATOR_ONLY', 'Until the board has signed together, only the device that created this organization can invite.');
  }
  if (!listInvitableBoardSeats(env, entityId).includes(seat)) {
    throw refuse('SEAT_UNKNOWN', 'This signer holds no other seat on the active board.');
  }
  const route = resolveBoardSeatRoute(env, seat);
  if (!route) throw refuse('DEVICE_UNKNOWN', 'The other device is not online yet. Open its wallet, then try again.');
  const seed = env.infrastructure?.entityEncryptionSeeds?.get(entityId);
  // A board imported with this wallet's own seed must not give it away.
  if (!seed || seed === canonicalEntitySeed(env.runtimeSeed)) {
    throw refuse('SECRET_NOT_SHAREABLE', 'This organization has no secret of its own to share. Create it again in this wallet.');
  }
  const invitation = {
    stackKey: getCertifiedBoardStackKey(config.jurisdiction),
    entityId,
    name: profile.name,
    boards: observed.map(describeBoard),
    signed: height > 0,
    inviter: signerId,
    seat,
    secret: hexlify(encryptPayload({ entityId, seed: getBytes(seed) }, hexToPubKey(route.runtimeEncPubKey))),
  };
  const signature = signDigest(env, signerId, digestBoardInvitation(invitation, config));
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

const isBoard = (value: unknown): value is Board =>
  hasExactly(value, ['members', 'threshold']) && isWeight(value.threshold) &&
  Array.isArray(value.members) && value.members.length > 0 && value.members.every(isMember);

const parseInvitation = (text: string): BoardInvitation => {
  const invalid = refuse('INVALID', 'Paste or scan a complete XLN device invitation.');
  if (text.length > MAX_CHARS) throw invalid;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw invalid;
  }
  if (
    !hasExactly(value, FIELDS) ||
    !isHex(value.stackKey, 32) || !isHex(value.entityId, 32) || !isHex(value.secret) || !isHex(value.signature, 65) ||
    !isHex(value.inviter, 20) || !isHex(value.seat, 20) || !isBoardName(value.name) ||
    typeof value.signed !== 'boolean' ||
    !Array.isArray(value.boards) || value.boards.length < 1 || value.boards.length > 2 || !value.boards.every(isBoard)
  ) throw invalid;
  const { stackKey, entityId, name, boards, signed, inviter, seat, secret, signature } = value;
  return { stackKey, entityId, name, boards, signed, inviter, seat, secret, signature };
};

/** The invited side: nothing from the invitation is trusted before the chain and the inviter vouch for it. */
export const reviewBoardInvitation = (env: RuntimeReplica, text: string): ReviewedBoardInvitation => {
  const invitation = parseInvitation(text);
  const { stackKey, entityId, name, boards, signed, inviter, seat } = invitation;
  if (!env.runtimeSeed || !env.state.eReplicas.has(`${boardSeatEntityId(seat)}:${seat}`)) {
    throw refuse('OTHER_DEVICE', 'This invitation is for another device.');
  }
  if (env.state.eReplicas.has(`${entityId}:${seat}`)) {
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
  const configs = boards.map(({ members, threshold }): ConsensusConfig => ({
    mode: 'proposer-based',
    threshold: BigInt(threshold),
    validators: members.map(member => member.name),
    shares: Object.fromEntries(members.map(member => [member.name, BigInt(member.weight)])),
    jurisdiction: { ...jurisdiction, registrationBlock: evidence.activationHeight },
  }));
  const [active, config] = [boards[0], configs.at(-1)];
  const chain = getChainBoardHashes(env, entityId, evidence, jurisdiction);
  if (!active || !config || !active.members.some(member => member.name === seat) ||
    configs.some((board, index) => hashBoard(encodeBoard(board, env)).toLowerCase() !== chain[index])) {
    throw refuse('BOARD_MISMATCH', 'This device does not see this board on the network. Wait for the network to sync, then ask for a new invitation.');
  }
  const others = [...new Set(configs.flatMap(({ validators }) => validators))].filter(member => member !== seat);
  if (!others.includes(inviter) || (!signed && inviter !== config.validators[0]) ||
    !verifyAccountSignature(env, inviter, digestBoardInvitation(invitation, config), invitation.signature)) {
    throw refuse('SIGNATURE_INVALID', 'The organizer did not sign this invitation, or the two devices use different network settings.');
  }
  return {
    entityId, name, jurisdiction: jurisdiction.name, members: active.members, threshold: active.threshold, signerId: seat,
    peerEntityIds: others.flatMap(member => boardSeatEntityId(member) ?? []),
    input: {
      runtimeTxs: [importEntity({
        entityId,
        signerId: seat,
        entitySeed: openSecret(env.runtimeSeed, invitation),
        data: { config, isProposer: config.validators[0] === seat, profileName: name, signsFrom: signed ? 1 : 0 },
      })],
      entityInputs: [],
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
