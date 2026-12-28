import { ethers } from 'ethers';

import type { AccountReplica, AccountState, AccountTx, Delta, SettlementOp, SettlementWorkspace } from '../../../../types/account';
import { computeCanonicalKeccakLeafRoot } from '../../../commitment/state-root';
import { deriveDelta } from '../../../utils';
import {
  assertSettlementTokenId,
  compileOps,
  getMinimumSafeSettlementNonce,
} from '../../../../protocol/settlement/operations';
import { FailureDispositionError, haltRuntimeFailure } from '../../../../protocol/errors/failure-taxonomy';
import { createStructuredLogger } from '../../../../support/logger';
import { uncommittedAccountTxs } from '../../../input/mempool';
import { addHold, releaseHold, type HoldSide } from '../../hold-utils';
import {
  buildAccountProofBody,
  createDisputeProofHashWithNonce,
  createSettlementHashWithNonce,
} from '../../../../protocol/dispute/proof-builder';
import { getAccountStateDomain, requireAccountClauseEvaluatorAddress } from '../../../consensus/helpers';
import type { AccountConsensusContext } from '../../../consensus/context';
import {
  createSettlementDeltaValue,
  projectSettlementDeltaOverrides,
  settlementHoldForDiff,
} from '../../../settlement/settlement-projection';
import { ACCOUNT_TX_REJECTION_CODES, type AccountTxRejection, type ApplyAccountTxResult } from '../../apply-types';
import { accountTxApplied, accountTxRejected, accountTxValidationRejected } from '../../apply-result';
import {
  hankoOfSide,
  hasSettlementEvidence,
  isUnsignedSettlementWorkspace,
  type UnsignedSettlementWorkspace,
} from './workspace-views';
import {
  isAccountDraftReplica,
  type AccountDraftReplica,
} from '../../../state/account-state-draft';
import { requirePersistentAccountStateMap } from '../../../state/persistent-state-map';

type SettleTransitionTx = Extract<AccountTx, { type: 'settle_transition' }>;
type UpsertTransition = Extract<SettleTransitionTx['data'], { kind: 'upsert' }>;
type HankoTransition = Extract<SettleTransitionTx['data'], { kind: 'hanko' }>;
type PostSettlementProof = NonNullable<SettlementWorkspace['postSettlementDisputeProof']>;

export const hasPendingSettlementTransition = (
  account: Pick<AccountReplica, 'mempool' | 'pendingFrame'>,
  stagedTxs: readonly AccountTx[] = [],
): boolean =>
  uncommittedAccountTxs(account, stagedTxs).some(tx => tx.type === 'settle_transition');

const transitionLog = createStructuredLogger('account.settle');
const WORKSPACE_DOMAIN = 'xln:settlement-workspace:v1';

class SettlementHankoNonceMismatchError extends Error {
  constructor(readonly rejection: Extract<AccountTxRejection, { kind: 'settlement_hanko_nonce_mismatch' }>) {
    super(rejection.message);
  }
}

const assertVersion = (revision: number): void => {
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new Error(`SETTLEMENT_WORKSPACE_VERSION_INVALID:${String(revision)}`);
  }
};

const assertWorkspaceHash = (value: string, context: string): string => {
  if (!ethers.isHexString(value, 32)) throw new Error(`${context}:${String(value)}`);
  return value.toLowerCase();
};

export const assertSettlementOps = (ops: readonly SettlementOp[]): void => {
  if (!Array.isArray(ops) || ops.length === 0) throw new Error('SETTLEMENT_WORKSPACE_OPS_EMPTY');
  for (const [index, op] of ops.entries()) {
    assertSettlementTokenId(op.tokenId, `workspace-op=${index}`);
    if (op.type === 'r2c' || op.type === 'c2r' || op.type === 'r2r') {
      if (typeof op.amount !== 'bigint' || op.amount <= 0n) {
        throw new Error(`SETTLEMENT_WORKSPACE_AMOUNT_INVALID:index=${index}`);
      }
      continue;
    }
    if (op.type === 'rawDiff') {
      if (
        typeof op.leftDiff !== 'bigint' ||
        typeof op.rightDiff !== 'bigint' ||
        typeof op.collateralDiff !== 'bigint' ||
        typeof op.ondeltaDiff !== 'bigint'
      ) {
        throw new Error(`SETTLEMENT_WORKSPACE_RAW_DIFF_INVALID:index=${index}`);
      }
      continue;
    }
    if (op.type !== 'forgive') {
      const unknown = op as { type?: unknown };
      throw new Error(`SETTLEMENT_WORKSPACE_OP_INVALID:index=${index}:type=${String(unknown.type)}`);
    }
  }
};

const canonicalWorkspaceBody = (
  account: Pick<AccountState, 'leftEntity' | 'rightEntity'>,
  workspace: Pick<SettlementWorkspace, 'revision' | 'ops' | 'lastModifiedByLeft' | 'executorIsLeft' | 'memo'>,
) => ({
  domain: WORKSPACE_DOMAIN,
  leftEntity: account.leftEntity.toLowerCase(),
  rightEntity: account.rightEntity.toLowerCase(),
  revision: workspace.revision,
  ops: workspace.ops,
  lastModifiedByLeft: workspace.lastModifiedByLeft,
  executorIsLeft: workspace.executorIsLeft,
  ...(workspace.memo !== undefined ? { memo: workspace.memo } : {}),
});

export const createSettlementWorkspaceHash = (
  account: Pick<AccountState, 'leftEntity' | 'rightEntity'>,
  workspace: Pick<SettlementWorkspace, 'revision' | 'ops' | 'lastModifiedByLeft' | 'executorIsLeft' | 'memo'>,
): string => computeCanonicalKeccakLeafRoot(
  'settlement.workspace',
  'body',
  canonicalWorkspaceBody(account, workspace),
);

const WORKSPACE_STATUSES: readonly SettlementWorkspace['status'][] =
  ['draft', 'awaiting_counterparty', 'ready_to_submit', 'submitted'];

const corruptWorkspace = (message: string): Error =>
  haltRuntimeFailure('SETTLEMENT_WORKSPACE_CORRUPTION', message);

/** Only this Runtime writes the stored workspace, so a broken one is a local fault and never a wrong request. */
export const assertCanonicalSettlementWorkspace = (
  account: Pick<AccountState, 'leftEntity' | 'rightEntity'>,
  workspace: SettlementWorkspace,
): string => {
  let stored: string;
  if (!WORKSPACE_STATUSES.includes(workspace.status)) {
    throw corruptWorkspace(`SETTLEMENT_WORKSPACE_PHASE_INVALID:${String(workspace.status)}`);
  }
  try {
    stored = assertWorkspaceHash(workspace.workspaceHash, 'SETTLEMENT_WORKSPACE_HASH_INVALID');
  } catch (error) {
    throw corruptWorkspace(error instanceof Error ? error.message : String(error));
  }
  const expected = createSettlementWorkspaceHash(account, workspace).toLowerCase();
  if (stored !== expected) {
    throw corruptWorkspace(`SETTLEMENT_WORKSPACE_HASH_CORRUPTION:${stored}:${expected}`);
  }
  return expected;
};

const HOLD_SIDES: readonly HoldSide[] = ['left', 'right'];

type SettlementDeltaPlan = Map<number, Delta>;

const deltaForPlan = (
  draft: AccountReplica,
  planned: SettlementDeltaPlan,
  tokenId: number,
  operation: 'add' | 'release',
): Delta => {
  const plannedDelta = planned.get(tokenId);
  if (plannedDelta) return plannedDelta;
  const committed = draft.state.deltas.get(tokenId);
  if (!committed) {
    throw new Error(`SETTLEMENT_HOLD_DELTA_MISSING:${operation}:token=${tokenId}`);
  }
  const owned = { ...committed };
  planned.set(tokenId, owned);
  return owned;
};

/**
 * Plan hold changes on owned leaf copies. A rejected settlement tx must not
 * mutate the surrounding Account transition, so publication happens only
 * after every hold/capacity check succeeds.
 */
const planWorkspaceHoldRelease = (draft: AccountReplica, workspace: SettlementWorkspace): SettlementDeltaPlan => {
  const planned: SettlementDeltaPlan = new Map();
  for (const diff of compileOps(workspace.ops, workspace.lastModifiedByLeft).diffs) {
    const holds = settlementHoldForDiff(diff);
    if (holds.left === 0n && holds.right === 0n) continue;
    const delta = deltaForPlan(draft, planned, diff.tokenId, 'release');
    for (const side of HOLD_SIDES) {
      const error = releaseHold(delta, side, holds[side], (hold, amount) =>
        `SETTLEMENT_HOLD_UNDERFLOW:${side}:token=${diff.tokenId}:hold=${hold}:release=${amount}`);
      if (error) throw new Error(error);
    }
  }
  return planned;
};

const planWorkspaceHoldAdd = (
  draft: AccountReplica,
  workspace: SettlementWorkspace,
  planned: SettlementDeltaPlan,
): void => {
  for (const diff of compileOps(workspace.ops, workspace.lastModifiedByLeft).diffs) {
    const { tokenId, collateralDiff } = diff;
    const holds = settlementHoldForDiff(diff);
    if (holds.left === 0n && holds.right === 0n && collateralDiff >= 0n) continue;
    const delta = deltaForPlan(draft, planned, tokenId, 'add');
    if (delta.collateral + collateralDiff < 0n) throw new Error(`SETTLEMENT_HOLD_COLLATERAL:token=${tokenId}`);
    // Both capacities are judged before the first hold changes either of them.
    for (const side of HOLD_SIDES) {
      if (holds[side] > deriveDelta(delta, side === 'left').outCapacity) {
        throw new Error(`SETTLEMENT_HOLD_CAPACITY:${side}:token=${tokenId}`);
      }
    }
    for (const side of HOLD_SIDES) {
      const error = addHold(delta, side, holds[side]);
      if (error) throw new Error(error);
    }
  }
};

const publishSettlementDeltaPlan = (
  draft: AccountReplica,
  planned: SettlementDeltaPlan,
): void => {
  if (isAccountDraftReplica(draft)) {
    for (const [tokenId, delta] of planned) draft.state.deltas.put(tokenId, delta);
    return;
  }
  let deltas = requirePersistentAccountStateMap(draft.state.deltas, 'deltas');
  for (const [tokenId, delta] of planned) deltas = deltas.updated(tokenId, delta);
  draft.state.deltas = deltas;
};

const releaseWorkspaceHolds = (draft: AccountReplica, workspace: SettlementWorkspace): void =>
  publishSettlementDeltaPlan(draft, planWorkspaceHoldRelease(draft, workspace));

const assertCurrentWorkspace = (
  account: AccountReplica,
  revision: number,
  suppliedHash: string,
): SettlementWorkspace => {
  assertVersion(revision);
  const workspace = account.state.settlementWorkspace;
  if (!workspace) throw new Error('SETTLEMENT_WORKSPACE_MISSING');
  const currentHash = assertCanonicalSettlementWorkspace(account.state, workspace);
  const requestedHash = assertWorkspaceHash(suppliedHash, 'SETTLEMENT_WORKSPACE_TARGET_HASH_INVALID');
  if (workspace.revision !== revision) {
    throw new Error(`SETTLEMENT_WORKSPACE_VERSION_MISMATCH:${workspace.revision}:${revision}`);
  }
  if (currentHash !== requestedHash) {
    throw new Error(`SETTLEMENT_WORKSPACE_TARGET_HASH_MISMATCH:${currentHash}:${requestedHash}`);
  }
  return workspace;
};

const assertSettlementNonce = (value: number, context: string): number => {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${context}:${String(value)}`);
  return value;
};

const assertExactHanko = (value: string | undefined, context: string): string => {
  if (!value || !ethers.isHexString(value) || value === '0x') throw new Error(context);
  return value;
};

const assertSettlementHankoNonce = (
  draft: AccountReplica,
  { nonceAtSign }: SettlementWorkspace,
  suppliedNonce: number,
): void => {
  // A bilateral Hanko must use the exact locally derived nonce. Tolerance here
  // would turn a replica/catch-up bug into two valid on-chain authorizations.
  const minimumSafeNonce = getMinimumSafeSettlementNonce(draft);
  const requiredNonce = nonceAtSign ?? minimumSafeNonce;
  if (suppliedNonce === requiredNonce) return;
  throw new SettlementHankoNonceMismatchError({
    kind: 'settlement_hanko_nonce_mismatch',
    code: ACCOUNT_TX_REJECTION_CODES.settlementHankoNonceMismatch,
    message: nonceAtSign !== undefined
      ? `SETTLEMENT_HANKO_NONCE_MISMATCH:${nonceAtSign}:${suppliedNonce}`
      : `SETTLEMENT_HANKO_NONCE_MISMATCH:${suppliedNonce}:${requiredNonce}` +
        `:j=${Number(draft.state.jNonce ?? 0)}` +
        `:next=${Number(draft.proofHeader.nextProofNonce ?? 0)}` +
        `:local=${Number(draft.currentDisputeProofNonce ?? 0)}` +
        `:peer=${Number(draft.counterpartyDisputeProofNonce ?? 0)}`,
    suppliedNonce,
    requiredNonce,
    basis: nonceAtSign !== undefined ? 'workspace' : 'account',
  });
};

/**
 * The executor can broadcast as soon as it holds the peer's settlement Hanko,
 * and the settlement voids every older dispute proof. The peer therefore hands
 * it over only after Account consensus pinned the executor's new proof;
 * otherwise an executor that then falls silent leaves the peer with no exit.
 */
export const nonexecutorMayRelease = (workspace: SettlementWorkspace, sourceIsLeft: boolean): boolean =>
  workspace.executorIsLeft !== sourceIsLeft &&
  Boolean(hankoOfSide(workspace.postSettlementDisputeProof, workspace.executorIsLeft));

/** This side has handed over every Hanko that the workspace takes from it in its current phase. */
export const settlementSideHasSigned = (workspace: SettlementWorkspace, sideIsLeft: boolean): boolean =>
  Boolean(hankoOfSide(workspace.postSettlementDisputeProof, sideIsLeft))
    && (!nonexecutorMayRelease(workspace, sideIsLeft) || Boolean(hankoOfSide(workspace, sideIsLeft)));

/** The settlement hash that both sides sign, rebuilt locally. */
const expectSettlementHash = (
  draft: AccountReplica,
  workspace: SettlementWorkspace,
  { settlementHash }: HankoTransition,
  { diffs, forgiveDebts }: ReturnType<typeof compileOps>,
  settlementNonce: number,
  byLeft: boolean,
): string => {
  const expected = createSettlementHashWithNonce(
    draft.state, diffs, forgiveDebts, getAccountStateDomain(draft.state), settlementNonce,
  );
  if (settlementHash !== undefined) {
    const supplied = assertWorkspaceHash(settlementHash, 'SETTLEMENT_HANKO_HASH_INVALID');
    if (supplied !== expected.toLowerCase()) {
      throw new Error(`SETTLEMENT_HANKO_HASH_MISMATCH:${supplied}:${expected}`);
    }
    if (!nonexecutorMayRelease(workspace, byLeft)) throw new Error('SETTLEMENT_RELEASE_BEFORE_EXECUTOR_PROOF');
  }
  if (workspace.settlementHash !== undefined && workspace.settlementHash.toLowerCase() !== expected.toLowerCase()) {
    throw new Error(`SETTLEMENT_HANKO_PINNED_HASH_MISMATCH:${workspace.settlementHash}:${expected}`);
  }
  return expected;
};

/** A missing or ambiguous local contract record says nothing about the peer's signed frame. */
const settlementClauseEvaluator = (context: AccountConsensusContext, state: AccountState): string => {
  try {
    return requireAccountClauseEvaluatorAddress(context, state);
  } catch (error) {
    throw haltRuntimeFailure(
      'SETTLEMENT_LOCAL_JURISDICTION_INVALID',
      error instanceof Error ? error.message : String(error),
      error,
    );
  }
};

/** The post-settlement dispute proof a settlement Hanko pins, rebuilt locally. */
const expectPostSettlementProof = (
  draft: AccountReplica,
  workspace: SettlementWorkspace,
  { postProof: supplied }: HankoTransition,
  { diffs, forgiveDebts }: ReturnType<typeof compileOps>,
  settlementNonce: number,
  context: AccountConsensusContext,
): Omit<PostSettlementProof, 'leftHanko' | 'rightHanko'> => {
  const nonce = assertSettlementNonce(supplied.nonce, 'POST_SETTLEMENT_PROOF_NONCE_INVALID');
  if (nonce !== settlementNonce + 1) {
    throw new Error(`POST_SETTLEMENT_PROOF_NONCE_MISMATCH:${nonce}:${settlementNonce + 1}`);
  }
  // Both honest builders (settle.ts buildSettlementHankoDraft, Rust
  // build_settlement_hanko_draft) set the post-settlement proposer to the
  // workspace's last modifier. A first signer free to choose it pinned a
  // proof our deferred counter-Hanko could never match
  // (POST_SETTLEMENT_PROOF_PIN_MISMATCH halted the Runtime after commit).
  const { proposerIsLeft } = supplied;
  if (proposerIsLeft !== workspace.lastModifiedByLeft) {
    throw new Error(`POST_SETTLEMENT_PROOF_PROPOSER_MISMATCH:${proposerIsLeft}:${workspace.lastModifiedByLeft}`);
  }
  const projectedDeltas = projectSettlementDeltaOverrides(
    draft,
    diffs,
    forgiveDebts,
  );
  const { proofBodyHash } = buildAccountProofBody(
    draft,
    settlementClauseEvaluator(context, draft.state),
    projectedDeltas,
  );
  if (supplied.proofBodyHash.toLowerCase() !== proofBodyHash.toLowerCase()) {
    throw new Error(`POST_SETTLEMENT_PROOF_BODY_HASH_MISMATCH:${supplied.proofBodyHash}:${proofBodyHash}`);
  }
  const disputeHash = createDisputeProofHashWithNonce(
    draft.state, proofBodyHash, getAccountStateDomain(draft.state), nonce, proposerIsLeft,
  );
  if (supplied.disputeHash.toLowerCase() !== disputeHash.toLowerCase()) {
    throw new Error(`POST_SETTLEMENT_DISPUTE_HASH_MISMATCH:${supplied.disputeHash}:${disputeHash}`);
  }
  const pinned = workspace.postSettlementDisputeProof;
  if (pinned && (
    pinned.nonce !== nonce ||
    pinned.proofBodyHash.toLowerCase() !== proofBodyHash.toLowerCase() ||
    pinned.disputeHash.toLowerCase() !== disputeHash.toLowerCase() ||
    pinned.proposerIsLeft !== proposerIsLeft
  )) {
    throw new Error('POST_SETTLEMENT_PROOF_PIN_MISMATCH');
  }
  return { disputeHash, proofBodyHash, nonce, proposerIsLeft };
};

const applySettlementHanko = async (
  draft: AccountDraftReplica,
  transition: HankoTransition,
  byLeft: boolean,
  timestamp: number,
  context: AccountConsensusContext | undefined,
  certifiedBoardHash?: string,
): Promise<void> => {
  if (!context) throw new Error('SETTLEMENT_HANKO_CONTEXT_MISSING');
  const workspace = assertCurrentWorkspace(draft, transition.revision, transition.workspaceHash);
  if (workspace.status === 'submitted') throw new Error('SETTLEMENT_HANKO_SUBMITTED_FORBIDDEN');
  const nonceAtSign = assertSettlementNonce(transition.settlementNonce, 'SETTLEMENT_HANKO_NONCE_INVALID');
  assertSettlementHankoNonce(draft, workspace, nonceAtSign);
  const compiled = compileOps(workspace.ops, workspace.lastModifiedByLeft);
  const settlementHash = expectSettlementHash(draft, workspace, transition, compiled, nonceAtSign, byLeft);
  const proof = expectPostSettlementProof(draft, workspace, transition, compiled, nonceAtSign, context);

  const sourceEntity = byLeft ? draft.state.leftEntity : draft.state.rightEntity;
  const registeredBoardHash = await context.resolveSettlementBoardAuthority(sourceEntity, certifiedBoardHash);
  const assertSigned = async (
    hanko: string, hash: string, board: { allowPreviousBoard: boolean }, code: string,
  ): Promise<void> => {
    const verified = await context.verifyHanko(hanko, hash, sourceEntity, {
      ...(registeredBoardHash ? { registeredBoardHash } : {}),
      ...board,
    });
    if (!verified.valid || verified.entityId?.toLowerCase() !== sourceEntity.toLowerCase()) throw new Error(code);
  };
  const postHanko = assertExactHanko(transition.postProof.hanko, 'POST_SETTLEMENT_PROOF_HANKO_MISSING');
  // Post-settlement proof is evidence about a state the previous board
  // legitimately signed; `Account.sol:1063` accepts it for the full grace.
  await assertSigned(postHanko, proof.disputeHash, { allowPreviousBoard: true }, 'POST_SETTLEMENT_PROOF_HANKO_INVALID');
  let settlementHanko: string | undefined;
  if (transition.settlementHash !== undefined) {
    settlementHanko = assertExactHanko(transition.settlementHanko, 'SETTLEMENT_NONEXECUTOR_HANKO_MISSING');
    // Cooperative settlement creates fresh financial state. `Account.sol:894`
    // verifies it with `verifyCurrentHankoSignature`, so a rotated-out board
    // must not attach it here either - otherwise the bilateral state advances
    // off-chain on a signature the jurisdiction will reject.
    await assertSigned(settlementHanko, settlementHash, { allowPreviousBoard: false }, 'SETTLEMENT_NONEXECUTOR_HANKO_INVALID');
  } else if (transition.settlementHanko !== undefined) {
    throw new Error('SETTLEMENT_HANKO_WITHOUT_HASH');
  }

  const side = byLeft ? 'leftHanko' : 'rightHanko';
  const pinned = workspace.postSettlementDisputeProof;
  if (pinned?.[side] !== undefined && pinned[side] !== postHanko) throw new Error('POST_SETTLEMENT_PROOF_EQUIVOCATION');
  if (settlementHanko && workspace[side] !== undefined && workspace[side] !== settlementHanko) {
    throw new Error('SETTLEMENT_HANKO_EQUIVOCATION');
  }
  const postSettlementDisputeProof: PostSettlementProof = {
    ...proof,
    ...(pinned?.leftHanko ? { leftHanko: pinned.leftHanko } : {}),
    ...(pinned?.rightHanko ? { rightHanko: pinned.rightHanko } : {}),
    [side]: postHanko,
  };
  const signed: SettlementWorkspace = {
    ...workspace,
    ops: workspace.ops.map(op => ({ ...op })),
    compiledDiffs: compiled.diffs,
    compiledForgiveDebts: compiled.forgiveDebts,
    nonceAtSign,
    settlementHash,
    postSettlementDisputeProof,
    ...(settlementHanko ? { [side]: settlementHanko } : {}),
  };
  const complete = hankoOfSide(signed, !signed.executorIsLeft) &&
    postSettlementDisputeProof.leftHanko && postSettlementDisputeProof.rightHanko;
  // All hashes and both authority domains are proven before this first write.
  // This ordering is the Account-level atomicity boundary for settlement Hankos.
  draft.state.settlementWorkspace = {
    ...signed,
    status: complete ? 'ready_to_submit' : 'awaiting_counterparty',
    lastUpdatedAt: timestamp,
  };
};

const buildUpsertWorkspace = (
  account: AccountReplica,
  transition: UpsertTransition,
  byLeft: boolean,
  timestamp: number,
): UnsignedSettlementWorkspace => {
  assertVersion(transition.revision);
  assertSettlementOps(transition.ops);
  if (typeof transition.executorIsLeft !== 'boolean') {
    throw new Error('SETTLEMENT_WORKSPACE_EXECUTOR_INVALID');
  }
  const current = account.state.settlementWorkspace;
  if (transition.revision === 1) {
    if (current) throw new Error('SETTLEMENT_WORKSPACE_ALREADY_EXISTS');
    if (transition.previousWorkspaceHash !== undefined) {
      throw new Error('SETTLEMENT_WORKSPACE_PREVIOUS_HASH_UNEXPECTED');
    }
  } else {
    if (!current) throw new Error('SETTLEMENT_WORKSPACE_PREVIOUS_MISSING');
    if (!isUnsignedSettlementWorkspace(current)) throw new Error('SETTLEMENT_WORKSPACE_SIGNED_UPDATE_FORBIDDEN');
    if (current.revision + 1 !== transition.revision) {
      throw new Error(`SETTLEMENT_WORKSPACE_NON_CONTIGUOUS_VERSION:${current.revision}:${transition.revision}`);
    }
    const currentHash = assertCanonicalSettlementWorkspace(account.state, current);
    const previousHash = assertWorkspaceHash(
      transition.previousWorkspaceHash ?? '',
      'SETTLEMENT_WORKSPACE_PREVIOUS_HASH_INVALID',
    );
    if (currentHash !== previousHash) {
      throw new Error(`SETTLEMENT_WORKSPACE_PREVIOUS_HASH_MISMATCH:${currentHash}:${previousHash}`);
    }
  }
  const { diffs, forgiveDebts } = compileOps(transition.ops, byLeft);
  // A peer may have credit but no on-chain collateral. Reject its impossible
  // withdrawal before committing the workspace: deferred auto-approval must
  // never be the first place that discovers an invalid post-settlement proof.
  // Order matches Rust apply_upsert: predecessor, compile, projection.
  projectSettlementDeltaOverrides(account, diffs, forgiveDebts);
  const workspace: UnsignedSettlementWorkspace = {
    workspaceHash: '',
    ops: transition.ops.map((op) => ({ ...op })),
    lastModifiedByLeft: byLeft,
    status: 'awaiting_counterparty',
    ...(transition.memo !== undefined ? { memo: transition.memo } : {}),
    revision: transition.revision,
    createdAt: current?.createdAt ?? timestamp,
    lastUpdatedAt: timestamp,
    executorIsLeft: transition.executorIsLeft,
  };
  workspace.workspaceHash = createSettlementWorkspaceHash(account.state, workspace);
  return workspace;
};

// AccountSettled is bilateral Account consensus too. If it wins a retry race,
// release the exact workspace holds before removing the workspace body.
export function clearFinalizedSettlementWorkspace(account: AccountReplica): void {
  const workspace = account.state.settlementWorkspace;
  if (!workspace) return;
  assertCanonicalSettlementWorkspace(account.state, workspace);
  if (workspace.status !== 'submitted') releaseWorkspaceHolds(account, workspace);
  delete account.state.settlementWorkspace;
}

export const getSignedSettlementWorkspaceTxError = (
  account: AccountReplica,
  tx: AccountTx,
): string | undefined => {
  const workspace = account.state.settlementWorkspace;
  if (!workspace || !hasSettlementEvidence(workspace)) return undefined;
  if (tx.type === 'j_event_claim') return undefined;
  if (tx.type === 'settle_transition' && (tx.data.kind === 'hanko' || tx.data.kind === 'submit')) return undefined;
  return `SETTLEMENT_SIGNED_ACCOUNT_FROZEN:${tx.type}`;
};

const applyUpsert = (
  account: AccountDraftReplica,
  transition: UpsertTransition,
  byLeft: boolean,
  timestamp: number,
): void => {
  const { state } = account;
  const previous = state.settlementWorkspace;
  const next = buildUpsertWorkspace(account, transition, byLeft, timestamp);
  const planned = previous ? planWorkspaceHoldRelease(account, previous) : new Map<number, Delta>();
  // Keep agreed token rows after clear/finality: a higher-nonce settlement
  // signature may still execute after an older dispute retired its workspace.
  // Reserve in the canonical Delta map, not a second durable gas ledger.
  for (const { tokenId } of next.ops) {
    if (!state.deltas.has(tokenId) && !planned.has(tokenId)) {
      planned.set(tokenId, createSettlementDeltaValue(account, tokenId));
    }
  }
  planWorkspaceHoldAdd(account, next, planned);
  publishSettlementDeltaPlan(account, planned);
  state.settlementWorkspace = next;
  transitionLog.debug('workspace.upserted', { revision: next.revision, hash: next.workspaceHash });
};

const applySubmit = (
  account: AccountDraftReplica,
  workspace: SettlementWorkspace,
  byLeft: boolean,
  timestamp: number,
): void => {
  if (workspace.status === 'submitted') throw new Error('SETTLEMENT_WORKSPACE_ALREADY_SUBMITTED');
  if (byLeft !== workspace.executorIsLeft) throw new Error('SETTLEMENT_SUBMIT_EXECUTOR_MISMATCH');
  if (!hankoOfSide(workspace, !byLeft)) throw new Error('SETTLEMENT_SUBMIT_COUNTERPARTY_HANKO_MISSING');
  const proof = workspace.postSettlementDisputeProof;
  if (workspace.status !== 'ready_to_submit' || !proof?.leftHanko || !proof.rightHanko) {
    throw new Error('SETTLEMENT_SUBMIT_POST_PROOF_INCOMPLETE');
  }
  releaseWorkspaceHolds(account, workspace);
  account.state.settlementWorkspace = { ...workspace, status: 'submitted', lastUpdatedAt: timestamp };
};

const applyClear = (account: AccountDraftReplica, workspace: SettlementWorkspace): void => {
  if (workspace.status === 'submitted') throw new Error('SETTLEMENT_CLEAR_SUBMITTED_FORBIDDEN');
  if (!isUnsignedSettlementWorkspace(workspace)) throw new Error('SETTLEMENT_CLEAR_SIGNED_FORBIDDEN');
  releaseWorkspaceHolds(account, workspace);
  delete account.state.settlementWorkspace;
};

export async function handleSettleTransition(
  account: AccountDraftReplica,
  { data: transition }: SettleTransitionTx,
  byLeft: boolean,
  timestamp: number,
  context?: AccountConsensusContext,
  registeredBoardHash?: string,
): Promise<ApplyAccountTxResult> {
  const stored = account.state.settlementWorkspace;
  if (stored) assertCanonicalSettlementWorkspace(account.state, stored);
  const { kind, revision } = transition;
  try {
    if (kind === 'upsert') {
      applyUpsert(account, transition, byLeft, timestamp);
      return accountTxApplied([`Settlement workspace v${revision} committed`]);
    }
    if (kind === 'hanko') {
      await applySettlementHanko(account, transition, byLeft, timestamp, context, registeredBoardHash);
      return accountTxApplied([`Settlement workspace v${revision} Hanko attached`]);
    }
    const workspace = assertCurrentWorkspace(account, revision, transition.workspaceHash);
    if (kind === 'submit') {
      applySubmit(account, workspace, byLeft, timestamp);
      return accountTxApplied([`Settlement workspace v${revision} submitted`]);
    }
    applyClear(account, workspace);
    return accountTxApplied([`Settlement workspace v${revision} cleared`]);
  } catch (error) {
    if (error instanceof FailureDispositionError && error.disposition !== 'reject') throw error;
    const message = error instanceof Error ? error.message : String(error);
    transitionLog.warn('workspace.transition_rejected', { kind, error: message });
    return error instanceof SettlementHankoNonceMismatchError
      ? accountTxRejected(error.rejection)
      : accountTxValidationRejected(message);
  }
}
