import { signAccountFrame, verifyAccountSignature } from '../../../account/crypto';
import { LIMITS } from '../../../config/constants';
import { requireBoundaryInteger, requireExactBoundaryKeys } from '../../../protocol/boundary-validation';
import {
  FinancialDataCorruptionError,
  rejectUndefinedValues,
  rejectUnexpectedKeys,
  validateMapInstance,
  validateObject,
  validateString,
} from '../../../protocol/boundary/validation-primitives';
import { keccakBytesHash } from '../../../protocol/crypto/keccak-text';
import { compareStableText } from '../../../protocol/serialization';
import { encodeCanonicalConsensusBytes } from '../../../protocol/serialization/binary-codec';
import { encodeBoard, hashBoard } from '../../factory';
import type { EntityRuntimeContext } from '../../runtime-context';
import type { EntityBftMessage, EntityBftPhase, EntityBftQC, EntityBftVote, EntityBftVoteBody, EntityBftVotedViews, BoardConsensusBounds, ConsensusConfig, EntityFrame, EntityState } from '../../types';
import { calculateQuorumPower, isSingleSignerBoard } from '../config-validation';
import { validateNonNegativeInteger, validateStringFields } from '../field-validation';
import { normalizeEntityRef } from '../../../support/boundary-guards';

/** Exact BFT safety (`2t > W + f`) and crash liveness (`W - t`) bounds for a weighted board. */
export const computeBoardConsensusBounds = (config: ConsensusConfig): BoardConsensusBounds => {
  const totalWeight = config.validators.reduce((sum, rawId) => {
    const share = Object.entries(config.shares).find(
      ([signerId]) => normalizeEntityRef(signerId) === normalizeEntityRef(rawId),
    )?.[1] ?? 0n;
    return sum + share;
  }, 0n);
  const threshold = config.threshold;
  const byzantineRaw = 2n * threshold - totalWeight - 1n;
  const byzantineTolerance = byzantineRaw > 0n ? byzantineRaw : 0n;
  const crashRaw = totalWeight - threshold;
  const crashTolerance = crashRaw > 0n ? crashRaw : 0n;
  if (isSingleSignerBoard(config)) {
    return { totalWeight, threshold, byzantineTolerance: 0n, crashTolerance: 0n, mode: 'single-signer' };
  }
  const mode = totalWeight <= 0n || threshold <= 0n || threshold > totalWeight
    ? 'unsafe'
    : byzantineTolerance > 0n
      ? (crashTolerance > 0n ? 'bft' : 'equivocation-safe-no-crash')
      : (threshold * 2n > totalWeight ? 'cft-only' : 'unsafe');
  return { totalWeight, threshold, byzantineTolerance, crashTolerance, mode };
};

export const computeAuthorityBoardHash = (
  env: Pick<EntityRuntimeContext, 'runtimeSeed'> | undefined,
  config: ConsensusConfig,
): string => hashBoard(encodeBoard(config, env)).toLowerCase();

export const buildEntityBftVoteBody = (
  phase: EntityBftPhase,
  entityId: string,
  boardHash: string,
  parentFrameHash: string,
  height: number,
  view: number,
  frameHash: string,
): EntityBftVoteBody => ({
  phase,
  entityId: normalizeEntityRef(entityId),
  boardHash: normalizeEntityRef(boardHash),
  parentFrameHash: String(parentFrameHash),
  height,
  view,
  frameHash: normalizeEntityRef(frameHash),
});

/** A relayed frame keeps its bytes, and counts for the view and the leader that relay it. */
export const effectiveProposalView = (frame: EntityFrame): number =>
  frame.leader.relayCertificate?.preparedFrameHash === frame.hash
    ? frame.leader.relayCertificate.toView
    : frame.leader.view;

export const effectiveProposalPrepareSigner = (frame: EntityFrame): string =>
  normalizeEntityRef(
    frame.leader.relayCertificate?.preparedFrameHash === frame.hash
      ? frame.leader.relayCertificate.nextLeaderId
      : frame.leader.proposerSignerId,
  );

/** What a seat signs when it votes for this frame in one view. */
export const buildFrameVoteBody = (
  phase: EntityBftPhase,
  entityId: string,
  boardHash: string,
  frame: Pick<EntityFrame, 'parentFrameHash' | 'height' | 'hash'>,
  view: number,
): EntityBftVoteBody =>
  buildEntityBftVoteBody(phase, entityId, boardHash, frame.parentFrameHash, frame.height, view, frame.hash);

const canonicalBftVoteFields = (body: EntityBftVoteBody): EntityBftVoteBody =>
  buildEntityBftVoteBody(
    body.phase,
    body.entityId,
    body.boardHash,
    body.parentFrameHash,
    body.height,
    body.view,
    body.frameHash,
  );

export const hashEntityBftVoteBody = (body: EntityBftVoteBody): string =>
  keccakBytesHash(encodeCanonicalConsensusBytes({
    domain: 'xln.entity.bft-vote.v1',
    ...canonicalBftVoteFields(body),
  }));

export const sameBftVoteBody = (left: EntityBftVoteBody, right: EntityBftVoteBody): boolean =>
  left.phase === right.phase &&
  left.height === right.height &&
  left.view === right.view &&
  normalizeEntityRef(left.entityId) === normalizeEntityRef(right.entityId) &&
  normalizeEntityRef(left.boardHash) === normalizeEntityRef(right.boardHash) &&
  left.parentFrameHash === right.parentFrameHash &&
  normalizeEntityRef(left.frameHash) === normalizeEntityRef(right.frameHash);

export const signEntityBftVote = async (
  env: EntityRuntimeContext,
  signerId: string,
  body: EntityBftVoteBody,
): Promise<EntityBftVote> => {
  const canonical = canonicalBftVoteFields(body);
  const digest = hashEntityBftVoteBody(canonical);
  return {
    ...canonical,
    voterId: normalizeEntityRef(signerId),
    signature: await signAccountFrame(env, signerId, digest),
  };
};

export const verifyEntityBftVote = (
  env: EntityRuntimeContext,
  config: ConsensusConfig,
  expectedBoardHash: string,
  vote: EntityBftVote,
  expectedParentFrameHash?: string,
): boolean => {
  if (normalizeEntityRef(vote.boardHash) !== normalizeEntityRef(expectedBoardHash)) return false;
  if (expectedParentFrameHash !== undefined && vote.parentFrameHash !== expectedParentFrameHash) return false;
  const voterId = normalizeEntityRef(vote.voterId);
  if (!config.validators.some(validator => normalizeEntityRef(validator) === voterId)) return false;
  if (!vote.signature) return false;
  return verifyAccountSignature(env, voterId, hashEntityBftVoteBody(vote), vote.signature);
};

export const verifyEntityBftQC = (
  env: EntityRuntimeContext,
  config: ConsensusConfig,
  expectedBoardHash: string,
  qc: EntityBftQC,
  expectedPhase?: EntityBftPhase,
): boolean => {
  if (expectedPhase && qc.phase !== expectedPhase) return false;
  if (normalizeEntityRef(qc.boardHash) !== normalizeEntityRef(expectedBoardHash)) return false;
  if (!(qc.votes instanceof Map) || qc.votes.size === 0) return false;
  try {
    if (calculateQuorumPower(config, [...qc.votes.keys()]) < config.threshold) return false;
  } catch {
    return false; // A signer without a seat, or one that is counted twice.
  }
  const digest = hashEntityBftVoteBody(qc);
  return [...qc.votes].every(([signerId, signature]) =>
    !!signature && verifyAccountSignature(env, normalizeEntityRef(signerId), digest, signature));
};

/**
 * Did a quorum of this board vote to commit exactly this frame? Prepare votes do not decide a frame, and no other
 * signature in it names its height, so a frame of a board with several seats proves nothing without this certificate.
 */
export const hasValidCommitQC = (
  env: EntityRuntimeContext,
  board: ConsensusConfig,
  entityId: string,
  { commitQC, hash, height, parentFrameHash }: EntityFrame,
): boolean => commitQC !== undefined &&
  normalizeEntityRef(commitQC.entityId) === normalizeEntityRef(entityId) &&
  commitQC.parentFrameHash === parentFrameHash &&
  commitQC.height === height &&
  normalizeEntityRef(commitQC.frameHash) === normalizeEntityRef(hash) &&
  verifyEntityBftQC(env, board, computeAuthorityBoardHash(env, board), commitQC, 'commit');

export const buildEntityBftQC = (
  body: EntityBftVoteBody,
  votes: ReadonlyMap<string, string>,
): EntityBftQC => {
  const canonicalEntries = Array.from(votes.entries())
    .map(([signerId, signature]) => [normalizeEntityRef(signerId), signature] as const)
    .sort(([left], [right]) => compareStableText(left, right));
  return {
    ...canonicalBftVoteFields(body),
    votes: new Map(canonicalEntries),
  };
};

const validateBftBodyShape = (value: unknown, context: string): Record<string, unknown> => {
  const body = validateObject(value, context);
  const phase = validateString(body['phase'], `${context}.phase`);
  if (phase !== 'prepare' && phase !== 'commit') {
    throw new FinancialDataCorruptionError(`${context}.phase must be prepare or commit`);
  }
  validateStringFields(body, ['entityId', 'boardHash', 'parentFrameHash', 'frameHash'], context);
  for (const field of ['height', 'view'] as const) {
    validateNonNegativeInteger(body[field], `${context}.${field}`);
  }
  return body;
};

const validateEntityBftVoteShape = (value: unknown, context: string): void => {
  const vote = validateBftBodyShape(value, context);
  rejectUnexpectedKeys(
    vote,
    ['phase', 'entityId', 'boardHash', 'parentFrameHash', 'height', 'view', 'frameHash', 'voterId', 'signature'],
    context,
  );
  rejectUndefinedValues(vote, context);
  validateString(vote['voterId'], `${context}.voterId`);
  validateString(vote['signature'], `${context}.signature`);
};

export const validateEntityBftQCShape = (
  value: unknown,
  context: string,
  expectedPhase?: EntityBftPhase,
): void => {
  const qc = validateBftBodyShape(value, context);
  rejectUnexpectedKeys(
    qc,
    ['phase', 'entityId', 'boardHash', 'parentFrameHash', 'height', 'view', 'frameHash', 'votes'],
    context,
  );
  rejectUndefinedValues(qc, context);
  if (expectedPhase && qc['phase'] !== expectedPhase) {
    throw new FinancialDataCorruptionError(`${context}.phase must be ${expectedPhase}`);
  }
  const votes = validateMapInstance(qc['votes'], `${context}.votes`);
  if (votes.size === 0 || votes.size > LIMITS.MAX_VALIDATORS) {
    throw new FinancialDataCorruptionError(`${context}.votes size out of range`);
  }
  for (const [signerId, sig] of votes) {
    validateString(signerId, `${context}.votes.key`);
    validateString(sig, `${context}.votes.value`);
  }
};

/** Everything but the frame of an answer, which the caller checks like any other frame. */
export const validateEntityBftMessageShape = (value: unknown, context: string): Record<string, unknown> => {
  const msg = validateObject(value, context);
  rejectUndefinedValues(msg, context);
  const kind = validateString(msg['kind'], `${context}.kind`);
  if (kind === 'vote') {
    requireExactBoundaryKeys(msg, ['kind', 'vote'], [], `${context}_FIELDS`);
    validateEntityBftVoteShape(msg['vote'], `${context}.vote`);
    return msg;
  }
  if (kind === 'qc') {
    requireExactBoundaryKeys(msg, ['kind', 'qc'], [], `${context}_FIELDS`);
    validateEntityBftQCShape(msg['qc'], `${context}.qc`);
    return msg;
  }
  if (kind === 'sync') {
    validateString(msg['signerId'], `${context}.signerId`);
    if (msg['ask'] === true || msg['ask'] === 'again') requireExactBoundaryKeys(msg, ['kind', 'signerId', 'ask'], [], `${context}_FIELDS`);
    else {
      requireExactBoundaryKeys(msg, ['kind', 'signerId', 'height', 'frameHash', 'askedAt'], [], `${context}_FIELDS`);
      requireBoundaryInteger(msg['height'], `${context}_HEIGHT`);
      validateString(msg['frameHash'], `${context}.frameHash`);
      requireBoundaryInteger(msg['askedAt'], `${context}_ASKED_AT`);
    }
    return msg;
  }
  if (kind === 'synced') {
    requireExactBoundaryKeys(
      msg, ['kind', 'signerId', 'height', 'askedAt', 'watchedTo'], ['sameFrame', 'frame', 'fullState'], `${context}_FIELDS`,
    );
    validateString(msg['signerId'], `${context}.signerId`);
    requireBoundaryInteger(msg['height'], `${context}_HEIGHT`);
    requireBoundaryInteger(msg['askedAt'], `${context}_ASKED_AT`);
    requireBoundaryInteger(msg['watchedTo'], `${context}_WATCHED_TO`);
    if (msg['sameFrame'] !== undefined && msg['sameFrame'] !== true) {
      throw new FinancialDataCorruptionError(`${context}.sameFrame must be true or absent`);
    }
    if (msg['fullState'] === undefined) return msg;
    const fullState = validateObject(msg['fullState'], `${context}.fullState`);
    rejectUndefinedValues(fullState, `${context}.fullState`);
    requireExactBoundaryKeys(fullState, ['snapshot', 'hankos'], ['accountEnvelopesSignature'], `${context}_FULL_STATE_FIELDS`);
    if (msg['frame'] === undefined || !(fullState['snapshot'] instanceof Uint8Array)) {
      throw new FinancialDataCorruptionError(`${context}.fullState must have a snapshot and come with its frame`);
    }
    for (const [hash, hanko] of validateMapInstance(fullState['hankos'], `${context}.fullState.hankos`)) {
      validateString(hash, `${context}.fullState.hankos.key`);
      validateString(hanko, `${context}.fullState.hankos.value`);
    }
    if (fullState['accountEnvelopesSignature'] !== undefined) {
      validateString(fullState['accountEnvelopesSignature'], `${context}.fullState.accountEnvelopesSignature`);
    }
    return msg;
  }
  throw new FinancialDataCorruptionError(`${context}.kind must be vote, qc, sync or synced`);
};

export const cloneEntityBftVote = (vote: EntityBftVote): EntityBftVote => ({
  phase: vote.phase,
  entityId: vote.entityId,
  boardHash: vote.boardHash,
  parentFrameHash: vote.parentFrameHash,
  height: vote.height,
  view: vote.view,
  frameHash: vote.frameHash,
  voterId: vote.voterId,
  signature: vote.signature,
});

export const cloneEntityBftQC = (qc: EntityBftQC): EntityBftQC => ({
  phase: qc.phase,
  entityId: qc.entityId,
  boardHash: qc.boardHash,
  parentFrameHash: qc.parentFrameHash,
  height: qc.height,
  view: qc.view,
  frameHash: qc.frameHash,
  votes: new Map(qc.votes),
});

/** A lock belongs to its height, whatever board certifies it: a seat that forgot it could vote for a second frame. */
export const projectCommittedLockedQC = (
  lockedQC: EntityBftQC | undefined,
  state: Pick<EntityState, 'height'>,
): EntityBftQC | undefined =>
  lockedQC && lockedQC.height > state.height ? cloneEntityBftQC(lockedQC) : undefined;

export const cloneEntityBftMessage = (message: EntityBftMessage): EntityBftMessage => {
  if (message.kind === 'vote') return { kind: 'vote', vote: cloneEntityBftVote(message.vote) };
  if (message.kind === 'qc') return { kind: 'qc', qc: cloneEntityBftQC(message.qc) };
  // Nothing changes a certified frame or a packed state, so an answer shares both.
  return { ...message };
};

export const cloneEntityBftVotedViews = (voted: EntityBftVotedViews): EntityBftVotedViews => ({
  height: voted.height,
  prepare: new Map(voted.prepare),
  commit: new Map(voted.commit),
  ...(voted.incomplete ? { incomplete: voted.incomplete } : {}),
});
