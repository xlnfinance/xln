import { encodeCanonicalConsensusBytes } from '../../protocol/serialization/binary-codec';
import type { EntityTx } from '../../types/entity-tx';
import type { JurisdictionEventData } from '../../types/jurisdiction-events';

export const MAX_ENTITY_FRAME_J_RANGE_BYTES = 10 * 1024 * 1024;

const J_RANGE_FRAME_PAYLOAD_DOMAIN = 'xln.entity-frame.j-range-payload.v1';
const ZERO_ACCOUNT_SIGNATURE = `0x${'00'.repeat(65)}`;

export type JRangeBody = Pick<
  JurisdictionEventData,
  | 'jurisdictionRef'
  | 'baseHeight'
  | 'scannedThroughHeight'
  | 'tipBlockHash'
  | 'eventHistoryRoot'
  | 'rangeHash'
  | 'blocks'
>;

const jRangeBody = (data: JRangeBody): JRangeBody => ({
  jurisdictionRef: data.jurisdictionRef,
  baseHeight: data.baseHeight,
  scannedThroughHeight: data.scannedThroughHeight,
  tipBlockHash: data.tipBlockHash,
  eventHistoryRoot: data.eventHistoryRoot,
  rangeHash: data.rangeHash,
  blocks: data.blocks,
});

const safeErrorValue = (value: unknown): string => {
  if (typeof value === 'symbol') return value.toString();
  try {
    return String(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
};

const jRangeTxs = (txs: readonly EntityTx[]): Array<Extract<EntityTx, { type: 'j_event' }>> => {
  if (!Array.isArray(txs)) throw new Error('J_RANGE_FRAME_TXS_INVALID');
  const out: Array<Extract<EntityTx, { type: 'j_event' }>> = [];
  for (let index = 0; index < txs.length; index += 1) {
    if (!(index in txs)) throw new Error(`J_RANGE_FRAME_TX_SPARSE:${index}`);
    const tx = txs[index];
    if (!tx || typeof tx !== 'object') throw new Error(`J_RANGE_FRAME_TX_INVALID:${index}`);
    if (tx.type === 'j_event') out.push(tx as Extract<EntityTx, { type: 'j_event' }>);
  }
  return out;
};

/** Body-only measurement is exposed for boundary tests and pre-sign analysis. */
export const canonicalJRangeBodiesByteLength = (ranges: readonly JRangeBody[]): number =>
  encodeCanonicalConsensusBytes({
      domain: J_RANGE_FRAME_PAYLOAD_DOMAIN,
      version: 1,
      ranges: ranges.map(jRangeBody),
    }).byteLength;

const canonicalJEventDataPayloadByteLength = (ranges: readonly JurisdictionEventData[]): number =>
  encodeCanonicalConsensusBytes({
      domain: J_RANGE_FRAME_PAYLOAD_DOMAIN,
      version: 1,
      ranges,
    }).byteLength;

export const canonicalEntityFrameJRangePayloadByteLength = (txs: readonly EntityTx[]): number =>
  canonicalJEventDataPayloadByteLength(jRangeTxs(txs).map(tx => tx.data));

const assertValidRangeSpan = (range: JRangeBody): void => {
  if (!range || typeof range !== 'object') {
    throw new Error('J_RANGE_FRAME_RANGE_INVALID');
  }
  const baseHeight = range.baseHeight;
  const scannedThroughHeight = range.scannedThroughHeight;
  if (typeof baseHeight !== 'number' || !Number.isSafeInteger(baseHeight) || baseHeight < 0) {
    throw new Error(`J_RANGE_FRAME_BASE_HEIGHT_INVALID:${safeErrorValue(baseHeight)}`);
  }
  if (
    typeof scannedThroughHeight !== 'number' ||
    !Number.isSafeInteger(scannedThroughHeight) ||
    scannedThroughHeight <= baseHeight
  ) {
    throw new Error(`J_RANGE_FRAME_SCANNED_HEIGHT_INVALID:${safeErrorValue(scannedThroughHeight)}`);
  }
};

const assertValidRangeSpans = (ranges: readonly JRangeBody[]): void => {
  if (!Array.isArray(ranges)) throw new Error('J_RANGE_FRAME_RANGES_INVALID');
  for (let index = 0; index < ranges.length; index += 1) {
    if (!(index in ranges)) throw new Error(`J_RANGE_FRAME_RANGE_SPARSE:${index}`);
    assertValidRangeSpan(ranges[index] as JRangeBody);
  }
};

const getJEventDataBudgetError = (ranges: readonly JurisdictionEventData[]): string | null => {
  assertValidRangeSpans(ranges);
  const byteLength = canonicalJEventDataPayloadByteLength(ranges);
  return byteLength > MAX_ENTITY_FRAME_J_RANGE_BYTES
    ? `J_RANGE_FRAME_BYTE_LIMIT_EXCEEDED:${byteLength}:${MAX_ENTITY_FRAME_J_RANGE_BYTES}`
    : null;
};

const signedRangeCandidate = (claim: JRangeBody, proposerSignerId: string): JurisdictionEventData => ({
  from: proposerSignerId.trim().toLowerCase(),
  signature: ZERO_ACCOUNT_SIGNATURE,
  observedAt: claim.scannedThroughHeight,
  ...jRangeBody(claim),
});

/**
 * Prefix voters do not yet know which board member will propose the frame.
 * Reserve the exact authentication envelope for every eligible proposer and
 * enforce the largest canonical encoding. Signature bytes are fixed-width;
 * their value cannot change the encoded length.
 */
export const getJRangeClaimsProposableBudgetError = (
  claims: readonly JRangeBody[],
  proposerSignerIds: readonly string[],
): string | null => {
  assertValidRangeSpans(claims);
  if (!Array.isArray(proposerSignerIds) || proposerSignerIds.length === 0) {
    throw new Error('J_RANGE_FRAME_PROPOSER_SET_EMPTY');
  }
  // Only `from` varies by proposer. Select its largest exact canonical string
  // once; re-encoding a near-10-MiB body for every validator is avoidable DoS.
  const signerByteLength = (signerId: string): number =>
    encodeCanonicalConsensusBytes(signerId.trim().toLowerCase()).byteLength;
  let longestSigner: string | undefined;
  let longestSignerBytes = -1;
  for (let index = 0; index < proposerSignerIds.length; index += 1) {
    if (!(index in proposerSignerIds)) {
      throw new Error(`J_RANGE_FRAME_PROPOSER_SPARSE:${index}`);
    }
    const candidate = proposerSignerIds[index];
    if (typeof candidate !== 'string' || candidate.trim().length === 0) {
      throw new Error(`J_RANGE_FRAME_PROPOSER_INVALID:${index}`);
    }
    const candidateBytes = signerByteLength(candidate);
    if (candidateBytes > longestSignerBytes) {
      longestSigner = candidate;
      longestSignerBytes = candidateBytes;
    }
  }
  if (longestSigner === undefined) throw new Error('J_RANGE_FRAME_PROPOSER_SET_EMPTY');
  const maxByteLength = canonicalJEventDataPayloadByteLength(
    claims.map(claim => signedRangeCandidate(claim, longestSigner)),
  );
  return maxByteLength > MAX_ENTITY_FRAME_J_RANGE_BYTES
    ? `J_RANGE_FRAME_BYTE_LIMIT_EXCEEDED:${maxByteLength}:${MAX_ENTITY_FRAME_J_RANGE_BYTES}`
    : null;
};

export const getEntityFrameJRangeBudgetError = (txs: readonly EntityTx[]): string | null =>
  getJEventDataBudgetError(jRangeTxs(txs).map(tx => tx.data));

export const assertEntityFrameJRangeBudget = (txs: readonly EntityTx[]): void => {
  const error = getEntityFrameJRangeBudgetError(txs);
  if (error) throw new Error(error);
};

export type JRangeBudgetedEntityTxSelection = {
  txs: EntityTx[];
  deferredJRangeCount: number;
};

/**
 * Selects an atomic ordered prefix of the Entity mempool. A range is never
 * rewritten or split. Once a range exceeds the aggregate budget, the complete
 * transaction suffix stays queued: applying later transactions first would
 * reorder the WAL across frames and can change financial state. If one range
 * cannot fit an otherwise empty frame, retrying it can never make progress, so
 * fail loud.
 */
export const selectEntityTxsWithinJRangeBudget = (txs: readonly EntityTx[]): JRangeBudgetedEntityTxSelection => {
  const selected: EntityTx[] = [];
  const selectedRanges: Array<Extract<EntityTx, { type: 'j_event' }>> = [];
  let deferTransactionSuffix = false;
  let deferredJRangeCount = 0;

  if (!Array.isArray(txs)) throw new Error('J_RANGE_FRAME_TXS_INVALID');
  for (let index = 0; index < txs.length; index += 1) {
    if (!(index in txs)) throw new Error(`J_RANGE_FRAME_TX_SPARSE:${index}`);
    const tx = txs[index];
    if (!tx || typeof tx !== 'object') throw new Error(`J_RANGE_FRAME_TX_INVALID:${index}`);
    if (deferTransactionSuffix) {
      if (tx.type === 'j_event') deferredJRangeCount += 1;
      continue;
    }
    if (tx.type !== 'j_event') {
      selected.push(tx);
      continue;
    }
    const individualError = getEntityFrameJRangeBudgetError([tx]);
    if (individualError) throw new Error(`J_RANGE_SINGLE_RANGE_UNPROPOSABLE:${individualError}`);
    const aggregateError = getEntityFrameJRangeBudgetError([...selectedRanges, tx]);
    if (aggregateError) {
      deferTransactionSuffix = true;
      deferredJRangeCount += 1;
      continue;
    }
    selected.push(tx);
    selectedRanges.push(tx);
  }

  return { txs: selected, deferredJRangeCount };
};
