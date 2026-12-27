import { createStructuredLogger } from '../../../support/logger';
import { safeStringify } from '../../../protocol/serialization';
import { keccak256, toUtf8Bytes } from 'ethers';
import type { RuntimeReplica, RoutedEntityInput } from '../../types';
import type { RuntimeEntityInputApplyResult } from '../../mempool/entity-inputs';
import {
  answerUnpairedOpenings,
  selectMatchedCrossJAccountInputPairs,
  selectPotentialCrossJAccountInputPairs,
} from '../../delivery/topology/entity-routing';
import {
  crossJRejectedCohortEntityScope,
  recordRejectedAtomicCrossJInputs,
  summarizeAtomicCrossJAccountInput,
} from './evidence';

const runtimeLog = createStructuredLogger('runtime');
const MAX_CROSS_J_LOG_SAMPLES = 8;

type CrossJSelection = ReturnType<typeof selectMatchedCrossJAccountInputPairs>;
type CrossJPair = CrossJSelection['pairs'][number];
type EntityInputOutcomes = RuntimeEntityInputApplyResult['inputOutcomes'];
type AtomicCrossJPairMarker = NonNullable<RoutedEntityInput['atomicCrossJurisdictionPair']>;

type AtomicProposalRetryCohort = Readonly<{
  indexes: readonly [number, number];
  frameHeight: number;
  frameTimestamp: number;
}>;

const compareAtomicProposalRetryCohorts = (
  left: AtomicProposalRetryCohort,
  right: AtomicProposalRetryCohort,
): number =>
  left.frameHeight - right.frameHeight ||
  left.frameTimestamp - right.frameTimestamp;

/**
 * Transport may retry one already-signed proposal cohort in a later Runtime
 * envelope. Deduplicate only the complete pair: choosing legs independently
 * could synthesize a cohort that no sender ever authenticated. Account-frame
 * Full routed leg bytes, including Account evidence, must match. Only the outer
 * source Runtime frame may advance during a transport retry; changed evidence
 * remains ambiguous and is rejected by strict Account verification.
 */
const coalesceExactAtomicProposalRetries = (
  inputs: readonly RoutedEntityInput[],
): RoutedEntityInput[] => {
  const winners = new Map<string, AtomicProposalRetryCohort>();
  const dropped = new Set<number>();
  for (const pair of selectPotentialCrossJAccountInputPairs(inputs)) {
    const indexes = [pair.sourceInputIndex, pair.targetInputIndex] as const;
    const sourceLeg = inputs[pair.sourceInputIndex];
    const targetLeg = inputs[pair.targetInputIndex];
    if (!sourceLeg || !targetLeg) continue;
    const legs = [sourceLeg, targetLeg] as const;
    const markers = legs.map(leg => leg.atomicCrossJurisdictionPair);
    const firstPhase = markers[0]?.phase;
    if (
      (firstPhase !== 'proposal' && firstPhase !== 'ack')
      || !markers.every(marker => marker?.phase === firstPhase && marker.pairKey === pair.pairKey)
    ) continue;
    const frame = sourceLeg.sourceRuntimeFrame;
    if (!frame) continue;
    const semanticKey = safeStringify(legs.map(leg => {
      const { sourceRuntimeFrame: _retryEnvelope, ...exactLeg } = leg;
      return safeStringify(exactLeg);
    }).sort());
    const candidate: AtomicProposalRetryCohort = {
      indexes,
      frameHeight: frame.height,
      frameTimestamp: frame.timestamp,
    };
    const winner = winners.get(semanticKey);
    if (!winner) {
      winners.set(semanticKey, candidate);
      continue;
    }
    if (compareAtomicProposalRetryCohorts(candidate, winner) > 0) {
      winner.indexes.forEach(index => dropped.add(index));
      winners.set(semanticKey, candidate);
    } else {
      candidate.indexes.forEach(index => dropped.add(index));
    }
  }
  return inputs.filter((_input, index) => !dropped.has(index));
};

const applyAtomicCrossJPairMarkers = (
  inputs: readonly RoutedEntityInput[],
  markers: ReadonlyMap<number, AtomicCrossJPairMarker>,
): RoutedEntityInput[] => inputs.map((input, inputIndex) => {
  const marker = markers.get(inputIndex);
  return marker
    ? { ...input, atomicCrossJurisdictionPair: { ...marker } }
    : input;
});

/**
 * Preserve complete cross-j cohorts before generic Entity-input merging.
 *
 * A locally produced pair may not have its transport envelope marker yet.
 * Merging those legs by Entity first can concatenate independent Account
 * inputs and turn valid 2-leg cohorts into an ambiguous 3-candidate group.
 * This marker only isolates structure; state-aware authorization and exact
 * Account-frame verification still happen in `admitAtomicCrossJAccountInputs`.
 */
export const markPotentialAtomicCrossJInputPairs = (
  inputs: readonly RoutedEntityInput[],
): RoutedEntityInput[] => {
  const markers = new Map<number, AtomicCrossJPairMarker>();
  for (const pair of selectPotentialCrossJAccountInputPairs(inputs)) {
    const source = inputs[pair.sourceInputIndex];
    const target = inputs[pair.targetInputIndex];
    if (!source || !target) continue;
    if (source.atomicCrossJurisdictionPair || target.atomicCrossJurisdictionPair) continue;
    // Local loopback inputs intentionally have no transport frame. Marking them
    // would make the Entity merge key require provenance that does not exist.
    if (!source.sourceRuntimeFrame || !target.sourceRuntimeFrame) continue;
    const marker = { phase: 'proposal' as const, pairKey: pair.pairKey };
    markers.set(pair.sourceInputIndex, marker);
    markers.set(pair.targetInputIndex, marker);
  }
  return applyAtomicCrossJPairMarkers(inputs, markers);
};

export const atomicCrossJPairIndexesThatDidNotCommit = (
  pairs: CrossJSelection['pairs'],
  outcomes: EntityInputOutcomes,
): Set<number> => {
  const committed = new Map(
    outcomes
      .filter(entry => entry.outcome.kind === 'committed' && entry.entityFrameCommitted)
      .map(entry => [entry.inputIndex, entry]),
  );
  const accountFrameCommitted = (
    inputIndex: number,
    expected: CrossJPair['sourceAccountFrame'],
  ): boolean =>
    committed
      .get(inputIndex)
      ?.committedAccountFrames.some(
        frame =>
          frame.counterpartyEntityId === expected.counterpartyEntityId.toLowerCase() &&
          frame.height === expected.height &&
          frame.stateHash === expected.stateHash.toLowerCase(),
      ) === true;
  return new Set(
    pairs
      .filter(
        pair =>
          !accountFrameCommitted(pair.sourceInputIndex, pair.sourceAccountFrame) ||
          !accountFrameCommitted(pair.targetInputIndex, pair.targetAccountFrame),
      )
      .flatMap(pair => [pair.sourceInputIndex, pair.targetInputIndex]),
  );
};

const keepAtomicPairsAdjacent = (
  env: RuntimeReplica,
  selection: CrossJSelection,
): CrossJSelection => {
  if (selection.pairs.length === 0) return selection;
  const firstLegToPair = new Map<number, readonly [number, number]>();
  const secondLegs = new Set<number>();
  for (const pair of selection.pairs) {
    const first = Math.min(pair.sourceInputIndex, pair.targetInputIndex);
    const second = Math.max(pair.sourceInputIndex, pair.targetInputIndex);
    if (firstLegToPair.has(first) || secondLegs.has(first) || firstLegToPair.has(second) || secondLegs.has(second)) {
      throw new Error('RUNTIME_CROSS_J_ACCOUNT_PAIR_INPUT_OVERLAP');
    }
    firstLegToPair.set(first, [first, second]);
    secondLegs.add(second);
  }
  // Keep every non-paired input in its original position and place each atomic
  // pair at its earliest leg so adjacent pairs never reorder earlier inputs.
  const groupedIndexes: number[] = [];
  for (let index = 0; index < selection.inputs.length; index += 1) {
    if (secondLegs.has(index)) continue;
    const pair = firstLegToPair.get(index);
    if (pair) groupedIndexes.push(pair[0], pair[1]);
    else groupedIndexes.push(index);
  }
  const groupedInputs: RoutedEntityInput[] = [];
  for (const inputIndex of groupedIndexes) {
    const input = selection.inputs[inputIndex];
    if (!input) throw new Error('RUNTIME_CROSS_J_ACCOUNT_PAIR_GROUPING_DIVERGED');
    groupedInputs.push(input);
  }
  const grouped = selectMatchedCrossJAccountInputPairs(env, groupedInputs);
  if (grouped.rejectedLegs.length > 0 || grouped.pairs.length !== selection.pairs.length) {
    throw new Error('RUNTIME_CROSS_J_ACCOUNT_PAIR_GROUPING_DIVERGED');
  }
  const markers = new Map<number, AtomicCrossJPairMarker>();
  for (const pair of grouped.pairs) {
    const marker = { phase: pair.phase, pairKey: pair.pairKey };
    markers.set(pair.sourceInputIndex, marker);
    markers.set(pair.targetInputIndex, marker);
  }
  return {
    ...grouped,
    inputs: applyAtomicCrossJPairMarkers(grouped.inputs, markers),
  };
};

const shortHex = (value: unknown): string => {
  if (typeof value !== 'string' || value.length === 0) return '-';
  return value.length > 14 ? `${value.slice(0, 8)}..${value.slice(-4)}` : value;
};

type CrossJDiagEnvView = Readonly<{
  state: Readonly<{
    eReplicas: ReadonlyMap<string, Readonly<{
      state: Readonly<{
        accounts: ReadonlyMap<string, Readonly<{
          currentFrame?: Readonly<{ height: number }>;
          pendingFrame?: Readonly<{ height: number }>;
        }>>;
      }>;
    }>>;
  }>;
}>;

/** Flatten rejected accountInput details to single-line strings so console depth limits never hide them. */
export const formatRejectedCrossJAccountInputs = (
  env: CrossJDiagEnvView,
  rejectedInput: Pick<RoutedEntityInput, 'entityId' | 'signerId'>,
  accountInputs: ReturnType<typeof summarizeAtomicCrossJAccountInput>['accountInputs'],
): string[] => {
  const replica = env.state.eReplicas.get(`${rejectedInput.entityId.toLowerCase()}:${rejectedInput.signerId.toLowerCase()}`);
  return accountInputs.slice(0, MAX_CROSS_J_LOG_SAMPLES).map(entry => {
    const pulls = entry.crossPulls.length === 0
      ? 'pulls=0'
      : `pulls=${entry.crossPulls.length}[${entry.crossPulls.slice(0, 2).map(pull => `${pull.leg}:${shortHex(pull.orderId)}`).join(',')}]`;
    const closes = entry.crossCloses.length === 0
      ? 'closes=0'
      : `closes=${entry.crossCloses.length}[${entry.crossCloses.slice(0, 2).map(close => `${close.leg}:${shortHex(close.orderId)}:${shortHex(close.pullId)}`).join(',')}]`;
    const heights = replica
      ? (() => {
          const account = replica.state.accounts.get(entry.fromEntityId.toLowerCase());
          const liveCurrent = account?.currentFrame?.height ?? null;
          const livePending = account?.pendingFrame?.height ?? null;
          return `liveH=${liveCurrent ?? '-'} pendH=${livePending ?? '-'}`;
        })()
      : 'replica=missing';
    return `${entry.kind} from=${shortHex(entry.fromEntityId)} to=${shortHex(entry.toEntityId)} ackH=${entry.ackHeight ?? '-'} propH=${entry.proposalHeight ?? '-'} ${heights} ${pulls} ${closes}`;
  });
};

export const admitAtomicCrossJAccountInputs = (
  env: RuntimeReplica,
  inputs: readonly RoutedEntityInput[],
  isReplay: boolean,
): { inputs: RoutedEntityInput[]; pairs: CrossJSelection['pairs'] } => {
  const received = coalesceExactAtomicProposalRetries(inputs);
  const matched = selectMatchedCrossJAccountInputPairs(env, received);
  // The journal already holds the answers, so replay decides nothing again.
  const answers = !isReplay && matched.rejectedLegs.length > 0;
  const coalescedInputs = answers ? answerUnpairedOpenings(env, received, matched.rejectedLegs) : received;
  const initial = answers ? selectMatchedCrossJAccountInputPairs(env, coalescedInputs) : matched;
  if (initial.pairs.length > 0) {
    runtimeLog.info('crossj.atomic_pair_admission', {
      inputCount: coalescedInputs.length,
      pairCount: initial.pairs.length,
      pairs: initial.pairs.slice(0, MAX_CROSS_J_LOG_SAMPLES).map(pair => ({
        sourceInputIndex: pair.sourceInputIndex,
        targetInputIndex: pair.targetInputIndex,
        sourceHeight: pair.sourceAccountFrame.height,
        targetHeight: pair.targetAccountFrame.height,
      })),
    });
  }
  if (initial.rejectedLegs.length > 0) {
    const reasonByInputIndex = new Map(
      initial.rejectedLegs.map(leg => [
        leg.inputIndex,
        leg.detail.length > 0 ? `${leg.reason}(${[...new Set(leg.detail)].sort().join('+')})` : leg.reason,
      ]),
    );
    const rejectedInputIndexes = [...reasonByInputIndex.keys()];
    if (isReplay) throw new Error('RUNTIME_REPLAY_CROSS_J_ACCOUNT_PAIR_INVALID');
    const reasonCounts: Record<string, number> = {};
    for (const reason of reasonByInputIndex.values()) {
      reasonCounts[reason] = (reasonCounts[reason] ?? 0) + 1;
    }
    const cohortBroken = initial.rejectedLegs.some(leg =>
      leg.reason === 'unpaired' ||
      leg.reason === 'pair-match-failed' ||
      leg.reason === 'atomic-group-invalid',
    );
    // OWNER DECISION (2026-12-25): Zero orphan cross-J inputs invariant — sibling
    // legs/pools must arrive synchronously in one cohort or the unpaired input is
    // cancelled/ignored immediately with a warning log and zero partial state mutation.
    env.warn('network', 'CROSS_J_ACCOUNT_PAIR_STRUCTURAL_MISMATCH', {
      received: coalescedInputs.length,
      rejectedCount: rejectedInputIndexes.length,
      reasonCounts,
      cohortBroken,
      rejectedSamples: rejectedInputIndexes
        .slice(0, MAX_CROSS_J_LOG_SAMPLES)
        .flatMap(inputIndex => {
          const rejectedInput = coalescedInputs[inputIndex];
          if (!rejectedInput) return [];
          const summary = summarizeAtomicCrossJAccountInput(rejectedInput, inputIndex);
          return [{
            inputIndex,
            reason: reasonByInputIndex.get(inputIndex),
            phase: rejectedInput.atomicCrossJurisdictionPair?.phase ?? null,
            accountInputCount: summary.accountInputs.length,
            accountInputs: formatRejectedCrossJAccountInputs(env, rejectedInput, summary.accountInputs).join(' | '),
            evidenceHash: keccak256(toUtf8Bytes(safeStringify(summary))),
          }];
        }),
    });
    recordRejectedAtomicCrossJInputs(
      env,
      'CROSS_J_ACCOUNT_PAIR_STRUCTURAL_MISMATCH',
      // The rejection paths are not interchangeable: an unpaired leg is a
      // transport or timing problem, an invalid candidate is an admission
      // problem, pair-match-failed means both legs arrived but the cohort did
      // not match, and an invalid atomic group is a cohort-construction
      // problem. Name the observed mix rather than asserting one of them.
      'Cross-j Account legs were dropped before Account consensus: ' +
        Object.entries(reasonCounts)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([reason, count]) => `${reason}=${count}`)
          .join(' '),
      // Unmatched / half cohorts are protocol bugs: both legs must arrive
      // symmetrically. Critical telemetry notifies without halting Runtime.
      cohortBroken ? 'critical' : 'warning',
      crossJRejectedCohortEntityScope(initial.rejectedLegs.map(({ inputIndex }) => coalescedInputs[inputIndex]?.entityId ?? '')),
    );
  }
  const structurallyRetained = initial.rejectedLegs.length > 0
    ? selectMatchedCrossJAccountInputPairs(env, initial.inputs)
    : initial;
  const selection = keepAtomicPairsAdjacent(env, structurallyRetained);
  if (selection.rejectedLegs.length > 0) {
    throw new Error('RUNTIME_CROSS_J_ACCOUNT_PAIR_SELECTION_UNSTABLE');
  }
  return selection;
};
