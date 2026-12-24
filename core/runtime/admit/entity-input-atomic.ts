import {
  normalizeEntityKey,
  receivedOpeningLocks,
  refuseOpeningHalves,
  removeRejectedCrossJAccountInputsByIndex,
} from '../delivery/topology/entity-routing.ts';
import { getEffectiveEntityInputTxs } from '../../entity/consensus/output/envelope';
import {
  accountInputAck,
  accountInputProposal,
} from '../../account/consensus/flush.ts';
import type { EntityReplica } from '../../entity/types.ts';
import type { CrossJurisdictionOpeningRefusal } from '../../types/cross-jurisdiction';
import type { RoutedEntityInput, RuntimeReplica } from '../types.ts';
import { commitEntityFrameCandidateState } from '../../entity/state-clone.ts';
import { resolveEntityInputReplica } from './entity-input-admission.ts';
import {
  isCommittedEntityInput,
  RuntimeEntityInputApplyError,
  type RuntimeEntityInputApplyOptions,
  type RuntimeEntityInputApplyResult,
  type RuntimeEntityInputBatchContext,
} from './entity-input-contract.ts';
import {
  collectCommittedAccountFrames,
  collectStagedEntityInput,
  stageExternalEntityInput,
  type StagedEntityInput,
} from './entity-input-staging.ts';
import { openAccountProposal } from '../../account/consensus/dispute/policy';
import { safeStringify } from '../../protocol/serialization';

export const atomicPairInputsMatch = (
  first: RoutedEntityInput,
  second: RoutedEntityInput | undefined,
): second is RoutedEntityInput => {
  const left = first.atomicCrossJurisdictionPair;
  const right = second?.atomicCrossJurisdictionPair;
  if (!left || !right) return false;
  if (left.phase !== right.phase || left.pairKey !== right.pairKey) return false;
  // One sender sends both legs: a stranger's input beside a leg must not become its sibling.
  if (normalizeEntityKey(first.from ?? '') !== normalizeEntityKey(second?.from ?? '')) return false;
  // Sibling legs are distinct Entities that happen to share a Runtime, and
  // buildCrossJProposalFrameCandidate only ever pairs candidates that target
  // different ones. This re-pairing walks adjacent inputs by their stamped
  // {phase, pairKey} alone, so a batch that puts two same-Entity inputs of one
  // pairKey side by side would otherwise form a pair the router never would.
  //
  // Two legs on one replica need no cross-Entity atomicity: they land in the
  // same Entity frame and already commit or abort together. Declining the pair
  // routes them through the ordinary path instead of failing the Runtime frame.
  return normalizeEntityKey(first.entityId) !== normalizeEntityKey(second.entityId);
};

const expectedAtomicAccountFrame = (
  input: RoutedEntityInput,
): {
  counterpartyEntityId: string;
  height: number;
  stateHash: string;
} | null => {
  const phase = input.atomicCrossJurisdictionPair?.phase;
  const expected = getEffectiveEntityInputTxs(input).flatMap(tx => {
    if (tx.type !== 'accountInput') return [];
    if (phase === 'proposal') {
      const frame = accountInputProposal(tx.data)?.frame;
      return frame
        ? [{
            counterpartyEntityId: tx.data.fromEntityId.toLowerCase(),
            height: frame.height,
            stateHash: String(frame.stateHash || '').toLowerCase(),
          }]
        : [];
    }
    const ack = accountInputAck(tx.data);
    return ack
      ? [{
          counterpartyEntityId: tx.data.fromEntityId.toLowerCase(),
          height: ack.height,
          stateHash: String(ack.frameHash || '').toLowerCase(),
        }]
      : [];
  });
  const [onlyExpected] = expected;
  return expected.length === 1 && onlyExpected ? onlyExpected : null;
};

const holdsAtomicLeg = (input: RoutedEntityInput, replica: EntityReplica): boolean => {
  const expected = expectedAtomicAccountFrame(input);
  if (!expected) return false;
  return collectCommittedAccountFrames(input, replica).some(frame =>
    frame.counterpartyEntityId === expected.counterpartyEntityId &&
    frame.height === expected.height &&
    frame.stateHash === expected.stateHash,
  );
};

const stagedAtomicLegCommitted = ({ input, result }: StagedEntityInput): boolean =>
  isCommittedEntityInput(result.outcome) && result.entityFrameCommitted && holdsAtomicLeg(input, result.nextReplica);

/** Our own frame holds the height of this leg. Both sides proposed at once: no fault, the peer sends the pair again. */
const stagedAtomicLegContested = ({ input, result }: StagedEntityInput): boolean => {
  const expected = expectedAtomicAccountFrame(input);
  if (!expected) return false;
  const account = result.nextReplica.state.accounts.get(expected.counterpartyEntityId);
  return account !== undefined && openAccountProposal(account)?.proposal.frame.height === expected.height;
};

/**
 * A peer chooses how many Account inputs ride in one leg: a valid ACK pair plus
 * one unrelated accountInput reaches this point. That is the sender's malformed
 * cohort, so it cancels the pair instead of halting the Runtime.
 */
const requiredAtomicAccountInputIndex = (input: RoutedEntityInput, inputIndex: number): number => {
  const indexes = (input.entityTxs ?? []).flatMap((tx, index) =>
    tx.type === 'accountInput' ? [index] : []);
  const [onlyIndex, ...extra] = indexes;
  if (onlyIndex === undefined || extra.length > 0) {
    throw new RuntimeEntityInputApplyError(
      input,
      false,
      new Error(`RUNTIME_CROSS_J_ATOMIC_ACCOUNT_INPUT_COUNT_INVALID:${input.entityId}:${indexes.length}`),
      'malformed-ingress',
      inputIndex,
    );
  }
  return onlyIndex;
};

const describeStagedAtomicLeg = (staged: StagedEntityInput): Record<string, unknown> => {
  const expected = expectedAtomicAccountFrame(staged.input);
  const account = expected
    ? staged.result.nextReplica.state.accounts.get(expected.counterpartyEntityId)
    : undefined;
  return {
    entityId: staged.input.entityId,
    signerId: staged.input.signerId,
    sourceRuntimeFrame: staged.input.sourceRuntimeFrame ?? null,
    marker: staged.input.atomicCrossJurisdictionPair ?? null,
    expected,
    outcome: staged.result.outcome,
    entityFrameCommitted: staged.result.entityFrameCommitted,
    entityHeight: staged.result.nextReplica.state.height,
    account: account
      ? {
          currentHeight: account.currentFrame.height,
          currentHash: account.currentFrame.stateHash,
          pendingHeight: account.pendingFrame?.height ?? null,
          pendingHash: account.pendingFrame?.stateHash ?? null,
          mempoolTxs: account.mempool.length,
        }
      : null,
    committedAccountFrames: collectCommittedAccountFrames(
      staged.input,
      staged.result.nextReplica,
    ),
  };
};

const atomicPairProtocolRejection = (
  error: unknown,
): RuntimeEntityInputApplyError | null => {
  if (
    !(error instanceof RuntimeEntityInputApplyError) ||
    !error.isRemoteIngress
  ) {
    return null;
  }
  if (error.failureKind === 'malformed-ingress') return error;
  return null;
};

const recordAtomicPairRejection = (
  context: RuntimeEntityInputBatchContext,
  inputIndexes: [number, number],
  code: RuntimeEntityInputApplyResult['rejectedAtomicPairs'][number]['code'],
  detail: string,
  entityIds: [string, string],
): void => {
  context.rejectedAtomicPairs.push({ inputIndexes, code, detail, entityIds });
  for (const inputIndex of inputIndexes) {
    context.inputOutcomes.push({
      inputIndex,
      outcome: { kind: 'rejected', code },
      entityFrameCommitted: false,
      committedAccountFrames: [],
    });
  }
};

/**
 * Both Account legs of a failed atomic cohort are cancelled together. Any other
 * Entity payload in those inputs survives without the violating accountInputs
 * and without the marker, so the same pair can never form again — never a
 * one-sided Account settle of the broken pair.
 */
const retainedNonAtomicInputs = (
  env: RuntimeReplica,
  pair: readonly [RoutedEntityInput, RoutedEntityInput],
): RoutedEntityInput[] =>
  pair
    .flatMap(input => removeRejectedCrossJAccountInputsByIndex(env, [input], new Set([0])))
    .map(({ atomicCrossJurisdictionPair: _marker, ...input }) => input);

const assertAtomicPairEligibility = (
  pair: readonly [RoutedEntityInput, RoutedEntityInput],
): void => {
  // A plain payment input is never stamped and must never be entangled with
  // cross-J atomicity by a future routing bug.
  if (!pair[0].atomicCrossJurisdictionPair || !pair[1].atomicCrossJurisdictionPair) {
    throw new Error(
      `RUNTIME_ATOMIC_PAIR_MISSING_CROSS_J_STAMP:${pair[0].entityId}:${pair[1].entityId}`,
    );
  }
};

const publishCommittedAtomicPair = async (
  env: RuntimeReplica,
  staged: readonly [StagedEntityInput, StagedEntityInput],
  options: RuntimeEntityInputApplyOptions,
  context: RuntimeEntityInputBatchContext,
): Promise<void> => {
  // No effect escapes before both touched Account candidates are committable.
  for (const entry of staged) {
    commitEntityFrameCandidateState(entry.result.nextReplica.state);
  }
  for (const entry of staged) collectStagedEntityInput(env, entry, options, context);
};

const stageAtomicLeg = (
  env: RuntimeReplica,
  input: RoutedEntityInput,
  inputIndex: number,
  options: RuntimeEntityInputApplyOptions,
  requiredIndex = requiredAtomicAccountInputIndex(input, inputIndex),
): Promise<StagedEntityInput> => stageExternalEntityInput(env, input, inputIndex, options, false, false, requiredIndex);

type OpeningHalf = {
  staged?: StagedEntityInput;
  /** `later`: this Account cannot sign on the base of the half now, so it has no answer yet. */
  answer: 'signed' | 'later' | CrossJurisdictionOpeningRefusal;
};

/** The half does not follow the head, our own winning frame holds its height, or a signed settlement holds the next nonces. */
const cannotSignOpeningNow = (replica: EntityReplica, input: RoutedEntityInput): boolean => {
  const expected = expectedAtomicAccountFrame(input);
  const account = expected && replica.state.accounts.get(expected.counterpartyEntityId);
  if (!expected || !account) return false;
  const weAreLeft = account.proofHeader.fromEntity.toLowerCase() === account.state.leftEntity.toLowerCase();
  return expected.height !== account.currentHeight + 1
    || (weAreLeft && openAccountProposal(account)?.proposal.frame.height === expected.height)
    || account.state.settlementWorkspace?.nonceAtSign !== undefined;
};

/** The verdict of one Account on its half. Nothing of it is published here. */
const judgeOpeningHalf = async (
  env: RuntimeReplica,
  input: RoutedEntityInput,
  inputIndex: number,
  options: RuntimeEntityInputApplyOptions,
): Promise<OpeningHalf> => {
  const { replica } = resolveEntityInputReplica(env, input);
  const orderIds = receivedOpeningLocks(input).map(({ data }) => data.route.orderId);
  // An earlier pair of this Runtime frame may have used the permission up. Only a copy of what it committed is signed again.
  const permitted = orderIds.every(orderId => replica.state.crossJurisdictionAuthorizations?.has(orderId));
  if (!permitted && !holdsAtomicLeg(input, replica)) {
    return { answer: cannotSignOpeningNow(replica, input) ? 'later' : 'no-permission' };
  }
  try {
    const staged = await stageAtomicLeg(env, input, inputIndex, options);
    if (stagedAtomicLegCommitted(staged)) return { staged, answer: 'signed' };
    const next = staged.result.nextReplica;
    const [reason] = orderIds.flatMap(orderId => next.state.crossJurisdictionSwaps?.get(orderId)?.openingRefusal ?? []);
    return { staged, answer: reason ?? (cannotSignOpeningNow(next, input) ? 'later' : 'invalid') };
  } catch (error) {
    if (options.isReplay || !atomicPairProtocolRejection(error)) throw error;
    return { answer: cannotSignOpeningNow(replica, input) ? 'later' : 'invalid' };
  }
};

/**
 * One answer for both halves of an opening: the wallet signs both, or refuses both, or says nothing yet. Returns null
 * when both are signed. Refused halves come back without a pair marker, each with the first reason, Source first: they
 * open the next Runtime frame, where each Account refuses its own half and both permissions end.
 */
const answerOpeningPair = async (
  env: RuntimeReplica,
  pair: readonly [RoutedEntityInput, RoutedEntityInput],
  indexes: [number, number],
  options: RuntimeEntityInputApplyOptions,
  context: RuntimeEntityInputBatchContext,
): Promise<RoutedEntityInput[] | null> => {
  const first = await judgeOpeningHalf(env, pair[0], indexes[0], options);
  const second = await judgeOpeningHalf(env, pair[1], indexes[1], options);
  if (first.staged && second.staged && first.answer === 'signed' && second.answer === 'signed') {
    await publishCommittedAtomicPair(env, [first.staged, second.staged], options, context);
    return null;
  }
  if (options.isReplay) throw new Error('RUNTIME_REPLAY_CROSS_J_ACCOUNT_PAIR_NOT_COMMITTED');
  const halves = [{ input: pair[0], ...first }, { input: pair[1], ...second }];
  if (receivedOpeningLocks(pair[0])[0]?.data.leg === 'target') halves.reverse();
  for (const { answer } of halves) {
    if (answer !== 'signed' && answer !== 'later') return halves.map(({ input }) => refuseOpeningHalves(input, () => answer));
  }
  recordAtomicPairRejection(
    context,
    indexes,
    'CROSS_J_ACCOUNT_PAIR_HEIGHT_CONTESTED',
    safeStringify({
      reason: 'One or both Accounts cannot sign on the base of this opening now',
      legs: halves.map(({ staged, answer }) => ({ answer, ...(staged ? describeStagedAtomicLeg(staged) : {}) })),
    }),
    [pair[0].entityId, pair[1].entityId],
  );
  return retainedNonAtomicInputs(env, pair);
};

/**
 * Commits both legs and returns null, or commits neither and returns what the next Runtime frame starts with.
 *
 * This is the rule a cross-chain swap stands on: the user signs both legs or neither, so no moment exists at which the
 * Hub can take Source while Target is open. Do not split it into two messages. A signature that left cannot be taken
 * back, so a user who signed Source and hears nothing cannot tell "refused" from "kept for later"; if it then releases
 * Target, the Hub uses the signature and the user loses the whole amount (`sequential_legs_loses`). Never releasing
 * Target is no way out: every cancelled order would hold its capacity forever, and a market maker cancels all day. The proof for any Hub and any user is in proofs/lean/CrossJ.lean (`user_safe`, `hub_safe`).
 */
export const applyAtomicEntityInputPair = async (
  env: RuntimeReplica,
  pair: readonly [RoutedEntityInput, RoutedEntityInput],
  firstInputIndex: number,
  options: RuntimeEntityInputApplyOptions,
  context: RuntimeEntityInputBatchContext,
): Promise<RoutedEntityInput[] | null> => {
  assertAtomicPairEligibility(pair);
  const entityIds: [string, string] = [pair[0].entityId, pair[1].entityId];
  const indexes: [number, number] = [
    firstInputIndex,
    firstInputIndex + 1,
  ];
  if (pair[0].atomicCrossJurisdictionPair?.phase === 'proposal' && pair.every(input => receivedOpeningLocks(input).length > 0)) {
    return answerOpeningPair(env, pair, indexes, options, context);
  }
  let staged: [StagedEntityInput, StagedEntityInput];
  try {
    const requiredIndexes: [number, number] = [
      requiredAtomicAccountInputIndex(pair[0], indexes[0]),
      requiredAtomicAccountInputIndex(pair[1], indexes[1]),
    ];
    staged = [
      await stageAtomicLeg(env, pair[0], indexes[0], options, requiredIndexes[0]),
      await stageAtomicLeg(env, pair[1], indexes[1], options, requiredIndexes[1]),
    ];
  } catch (error) {
    const rejection = atomicPairProtocolRejection(error);
    if (!rejection || options.isReplay) throw error;
    recordAtomicPairRejection(
      context,
      indexes,
      'CROSS_J_ACCOUNT_PAIR_PROTOCOL_REJECTED',
      rejection.message,
      entityIds,
    );
    return retainedNonAtomicInputs(env, pair);
  }

  if (!staged.every(stagedAtomicLegCommitted)) {
    if (options.isReplay) {
      throw new Error('RUNTIME_REPLAY_CROSS_J_ACCOUNT_PAIR_NOT_COMMITTED');
    }
    recordAtomicPairRejection(
      context,
      indexes,
      staged.some(stagedAtomicLegContested) ? 'CROSS_J_ACCOUNT_PAIR_HEIGHT_CONTESTED' : 'CROSS_J_ACCOUNT_PAIR_NOT_COMMITTED',
      safeStringify({
        reason: 'One or both signed Account legs were stale or rejected',
        legs: staged.map(describeStagedAtomicLeg),
      }),
      entityIds,
    );
    return retainedNonAtomicInputs(env, pair);
  }

  await publishCommittedAtomicPair(env, staged, options, context);
  return null;
};
