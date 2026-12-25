import { TypedDataEncoder } from 'ethers';
import { prefixAnchors, signedJAnchors } from './j-prefix-anchors';
import {
  canonicalConsensusValuesEqual,
  encodeCanonicalConsensusBytes,
} from '../../../protocol/serialization/binary-codec';
import { keccakBytesHash } from '../../../protocol/crypto/keccak-text';

import { signAccountFrame, verifyAccountSignature } from '../../../account/crypto';
import { xlnDepositoryTypedDataDomain, type DepositoryHankoDomain } from '../../../hanko/onchain-domain';

import { compareStableText } from '../../../protocol/serialization';
import { retryFailure } from '../../../protocol/errors/failure-taxonomy';
import type { ConsensusConfig, EntityReplica, EntityState } from '../../../entity/types';
import type { EntityRuntimeContext } from '../../../entity/runtime-context';
import type { EntityTx } from '../../../types/entity-tx';
import type { JPrefixAttestation, JPrefixCertificate, JPrefixClaim, JPrefixRound, JurisdictionEventBlock, ValidatorJHistory } from '../../../types/jurisdiction-events';
import { getJEventJurisdictionRef } from '../event-observation';
import { computeJEventRangeDigest, canonicalJEventRangeHash, foldJHistoryRoot } from '../history-consensus';
import { normalizeStrictJEventBlock } from '../j-event-range-validation';
import { parseJurisdictionStackIdentity } from '../jurisdiction-stack';
import {
  buildUnsignedJEventRangeAtHeight,
  finalizedJHistoryRoot,
  getValidatorJContiguousThroughHeight,
  reconcileJEventRangeWithFinalizedState,
} from '../local-history';
import { getJRangeClaimsProposableBudgetError, type JRangeBody } from '../range-budget';

const J_PREFIX_ATTESTATION_DOMAIN = 'xln:j-prefix-attestation:v1';

const normalizeText = (value: unknown): string =>
  String(value ?? '')
    .trim()
    .toLowerCase();

const normalizeHeight = (value: unknown, label: string): number => {
  const height = Number(value);
  if (!Number.isSafeInteger(height) || height < 0) throw new Error(`J_PREFIX_${label}_INVALID:${String(value)}`);
  return height;
};

const normalizeHash = (value: unknown, label: string): string => {
  const hash = normalizeText(value);
  if (!/^0x[0-9a-f]{64}$/.test(hash)) throw new Error(`J_PREFIX_${label}_INVALID:${String(value)}`);
  return hash;
};

const normalizeClaimEnvelope = (expectedJurisdictionRef: string, raw: JPrefixClaim): JPrefixClaim => {
  const jurisdictionRef = normalizeText(raw.jurisdictionRef);
  if (jurisdictionRef !== expectedJurisdictionRef) {
    throw new Error(`J_PREFIX_JURISDICTION_MISMATCH:${jurisdictionRef}:${expectedJurisdictionRef}`);
  }
  const baseHeight = normalizeHeight(raw.baseHeight, 'BASE_HEIGHT');
  const scannedThroughHeight = normalizeHeight(raw.scannedThroughHeight, 'SCANNED_HEIGHT');
  if (scannedThroughHeight < baseHeight) throw new Error('J_PREFIX_BEHIND_BASE');
  let priorHeight = baseHeight;
  const blocks = raw.blocks.map(block => {
    const normalized = normalizeStrictJEventBlock(block, priorHeight, scannedThroughHeight, 'J_PREFIX');
    priorHeight = normalized.blockNumber;
    return normalized;
  });
  const rangeHash = canonicalJEventRangeHash(jurisdictionRef, blocks);
  if (normalizeHash(raw.rangeHash, 'RANGE_HASH') !== rangeHash) {
    throw new Error('J_PREFIX_RANGE_HASH_MISMATCH');
  }
  const claim: JPrefixClaim = {
    jurisdictionRef,
    baseHeight,
    scannedThroughHeight,
    tipBlockHash: normalizeHash(raw.tipBlockHash, 'TIP_HASH'),
    eventHistoryRoot: normalizeHash(raw.eventHistoryRoot, 'HISTORY_ROOT'),
    rangeHash,
    blocks,
  };
  return claim;
};

const normalizeClaim = (state: EntityState, raw: JPrefixClaim): JPrefixClaim => {
  const claim = normalizeClaimEnvelope(getJEventJurisdictionRef(state.config.jurisdiction), raw);
  const { baseHeight, scannedThroughHeight, jurisdictionRef, blocks } = claim;
  if (baseHeight !== state.lastFinalizedJHeight) {
    throw new Error(`J_PREFIX_BASE_HEIGHT_MISMATCH:${baseHeight}:${state.lastFinalizedJHeight}`);
  }
  const eventHistoryRoot = foldJHistoryRoot(
    finalizedJHistoryRoot(state),
    blocks.map(block => ({
      jurisdictionRef,
      jHeight: block.blockNumber,
      jBlockHash: block.blockHash,
      eventsHash: block.eventsHash,
      ...(block.disputeFinalizationEvidenceHash
        ? { disputeFinalizationEvidenceHash: block.disputeFinalizationEvidenceHash }
        : {}),
    })),
  );
  if (claim.eventHistoryRoot !== eventHistoryRoot) {
    throw new Error('J_PREFIX_HISTORY_ROOT_MISMATCH');
  }
  const anchoredClaim = { ...claim, eventHistoryRoot };
  if (scannedThroughHeight === baseHeight) {
    if (!state.jHistoryFinality) throw new Error('J_PREFIX_BASE_ATTESTATION_WITHOUT_CERTIFIED_ANCHOR');
    const certifiedBase = buildCertifiedBaseClaim(state);
    if (!canonicalConsensusValuesEqual(anchoredClaim, certifiedBase)) {
      throw new Error('J_PREFIX_BASE_ATTESTATION_CONFLICT');
    }
  }
  return anchoredClaim;
};

const attestationBody = (attestation: Omit<JPrefixAttestation, 'signature'>): unknown => ({
  domain: J_PREFIX_ATTESTATION_DOMAIN,
  version: 1,
  entityId: normalizeText(attestation.entityId),
  targetEntityHeight: attestation.targetEntityHeight,
  parentFrameHash: normalizeText(attestation.parentFrameHash),
  validatorId: normalizeText(attestation.validatorId),
  jurisdictionRef: normalizeText(attestation.jurisdictionRef),
  baseHeight: attestation.baseHeight,
  scannedThroughHeight: attestation.scannedThroughHeight,
  tipBlockHash: normalizeText(attestation.tipBlockHash),
  eventHistoryRoot: normalizeText(attestation.eventHistoryRoot),
  rangeHash: normalizeText(attestation.rangeHash),
  ...prefixAnchors(attestation, key => attestation[key]),
  blocks: attestation.blocks,
});

export const hashJPrefixAttestation = (attestation: Omit<JPrefixAttestation, 'signature'>): string =>
  keccakBytesHash(encodeCanonicalConsensusBytes(attestationBody(attestation)));

const jPrefixAttestationTypes = {
  JPrefixAttestation: [
    { name: 'entityId', type: 'bytes32' },
    { name: 'validatorId', type: 'address' },
    { name: 'targetEntityHeight', type: 'uint256' },
    { name: 'baseHeight', type: 'uint256' },
    { name: 'scannedThroughHeight', type: 'uint256' },
    { name: 'attestationHash', type: 'bytes32' },
  ],
};

/** Present the range and round to the wallet. The attestation hash also
 * commits the parent frame, sparse signing anchors and block contents.
 */
export const getJPrefixAttestationTypedData = (
  domain: DepositoryHankoDomain, attestation: Omit<JPrefixAttestation, 'signature'>,
) => ({
  domain: xlnDepositoryTypedDataDomain(domain),
  types: jPrefixAttestationTypes,
  message: {
    entityId: attestation.entityId,
    validatorId: attestation.validatorId,
    targetEntityHeight: attestation.targetEntityHeight,
    baseHeight: attestation.baseHeight,
    scannedThroughHeight: attestation.scannedThroughHeight,
    attestationHash: hashJPrefixAttestation(attestation),
  },
});

export const computeJPrefixAttestationDigest = (
  state: Pick<EntityState, 'config'>, attestation: Omit<JPrefixAttestation, 'signature'>,
): string => {
  const stackRef = getJEventJurisdictionRef(state.config.jurisdiction);
  const stack = parseJurisdictionStackIdentity(stackRef);
  if (!stack) throw new Error(`J_PREFIX_STACK_IDENTITY_INVALID:${stackRef}`);
  const { domain, types, message } = getJPrefixAttestationTypedData(stack, attestation);
  return TypedDataEncoder.hash(domain, types, message);
};

const currentParentFrameHash = (state: EntityState): string =>
  state.height === 0 ? 'genesis' : String(state.prevFrameHash || '');

/**
 * Registered Entities certify one exact J prefix in every Entity frame. A
 * jurisdiction-configured lazy Entity is not registered merely because it can
 * observe that stack; `registrationBlock` or an existing certified anchor is
 * the durable authority boundary.
 */
export const entityRequiresJPrefixCertificate = (state: EntityState): boolean =>
  state.config.jurisdiction?.registrationBlock !== undefined || Boolean(state.jHistoryFinality);

const buildCertifiedBaseClaim = (state: EntityState): JPrefixClaim => {
  const baseHeight = state.lastFinalizedJHeight;
  const finality = state.jHistoryFinality;
  if (!finality || finality.finalizedThroughHeight !== baseHeight) {
    throw new Error(`J_PREFIX_CERTIFIED_BASE_MISSING:${baseHeight}`);
  }
  const jurisdictionRef = getJEventJurisdictionRef(state.config.jurisdiction);
  if (normalizeText(finality.jurisdictionRef) !== jurisdictionRef) {
    throw new Error('J_PREFIX_CERTIFIED_BASE_JURISDICTION_MISMATCH');
  }
  return {
    jurisdictionRef,
    baseHeight,
    scannedThroughHeight: baseHeight,
    tipBlockHash: normalizeHash(finality.tipBlockHash, 'CERTIFIED_BASE_TIP_HASH'),
    eventHistoryRoot: normalizeHash(finality.eventHistoryRoot, 'CERTIFIED_BASE_HISTORY_ROOT'),
    rangeHash: canonicalJEventRangeHash(jurisdictionRef, []),
    blocks: [],
  };
};

const buildBaseClaim = (state: EntityState, history: ValidatorJHistory): JPrefixClaim => {
  if (state.jHistoryFinality) return buildCertifiedBaseClaim(state);
  const baseHeight = state.lastFinalizedJHeight;
  const tipBlockHash = history.blockHashes.get(baseHeight);
  if (!tipBlockHash) throw new Error(`J_PREFIX_LOCAL_TIP_HASH_MISSING:${baseHeight}`);
  const jurisdictionRef = getJEventJurisdictionRef(state.config.jurisdiction);
  return {
    jurisdictionRef,
    baseHeight,
    scannedThroughHeight: baseHeight,
    tipBlockHash: normalizeHash(tipBlockHash, 'TIP_HASH'),
    eventHistoryRoot: finalizedJHistoryRoot(state),
    rangeHash: canonicalJEventRangeHash(jurisdictionRef, []),
    blocks: [],
  };
};

const isolatedEventBlockClaim = (claim: JPrefixClaim, block: JurisdictionEventBlock): JRangeBody => ({
  jurisdictionRef: claim.jurisdictionRef,
  baseHeight: block.blockNumber - 1,
  scannedThroughHeight: block.blockNumber,
  tipBlockHash: block.blockHash,
  eventHistoryRoot: claim.eventHistoryRoot,
  rangeHash: canonicalJEventRangeHash(claim.jurisdictionRef, [block]),
  blocks: [block],
});

/**
 * Find the highest exact local prefix that fits one Entity frame. Heights are
 * tested in order so a block body is either wholly included or wholly left for
 * the next certified prefix. A block that cannot fit by itself is terminal:
 * repeatedly advancing or retrying around it would silently omit J history.
 */
/**
 * Highest local head this validator can prove without crossing a sparse gap.
 * A later isolated event remains durable while the missing interval is
 * scanned, without stranding an already-complete earlier prefix.
 */
export const getLocalJPrefixAttestableHeight = (state: EntityState, history: ValidatorJHistory): number | null => {
  const baseHeight = state.lastFinalizedJHeight;
  const contiguousHeight = getValidatorJContiguousThroughHeight(state, history);
  const registrationBlock = state.config.jurisdiction?.registrationBlock;
  // The first numbered-Entity frame must certify its own registration. Voting
  // for an earlier RPC chunk freezes that round before authority can exist.
  // Keep every observed header/event, but wait for the registration prefix.
  if (registrationBlock !== undefined && baseHeight < registrationBlock && contiguousHeight < registrationBlock) return null;
  // After a commit the next shared boundary may lie inside an already
  // scanned page. Never freeze a head that cannot meet a lagging signer.
  if (state.config.validators.length > 1 && contiguousHeight > baseHeight &&
      !history.blockHashes.has(baseHeight + 1)) return null;
  if (contiguousHeight > baseHeight) return contiguousHeight;
  const hasSparsePendingEvent = Array.from(history.eventBlocks.keys()).some(
    height => height > baseHeight && height <= history.scannedThroughHeight,
  );
  if (hasSparsePendingEvent || !state.jHistoryFinality) return null;
  return baseHeight;
};

const buildBudgetedLocalClaim = (
  state: EntityState, history: ValidatorJHistory, highestHeight = getLocalJPrefixAttestableHeight(state, history),
): JPrefixClaim | null => {
  const baseHeight = state.lastFinalizedJHeight;
  if (highestHeight === null) return null;
  if (highestHeight === baseHeight) return buildBaseClaim(state, history);
  const claimAt = (height: number): JPrefixClaim => {
    const claim = buildUnsignedJEventRangeAtHeight(state, history, height);
    if (!claim) throw new Error(`J_PREFIX_BUDGET_CLAIM_MISSING:${height}`);
    return claim;
  };
  const budgetError = (claim: JRangeBody): string | null =>
    getJRangeClaimsProposableBudgetError([claim], state.config.validators);
  const highestClaim = claimAt(highestHeight);
  if (!budgetError(highestClaim)) return highestClaim;

  // Canonical range size is monotonic: the event-block list is append-only,
  // hashes/signatures are fixed-width, and decimal heights never shrink.
  // Binary search caps repeated canonical encodings at log2(backlog), even near
  // 10 MiB. There is deliberately no arbitrary block-count cap: empty blocks
  // add no frame body, so the exact available prefix advances in one frame.
  const candidates = [...history.blockHashes.keys()].filter(h => h > baseHeight && h <= highestHeight).sort((a, b) => a - b);
  let lower = 0;
  let upper = candidates.length - 1;
  let selected: JPrefixClaim | null = null;
  while (lower <= upper) {
    const index = Math.floor((lower + upper) / 2);
    const height = candidates[index];
    if (height === undefined) throw new Error('J_PREFIX_CANDIDATE_MISSING');
    const claim = claimAt(height);
    if (budgetError(claim)) upper = index - 1;
    else {
      selected = claim;
      lower = index + 1;
    }
  }
  const failingHeight = candidates[lower];
  if (failingHeight === undefined) throw new Error('J_PREFIX_BUDGET_ANCHOR_MISSING');
  const failingClaim = claimAt(failingHeight);
  const error = budgetError(failingClaim);
  if (!error) throw new Error(`J_PREFIX_BUDGET_SEARCH_NON_MONOTONIC:${failingHeight}`);
  const eventBlock = failingClaim.blocks.find(block => block.blockNumber === failingHeight);
  if (eventBlock) {
    const isolatedError = budgetError(isolatedEventBlockClaim(failingClaim, eventBlock));
    if (isolatedError?.startsWith('J_RANGE_FRAME_BYTE_LIMIT_EXCEEDED:')) {
      throw new Error(`J_RANGE_SINGLE_BLOCK_UNPROPOSABLE:${failingHeight}:${isolatedError}`);
    }
  }
  if (!selected) throw new Error(`J_PREFIX_RANGE_UNPROPOSABLE:${failingHeight}:${error}`);
  return selected;
};

const normalizeAttestationClaimEvidence = (
  raw: JPrefixAttestation,
  claim: JPrefixClaim,
  validators: readonly string[],
): Pick<JPrefixAttestation, 'signature' | 'firstHash' | 'successorHash' | 'heartbeatHash' | 'checkpointHash'> => {
  if (claim.scannedThroughHeight > claim.baseHeight) {
    const budgetError = getJRangeClaimsProposableBudgetError([claim], validators);
    if (budgetError) throw new Error(`J_PREFIX_ATTESTATION_BUDGET_INVALID:${budgetError}`);
  }
  if ('headers' in raw) throw new Error('J_PREFIX_OBSOLETE_HEADERS');
  const anchors = prefixAnchors(claim, key => raw[key] === undefined ? undefined : normalizeHash(raw[key], key));
  for (const key of ['firstHash', 'successorHash', 'heartbeatHash', 'checkpointHash'] as const) {
    if (raw[key] !== undefined && !anchors[key]) throw new Error('J_PREFIX_ANCHOR_INVALID');
  }
  const last = claim.blocks.at(-1);
  if (last?.blockNumber === claim.scannedThroughHeight && last.blockHash !== claim.tipBlockHash) {
    throw new Error(`J_PREFIX_EVENT_HEADER_MISMATCH:${last.blockNumber}`);
  }
  const signature = normalizeText(raw.signature);
  if (!/^0x[0-9a-f]{130}$/.test(signature)) throw new Error('J_PREFIX_SIGNATURE_INVALID');
  return { ...anchors, signature };
};

const normalizeJPrefixAttestation = (state: EntityState, raw: JPrefixAttestation): JPrefixAttestation => {
  if (raw.version !== 1) throw new Error(`J_PREFIX_VERSION_UNSUPPORTED:${String(raw.version)}`);
  const entityId = normalizeText(raw.entityId);
  if (entityId !== normalizeText(state.entityId)) {
    throw new Error(`J_PREFIX_ENTITY_MISMATCH:${entityId}:${normalizeText(state.entityId)}`);
  }
  const targetEntityHeight = normalizeHeight(raw.targetEntityHeight, 'TARGET_ENTITY_HEIGHT');
  if (targetEntityHeight !== state.height + 1) {
    throw new Error(`J_PREFIX_TARGET_HEIGHT_MISMATCH:${targetEntityHeight}:${state.height + 1}`);
  }
  const parentFrameHash = normalizeText(raw.parentFrameHash);
  const expectedParent = normalizeText(currentParentFrameHash(state));
  if (parentFrameHash !== expectedParent) {
    throw new Error(`J_PREFIX_PARENT_MISMATCH:${parentFrameHash}:${expectedParent}`);
  }
  const validatorId = normalizeText(raw.validatorId);
  if (!validatorId) throw new Error('J_PREFIX_VALIDATOR_MISSING');
  const claim = normalizeClaim(state, raw);
  const { signature, ...anchors } = normalizeAttestationClaimEvidence(raw, claim, state.config.validators);
  return {
    version: 1,
    entityId,
    targetEntityHeight,
    parentFrameHash,
    validatorId,
    ...claim,
    ...anchors,
    signature,
  };
};

const requireBoardSignerShares = (config: ConsensusConfig, validatorId: string): bigint => {
  const matches = config.validators.filter(candidate => normalizeText(candidate) === validatorId);
  if (matches.length !== 1) throw new Error(`J_PREFIX_UNKNOWN_OR_DUPLICATE_VALIDATOR:${validatorId}`);
  const shares = Object.entries(config.shares)
    .filter(([candidate]) => normalizeText(candidate) === validatorId)
    .map(([, value]) => value);
  if (shares.length !== 1 || typeof shares[0] !== 'bigint' || shares[0] <= 0n) {
    throw new Error(`J_PREFIX_INVALID_VALIDATOR_SHARES:${validatorId}`);
  }
  return shares[0];
};

export type JPrefixAttestationTemporalDisposition = 'stale' | 'current' | 'future';

export const getJPrefixAttestationTemporalDisposition = (
  state: EntityState,
  raw: JPrefixAttestation,
): JPrefixAttestationTemporalDisposition => {
  const target = normalizeHeight(raw.targetEntityHeight, 'TARGET_ENTITY_HEIGHT');
  if (target < 1) throw new Error(`J_PREFIX_TARGET_ENTITY_HEIGHT_INVALID:${target}`);
  const expected = state.height + 1;
  return target < expected ? 'stale' : target > expected ? 'future' : 'current';
};

const findOutOfRoundAuthority = (
  authorityConfigs: readonly ConsensusConfig[],
  validatorId: string,
): ConsensusConfig | null =>
  authorityConfigs.find(config => {
    const validatorMatches = config.validators.filter(candidate => normalizeText(candidate) === validatorId);
    if (validatorMatches.length !== 1) return false;
    const shareMatches = Object.entries(config.shares)
      .filter(([candidate]) => normalizeText(candidate) === validatorId)
      .map(([, shares]) => shares);
    return shareMatches.length === 1 && typeof shareMatches[0] === 'bigint' && shareMatches[0] > 0n;
  }) ?? null;

/**
 * Authenticate a delayed or early vote without reinterpreting it against the
 * current Entity/J head. The full canonical body and signature are checked,
 * but no stale claim can mutate consensus state. Future claims still require
 * known authority. A stale claim may outlive the compact in-memory board
 * lineage, so its exact signer signature is sufficient to retire only that
 * signer's already-obsolete reliable-delivery lane.
 */
export const verifyOutOfRoundJPrefixAttestation = (
  env: EntityRuntimeContext,
  state: EntityState,
  raw: JPrefixAttestation,
  authorityConfigs: readonly ConsensusConfig[],
): JPrefixAttestation => {
  const disposition = getJPrefixAttestationTemporalDisposition(state, raw);
  if (disposition === 'current') throw new Error('J_PREFIX_OUT_OF_ROUND_EXPECTED');
  if (raw.version !== 1) throw new Error(`J_PREFIX_VERSION_UNSUPPORTED:${String(raw.version)}`);
  const entityId = normalizeText(raw.entityId);
  if (entityId !== normalizeText(state.entityId)) {
    throw new Error(`J_PREFIX_ENTITY_MISMATCH:${entityId}:${normalizeText(state.entityId)}`);
  }
  const targetEntityHeight = normalizeHeight(raw.targetEntityHeight, 'TARGET_ENTITY_HEIGHT');
  const parentFrameHash = normalizeText(raw.parentFrameHash);
  if (targetEntityHeight === 1) {
    if (parentFrameHash !== 'genesis') {
      throw new Error(`J_PREFIX_PARENT_MISMATCH:${parentFrameHash}:genesis`);
    }
  } else {
    normalizeHash(parentFrameHash, 'PARENT_HASH');
  }
  const validatorId = normalizeText(raw.validatorId);
  if (!validatorId) throw new Error('J_PREFIX_VALIDATOR_MISSING');
  const authority = findOutOfRoundAuthority(authorityConfigs, validatorId);
  if (!authority && disposition !== 'stale') {
    throw new Error(`J_PREFIX_OUT_OF_ROUND_AUTHORITY_MISSING:${validatorId}`);
  }
  const claim = normalizeClaimEnvelope(getJEventJurisdictionRef(state.config.jurisdiction), raw);
  const { signature, ...anchors } = normalizeAttestationClaimEvidence(
    raw,
    claim,
    authority?.validators ?? [validatorId],
  );
  const attestation: JPrefixAttestation = {
    version: 1,
    entityId,
    targetEntityHeight,
    parentFrameHash,
    validatorId,
    ...claim,
    ...anchors,
    signature,
  };
  const { signature: _signature, ...unsigned } = attestation;
  if (!verifyAccountSignature(env, validatorId, computeJPrefixAttestationDigest(state, unsigned), signature)) {
    throw new Error(`J_PREFIX_SIGNATURE_REJECTED:${validatorId}`);
  }
  return attestation;
};

const verifyJPrefixAttestation = (
  env: EntityRuntimeContext,
  state: EntityState,
  raw: JPrefixAttestation,
): JPrefixAttestation => {
  const attestation = normalizeJPrefixAttestation(state, raw);
  requireBoardSignerShares(state.config, attestation.validatorId);
  const { signature, ...unsigned } = attestation;
  if (!verifyAccountSignature(env, attestation.validatorId, computeJPrefixAttestationDigest(state, unsigned), signature)) {
    throw new Error(`J_PREFIX_SIGNATURE_REJECTED:${attestation.validatorId}`);
  }
  return attestation;
};

const buildUnsignedLocalAttestation = (
  replica: EntityReplica, history: ValidatorJHistory, claim: JPrefixClaim,
): Omit<JPrefixAttestation, 'signature'> => {
  const { state } = replica;
  const validatorId = normalizeText(replica.signerId);
  requireBoardSignerShares(state.config, validatorId);
  return {
    version: 1,
    entityId: normalizeText(state.entityId),
    targetEntityHeight: state.height + 1,
    parentFrameHash: normalizeText(currentParentFrameHash(state)),
    validatorId,
    ...claim,
    ...(state.config.validators.length > 1
      ? prefixAnchors(claim, (_, height) => history.blockHashes.get(height)) : {}),
  };
};

export const buildLocalJPrefixAttestation = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  history: ValidatorJHistory = replica.jHistory!,
): JPrefixAttestation | null => {
  if (!history) return null;
  if (history.scannedThroughHeight < replica.state.lastFinalizedJHeight) {
    throw retryFailure('J_PREFIX_LOCAL_HISTORY_BEHIND',
      `J_PREFIX_LOCAL_HISTORY_BEHIND:${history.scannedThroughHeight}:${replica.state.lastFinalizedJHeight}`,
    );
  }
  const claim = buildBudgetedLocalClaim(replica.state, history);
  if (!claim) return null;
  const unsigned = buildUnsignedLocalAttestation(replica, history, claim);
  return { ...unsigned, signature: signAccountFrame(env, unsigned.validatorId, computeJPrefixAttestationDigest(replica.state, unsigned)) };
};

export const hasCurrentRoundJPrefixAttestation = (replica: EntityReplica): boolean => {
  const round = replica.jPrefixRound;
  if (!round) return false;
  if (
    round.targetEntityHeight !== replica.state.height + 1 ||
    normalizeText(round.parentFrameHash) !== normalizeText(currentParentFrameHash(replica.state)) ||
    normalizeText(round.jurisdictionRef) !== getJEventJurisdictionRef(replica.state.config.jurisdiction) ||
    round.baseHeight !== replica.state.lastFinalizedJHeight
  ) {
    return false;
  }
  const attestation = round.attestations.get(normalizeText(replica.signerId));
  if (!attestation || !replica.jHistory) return false;
  if (getValidatorJContiguousThroughHeight(replica.state, replica.jHistory) < attestation.scannedThroughHeight) return false;
  // A signed prefix is immutable once the Entity frame commits. Until then,
  // watcher catch-up can still fill an already-scanned height. Re-attest the
  // exact current local claim instead of proposing a stale 1-block certificate
  // against a 2-block rebuild (J_PREFIX_LOCAL_PREFIX_MISMATCH).
  const local = localClaimAtHeight(
    replica.state,
    replica.jHistory,
    attestation.scannedThroughHeight,
  );
  const attested: JPrefixClaim = {
    jurisdictionRef: attestation.jurisdictionRef,
    baseHeight: attestation.baseHeight,
    scannedThroughHeight: attestation.scannedThroughHeight,
    tipBlockHash: attestation.tipBlockHash,
    eventHistoryRoot: attestation.eventHistoryRoot,
    rangeHash: attestation.rangeHash,
    blocks: attestation.blocks,
  };
  return claimKey(local) === claimKey(normalizeClaim(replica.state, attested));
};

const clipAttestation = (
  state: EntityState,
  attestation: JPrefixAttestation,
  scannedThroughHeight: number,
): JPrefixClaim => {
  if (scannedThroughHeight < attestation.baseHeight || scannedThroughHeight > attestation.scannedThroughHeight) {
    throw new Error(`J_PREFIX_CLIP_HEIGHT_INVALID:${scannedThroughHeight}`);
  }
  if (scannedThroughHeight === attestation.baseHeight) return buildCertifiedBaseClaim(state);
  const tip = [...signedJAnchors(attestation)].find(anchor => anchor.jHeight === scannedThroughHeight);
  if (!tip || tip.jHeight !== scannedThroughHeight) {
    throw new Error(`J_PREFIX_CLIP_HEADER_MISSING:${scannedThroughHeight}`);
  }
  const blocks = attestation.blocks
    .filter(block => block.blockNumber <= scannedThroughHeight)
    .map(block => structuredClone(block));
  return {
    jurisdictionRef: attestation.jurisdictionRef,
    baseHeight: attestation.baseHeight,
    scannedThroughHeight,
    tipBlockHash: tip.jBlockHash,
    eventHistoryRoot: foldJHistoryRoot(
      finalizedJHistoryRoot(state),
      blocks.map(block => ({
        jurisdictionRef: attestation.jurisdictionRef,
        jHeight: block.blockNumber,
        jBlockHash: block.blockHash,
        eventsHash: block.eventsHash,
        ...(block.disputeFinalizationEvidenceHash
          ? { disputeFinalizationEvidenceHash: block.disputeFinalizationEvidenceHash }
          : {}),
      })),
    ),
    rangeHash: canonicalJEventRangeHash(attestation.jurisdictionRef, blocks),
    blocks,
  };
};

const claimKey = (claim: JPrefixClaim): string =>
  keccakBytesHash(encodeCanonicalConsensusBytes(claim));

const calculateJPrefixQuorumPower = (config: ConsensusConfig, rawSigners: readonly string[]): bigint => {
  const signers = new Set<string>();
  let total = 0n;
  for (const rawSigner of rawSigners) {
    const signer = normalizeText(rawSigner);
    if (signers.has(signer)) throw new Error(`J_PREFIX_DUPLICATE_SIGNER:${rawSigner}`);
    signers.add(signer);
    total += requireBoardSignerShares(config, signer);
  }
  return total;
};

export type JPrefixSelection = {
  claim: JPrefixClaim;
  signerIds: string[];
};

const highestQuorumReachableTip = (
  state: EntityState,
  attestations: ReadonlyMap<string, JPrefixAttestation>,
): number | null => {
  const byTip = Array.from(attestations, ([signerId, head]) => [signerId, head.scannedThroughHeight] as const)
    .sort((left, right) => right[1] - left[1]);
  const signerIds: string[] = [];
  for (const [signerId, tip] of byTip) {
    signerIds.push(signerId);
    if (calculateJPrefixQuorumPower(state.config, signerIds) >= state.config.threshold) return tip;
  }
  return null;
};

/**
 * Normalized attestations share jurisdiction and base, so two clips at one
 * height are the same claim exactly when the header there and the event blocks
 * at or below it are byte-identical. Prefix digests make that an O(1) compare
 * per height. Re-clipping instead cost heights x blocks: a pivotal validator
 * on another fork (or Byzantine) forced the scan down to the floor and stalled
 * the Runtime loop for minutes on a 2k-block backlog.
 */
type PrefixClip = {
  signerId: string;
  attestation: JPrefixAttestation;
  anchors: Map<number, string>;
  /** prefixDigests[n] commits to the first n event blocks. */
  prefixDigests: string[];
  /** Blocks at or below the current scan height; heights only descend. */
  blockCount: number;
};

const blockPrefixDigests = (blocks: readonly JurisdictionEventBlock[]): string[] => {
  const digests = [''];
  for (const block of blocks) {
    digests.push(keccakBytesHash(encodeCanonicalConsensusBytes([digests.at(-1), block])));
  }
  return digests;
};

const clipKeyAt = (clip: PrefixClip, height: number): string | null => {
  const { attestation } = clip;
  if (height === attestation.baseHeight) return 'base';
  const hash = clip.anchors.get(height);
  if (!hash) return null;
  let last = attestation.blocks[clip.blockCount - 1];
  while (last && last.blockNumber > height) {
    clip.blockCount -= 1;
    last = attestation.blocks[clip.blockCount - 1];
  }
  return `${hash}:${clip.prefixDigests[clip.blockCount]}`;
};

export const selectHighestWeightedCommonJPrefix = (
  state: EntityState,
  attestations: ReadonlyMap<string, JPrefixAttestation>,
): JPrefixSelection | null => {
  if (attestations.size === 0) return null;
  const normalized = new Map<string, JPrefixAttestation>();
  for (const [rawKey, rawAttestation] of attestations) {
    const key = normalizeText(rawKey);
    const attestation = normalizeJPrefixAttestation(state, rawAttestation);
    if (key !== attestation.validatorId) throw new Error(`J_PREFIX_MAP_SIGNER_MISMATCH:${rawKey}`);
    if (normalized.has(key)) throw new Error(`J_PREFIX_DUPLICATE_SIGNER:${rawKey}`);
    requireBoardSignerShares(state.config, key);
    normalized.set(key, attestation);
  }
  // A height certifies only if signers whose tips reach it hold the threshold.
  // Scanning above that point re-clipped one signer's fabricated headers at
  // every height, so one Byzantine validator could stall the Runtime loop.
  const highestTip = highestQuorumReachableTip(state, normalized);
  if (highestTip === null) return null;
  // Before the first Entity-certified J anchor, the registration scan base is
  // still validator-local. A partial validator set must remain below quorum;
  // synthesizing a base certificate here makes the first multi-validator
  // observation fail before the remaining authenticated heads can arrive.
  const candidateFloor = state.jHistoryFinality ? state.lastFinalizedJHeight : state.lastFinalizedJHeight + 1;
  const clips = Array.from(normalized, ([signerId, attestation]): PrefixClip => ({
    signerId,
    attestation,
    anchors: new Map(Array.from(signedJAnchors(attestation), anchor => [anchor.jHeight, anchor.jBlockHash])),
    prefixDigests: blockPrefixDigests(attestation.blocks),
    blockCount: attestation.blocks.length,
  }));
  const candidates = new Set([state.lastFinalizedJHeight]);
  for (const clip of clips) for (const height of clip.anchors.keys()) candidates.add(height);
  for (const height of [...candidates].sort((a, b) => b - a)) {
    if (height > highestTip || height < candidateFloor) continue;
    const groups = new Map<string, { clip: PrefixClip; signerIds: string[] }>();
    for (const clip of clips) {
      if (clip.attestation.scannedThroughHeight < height) continue;
      const key = clipKeyAt(clip, height);
      if (key === null) continue;
      const group = groups.get(key) ?? { clip, signerIds: [] };
      group.signerIds.push(clip.signerId);
      groups.set(key, group);
    }
    const certified = Array.from(groups.values()).filter(
      group => calculateJPrefixQuorumPower(state.config, group.signerIds) >= state.config.threshold,
    );
    if (certified.length > 1) throw new Error(`J_PREFIX_CONFLICTING_QUORUMS:${height}`);
    if (certified.length === 1) {
      const selected = certified[0]!;
      return {
        claim: clipAttestation(state, selected.clip.attestation, height),
        signerIds: selected.signerIds.sort(compareStableText),
      };
    }
  }
  return null;
};

const jPrefixCertificateEnvelope = (
  state: EntityState,
  attestations: ReadonlyMap<string, JPrefixAttestation>,
): Omit<JPrefixCertificate, 'attestations'> | null => {
  const selection = selectHighestWeightedCommonJPrefix(state, attestations);
  if (!selection) return null;
  return {
    version: 1,
    entityId: normalizeText(state.entityId),
    targetEntityHeight: state.height + 1,
    parentFrameHash: normalizeText(currentParentFrameHash(state)),
    jurisdictionRef: selection.claim.jurisdictionRef,
    baseHeight: selection.claim.baseHeight,
    selected: structuredClone(selection.claim),
  };
};

export const buildJPrefixCertificate = (
  state: EntityState,
  attestations: ReadonlyMap<string, JPrefixAttestation>,
): JPrefixCertificate | null => {
  const envelope = jPrefixCertificateEnvelope(state, attestations);
  if (!envelope) return null;
  return {
    ...envelope,
    attestations: new Map(
      Array.from(attestations.entries())
        .map(([signerId, attestation]) => [normalizeText(signerId), structuredClone(attestation)] as const)
        .sort(([left], [right]) => compareStableText(left, right)),
    ),
  };
};

export const verifyJPrefixCertificate = (
  env: EntityRuntimeContext,
  state: EntityState,
  certificate: JPrefixCertificate,
): JPrefixCertificate => {
  if (certificate.version !== 1) throw new Error('J_PREFIX_CERTIFICATE_VERSION_INVALID');
  if (!(certificate.attestations instanceof Map)) throw new Error('J_PREFIX_CERTIFICATE_ATTESTATIONS_INVALID');
  const verified = new Map<string, JPrefixAttestation>();
  for (const [rawSignerId, rawAttestation] of certificate.attestations) {
    const signerId = normalizeText(rawSignerId);
    if (verified.has(signerId)) throw new Error(`J_PREFIX_DUPLICATE_SIGNER:${rawSignerId}`);
    const attestation = verifyJPrefixAttestation(env, state, rawAttestation);
    if (attestation.validatorId !== signerId) throw new Error(`J_PREFIX_MAP_SIGNER_MISMATCH:${rawSignerId}`);
    verified.set(signerId, attestation);
  }
  const expectedEnvelope = jPrefixCertificateEnvelope(state, verified);
  if (!expectedEnvelope) throw new Error('J_PREFIX_CERTIFICATE_QUORUM_MISSING');
  if (claimKey(expectedEnvelope.selected) !== claimKey(normalizeClaim(state, certificate.selected))) {
    throw new Error('J_PREFIX_CERTIFICATE_NOT_HIGHEST_COMMON');
  }
  const receivedEnvelope = {
    version: certificate.version,
    targetEntityHeight: certificate.targetEntityHeight,
    parentFrameHash: normalizeText(certificate.parentFrameHash),
    jurisdictionRef: normalizeText(certificate.jurisdictionRef),
    baseHeight: certificate.baseHeight,
    selected: expectedEnvelope.selected,
    entityId: normalizeText(certificate.entityId),
  };
  if (!canonicalConsensusValuesEqual(receivedEnvelope, expectedEnvelope)) {
    throw new Error('J_PREFIX_CERTIFICATE_ROUND_MISMATCH');
  }
  return { ...expectedEnvelope, attestations: verified };
};

export const mergeJPrefixAttestations = (
  env: EntityRuntimeContext,
  state: EntityState,
  current: JPrefixRound | undefined,
  incoming: ReadonlyMap<string, JPrefixAttestation>,
): JPrefixRound => {
  const targetEntityHeight = state.height + 1;
  const parentFrameHash = normalizeText(currentParentFrameHash(state));
  const jurisdictionRef = getJEventJurisdictionRef(state.config.jurisdiction);
  const baseHeight = state.lastFinalizedJHeight;
  const expectedRound =
    current &&
    current.targetEntityHeight === targetEntityHeight &&
    normalizeText(current.parentFrameHash) === parentFrameHash &&
    normalizeText(current.jurisdictionRef) === jurisdictionRef &&
    current.baseHeight === baseHeight
      ? current
      : undefined;
  const attestations = new Map<string, JPrefixAttestation>(expectedRound?.attestations ?? []);
  const incomingSigners = new Set<string>();
  for (const [rawSignerId, rawAttestation] of incoming) {
    const signerId = normalizeText(rawSignerId);
    if (incomingSigners.has(signerId)) throw new Error(`J_PREFIX_DUPLICATE_SIGNER:${rawSignerId}`);
    incomingSigners.add(signerId);
    const attestation = verifyJPrefixAttestation(env, state, rawAttestation);
    if (attestation.validatorId !== signerId) throw new Error(`J_PREFIX_MAP_SIGNER_MISMATCH:${rawSignerId}`);
    const previous = attestations.get(signerId);
    if (!previous) {
      attestations.set(signerId, attestation);
      continue;
    }
    if (canonicalConsensusValuesEqual(previous, attestation)) continue;
    // In this minimal protocol the signed head is also the validator's vote for
    // the round. A later local scan is retained in jHistory and attested only
    // after this Entity height commits; signing two heads would authorize two
    // competing maximum-prefix certificates for the same parent.
    throw new Error(`J_PREFIX_ATTESTATION_EQUIVOCATION:${signerId}`);
  }
  const round: JPrefixRound = {
    targetEntityHeight,
    parentFrameHash,
    jurisdictionRef,
    baseHeight,
    attestations: new Map(Array.from(attestations.entries()).sort(([left], [right]) => compareStableText(left, right))),
  };
  const certificate = buildJPrefixCertificate(state, round.attestations);
  if (certificate) round.certificate = certificate;
  return round;
};

export const restoreJPrefixRound = (env: EntityRuntimeContext, state: EntityState, persisted: JPrefixRound): JPrefixRound => {
  if (!(persisted.attestations instanceof Map)) throw new Error('J_PREFIX_RESTORE_ATTESTATIONS_INVALID');
  const rebuilt = mergeJPrefixAttestations(env, state, undefined, persisted.attestations);
  const persistedEnvelope = {
    targetEntityHeight: persisted.targetEntityHeight,
    parentFrameHash: normalizeText(persisted.parentFrameHash),
    jurisdictionRef: normalizeText(persisted.jurisdictionRef),
    baseHeight: persisted.baseHeight,
  };
  const rebuiltEnvelope = {
    targetEntityHeight: rebuilt.targetEntityHeight,
    parentFrameHash: rebuilt.parentFrameHash,
    jurisdictionRef: rebuilt.jurisdictionRef,
    baseHeight: rebuilt.baseHeight,
  };
  if (!canonicalConsensusValuesEqual(persistedEnvelope, rebuiltEnvelope)) {
    throw new Error('J_PREFIX_RESTORE_ROUND_MISMATCH');
  }
  if (persisted.certificate) {
    const verified = verifyJPrefixCertificate(env, state, persisted.certificate);
    if (
      !rebuilt.certificate ||
      !canonicalConsensusValuesEqual(verified, rebuilt.certificate)
    ) {
      throw new Error('J_PREFIX_RESTORE_CERTIFICATE_MISMATCH');
    }
  }
  // A missing derived certificate is rebuildable; a conflicting persisted one
  // is corruption. This keeps restore deterministic without trusting metadata.
  return rebuilt;
};

const localClaimAtHeight = (
  state: EntityState,
  history: ValidatorJHistory | undefined,
  height: number,
): JPrefixClaim => {
  if (!history || getValidatorJContiguousThroughHeight(state, history) < height) {
    throw retryFailure(
      'J_PREFIX_LOCAL_HISTORY_BEHIND',
      `J_PREFIX_LOCAL_HISTORY_BEHIND:${history?.scannedThroughHeight ?? 0}:${height}`,
    );
  }
  return buildUnsignedJEventRangeAtHeight(state, history, height) ?? buildBaseClaim(state, history);
};

/** Rebuild the first outstanding event range using the current round and
 * committed history. The first event's height stays fixed as later pages arrive.
 */
export const buildPendingJPrefixAttestation = (replica: EntityReplica): Omit<JPrefixAttestation, 'signature'> | null => {
  const { state, jHistory: history } = replica;
  if (!state.jHistoryFinality || !history || hasCurrentRoundJPrefixAttestation(replica)) return null;
  const attestableHeight = getLocalJPrefixAttestableHeight(state, history);
  if (attestableHeight === null) return null;
  let firstEventHeight = Infinity;
  for (const height of history.eventBlocks.keys()) {
    if (height > state.lastFinalizedJHeight && height < firstEventHeight) firstEventHeight = height;
  }
  if (firstEventHeight > attestableHeight) return null;
  const claim = buildBudgetedLocalClaim(state, history, firstEventHeight);
  return claim?.scannedThroughHeight === firstEventHeight ? buildUnsignedLocalAttestation(replica, history, claim) : null;
};

/** An ordinary frame may attest the certified base while no observed event is due. */
export const buildPendingBaseJPrefixAttestation = (replica: EntityReplica): Omit<JPrefixAttestation, 'signature'> | null => {
  const { state, jHistory: history } = replica;
  if (!state.jHistoryFinality || !history || hasCurrentRoundJPrefixAttestation(replica) ||
      hasPendingLocalJEvent(state, history) || history.scannedThroughHeight < state.lastFinalizedJHeight) return null;
  return buildUnsignedLocalAttestation(replica, history, buildCertifiedBaseClaim(state));
};

const assertJPrefixCertificateMatchesLocalHistory = (
  env: EntityRuntimeContext,
  state: EntityState,
  history: ValidatorJHistory | undefined,
  certificate: JPrefixCertificate,
): JPrefixCertificate => {
  const verified = verifyJPrefixCertificate(env, state, certificate);
  // A non-voting replica may have crossed this empty height in a larger
  // page. Only a verified quorum can supply a missing boundary. Never replace
  // local evidence, infer coverage, or import another signer's events.
  const height = verified.selected.scannedThroughHeight;
  let evidence = history;
  if (history && height > state.lastFinalizedJHeight && !history.blockHashes.has(height) &&
      !history.eventBlocks.has(height) && getValidatorJContiguousThroughHeight(state, history) >= height) {
    const blockHashes = new Map(history.blockHashes);
    blockHashes.set(height, verified.selected.tipBlockHash);
    evidence = { ...history, blockHashes };
  }
  const local = localClaimAtHeight(state, evidence, height);
  if (claimKey(local) !== claimKey(verified.selected)) {
    throw new Error(
      `J_PREFIX_LOCAL_PREFIX_MISMATCH:${verified.selected.scannedThroughHeight}` +
      `:localRange=${local.rangeHash}:certRange=${verified.selected.rangeHash}` +
      `:localTip=${local.tipBlockHash}:certTip=${verified.selected.tipBlockHash}` +
      `:localBlocks=${local.blocks.length}:certBlocks=${verified.selected.blocks.length}` +
      `:localBase=${local.baseHeight}:certBase=${verified.selected.baseHeight}` +
      `:finalized=${state.lastFinalizedJHeight}` +
      `:histScan=${history?.scannedThroughHeight ?? 'none'}`,
    );
  }
  return verified;
};

export const buildUnsignedCertifiedJRange = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  certificate: JPrefixCertificate,
  proposerSignerId: string,
): Omit<Extract<EntityTx, { type: 'j_event' }>['data'], 'signature'> => {
  const verified = assertJPrefixCertificateMatchesLocalHistory(env, replica.state, replica.jHistory, certificate);
  return {
    from: normalizeText(proposerSignerId),
    observedAt: verified.selected.scannedThroughHeight,
    ...structuredClone(verified.selected),
  };
};

export const buildCertifiedJPrefixTx = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  certificate: JPrefixCertificate,
  proposerSignerId: string,
): Extract<EntityTx, { type: 'j_event' }> => {
  const data = buildUnsignedCertifiedJRange(env, replica, certificate, proposerSignerId);
  const digest = computeJEventRangeDigest(getJEventJurisdictionRef(replica.state.config.jurisdiction), {
    entityId: normalizeText(replica.state.entityId),
    signerId: data.from,
    ...data,
  });
  return { type: 'j_event', data: { ...data, signature: signAccountFrame(env, data.from, digest) } };
};

export const hasPendingLocalJEvent = (state: EntityState, history: ValidatorJHistory | undefined): boolean =>
  Boolean(
    history &&
    Array.from(history.eventBlocks.keys()).some(
      height => height > state.lastFinalizedJHeight && height <= history.scannedThroughHeight,
    ),
  );

/**
 * Semantic J work that is already inside this validator's exact authenticated
 * prefix. A sparse future event remains a durable watcher obligation, but it
 * must not manufacture one empty Entity frame per intermediate header while
 * the watcher closes the gap.
 *
 * Only semantic J work may create an otherwise-empty Entity frame. Header-only
 * scan progress stays validator-local and is certified by the next real Entity
 * input or hook. Chain liveness is transport evidence, not Entity consensus
 * state, so it must never manufacture financial history on its own.
 */
export const hasDueLocalJPrefixAdvance = (
  state: EntityState,
  history: ValidatorJHistory | undefined,
): boolean => {
  if (!history) return false;
  const attestableHeight = getLocalJPrefixAttestableHeight(state, history);
  if (attestableHeight === null) return false;
  return Array.from(history.eventBlocks.keys()).some(
    height => height > state.lastFinalizedJHeight && height <= attestableHeight,
  );
};

/**
 * A validator that already signed the certified base cannot replace that vote
 * after learning a later J event without equivocating in the same Entity
 * round. A certificate selecting the common base may therefore roll one empty
 * frame so every validator can attest its latest head in the next round. The
 * validator's one signed head may be ahead of that common base, but it must be
 * included byte-for-byte in the certificate; no replacement vote is allowed.
 */
export const isFrozenBaseJPrefixRollAuthorized = (
  replica: Pick<EntityReplica, 'signerId' | 'state' | 'jHistory' | 'jPrefixRound'>,
  certificate: JPrefixCertificate | null | undefined,
): boolean => {
  if (!certificate || certificate.selected.scannedThroughHeight !== certificate.baseHeight) return false;
  const history = replica.jHistory;
  if (!hasDueLocalJPrefixAdvance(replica.state, history)) {
    return false;
  }
  const signerId = normalizeText(replica.signerId);
  const local = Array.from(replica.jPrefixRound?.attestations.entries() ?? []).find(
    ([rawSignerId]) => normalizeText(rawSignerId) === signerId,
  )?.[1];
  const certified = Array.from(certificate.attestations.entries()).find(
    ([rawSignerId]) => normalizeText(rawSignerId) === signerId,
  )?.[1];
  if (!local || !certified) return false;
  return canonicalConsensusValuesEqual(local, certified);
};

const isEmptyBaseJPrefixRollFrame = (certificate: JPrefixCertificate, txs: readonly EntityTx[]): boolean =>
  txs.length === 0 && certificate.selected.scannedThroughHeight === certificate.baseHeight;

export const assertFrameJPrefix = (
  env: EntityRuntimeContext,
  replica: Pick<EntityReplica, 'signerId' | 'state' | 'jHistory' | 'jPrefixRound'>,
  frame: Pick<
    import('../../../entity/types').EntityFrame,
    'height' | 'parentFrameHash' | 'leader' | 'txs' | 'jPrefixCertificate'
  >,
): void => {
  const ranges = frame.txs.filter((tx): tx is Extract<EntityTx, { type: 'j_event' }> => tx.type === 'j_event');
  const locallyCertified = replica.jPrefixRound
    ? buildJPrefixCertificate(replica.state, replica.jPrefixRound.attestations)
    : null;
  if (!frame.jPrefixCertificate) {
    if (ranges.length > 0) throw new Error('J_PREFIX_CERTIFICATE_MISSING');
    if (entityRequiresJPrefixCertificate(replica.state)) {
      throw new Error('J_PREFIX_CERTIFICATE_REQUIRED_FOR_REGISTERED_ENTITY');
    }
    if (locallyCertified) throw retryFailure('J_PREFIX_STRONGER_LOCAL_CERTIFICATE');
    if (hasPendingLocalJEvent(replica.state, replica.jHistory)) {
      // Counterexample: a Byzantine active proposer can otherwise keep
      // committing ordinary frames forever while an honest validator has a
      // durable DisputeStarted at H+1. Absence is consensus data here.
      throw retryFailure('J_PREFIX_REQUIRED_LOCAL_EVENT');
    }
    return;
  }
  const certificate = assertJPrefixCertificateMatchesLocalHistory(
    env,
    replica.state,
    replica.jHistory,
    frame.jPrefixCertificate,
  );
  if (
    frame.height !== certificate.targetEntityHeight ||
    normalizeText(frame.parentFrameHash) !== certificate.parentFrameHash
  ) {
    throw new Error('J_PREFIX_FRAME_ROUND_MISMATCH');
  }
  const emptyBaseRollFrame = isEmptyBaseJPrefixRollFrame(certificate, frame.txs);
  if (
    locallyCertified &&
    locallyCertified.selected.scannedThroughHeight > certificate.selected.scannedThroughHeight &&
    !emptyBaseRollFrame
  ) {
    throw retryFailure('J_PREFIX_STRONGER_LOCAL_CERTIFICATE');
  }
  if (certificate.selected.scannedThroughHeight === certificate.baseHeight) {
    if (ranges.length !== 0) throw new Error(`J_PREFIX_RANGE_COUNT_INVALID:${ranges.length}`);
    const finalityDue = hasPendingLocalJEvent(replica.state, replica.jHistory);
    const emptyFrozenRoll = frame.txs.length === 0 && isFrozenBaseJPrefixRollAuthorized(replica, certificate);
    if (finalityDue && !emptyFrozenRoll && !emptyBaseRollFrame) {
      throw retryFailure('J_PREFIX_REQUIRED_LOCAL_EVENT');
    }
    return;
  }
  if (ranges.length !== 1) throw new Error(`J_PREFIX_RANGE_COUNT_INVALID:${ranges.length}`);
  const range = ranges[0]!.data;
  const receivedClaim: JPrefixClaim = {
    jurisdictionRef: range.jurisdictionRef,
    baseHeight: range.baseHeight,
    scannedThroughHeight: range.scannedThroughHeight,
    tipBlockHash: range.tipBlockHash,
    eventHistoryRoot: range.eventHistoryRoot,
    rangeHash: range.rangeHash,
    blocks: range.blocks,
  };
  const normalizedReceivedClaim = normalizeClaimEnvelope(
    getJEventJurisdictionRef(replica.state.config.jurisdiction),
    receivedClaim,
  );
  const reconciled = reconcileJEventRangeWithFinalizedState(replica.state, range);
  if (reconciled.kind === 'noop') throw new Error('J_PREFIX_FRAME_RANGE_STALE');
  const currentClaim: JPrefixClaim = {
    jurisdictionRef: normalizedReceivedClaim.jurisdictionRef,
    baseHeight: reconciled.baseHeight,
    scannedThroughHeight: reconciled.scannedThroughHeight,
    tipBlockHash: reconciled.tipBlockHash,
    eventHistoryRoot: reconciled.eventHistoryRoot,
    rangeHash: canonicalJEventRangeHash(normalizedReceivedClaim.jurisdictionRef, reconciled.blocks),
    blocks: reconciled.blocks,
  };
  if (claimKey(currentClaim) !== claimKey(certificate.selected)) {
    throw new Error('J_PREFIX_FRAME_RANGE_MISMATCH');
  }
  const proposerSignerId = normalizeText(frame.leader.proposerSignerId);
  if (normalizeText(range.from) !== proposerSignerId) throw new Error('J_PREFIX_RANGE_PROPOSER_MISMATCH');
  const digest = computeJEventRangeDigest(getJEventJurisdictionRef(replica.state.config.jurisdiction), {
    entityId: normalizeText(replica.state.entityId),
    signerId: proposerSignerId,
    ...normalizedReceivedClaim,
  });
  if (!verifyAccountSignature(env, proposerSignerId, digest, range.signature)) {
    throw new Error('J_PREFIX_RANGE_SIGNATURE_REJECTED');
  }
};
