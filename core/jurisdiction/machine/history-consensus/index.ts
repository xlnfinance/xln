import { ethers } from 'ethers';
import { xlnDepositoryTypedDataDomain, type DepositoryHankoDomain } from '../../../hanko/onchain-domain';
import type { JurisdictionEventBlock, ValidatorJEventBlock } from '../../../types/jurisdiction-events';
import { abiSchemaFromType, encodeAbiParams } from '../../../protocol/crypto/abi-encode';
import { parseJurisdictionStackIdentity } from '../jurisdiction-stack';

const HISTORY_EMPTY_DOMAIN = 'xln:j-history-empty:v1';
const HISTORY_LEAF_DOMAIN = 'xln:j-history-event-block:v1';
const HISTORY_FOLD_DOMAIN = 'xln:j-history-fold:v1';
const HISTORY_RANGE_DOMAIN = 'xln:j-history-range:v1';
const HISTORY_RANGE_BODY_DOMAIN = 'xln:j-history-range-body:v1';
const HISTORY_ANCHOR_DOMAIN = 'xln:j-history-storage-anchor:v1';
const HISTORY_ANCHOR_CLAIM_DOMAIN = 'xln:j-history-anchor-claim:v1';

export const EMPTY_J_HISTORY_ROOT = ethers.keccak256(ethers.toUtf8Bytes(HISTORY_EMPTY_DOMAIN));

export const getJHistoryRegistrationBaseHeight = (jurisdiction: unknown): number => {
  if (!jurisdiction || typeof jurisdiction !== 'object') return 0;
  const deploymentBlock = Number(
    (jurisdiction as { entityProviderDeploymentBlock?: unknown }).entityProviderDeploymentBlock ?? 0,
  );
  // Registered-board authority is global to the exact stack, so an Entity must
  // certify EntityProvider history from deployment, not merely from its own
  // registration. Missing discovery metadata deliberately falls back to genesis;
  // a later starting point could silently omit an older active board.
  if (!Number.isSafeInteger(deploymentBlock) || deploymentBlock <= 1) return 0;
  return deploymentBlock - 1;
};

const textHash = (value: unknown): string =>
  ethers.keccak256(ethers.toUtf8Bytes(String(value ?? '').trim().toLowerCase()));

const normalizeRoot = (value: unknown, label: string): string => {
  const root = String(value ?? '').trim().toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(root)) throw new Error(`J_HISTORY_INVALID_${label}`);
  return root;
};

const normalizeHeight = (value: unknown, label: string): number => {
  const height = Number(value);
  if (!Number.isSafeInteger(height) || height < 0) throw new Error(`J_HISTORY_INVALID_${label}`);
  return height;
};

type JHistoryBlockIdentity = Pick<
  ValidatorJEventBlock,
  'jurisdictionRef' | 'jHeight' | 'jBlockHash' | 'eventsHash' | 'disputeFinalizationEvidenceHash'
>;

export const canonicalJHistoryObservationLeaf = (
  observation: JHistoryBlockIdentity,
): string => ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
  ['bytes32', 'bytes32', 'uint64', 'bytes32', 'bytes32', 'bytes32'],
  [
    textHash(HISTORY_LEAF_DOMAIN),
    textHash(observation.jurisdictionRef),
    normalizeHeight(observation.jHeight, 'OBSERVATION_HEIGHT'),
    textHash(observation.jBlockHash),
    normalizeRoot(observation.eventsHash, 'EVENTS_ROOT'),
    observation.disputeFinalizationEvidenceHash
      ? normalizeRoot(observation.disputeFinalizationEvidenceHash, 'EVIDENCE_ROOT')
      : ethers.ZeroHash,
  ],
));

export const foldJHistoryRoot = (
  baseRoot: string,
  observations: ReadonlyArray<JHistoryBlockIdentity>,
): string => {
  let root = normalizeRoot(baseRoot, 'BASE_ROOT');
  const byHeight = new Map<number, string>();
  const ordered = [...observations].sort((left, right) =>
    normalizeHeight(left.jHeight, 'OBSERVATION_HEIGHT') - normalizeHeight(right.jHeight, 'OBSERVATION_HEIGHT'));

  for (const observation of ordered) {
    const height = normalizeHeight(observation.jHeight, 'OBSERVATION_HEIGHT');
    const leaf = canonicalJHistoryObservationLeaf(observation);
    const existing = byHeight.get(height);
    if (existing && existing !== leaf) throw new Error(`J_HISTORY_EQUIVOCATION_AT_HEIGHT:${height}`);
    if (existing) continue;
    byHeight.set(height, leaf);
    root = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
      ['bytes32', 'bytes32', 'bytes32'],
      [textHash(HISTORY_FOLD_DOMAIN), root, leaf],
    ));
  }
  return root;
};

export type JHistoryStorageAnchor = {
  jurisdictionRef: string;
  anchorHeight: number;
  anchorBlockHash: string;
  /** Must come from a header whose hash was recomputed (readHashBoundStateRoot). */
  stateRoot: string;
  /** Root over every storage value the Entity loads at the anchor. */
  provenValuesRoot: string;
};

// Base root for an Entity whose J state is loaded from storage proven at one
// authenticated block instead of folded from deployment. Later blocks fold onto
// it with foldJHistoryRoot unchanged. It never equals a genesis-replay root at
// the same height, so a stack uses one base for every Entity, never both.
export const buildJHistoryAnchorRoot = (anchor: JHistoryStorageAnchor): string => {
  const anchorHeight = normalizeHeight(anchor.anchorHeight, 'ANCHOR_HEIGHT');
  if (anchorHeight === 0) throw new Error('J_HISTORY_INVALID_ANCHOR_HEIGHT');
  const jurisdictionRef = String(anchor.jurisdictionRef ?? '').trim();
  if (!jurisdictionRef) throw new Error('J_HISTORY_INVALID_ANCHOR_JURISDICTION');
  return ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
    ['bytes32', 'bytes32', 'uint64', 'bytes32', 'bytes32', 'bytes32'],
    [
      textHash(HISTORY_ANCHOR_DOMAIN),
      textHash(jurisdictionRef),
      anchorHeight,
      normalizeRoot(anchor.anchorBlockHash, 'ANCHOR_BLOCK_HASH'),
      normalizeRoot(anchor.stateRoot, 'ANCHOR_STATE_ROOT'),
      normalizeRoot(anchor.provenValuesRoot, 'ANCHOR_VALUES_ROOT'),
    ],
  ));
};

export type JHistoryAnchorClaimDigestInput = JHistoryStorageAnchor & {
  entityId: string;
  signerId: string;
  baseHeight: number;
};

// A range claim must carry one header per block from base to scanned, so an
// anchor start is its own claim kind. Like the range digest it binds the Entity
// and signer; the anchor root commits every anchor field, and the base it
// replaces is explicit so a claim cannot be replayed onto a later finality.
export const buildJHistoryAnchorClaimDigest = (input: JHistoryAnchorClaimDigestInput): string => {
  const baseHeight = normalizeHeight(input.baseHeight, 'BASE_HEIGHT');
  const anchorHeight = normalizeHeight(input.anchorHeight, 'ANCHOR_HEIGHT');
  if (anchorHeight <= baseHeight) throw new Error('J_HISTORY_ANCHOR_NOT_AFTER_BASE');
  return ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
    ['bytes32', 'bytes32', 'bytes32', 'bytes32', 'uint64', 'uint64', 'bytes32'],
    [
      textHash(HISTORY_ANCHOR_CLAIM_DOMAIN),
      textHash(input.entityId),
      textHash(input.jurisdictionRef),
      textHash(input.signerId),
      baseHeight,
      anchorHeight,
      buildJHistoryAnchorRoot(input),
    ],
  ));
};

const jHistoryAnchorClaimTypes = {
  JHistoryAnchorClaim: [
    { name: 'entityId', type: 'bytes32' },
    { name: 'proposerSignerId', type: 'string' },
    { name: 'baseHeight', type: 'uint256' },
    { name: 'anchorHeight', type: 'uint256' },
    { name: 'claimDigest', type: 'bytes32' },
  ],
};

export const getJHistoryAnchorClaimTypedData = (domain: DepositoryHankoDomain, input: JHistoryAnchorClaimDigestInput) => ({
  domain: xlnDepositoryTypedDataDomain(domain),
  types: jHistoryAnchorClaimTypes,
  message: {
    entityId: input.entityId,
    proposerSignerId: input.signerId.trim().toLowerCase(),
    baseHeight: input.baseHeight,
    anchorHeight: input.anchorHeight,
    claimDigest: buildJHistoryAnchorClaimDigest(input),
  },
});

export const computeJHistoryAnchorClaimDigest = (expectedJurisdictionRef: string, input: JHistoryAnchorClaimDigestInput): string => {
  const stack = parseJurisdictionStackIdentity(expectedJurisdictionRef);
  if (!stack) throw new Error(`J_ANCHOR_STACK_IDENTITY_INVALID:${expectedJurisdictionRef}`);
  const { domain, types, message } = getJHistoryAnchorClaimTypedData(stack, input);
  return ethers.TypedDataEncoder.hash(domain, types, message);
};

const normalizeRangeBlocks = (
  jurisdictionRef: string,
  blocks: readonly JurisdictionEventBlock[],
): JHistoryBlockIdentity[] => {
  let previousHeight = -1;
  return blocks.map((block) => {
    const jHeight = normalizeHeight(block.blockNumber, 'RANGE_BLOCK_HEIGHT');
    if (jHeight <= previousHeight) throw new Error('J_HISTORY_RANGE_BLOCK_ORDER_INVALID');
    previousHeight = jHeight;
    return {
      jurisdictionRef,
      jHeight,
      jBlockHash: String(block.blockHash || '').trim().toLowerCase(),
      eventsHash: normalizeRoot(block.eventsHash, 'RANGE_EVENTS_ROOT'),
      ...(block.disputeFinalizationEvidenceHash
        ? {
            disputeFinalizationEvidenceHash: normalizeRoot(
              block.disputeFinalizationEvidenceHash,
              'RANGE_EVIDENCE_ROOT',
            ),
          }
        : {}),
    };
  });
};

const RANGE_HASH_SCHEMAS = ['bytes32', 'uint64[]', 'bytes32[]', 'bytes32[]', 'bytes32[]'].map(abiSchemaFromType);

export const canonicalJEventRangeHash = (
  jurisdictionRef: string,
  blocks: readonly JurisdictionEventBlock[],
): string => {
  const identities = normalizeRangeBlocks(jurisdictionRef, blocks);
  return ethers.keccak256(encodeAbiParams(
    RANGE_HASH_SCHEMAS,
    [
      textHash(HISTORY_RANGE_BODY_DOMAIN),
      identities.map((block) => block.jHeight),
      identities.map((block) => textHash(block.jBlockHash)),
      identities.map((block) => block.eventsHash),
      identities.map((block) => block.disputeFinalizationEvidenceHash ?? ethers.ZeroHash),
    ],
  ));
};

export type JEventRangeDigestInput = {
  entityId: string;
  jurisdictionRef: string;
  signerId: string;
  baseHeight: number;
  scannedThroughHeight: number;
  tipBlockHash: string;
  eventHistoryRoot: string;
  rangeHash: string;
};

export const buildJEventRangeDigest = (input: JEventRangeDigestInput): string => {
  const baseHeight = normalizeHeight(input.baseHeight, 'BASE_HEIGHT');
  const scannedThroughHeight = normalizeHeight(input.scannedThroughHeight, 'SCANNED_HEIGHT');
  if (scannedThroughHeight <= baseHeight) throw new Error('J_HISTORY_RANGE_EMPTY');
  if (!String(input.tipBlockHash || '').trim()) throw new Error('J_HISTORY_RANGE_TIP_HASH_MISSING');
  return ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(
    ['bytes32', 'bytes32', 'bytes32', 'bytes32', 'uint64', 'uint64', 'bytes32', 'bytes32', 'bytes32'],
    [
      textHash(HISTORY_RANGE_DOMAIN),
      textHash(input.entityId),
      textHash(input.jurisdictionRef),
      textHash(input.signerId),
      baseHeight,
      scannedThroughHeight,
      textHash(input.tipBlockHash),
      normalizeRoot(input.eventHistoryRoot, 'EVENT_HISTORY_ROOT'),
      normalizeRoot(input.rangeHash, 'RANGE_ROOT'),
    ],
  ));
};

const jEventRangeTypes = {
  JEventRange: [
    { name: 'entityId', type: 'bytes32' },
    { name: 'proposer', type: 'address' },
    { name: 'baseHeight', type: 'uint256' },
    { name: 'scannedThroughHeight', type: 'uint256' },
    { name: 'rangeDigest', type: 'bytes32' },
  ],
};

/** Preserve the proposer and exact canonical range. The enclosing J-prefix
 * certificate supplies the Entity round and parent when a frame is admitted.
 */
export const getJEventRangeTypedData = (domain: DepositoryHankoDomain, input: JEventRangeDigestInput) => ({
  domain: xlnDepositoryTypedDataDomain(domain),
  types: jEventRangeTypes,
  message: {
    entityId: input.entityId,
    proposer: input.signerId,
    baseHeight: input.baseHeight,
    scannedThroughHeight: input.scannedThroughHeight,
    rangeDigest: buildJEventRangeDigest(input),
  },
});

export const computeJEventRangeDigest = (expectedJurisdictionRef: string, input: JEventRangeDigestInput): string => {
  const stack = parseJurisdictionStackIdentity(expectedJurisdictionRef);
  if (!stack) throw new Error(`J_RANGE_STACK_IDENTITY_INVALID:${expectedJurisdictionRef}`);
  const { domain, types, message } = getJEventRangeTypedData(stack, input);
  return ethers.TypedDataEncoder.hash(domain, types, message);
};
