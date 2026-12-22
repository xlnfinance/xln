import type { AccountTx } from '../../../../types/account';
import type { EntityInput } from '../../../../entity/types';
import type { EntityTx } from '../../../../types/entity-tx';
import type { PersistedFrameJournal } from '../../../../node/storage/types';
import type { VerifiedRecoveryCommitments } from '../../../../node/storage/recovery/journal/verification';
import type { RoutedEntityInput } from '../../../../runtime/types';
import type { HltEntityEffectEvidence } from './entity-effect-evidence';
import type { HltEntityFrameEventEvidence } from './entity-frame-event-evidence';
import { safeStringify } from '../../../../protocol/serialization';
import { HLT_AUTHORITY_MIN_RUNTIME_FRAMES } from '../authority-evidence-policy';

// Production framing coalesces a busy second into a handful of Runtime
// frames, so exactness is measured in admitted bilateral Account inputs. The
// real-frame floor exercises a long dirty WAL tail after the explicit
// parity base checkpoint without replacing production checkpoint cadence.
const MAX_MIN_EXACT_REPLAY_ACCOUNT_INPUTS = 10_000;

export type HltAuthorityExpectations = Readonly<{
  runtimeFrames: readonly Readonly<{
    height: number;
    timestamp: number;
    postStateHash: string;
    canonicalStateHash: string | null;
  }>[];
  effects: readonly Readonly<{
    runtimeHeight: number;
    outputCount: number;
    orderedOutputDigest: string;
  }>[];
}>;

export type HltAuthorityEvidence = Readonly<{
  expectations: HltAuthorityExpectations;
}>;

export type HltLocalContinuationEvidence = Readonly<{
  runtimeHeight: number;
  inputs: readonly RoutedEntityInput[];
}>;

/** Replay-only facts observed at the TS Runtime output-plan seam. */
export type HltTsParityExpectations = HltAuthorityExpectations & Readonly<{
  /** Ordered Entity economic effects observed from the replayed transition. */
  entityEffects: readonly HltEntityEffectEvidence[];
  /** Exact ordered events from signed EntityFrames emitted by the replay. */
  entityFrameEvents: readonly HltEntityFrameEventEvidence[];
  localContinuations: readonly HltLocalContinuationEvidence[];
}>;

const nestedEntityTxs = (tx: EntityTx): readonly EntityTx[] => {
  if (tx.type === 'entityCommand') return tx.data.txs;
  if (tx.type === 'runtimeOutput') return tx.data.entityTxs;
  return [];
};

type MixedCoverage = {
  payments: number;
  accountInputs: number;
  directEntityPayments: number;
  extendCreditCommands: number;
  scheduledWakes: number;
  jBroadcastCommands: number;
  directAccountPayments: number;
  sameChainSwapOffers: number;
  sameChainSwapResolves: number;
  sameChainSwapCancels: number;
  rebalancePolicies: number;
  disputePrepare: number;
  disputeFinalizeCommand: number;
  disputeStartedEvent: number;
  disputeFinalizedEvent: number;
  settleCommands: number;
  settleUpdates: number;
  settleRejects: number;
  settleTransitions: number;
  jEventClaims: number;
  accountSettledEvent: number;
  collateralRequests: number;
  lendingCommands: number;
  lendingAccountTxs: number;
  crossOffers: number;
  crossAccountTxs: number;
  crossCommands: number;
};

/** A one-chain recording cannot carry these; a cross-market recording must. */
const CROSS_COVERAGE: readonly (keyof MixedCoverage)[] = ['crossOffers', 'crossAccountTxs', 'crossCommands'];

const countDisputeEvent = (eventType: string, coverage: MixedCoverage): void => {
  if (eventType === 'DisputeStarted') coverage.disputeStartedEvent += 1;
  if (eventType === 'DisputeFinalized') coverage.disputeFinalizedEvent += 1;
  if (eventType === 'AccountSettled') coverage.accountSettledEvent += 1;
};

const inspectJPrefixScope = (input: EntityInput, coverage: MixedCoverage): void => {
  for (const attestation of input.jPrefixAttestations?.values() ?? []) {
    for (const block of attestation.blocks) {
      for (const event of block.events) countDisputeEvent(event.type, coverage);
    }
  }
};

const countAccountTx = (tx: AccountTx, coverage: MixedCoverage): void => {
  if (tx.type.startsWith('lending_')) coverage.lendingAccountTxs += 1;
  if (tx.type.startsWith('cross_')) coverage.crossAccountTxs += 1;
  if (tx.type === 'swap_offer') coverage.sameChainSwapOffers += 1;
  if (tx.type === 'cross_pull_lock' && tx.data.crossJurisdiction.leg === 'source') coverage.crossOffers += 1;
  if (tx.type === 'swap_resolve') coverage.sameChainSwapResolves += 1;
  if (tx.type === 'swap_cancel_request') coverage.sameChainSwapCancels += 1;
  if (tx.type === 'direct_payment') coverage.directAccountPayments += 1;
  if (tx.type === 'rebalance_policy') coverage.rebalancePolicies += 1;
  if (tx.type === 'settle_transition') coverage.settleTransitions += 1;
  if (tx.type === 'j_event_claim') coverage.jEventClaims += 1;
  if (tx.type === 'request_collateral') coverage.collateralRequests += 1;
};

const countEntityTx = (tx: EntityTx, coverage: MixedCoverage): void => {
  if (tx.type.startsWith('lending')) coverage.lendingCommands += 1;
  if (/crossJurisdiction|crossPullClose/i.test(tx.type)) coverage.crossCommands += 1;
  if (tx.type === 'directPayment' || tx.type === 'htlcPayment') coverage.payments += 1;
  if (tx.type === 'accountInput') coverage.accountInputs += 1;
  if (tx.type === 'directPayment') coverage.directEntityPayments += 1;
  if (tx.type === 'extendCredit') coverage.extendCreditCommands += 1;
  if (tx.type === 'scheduledWake') coverage.scheduledWakes += 1;
  if (tx.type === 'j_broadcast') coverage.jBroadcastCommands += 1;
  if (tx.type === 'prepareDispute') coverage.disputePrepare += 1;
  if (tx.type === 'disputeFinalize') coverage.disputeFinalizeCommand += 1;
  if (tx.type === 'settle_propose' || tx.type === 'settle_execute') coverage.settleCommands += 1;
  if (tx.type === 'settle_update') coverage.settleUpdates += 1;
  if (tx.type === 'settle_reject') coverage.settleRejects += 1;
  if (tx.type === 'j_event') {
    for (const block of tx.data.blocks) {
      for (const event of block.events) countDisputeEvent(event.type, coverage);
    }
  }
  if (tx.type === 'accountInput' && tx.data.kind === 'ack_frame') {
    for (const accountTx of tx.data.proposal.frame.accountTxs) countAccountTx(accountTx, coverage);
  }
  for (const nested of nestedEntityTxs(tx)) countEntityTx(nested, coverage);
};

const inspectCanonicalScope = (frames: readonly PersistedFrameJournal[]): MixedCoverage => {
  const coverage: MixedCoverage = {
    payments: 0,
    accountInputs: 0,
    directEntityPayments: 0,
    extendCreditCommands: 0,
    scheduledWakes: 0,
    jBroadcastCommands: 0,
    directAccountPayments: 0,
    sameChainSwapOffers: 0,
    sameChainSwapResolves: 0,
    sameChainSwapCancels: 0,
    rebalancePolicies: 0,
    disputePrepare: 0,
    disputeFinalizeCommand: 0,
    disputeStartedEvent: 0,
    disputeFinalizedEvent: 0,
    settleCommands: 0,
    settleUpdates: 0,
    settleRejects: 0,
    settleTransitions: 0,
    jEventClaims: 0,
    accountSettledEvent: 0,
    collateralRequests: 0,
    lendingCommands: 0,
    lendingAccountTxs: 0,
    crossOffers: 0,
    crossAccountTxs: 0,
    crossCommands: 0,
  };
  for (const frame of frames) {
    for (const input of frame.runtimeInput.entityInputs) {
      inspectJPrefixScope(input, coverage);
      for (const tx of input.entityTxs ?? []) countEntityTx(tx, coverage);
      for (const tx of input.proposedFrame?.txs ?? []) countEntityTx(tx, coverage);
    }
    for (const output of frame.runtimeOutputs ?? []) {
      for (const tx of output.entityTxs ?? []) countEntityTx(tx, coverage);
    }
  }
  return coverage;
};

export const buildHltAuthorityEvidence = (
  frames: readonly VerifiedRecoveryCommitments[],
): HltAuthorityEvidence => {
  return {
    expectations: {
      runtimeFrames: frames.map(frame => ({
        height: frame.height,
        timestamp: frame.timestamp,
        postStateHash: frame.postStateHash,
        canonicalStateHash: frame.canonicalStateHash ?? null,
      })),
      effects: frames.map(frame => ({
        runtimeHeight: frame.height,
        outputCount: frame.runtimeOutputCount,
        orderedOutputDigest: frame.runtimeOutputsDigest,
      })),
    },
  };
};

/** Even an empty transition must contribute one row to every replay stream. */
export const assertHltParityCoverage = (
  observed: HltTsParityExpectations,
  baseHeight: number,
  targetHeight: number,
): void => {
  const count = targetHeight - baseHeight;
  if (count < 1 || observed.runtimeFrames.length !== count) {
    throw new Error(`HLT_REPLAY_PARITY_FRAME_COUNT:${observed.runtimeFrames.length}:${count}`);
  }
  for (let index = 0; index < count; index += 1) {
    const height = baseHeight + index + 1;
    const frame = observed.runtimeFrames[index];
    if (frame?.height !== height || !frame.canonicalStateHash) {
      throw new Error(`HLT_REPLAY_PARITY_FRAME_MISSING:${height}`);
    }
  }
  for (const key of ['effects', 'entityFrameEvents', 'entityEffects', 'localContinuations'] as const) {
    const rows = observed[key];
    if (rows.length !== count) throw new Error(`HLT_REPLAY_PARITY_COUNT:${key}:${rows.length}:${count}`);
    for (let index = 0; index < count; index += 1) {
      const height = baseHeight + index + 1;
      if (rows[index]?.runtimeHeight !== height) throw new Error(`HLT_REPLAY_PARITY_GAP:${key}:${height}`);
    }
  }
};

export const assertCompleteHltAuthorityEvidence = (evidence: HltAuthorityEvidence): void => {
  const { runtimeFrames, effects } = evidence.expectations;
  if (runtimeFrames.length < HLT_AUTHORITY_MIN_RUNTIME_FRAMES) {
    throw new Error(
      `HLT_AUTHORITY_EVIDENCE_RUNTIME_FRAMES_MINIMUM:${runtimeFrames.length}:` +
      String(HLT_AUTHORITY_MIN_RUNTIME_FRAMES),
    );
  }
  if (
    effects.length !== runtimeFrames.length
  ) {
    throw new Error(
      `HLT_AUTHORITY_EVIDENCE_FRAME_COUNT_MISMATCH:` +
      `runtime=${runtimeFrames.length}:effects=${effects.length}`,
    );
  }
  const missingRoot = runtimeFrames.find(frame => frame.canonicalStateHash === null);
  if (missingRoot) throw new Error(`HLT_AUTHORITY_EVIDENCE_RUNTIME_ROOT_MISSING:${missingRoot.height}`);
  for (let index = 1; index < runtimeFrames.length; index += 1) {
    const previous = runtimeFrames[index - 1];
    const current = runtimeFrames[index];
    if (previous === undefined || current === undefined) {
      throw new Error(`HLT_AUTHORITY_EVIDENCE_RUNTIME_FRAME_INDEX:${index}`);
    }
    if (current.height !== previous.height + 1) {
      throw new Error(`HLT_AUTHORITY_EVIDENCE_RUNTIME_FRAME_GAP:${previous.height}:${current.height}`);
    }
  }
};

export const assertCanonicalCoverage = (frames: readonly PersistedFrameJournal[], workload: string): void => {
  const coverage = inspectCanonicalScope(frames);
  const cross = workload === 'cross';
  for (const field of Object.keys(coverage) as (keyof MixedCoverage)[]) {
    if (CROSS_COVERAGE.includes(field) === cross && coverage[field] < 1) {
      throw new Error(`HLT_AUTHORITY_EVIDENCE_COVERAGE_MISSING:${workload}:${field}`);
    }
  }
  console.log(`HLT_AUTHORITY_EVIDENCE_COVERAGE workload=${workload} ${safeStringify(coverage)}`);
  if (cross) return;
  // A scaled recorder still needs at least one admitted Account input per
  // recorded payment. Large release runs retain the original 10k floor.
  const minimumAccountInputs = Math.min(MAX_MIN_EXACT_REPLAY_ACCOUNT_INPUTS, coverage.payments);
  if (coverage.accountInputs < minimumAccountInputs) {
    throw new Error(
      `HLT_AUTHORITY_EVIDENCE_ACCOUNT_INPUTS_MINIMUM:${coverage.accountInputs}:${minimumAccountInputs}`,
    );
  }
};
