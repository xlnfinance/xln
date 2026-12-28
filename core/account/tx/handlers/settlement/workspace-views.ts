import { haltRuntimeFailure } from '../../../../protocol/errors/failure-taxonomy';
import { decodeHankoEnvelope } from '../../../../hanko/codec';
import type { HankoString } from '../../../../types/hanko';
import type { SettlementWorkspace } from '../../../../types/account';
import { hasNonEmptyString } from '../../../../support/boundary-guards';

type CompletePostSettlementProof = NonNullable<
  SettlementWorkspace['postSettlementDisputeProof']
> & {
  leftHanko: HankoString;
  rightHanko: HankoString;
};

type PinnedSettlementWorkspace = SettlementWorkspace & {
  compiledDiffs: NonNullable<SettlementWorkspace['compiledDiffs']>;
  compiledForgiveDebts: NonNullable<SettlementWorkspace['compiledForgiveDebts']>;
  settlementHash: string;
  nonceAtSign: number;
  postSettlementDisputeProof: NonNullable<SettlementWorkspace['postSettlementDisputeProof']>;
};

export type UnsignedSettlementWorkspace = SettlementWorkspace & {
  status: 'draft' | 'awaiting_counterparty';
  compiledDiffs?: never;
  compiledForgiveDebts?: never;
  leftHanko?: never;
  rightHanko?: never;
  settlementHash?: never;
  nonceAtSign?: never;
  postSettlementDisputeProof?: never;
};

type HankoPendingSettlementWorkspace = PinnedSettlementWorkspace & {
  status: 'awaiting_counterparty';
  leftHanko?: never;
  rightHanko?: never;
};

type ReadySettlementWorkspaceBase = PinnedSettlementWorkspace & {
  status: 'ready_to_submit';
  postSettlementDisputeProof: CompletePostSettlementProof;
};

type ReadySettlementWorkspace =
  | (ReadySettlementWorkspaceBase & {
      executorIsLeft: true;
      leftHanko?: never;
      rightHanko: HankoString;
    })
  | (ReadySettlementWorkspaceBase & {
      executorIsLeft: false;
      leftHanko: HankoString;
      rightHanko?: never;
    });

type SubmittedSettlementWorkspace = Omit<
  ReadySettlementWorkspace,
  'status'
> & { status: 'submitted' };

/** The Hanko that this side has given, for a workspace or for the proof that follows its settlement. */
export const hankoOfSide = (
  signed: Pick<SettlementWorkspace, 'leftHanko' | 'rightHanko'> | undefined,
  sideIsLeft: boolean,
): HankoString | undefined => sideIsLeft ? signed?.leftHanko : signed?.rightHanko;

/** Any evidence of a signature freezes the workspace. */
export const hasSettlementEvidence = (workspace: SettlementWorkspace): boolean => Boolean(
  workspace.settlementHash || workspace.leftHanko || workspace.rightHanko || workspace.postSettlementDisputeProof,
);

type ValidSettlementWorkspacePhase =
  | UnsignedSettlementWorkspace
  | HankoPendingSettlementWorkspace
  | ReadySettlementWorkspace
  | SubmittedSettlementWorkspace;

const hasPinnedBody = (workspace: SettlementWorkspace): workspace is PinnedSettlementWorkspace =>
  Array.isArray(workspace.compiledDiffs)
    && Array.isArray(workspace.compiledForgiveDebts)
    && hasNonEmptyString(workspace.settlementHash)
    && typeof workspace.nonceAtSign === 'number'
    && Number.isSafeInteger(workspace.nonceAtSign)
    && workspace.nonceAtSign > 0
    && workspace.postSettlementDisputeProof !== undefined;

export const isUnsignedSettlementWorkspace = (
  workspace: SettlementWorkspace,
): workspace is UnsignedSettlementWorkspace => (
  workspace.status === 'draft' || workspace.status === 'awaiting_counterparty'
) && workspace.compiledDiffs === undefined
  && workspace.compiledForgiveDebts === undefined
  && workspace.leftHanko === undefined
  && workspace.rightHanko === undefined
  && workspace.settlementHash === undefined
  && workspace.nonceAtSign === undefined
  && workspace.postSettlementDisputeProof === undefined;

export const isHankoPendingSettlementWorkspace = (
  workspace: SettlementWorkspace,
): workspace is HankoPendingSettlementWorkspace => workspace.status === 'awaiting_counterparty'
  && hasPinnedBody(workspace)
  && (
    hasNonEmptyString(workspace.postSettlementDisputeProof.leftHanko)
    || hasNonEmptyString(workspace.postSettlementDisputeProof.rightHanko)
  )
  // The executor never sends a settlement Hanko. The peer's comes last, and with it the workspace
  // becomes ready in the same transition.
  && workspace.leftHanko === undefined
  && workspace.rightHanko === undefined;

const hasCompletePostProof = (
  workspace: PinnedSettlementWorkspace,
): workspace is PinnedSettlementWorkspace & {
  postSettlementDisputeProof: CompletePostSettlementProof;
} => hasNonEmptyString(workspace.postSettlementDisputeProof.leftHanko)
  && hasNonEmptyString(workspace.postSettlementDisputeProof.rightHanko);

const hasExactNonExecutorHanko = (workspace: SettlementWorkspace): boolean =>
  workspace.executorIsLeft
    ? workspace.leftHanko === undefined && hasNonEmptyString(workspace.rightHanko)
    : hasNonEmptyString(workspace.leftHanko) && workspace.rightHanko === undefined;

export const isReadySettlementWorkspace = (
  workspace: SettlementWorkspace,
): workspace is ReadySettlementWorkspace => workspace.status === 'ready_to_submit'
  && hasPinnedBody(workspace)
  && hasCompletePostProof(workspace)
  && hasExactNonExecutorHanko(workspace);

export const isSubmittedSettlementWorkspace = (
  workspace: SettlementWorkspace,
): workspace is SubmittedSettlementWorkspace => workspace.status === 'submitted'
  && hasPinnedBody(workspace)
  && hasCompletePostProof(workspace)
  && hasExactNonExecutorHanko(workspace);

/**
 * Every Hanko was verified when it came in. One that is present and no longer decodes is damage,
 * not a retired board, so it stops the Runtime. Whether one may be absent is for the phase to say.
 */
export const assertSettlementHankosDecode = ({ leftHanko, rightHanko, postSettlementDisputeProof: proof }: SettlementWorkspace): void => {
  for (const hanko of [leftHanko, rightHanko, proof?.leftHanko, proof?.rightHanko]) {
    if (hanko === undefined) continue;
    try { decodeHankoEnvelope(hanko); }
    catch (error) {
      throw haltRuntimeFailure('SETTLEMENT_WORKSPACE_CORRUPTION', error instanceof Error ? error.message : String(error), error);
    }
  }
};

/**
 * Evidence enters memory through restore, which ends here, and through the Account's own
 * transitions, which verify each Hanko. Transitions therefore do not judge the phase again.
 */
export const assertSettlementWorkspacePhase = (
  workspace: SettlementWorkspace,
  context: string,
): ValidSettlementWorkspacePhase => {
  assertSettlementHankosDecode(workspace);
  if (
    isUnsignedSettlementWorkspace(workspace)
    || isHankoPendingSettlementWorkspace(workspace)
    || isReadySettlementWorkspace(workspace)
    || isSubmittedSettlementWorkspace(workspace)
  ) return workspace;
  throw new Error(`${context}_PHASE_INVALID:${workspace.status}`);
};
