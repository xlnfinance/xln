import { encodeCanonicalConsensusBytes } from '../../protocol/serialization/binary-codec';
import { keccakBytesHash } from '../../protocol/crypto/keccak-text';

import { LIMITS } from '../../config/constants';
import type { ConsensusConfig, EntityState, ProposalAction } from '../types';
import type { CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';
import type { EntityTx } from '../../types/entity-tx';
import { isCrossJurisdictionTerminalStatus } from '../../extensions/cross-j';
import { EntityCommandRejectionError, MalformedEntityFrameInputError } from '../tx/processing/invariant-errors';

import { assertNoConsensusVisibleHtlcPaymentSecrets } from '../../protocol/htlc/consensus-secret-guard';
import {
  crossJurisdictionRouteSigner,
  isCrossJurisdictionRouteParticipant,
} from '../../extensions/cross-j/boundary';

const ENTITY_PROPOSAL_ACTION_DOMAIN = 'xln:entity-proposal-action:v1' as const;

const safeFormatBoardValue = (value: unknown): string => {
  if (typeof value === 'symbol') return value.toString();
  if (typeof value === 'bigint') return `${value}n`;
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  try {
    return String(value).slice(0, 64);
  } catch {
    return Object.prototype.toString.call(value);
  }
};

export const canonicalEntityBoardSignerId = (
  value: unknown,
  missingCode = 'ENTITY_BOARD_SIGNER_ID_REQUIRED',
): string => {
  if (typeof value !== 'string') throw new Error(missingCode);
  const signerId = value.trim().toLowerCase();
  if (!signerId) throw new Error(missingCode);
  return signerId;
};

/**
 * Canonical board power is consensus authority. Never index config.shares with
 * a normalized signer directly: mixed-case EOAs and duplicate canonical keys
 * can otherwise turn valid members into zero-power voters or count one member
 * twice on different replay implementations.
 */
export const resolveCanonicalEntityBoardShares = (
  config: ConsensusConfig,
): Readonly<{ bySigner: ReadonlyMap<string, bigint>; total: bigint }> => {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('ENTITY_BOARD_CONFIG_INVALID');
  }
  if (!Array.isArray(config.validators)) {
    throw new Error('ENTITY_BOARD_SIZE_INVALID:not-array');
  }
  if (config.validators.length < 1 || config.validators.length > LIMITS.MAX_VALIDATORS) {
    throw new Error(`ENTITY_BOARD_SIZE_INVALID:${config.validators.length}`);
  }
  const validators = new Set<string>();
  for (let index = 0; index < config.validators.length; index += 1) {
    if (!(index in config.validators)) {
      throw new Error('ENTITY_BOARD_SIGNER_ID_REQUIRED');
    }
    const signerId = canonicalEntityBoardSignerId(config.validators[index]);
    if (validators.has(signerId)) throw new Error(`ENTITY_BOARD_DUPLICATE_VALIDATOR:${signerId}`);
    validators.add(signerId);
  }

  if (!config.shares || typeof config.shares !== 'object' || Array.isArray(config.shares)) {
    throw new Error('ENTITY_BOARD_SHARES_INVALID');
  }
  const bySigner = new Map<string, bigint>();
  for (const [rawSignerId, share] of Object.entries(config.shares)) {
    const signerId = canonicalEntityBoardSignerId(rawSignerId);
    if (bySigner.has(signerId)) throw new Error(`ENTITY_BOARD_DUPLICATE_SHARE:${signerId}`);
    if (!validators.has(signerId)) throw new Error(`ENTITY_BOARD_UNKNOWN_SHARE:${signerId}`);
    if (typeof share !== 'bigint' || share <= 0n) {
      throw new Error(`ENTITY_BOARD_SHARE_INVALID:${signerId}:${safeFormatBoardValue(share)}`);
    }
    bySigner.set(signerId, share);
  }
  for (const signerId of validators) {
    if (!bySigner.has(signerId)) throw new Error(`ENTITY_BOARD_SHARE_MISSING:${signerId}`);
  }
  const total = Array.from(bySigner.values()).reduce((sum, share) => sum + share, 0n);
  if (typeof config.threshold !== 'bigint' || config.threshold <= 0n || config.threshold > total) {
    throw new Error(`ENTITY_BOARD_THRESHOLD_INVALID:${safeFormatBoardValue(config.threshold)}:${total.toString()}`);
  }
  return { bySigner, total };
};

const protocolTxTypes = new Set<EntityTx['type']>([
  'boardHandover',
  'entityCommand',
  'runtimeOutput',
  'scheduledWake',
  'proposeAccountsNow',
  'j_event',
  'j_anchor',
  'accountInput',
]);

const individualTxTypes = new Set<EntityTx['type']>([
  'chat',
  'materializeCrossJurisdictionClear',
  'materializeCrossJurisdictionSwap',
  'propose',
  'vote',
]);

/**
 * Exact next-frame work emitted by a certified Entity frame back to itself.
 *
 * These are control continuations, not a second command lane: the producing
 * frame already committed their bytes, Runtime only carries them across its
 * WAL boundary, and every handler revalidates current state before mutation.
 * Never add ordinary user/financial commands here.
 */
const selfRuntimeContinuationTxTypes = new Set<EntityTx['type']>([
  'disputeFinalize',
  'j_abort_sent_batch',
  'j_broadcast',
  'orderbookSweepCrossJurisdiction',
  'prepareDispute',
  'processHtlcTimeouts',
  'requestCrossJurisdictionClear',
  'settle_execute',
  'settle_propose',
]);

const ENTITY_SELF_CONTINUATION_DOMAIN = 'XLN_SELF_CONTINUATION_V1';

/** Canonical commitment for one self-continuation tx emitted by a certified Entity frame. */
export const hashSelfContinuationTx = (tx: EntityTx): string =>
  keccakBytesHash(encodeCanonicalConsensusBytes({
    domain: ENTITY_SELF_CONTINUATION_DOMAIN,
    version: 1,
    tx,
  }));

/** True when an Entity output is a self-addressed control continuation bound by Entity state root. */
export const isSelfRuntimeContinuationOutput = (
  sourceEntityId: string,
  targetEntityId: string,
  txs: readonly EntityTx[] | undefined,
): boolean => {
  const source = normalizeEntityRef(sourceEntityId);
  const target = normalizeEntityRef(targetEntityId);
  if (!source || source !== target || !Array.isArray(txs) || txs.length === 0) {
    return false;
  }
  for (let index = 0; index < txs.length; index += 1) {
    if (!(index in txs)) return false;
    const tx = txs[index];
    if (!tx || typeof tx !== 'object' || typeof tx.type !== 'string') return false;
    if (!selfRuntimeContinuationTxTypes.has(tx.type)) return false;
  }
  return true;
};

const hasTxType = (tx: unknown): tx is EntityTx =>
  Boolean(tx && typeof tx === 'object' && typeof (tx as { type?: unknown }).type === 'string');

export const isEntityProtocolTx = (tx: EntityTx): boolean =>
  hasTxType(tx) && protocolTxTypes.has(tx.type);

/** Security allowlist: new EntityTx variants are collective until explicitly reviewed. */
export const isIndividualEntityCommandTx = (tx: EntityTx): boolean =>
  hasTxType(tx) && individualTxTypes.has(tx.type);

export const isCollectiveEntityActionTx = (tx: EntityTx): boolean =>
  hasTxType(tx) && !protocolTxTypes.has(tx.type) && !individualTxTypes.has(tx.type);

const assertTxBatchStructure: (txs: unknown, code: string) => asserts txs is EntityTx[] = (txs, code) => {
  if (!Array.isArray(txs) || txs.length === 0 || txs.length > LIMITS.MEMPOOL_SIZE) {
    throw new Error(`${code}_TX_COUNT_INVALID:${Array.isArray(txs) ? txs.length : 'not-array'}`);
  }
  for (const tx of txs) {
    if (!tx || typeof tx !== 'object' || typeof (tx as { type?: unknown }).type !== 'string') {
      throw new Error(`${code}_TX_INVALID`);
    }
  }
};

const assertTxBatchShape: (txs: unknown, code: string) => asserts txs is EntityTx[] = (txs, code) => {
  assertTxBatchStructure(txs, code);
  const byteLength = encodeCanonicalConsensusBytes({
    domain: ENTITY_PROPOSAL_ACTION_DOMAIN,
    txs,
  }).byteLength;
  if (byteLength > LIMITS.MAX_FRAME_SIZE_BYTES) {
    throw new Error(`${code}_BYTE_LIMIT_EXCEEDED:${byteLength}:${LIMITS.MAX_FRAME_SIZE_BYTES}`);
  }
};

const hashCollectiveEntityActionTxs = (txs: EntityTx[]): string => {
  assertNoConsensusVisibleHtlcPaymentSecrets(txs);
  assertTxBatchShape(txs, 'ENTITY_COLLECTIVE_ACTION');
  for (const tx of txs) {
    if (!isCollectiveEntityActionTx(tx)) {
      throw new Error(`ENTITY_COLLECTIVE_ACTION_TX_FORBIDDEN:${tx.type}`);
    }
  }
  return keccakBytesHash(encodeCanonicalConsensusBytes({
    domain: ENTITY_PROPOSAL_ACTION_DOMAIN,
    version: 1,
    txs,
  }));
};

export const buildEntityTransactionProposalAction = (
  txs: EntityTx[],
): Extract<ProposalAction, { type: 'entity_transaction' }> => ({
  type: 'entity_transaction',
  data: {
    version: 1,
    actionHash: hashCollectiveEntityActionTxs(txs),
    txs: structuredClone(txs),
  },
});

/** Read each own enumerable field once; an accessor could return a different value per read. */
export const snapshotOwnDataFields = (value: object, code: string): Record<string, unknown> => {
  const snapshot: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor)) throw new Error(`${code}:accessor:${key}`);
    snapshot[key] = descriptor.value;
  }
  return snapshot;
};

export const assertEntityProposalAction = (value: unknown): ProposalAction => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('ENTITY_PROPOSAL_ACTION_INVALID');
  }
  const action = snapshotOwnDataFields(value, 'ENTITY_PROPOSAL_ACTION_FIELDS_INVALID');
  if (Object.keys(action).sort().join(',') !== 'data,type') {
    throw new Error('ENTITY_PROPOSAL_ACTION_FIELDS_INVALID');
  }
  if (action['type'] === 'collective_message') {
    const data = action['data'];
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('ENTITY_PROPOSAL_MESSAGE_DATA_INVALID');
    }
    const messageData = snapshotOwnDataFields(data, 'ENTITY_PROPOSAL_MESSAGE_DATA_INVALID');
    if (Object.keys(messageData).join(',') !== 'message' || typeof messageData['message'] !== 'string') {
      throw new Error('ENTITY_PROPOSAL_MESSAGE_DATA_INVALID');
    }
    return { type: 'collective_message', data: { message: messageData['message'] } };
  }
  if (action['type'] !== 'entity_transaction') {
    throw new Error(`ENTITY_PROPOSAL_ACTION_TYPE_INVALID:${String(action['type'])}`);
  }
  const data = action['data'];
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('ENTITY_PROPOSAL_TRANSACTION_DATA_INVALID');
  }
  const txData = snapshotOwnDataFields(data, 'ENTITY_PROPOSAL_TRANSACTION_DATA_INVALID');
  const hashType = typeof txData['actionHash'];
  if (Object.keys(txData).sort().join(',') !== 'actionHash,txs,version' || txData['version'] !== 1 ||
    (hashType === 'object' && txData['actionHash'] !== null) || hashType === 'function') {
    throw new Error('ENTITY_PROPOSAL_TRANSACTION_DATA_INVALID');
  }
  // Check and hash the owned clone: cloning can drop own properties of exotic objects.
  const txs = structuredClone(txData['txs']);
  assertTxBatchStructure(txs, 'ENTITY_COLLECTIVE_ACTION');
  const actionHash = String(txData['actionHash'] ?? '')
    .trim()
    .toLowerCase();
  const computed = hashCollectiveEntityActionTxs(txs);
  if (actionHash !== computed) {
    throw new Error(`ENTITY_PROPOSAL_ACTION_HASH_MISMATCH:${actionHash || 'missing'}:${computed}`);
  }
  return { type: 'entity_transaction', data: { version: 1, actionHash, txs } };
};

export const hashEntityProposalAction = (value: unknown): string => {
  const action = assertEntityProposalAction(value);
  return keccakBytesHash(encodeCanonicalConsensusBytes({
    domain: ENTITY_PROPOSAL_ACTION_DOMAIN,
    action,
  }));
};

export const assertIndividualEntityCommandTxs = (txs: EntityTx[]): void => {
  for (const tx of txs) {
    if (!isIndividualEntityCommandTx(tx)) {
      throw new EntityCommandRejectionError(
        `ENTITY_COMMAND_COLLECTIVE_ACTION_REQUIRES_PROPOSAL:${tx.type}`,
      );
    }
    if (tx.type === 'propose') assertEntityProposalAction(tx.data.action);
  }
};

export const buildCollectiveEntityProposalTx = (proposer: string, txs: EntityTx[]): EntityTx => ({
  type: 'propose',
  data: { proposer, action: buildEntityTransactionProposalAction(txs) },
});

const normalizeEntityRef = (value: unknown): string =>
  typeof value === 'string' ? value.trim().toLowerCase() : '';

/**
 * A cross-J Runtime output that fails its route/role binding. Who caused it
 * decides the disposition in assertRuntimeOutputAuthorization: a sibling
 * Entity's output is that sender's input (typed reject of the runtimeOutput
 * tx); this Entity's own continuation is a local invariant (stays fatal).
 */
class RuntimeOutputAuthorityError extends Error {
  constructor(code: string) {
    super(code);
    this.name = 'RuntimeOutputAuthorityError';
  }
}

const routeBookOwner = (route: CrossJurisdictionSwapRoute): string =>
  normalizeEntityRef(route.bookOwnerEntityId || route.source.counterpartyEntityId || route.hubEntityId);

const requireSemanticRoute = (
  state: EntityState,
  orderId: string,
  supplied?: CrossJurisdictionSwapRoute,
): CrossJurisdictionSwapRoute => {
  const canonicalOrderId = String(orderId ?? '');
  const stored = state.crossJurisdictionSwaps?.get(canonicalOrderId);
  const route = stored ?? supplied;
  if (!route || route.orderId !== canonicalOrderId) {
    throw new RuntimeOutputAuthorityError(`RUNTIME_OUTPUT_ROUTE_MISSING:${canonicalOrderId || 'missing'}`);
  }
  if (stored && supplied) {
    const storedHash = normalizeEntityRef(stored.routeHash);
    const suppliedHash = normalizeEntityRef(supplied.routeHash);
    if (!storedHash || !suppliedHash || storedHash !== suppliedHash) {
      throw new RuntimeOutputAuthorityError(
        `RUNTIME_OUTPUT_ROUTE_HASH_MISMATCH:${canonicalOrderId}:${suppliedHash || 'missing'}:${storedHash || 'missing'}`,
      );
    }
  }
  return route;
};

const assertSemanticSource = (txType: string, source: string, expected: readonly string[]): void => {
  const allowed = new Set(expected.map(normalizeEntityRef).filter(Boolean));
  if (!allowed.has(source)) {
    throw new RuntimeOutputAuthorityError(
      `RUNTIME_OUTPUT_SEMANTIC_SOURCE_MISMATCH:${txType}:${source || 'missing'}:${Array.from(allowed).join(',') || 'none'}`,
    );
  }
};

const assertSemanticTarget = (txType: string, target: string, expected: unknown): void => {
  const canonicalExpected = normalizeEntityRef(expected);
  if (!canonicalExpected || target !== canonicalExpected) {
    throw new RuntimeOutputAuthorityError(
      `RUNTIME_OUTPUT_SEMANTIC_TARGET_MISMATCH:${txType}:${target || 'missing'}:${canonicalExpected || 'missing'}`,
    );
  }
};

const assertRuntimeCrossJSourceDispute = (
  source: string,
  target: string,
  tx: Extract<EntityTx, { type: 'disputeStart' }>,
  currentState: EntityState,
): void => {
  const routeId = String(tx.data.crossJurisdictionRouteId ?? '');
  if (!routeId) throw new RuntimeOutputAuthorityError('RUNTIME_OUTPUT_CROSS_J_DISPUTE_ROUTE_REQUIRED');
  const route = requireSemanticRoute(currentState, routeId);
  const allowedFields = new Set(['counterpartyEntityId', 'crossJurisdictionRouteId']);
  if (Object.keys(tx.data).some(field => !allowedFields.has(field))) {
    throw new RuntimeOutputAuthorityError('RUNTIME_OUTPUT_CROSS_J_DISPUTE_DATA_FORBIDDEN');
  }
  if (isCrossJurisdictionTerminalStatus(route.status) || !route.targetPull) {
    throw new RuntimeOutputAuthorityError(`RUNTIME_OUTPUT_CROSS_J_DISPUTE_ROUTE_INACTIVE:${route.orderId}:${route.status}`);
  }
  if (normalizeEntityRef(tx.data.counterpartyEntityId) !== normalizeEntityRef(route.source.counterpartyEntityId)) {
    throw new RuntimeOutputAuthorityError(
      `RUNTIME_OUTPUT_CROSS_J_DISPUTE_COUNTERPARTY_MISMATCH:` +
        `${tx.data.counterpartyEntityId}:${route.source.counterpartyEntityId}`,
    );
  }
  assertSemanticSource(tx.type, source, [route.target.counterpartyEntityId]);
  assertSemanticTarget(tx.type, target, route.source.entityId);
};

/** Verify book-owner/source-hub roles carried by certified cross-J outputs. */
const assertRuntimeBookOutputAuthority = (
  source: string,
  target: string,
  tx: EntityTx,
  currentState: EntityState,
): boolean => {
  switch (tx.type) {
    case 'admitCrossJurisdictionBookOrder': {
      const { route } = tx.data;
      assertSemanticSource(tx.type, source, [route.source.counterpartyEntityId]);
      assertSemanticTarget(tx.type, target, routeBookOwner(route));
      return true;
    }
    case 'crossJurisdictionFillNotice': {
      const route = requireSemanticRoute(currentState, tx.data.orderId);
      const sourceHub = normalizeEntityRef(route.source.counterpartyEntityId);
      if (target !== sourceHub) {
        throw new RuntimeOutputAuthorityError(`RUNTIME_OUTPUT_CROSS_J_PROGRESS_TARGET_INVALID:${target}`);
      }
      assertSemanticSource(tx.type, source, [routeBookOwner(route)]);
      return true;
    }
    default:
      return false;
  }
};

const assertRuntimeBookLifecycleAuthority = (
  source: string,
  target: string,
  tx: EntityTx,
  currentState: EntityState,
): boolean => {
  switch (tx.type) {
    case 'crossPullClose': {
      const route = requireSemanticRoute(currentState, tx.data.proof.orderId, tx.data.route);
      assertSemanticSource(tx.type, source, [route.source.counterpartyEntityId]);
      assertSemanticTarget(tx.type, target, route.target.entityId);
      if (normalizeEntityRef(tx.data.counterpartyEntityId) !== normalizeEntityRef(route.target.counterpartyEntityId)) {
        throw new RuntimeOutputAuthorityError(
          `RUNTIME_OUTPUT_CROSS_PULL_COUNTERPARTY_MISMATCH:` +
            `${tx.data.counterpartyEntityId}:${route.target.counterpartyEntityId}`,
        );
      }
      return true;
    }
    case 'removeCrossJurisdictionBookOrder': {
      const route = requireSemanticRoute(currentState, tx.data.orderId, tx.data.route);
      if (normalizeEntityRef(tx.data.sourceEntityId) !== normalizeEntityRef(route.source.entityId)) {
        throw new RuntimeOutputAuthorityError(
          `RUNTIME_OUTPUT_BOOK_SOURCE_ENTITY_MISMATCH:${tx.data.sourceEntityId}:${route.source.entityId}`,
        );
      }
      assertSemanticSource(tx.type, source, [route.source.counterpartyEntityId]);
      assertSemanticTarget(tx.type, target, routeBookOwner(route));
      return true;
    }
    case 'crossJurisdictionBookOrderRemoved': {
      const route = requireSemanticRoute(currentState, tx.data.orderId, tx.data.route);
      if (normalizeEntityRef(tx.data.sourceEntityId) !== normalizeEntityRef(route.source.entityId)) {
        throw new RuntimeOutputAuthorityError(
          `RUNTIME_OUTPUT_BOOK_REMOVAL_SOURCE_MISMATCH:${tx.data.sourceEntityId}:${route.source.entityId}`,
        );
      }
      if (normalizeEntityRef(tx.data.sourceAccountId) !== normalizeEntityRef(route.source.entityId)) {
        throw new RuntimeOutputAuthorityError(
          `RUNTIME_OUTPUT_BOOK_REMOVAL_ACCOUNT_MISMATCH:${tx.data.sourceAccountId}:${route.source.entityId}`,
        );
      }
      assertSemanticSource(tx.type, source, [routeBookOwner(route)]);
      assertSemanticTarget(tx.type, target, route.source.counterpartyEntityId);
      return true;
    }
    case 'requestCrossJurisdictionClear': {
      const route = requireSemanticRoute(currentState, tx.data.orderId, tx.data.route);
      assertSemanticSource(tx.type, source, [
        route.source.counterpartyEntityId,
        route.target.entityId,
        routeBookOwner(route),
      ]);
      assertSemanticTarget(tx.type, target, route.source.counterpartyEntityId);
      return true;
    }
    default:
      return false;
  }
};

const assertRuntimeCrossJRecoveryAuthority = (
  source: string,
  target: string,
  tx: EntityTx,
  currentState: EntityState,
): boolean => {
  switch (tx.type) {
    case 'crossJurisdictionForceSiblingDispute': {
      const route = requireSemanticRoute(currentState, tx.data.routeId);
      const edges = [
        [route.source.entityId, route.target.counterpartyEntityId, route.source.counterpartyEntityId],
        [route.source.counterpartyEntityId, route.target.entityId, route.source.entityId],
        [route.target.counterpartyEntityId, route.source.entityId, route.target.entityId],
        [route.target.entityId, route.source.counterpartyEntityId, route.target.counterpartyEntityId],
      ] as const;
      const edge = edges.find(([emitter]) => normalizeEntityRef(emitter) === source);
      if (!edge) throw new RuntimeOutputAuthorityError(`RUNTIME_OUTPUT_SIBLING_DISPUTE_SOURCE_INVALID:${source}`);
      assertSemanticTarget(tx.type, target, edge[1]);
      const observed = normalizeEntityRef(tx.data.observedCounterpartyEntityId);
      if (observed !== normalizeEntityRef(edge[2])) {
        throw new RuntimeOutputAuthorityError(`RUNTIME_OUTPUT_SIBLING_DISPUTE_OBSERVED_MISMATCH:${observed}:${edge[2]}`);
      }
      return true;
    }
    case 'crossJurisdictionSalvage': {
      const route = requireSemanticRoute(currentState, tx.data.routeId);
      if (normalizeEntityRef(tx.data.sourceEntityId) !== normalizeEntityRef(route.source.entityId)) {
        throw new RuntimeOutputAuthorityError(
          `RUNTIME_OUTPUT_SALVAGE_SOURCE_ENTITY_MISMATCH:${tx.data.sourceEntityId}:${route.source.entityId}`,
        );
      }
      if (
        normalizeEntityRef(tx.data.sourceCounterpartyEntityId) !== normalizeEntityRef(route.source.counterpartyEntityId)
      ) {
        throw new RuntimeOutputAuthorityError(
          `RUNTIME_OUTPUT_SALVAGE_SOURCE_COUNTERPARTY_MISMATCH:` +
            `${tx.data.sourceCounterpartyEntityId}:${route.source.counterpartyEntityId}`,
        );
      }
      const normalizedTarget = normalizeEntityRef(target);
      if (normalizedTarget === normalizeEntityRef(route.target.counterpartyEntityId)) {
        assertSemanticSource(tx.type, source, [route.source.entityId]);
        assertSemanticTarget(tx.type, target, route.target.counterpartyEntityId);
      } else if (normalizedTarget === normalizeEntityRef(route.source.entityId)) {
        assertSemanticSource(tx.type, source, [route.target.counterpartyEntityId]);
        assertSemanticTarget(tx.type, target, route.source.entityId);
      } else {
        throw new RuntimeOutputAuthorityError(`RUNTIME_OUTPUT_SALVAGE_TARGET_INVALID:${target}`);
      }
      return true;
    }
    case 'resolveHtlcLock': {
      const routeId = String(tx.data.crossJurisdictionRouteId ?? '');
      if (!routeId) throw new RuntimeOutputAuthorityError('RUNTIME_OUTPUT_CROSS_J_HTLC_ROUTE_REQUIRED');
      const route = requireSemanticRoute(currentState, routeId);
      assertSemanticSource(tx.type, source, [route.source.entityId]);
      assertSemanticTarget(tx.type, target, route.target.counterpartyEntityId);
      if (normalizeEntityRef(tx.data.counterpartyEntityId) !== normalizeEntityRef(route.target.entityId)) {
        throw new RuntimeOutputAuthorityError(`RUNTIME_OUTPUT_CROSS_J_HTLC_COUNTERPARTY_MISMATCH:${routeId}`);
      }
      return true;
    }
    case 'disputeStart': {
      assertRuntimeCrossJSourceDispute(source, target, tx, currentState);
      return true;
    }
    default:
      return false;
  }
};

const assertRuntimeOutputSemanticAuthority = (
  source: string,
  target: string,
  tx: EntityTx,
  currentState: EntityState,
): void => {
  // The committed source Runtime binds the emitting Entity and signer. Every
  // nested variant also binds that Entity to its economic role; a type
  // allowlist alone would let A submit bytes whose payload claims source C.
  if (assertRuntimeBookOutputAuthority(source, target, tx, currentState)) return;
  if (assertRuntimeBookLifecycleAuthority(source, target, tx, currentState)) return;
  if (assertRuntimeCrossJRecoveryAuthority(source, target, tx, currentState)) return;
  switch (tx.type) {
    case 'prepareCrossJurisdictionSwap':
      assertSemanticSource(tx.type, source, [tx.data.route.source.entityId]);
      assertSemanticTarget(tx.type, target, tx.data.route.source.counterpartyEntityId);
      return;
    case 'registerCrossJurisdictionSwap': {
      const route = tx.data.route;
      assertSemanticSource(tx.type, source, [route.source.counterpartyEntityId]);
      const sourceHub = normalizeEntityRef(route.source.counterpartyEntityId);
      const targetHub = normalizeEntityRef(route.target.entityId);
      if (target !== sourceHub && target !== targetHub) {
        throw new RuntimeOutputAuthorityError(`RUNTIME_OUTPUT_SEMANTIC_TARGET_MISMATCH:${tx.type}:${target}:${sourceHub},${targetHub}`);
      }
      return;
    }
    default:
      throw new RuntimeOutputAuthorityError(`RUNTIME_OUTPUT_SEMANTIC_VARIANT_FORBIDDEN:${tx.type}`);
  }
};

/**
 * Authorize exact self-continuations committed by a prior certified Entity frame.
 *
 * Signer/authority: `sourceSigner` must belong to the current board AND every
 * nested tx hash must exist with sufficient multiplicity in `currentState.pendingSelfContinuations`,
 * which is authenticated by the Entity state root.
 *
 * Adversarial counterexample: in a 2-of-3 board `{A, B, C}`, minority validator `C`
 * cannot fabricate an unsigned `runtimeOutput` carrying `prepareDispute`,
 * `j_abort_sent_batch`, or `settle_execute`, nor replay an already-consumed
 * continuation from an earlier height — `pendingSelfContinuations` has 0 remaining
 * slots for that exact tx hash, so authorization fails loudly.
 */
const assertSelfRuntimeContinuations = (
  source: string,
  sourceSigner: string,
  target: string,
  txs: EntityTx[],
  currentState: EntityState,
): boolean => {
  if (source !== target || !txs.every(tx => selfRuntimeContinuationTxTypes.has(tx.type))) {
    return false;
  }
  const board = resolveCanonicalEntityBoardShares(currentState.config);
  if (!board.bySigner.has(sourceSigner)) {
    throw new RuntimeOutputAuthorityError(
      `RUNTIME_OUTPUT_SOURCE_SIGNER_MISMATCH:${source}:${sourceSigner}:current-board`,
    );
  }
  const required = new Map<string, { count: number; type: EntityTx['type'] }>();
  for (const tx of txs) {
    if (protocolTxTypes.has(tx.type)) {
      throw new RuntimeOutputAuthorityError(`RUNTIME_OUTPUT_NESTED_PROTOCOL_TX_FORBIDDEN:${tx.type}`);
    }
    if (tx.type === 'requestCrossJurisdictionClear') {
      const route = currentState.crossJurisdictionSwaps?.get(tx.data.orderId);
      const expectedSourceSigner = route && crossJurisdictionRouteSigner(route, source);
      if (!route || !isCrossJurisdictionRouteParticipant(route, source)) {
        throw new RuntimeOutputAuthorityError(`RUNTIME_OUTPUT_NON_SIBLING_FORBIDDEN:${tx.type}:${source}:${target}`);
      }
      if (!expectedSourceSigner || expectedSourceSigner !== sourceSigner) {
        throw new RuntimeOutputAuthorityError(
          `RUNTIME_OUTPUT_SOURCE_SIGNER_MISMATCH:${source}:${sourceSigner}:${expectedSourceSigner || 'missing'}`,
        );
      }
      assertRuntimeOutputSemanticAuthority(source, target, tx, currentState);
    }
    const txHash = hashSelfContinuationTx(tx);
    const entry = required.get(txHash);
    required.set(txHash, { count: (entry?.count ?? 0) + 1, type: tx.type });
  }
  const committed = currentState.pendingSelfContinuations;
  for (const [txHash, need] of required) {
    const available = committed?.get(txHash) ?? 0;
    if (available < need.count) {
      throw new RuntimeOutputAuthorityError(
        `RUNTIME_OUTPUT_SELF_CONTINUATION_UNCOMMITTED:${need.type}:${txHash}:${available}<${need.count}`,
      );
    }
  }
  return true;
};

const runtimeOutputRouteId = (tx: EntityTx): string | undefined => {
  switch (tx.type) {
    case 'crossJurisdictionFillNotice':
    case 'removeCrossJurisdictionBookOrder':
    case 'requestCrossJurisdictionClear':
      return tx.data.orderId;
    case 'crossJurisdictionSalvage':
    case 'crossJurisdictionForceSiblingDispute':
      return tx.data.routeId;
    case 'resolveHtlcLock':
      return tx.data.crossJurisdictionRouteId;
    case 'disputeStart':
      return tx.data.crossJurisdictionRouteId;
    default:
      return undefined;
  }
};

const runtimeOutputSemanticRoute = (
  tx: EntityTx,
  currentState: EntityState,
): CrossJurisdictionSwapRoute | undefined => {
  const routeId = runtimeOutputRouteId(tx);
  if (routeId) return currentState.crossJurisdictionSwaps?.get(routeId);
  if ('data' in tx && tx.data && typeof tx.data === 'object' && 'route' in tx.data) {
    return (tx.data as { route?: CrossJurisdictionSwapRoute }).route;
  }
  return undefined;
};

const assertSiblingRuntimeOutputs = (
  source: string,
  sourceSigner: string,
  target: string,
  txs: EntityTx[],
  currentState: EntityState,
): void => {
  if (
    source === target &&
    !txs.every(
      tx =>
        tx.type === 'registerCrossJurisdictionSwap' &&
        normalizeEntityRef(tx.data.route.source.counterpartyEntityId) === source,
    )
  ) {
    throw new RuntimeOutputAuthorityError(`RUNTIME_OUTPUT_SELF_FORBIDDEN:${source}:${txs.map(tx => tx.type).join(',')}`);
  }
  for (const tx of txs) {
    if (protocolTxTypes.has(tx.type)) {
      throw new RuntimeOutputAuthorityError(`RUNTIME_OUTPUT_NESTED_PROTOCOL_TX_FORBIDDEN:${tx.type}`);
    }
    const semanticRoute = runtimeOutputSemanticRoute(tx, currentState);
    if (
      !semanticRoute ||
      !isCrossJurisdictionRouteParticipant(semanticRoute, source) ||
      !isCrossJurisdictionRouteParticipant(semanticRoute, target)
    ) {
      throw new RuntimeOutputAuthorityError(`RUNTIME_OUTPUT_NON_SIBLING_FORBIDDEN:${tx.type}:${source}:${target}`);
    }
    const expectedSourceSigner = crossJurisdictionRouteSigner(semanticRoute, source);
    if (!expectedSourceSigner || expectedSourceSigner !== sourceSigner) {
      throw new RuntimeOutputAuthorityError(
        `RUNTIME_OUTPUT_SOURCE_SIGNER_MISMATCH:${source}:${sourceSigner}:` +
          `${expectedSourceSigner || 'missing'}`,
      );
    }
    assertRuntimeOutputSemanticAuthority(source, target, tx, currentState);
  }
};

export const assertRuntimeOutputAuthorization = (
  sourceEntityId: string,
  sourceSignerId: string,
  targetEntityId: string,
  txs: EntityTx[],
  currentState: EntityState,
): void => {
  const source = normalizeEntityRef(sourceEntityId);
  const sourceSigner = normalizeEntityRef(sourceSignerId);
  const target = normalizeEntityRef(targetEntityId);
  if (!source || !sourceSigner || !target || target !== normalizeEntityRef(currentState.entityId)) {
    throw new Error(`RUNTIME_OUTPUT_TARGET_MISMATCH:${target || 'missing'}:${currentState.entityId}`);
  }
  if (txs.length === 0) throw new Error('RUNTIME_OUTPUT_TXS_MISSING');
  if (assertSelfRuntimeContinuations(source, sourceSigner, target, txs, currentState)) return;
  try {
    assertSiblingRuntimeOutputs(source, sourceSigner, target, txs, currentState);
  } catch (error) {
    // A peer's output naming an unknown/retired route or the wrong role, or a
    // late honest notice for a route this Entity already closed: reject and
    // evict exactly this runtimeOutput tx, never halt the receiving Runtime.
    if (error instanceof RuntimeOutputAuthorityError) {
      throw new MalformedEntityFrameInputError('runtimeOutput', error.message);
    }
    throw error;
  }
};
