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
  // The last Hanko to arrive makes the workspace ready in the same transition.
  && !(hasCompletePostProof(workspace) && hasNonEmptyString(workspace.executorIsLeft ? workspace.rightHanko : workspace.leftHanko));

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

/** Every Hanko was decoded when it came in. Bytes that no longer decode are damage, not a retired board. */
export const settlementHankosDecode = ({ leftHanko, rightHanko, postSettlementDisputeProof: proof }: SettlementWorkspace): boolean =>
  [leftHanko, rightHanko, proof?.leftHanko, proof?.rightHanko]
    .every(hanko => hanko === undefined || /^0x(?:[0-9a-fA-F]{2})+$/.test(hanko));

export const assertSettlementWorkspacePhase = (
  workspace: SettlementWorkspace,
  context: string,
): ValidSettlementWorkspacePhase => {
  if (settlementHankosDecode(workspace) && (
    isUnsignedSettlementWorkspace(workspace)
    || isHankoPendingSettlementWorkspace(workspace)
    || isReadySettlementWorkspace(workspace)
    || isSubmittedSettlementWorkspace(workspace)
  )) return workspace;
  throw new Error(`${context}_PHASE_INVALID:${workspace.status}`);
};
