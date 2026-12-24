import { afterEach, beforeEach, expect, test } from 'bun:test';
import { getBytes, hexlify } from 'ethers';
import * as xln from '../../runtime';
import { signDigest } from '../../account/crypto';
import { computeCanonicalEntityConsensusStateHash } from '../../entity/consensus/state-root';
import { encodeBoard, generateNumberedEntityId, hashBoard } from '../../entity/factory';
import { getCertifiedBoardStackKey } from '../../jurisdiction/machine/board-registry';
import { registrationEvidenceKey } from '../../jurisdiction/machine/registration-evidence';
import { requireRuntimeJurisdictionConfigByName } from '../../jurisdiction/machine/jurisdiction-runtime';
import { decryptPayload, deriveEncryptionKeyPair, encryptPayload } from '../../protocol/crypto/p2p-crypto';
import { safeStringify } from '../../protocol/serialization';
import { createBoardInvitation, listInvitableSigners, reviewBoardInvitation } from '../../runtime/registration/entity-creation/board-invitation';
import { deriveInitialBoardSeed } from '../../runtime/registration/entity-creation/crypto';
import { boardNetwork, closeDevices, connect, createDevice, type Device } from '../helpers/consensus/board-devices';

const NAME = 'Tutorial Holdings';
let desktop: Device;
let phone: Device;
let stranger: Device;

const boardConfig = (device: Device, members: readonly Device[], registrationBlock: number) => ({
  mode: 'proposer-based' as const,
  threshold: BigInt(members.length),
  validators: members.map(member => member.signer),
  shares: Object.fromEntries(members.map(member => [member.signer, 1n])),
  jurisdiction: { ...requireRuntimeJurisdictionConfigByName(device.env, boardNetwork.name), registrationBlock },
});

/** Every wallet records what the chain says about a registration it observed. */
const observeRegistration = (device: Device, entityId: string, members: readonly Device[], block = 7): void => {
  const boardHash = hashBoard(encodeBoard(boardConfig(device, members, block), device.env));
  const evidence = (device.env.infrastructure!.certifiedRegistrationEvidence ??= new Map());
  evidence.set(registrationEvidenceKey(getCertifiedBoardStackKey(boardNetwork), entityId), { boardHash, activationHeight: block } as never);
};

const boardSeed = (creator: Device, members: readonly Device[], name = NAME): string =>
  deriveInitialBoardSeed(xln.canonicalEntitySeed(creator.seed), {
    chainId: boardNetwork.chainId, registry: boardNetwork.entityRegistryAddress, name,
    members: members.map(member => ({ name: member.signer, weight: 1 })), threshold: members.length,
  });

const register = async (creator: Device, members: readonly Device[], number: number, entitySeed = boardSeed(creator, members)) => {
  const entityId = generateNumberedEntityId(number);
  observeRegistration(creator, entityId, members);
  await xln.processRuntime(creator.env, []);
  xln.enqueueRuntimeInput(creator.env, {
    runtimeTxs: [xln.importEntity({
      entityId, signerId: creator.signer, entitySeed,
      data: { isProposer: true, config: boardConfig(creator, members, 7), profileName: NAME },
    })],
    entityInputs: [],
  });
  await xln.processRuntime(creator.env, []);
  return entityId;
};

const openPersonalWallet = async (device: Device): Promise<void> => {
  xln.enqueueRuntimeInput(device.env, {
    runtimeTxs: [xln.importEntity({
      entityId: device.personal, signerId: device.signer, entitySeed: device.seed,
      data: { isProposer: true, profileName: 'Personal', config: {
        ...boardConfig(device, [device], 0), jurisdiction: requireRuntimeJurisdictionConfigByName(device.env, boardNetwork.name),
      } },
    })],
    entityInputs: [],
  });
  await xln.processRuntime(device.env, []);
};

const replica = (device: Device, entityId: string) => device.env.state.eReplicas.get(`${entityId}:${device.signer}`)!;
const change = (text: string, patch: Record<string, unknown>): string => safeStringify({ ...JSON.parse(text), ...patch });
const refused = (device: Device, text: string, code: string) =>
  expect(() => reviewBoardInvitation(device.env, text)).toThrow(`BOARD_INVITATION_${code}`);

beforeEach(async () => {
  [desktop, phone, stranger] = ['desktop', 'phone', 'stranger'].map(createDevice) as [Device, Device, Device];
  connect([desktop, phone, stranger]);
  for (const device of [desktop, phone, stranger]) await openPersonalWallet(device);
});
afterEach(closeDevices);

test('the invited device starts from the same genesis and secret, and the invitation shows neither', async () => {
  const company = await register(desktop, [desktop, phone], 42);
  const text = createBoardInvitation(desktop.env, company, phone.signer);
  const secret = boardSeed(desktop, [desktop, phone]);
  expect(text.length).toBeLessThan(1_200);
  for (const leak of [secret, desktop.seed, xln.canonicalEntitySeed(desktop.seed)]) expect(text).not.toContain(leak.replace('0x', ''));

  // The chain must vouch for the board before anything is opened.
  refused(phone, text, 'REGISTRATION_UNSEEN');
  observeRegistration(phone, company, [desktop, phone]);
  const review = reviewBoardInvitation(phone.env, text);
  expect(review).toMatchObject({ entityId: company, name: NAME, threshold: 2, signerId: phone.signer, peerEntityIds: [desktop.personal] });
  xln.enqueueRuntimeInput(phone.env, review.input);
  await xln.processRuntime(phone.env, []);

  const [ours, theirs] = [desktop, phone].map(device => ({ ...replica(device, company).state, timestamp: 0 }));
  expect(computeCanonicalEntityConsensusStateHash(theirs!)).toBe(computeCanonicalEntityConsensusStateHash(ours!));
  expect(phone.env.infrastructure!.entityEncryptionSeeds!.get(company)).toBe(secret);
  refused(phone, text, 'ALREADY_JOINED');
});

test('an invitation opens on the invited device only', async () => {
  const company = await register(desktop, [desktop, phone], 42);
  const text = createBoardInvitation(desktop.env, company, phone.signer);
  observeRegistration(stranger, company, [desktop, phone]);
  refused(stranger, text, 'OTHER_DEVICE');
  const { secret } = JSON.parse(text);
  expect(() => decryptPayload(getBytes(secret), deriveEncryptionKeyPair(stranger.seed).privateKey)).toThrow();
});

test('the invited device refuses everything the organizer did not sign', async () => {
  const company = await register(desktop, [desktop, phone], 42);
  const text = createBoardInvitation(desktop.env, company, phone.signer);
  observeRegistration(phone, company, [desktop, phone]);
  const seed = new Uint8Array(64).fill(9);
  const ownBox = hexlify(encryptPayload({ entityId: company, seed }, deriveEncryptionKeyPair(phone.seed).publicKey));
  refused(phone, change(text, { name: 'Another company' }), 'SIGNATURE_INVALID');
  refused(phone, change(text, { secret: ownBox }), 'SIGNATURE_INVALID');
  refused(phone, change(text, { signature: signDigest(stranger.env, stranger.signer, `0x${'77'.repeat(32)}`) }), 'SIGNATURE_INVALID');
  refused(phone, change(text, { signed: true }), 'SIGNATURE_INVALID');
  const [board] = JSON.parse(text).boards;
  refused(phone, change(text, { boards: [{ ...board, threshold: 1 }] }), 'BOARD_MISMATCH');
  refused(phone, change(text, { boards: [{ ...board, members: [{ name: stranger.signer, weight: 1 }, { name: phone.signer, weight: 1 }] }] }), 'BOARD_MISMATCH');
  refused(phone, change(text, { boards: [board, board] }), 'BOARD_MISMATCH');
  refused(phone, change(text, { stackKey: `0x${'ab'.repeat(32)}` }), 'NETWORK_UNKNOWN');
  for (const broken of ['', 'null', '[]', '{', change(text, { extra: 1 }), change(text, { seat: 0 }), change(text, { inviter: 9 }), change(text, { boards: [] }),
    change(text, { boards: [{ threshold: 1 }] }), change(text, { signed: 1 }),
    change(text, { name: 'evil‮eman' }), change(text, { secret: '0x' }), `${text}${' '.repeat(9_000)}`]) refused(phone, broken, 'INVALID');
  // The same registration block is part of the genesis both devices must share.
  observeRegistration(phone, company, [desktop, phone], 8);
  refused(phone, text, 'SIGNATURE_INVALID');
});

test('a member of two boards never accepts the secret of one under the name of the other', async () => {
  const company = await register(desktop, [desktop, phone], 42);
  const stolen = JSON.parse(createBoardInvitation(desktop.env, company, phone.signer));
  const other = await register(stranger, [stranger, phone], 43);
  const own = createBoardInvitation(stranger.env, other, phone.signer);
  observeRegistration(phone, other, [stranger, phone]);
  expect(reviewBoardInvitation(phone.env, own).entityId).toBe(other);
  refused(phone, change(own, { secret: stolen.secret }), 'SIGNATURE_INVALID');
  // Even the rightful organizer of the other board cannot reseal a box it cannot open.
  const { digestBoardInvitation } = await import('../../runtime/registration/entity-creation/board-invitation');
  const forged = { ...JSON.parse(own), secret: stolen.secret };
  forged.signature = signDigest(stranger.env, stranger.signer, digestBoardInvitation(forged, boardConfig(stranger, [stranger, phone], 7)));
  refused(phone, safeStringify(forged), 'SECRET_INVALID');
});

test('no member hands over a personal seed, or anything to an unknown device', async () => {
  const personalSeed = await register(desktop, [desktop, phone], 42, xln.canonicalEntitySeed(desktop.seed));
  expect(() => createBoardInvitation(desktop.env, personalSeed, phone.signer)).toThrow('BOARD_INVITATION_SECRET_NOT_SHAREABLE');
  const company = await register(desktop, [desktop, phone], 43);
  expect(() => createBoardInvitation(phone.env, company, desktop.signer)).toThrow('BOARD_INVITATION_MEMBER_ONLY');
  expect(() => createBoardInvitation(desktop.env, company, desktop.signer)).toThrow('BOARD_INVITATION_SEAT_UNKNOWN');
  expect(() => createBoardInvitation(desktop.env, company, stranger.signer)).toThrow('BOARD_INVITATION_SEAT_UNKNOWN');
  // The secret is sealed only to a Runtime that this very signer named.
  const routes = desktop.env.infrastructure!.verifiedProfileRoutes!;
  routes.set(phone.personal, { ...routes.get(phone.personal)!, runtimeSignerId: stranger.signer });
  expect(() => createBoardInvitation(desktop.env, company, phone.signer)).toThrow('BOARD_INVITATION_DEVICE_UNKNOWN');
  routes.delete(phone.personal);
  expect(() => createBoardInvitation(desktop.env, company, phone.signer)).toThrow('BOARD_INVITATION_DEVICE_UNKNOWN');
});

test('after the first frame any member may invite, before it only the creator', async () => {
  const board = [desktop, phone, stranger];
  const company = await register(desktop, board, 42);
  observeRegistration(phone, company, board);
  xln.enqueueRuntimeInput(phone.env, reviewBoardInvitation(phone.env, createBoardInvitation(desktop.env, company, phone.signer)).input);
  await xln.processRuntime(phone.env, []);
  expect(() => createBoardInvitation(phone.env, company, stranger.signer)).toThrow('BOARD_INVITATION_CREATOR_ONLY');
  replica(phone, company).state.height = 1;
  const text = createBoardInvitation(phone.env, company, stranger.signer);
  observeRegistration(stranger, company, board);
  const review = reviewBoardInvitation(stranger.env, text);
  expect(review.peerEntityIds).toEqual([desktop.personal, phone.personal]);
  xln.enqueueRuntimeInput(stranger.env, review.input);
  await xln.processRuntime(stranger.env, []);
  // The device does not have the full state yet, so it signs nothing.
  expect(replica(stranger, company).memberSync).toMatchObject({ signsFrom: 1 });
});

test('an observer joins with an invitation of a member, and only while the board names him', async () => {
  const company = await register(desktop, [desktop], 42);
  const { state } = replica(desktop, company);
  const invite = () => createBoardInvitation(desktop.env, company, phone.signer);
  expect(invite).toThrow('BOARD_INVITATION_SEAT_UNKNOWN');
  state.height = 1;
  state.observers = [phone.signer];
  expect(listInvitableSigners(desktop.env, company)).toEqual([phone.signer]);
  const text = invite();
  observeRegistration(phone, company, [desktop]);
  // Before the first frame nothing can name an observer.
  refused(phone, change(text, { signed: false }), 'BOARD_MISMATCH');
  const review = reviewBoardInvitation(phone.env, text);
  expect(review).toMatchObject({ joinsAsObserver: true, signerId: phone.signer, members: [{ name: desktop.signer, weight: 1 }] });
  xln.enqueueRuntimeInput(phone.env, review.input);
  await xln.processRuntime(phone.env, []);
  expect(replica(phone, company).memberSync).toMatchObject({ signsFrom: 1 });
  expect(listInvitableSigners(phone.env, company)).toEqual([]);
  expect(() => createBoardInvitation(phone.env, company, stranger.signer)).toThrow('BOARD_INVITATION_MEMBER_ONLY');

  delete state.observers;
  expect(listInvitableSigners(desktop.env, company)).toEqual([]);
  expect(invite).toThrow('BOARD_INVITATION_SEAT_UNKNOWN');
});

test('only a seat of the board can invite', async () => {
  const company = await register(desktop, [desktop, phone], 42);
  replica(desktop, company).state.height = 1;
  const { digestBoardInvitation } = await import('../../runtime/registration/entity-creation/board-invitation');
  const forged = { ...JSON.parse(createBoardInvitation(desktop.env, company, phone.signer)), inviter: stranger.signer };
  forged.signature = signDigest(stranger.env, stranger.signer, digestBoardInvitation(forged, boardConfig(stranger, [desktop, phone], 7)));
  observeRegistration(phone, company, [desktop, phone]);
  refused(phone, safeStringify(forged), 'SIGNATURE_INVALID');
});

test('no height that an inviter claims holds the new seat', async () => {
  const company = await register(desktop, [desktop, phone], 42);
  replica(desktop, company).state.height = Number.MAX_SAFE_INTEGER;
  observeRegistration(phone, company, [desktop, phone]);
  xln.enqueueRuntimeInput(phone.env, reviewBoardInvitation(phone.env, createBoardInvitation(desktop.env, company, phone.signer)).input);
  await xln.processRuntime(phone.env, []);
  // The company has signed frames, so the seat waits for one, whatever its height is.
  expect(replica(phone, company).memberSync).toMatchObject({ signsFrom: 1 });
});
