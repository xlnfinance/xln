import {
  normalizeEntityKey,
  removeRejectedCrossJAccountInputsByIndex,
} from '../delivery/topology/entity-routing.ts';
import { getEffectiveEntityInputTxs } from '../../entity/consensus/output/envelope';
import {
  accountInputAck,
  accountInputProposal,
} from '../../account/consensus/flush.ts';
import type { RoutedEntityInput, RuntimeReplica } from '../types.ts';
import { commitEntityFrameCandidateState } from '../../entity/state-clone.ts';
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
import { isolatedTargetPull, isTargetRepayment } from '../../account/consensus/dispute/deadline-policy';
import { collectRuntimeEntityContext, describeEntityInputCommitShape } from './entity-context-collection';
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

const stagedAtomicLegCommitted = (staged: StagedEntityInput): boolean => {
  if (
    !isCommittedEntityInput(staged.result.outcome) ||
    !staged.result.entityFrameCommitted
  ) {
    return false;
  }
  const expected = expectedAtomicAccountFrame(staged.input);
  if (!expected) return false;
  return collectCommittedAccountFrames(
    staged.input,
    staged.result.nextReplica,
  ).some(frame =>
    frame.counterpartyEntityId === expected.counterpartyEntityId &&
    frame.height === expected.height &&
    frame.stateHash === expected.stateHash,
  );
};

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

const openingProposal = ({ input }: StagedEntityInput) => {
  if (input.atomicCrossJurisdictionPair?.phase !== 'proposal') return undefined;
  const [tx, extra] = getEffectiveEntityInputTxs(input);
  if (extra || tx?.type !== 'accountInput' || tx.data.kind !== 'ack_frame') return undefined;
  return tx.data;
};

// The router already checked both authorizations. Use only a fresh, isolated
// opening with a valid source candidate and a certified target refusal. No
// opening frame, source ACK or source-side effect may escape this branch.
const targetCreditRefusal = (
  env: RuntimeReplica,
  source: StagedEntityInput,
  target: StagedEntityInput,
): boolean => {
  const from = openingProposal(source);
  const to = openingProposal(target);
  if (!from || from.ack || !to || !stagedAtomicLegCommitted(source)
    || !target.result.entityFrameCommitted || !isCommittedEntityInput(target.result.outcome)) return false;
  const [lock, extra] = from.proposal.frame.accountTxs;
  const pull = isolatedTargetPull(to.proposal.frame);
  if (extra || lock?.type !== 'cross_pull_lock' || lock.data.leg !== 'source'
    || !pull || pull.orderId !== lock.data.route.orderId
    || pull.routeHash !== lock.data.route.routeHash) return false;
  const original = env.state.eReplicas.get(source.replicaKey)?.state.accounts.get(from.fromEntityId);
  const previous = env.state.eReplicas.get(target.replicaKey)?.state.accounts.get(to.fromEntityId);
  const next = target.result.nextReplica.state.accounts.get(to.fromEntityId);
  if (!original || original.currentHeight + 1 !== from.proposal.frame.height || original.pendingFrame
    || !previous || !next || next.pendingFrame || previous.currentHeight === 0
    || next.currentHeight + 1 !== to.proposal.frame.height || to.fromEntityId !== previous.state.leftEntity
    || target.result.jOutputs.length !== 0) return false;
  // The issuer can bundle the ACK of a partial repayment with the next
  // opening attempt. Preserve only that independently committed prefix.
  const prefix = previous.pendingFrame;
  if (prefix) {
    if (!to.ack || !isTargetRepayment(previous.state, pull.tokenId, prefix)
      || to.ack.height !== prefix.height || to.ack.frameHash !== prefix.stateHash
      || next.currentHeight !== prefix.height || next.currentFrame.stateHash !== prefix.stateHash) return false;
  } else if (previous.currentFrame.stateHash !== next.currentFrame.stateHash
    || previous.currentHeight !== next.currentHeight
    || (to.ack && (to.ack.height !== previous.currentHeight || to.ack.frameHash !== previous.currentFrame.stateHash))) {
    return false;
  }
  const [reply, otherReply] = target.result.outputs;
  if (!reply || otherReply) return false;
  const [tx, otherTx] = getEffectiveEntityInputTxs(reply);
  if (otherTx || tx?.type !== 'accountInput' || tx.data.kind !== 'dispute'
    || tx.data.toEntityId !== to.fromEntityId || tx.data.fromEntityId !== to.toEntityId) return false;
  const signed = tx.data.disputeHanko;
  const proposed = to.proposal.disputeHanko;
  return Boolean(signed.hanko && proposed?.hanko && signed.proposerIsLeft && proposed.proposerIsLeft
    && signed.proofNonce === proposed.proofNonce + 1 && signed.hash === next.currentDisputeHash
    && signed.proofBodyHash === next.currentDisputeProofBodyHash);
};

/** The Account refused the opening and answered with its unchanged state, signed again. */
const refusesOpening = (staged: StagedEntityInput): boolean => {
  const { input, result } = staged;
  if (input.atomicCrossJurisdictionPair?.phase !== 'proposal' || stagedAtomicLegCommitted(staged)) return false;
  const peer = expectedAtomicAccountFrame(input)?.counterpartyEntityId;
  return result.entityFrameCommitted && isCommittedEntityInput(result.outcome)
    && result.outputs.some(output => getEffectiveEntityInputTxs(output).some(tx =>
      tx.type === 'accountInput' && tx.data.kind === 'dispute' && tx.data.toEntityId.toLowerCase() === peer));
};

const publishCreditRefusal = (
  env: RuntimeReplica,
  staged: readonly [StagedEntityInput, StagedEntityInput],
  target: StagedEntityInput,
  options: RuntimeEntityInputApplyOptions,
  context: RuntimeEntityInputBatchContext,
): void => {
  // Replay must see both original proposals and both decision contexts,
  // even though the source candidate was never published.
  commitEntityFrameCandidateState(target.result.nextReplica.state);
  for (const entry of staged) {
    if (entry === target) {
      collectStagedEntityInput(env, entry, options, context);
      continue;
    }
    const { entityContext, appliedInput } = entry.result;
    if (entityContext) {
      collectRuntimeEntityContext(context.entityContexts, entry.input.entityId, entry.replicaKey,
        entityContext, describeEntityInputCommitShape(entry.input), context.entityCommitInputShapes);
    }
    context.appliedEntityInputs.push(appliedInput);
    context.inputOutcomes.push({
      inputIndex: entry.inputIndex,
      outcome: { kind: 'rejected', code: 'CROSS_J_ACCOUNT_PAIR_REFUSED' },
      entityFrameCommitted: false,
      committedAccountFrames: [],
    });
  }
};

/**
 * Commits both legs and returns null, or commits neither and returns their unrelated payload. When both Accounts
 * refuse the opening, neither leg holds it, so both refusals leave and the Hub withdraws both proposals.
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
  const failuresBefore = context.failedEntityProposals.length;
  let staged: [StagedEntityInput, StagedEntityInput];
  try {
    const requiredIndexes: [number, number] = [
      requiredAtomicAccountInputIndex(pair[0], indexes[0]),
      requiredAtomicAccountInputIndex(pair[1], indexes[1]),
    ];
    const firstStage = await stageExternalEntityInput(
      env,
      pair[0],
      indexes[0],
      options,
      false,
      false,
      requiredIndexes[0],
    );
    const secondStage = await stageExternalEntityInput(
      env,
      pair[1],
      indexes[1],
      options,
      false,
      false,
      requiredIndexes[1],
    );
    staged = [firstStage, secondStage];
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
    if (context.failedEntityProposals.length === failuresBefore) {
      if (staged.every(refusesOpening)) {
        await publishCommittedAtomicPair(env, staged, options, context);
        context.rejectedAtomicPairs.push({
          inputIndexes: indexes, entityIds, code: 'CROSS_J_ACCOUNT_PAIR_REFUSED',
          detail: 'Both Accounts refused the opening. Neither opening leg committed.',
        });
        return [];
      }
      for (const [source, target] of [[staged[0], staged[1]], [staged[1], staged[0]]] as const) {
        if (!targetCreditRefusal(env, source, target)) continue;
        publishCreditRefusal(env, staged, target, options, context);
        context.rejectedAtomicPairs.push({
          inputIndexes: indexes, entityIds, code: 'CROSS_J_ACCOUNT_PAIR_REFUSED',
          detail: 'Target creditor refused the opening. Neither opening leg committed.',
        });
        // End this Runtime frame before another input can reuse the source
        // Entity height whose decision context is needed for replay.
        return [];
      }
    }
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
