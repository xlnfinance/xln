import type { AccountInput, AccountFrame, AccountReplica, AccountTx } from '../../../types/account';
import {
  assertPeerInputBytes,
  assertRuntimeMempoolCapacity,
  chargeQueuedPeerInputs,
  peerInputShare,
  requireRuntimeMempool,
  type RuntimeInputQueueOptions,
} from '../../mempool/input-queue';
import { isInboundReleaseStopped, silentEntityIds, touchesSilentEntity } from '../../replica/lifecycle';
import type { EntityInput, EntityReplica } from '../../../entity/types';
import type { DeliverableEntityInput, RuntimeReplica, RoutedEntityInput, RuntimeEntityInputsEnvelope, RuntimeTx } from '../../types';
import type { JInput } from '../../../jurisdiction/machine/input';
import type { EntityTx } from '../../../types/entity-tx';
import type { CrossJurisdictionOpeningRefusal, CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import type { Profile } from '../../../entity/profile';
import type { RuntimeOutputRoutingDeps } from './output-routing';
import {
  extractCrossJurisdictionRouteFromTx,
  isCrossJurisdictionIntraRuntimeTx,
} from '../../../extensions/cross-j/boundary';
import { getEffectiveEntityInputTxs } from '../../../entity/consensus/output/envelope';
import { normalizeRuntimeId } from '../../../protocol/identity/runtime-id';
import { advanceEntityCommandNonce, assertSignedEntityCommand } from '../../../entity/command';
import { senderAccountForOutput } from '../identity';
import { resolveSignerBoundRuntime } from '../readiness';
import { validateDeliverableEntityInput } from './routing-validation';
import { openAccountProposal } from '../../../account/consensus/dispute/policy';
import { accountInputAck, accountInputOpeningRefusal, accountInputProposal } from '../../../account/consensus/flush';
import { isCrossJOpeningAccountTx } from '../../../account/consensus/dispute/deadline-policy';
import { verifyAccountFrameHashMatches } from '../../../account/consensus/frame/hash';
import { isValidPeerHankoForHashSync } from '../../../hanko/signing';
import { safeStringify } from '../../../protocol/serialization';
import { cloneCrossJurisdictionRoute, crossJurisdictionLegPull, getCrossJurisdictionCommittedProofRatio } from '../../../extensions/cross-j';
import { verifyHashLadderBinary } from '../../../protocol/htlc/hash-ladder';
import { validatePreparedCrossJurisdictionRoute } from '../../../extensions/cross-j/prepared-route';
import { isCrossJOpeningLate } from '../../../extensions/cross-j/deadlines';
import { assertRuntimeEntityInputsEnvelopeSource } from '../../admit/entity-input-envelope-auth.ts';
import { traceAccountDeliveryHop } from '../../../support/performance/account-delivery-trace';
import { resolveBoardSeatRuntimeId } from './board-seat.ts';
import { assertCrossJLocalOwnerCohort, assertInboundCrossJRuntimeTopology } from './cross-j-topology.ts';

type RuntimeLifecycleState = NonNullable<RuntimeReplica['infrastructure']>;

export type RuntimeInboundEntityInputOptions = {
  /** The transport accepted this exact input before persistence quiescing began. */
  acceptedBeforeQuiesce?: boolean;
  /** Caller already verified envelope sourceSignature for this transport `from`. */
  envelopeSourceVerified?: boolean;
  /** Caller already ran validateDeliverableEntityInput on every envelope input. */
  entityInputsValidated?: boolean;
  /** Size of the received message; without it the inputs are measured. */
  wireBytes?: number;
};

export type RuntimeEntityRoutingDeps = {
  ensureRuntimeInfrastructure(env: RuntimeReplica): RuntimeLifecycleState;
  enqueueRuntimeInputs(
    env: RuntimeReplica,
    inputs?: EntityInput[],
    runtimeTxs?: RuntimeTx[],
    jInputs?: JInput[],
    ingressTimestamp?: number,
    options?: RuntimeInputQueueOptions,
  ): void;
  hasLocalSignerForEntity(env: RuntimeReplica, entityId: string): boolean;
  hasLocalSignerForEntitySigner(env: RuntimeReplica, entityId: string, signerId: string): boolean;
  resolveSoleLocalSignerForEntity(env: RuntimeReplica, entityId: string): string | null;
  getP2P: RuntimeOutputRoutingDeps['getP2P'];
};

type RuntimeInboundEntityInputResult =
  | { kind: 'queued' }
  | { kind: 'ignored' };

export type RuntimeInboundEntityInputsResult = {
  kind: 'queued' | 'ignored';
  queuedInputs: RoutedEntityInput[];
};

type RuntimeInboundEntityInputValidation =
  | { kind: 'accepted' }
  | { kind: 'ignored' };

export const normalizeEntityKey = (value: string): string => String(value || '').toLowerCase();
const normalizeNonEmptyHex = (value: string | undefined): string =>
  typeof value === 'string' && /^0x[0-9a-fA-F]+$/.test(value) ? value.toLowerCase() : '';
const COMMITTED_CROSS_J_ROUTE_STATUSES = new Set<CrossJurisdictionSwapRoute['status']>([
  'resting', 'partially_filled', 'clear_requested', 'clearing', 'settled', 'cancelled',
]);
const RUNTIME_HINT_TTL_MS = 60_000;

const admissionKey = (orderId: string, routeHash: string): string =>
  `${String(orderId || '').trim()}\u0000${String(routeHash || '').trim().toLowerCase()}`;

const admissionOriginKey = (input: RoutedEntityInput): string => {
  if (!input.from) return 'local';
  const runtimeId = normalizeRuntimeId(input.from);
  return runtimeId ? `remote:${runtimeId}` : 'remote:missing';
};

// This key crosses the runtime boundary inside the atomic envelope. Transport
// provenance is deliberately checked beside it, not encoded into it: the same
// cohort is "local" at the sender and "remote:<sender>" at the receiver.
const admissionPairKey = (routeKeys: readonly string[]): string =>
  [...routeKeys].sort().join('\u0001');

const exactAdmissionPairKey = (
  routeKeys: readonly string[],
  phase: 'proposal' | 'ack',
): string => `${phase}\u0000${admissionPairKey(routeKeys)}`;

const sameSourceRuntimeFrame = (
  source: RoutedEntityInput,
  target: RoutedEntityInput,
): boolean => {
  const sourceFrame = source.sourceRuntimeFrame;
  const targetFrame = target.sourceRuntimeFrame;
  if (!sourceFrame || !targetFrame) return true;
  return sourceFrame.height === targetFrame.height &&
    sourceFrame.timestamp === targetFrame.timestamp;
};

const requireIndexedInput = <T extends RoutedEntityInput>(
  inputs: readonly T[],
  index: number,
): T => {
  const input = inputs[index];
  if (!input) throw new Error(`CROSS_J_INPUT_INDEX_OUT_OF_RANGE:${index}`);
  return input;
};

const targetsDistinctSiblingEntities = (
  inputs: readonly RoutedEntityInput[],
  leftIndex: number,
  rightIndex: number,
): boolean => normalizeEntityKey(requireIndexedInput(inputs, leftIndex).entityId) !==
  normalizeEntityKey(requireIndexedInput(inputs, rightIndex).entityId);

type CrossJPullTx = Extract<AccountTx, { type: 'cross_pull_lock' }>;

const crossPulls = (
  accountTxs: readonly AccountTx[],
  leg: 'source' | 'target',
): CrossJPullTx[] =>
  accountTxs.filter((tx): tx is CrossJPullTx =>
    tx.type === 'cross_pull_lock' && tx.data.leg === leg);

const crossPullKey = ({ data: { route } }: CrossJPullTx): string =>
  `open\u0000${admissionKey(route.orderId, route.routeHash ?? '')}`;

type CrossJCloseTx = Extract<AccountTx, { type: 'cross_pull_close' }>;

const crossCloses = (
  accountTxs: readonly AccountTx[],
  leg: 'source' | 'target',
): CrossJCloseTx[] =>
  accountTxs.filter((tx): tx is CrossJCloseTx =>
    tx.type === 'cross_pull_close' && tx.data.crossJurisdiction?.leg === leg);

const crossJOrderId = (tx: AccountTx): string | undefined =>
  tx.type === 'cross_pull_lock' ? tx.data.route.orderId
    : tx.type === 'cross_pull_close' ? tx.data.crossJurisdiction.orderId
      : undefined;

/** Both legs of one close name the same order and carry the same ladder opening. */
const crossCloseKey = ({ data: { crossJurisdiction, binary } }: CrossJCloseTx): string =>
  `close\u0000${admissionKey(crossJurisdiction.orderId, crossJurisdiction.routeHash)}\u0000${binary}`;

const effectiveAccountInputs = (input: RoutedEntityInput): AccountInput[] =>
  getEffectiveEntityInputTxs(input).flatMap(tx => tx.type === 'accountInput' ? [tx.data] : []);

const findInputReplica = (
  env: RuntimeReplica,
  input: RoutedEntityInput,
): EntityReplica | null =>
  env.state.eReplicas.get(
    `${normalizeEntityKey(input.entityId)}:${normalizeEntityKey(input.signerId)}`,
  ) ?? null;

const findReplicaAccount = (
  env: RuntimeReplica,
  input: RoutedEntityInput,
  counterpartyId: string,
) => {
  const replica = findInputReplica(env, input);
  if (!replica) return null;
  return replica.state.accounts.get(normalizeEntityKey(counterpartyId)) ?? null;
};

const ancestorPullLegMatchesEntity = (
  stored: CrossJurisdictionSwapRoute,
  leg: 'source' | 'target',
  entityId: string,
  counterpartyId: string,
): boolean => {
  if (!stored.source || !stored.target) return false;
  const self = normalizeEntityKey(entityId);
  const peer = normalizeEntityKey(counterpartyId);
  return leg === 'source'
    ? normalizeEntityKey(stored.source.entityId) === self &&
      normalizeEntityKey(stored.source.counterpartyEntityId) === peer
    : normalizeEntityKey(stored.target.counterpartyEntityId) === self &&
      normalizeEntityKey(stored.target.entityId) === peer;
};

/** The terms of an order and both of its Pulls. */
const openingTerms = ({ source, target, createdAt, sourceSignerId, sourceHubSignerId, targetHubSignerId, targetSignerId,
  sourcePull, targetPull }: CrossJurisdictionSwapRoute): string => safeStringify([source, target, createdAt, sourceSignerId,
  sourceHubSignerId, targetHubSignerId, targetSignerId, sourcePull, targetPull]);

const ancestorPullLockCommitted = (
  replica: EntityReplica,
  counterpartyId: string,
  tx: Extract<AccountTx, { type: 'cross_pull_lock' }>,
): boolean => {
  const { leg, route } = tx.data;
  if (leg !== 'source' && leg !== 'target') return false;
  const stored = replica.state.crossJurisdictionSwaps?.get(route.orderId);
  if (!stored || !COMMITTED_CROSS_J_ROUTE_STATUSES.has(stored.status)) return false;
  if (!ancestorPullLegMatchesEntity(stored, leg, replica.state.entityId, counterpartyId)) return false;
  // The peer writes the route hash of its copy, and the hash does not cover the Pulls: every term must be the committed one.
  const routeHash = normalizeNonEmptyHex(stored.routeHash);
  return Boolean(routeHash && crossJurisdictionLegPull(stored, leg)) && normalizeNonEmptyHex(route.routeHash) === routeHash &&
    openingTerms(route) === openingTerms(stored);
};

const ancestorPullCloseCommitted = (
  replica: EntityReplica,
  account: AccountReplica,
  counterpartyId: string,
  tx: CrossJCloseTx,
): boolean => {
  const { pullId, crossJurisdiction: binding, binary } = tx.data;
  if (account.state.pulls?.has(pullId)) return false;
  const stored = replica.state.crossJurisdictionSwaps?.get(binding.orderId);
  if (!stored || !COMMITTED_CROSS_J_ROUTE_STATUSES.has(stored.status)) return false;
  const { leg } = binding;
  const pull = crossJurisdictionLegPull(stored, leg);
  const routeHash = normalizeNonEmptyHex(stored.routeHash);
  if (!pull || pull.pullId !== pullId || !routeHash || normalizeNonEmptyHex(binding.routeHash) !== routeHash) return false;
  if (!ancestorPullLegMatchesEntity(stored, leg, replica.state.entityId, counterpartyId)) return false;
  try {
    return verifyHashLadderBinary(pull, binary).fillRatio === getCrossJurisdictionCommittedProofRatio(stored);
  } catch {
    // The peer chooses `binary`: a wrong opening never committed here.
    return false;
  }
};

const ancestorFrameTxsAllCommitted = (
  replica: EntityReplica,
  account: AccountReplica,
  counterpartyId: string,
  accountTxs: readonly AccountTx[],
): boolean => {
  if (accountTxs.length === 0 || !accountTxs.every(tx => Boolean(tx && typeof tx === 'object'))) return false;
  const locks = accountTxs.filter((tx): tx is Extract<AccountTx, { type: 'cross_pull_lock' }> => tx.type === 'cross_pull_lock');
  const closes = accountTxs.filter((tx): tx is CrossJCloseTx => tx.type === 'cross_pull_close');
  if ((locks.length > 0) === (closes.length > 0)) return false;
  return accountTxs.every(tx => {
    if (tx.type === 'cross_pull_lock') return ancestorPullLockCommitted(replica, counterpartyId, tx);
    if (tx.type === 'cross_pull_close') return ancestorPullCloseCommitted(replica, account, counterpartyId, tx);
    return false;
  });
};

type ProposalCommitmentStatus = 'uncommitted' | 'current' | 'ancestor';

// Security invariant (network transport replay, zero state mutation):
// Ancestor recognition (`0 < height < account.currentHeight`) requires:
// (1) exact `currentHeight === currentFrame.height` agreement with Stage 1,
// (2) no bundled live ACK (`ack.height < proposal.frame.height`),
// (3) full Merkle frame-hash match (`verifyAccountFrameHashMatches`),
// (4) cryptographic Hub Hanko signature verification (`isValidPeerHankoForHashSync`),
// (5) every tx in the frame matching a committed route/pull/close on this replica.
// Stripping the atomic marker on a coherent 2-leg committed pair lets Stage 1
// `handleReplayOrObsoleteAccountInput` / `handleStaleIncomingFrame` drop stale frames
// with zero state changes and zero proposal ACKs on ancestor legs (a `'current'`
// leg in a mixed pair retains its existing duplicate-ACK behavior). Counterexample: forged Hanko,
// tampered stateHash/tx/amount/fillRatio, or a bundled live ACK returns
// `'uncommitted'` and still raises a structural mismatch incident.
const isVerifiedStaleOrCurrentProposal = (
  env: RuntimeReplica,
  replica: EntityReplica,
  account: AccountReplica,
  accountInput: AccountInput,
): boolean => {
  const proposal = accountInputProposal(accountInput);
  if (!proposal || !proposal.frame || !Array.isArray(proposal.frame.accountTxs)) return false;
  if (!Number.isSafeInteger(account.currentHeight) || account.currentHeight !== account.currentFrame.height) return false;
  const height = proposal.frame.height;
  if (!Number.isSafeInteger(height) || height <= 0 || height > account.currentHeight) return false;
  const ack = accountInputAck(accountInput);
  if (ack && (!Number.isSafeInteger(ack.height) || ack.height < 0 || ack.height >= height)) return false;
  if (!verifyAccountFrameHashMatches(proposal.frame)) return false;
  return Boolean(proposal.frameHanko && isValidPeerHankoForHashSync(
    proposal.frameHanko, proposal.frame.stateHash, accountInput.fromEntityId, env, replica.state,
  ));
};

const proposalCommitmentStatus = (
  env: RuntimeReplica,
  input: RoutedEntityInput,
  accountInput: AccountInput,
): ProposalCommitmentStatus => {
  const proposal = accountInputProposal(accountInput);
  if (!proposal || !proposal.frame) return 'uncommitted';
  const replica = findInputReplica(env, input);
  const account = replica?.state.accounts.get(normalizeEntityKey(accountInput.fromEntityId)) ?? null;
  if (!replica || !account) return 'uncommitted';
  if (account.currentFrame.height === proposal.frame.height) {
    return String(account.currentFrame.stateHash || '').toLowerCase() ===
      String(proposal.frame.stateHash || '').toLowerCase()
      ? 'current'
      : 'uncommitted';
  }
  if (!Number.isSafeInteger(proposal.frame.height) || proposal.frame.height <= 0 ||
    proposal.frame.height >= account.currentFrame.height) return 'uncommitted';
  if (!isVerifiedStaleOrCurrentProposal(env, replica, account, accountInput)) return 'uncommitted';
  return ancestorFrameTxsAllCommitted(replica, account, accountInput.fromEntityId, proposal.frame.accountTxs)
    ? 'ancestor'
    : 'uncommitted';
};

/** Both legs of one opening carry the same route, and each creates its own Pull of it. */
const pairedPullListsMatch = (
  sourcePulls: readonly CrossJPullTx[],
  targetPulls: readonly CrossJPullTx[],
): boolean => {
  const targetRoutes = targetPulls.map(({ data }) => safeStringify(data.route));
  return sourcePulls.length === targetPulls.length &&
    sourcePulls.every(({ data }) => targetRoutes.includes(safeStringify(data.route)));
};

const pairedCloseListsMatch = (
  sourceCloses: readonly CrossJCloseTx[],
  targetCloses: readonly CrossJCloseTx[],
): boolean => {
  const targetKeys = targetCloses.map(crossCloseKey);
  return sourceCloses.length === targetCloses.length &&
    sourceCloses.every(sourceClose => targetKeys.includes(crossCloseKey(sourceClose)));
};

type CrossJAccountInputPair = {
  pairKey: string;
  phase: 'proposal' | 'ack';
  sourceInputIndex: number;
  targetInputIndex: number;
  sourceAccountFrame: CrossJAccountFrameExpectation;
  targetAccountFrame: CrossJAccountFrameExpectation;
};

type CrossJAccountFrameExpectation = {
  entityId: string;
  signerId: string;
  counterpartyEntityId: string;
  height: number;
  stateHash: string;
};

type CrossJAccountInputPairSelection = {
  inputs: RoutedEntityInput[];
  pairs: CrossJAccountInputPair[];
  rejectedLegs: CrossJRejectedAccountInput[];
};

/**
 * Why one leg was dropped. A leg reaches `rejectedInputIndexes` through three
 * independent paths and the operator cannot tell them apart from the outside:
 * `unpaired` means no sibling candidate matched, `candidate-invalid` means the
 * leg itself failed admission before matching was attempted, `pair-match-failed`
 * means both legs were individually admissible but the cohort did not match, and
 * `atomic-group-invalid` means the leg carried an atomicCrossJurisdictionPair
 * marker whose declared cohort did not survive. Reporting one assumed cause for
 * all four sends every investigation to the wrong layer.
 */
type CrossJRejectedAccountInputReason =
  | 'unpaired'
  | 'multiple-candidates-per-input'
  | 'candidate-invalid'
  | 'pair-match-failed'
  | 'atomic-group-invalid';

type CrossJRejectedAccountInput = {
  inputIndex: number;
  accountInput: AccountInput;
  reason: CrossJRejectedAccountInputReason;
  /** Sub-causes when `reason` is 'candidate-invalid'; empty otherwise. */
  detail: string[];
};

type PotentialCrossJAccountInputPair = {
  pairKey: string;
  sourceInputIndex: number;
  targetInputIndex: number;
};

type PotentialCrossJAccountInputPairOptions = {
  /**
   * Sender-side Account legs may be certified by sibling Entities in adjacent
   * Runtime frames. They remain private in the durable outbox until the exact
   * structural pair exists, then transport gives both one envelope frame.
   * Inbound selection must keep the default and require that shared envelope.
   */
  allowDifferentSourceRuntimeFrames?: boolean;
};

type CrossJAdmissionFrameCandidate = {
  inputIndex: number;
  pairKey: string;
  originKey: string;
  phase: 'proposal' | 'ack';
  accountInput: AccountInput;
  frame: AccountFrame;
  sourcePulls: CrossJPullTx[];
  targetPulls: CrossJPullTx[];
  sourceCloses: CrossJCloseTx[];
  targetCloses: CrossJCloseTx[];
  alreadyCommitted: boolean;
  ancestorCommitted: boolean;
  valid: boolean;
  /**
   * Which of the validity conditions failed, empty when the candidate is valid.
   */
  invalidReasons: string[];
};

type CrossJFrameLegs = Pick<
  CrossJAdmissionFrameCandidate,
  'sourcePulls' | 'targetPulls' | 'sourceCloses' | 'targetCloses' | 'valid' | 'invalidReasons'
> & { routeKeys: string[] };

/** The cross-market work of one Account frame, or null. One order appears in it once. */
const readCrossJFrameLegs = (accountTxs: readonly AccountTx[]): CrossJFrameLegs | null => {
  const [sourcePulls, targetPulls] = [crossPulls(accountTxs, 'source'), crossPulls(accountTxs, 'target')];
  const [sourceCloses, targetCloses] = [crossCloses(accountTxs, 'source'), crossCloses(accountTxs, 'target')];
  const routeKeys = [
    ...[...sourcePulls, ...targetPulls].map(crossPullKey),
    ...[...sourceCloses, ...targetCloses].map(crossCloseKey),
  ];
  if (routeKeys.length === 0) return null;
  const valid = new Set(routeKeys).size === routeKeys.length;
  return {
    sourcePulls, targetPulls, sourceCloses, targetCloses, routeKeys,
    valid, invalidReasons: valid ? [] : ['duplicate-route-key'],
  };
};

const buildCrossJProposalFrameCandidate = (
  input: RoutedEntityInput,
  inputIndex: number,
  accountInput: AccountInput,
): CrossJAdmissionFrameCandidate | null => {
  const proposal = accountInputProposal(accountInput);
  if (!proposal) return null;
  const legs = readCrossJFrameLegs(proposal.frame.accountTxs);
  if (!legs) return null;
  const { routeKeys, ...frameLegs } = legs;
  return {
    inputIndex,
    pairKey: exactAdmissionPairKey(routeKeys, 'proposal'),
    originKey: admissionOriginKey(input),
    phase: 'proposal',
    accountInput,
    frame: proposal.frame,
    ...frameLegs,
    alreadyCommitted: false,
    ancestorCommitted: false,
  };
};

const buildCrossJAckFrameCandidate = (
  env: RuntimeReplica,
  input: RoutedEntityInput,
  inputIndex: number,
  accountInput: AccountInput,
  direction: 'inbound' | 'outbound',
): CrossJAdmissionFrameCandidate | null => {
  const ack = accountInputAck(accountInput);
  if (!ack) return null;
  const account = direction === 'outbound'
    ? senderAccountForOutput(env, accountInput.fromEntityId, accountInput.toEntityId)
    : findReplicaAccount(env, input, accountInput.fromEntityId);
  if (!account) return null;
  const frameMatchesAck = (frame: AccountFrame | undefined): frame is AccountFrame =>
    frame !== undefined &&
    frame.height === ack.height &&
    String(frame.stateHash || '').toLowerCase() === String(ack.frameHash || '').toLowerCase();
  const proposed = direction === 'inbound' ? openAccountProposal(account)?.proposal.frame : undefined;
  const frame = frameMatchesAck(proposed)
    ? proposed
    : frameMatchesAck(account.currentFrame)
      ? account.currentFrame
      : null;
  const legs = frame && readCrossJFrameLegs(frame.accountTxs);
  if (!legs) return null;
  // The other half of an order that is over here was refused, so this ACK has no partner. Only its own signer loses.
  const replica = direction === 'inbound' ? findInputReplica(env, input) : null;
  if (frame.accountTxs.some(tx => {
    const orderId = crossJOrderId(tx);
    return orderId !== undefined && replica?.state.crossJurisdictionSwaps?.get(orderId)?.openingRefusal !== undefined;
  })) return null;
  const { routeKeys, ...frameLegs } = legs;
  return {
    inputIndex,
    // The sender echoes the original proposal key on the wire.
    pairKey: exactAdmissionPairKey(routeKeys, direction === 'outbound' ? 'proposal' : 'ack'),
    originKey: admissionOriginKey(input),
    phase: 'ack',
    accountInput,
    frame,
    ...frameLegs,
    alreadyCommitted: frame === account.currentFrame,
    ancestorCommitted: false,
  };
};

const admissionFramesMatch = (
  left: CrossJAdmissionFrameCandidate,
  right: CrossJAdmissionFrameCandidate,
): boolean => left.valid && right.valid &&
  left.phase === right.phase &&
  left.pairKey === right.pairKey &&
  left.originKey === right.originKey &&
  pairedPullListsMatch(left.sourcePulls, right.targetPulls) &&
  pairedPullListsMatch(right.sourcePulls, left.targetPulls) &&
  pairedCloseListsMatch(left.sourceCloses, right.targetCloses) &&
  pairedCloseListsMatch(right.sourceCloses, left.targetCloses);

// Peer-ready replay retains the signed Account ACK, not its Runtime envelope.
// Recover only a complete, exact pair within one destination and source frame.
// A lone ACK can be a valid replay of an already committed leg.
export const restoreOutboundAckPairs = (
  env: RuntimeReplica,
  outputs: DeliverableEntityInput[],
): void => {
  if (outputs.length < 2) return;
  // A complete explicit ACK cohort in this outbox is already delivered first;
  // do not promote a later successor ack_frame carrying a duplicate copy of
  // that ACK into a second atomic pair while the original pair is still queued.
  const stampedAckCohorts = new Map<string, { count: number; pairKey: string }>();
  for (const output of outputs) {
    const pair = output.atomicCrossJurisdictionPair;
    if (pair?.phase !== 'ack' || !output.sourceRuntimeFrame) continue;
    const key = crossJAdmissionCohortKey(output, 'ack', pair.pairKey);
    const entry = stampedAckCohorts.get(key);
    stampedAckCohorts.set(key, { count: (entry?.count ?? 0) + 1, pairKey: pair.pairKey });
  }
  const completeStampedAckPairKeys = new Set(
    [...stampedAckCohorts.values()].filter(entry => entry.count === 2).map(entry => entry.pairKey),
  );
  const groups = new Map<string, CrossJAdmissionFrameCandidate[]>();
  for (const [index, output] of outputs.entries()) {
    if (output.atomicCrossJurisdictionPair || !output.sourceRuntimeFrame) continue;
    const [tx, extra] = output.entityTxs ?? [];
    if (extra || tx?.type !== 'accountInput') continue;
    if (tx.data.kind !== 'ack' && tx.data.kind !== 'ack_frame') continue;
    if (tx.data.kind === 'ack_frame') {
      const proposal = accountInputProposal(tx.data);
      if (
        proposal &&
        accountInputOpeningRefusal(tx.data) === undefined &&
        readCrossJFrameLegs(proposal.frame.accountTxs) !== null
      ) {
        continue;
      }
    }
    if (!accountInputAck(tx.data)) continue;
    if (normalizeEntityKey(tx.data.toEntityId) !== normalizeEntityKey(output.entityId)) continue;
    const leg = buildCrossJAckFrameCandidate(env, output, index, tx.data, 'outbound');
    if (!leg) continue;
    if (tx.data.kind === 'ack_frame' && completeStampedAckPairKeys.has(leg.pairKey)) continue;
    const key = crossJAdmissionCohortKey(output, 'ack', leg.pairKey);
    const group = groups.get(key) ?? [];
    group.push(leg);
    groups.set(key, group);
  }
  for (const [left, right, extra] of groups.values()) {
    if (!left || !right || extra || !admissionFramesMatch(left, right)) continue;
    if (!targetsDistinctSiblingEntities(outputs, left.inputIndex, right.inputIndex)) continue;
    for (const index of [left.inputIndex, right.inputIndex]) {
      outputs[index] = {
        ...requireIndexedInput(outputs, index),
        atomicCrossJurisdictionPair: { phase: 'ack', pairKey: left.pairKey },
      };
    }
  }
};

/**
 * Group unpaired ACK-phase cohort inputs by (pairKey, runtimeId, origin, sourceRuntimeFrame)
 * so unrelated inputs never mask a valid 2-leg ACK pair and multi-frame ACK retries coalesce cleanly.
 */
const selectUnpairedAckCohortPairs = (
  inputs: readonly RoutedEntityInput[],
  pairedInputs: Set<number>,
): PotentialCrossJAccountInputPair[] => {
  const ackGroups = new Map<string, number[]>();
  for (const [inputIndex, input] of inputs.entries()) {
    if (pairedInputs.has(inputIndex)) continue;
    const cohort = input.atomicCrossJurisdictionPair;
    if (cohort?.phase !== 'ack') continue;
    const frameKey = input.sourceRuntimeFrame
      ? `${input.sourceRuntimeFrame.height}:${input.sourceRuntimeFrame.timestamp}`
      : '';
    const groupKey = `${cohort.pairKey}\u0000${normalizeRuntimeId(input.runtimeId)}\u0000${admissionOriginKey(input)}\u0000${frameKey}`;
    const group = ackGroups.get(groupKey) ?? [];
    group.push(inputIndex);
    ackGroups.set(groupKey, group);
  }
  const ackPairs: PotentialCrossJAccountInputPair[] = [];
  for (const group of ackGroups.values()) {
    if (group.length !== 2) continue;
    const [firstIndex, secondIndex] = group;
    if (firstIndex === undefined || secondIndex === undefined) continue;
    const first = requireIndexedInput(inputs, firstIndex);
    const cohort = first.atomicCrossJurisdictionPair;
    if (!cohort) continue;
    const hasBothAcks = group.every(inputIndex =>
      effectiveAccountInputs(requireIndexedInput(inputs, inputIndex))
        .some(accountInput => Boolean(accountInputAck(accountInput))));
    if (!hasBothAcks || !targetsDistinctSiblingEntities(inputs, firstIndex, secondIndex)) continue;
    pairedInputs.add(firstIndex);
    pairedInputs.add(secondIndex);
    ackPairs.push({
      pairKey: cohort.pairKey,
      sourceInputIndex: firstIndex,
      targetInputIndex: secondIndex,
    });
  }
  return ackPairs;
};

/** Structural only; monetary approval happens in the state-aware selector. */
export const selectPotentialCrossJAccountInputPairs = (
  inputs: readonly RoutedEntityInput[],
  options: PotentialCrossJAccountInputPairOptions = {},
): PotentialCrossJAccountInputPair[] => {
  const candidates = inputs.flatMap((input, inputIndex) =>
    effectiveAccountInputs(input).flatMap(accountInput => {
      if (accountInputOpeningRefusal(accountInput) !== undefined) return [];
      const candidate = buildCrossJProposalFrameCandidate(input, inputIndex, accountInput);
      return candidate ? [candidate] : [];
    }));
  const pairs: PotentialCrossJAccountInputPair[] = [];
  const pairedInputs = new Set<number>();
  const matchesForLeft = (
    left: CrossJAdmissionFrameCandidate,
    leftIndex: number,
    requireSameSourceRuntimeFrame: boolean,
  ): CrossJAdmissionFrameCandidate[] =>
    candidates.filter((right, rightIndex) => {
      if (
        rightIndex <= leftIndex ||
        right.inputIndex === left.inputIndex ||
        pairedInputs.has(right.inputIndex) ||
        !targetsDistinctSiblingEntities(inputs, left.inputIndex, right.inputIndex)
      ) return false;
      const leftInput = requireIndexedInput(inputs, left.inputIndex);
      const rightInput = requireIndexedInput(inputs, right.inputIndex);
      return normalizeRuntimeId(rightInput.runtimeId) === normalizeRuntimeId(leftInput.runtimeId) &&
        (requireSameSourceRuntimeFrame
          ? sameSourceRuntimeFrame(rightInput, leftInput)
          : options.allowDifferentSourceRuntimeFrames === true ||
            sameSourceRuntimeFrame(rightInput, leftInput)) &&
        admissionOriginKey(rightInput) === admissionOriginKey(leftInput) &&
        admissionFramesMatch(left, right);
    });

  // Two passes, same-source-frame first.
  //
  // `allowDifferentSourceRuntimeFrames` exists because sibling Entity consensus
  // may certify the two legs of ONE cohort in adjacent Runtime frames. But it
  // drops `sameSourceRuntimeFrame` for every comparison, and that predicate is
  // also the only thing telling two *concurrent* cohorts apart when they carry
  // identical route sets. Both legs of cohort A (frame h) then match both legs
  // of cohort B (frame h'), every candidate sees two partners, and the
  // uniqueness rule below discards all of them — even though each cohort was
  // perfectly unambiguous within its own frame. Downstream that is not a
  // harmless skip: `groupAtomicCrossJAdmissionOutputs` leaves the unclaimed
  // legs as lone cross-j proposals, which dispatch classifies as incomplete
  // atomic cohorts and defers forever (they are excluded from retry scheduling
  // and parked in `waiting` unconditionally). That wedged MM bootstrap-cross at
  // 0 of 6 routes until the harness deadline fired.
  //
  // So resolve within a frame before reaching across frames. Pairs found here
  // are claimed, which is what keeps two sequential cohorts in separate
  // envelopes instead of cross-linking them under one misleading pairKey.
  for (const requireSameSourceRuntimeFrame of [true, false]) {
    for (const [leftIndex, left] of candidates.entries()) {
      if (pairedInputs.has(left.inputIndex)) continue;
      const [right, ...extraMatches] = matchesForLeft(left, leftIndex, requireSameSourceRuntimeFrame);
      if (!right || extraMatches.length > 0) continue;
      pairedInputs.add(left.inputIndex);
      pairedInputs.add(right.inputIndex);
      pairs.push({
        pairKey: left.pairKey,
        sourceInputIndex: left.inputIndex,
        targetInputIndex: right.inputIndex,
      });
    }
  }
  pairs.push(...selectUnpairedAckCohortPairs(inputs, pairedInputs));
  return pairs;
};

/**
 * A frame of an order that did not open travels alone. With a lock in it the Account refuses the whole frame, so nothing
 * in it commits. Without one, a zero-close may only give back a lone Source lock (when Target Pull is absent) or a lone
 * Target lock (when Source Pull is absent): never release one leg while the sibling leg is still held.
 */
const travelsAlone = (env: RuntimeReplica, { state }: EntityReplica, accountInput: AccountInput): boolean => {
  if (accountInputOpeningRefusal(accountInput) === undefined) return false;
  if (openingLocks(accountInput).length > 0) return true;
  return (accountInputProposal(accountInput)?.frame.accountTxs ?? []).every(tx => {
    if (tx.type !== 'cross_pull_close') return true;
    if (tx.data.binary !== '0x') return false;
    const route = state.crossJurisdictionSwaps?.get(tx.data.crossJurisdiction.orderId);
    if (tx.data.crossJurisdiction.leg === 'source') {
      if (!route?.targetPull) return false;
      const sibling = env.state.eReplicas.get(
        `${normalizeEntityKey(route.target.counterpartyEntityId)}:${normalizeEntityKey(route.targetSignerId ?? '')}`,
      );
      const target = sibling?.state.accounts.get(normalizeEntityKey(route.target.entityId));
      return target !== undefined && !target.state.pulls?.has(route.targetPull.pullId);
    }
    if (tx.data.crossJurisdiction.leg === 'target') {
      if (!route?.sourcePull) return false;
      const sibling = env.state.eReplicas.get(
        `${normalizeEntityKey(route.source.entityId)}:${normalizeEntityKey(route.sourceSignerId ?? '')}`,
      );
      const source = sibling?.state.accounts.get(normalizeEntityKey(route.source.counterpartyEntityId));
      return source !== undefined && !source.state.pulls?.has(route.sourcePull.pullId);
    }
    return false;
  });
};

const collectCrossJAdmissionCandidates = (
  env: RuntimeReplica,
  inputs: readonly RoutedEntityInput[],
): CrossJAdmissionFrameCandidate[] => inputs.flatMap((input, inputIndex) => {
  const replica = findInputReplica(env, input);
  if (!replica) return [];
  const receivingHub = replica.state.profile?.isHub === true;
  return effectiveAccountInputs(input).flatMap(accountInput => {
    if (!receivingHub && travelsAlone(env, replica, accountInput)) return [];
    const candidate = receivingHub
      ? buildCrossJAckFrameCandidate(env, input, inputIndex, accountInput, 'inbound')
      : buildCrossJProposalFrameCandidate(input, inputIndex, accountInput);
    if (!candidate) return [];
    if (!receivingHub && candidate.valid) {
      const status = proposalCommitmentStatus(env, input, accountInput);
      candidate.alreadyCommitted = status !== 'uncommitted';
      candidate.ancestorCommitted = status === 'ancestor';
    }
    return [candidate];
  });
});

export const crossJAdmissionCohortKey = (
  input: RoutedEntityInput,
  phase: 'proposal' | 'ack',
  pairKey: string,
): string => {
  const frame = input.sourceRuntimeFrame;
  return safeStringify([
    phase,
    pairKey,
    admissionOriginKey(input),
    frame?.height ?? null,
    frame?.timestamp ?? null,
  ]);
};

export const atomicCrossJInputCohortKey = (
  input: RoutedEntityInput,
): string | null => {
  const marker = input.atomicCrossJurisdictionPair;
  return marker
    ? crossJAdmissionCohortKey(input, marker.phase, marker.pairKey)
    : null;
};

const collectAtomicCrossJGroups = (
  inputs: readonly RoutedEntityInput[],
): Map<string, number[]> => {
  const groups = new Map<string, number[]>();
  for (const [inputIndex, input] of inputs.entries()) {
    const marker = input.atomicCrossJurisdictionPair;
    if (!marker) continue;
    const key = crossJAdmissionCohortKey(input, marker.phase, marker.pairKey);
    const group = groups.get(key) ?? [];
    group.push(inputIndex);
    groups.set(key, group);
  }
  return groups;
};

const groupUncommittedCrossJCandidates = (
  candidates: readonly CrossJAdmissionFrameCandidate[],
  inputs: readonly RoutedEntityInput[],
): {
  candidates: CrossJAdmissionFrameCandidate[];
  byCohort: Map<string, CrossJAdmissionFrameCandidate[]>;
  invalidIndexes: Set<number>;
  multiCandidateIndexes: Set<number>;
  invalidDetails: Map<number, string[]>;
} => {
  // A byte-exact Account frame already present in durable state is transport
  // replay. Its missing ACK may be emitted without receiving its sibling again.
  const uncommitted = candidates.filter(candidate => !candidate.alreadyCommitted);
  const byCohort = new Map<string, CrossJAdmissionFrameCandidate[]>();
  const counts = new Map<number, number>();
  for (const candidate of uncommitted) {
    const input = requireIndexedInput(inputs, candidate.inputIndex);
    const key = crossJAdmissionCohortKey(input, candidate.phase, candidate.pairKey);
    const group = byCohort.get(key) ?? [];
    group.push(candidate);
    byCohort.set(key, group);
    counts.set(candidate.inputIndex, (counts.get(candidate.inputIndex) ?? 0) + 1);
  }
  // One Entity input must carry exactly one cross-j leg: a second leg in the
  // same input would make the cohort ambiguous. That is a producer-side batching
  // defect and is nothing like a leg whose own route bindings failed to resolve,
  // so the two are reported apart.
  const multiCandidateIndexes = new Set([...counts]
    .filter(([, count]) => count !== 1)
    .map(([inputIndex]) => inputIndex));
  const invalidIndexes = new Set(multiCandidateIndexes);
  const invalidDetails = new Map<number, string[]>();
  uncommitted
    .filter(candidate => !candidate.valid)
    .forEach(candidate => {
      invalidIndexes.add(candidate.inputIndex);
      invalidDetails.set(candidate.inputIndex, [
        ...(invalidDetails.get(candidate.inputIndex) ?? []),
        ...candidate.invalidReasons,
      ]);
    });
  return { candidates: uncommitted, byCohort, invalidIndexes, multiCandidateIndexes, invalidDetails };
};

/**
 * Returns null when the opening cohort is authorized, otherwise the specific
 * unmet condition. A bare boolean here is unactionable: an unresolved sibling
 * replica is a topology problem, a mismatched authorization is a state problem,
 * and a rejected prepared route is a protocol problem. Swallowing the thrown
 * validation error into `false` sent every such rejection to the wrong layer.
 */
type OpeningPullLock = Extract<AccountTx, { type: 'cross_pull_lock' }>;

const normalizeOpeningHash = (value: string): string => String(value || '').trim().toLowerCase();

/**
 * INVARIANT: unique hashladder root per canonical routeHash — globally in live
 * Runtime state. Distinct routes must never share `partialRoot` or `fullHash`
 * anywhere (any Entity, any Account, any retained swap/authorization). One
 * reveal would otherwise close an opposing swap. Source/target legs of the
 * same route intentionally share one ladder. `orderId` is only book-scoped and
 * cannot authorize reuse across unrelated Entities.
 */
const rememberHashLadderOwner = (
  byFullHash: Map<string, string>,
  byPartialRoot: Map<string, string>,
  routeHash: string,
  fullHash: string,
  partialRoot: string,
): string | null => {
  const conflictFull = byFullHash.get(fullHash);
  if (conflictFull && conflictFull !== routeHash) {
    return `opening-shared-hash-material:${conflictFull}/${routeHash}:fullHash`;
  }
  const conflictPartial = byPartialRoot.get(partialRoot);
  if (conflictPartial && conflictPartial !== routeHash) {
    return `opening-shared-hash-material:${conflictPartial}/${routeHash}:partialRoot`;
  }
  byFullHash.set(fullHash, routeHash);
  byPartialRoot.set(partialRoot, routeHash);
  return null;
};

type RuntimeHashLadderOwners = {
  byFullHash: Map<string, string>;
  byPartialRoot: Map<string, string>;
};

const collectRuntimeHashLadderOwners = (
  env: RuntimeReplica,
): RuntimeHashLadderOwners => {
  const byFullHash = new Map<string, string>();
  const byPartialRoot = new Map<string, string>();
  const rememberRoutePulls = (
    routeHash: string,
    pulls: ReadonlyArray<{ fullHash?: string; partialRoot?: string } | undefined>,
  ): void => {
    for (const pull of pulls) {
      if (!pull) continue;
      const fullHash = normalizeOpeningHash(pull.fullHash || '');
      const partialRoot = normalizeOpeningHash(pull.partialRoot || '');
      if (!fullHash || !partialRoot) continue;
      rememberHashLadderOwner(byFullHash, byPartialRoot, routeHash, fullHash, partialRoot);
    }
  };
  for (const replica of env.state.eReplicas.values()) {
    for (const account of replica.state.accounts.values()) {
      for (const pull of account.state.pulls?.values() ?? []) {
        const routeHash = normalizeOpeningHash(pull.crossJurisdiction?.routeHash || '');
        if (!routeHash) continue;
        rememberHashLadderOwner(
          byFullHash,
          byPartialRoot,
          routeHash,
          normalizeOpeningHash(pull.fullHash),
          normalizeOpeningHash(pull.partialRoot),
        );
      }
    }
    for (const route of replica.state.crossJurisdictionSwaps?.values() ?? []) {
      rememberRoutePulls(normalizeOpeningHash(route.routeHash || ''), [route.sourcePull, route.targetPull]);
    }
    for (const route of replica.state.crossJurisdictionAuthorizations?.values() ?? []) {
      rememberRoutePulls(normalizeOpeningHash(route.routeHash || ''), [route.sourcePull, route.targetPull]);
    }
  }
  return { byFullHash, byPartialRoot };
};

type SharedHashMaterialCheck =
  | { failure: string }
  | { failure: null; stagedRoutes: Map<string, { fullHash: string; partialRoot: string }> };

// Validate opening hashladder uniqueness against the lazy per-tick runtime index
// without mutating it: rejected cohorts must never poison later cohorts, while
// accepted cohorts commit their staged routes into the index after full auth.
const openingSharedHashMaterialFailure = (
  group: readonly CrossJAdmissionFrameCandidate[],
  getRuntimeOwners: () => RuntimeHashLadderOwners,
): SharedHashMaterialCheck => {
  const byRoute = new Map<string, { fullHash: string; partialRoot: string }>();
  const stagedFull = new Map<string, string>();
  const stagedPartial = new Map<string, string>();
  const runtimeOwners = getRuntimeOwners();
  for (const candidate of group) {
    for (const pull of [...candidate.sourcePulls, ...candidate.targetPulls]) {
      const { leg, route } = pull.data;
      const orderId = String(route.orderId || '').trim();
      if (!orderId) return { failure: 'opening-order-id-missing' };
      const routeHash = normalizeOpeningHash(route.routeHash || '');
      if (!routeHash) return { failure: `opening-route-hash-missing:${orderId}` };
      const terms = crossJurisdictionLegPull(route, leg);
      if (!terms) return { failure: `opening-pull-missing:${orderId}` };
      const fullHash = normalizeOpeningHash(terms.fullHash);
      const partialRoot = normalizeOpeningHash(terms.partialRoot);
      const existing = byRoute.get(routeHash);
      if (existing) {
        if (existing.fullHash !== fullHash || existing.partialRoot !== partialRoot) {
          return { failure: `opening-intra-route-hash-divergent:${routeHash}` };
        }
        continue;
      }
      const runtimeFullOwner = runtimeOwners.byFullHash.get(fullHash);
      if (runtimeFullOwner && runtimeFullOwner !== routeHash) {
        return { failure: `opening-shared-hash-material:${runtimeFullOwner}/${routeHash}:fullHash` };
      }
      const runtimePartialOwner = runtimeOwners.byPartialRoot.get(partialRoot);
      if (runtimePartialOwner && runtimePartialOwner !== routeHash) {
        return { failure: `opening-shared-hash-material:${runtimePartialOwner}/${routeHash}:partialRoot` };
      }
      const conflict = rememberHashLadderOwner(
        stagedFull,
        stagedPartial,
        routeHash,
        fullHash,
        partialRoot,
      );
      if (conflict) return { failure: conflict };
      byRoute.set(routeHash, { fullHash, partialRoot });
    }
  }
  return { failure: null, stagedRoutes: byRoute };
};

const authorizeOpeningSourcePull = (
  env: RuntimeReplica,
  sourceCandidate: CrossJAdmissionFrameCandidate,
  targetCandidate: CrossJAdmissionFrameCandidate,
  sourceInput: RoutedEntityInput,
  targetInput: RoutedEntityInput,
  sourcePull: OpeningPullLock,
): string | null => {
  const { route } = sourcePull.data;
  const key = crossPullKey(sourcePull);
  if (targetCandidate.targetPulls.filter(targetPull => crossPullKey(targetPull) === key).length !== 1) {
    return `opening-target-pull-mismatch:${route.orderId}`;
  }

  const sourceReplica = findInputReplica(env, sourceInput);
  const targetReplica = findInputReplica(env, targetInput);
  if (!sourceReplica || !targetReplica) return 'opening-replica-unresolved';

  const routeHash = normalizeEntityKey(route.routeHash || '');
  if (!routeHash) return 'opening-route-hash-missing';
  const sourceAuth = sourceReplica.state.crossJurisdictionAuthorizations?.get(route.orderId);
  const targetAuth = targetReplica.state.crossJurisdictionAuthorizations?.get(route.orderId);
  if (!sourceAuth || !targetAuth) return 'opening-authorization-absent';
  if (sourceAuth.status !== 'intent' || targetAuth.status !== 'intent') {
    return `opening-authorization-status:${sourceAuth.status}/${targetAuth.status}`;
  }
  if (
    sourceAuth.sourcePull || sourceAuth.targetPull ||
    targetAuth.sourcePull || targetAuth.targetPull
  ) return 'opening-authorization-already-pulled';
  if (
    normalizeEntityKey(sourceAuth.routeHash || '') !== routeHash ||
    normalizeEntityKey(targetAuth.routeHash || '') !== routeHash
  ) return 'opening-authorization-route-hash-mismatch';
  if (safeStringify(sourceAuth) !== safeStringify(targetAuth)) {
    return 'opening-authorization-divergent';
  }
  if (
    normalizeEntityKey(sourceInput.entityId) !== normalizeEntityKey(route.source.entityId) ||
    normalizeEntityKey(sourceInput.signerId) !== normalizeEntityKey(route.sourceSignerId || '') ||
    normalizeEntityKey(sourceCandidate.accountInput.fromEntityId) !==
      normalizeEntityKey(route.source.counterpartyEntityId) ||
    normalizeEntityKey(targetInput.entityId) !== normalizeEntityKey(route.target.counterpartyEntityId) ||
    normalizeEntityKey(targetInput.signerId) !== normalizeEntityKey(route.targetSignerId || '') ||
    normalizeEntityKey(targetCandidate.accountInput.fromEntityId) !==
      normalizeEntityKey(route.target.entityId)
  ) return 'opening-route-participant-mismatch';
  try {
    validatePreparedCrossJurisdictionRoute({
      ...sourceReplica.state,
      timestamp: Math.max(sourceReplica.state.timestamp, env.state.timestamp),
    }, {
      ...cloneCrossJurisdictionRoute(route),
      status: 'target_prepared',
    });
  } catch (error) {
    return `opening-prepared-route-rejected:${error instanceof Error ? error.message : String(error)}`;
  }
  return null;
};

/**
 * Fat frames may mix any number of source and target pulls for distinct swaps.
 * Authorization is per orderId: each sourcePull on either sibling leg must find
 * exactly one matching targetPull on the other leg and pass intent checks.
 * Shape-level "source-only / target-only" was a false gate and rejected valid
 * MM bootstrap batches (e.g. s8/t45 mirrored with s45/t8).
 */
const openingPairAuthorizationFailure = (
  env: RuntimeReplica,
  group: readonly CrossJAdmissionFrameCandidate[],
  inputs: readonly RoutedEntityInput[],
  getRuntimeOwners: () => RuntimeHashLadderOwners,
): SharedHashMaterialCheck => {
  if (group[0]?.phase !== 'proposal') return { failure: null, stagedRoutes: new Map() };
  const hasOpening = group.some(candidate =>
    candidate.sourcePulls.length > 0 || candidate.targetPulls.length > 0);
  if (!hasOpening) return { failure: null, stagedRoutes: new Map() };
  if (group.length !== 2) return { failure: `opening-cohort-size:${group.length}` };

  const sharedHashCheck = openingSharedHashMaterialFailure(group, getRuntimeOwners);
  if (sharedHashCheck.failure !== null) return sharedHashCheck;

  const [left, right] = group;
  if (!left || !right) return { failure: `opening-cohort-size:${group.length}` };
  // Walk both orientations so dual-pull mirrored frames authorize every
  // sourcePull, not only those that happen to sit on a uni-directional leg.
  for (const [sourceCandidate, targetCandidate] of [
    [left, right],
    [right, left],
  ] as const) {
    const sourceInput = inputs[sourceCandidate.inputIndex];
    const targetInput = inputs[targetCandidate.inputIndex];
    if (!sourceInput || !targetInput) return { failure: 'opening-input-missing' };
    for (const sourcePull of sourceCandidate.sourcePulls) {
      const failure = authorizeOpeningSourcePull(
        env,
        sourceCandidate,
        targetCandidate,
        sourceInput,
        targetInput,
        sourcePull,
      );
      if (failure) return { failure };
    }
  }
  return sharedHashCheck;
};

const cohortShapeFailure = (
  group: readonly CrossJAdmissionFrameCandidate[],
  groupIndexes: ReadonlySet<number>,
  invalidIndexes: ReadonlySet<number>,
): string | null => {
  if (group.length !== 2) return `cohort-size:${group.length}`;
  if (groupIndexes.size !== 2) return 'cohort-legs-share-one-input';
  return [...groupIndexes].some(inputIndex => invalidIndexes.has(inputIndex))
    ? 'cohort-leg-already-invalid'
    : null;
};

const pairMatchFailure = (
  env: RuntimeReplica,
  group: readonly CrossJAdmissionFrameCandidate[],
  inputs: readonly RoutedEntityInput[],
  source: CrossJAdmissionFrameCandidate,
  target: CrossJAdmissionFrameCandidate,
  getRuntimeOwners: () => RuntimeHashLadderOwners,
): SharedHashMaterialCheck => {
  const sourceInput = requireIndexedInput(inputs, source.inputIndex);
  const targetInput = requireIndexedInput(inputs, target.inputIndex);
  if (!targetsDistinctSiblingEntities(inputs, source.inputIndex, target.inputIndex)) {
    return { failure: 'legs-target-same-entity' };
  }
  if (!sameSourceRuntimeFrame(sourceInput, targetInput)) return { failure: 'legs-source-frame-differs' };
  if (!admissionFramesMatch(source, target)) return { failure: 'legs-frames-do-not-pair' };
  return openingPairAuthorizationFailure(env, group, inputs, getRuntimeOwners);
};

const atomicMarkerMismatchForPair = (
  atomicGroupsByIndex: ReadonlyMap<number, readonly number[]>,
  sourceIndex: number,
  targetIndex: number,
): boolean => {
  const validForPair = (group: readonly number[] | undefined): boolean =>
    group === undefined || (group.length === 2 && group.includes(sourceIndex) && group.includes(targetIndex));
  return !validForPair(atomicGroupsByIndex.get(sourceIndex)) || !validForPair(atomicGroupsByIndex.get(targetIndex));
};

/**
 * Records why each leg was dropped. This used to fold group-level failures into
 * the caller's candidate-level `invalidIndexes` with no detail, so a cohort that
 * failed *matching* was reported as a leg that failed its own admission — a
 * different layer, a different fix, and no way to tell them apart from a log.
 */
const matchCrossJCandidateGroups = (
  env: RuntimeReplica,
  groups: Iterable<CrossJAdmissionFrameCandidate[]>,
  inputs: readonly RoutedEntityInput[],
  invalidIndexes: Set<number>,
  pairMatchFailures: Map<number, string[]>,
  atomicGroupsByIndex: ReadonlyMap<number, readonly number[]>,
  ancestorCommittedIndexes: ReadonlySet<number>,
): CrossJAccountInputPair[] => {
  const pairs: CrossJAccountInputPair[] = [];
  let cachedHashLadderOwners: RuntimeHashLadderOwners | null = null;
  const getRuntimeHashLadderOwners = (): RuntimeHashLadderOwners =>
    (cachedHashLadderOwners ??= collectRuntimeHashLadderOwners(env));
  const rejectGroup = (groupIndexes: ReadonlySet<number>, reason: string): void => {
    for (const inputIndex of groupIndexes) {
      invalidIndexes.add(inputIndex);
      pairMatchFailures.set(inputIndex, [...(pairMatchFailures.get(inputIndex) ?? []), reason]);
    }
  };
  for (const group of groups) {
    const groupIndexes = new Set(group.map(candidate => candidate.inputIndex));
    const shapeFailure = cohortShapeFailure(group, groupIndexes, invalidIndexes);
    if (shapeFailure) {
      rejectGroup(groupIndexes, shapeFailure);
      continue;
    }
    const [source, target] = [...group].sort((left, right) => left.inputIndex - right.inputIndex);
    if (!source || !target) {
      rejectGroup(groupIndexes, `cohort-size:${group.length}`);
      continue;
    }
    // Skip cohorts whose atomic envelope markers do not form an exact 2-leg pair
    // before committing their staged hashladders, so classifyAtomicCrossJOutcomes
    // rejects them as atomic-group-invalid without poisoning a later valid cohort.
    if (atomicMarkerMismatchForPair(atomicGroupsByIndex, source.inputIndex, target.inputIndex)) {
      continue;
    }
    if (
      (atomicGroupsByIndex.has(source.inputIndex) || atomicGroupsByIndex.has(target.inputIndex)) &&
      (ancestorCommittedIndexes.has(source.inputIndex) || ancestorCommittedIndexes.has(target.inputIndex))
    ) {
      continue;
    }
    const matchCheck = pairMatchFailure(env, group, inputs, source, target, getRuntimeHashLadderOwners);
    if (matchCheck.failure !== null) {
      rejectGroup(groupIndexes, matchCheck.failure);
      continue;
    }
    if (matchCheck.stagedRoutes.size > 0) {
      const owners = getRuntimeHashLadderOwners();
      for (const [routeHash, { fullHash, partialRoot }] of matchCheck.stagedRoutes) {
        owners.byFullHash.set(fullHash, routeHash);
        owners.byPartialRoot.set(partialRoot, routeHash);
      }
    }
    const sourceInput = requireIndexedInput(inputs, source.inputIndex);
    const targetInput = requireIndexedInput(inputs, target.inputIndex);
    pairs.push({
      pairKey: source.pairKey,
      phase: source.phase,
      sourceInputIndex: source.inputIndex,
      targetInputIndex: target.inputIndex,
      sourceAccountFrame: {
        entityId: sourceInput.entityId,
        signerId: sourceInput.signerId,
        counterpartyEntityId: source.accountInput.fromEntityId,
        height: source.frame.height,
        stateHash: source.frame.stateHash,
      },
      targetAccountFrame: {
        entityId: targetInput.entityId,
        signerId: targetInput.signerId,
        counterpartyEntityId: target.accountInput.fromEntityId,
        height: target.frame.height,
        stateHash: target.frame.stateHash,
      },
    });
  }
  return pairs;
};

const findInvalidAtomicCrossJIndexes = (
  atomicGroups: Iterable<number[]>,
  committedIndexes: ReadonlySet<number>,
  pairs: readonly CrossJAccountInputPair[],
): Set<number> => {
  const invalid = new Set<number>();
  for (const group of atomicGroups) {
    const allCommitted = group.length === 2 &&
      group.every(inputIndex => committedIndexes.has(inputIndex));
    const exactPairExists = group.length === 2 && pairs.some(pair =>
      group.includes(pair.sourceInputIndex) && group.includes(pair.targetInputIndex));
    // The authenticated envelope marker survives even when a corrupt ACK no
    // longer resolves to pending state. It must not escape the atomic gate.
    if (!allCommitted && !exactPairExists) {
      group.forEach(inputIndex => invalid.add(inputIndex));
    }
  }
  return invalid;
};

const stripRejectedAccountTxs = (
  input: RoutedEntityInput,
  rejected: ReadonlySet<AccountInput>,
): RoutedEntityInput | null => {
  const entityTxs: EntityTx[] = [];
  for (const tx of input.entityTxs ?? []) {
    if (tx.type === 'accountInput') {
      if (!rejected.has(tx.data)) entityTxs.push(tx);
      continue;
    }
    if (tx.type !== 'runtimeOutput') {
      entityTxs.push(tx);
      continue;
    }
    const retained = tx.data.entityTxs.filter(candidate =>
      candidate.type !== 'accountInput' || !rejected.has(candidate.data));
    if (retained.length === tx.data.entityTxs.length) {
      entityTxs.push(tx);
      continue;
    }
    if (retained.length === 0) continue;
    entityTxs.push({
      ...tx,
      data: {
        ...tx.data,
        entityTxs: retained,
      },
    });
  }
  const hasOtherProtocolPayload = Boolean(
    entityTxs.length > 0 ||
    input.proposedFrame ||
    input.bftMessage ||
    input.hashPrecommitFrame ||
    input.hashPrecommits ||
    input.jPrefixAttestations ||
    input.leaderTimeoutVote,
  );
  if (!hasOtherProtocolPayload) return null;
  const retained: RoutedEntityInput = {
    ...input,
    entityTxs,
  };
  delete retained.atomicCrossJurisdictionPair;
  return retained;
};

const removeRejectedCrossJAccountInputs = (
  inputs: readonly RoutedEntityInput[],
  rejectedLegs: readonly CrossJRejectedAccountInput[],
): { inputs: RoutedEntityInput[]; retainedIndexes: number[] } => {
  const rejectedByInput = new Map<number, Set<AccountInput>>();
  for (const candidate of rejectedLegs) {
    const rejected = rejectedByInput.get(candidate.inputIndex) ?? new Set();
    rejected.add(candidate.accountInput);
    rejectedByInput.set(candidate.inputIndex, rejected);
  }
  const retainedInputs: RoutedEntityInput[] = [];
  const retainedIndexes: number[] = [];
  inputs.forEach((input, inputIndex) => {
    const rejected = rejectedByInput.get(inputIndex);
    const retained = rejected ? stripRejectedAccountTxs(input, rejected) : input;
    if (!retained) return;
    retainedInputs.push(retained);
    retainedIndexes.push(inputIndex);
  });
  return { inputs: retainedInputs, retainedIndexes };
};

export const removeRejectedCrossJAccountInputsByIndex = (
  env: RuntimeReplica,
  inputs: readonly RoutedEntityInput[],
  rejectedInputIndexes: ReadonlySet<number>,
): RoutedEntityInput[] => {
  const candidates = collectCrossJAdmissionCandidates(env, inputs);
  const rejectedLegs = [...rejectedInputIndexes].flatMap(inputIndex => {
    const matched = candidates.filter(candidate =>
      candidate.inputIndex === inputIndex);
    const input = inputs[inputIndex];
    const accountInputs = matched.length > 0
      ? matched.map(candidate => candidate.accountInput)
      : input
        ? effectiveAccountInputs(input)
        : [];
    // Callers reach here only after an atomic pair already failed, so the
    // cohort is the established cause; nothing here re-derives it.
    return accountInputs.map(accountInput => ({
      inputIndex,
      accountInput,
      reason: 'atomic-group-invalid' as const,
      detail: [],
    }));
  });
  return removeRejectedCrossJAccountInputs(inputs, rejectedLegs).inputs;
};

const candidateLegCryptographicallyVerified = (
  env: RuntimeReplica,
  input: RoutedEntityInput,
  candidate: CrossJAdmissionFrameCandidate,
): boolean => {
  if (candidate.ancestorCommitted) return true;
  const replica = findInputReplica(env, input);
  const account = replica?.state.accounts.get(normalizeEntityKey(candidate.accountInput.fromEntityId)) ?? null;
  return Boolean(replica && account &&
    isVerifiedStaleOrCurrentProposal(env, replica, account, candidate.accountInput));
};

// Security invariant (network transport replay, zero state mutation):
// Inbound phase:'ack' cohorts may be replayed after restart when one or both
// Hub Accounts have already committed `currentHeight` (so the ACK is now at
// `currentHeight - 1`, whose authoritative hash lives in `currentFrame.prevFrameHash`).
// Stripping the atomic marker requires:
// (1) exact `currentHeight === currentFrame.height` on this Account,
// (2) authoritative hash binding: `ack.height === currentHeight` matches
//     `currentFrame.stateHash`, or `ack.height === currentHeight - 1` matches
//     `currentFrame.prevFrameHash`. Older heights (`<= currentHeight - 2`) have no
//     authoritative hash on AccountReplica and MUST fail closed as `'uncommitted'`.
// (3) cryptographic peer Hanko verification on `ack.frameHash`,
// (4) any bundled cross-J proposal on an `ack_frame` must already be committed
//     (never strip an uncommitted bundled cross-J proposal).
// Counterexample: forged Hanko, mismatched hash at H-1, unprovable height <= H-2,
// missing partner leg, pending-uncommitted leg, or an uncommitted bundled cross-J
// proposal stays in `atomicInvalidIndexes` and raises `CROSS_J_ACCOUNT_PAIR_STRUCTURAL_MISMATCH`.
const ackLegCommitmentStatus = (
  env: RuntimeReplica,
  input: RoutedEntityInput,
  accountInput: AccountInput,
): ProposalCommitmentStatus => {
  if (accountInput.kind !== 'ack' && accountInput.kind !== 'ack_frame') return 'uncommitted';
  if (normalizeEntityKey(accountInput.toEntityId) !== normalizeEntityKey(input.entityId)) return 'uncommitted';
  const ack = accountInputAck(accountInput);
  if (!ack || !ack.frameHanko) return 'uncommitted';
  const ackHash = normalizeNonEmptyHex(ack.frameHash);
  if (!ackHash) return 'uncommitted';
  const replica = findInputReplica(env, input);
  if (!replica || replica.state.profile?.isHub !== true) return 'uncommitted';
  const account = replica.state.accounts.get(normalizeEntityKey(accountInput.fromEntityId)) ?? null;
  if (!account) return 'uncommitted';
  if (!Number.isSafeInteger(account.currentHeight) || account.currentHeight !== account.currentFrame.height) {
    return 'uncommitted';
  }
  if (
    !Number.isSafeInteger(ack.height)
    || ack.height <= 0
    || (ack.height !== account.currentHeight && ack.height !== account.currentHeight - 1)
  ) {
    return 'uncommitted';
  }
  if (
    ack.height === account.currentHeight
    && normalizeNonEmptyHex(account.currentFrame.stateHash) !== ackHash
  ) {
    return 'uncommitted';
  }
  if (
    ack.height === account.currentHeight - 1
    && (!account.currentFrame.prevFrameHash || normalizeNonEmptyHex(account.currentFrame.prevFrameHash) !== ackHash)
  ) {
    // Match requireImmediatePredecessorAck (ack-commit.ts): reject wrong hash at height - 1.
    return 'uncommitted';
  }
  if (
    !isValidPeerHankoForHashSync(
      ack.frameHanko,
      ack.frameHash,
      accountInput.fromEntityId,
      env,
      replica.state,
    )
  ) {
    return 'uncommitted';
  }
  if (accountInput.kind === 'ack_frame') {
    const proposal = accountInputProposal(accountInput);
    if (
      proposal
      && readCrossJFrameLegs(proposal.frame.accountTxs) !== null
      && proposalCommitmentStatus(env, input, accountInput) === 'uncommitted'
    ) {
      return 'uncommitted';
    }
  }
  return ack.height < account.currentHeight ? 'ancestor' : 'current';
};

const classifyAncestorAckGroups = (
  env: RuntimeReplica,
  inputs: readonly RoutedEntityInput[],
  atomicGroups: Iterable<number[]>,
  alreadyHandledIndexes: ReadonlySet<number>,
): Set<number> => {
  const stripIndexes = new Set<number>();
  for (const group of atomicGroups) {
    const [leftIdx, rightIdx] = group;
    if (group.length !== 2 || leftIdx === undefined || rightIdx === undefined) continue;
    if (alreadyHandledIndexes.has(leftIdx) || alreadyHandledIndexes.has(rightIdx)) continue;
    const leftInput = requireIndexedInput(inputs, leftIdx);
    const rightInput = requireIndexedInput(inputs, rightIdx);
    if (
      leftInput.atomicCrossJurisdictionPair?.phase !== 'ack'
      || rightInput.atomicCrossJurisdictionPair?.phase !== 'ack'
    ) {
      continue;
    }
    if (
      !targetsDistinctSiblingEntities(inputs, leftIdx, rightIdx)
      || !sameSourceRuntimeFrame(leftInput, rightInput)
    ) {
      continue;
    }
    const leftAccountInputs = effectiveAccountInputs(leftInput);
    const rightAccountInputs = effectiveAccountInputs(rightInput);
    const [leftAccountInput] = leftAccountInputs;
    const [rightAccountInput] = rightAccountInputs;
    if (
      leftAccountInputs.length !== 1
      || rightAccountInputs.length !== 1
      || !leftAccountInput
      || !rightAccountInput
    ) {
      continue;
    }
    const leftStatus = ackLegCommitmentStatus(env, leftInput, leftAccountInput);
    const rightStatus = ackLegCommitmentStatus(env, rightInput, rightAccountInput);
    if (leftStatus === 'uncommitted' || rightStatus === 'uncommitted') continue;
    if (leftStatus !== 'ancestor' && rightStatus !== 'ancestor') continue;
    stripIndexes.add(leftIdx);
    stripIndexes.add(rightIdx);
  }
  return stripIndexes;
};

const classifyAncestorAtomicGroups = (
  env: RuntimeReplica,
  inputs: readonly RoutedEntityInput[],
  candidates: readonly CrossJAdmissionFrameCandidate[],
  atomicGroups: Iterable<number[]>,
  committedCandidateIndexes: ReadonlySet<number>,
  ancestorCommittedIndexes: ReadonlySet<number>,
): { stripIndexes: Set<number>; invalidIndexes: Set<number> } => {
  const stripIndexes = new Set<number>();
  const invalidIndexes = new Set<number>();
  for (const group of atomicGroups) {
    if (!group.some(index => ancestorCommittedIndexes.has(index))) continue;
    const [leftIdx, rightIdx] = group;
    const coherent = group.length === 2 && leftIdx !== undefined && rightIdx !== undefined &&
      committedCandidateIndexes.has(leftIdx) && committedCandidateIndexes.has(rightIdx);
    const leftMatches = coherent ? candidates.filter(c => c.inputIndex === leftIdx) : [];
    const rightMatches = coherent ? candidates.filter(c => c.inputIndex === rightIdx) : [];
    const [left] = leftMatches;
    const [right] = rightMatches;
    const verified = Boolean(coherent && left && right && leftMatches.length === 1 && rightMatches.length === 1 &&
      targetsDistinctSiblingEntities(inputs, leftIdx, rightIdx) &&
      sameSourceRuntimeFrame(requireIndexedInput(inputs, leftIdx), requireIndexedInput(inputs, rightIdx)) &&
      admissionFramesMatch(left, right) &&
      candidateLegCryptographicallyVerified(env, requireIndexedInput(inputs, leftIdx), left) &&
      candidateLegCryptographicallyVerified(env, requireIndexedInput(inputs, rightIdx), right));
    const target = verified ? stripIndexes : invalidIndexes;
    group.forEach(index => target.add(index));
  }
  return { stripIndexes, invalidIndexes };
};

const stripMarkedAtomicInputs = (
  retainedInputs: RoutedEntityInput[],
  retainedIndexes: readonly number[],
  stripIndexes: ReadonlySet<number>,
): RoutedEntityInput[] => {
  if (stripIndexes.size === 0) return retainedInputs;
  return retainedInputs.map((input, newIndex) => {
    const originalIndex = retainedIndexes[newIndex];
    if (originalIndex === undefined || !stripIndexes.has(originalIndex)) return input;
    const { atomicCrossJurisdictionPair: _marker, ...stripped } = input;
    return stripped;
  });
};

const classifyAtomicCrossJOutcomes = (
  env: RuntimeReplica,
  inputs: readonly RoutedEntityInput[],
  candidates: readonly CrossJAdmissionFrameCandidate[],
  atomicGroups: Iterable<number[]>,
  pairs: readonly CrossJAccountInputPair[],
  pairedIndexes: ReadonlySet<number>,
): { stripIndexes: Set<number>; invalidIndexes: Set<number> } => {
  const committedCandidateIndexes = new Set(candidates
    .filter(candidate => candidate.alreadyCommitted)
    .map(candidate => candidate.inputIndex));
  const ancestorCommittedIndexes = new Set(candidates
    .filter(candidate => candidate.ancestorCommitted)
    .map(candidate => candidate.inputIndex));
  const ancestorGroups = classifyAncestorAtomicGroups(
    env,
    inputs,
    candidates,
    atomicGroups,
    committedCandidateIndexes,
    ancestorCommittedIndexes,
  );
  const handledIndexes = new Set([
    ...pairedIndexes,
    ...ancestorGroups.stripIndexes,
    ...ancestorGroups.invalidIndexes,
  ]);
  const ancestorAckStripIndexes = classifyAncestorAckGroups(env, inputs, atomicGroups, handledIndexes);
  const invalidIndexes = new Set([
    ...[...findInvalidAtomicCrossJIndexes(atomicGroups, committedCandidateIndexes, pairs)]
      .filter(index => !ancestorAckStripIndexes.has(index)),
    ...ancestorGroups.invalidIndexes,
  ]);
  return {
    stripIndexes: new Set([...ancestorGroups.stripIndexes, ...ancestorAckStripIndexes]),
    invalidIndexes,
  };
};

/**
 * Opening and closing both cross-j legs are atomic Runtime cohorts. Proposals
 * and ACKs must carry the exact source/target pair from one source Runtime
 * frame. A standalone monetary leg is removed before Account consensus while
 * unrelated Entity transactions in the same Runtime input remain eligible.
 */
export const selectMatchedCrossJAccountInputPairs = (
  env: RuntimeReplica,
  inputs: readonly RoutedEntityInput[],
): CrossJAccountInputPairSelection => {
  const candidates = collectCrossJAdmissionCandidates(env, inputs);
  const atomicGroups = collectAtomicCrossJGroups(inputs);
  if (candidates.length === 0 && atomicGroups.size === 0) {
    return { inputs: [...inputs], pairs: [], rejectedLegs: [] };
  }

  const grouped = groupUncommittedCrossJCandidates(candidates, inputs);
  const atomicGroupsByIndex = new Map<number, readonly number[]>();
  for (const group of atomicGroups.values()) {
    for (const inputIndex of group) atomicGroupsByIndex.set(inputIndex, group);
  }
  const ancestorCommittedIndexes = new Set(candidates
    .filter(candidate => candidate.ancestorCommitted)
    .map(candidate => candidate.inputIndex));
  const pairMatchFailures = new Map<number, string[]>();
  const pairs = matchCrossJCandidateGroups(
    env,
    grouped.byCohort.values(),
    inputs,
    grouped.invalidIndexes,
    pairMatchFailures,
    atomicGroupsByIndex,
    ancestorCommittedIndexes,
  );
  const allCandidateIndexes = new Set(grouped.candidates.map(candidate => candidate.inputIndex));
  const pairedIndexes = new Set(pairs.flatMap(pair => [pair.sourceInputIndex, pair.targetInputIndex]));
  const atomicOutcomes = classifyAtomicCrossJOutcomes(
    env,
    inputs,
    candidates,
    [...atomicGroups.values()],
    pairs,
    pairedIndexes,
  );
  const atomicInvalid = atomicOutcomes.invalidIndexes;
  const rejectedInputIndexes = [...new Set([
    ...[...allCandidateIndexes]
      .filter(inputIndex => grouped.invalidIndexes.has(inputIndex) || !pairedIndexes.has(inputIndex)),
    ...atomicInvalid,
  ])].sort((left, right) => left - right);
  const rejected = new Set(rejectedInputIndexes);
  // Candidate-level invalidity is checked by its own detail map, never by
  // `invalidIndexes`: pair matching also writes into that set, so testing it
  // here reported every cohort-matching failure as a bad candidate.
  const rejectionReason = (inputIndex: number): CrossJRejectedAccountInputReason =>
    grouped.multiCandidateIndexes.has(inputIndex)
      ? 'multiple-candidates-per-input'
      : grouped.invalidDetails.has(inputIndex)
        ? 'candidate-invalid'
        : pairMatchFailures.has(inputIndex)
          ? 'pair-match-failed'
          : atomicInvalid.has(inputIndex)
            ? 'atomic-group-invalid'
            : 'unpaired';
  const rejectedLegs = rejectedInputIndexes.flatMap(inputIndex => {
    const matched = candidates.filter(candidate =>
      candidate.inputIndex === inputIndex);
    const input = inputs[inputIndex];
    const accountInputs = matched.length > 0
      ? matched.map(candidate => candidate.accountInput)
      : input
        ? effectiveAccountInputs(input)
        : [];
    const reason = rejectionReason(inputIndex);
    const detail = reason === 'pair-match-failed'
      ? pairMatchFailures.get(inputIndex) ?? []
      : grouped.invalidDetails.get(inputIndex) ?? [];
    return accountInputs.map(accountInput => ({ inputIndex, accountInput, reason, detail }));
  });
  const retained = removeRejectedCrossJAccountInputs(inputs, rejectedLegs);
  const remappedIndexes = new Map(
    retained.retainedIndexes.map((oldIndex, newIndex) => [oldIndex, newIndex]),
  );
  return {
    inputs: stripMarkedAtomicInputs(
      retained.inputs,
      retained.retainedIndexes,
      atomicOutcomes.stripIndexes,
    ),
    pairs: pairs.flatMap(pair => {
      if (rejected.has(pair.sourceInputIndex) || rejected.has(pair.targetInputIndex)) return [];
      const sourceInputIndex = remappedIndexes.get(pair.sourceInputIndex);
      const targetInputIndex = remappedIndexes.get(pair.targetInputIndex);
      return sourceInputIndex === undefined || targetInputIndex === undefined
        ? []
        : [{ ...pair, sourceInputIndex, targetInputIndex }];
    }),
    rejectedLegs,
  };
};

const openingLocks = (accountInput: AccountInput): CrossJPullTx[] =>
  accountInputProposal(accountInput)?.frame.accountTxs.filter(isCrossJOpeningAccountTx) ?? [];

export const receivedOpeningLocks = (input: RoutedEntityInput): CrossJPullTx[] =>
  effectiveAccountInputs(input).flatMap(openingLocks);

/** The wallet has judged these halves: without a pair marker each goes to its own Account, which refuses it for this reason. */
export const refuseOpeningHalves = (
  input: RoutedEntityInput,
  reasonOf: (accountInput: AccountInput) => CrossJurisdictionOpeningRefusal | undefined,
): RoutedEntityInput => {
  const { atomicCrossJurisdictionPair: _marker, ...alone } = input;
  return {
    ...alone,
    entityTxs: (input.entityTxs ?? []).map((tx): EntityTx => {
      if (tx.type !== 'accountInput' || tx.data.kind !== 'ack_frame') return tx;
      const openingRefusal = openingLocks(tx.data).length > 0 ? reasonOf(tx.data) : undefined;
      return openingRefusal === undefined ? tx : { ...tx, data: { ...tx.data, openingRefusal } };
    }),
  };
};

type OpeningHalf = { input: RoutedEntityInput; accountInput: AccountInput; lock: CrossJPullTx };

/** One answer for the order: every question is asked for both halves, Source first, before the next question. */
const unpairedOpeningRefusal = (
  env: RuntimeReplica,
  halves: readonly OpeningHalf[],
  own: readonly OpeningHalf[],
): CrossJurisdictionOpeningRefusal => {
  const cohort = halves
    .filter(half => own.some(({ lock }) => lock.data.route.orderId === half.lock.data.route.orderId))
    .map(({ input, lock }) => {
      const state = findInputReplica(env, input)?.state;
      return { state, lock, permission: state?.crossJurisdictionAuthorizations?.get(lock.data.route.orderId) };
    });
  if (cohort.some(({ permission }) => !permission)) return 'no-permission';
  if (cohort.some(({ state, permission }) => state && permission &&
    isCrossJOpeningLate(permission, Math.max(state.timestamp, env.state.timestamp)))) return 'too-late';
  const hasPartner = own.every(({ lock }) => cohort.some(half =>
    half.lock.data.route.orderId === lock.data.route.orderId && half.lock.data.leg !== lock.data.leg));
  return hasPartner ? 'invalid' : 'alone';
};

/**
 * A half that forms no pair gets its answer now, or it would block its Account for ever: the Account refuses it, and the
 * Hub takes it back with that signature. A copy of a committed half needs no partner, its ACK is repeated. A half at or
 * below the head that never committed here is no opening of ours and stays rejected.
 */
export const answerUnpairedOpenings = (
  env: RuntimeReplica,
  inputs: readonly RoutedEntityInput[],
  rejectedLegs: readonly CrossJRejectedAccountInput[],
): RoutedEntityInput[] => {
  const halves = inputs.flatMap(input => effectiveAccountInputs(input).flatMap(accountInput =>
    openingLocks(accountInput).map((lock): OpeningHalf => ({ input, accountInput, lock }))));
  const refusals = new Map<AccountInput, CrossJurisdictionOpeningRefusal>();
  const answered = new Set<number>();
  for (const { inputIndex, accountInput } of rejectedLegs) {
    const input = requireIndexedInput(inputs, inputIndex);
    const own = halves.filter(half => half.accountInput === accountInput);
    const replica = findInputReplica(env, input);
    const account = replica?.state.accounts.get(normalizeEntityKey(accountInput.fromEntityId));
    const height = accountInputProposal(accountInput)?.frame.height;
    if (own.length === 0 || !replica || replica.state.profile?.isHub === true || !account || height === undefined) continue;
    if (height > account.currentHeight) {
      refusals.set(accountInput, unpairedOpeningRefusal(env, halves, own));
    } else if (proposalCommitmentStatus(env, input, accountInput) === 'uncommitted'
      || !isVerifiedStaleOrCurrentProposal(env, replica, account, accountInput)) continue;
    answered.add(inputIndex);
  }
  return inputs.map((input, inputIndex) => answered.has(inputIndex)
    ? refuseOpeningHalves(input, accountInput => refusals.get(accountInput))
    : input);
};

const runtimeRoutingTimestamp = (env: RuntimeReplica): number => {
  const timestamp = Math.floor(Number(env.state.timestamp ?? 0));
  return Number.isFinite(timestamp) && timestamp >= 0 ? timestamp : 0;
};

const resolveRuntimeIdFromProfile = (profile: Profile | undefined): string | null => {
  const runtimeId = normalizeRuntimeId(String(profile?.runtimeId || ''));
  return runtimeId || null;
};

const readHintRuntimeId = (
  env: RuntimeReplica,
  target: string,
  now: number,
): string | null => {
  const hinted = env.infrastructure?.entityRuntimeHints?.get(target);
  const hintAge = Number.isFinite(hinted?.seenAt)
    ? (now >= Number(hinted?.seenAt) ? now - Number(hinted?.seenAt) : Number.POSITIVE_INFINITY)
    : Number.POSITIVE_INFINITY;
  if (
    hinted &&
    typeof hinted.runtimeId === 'string' &&
    hinted.runtimeId.length > 0 &&
    hintAge <= RUNTIME_HINT_TTL_MS
  ) {
    return normalizeRuntimeId(hinted.runtimeId) || null;
  }
  return null;
};

export const peekRuntimeIdForEntity = (
  env: RuntimeReplica,
  entityId: string,
): string | null => {
  const target = normalizeEntityKey(entityId);
  const hinted = readHintRuntimeId(env, target, runtimeRoutingTimestamp(env));
  if (hinted) return hinted;
  if (env.gossip?.getProfile) {
    const profile = env.gossip.getProfile(target) as Profile | undefined;
    const resolved = resolveRuntimeIdFromProfile(profile);
    if (resolved) return resolved;
  }
  return null;
};

export const resolveRuntimeIdForEntity = (
  env: RuntimeReplica,
  entityId: string,
  deps: Pick<RuntimeEntityRoutingDeps, 'ensureRuntimeInfrastructure'>,
): string | null => {
  const target = normalizeEntityKey(entityId);
  const state = deps.ensureRuntimeInfrastructure(env);
  if (!state.entityRuntimeHints) {
    state.entityRuntimeHints = new Map();
  }
  const now = runtimeRoutingTimestamp(env);
  const hinted = readHintRuntimeId(env, target, now);
  if (hinted) return hinted;

  // This is routing metadata, not consensus state. Gossip can only decide where
  // to send the next encrypted entity_input; local REA still rejects unknown
  // entities and cross-j topology is validated again before remote dispatch.
  if (env.gossip?.getProfile) {
    const profile = env.gossip.getProfile(target) as Profile | undefined;
    const resolved = resolveRuntimeIdFromProfile(profile);
    if (resolved) {
      state.entityRuntimeHints.set(target, { runtimeId: resolved, seenAt: now });
      return resolved;
    }
  }
  return null;
};

const resolveRuntimeIdForCrossJurisdictionEntity = (
  env: RuntimeReplica,
  entityId: string,
  signerId: string,
  deps: Pick<RuntimeEntityRoutingDeps, 'hasLocalSignerForEntitySigner'>,
): string | null => {
  const localRuntimeId = normalizeRuntimeId(String(env.runtimeId || ''));
  if (localRuntimeId && deps.hasLocalSignerForEntitySigner(env, entityId, signerId)) return localRuntimeId;
  return resolveSignerBoundRuntime(env.infrastructure, entityId, signerId);
};

export const registerEntityRuntimeHintWithDeps = (
  env: RuntimeReplica,
  entityId: string,
  runtimeId: string,
  deps: Pick<RuntimeEntityRoutingDeps, 'ensureRuntimeInfrastructure'>,
): void => {
  if (!entityId || !runtimeId) return;
  const normalizedRuntimeId = normalizeRuntimeId(runtimeId);
  if (!normalizedRuntimeId) return;
  const state = deps.ensureRuntimeInfrastructure(env);
  const hints = state.entityRuntimeHints ?? new Map();
  state.entityRuntimeHints = hints;
  hints.set(normalizeEntityKey(entityId), {
    runtimeId: normalizedRuntimeId,
    seenAt: runtimeRoutingTimestamp(env),
  });
};

export const collectCrossJurisdictionRemoteEntityHints = (
  env: RuntimeReplica,
  input: RoutedEntityInput,
  fromRuntimeId: string,
  deps: Pick<RuntimeEntityRoutingDeps, 'hasLocalSignerForEntity'>,
): string[] => {
  const localRuntimeId = normalizeRuntimeId(String(env.runtimeId || ''));
  const from = normalizeRuntimeId(fromRuntimeId);
  if (!localRuntimeId || !from || localRuntimeId === from) return [];
  const hints = new Set<string>();
  for (const tx of getEffectiveEntityInputTxs(input)) {
    const route = extractCrossJurisdictionRouteFromTx(tx);
    if (!route) continue;
    const sourceUserId = String(route.source?.entityId || '').toLowerCase();
    const targetUserId = String(route.target?.counterpartyEntityId || '').toLowerCase();
    const sourceHubId = String(route.source?.counterpartyEntityId || '').toLowerCase();
    const targetHubId = String(route.target?.entityId || '').toLowerCase();
    const localIsHubSide = [sourceHubId, targetHubId].some(entityId => entityId && deps.hasLocalSignerForEntity(env, entityId));
    const localIsUserSide = [sourceUserId, targetUserId].some(entityId => entityId && deps.hasLocalSignerForEntity(env, entityId));
    const remoteIds = localIsHubSide && !localIsUserSide
      ? [sourceUserId, targetUserId]
      : localIsUserSide && !localIsHubSide
        ? [sourceHubId, targetHubId]
        : [];
    for (const entityId of remoteIds) {
      if (entityId) hints.add(entityId);
    }
  }
  return [...hints];
};

type InboundEntityContext = {
  targetEntityId: string;
  txTypes: string;
  hasTransactions: boolean;
};

const inboundEntityContext = (input: RoutedEntityInput): InboundEntityContext => ({
  targetEntityId: String(input.entityId || '').toLowerCase(),
  // Distinct types only: a peer chooses how many transactions one input carries.
  txTypes: [...new Set(input.entityTxs?.map(tx => tx.type))].join(',') || 'none',
  hasTransactions: (input.entityTxs?.length ?? 0) > 0,
});

const rejectUnavailableInboundTarget = (
  env: RuntimeReplica,
  input: RoutedEntityInput,
  code: string,
  payload: Record<string, unknown>,
  context: InboundEntityContext,
  transactionalLevel: 'error' | 'info' = 'error',
): RuntimeInboundEntityInputValidation => {
  if (context.hasTransactions) {
    env[transactionalLevel]?.('network', code, payload, input.entityId);
    throw new Error(
      `${code}: entity=${input.entityId} signer=${input.signerId} txTypes=${context.txTypes}`,
    );
  }
  env.warn('network', code, payload, input.entityId);
  return { kind: 'ignored' };
};

const findInboundTargetReplica = (
  env: RuntimeReplica,
  input: RoutedEntityInput,
): EntityReplica | undefined => {
  const entityId = normalizeEntityKey(input.entityId);
  const signerId = normalizeEntityKey(input.signerId);
  return [...env.state.eReplicas.values()].find(replica =>
    normalizeEntityKey(replica.entityId) === entityId &&
    normalizeEntityKey(replica.signerId) === signerId);
};

const validateInboundEntityCommands = (
  env: RuntimeReplica,
  from: string,
  input: RoutedEntityInput,
  deps: RuntimeEntityRoutingDeps,
): void => {
  let commandState = findInboundTargetReplica(env, input)?.state;
  for (const tx of input.entityTxs ?? []) {
    if (tx.type === 'accountInput') {
      // AccountInput is the raw cross-runtime protocol input. Runtime routing
      // may batch many independent Account lanes for one target Entity/Runtime;
      // each frame/ACK Hanko is still verified independently by
      // applyAccountInput inside the one target Entity frame.
      const target = normalizeEntityKey(input.entityId);
      if (normalizeEntityKey(tx.data.toEntityId) !== target) {
        throw new Error(
          `INBOUND_ACCOUNT_TARGET_MISMATCH:route=${input.entityId}:claimed=${tx.data.toEntityId}`,
        );
      }
      if (normalizeEntityKey(tx.data.fromEntityId) === target) {
        throw new Error(
          `INBOUND_ACCOUNT_SELF_SENDER:route=${input.entityId}:from=${tx.data.fromEntityId}`,
        );
      }
      continue;
    }
    if (tx.type === 'runtimeOutput') {
      if (
        input.entityTxs?.length !== 1 ||
        normalizeEntityKey(tx.data.targetEntityId) !== normalizeEntityKey(input.entityId)
      ) {
        throw new Error(
          `INBOUND_RUNTIME_OUTPUT_ENVELOPE_INVALID:entity=${input.entityId}:from=${from}` +
          `:txCount=${String(input.entityTxs?.length ?? 0)}:target=${tx.data.targetEntityId}`,
        );
      }
      const sourceRuntimeId = resolveRuntimeIdForCrossJurisdictionEntity(
        env,
        tx.data.sourceEntityId,
        tx.data.sourceSignerId,
        deps,
      );
      if (
        !sourceRuntimeId ||
        normalizeRuntimeId(sourceRuntimeId) !== normalizeRuntimeId(from)
      ) {
        throw new Error(
          `INBOUND_RUNTIME_OUTPUT_SOURCE_UNVERIFIED:${tx.data.sourceEntityId}:` +
            `${tx.data.sourceSignerId}:${from}`,
        );
      }
      continue;
    }
    if (tx.type !== 'entityCommand') {
      const payload = { fromRuntimeId: from, entityId: input.entityId, txType: tx.type };
      env.error?.('network', 'INBOUND_ENTITY_UNSIGNED_USER_COMMAND', payload, input.entityId);
      throw new Error(`INBOUND_ENTITY_UNSIGNED_USER_COMMAND:entity=${input.entityId}:txType=${tx.type}`);
    }
    if (!commandState) {
      throw new Error(`INBOUND_ENTITY_COMMAND_STATE_MISSING:${input.entityId}:${input.signerId}`);
    }
    const command = assertSignedEntityCommand(env, commandState, tx.data);
    commandState = advanceEntityCommandNonce(commandState, command);
  }
};

const assertInboundCrossJCommandsUseCanonicalTopology = (
  env: RuntimeReplica,
  authenticatedRuntimeId: string,
  input: RoutedEntityInput,
  deps: RuntimeEntityRoutingDeps,
): void => {
  const isRemotePeer =
    normalizeRuntimeId(authenticatedRuntimeId) !== normalizeRuntimeId(env.runtimeId);
  for (const tx of getEffectiveEntityInputTxs(input)) {
    if (!isCrossJurisdictionIntraRuntimeTx(tx)) continue;
    if (tx.type === 'prepareCrossJurisdictionSwap') {
      const route = extractCrossJurisdictionRouteFromTx(tx);
      if (!route) throw new Error('CROSS_J_RUNTIME_TOPOLOGY_INVALID:route-missing');
      assertInboundCrossJRuntimeTopology(env, route, authenticatedRuntimeId, {
        hasLocalSignerForEntitySigner: deps.hasLocalSignerForEntitySigner,
        resolveRuntimeId: (entityId, signerId) =>
          resolveRuntimeIdForCrossJurisdictionEntity(env, entityId, signerId, deps),
      });
      continue;
    }
    const isHubSiblingSetup = tx.type === 'registerCrossJurisdictionSwap';
    const route = extractCrossJurisdictionRouteFromTx(tx);
    if (isHubSiblingSetup && !route) {
      throw new Error('CROSS_J_RUNTIME_TOPOLOGY_INVALID:route-missing');
    }
    // Only `prepareCrossJurisdictionSwap` crosses between user and hub Runtimes.
    // Every other cross-J EntityTx is strictly intra-runtime (sibling-to-sibling
    // or local scheduler); accepting any of them from a remote peer lets an
    // external Runtime plant half-cohorts, cancel book orders, or force disputes.
    if (isRemotePeer) {
      const orderId = route?.orderId ?? String((tx.data as { orderId?: unknown } | undefined)?.orderId ?? 'unknown');
      const reason = isHubSiblingSetup ? 'REMOTE_HUB_SIBLING_TX_FORBIDDEN' : 'REMOTE_INTRA_RUNTIME_TX_FORBIDDEN';
      throw new Error(`CROSS_J_RUNTIME_TOPOLOGY_INVALID:${orderId}:${reason}:${tx.type}`);
    }
    if (isHubSiblingSetup && route) {
      assertCrossJLocalOwnerCohort(env, route, 'hub', deps);
    }
  }
};

const validateInboundP2PEntityInput = (
  env: RuntimeReplica,
  from: string,
  input: RoutedEntityInput,
  deps: RuntimeEntityRoutingDeps,
  options: RuntimeInboundEntityInputOptions = {},
): RuntimeInboundEntityInputValidation => {
  const context = inboundEntityContext(input);
  const localReplicaExists = Array.from(env.state.eReplicas.keys()).some(key => {
    const [entityKey] = String(key).split(':');
    return normalizeEntityKey(entityKey || '') === context.targetEntityId;
  });
  if (!localReplicaExists) {
    return rejectUnavailableInboundTarget(env, input, 'INBOUND_ENTITY_UNKNOWN_TARGET', {
      fromRuntimeId: from,
      entityId: input.entityId,
      txTypes: context.txTypes,
    }, context);
  }
  if (!deps.hasLocalSignerForEntitySigner(env, input.entityId, input.signerId)) {
    return rejectUnavailableInboundTarget(env, input, 'INBOUND_ENTITY_SIGNER_MISMATCH', {
      fromRuntimeId: from,
      entityId: input.entityId,
      signerId: input.signerId,
      txTypes: context.txTypes,
    }, context);
  }

  const infrastructure = deps.ensureRuntimeInfrastructure(env);
  if (infrastructure.halted && !env.scenarioMode) {
    return rejectUnavailableInboundTarget(env, input, 'INBOUND_ENTITY_RUNTIME_HALTED', {
      fromRuntimeId: from,
      entityId: input.entityId,
      txTypes: context.txTypes,
    }, context);
  }

  if (
    infrastructure.persistenceQuiescing &&
    !env.scenarioMode &&
    options.acceptedBeforeQuiesce !== true
  ) {
    // Quiesce cannot silently absorb or defer a committed Account envelope.
    // Reject it loudly at the transport boundary so the caller retains the
    // exact envelope and socket identity for audit without halting Runtime.
    return rejectUnavailableInboundTarget(env, input, 'INBOUND_ENTITY_RUNTIME_QUIESCING', {
      fromRuntimeId: from,
      entityId: input.entityId,
      txTypes: context.txTypes,
    }, context);
  }

  // A seat asks and answers only for itself, and its own order to ask stays on its device.
  const sync = input.bftMessage?.kind === 'sync' || input.bftMessage?.kind === 'synced' ? input.bftMessage : undefined;
  if (sync && ('ask' in sync || resolveBoardSeatRuntimeId(env, sync.signerId) !== normalizeRuntimeId(from))) {
    return rejectUnavailableInboundTarget(env, input, 'INBOUND_BOARD_SYNC_SEAT_MISMATCH', {
      fromRuntimeId: from,
      entityId: input.entityId,
      signerId: sync.signerId,
    }, context);
  }

  validateInboundEntityCommands(env, from, input, deps);
  assertInboundCrossJCommandsUseCanonicalTopology(env, from, input, deps);
  // Never learn sender routes from raw payload fields. The authenticated
  // account/entity transition registers them only after successful apply.
  return { kind: 'accepted' };
};

/**
 * Common inbound admission. Behind the j-catchup fence no inbound entity input reaches
 * the Runtime mempool: authenticated, validated bytes are held in arrival
 * order and enqueued when setRuntimeDeliveryReady(true) releases them. The
 * hold is charged against mempool capacity, in count and in bytes, so a flood throws the same
 * RuntimeMempoolCapacityError as an open-fence mempool; nothing else refuses.
 * Local enqueues do not see the held count, so the mempool plus the hold can
 * transiently reach twice the capacity: bounded, never unbounded. After a
 * release that stopped, new input queues behind the rest so peer order is kept.
 * While the fence is open for some networks only, input for the others waits
 * by itself, also when one envelope packs both: its inputs are independent, and
 * Account and Entity consensus refuse what is out of order. Only the two legs
 * of a swap between networks wait together.
 * Like the mempool it is not durable: a crash loses held inputs exactly as it
 * loses queued ones. A bilateral Account proposal survives that because its
 * sender keeps it as pendingAccountInput and re-sends it when this Runtime's
 * route becomes deliverable again (propose-accounts-now.ts, p2p.ts readiness
 * listeners); other inbound inputs have no transport retry contract.
 */
const admitInboundEntityInputs = (
  env: RuntimeReplica,
  deps: RuntimeEntityRoutingDeps,
  inputs: RoutedEntityInput[],
  wireBytes: number | undefined,
  enqueueInputs: (admitted: RoutedEntityInput[], release: { localContinuation?: true }) => void,
): 'enqueued' | 'held' => {
  const share = peerInputShare(inputs, wireBytes);
  const enqueue: typeof enqueueInputs = (admitted, release) => {
    enqueueInputs(admitted, release);
    chargeQueuedPeerInputs(env, admitted, share);
  };
  const infrastructure = deps.ensureRuntimeInfrastructure(env);
  const silent = silentEntityIds(env);
  const closed = infrastructure.entityInputsReady === false || isInboundReleaseStopped(env);
  if (env.scenarioMode || (!closed && silent.size === 0)) {
    assertPeerInputBytes(env, share * inputs.length, 0);
    enqueue(inputs, {});
    return 'enqueued';
  }
  const open: RoutedEntityInput[] = [];
  const waiting: RoutedEntityInput[][] = [];
  for (const unit of inputs[0]?.atomicCrossJurisdictionPair ? [inputs] : inputs.map(input => [input])) {
    if (closed || touchesSilentEntity(silent, unit)) waiting.push(unit);
    else open.push(...unit);
  }
  const count = inputs.length - open.length;
  assertPeerInputBytes(env, share * open.length, share * count);
  const held = infrastructure.fencedInboundEntityInputs ?? { count: 0, entries: [] };
  if (count > 0) {
    assertRuntimeMempoolCapacity(requireRuntimeMempool(env), {
      runtimeTxs: 0,
      jInputs: 0,
      entityInputs: held.count + count,
    });
  }
  // This can refuse too, and an envelope is admitted whole or not at all: hold nothing before it.
  if (open.length > 0) enqueue(open, {});
  if (count === 0) return 'enqueued';
  held.count += count;
  infrastructure.heldPeerInputBytes = (infrastructure.heldPeerInputBytes ?? 0) + share * count;
  held.entries.push(...waiting.map(unit => ({
    count: unit.length,
    inputs: unit,
    enqueue: (release: { localContinuation: true }) => {
      enqueue(unit, release);
      infrastructure.heldPeerInputBytes = (infrastructure.heldPeerInputBytes ?? 0) - share * unit.length;
    },
  })));
  infrastructure.fencedInboundEntityInputs = held;
  return 'held';
};

export const routeInboundP2PEntityInput = (
  env: RuntimeReplica,
  from: string,
  input: RoutedEntityInput,
  deps: RuntimeEntityRoutingDeps,
  ingressTimestamp?: number,
  options: RuntimeInboundEntityInputOptions = {},
): RuntimeInboundEntityInputResult => {
  const validation = validateInboundP2PEntityInput(env, from, input, deps, options);
  if (validation.kind === 'ignored') return validation;

  // Transport admission only appends authenticated bytes. Reliable frontier
  // registration is a Runtime-frame mutation and must happen inside isolation.
  // `from` is trusted transport provenance. Never retain a peer-supplied value.
  const inputs = [{ ...input, from }];
  admitInboundEntityInputs(env, deps, inputs, options.wireBytes, (admitted, release) => deps.enqueueRuntimeInputs(
    env,
    admitted,
    undefined,
    undefined,
    ingressTimestamp,
    { ...options, ...release },
  ));
  env.info('network', 'INBOUND_ENTITY_INPUT', { fromRuntimeId: from, entityId: input.entityId }, input.entityId);
  return { kind: 'queued' };
};

type AtomicCrossJPair = NonNullable<RuntimeEntityInputsEnvelope['atomicCrossJurisdictionPair']>;

const validateEntityInputsEnvelopeHeader = (
  env: RuntimeReplica,
  from: string,
  envelope: RuntimeEntityInputsEnvelope,
  options: RuntimeInboundEntityInputOptions,
): {
  transportSource: string;
  localRuntimeId: string;
  atomicPair: AtomicCrossJPair | undefined;
} => {
  const authenticated = options.envelopeSourceVerified === true
    ? {
        sourceRuntimeId: normalizeRuntimeId(from),
        localRuntimeId: normalizeRuntimeId(env.runtimeId),
      }
    : assertRuntimeEntityInputsEnvelopeSource(env, from, envelope);
  if (!authenticated.sourceRuntimeId || !authenticated.localRuntimeId) {
    throw new Error('INBOUND_ENTITY_INPUTS_TARGET_RUNTIME_INVALID');
  }
  if (
    options.envelopeSourceVerified === true &&
    normalizeRuntimeId(envelope.sourceRuntimeId) !== authenticated.sourceRuntimeId
  ) {
    throw new Error('INBOUND_ENTITY_INPUTS_SOURCE_RUNTIME_MISMATCH');
  }
  if (
    !Number.isSafeInteger(envelope.sourceRuntimeHeight) || envelope.sourceRuntimeHeight < 0 ||
    !Number.isSafeInteger(envelope.sourceRuntimeTimestamp) || envelope.sourceRuntimeTimestamp < 0
  ) {
    throw new Error('INBOUND_ENTITY_INPUTS_SOURCE_FRAME_INVALID');
  }
  if (!Array.isArray(envelope.entityInputs)) throw new Error('INBOUND_ENTITY_INPUTS_INVALID');
  const atomicPair = envelope.atomicCrossJurisdictionPair;
  if (atomicPair && (
    (atomicPair.phase !== 'proposal' && atomicPair.phase !== 'ack') ||
    typeof atomicPair.pairKey !== 'string' ||
    atomicPair.pairKey.length === 0 ||
    envelope.entityInputs.length !== 2
  )) {
    throw new Error('INBOUND_CROSS_J_ATOMIC_COHORT_INVALID');
  }
  if (envelope.entityInputs.length === 0) {
    throw new Error('INBOUND_ENTITY_INPUTS_EMPTY');
  }
  return {
    transportSource: authenticated.sourceRuntimeId,
    localRuntimeId: authenticated.localRuntimeId,
    atomicPair,
  };
};

const validateEnvelopeEntityInputs = (
  env: RuntimeReplica,
  from: string,
  envelope: RuntimeEntityInputsEnvelope,
  deps: RuntimeEntityRoutingDeps,
  options: RuntimeInboundEntityInputOptions,
  transportSource: string,
  localRuntimeId: string,
  atomicPair: AtomicCrossJPair | undefined,
): RoutedEntityInput[] => envelope.entityInputs.flatMap(rawInput => {
  const input = options.entityInputsValidated === true
    ? rawInput as RoutedEntityInput
    : validateDeliverableEntityInput(rawInput);
  if (localRuntimeId && normalizeRuntimeId(input.runtimeId) !== localRuntimeId) {
    throw new Error(
      `INBOUND_ENTITY_INPUTS_TARGET_RUNTIME_MISMATCH:expected=${localRuntimeId}:actual=${input.runtimeId}`,
    );
  }
  const validation = validateInboundP2PEntityInput(env, from, input, deps, options);
  return validation.kind === 'accepted'
    ? [{
        ...input,
        from: transportSource,
        sourceRuntimeFrame: {
          height: envelope.sourceRuntimeHeight,
          timestamp: envelope.sourceRuntimeTimestamp,
        },
        ...(atomicPair ? { atomicCrossJurisdictionPair: { ...atomicPair } } : {}),
      }]
    : [];
});

const assertAtomicCrossJEnvelope = (
  inputs: RoutedEntityInput[],
  atomicPair: AtomicCrossJPair | undefined,
): void => {
  const hasCrossJProposal = inputs.some(input =>
    effectiveAccountInputs(input).some(accountInput =>
      accountInputOpeningRefusal(accountInput) === undefined &&
      accountInputProposal(accountInput)?.frame.accountTxs.some(tx =>
        tx.type === 'cross_pull_lock' || tx.type === 'cross_pull_close') === true),
  );
  if (!hasCrossJProposal && !atomicPair) return;
  const [solePair, ...extraPairs] = selectPotentialCrossJAccountInputPairs(inputs);
  const exactPair = atomicPair !== undefined &&
    inputs.length === 2 &&
    solePair !== undefined &&
    extraPairs.length === 0 &&
    solePair.pairKey === atomicPair.pairKey &&
    new Set([solePair.sourceInputIndex, solePair.targetInputIndex]).size === 2;
  if (!exactPair) throw new Error('INBOUND_CROSS_J_ATOMIC_ENVELOPE_INVALID');
};

export const validateInboundP2PEntityInputsEnvelope = (
  env: RuntimeReplica,
  from: string,
  envelope: RuntimeEntityInputsEnvelope,
  deps: RuntimeEntityRoutingDeps,
  options: RuntimeInboundEntityInputOptions = {},
): RoutedEntityInput[] => {
  const { transportSource, localRuntimeId, atomicPair } =
    validateEntityInputsEnvelopeHeader(env, from, envelope, options);
  const validatedInputs = validateEnvelopeEntityInputs(
    env,
    from,
    envelope,
    deps,
    options,
    transportSource,
    localRuntimeId,
    atomicPair,
  );
  assertAtomicCrossJEnvelope(validatedInputs, atomicPair);
  // Pairing is state-dependent: an older Account ACK from the same ordered
  // transport may still be queued immediately before this envelope. Filtering
  // here would inspect stale Account pendingFrame state and destroy one leg of
  // an otherwise valid atomic admission. Runtime apply performs the two-phase
  // atomic admission after earlier inputs have advanced state, then commits both legs
  // or ignores both with a security incident.
  return validatedInputs;
};

export const routeInboundP2PEntityInputs = (
  env: RuntimeReplica,
  from: string,
  envelope: RuntimeEntityInputsEnvelope,
  deps: RuntimeEntityRoutingDeps,
  _ingressTimestamp?: number,
  options: RuntimeInboundEntityInputOptions = {},
): RuntimeInboundEntityInputsResult => {
  // Validate the complete envelope before appending any bytes.
  const inputs = validateInboundP2PEntityInputsEnvelope(env, from, envelope, deps, options);
  if (inputs.length > 0) {
    const ingressTimestamp = env.scenarioMode ? envelope.sourceRuntimeTimestamp : undefined;
    const outcome = admitInboundEntityInputs(env, deps, inputs, options.wireBytes, (admitted, release) =>
      deps.enqueueRuntimeInputs(env, admitted, undefined, undefined, ingressTimestamp, { ...options, ...release }));
    // An envelope with a held input has not fully reached the mempool; no
    // runtime-mempool hop is traced for it, here or at release.
    if (outcome === 'enqueued') {
      traceAccountDeliveryHop('runtime-mempool', envelope, {
        runtimeId: env.runtimeId,
        peerRuntimeId: from,
        queuedInputs: inputs.length,
        runtimeMempoolEntityInputs: env.runtimeMempool?.entityInputs.length ?? null,
      });
    }
    env.info('network', 'INBOUND_ENTITY_INPUTS', {
      fromRuntimeId: from,
      sourceRuntimeHeight: envelope.sourceRuntimeHeight,
      inputCount: inputs.length,
    });
  }
  return {
    kind: inputs.length > 0 ? 'queued' : 'ignored',
    queuedInputs: inputs,
  };
};

export const createRuntimeOutputRoutingDeps = (
  deps: RuntimeEntityRoutingDeps,
): RuntimeOutputRoutingDeps => ({
  ensureRuntimeInfrastructure: deps.ensureRuntimeInfrastructure,
  getP2P: deps.getP2P,
  // Committed outputs to local Entities: accepted work, not peer ingress.
  enqueueRuntimeInputs: (env, inputs, _runtimeTxs, _jInputs, ingressTimestamp) => {
    deps.enqueueRuntimeInputs(env, inputs, undefined, undefined, ingressTimestamp, { localContinuation: true });
  },
  hasLocalSignerForEntity: deps.hasLocalSignerForEntity,
  hasLocalSignerForEntitySigner: deps.hasLocalSignerForEntitySigner,
  resolveSoleLocalSignerForEntity: deps.resolveSoleLocalSignerForEntity,
  resolveRuntimeIdForEntity: (env, entityId) => resolveRuntimeIdForEntity(env, entityId, deps),
  resolveRuntimeIdForCrossJurisdictionEntity: (env, entityId, signerId) =>
    resolveRuntimeIdForCrossJurisdictionEntity(env, entityId, signerId, deps),
});
