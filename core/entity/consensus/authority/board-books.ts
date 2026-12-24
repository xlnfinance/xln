/**
 * Books of a board: the whole Entity right after its last certified frame, handed to a seat that is too far behind
 * to replay frames. The giving member is not trusted. Everything it sends is either under the hashes that a quorum
 * of the certifying board signed, or proves itself, or is not taken.
 *
 * One part of the frame stays as the member sent it: the view-change certificate in `leader`, which can be checked
 * only against the state before the frame. It has no effect here, and any seat that receives it checks it.
 */
import type { AccountReplica } from '../../../types/account';
import type { HankoString } from '../../../types/hanko';
import type { CertifiedBoardNodeStore } from '../../../types/entity-board-registry';
import type { EntityRuntimeContext } from '../../runtime-context';
import type {
  CertifiedEntityFrameLink,
  ConsensusConfig,
  EntityBooks,
  EntityFrame,
  EntityReplica,
  EntityState,
} from '../../types';
import { signAccountFrame, verifyAccountSignature } from '../../../account/crypto';
import { isValidPeerHankoForHashSync } from '../../../hanko/signing';
import {
  cacheCertifiedBoardNodes,
  collectReachableCertifiedBoardNodes,
  getCertifiedBoardNodeStore,
} from '../../../jurisdiction/machine/board-registry';
import { getValidatorJContiguousThroughHeight } from '../../../jurisdiction/machine/local-history';
import { computeEntityProfileHash } from '../../profile/profile-descriptor';
import { calculateQuorumPower, isSingleSignerBoard } from '../config-validation';
import { recomputeEntityFrameHash } from '../frame';
import { buildCertifiedEntityFrameLink } from '../frame/lineage';
import { requireCertifiedEntityFrameAfterQuorum } from '../frame/phase-views';
import { pruneHankoWitnessToReachableState, type HankoWitnessEntry } from '../input/hanko-witness';
import { computeAuthorityBoardHash, hasValidCommitQC } from '../leader/bft-votes';
import { normalizePrecommitBundles, verifyHashPrecommitSignatures } from '../leader/certificates';
import { buildEntityFrameAuthority } from '../state-root';
import { assertUncoveredAccountParts, computeAccountEnvelopesHash, withoutUncoveredBodies } from './account-envelopes';

/** The wallet backup codec. Runtime passes it in, because an Entity cannot reach storage. */
export type EntityBooksCodec = Readonly<{
  encode(
    state: EntityState,
    accounts: Iterable<readonly [string, AccountReplica]>,
    boardNodes: CertifiedBoardNodeStore,
  ): Uint8Array;
  decode(snapshot: Uint8Array): { state: EntityState; boardNodes: CertifiedBoardNodeStore };
}>;

const refuse = (reason: string): never => {
  throw new Error(`BOARD_BOOKS_${reason}`);
};

const boardRoots = (state: EntityState): string[] =>
  state.certifiedBoardState ? [state.certifiedBoardState.boardRegistryRoot] : [];

/** The only own Hankos outside the Accounts that anything still reads, by the committed state. */
const reachableHankoTypes = (state: EntityState): Map<string, HankoWitnessEntry['type']> => {
  const batchHash = state.jBatchState?.sentBatch?.batchHash;
  const actionHash = state.entityRegistryActionState?.pending?.actionHash;
  return new Map<string, HankoWitnessEntry['type']>([
    ...(batchHash ? [[batchHash, 'jBatch'] as const] : []),
    ...(actionHash ? [[actionHash, 'entityRegistryAction'] as const] : []),
    [computeEntityProfileHash(state), 'profile'],
  ]);
};

/** Several seats may ask, and ask again, about one frame. Its books never change, so they are encoded once. */
const packedBooks = new WeakMap<CertifiedEntityFrameLink, EntityBooks>();

/** Null when this seat cannot prove the books: it is not the one seat that certified them. */
export const packBoardBooks = async (
  env: EntityRuntimeContext,
  codec: EntityBooksCodec,
  replica: EntityReplica,
  link: CertifiedEntityFrameLink,
): Promise<EntityBooks | null> => {
  const packed = packedBooks.get(link);
  if (packed) return packed;
  const { state, signerId } = replica;
  const oneSeat = isSingleSignerBoard(state.config);
  if (oneSeat && state.config.validators[0]?.toLowerCase() !== signerId.toLowerCase()) return null;
  const hankos = new Map<string, HankoString>();
  for (const hash of reachableHankoTypes(state).keys()) {
    const witness = replica.hankoWitness?.get(hash);
    if (witness) hankos.set(hash, witness.hanko);
  }
  const books: EntityBooks = {
    snapshot: codec.encode(
      state,
      [...state.accounts].map(([accountId, account]) => [accountId, withoutUncoveredBodies(account)] as const),
      collectReachableCertifiedBoardNodes(getCertifiedBoardNodeStore(env), boardRoots(state)),
    ),
    hankos,
    ...(oneSeat
      ? { accountEnvelopesSignature: await signAccountFrame(env, signerId, computeAccountEnvelopesHash(state, link.frame.hash)) }
      : {}),
  };
  packedBooks.set(link, books);
  return books;
};

/** The observed board that certified this frame, or null when none of them did. */
export const getCertifyingBoard = (
  env: EntityRuntimeContext,
  entityId: string,
  boards: readonly ConsensusConfig[],
  frame: EntityFrame,
): ConsensusConfig | null => boards.find(board => {
  const { collectedSigs, hashesToSign } = frame;
  if (!collectedSigs || hashesToSign[0]?.type !== 'entityFrame' || hashesToSign[0].hash !== frame.hash) return false;
  let signatures: Map<string, string[]>;
  try {
    // The one signature of a one-seat board names the height only through the hash of the frame.
    if (isSingleSignerBoard(board) && recomputeEntityFrameHash(entityId, frame) !== frame.hash) return false;
    signatures = normalizePrecommitBundles(board, collectedSigs, 'BOARD_BOOKS');
  } catch {
    return false; // Not a frame that can be hashed, or a signer that is not on this board.
  }
  return calculateQuorumPower(board, [...signatures.keys()]) >= board.threshold &&
    [...signatures].every(([signerId, bundle]) =>
      verifyHashPrecommitSignatures(env, signerId, hashesToSign, bundle, 'BOARD_BOOKS')) &&
    (isSingleSignerBoard(board) || hasValidCommitQC(env, board, entityId, frame));
}) ?? null;

/** The committed names of a jurisdiction are its contracts. Its label and RPC address are each device's own. */
const withOwnJurisdictionNames = (state: EntityState, own: ConsensusConfig): ConsensusConfig => {
  const { config } = buildEntityFrameAuthority(state);
  if (!config.jurisdiction && !own.jurisdiction) return config;
  if (!config.jurisdiction || !own.jurisdiction) return refuse('OTHER_JURISDICTION');
  const { name, address, depositoryAddress, entityRegistryAddress } = own.jurisdiction;
  return { ...config, jurisdiction: { ...config.jurisdiction, name, address, depositoryAddress, entityRegistryAddress } };
};

const assertEnvelopesSigned = (
  env: EntityRuntimeContext,
  state: EntityState,
  board: ConsensusConfig,
  frame: EntityFrame,
  signature: string | undefined,
): void => {
  const expected = computeAccountEnvelopesHash(state, frame.hash);
  const signer = board.validators[0];
  const signed = isSingleSignerBoard(board)
    ? Boolean(signer && signature && verifyAccountSignature(env, signer, expected, signature))
    : frame.hashesToSign.some(({ type, hash }) => type === 'accountEnvelopes' && hash === expected);
  if (!signed) refuse('ACCOUNT_ENVELOPES_MISMATCH');
};

export type OpenedBooks =
  | { kind: 'opened'; state: EntityState; link: CertifiedEntityFrameLink; hankoWitness: Map<string, HankoWitnessEntry> }
  /** The books are good as far as this seat can tell, but its own watcher has not read that far. */
  | { kind: 'watcher-behind' };

/** Verify the books of `frame`, which `board` certified. Throws on anything that this seat must not take. */
export const openBoardBooks = (
  env: EntityRuntimeContext,
  codec: EntityBooksCodec,
  replica: EntityReplica,
  board: ConsensusConfig,
  frame: EntityFrame,
  books: EntityBooks,
): OpenedBooks => {
  const { entityId } = replica;
  requireCertifiedEntityFrameAfterQuorum(frame);
  const { state, boardNodes } = codec.decode(books.snapshot);
  state.config = withOwnJurisdictionNames(state, replica.state.config);
  // Recomputes the state root, the authority, the frame hash and the parent link from the decoded state alone.
  const link = buildCertifiedEntityFrameLink(entityId, frame, state);
  if (computeAuthorityBoardHash(env, state.config) !== computeAuthorityBoardHash(env, board)) refuse('OTHER_BOARD');
  if (state.entityEncryptionPublicKey !== replica.state.entityEncryptionPublicKey) refuse('OTHER_SECRET');
  assertEnvelopesSigned(env, state, board, frame, books.accountEnvelopesSignature);

  const { jHistory, state: { lastFinalizedJHeight: ownFinalized } } = replica;
  const finalized = state.lastFinalizedJHeight;
  if (finalized < ownFinalized) refuse('CHAIN_HEIGHT_LOWERED');
  if (finalized > ownFinalized) {
    if (!jHistory || getValidatorJContiguousThroughHeight(replica.state, jHistory) < finalized) {
      return { kind: 'watcher-behind' };
    }
    // The watcher keeps no hash of a quiet block inside a page. The board that it shows still signed that history.
    const ownTip = jHistory.blockHashes.get(finalized);
    if (ownTip !== undefined && ownTip !== state.jHistoryFinality?.tipBlockHash) refuse('OTHER_CHAIN');
  }

  // Immutable nodes under their own hashes: keeping the ones that the certified root reaches changes no state.
  cacheCertifiedBoardNodes(env, collectReachableCertifiedBoardNodes(boardNodes, boardRoots(state)));
  const [frameHanko] = frame.hankos ?? [];
  if (!frameHanko || !isValidPeerHankoForHashSync(frameHanko, frame.hash, entityId, env, state)) refuse('FRAME_HANKO_INVALID');
  assertUncoveredAccountParts(env, state);
  const types = reachableHankoTypes(state);
  const hankoWitness = new Map([...books.hankos].map(([hash, hanko]): [string, HankoWitnessEntry] => {
    const type = types.get(hash);
    if (!type || !isValidPeerHankoForHashSync(hanko, hash, entityId, env, state)) return refuse(`HANKO_INVALID:${hash}`);
    return [hash, { hanko, type, entityHeight: state.height, createdAt: env.state.timestamp }];
  }));
  pruneHankoWitnessToReachableState(state, hankoWitness);
  return { kind: 'opened', state, link, hankoWitness };
};
