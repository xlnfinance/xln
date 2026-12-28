/**
 * Settlement Workspace Handlers (V1 — Typed Ops)
 *
 * Ops-based settlement: propose/update with SettlementOp[], compile to diffs at approve.
 *
 * Flow:
 * 1. settle_propose: Queue an Account-frame workspace upsert
 * 2. settle_update: Queue an exact previous-hash Account-frame replacement
 * 3. settle_approve: Counterparty of lastModifier compiles ops → diffs, signs
 * 4. settle_execute: Executor submits compiled diffs to jBatch
 * 5. settle_reject: Queue an exact Account-frame clear
 */

import type { AccountFrame, AccountReplica, AccountTx, SettlementDiff, SettlementWorkspace } from '../../../../types/account';
import type { EntityState, HashToSign } from '../../../types';
import { noteOnly } from '../../processing/results';
import { refuse } from '../../processing/failures';
import { FailureDispositionError, haltRuntimeFailure, rejectFailure } from '../../../../protocol/errors/failure-taxonomy';
import { ensureEntityCollectionCandidate } from '../../../state/persistent-collection-map';
import { uncommittedAccountTxs } from '../../../../account/input/mempool';
import { getAccountPerspective } from '../../../../account/state/perspective';
import { addMessage } from '../../../frame-events';
import { initJBatch, batchAddSettlement } from '../../../../jurisdiction/machine/batch';
import { isLeftEntity } from '../../../id';
import type { EntityRuntimeContext } from '../../../runtime-context';
import { createSettlementHashWithNonce, createDisputeProofHashWithNonce } from '../../../../protocol/dispute/proof-builder';
import { verifyHankoForHashSync } from '../../../../hanko/signing';
import {
  compileOps,
  getNextSettlementNonce,
  userAutoApprove,
} from '../../../../protocol/settlement/operations';
export { userAutoApprove };
import { createStructuredLogger, shortId } from '../../../../support/logger';
import {
  getCertifiedBoardNodeStore,
  resolveObserverCertifiedBoardHash,
} from '../../../../jurisdiction/machine/board-registry';
import {
  assertCanonicalSettlementWorkspace,
  assertSettlementOps,
  createSettlementWorkspaceHash,
  hasPendingSettlementTransition,
  nonexecutorMayRelease,
  settlementSideHasSigned,
} from '../../../../account/tx/handlers/settlement/transition';
import {
  createSettlementDeltaValue,
  projectSettlementDeltaOverrides,
} from '../../../../account/settlement/settlement-projection';
import { settlementContinuationIssue } from '../../../account/account-metadata-validation';
import { lastSettledNonce } from '../../dispute-finalize-guards';
import {
  assertSettlementHankosDecode,
  hankoOfSide,
  hasSettlementEvidence,
  isUnsignedSettlementWorkspace,
} from '../../../../account/tx/handlers/settlement/workspace-views';
import { deriveDelta } from '../../../../account/utils';
import { deriveTransferOffdeltaChange } from '../../../../protocol/transform/delta-movement';
import { lendingMaximumAmount } from '../../../../protocol/dispute/lending-covenant';
import { buildAccountProofBodyFromJurisdictions } from '../../../../account/consensus/helpers';
import type { EntityTxHandler } from '../../apply';

const settleLog = createStructuredLogger('entity.settle');

const settlementDomain = ({ config: { jurisdiction } }: EntityState): { chainId: number; depositoryAddress: string } => {
  if (!jurisdiction?.depositoryAddress) throw new Error('SETTLEMENT_JURISDICTION_MISSING');
  return { chainId: Number(jurisdiction.chainId), depositoryAddress: jurisdiction.depositoryAddress };
};

type CompiledOps = ReturnType<typeof compileOps>;
type PostSettlementProof = { proofBodyHash: string; disputeHash: string; nonce: number; proposerIsLeft: boolean };

const buildPostSettlementDisputeProof = (
  env: EntityRuntimeContext,
  entityState: EntityState,
  account: AccountReplica,
  settlementNonce: number,
  { diffs, forgiveDebts }: CompiledOps,
  proposerIsLeft: boolean,
): PostSettlementProof => {
  const nonce = settlementNonce + 1;
  const projectedDeltas = projectSettlementDeltaOverrides(account, diffs, forgiveDebts);
  const { proofBodyHash } = buildAccountProofBodyFromJurisdictions(env.state, account, projectedDeltas);
  const disputeHash = createDisputeProofHashWithNonce(
    account.state, proofBodyHash, settlementDomain(entityState), nonce, proposerIsLeft,
  );
  return { proofBodyHash, disputeHash, nonce, proposerIsLeft };
};

const sameProofHashes = (left: PostSettlementProof, right: PostSettlementProof): boolean =>
  left.proofBodyHash.toLowerCase() === right.proofBodyHash.toLowerCase()
  && left.disputeHash.toLowerCase() === right.disputeHash.toLowerCase();

type SettleTransition = Extract<AccountTx, { type: 'settle_transition' }>['data'];

type SettlementHashToSign = HashToSign & { type: 'settlement' | 'dispute' };

type SettlementHankoDraft = {
  tx: Extract<AccountTx, { type: 'settle_transition' }>;
  hashesToSign: SettlementHashToSign[];
};

export const buildSettlementHankoDraft = (
  account: AccountReplica,
  entityState: EntityState,
  counterpartyEntityId: string,
  env: EntityRuntimeContext,
): SettlementHankoDraft => {
  const workspace = account.state.settlementWorkspace;
  if (!workspace) throw new Error('SETTLEMENT_WORKSPACE_MISSING');
  const workspaceHash = assertCanonicalSettlementWorkspace(account.state, workspace);
  if (workspace.status === 'submitted') throw new Error('SETTLEMENT_HANKO_SUBMITTED_FORBIDDEN');
  const { iAmLeft } = getAccountPerspective(account.state, entityState.entityId);
  const existingPostHanko = hankoOfSide(workspace.postSettlementDisputeProof, iAmLeft);
  const releasesSettlement = nonexecutorMayRelease(workspace, iAmLeft);
  if (settlementSideHasSigned(workspace, iAmLeft)) {
    throw new Error('SETTLEMENT_SIDE_HANKO_ALREADY_ATTACHED');
  }

  const settlementNonce = workspace.nonceAtSign ?? getNextSettlementNonce(account);
  if (!Number.isSafeInteger(settlementNonce) || settlementNonce < 1 || settlementNonce >= Number.MAX_SAFE_INTEGER - 1) {
    throw new Error(`SETTLEMENT_SIGNED_NONCE_INVALID:${String(settlementNonce)}`);
  }
  const compiled = compileOps(workspace.ops, workspace.lastModifiedByLeft);
  const settlementHash = createSettlementHashWithNonce(
    account.state, compiled.diffs, compiled.forgiveDebts, settlementDomain(entityState), settlementNonce,
  );
  if (workspace.settlementHash && workspace.settlementHash.toLowerCase() !== settlementHash.toLowerCase()) {
    throw new Error(`SETTLEMENT_SIGNED_HASH_MISMATCH:${workspace.settlementHash}:${settlementHash}`);
  }
  const postProof = buildPostSettlementDisputeProof(
    env, entityState, account, settlementNonce, compiled, workspace.lastModifiedByLeft,
  );
  const pinned = workspace.postSettlementDisputeProof;
  if (pinned && (pinned.nonce !== postProof.nonce || !sameProofHashes(pinned, postProof))) {
    throw new Error('POST_SETTLEMENT_PROOF_PIN_MISMATCH');
  }

  const data: Extract<SettleTransition, { kind: 'hanko' }> = {
    kind: 'hanko',
    revision: workspace.revision,
    workspaceHash,
    settlementNonce,
    ...(releasesSettlement ? { settlementHash } : {}),
    postProof: { ...postProof, ...(existingPostHanko ? { hanko: existingPostHanko } : {}) },
  };
  const hashesToSign: SettlementHashToSign[] = [
    ...(releasesSettlement
      ? [{
          hash: settlementHash,
          type: 'settlement' as const,
          context: `settlement:${counterpartyEntityId.slice(-8)}:nonce:${settlementNonce}`,
        }]
      : []),
    ...(!existingPostHanko
      ? [{
          hash: postProof.disputeHash,
          type: 'dispute' as const,
          context: `settlement:${counterpartyEntityId.slice(-8)}:post-dispute:nonce:${postProof.nonce}`,
        }]
      : []),
  ];
  return { tx: { type: 'settle_transition', data }, hashesToSign };
};

// Check only the Stage-1 Account snapshot (mempool + pendingFrame), NOT same-frame Stage-2 stagedTxs.
// Both Rust (settlement.rs / settlement_ready.rs) and TS cutover keep same-frame settle_execute idempotent
// and allow [propose, dispute, propose] in one command because Stage-3 deduplicates/filters in causal order.
const assertNoPendingSettlementTransition = (account: AccountReplica): void => {
  if (hasPendingSettlementTransition(account)) throw refuse('SETTLEMENT_TRANSITION_ALREADY_PENDING');
};

/** The stored workspace is judged before the request: a corrupt one stops the Runtime whatever the request says. */
const committedWorkspace = (account: AccountReplica): { workspace: SettlementWorkspace; workspaceHash: string } | null => {
  const workspace = account.state.settlementWorkspace;
  return workspace ? { workspace, workspaceHash: assertCanonicalSettlementWorkspace(account.state, workspace) } : null;
};

const requireAccount = (state: EntityState, counterpartyId: string): AccountReplica => {
  const account = state.accounts.get(counterpartyId);
  if (!account) throw refuse('SETTLEMENT_ACCOUNT_MISSING');
  return account;
};

const requireIdleWorkspace = (
  state: EntityState,
  counterpartyId: string,
): { account: AccountReplica; workspace: SettlementWorkspace; workspaceHash: string } => {
  const account = requireAccount(state, counterpartyId);
  const committed = committedWorkspace(account);
  if (!committed) throw refuse('SETTLEMENT_WORKSPACE_MISSING');
  assertNoPendingSettlementTransition(account);
  return { account, ...committed };
};

/** Both sides compile the same operations, so a request that does not compile never reaches the peer. */
const requireCompilableOps = (ops: SettlementWorkspace['ops'], isLeft: boolean): void => {
  try { assertSettlementOps(ops); }
  catch (error) { throw rejectFailure('SETTLEMENT_OPS_INVALID', error instanceof Error ? error.message : String(error)); }
  compileOps(ops, isLeft);
};

const queueTransition = (newState: EntityState, accountId: string, data: SettleTransition, message: string) => {
  settleLog.debug('transition.queued', { counterparty: shortId(accountId), kind: data.kind, revision: data.revision });
  addMessage(newState, message);
  return { newState, outputs: [], accountTxs: [{ accountId, tx: { type: 'settle_transition' as const, data } }] };
};

/**
 * settle_propose: Queue a new settlement workspace for Account consensus
 */
export const handleSettlePropose: EntityTxHandler<'settle_propose'> = (newState, { data }, _env, { candidateEffects }) => {
  const { continuation, counterpartyEntityId, memo, ops } = data;
  const account = requireAccount(newState, counterpartyEntityId);
  const committed = committedWorkspace(account);
  if (committed) {
    const { revision } = committed.workspace;
    settleLog.warn('propose.skip_workspace_exists', { counterparty: shortId(counterpartyEntityId), revision });
    // The rest of the command stays, so nothing else tells the person that this withdrawal did not start.
    candidateEffects.push({ kind: 'runtimeEvent', eventName: 'SettlementRefused', data: {
      entityId: newState.entityId, counterpartyId: counterpartyEntityId, reason: 'workspace_exists',
    } });
    return noteOnly(newState, `⏭️ Settlement propose skipped: workspace already exists (v${revision})`);
  }
  assertNoPendingSettlementTransition(account);
  const isLeft = isLeftEntity(newState.entityId, counterpartyEntityId);
  requireCompilableOps(ops, isLeft);
  // The proposer executes by default. That makes the counterparty's approval
  // the only settlement Hanko accepted on-chain; the executor never submits a
  // signature it created itself.
  const executorIsLeft = data.executorIsLeft ?? isLeft;
  const body = { revision: 1, ops, executorIsLeft, ...(memo !== undefined ? { memo } : {}) };
  if (continuation) {
    const issue = settlementContinuationIssue(continuation, newState.entityId);
    if (issue) throw rejectFailure(issue);
    if (executorIsLeft !== isLeft) throw refuse('SETTLEMENT_CONTINUATION_REQUIRES_LOCAL_EXECUTOR');
    if (newState.settlementContinuations?.has(counterpartyEntityId)) {
      throw refuse('SETTLEMENT_CONTINUATION_ALREADY_PENDING');
    }
    newState.settlementContinuations = ensureEntityCollectionCandidate(
      newState.settlementContinuations,
      pending => ({ ...pending, actions: pending.actions.map(action => ({ ...action })) }),
    );
    newState.settlementContinuations.set(counterpartyEntityId, {
      workspaceHash: createSettlementWorkspaceHash(account.state, { ...body, lastModifiedByLeft: isLeft }),
      actions: structuredClone(continuation.actions),
      broadcast: continuation.broadcast,
    });
  }
  return queueTransition(newState, counterpartyEntityId, { kind: 'upsert', ...body },
    `⚖️ Settlement proposal queued for bilateral Account consensus`);
};

/**
 * settle_update: Queue an atomic old-release/new-add workspace replacement
 */
export const handleSettleUpdate: EntityTxHandler<'settle_update'> = (newState, { data }) => {
  const { counterpartyEntityId, ops } = data;
  const { workspace, workspaceHash: previousWorkspaceHash } = requireIdleWorkspace(newState, counterpartyEntityId);
  // Cannot update after any post-upsert field is populated
  if (!isUnsignedSettlementWorkspace(workspace)) throw refuse('SETTLEMENT_WORKSPACE_ALREADY_SIGNED');
  requireCompilableOps(ops, isLeftEntity(newState.entityId, counterpartyEntityId));
  const revision = workspace.revision + 1;
  const memo = data.memo ?? workspace.memo;
  return queueTransition(newState, counterpartyEntityId, {
    kind: 'upsert',
    revision,
    previousWorkspaceHash,
    ops,
    executorIsLeft: data.executorIsLeft ?? workspace.executorIsLeft,
    ...(memo !== undefined ? { memo } : {}),
  }, `⚖️ Settlement update v${revision} queued for bilateral Account consensus`);
};

/** The Account signs this workspace as soon as its earlier work is done. */
const deferSettlementApproval = (state: EntityState, counterpartyId: string, workspaceHash: string): void => {
  state.deferredAccountProposals = ensureEntityCollectionCandidate(state.deferredAccountProposals, value => value);
  state.deferredAccountProposals.set(counterpartyId, workspaceHash);
};

/** settle_approve: this side signs the current workspace, named by its hash, once the Account is idle. */
export const handleSettleApprove: EntityTxHandler<'settle_approve'> = (newState, { data }) => {
  const { counterpartyEntityId, workspaceHash: requestedHash } = data;
  const { account, workspace, workspaceHash } = requireIdleWorkspace(newState, counterpartyEntityId);
  if (workspace.status === 'submitted') {
    return noteOnly(newState, `⏭️ settle_execute skipped: workspace already submitted`);
  }
  if (requestedHash !== workspaceHash) {
    throw refuse('SETTLEMENT_APPROVAL_WORKSPACE_HASH_MISMATCH', requestedHash, workspaceHash);
  }
  const { iAmLeft } = getAccountPerspective(account.state, newState.entityId);
  if (settlementSideHasSigned(workspace, iAmLeft)) {
    return noteOnly(newState, '⏭️ settle_approve skipped: this side has already signed');
  }
  // The requested hash equals the current workspace, so any other deferred
  // hash names a workspace the peer has since replaced: approve the current one.
  deferSettlementApproval(newState, counterpartyEntityId, workspaceHash);
  return noteOnly(newState, `⚖️ Settlement approval accepted; waiting for prior Account work`);
};

/**
 * settle_execute: Recompile from ops (guard 4), assert match, submit to jBatch
 */
const assertCompiledSettlementDiffs = (
  { compiledDiffs: cached }: SettlementWorkspace,
  diffs: readonly SettlementDiff[],
): void => {
  if (!cached) return;
  if (diffs.length !== cached.length) {
    throw new Error(`Recompiled diffs length mismatch: ${diffs.length} vs ${cached.length}`);
  }
  for (const [index, next] of diffs.entries()) {
    const previous = cached[index];
    if (
      next.tokenId !== previous?.tokenId ||
      next.leftDiff !== previous.leftDiff ||
      next.rightDiff !== previous.rightDiff ||
      next.collateralDiff !== previous.collateralDiff ||
      next.ondeltaDiff !== previous.ondeltaDiff
    ) {
      throw new Error(`Recompiled diff mismatch at index ${index}`);
    }
  }
};

const hasQueuedSettlementOp = (
  jBatchState: EntityState['jBatchState'],
  selfEntityId: string,
  counterpartyEntityId: string,
  signedNonce: number,
): boolean => {
  if (!jBatchState) return false;
  const self = selfEntityId.toLowerCase();
  const peer = counterpartyEntityId.toLowerCase();
  const batches = [
    jBatchState.batch,
    ...(jBatchState.sentBatch ? [jBatchState.sentBatch.batch] : []),
    ...(jBatchState.recoveryBatches ?? []),
  ];
  return batches.some(batch =>
    batch.settlements.some(op => {
      if (op.nonce !== signedNonce) return false;
      const left = op.leftEntity.toLowerCase();
      const right = op.rightEntity.toLowerCase();
      return (left === self && right === peer) || (left === peer && right === self);
    })
    || batch.collateralToReserve.some(op =>
      op.nonce === signedNonce && op.counterparty.toLowerCase() === peer,
    ),
  );
};

const prepareSettlementExecution = (
  env: EntityRuntimeContext,
  entityState: EntityState,
  account: AccountReplica,
  workspace: SettlementWorkspace,
  allowSubmitted = false,
) => {
  const compiled = compileOps(workspace.ops, workspace.lastModifiedByLeft);
  const { diffs, forgiveDebts } = compiled;
  assertCompiledSettlementDiffs(workspace, diffs);
  const signedNonce = workspace.nonceAtSign;
  if (signedNonce === undefined || !Number.isSafeInteger(signedNonce) || signedNonce < 1) {
    throw new Error(`SETTLEMENT_SIGNED_NONCE_MISSING:${String(signedNonce)}`);
  }
  if (!workspace.settlementHash) throw new Error('SETTLEMENT_SIGNED_HASH_MISSING');
  if (!entityState.config.jurisdiction?.entityRegistryAddress) throw new Error('SETTLEMENT_JURISDICTION_MISSING');
  const settlementHash = createSettlementHashWithNonce(
    account.state, diffs, forgiveDebts, settlementDomain(entityState), signedNonce,
  );
  if (settlementHash.toLowerCase() !== workspace.settlementHash.toLowerCase()) {
    throw new Error(`SETTLEMENT_SIGNED_HASH_MISMATCH:${workspace.settlementHash}:${settlementHash}`);
  }
  if (workspace.status !== 'ready_to_submit' && !(allowSubmitted && workspace.status === 'submitted')) {
    throw refuse('SETTLEMENT_HANKOS_INCOMPLETE', workspace.status);
  }
  const signedProof = workspace.postSettlementDisputeProof;
  if (signedProof?.nonce !== signedNonce + 1) {
    throw new Error(`POST_SETTLEMENT_PROOF_NONCE_MISMATCH:${String(signedProof?.nonce)}:${signedNonce + 1}`);
  }
  const postProof = buildPostSettlementDisputeProof(
    env, entityState, account, signedNonce, compiled, signedProof.proposerIsLeft,
  );
  if (!sameProofHashes(signedProof, postProof)) throw new Error('POST_SETTLEMENT_PROOF_HASH_MISMATCH');
  const { leftHanko, rightHanko } = signedProof;
  if (!leftHanko || !rightHanko) throw new Error('POST_SETTLEMENT_PROOF_HANKO_MISSING');
  assertSettlementHankosDecode(workspace);
  return { diffs, forgiveDebts, signedNonce, settlementHash, disputeHash: postProof.disputeHash, leftHanko, rightHanko };
};

type PreparedSettlementExecution = ReturnType<typeof prepareSettlementExecution>;

/**
 * Only this Runtime writes a signed workspace, so evidence that contradicts it is a local fault.
 * A missing signature is the one ordinary refusal. Rust `SettlementExecutionError`.
 */
const provenSettlementExecution = (
  ...args: Parameters<typeof prepareSettlementExecution>
): PreparedSettlementExecution => {
  try { return prepareSettlementExecution(...args); }
  catch (error) {
    if (error instanceof FailureDispositionError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw haltRuntimeFailure('SETTLEMENT_WORKSPACE_CORRUPTION', message, error);
  }
};

/**
 * Board authority for a settlement Hanko.
 *
 * `freshMovement` mirrors `Account.sol:894` (cooperative settlement) and
 * `Account.sol:790` (C2R): a cooperative settlement creates new financial
 * state, so only the counterparty's *current* board may authorize it. Accepting
 * a rotated-out board off-chain would commit a bilateral state that
 * `verifyCurrentHankoSignature` then rejects on-chain, leaving the off-chain
 * channel ahead of settled truth.
 *
 * `historicalEvidence` is the post-settlement dispute proof. That is evidence
 * about a state the previous board legitimately signed, and `Account.sol:1063`
 * accepts it for the full grace window, so the runtime must too.
 */
type SettlementHankoAuthority = 'freshMovement' | 'historicalEvidence';

/**
 * Every Hanko was verified when the workspace accepted it. A board rotation
 * since then retires it (the chain would reject the batch). The hub scheduler
 * re-emits settle_execute every tick for a ready workspace, so a retired Hanko
 * is a log, never a committed message per tick and never a halt.
 */
const areSettlementExecutionHankosCurrent = (
  env: EntityRuntimeContext,
  entityState: EntityState,
  { state: { leftEntity, rightEntity } }: AccountReplica,
  counterpartyEntityId: string,
  counterpartyHanko: string,
  { settlementHash, disputeHash, leftHanko, rightHanko }: PreparedSettlementExecution,
): boolean => {
  const hankos: [string, SettlementHankoAuthority, string, string, string][] = [
    ['SETTLEMENT_NONEXECUTOR', 'freshMovement', counterpartyEntityId, counterpartyHanko, settlementHash],
    ['POST_SETTLEMENT_LEFT', 'historicalEvidence', leftEntity, leftHanko, disputeHash],
    ['POST_SETTLEMENT_RIGHT', 'historicalEvidence', rightEntity, rightHanko, disputeHash],
  ];
  const retired = hankos.find(([, authority, signer, hanko, hash]) => {
    const boardHash = resolveObserverCertifiedBoardHash(entityState, getCertifiedBoardNodeStore(env), signer);
    const allowPreviousBoard = authority === 'historicalEvidence';
    const { valid, entityId } = verifyHankoForHashSync(hanko, hash, signer, env, {
      ...(boardHash ? { registeredBoardHash: boardHash } : {}),
      allowPreviousBoard,
      observerState: entityState,
    });
    return !valid || entityId?.toLowerCase() !== signer.toLowerCase();
  });
  if (retired) settleLog.warn('execute.skip_hanko_not_current', {
    counterparty: shortId(counterpartyEntityId), error: `${retired[0]}_HANKO_INVALID`,
  });
  return !retired;
};

const isOnlyPendingMatchingSubmit = (
  account: AccountReplica,
  { revision }: SettlementWorkspace,
  workspaceHash: string,
): boolean => {
  const waiting = uncommittedAccountTxs(account).filter(tx => tx.type === 'settle_transition');
  return waiting.length > 0 && waiting.every(({ data }) =>
    data.kind === 'submit' && data.revision === revision && data.workspaceHash === workspaceHash);
};

export const handleSettleExecute: EntityTxHandler<'settle_execute'> = (newState, { data }, env) => {
  const { counterpartyEntityId, disableC2RShortcut = false } = data;
  const skipped = (reason: string) => {
    settleLog.warn('execute.skip', { counterparty: shortId(counterpartyEntityId), reason });
    return { ...noteOnly(newState, `⏭️ settle_execute skipped: ${reason}`), settlementQueued: false };
  };
  const account = newState.accounts.get(counterpartyEntityId);
  if (!account) return skipped(`no account with ${counterpartyEntityId.slice(-4)}`);
  if (account.status !== 'active') return skipped(`account is ${account.status}`);
  const committed = committedWorkspace(account);
  if (!committed) return skipped(`no workspace with ${counterpartyEntityId.slice(-4)}`);

  const { workspace, workspaceHash } = committed;
  const { iAmLeft } = getAccountPerspective(account.state, newState.entityId);
  const pendingSubmit = isOnlyPendingMatchingSubmit(account, workspace, workspaceHash);
  const queuedAlready = typeof workspace.nonceAtSign === 'number'
    && hasQueuedSettlementOp(newState.jBatchState, newState.entityId, counterpartyEntityId, workspace.nonceAtSign);
  // Reject pending transitions whenever the executor is not resolving its own matching submit.
  if (!(pendingSubmit && workspace.executorIsLeft === iAmLeft)) assertNoPendingSettlementTransition(account);
  if (typeof workspace.nonceAtSign === 'number' && lastSettledNonce(account) >= workspace.nonceAtSign) {
    return skipped('settlement already settled on-chain');
  }
  const alreadySubmitted = workspace.status === 'submitted' || pendingSubmit;
  if (alreadySubmitted && queuedAlready) return skipped('settlement already submitted');
  if (workspace.executorIsLeft !== iAmLeft) {
    throw refuse('SETTLEMENT_EXECUTOR_MISMATCH', `expected=${workspace.executorIsLeft ? 'left' : 'right'}`);
  }
  const counterpartyHanko = hankoOfSide(workspace, !iAmLeft);
  if (counterpartyHanko === undefined) return skipped('missing counterparty signature');
  const prepared = provenSettlementExecution(env, newState, account, workspace, alreadySubmitted);
  if (!areSettlementExecutionHankosCurrent(env, newState, account, counterpartyEntityId, counterpartyHanko, prepared)) {
    return { newState, outputs: [], accountTxs: [], settlementQueued: false };
  }
  newState.jBatchState ??= initJBatch();
  // A nonce-bound settlement cannot wait behind another on-chain batch:
  // finalizing that batch can invalidate every signature prepared here.
  if (newState.jBatchState.sentBatch) return skipped('jBatch sentBatch pending');
  const { leftEntity, rightEntity } = account.state;
  batchAddSettlement(
    newState.jBatchState,
    leftEntity,
    rightEntity,
    prepared.diffs,
    prepared.forgiveDebts,
    counterpartyHanko,
    prepared.signedNonce,
    newState.entityId,
    disableC2RShortcut,
  );
  const queued = `(${prepared.diffs.length} diffs) - use j_broadcast to commit`;
  return {
    ...(alreadySubmitted
      ? noteOnly(newState, `✅ Settlement re-queued ${queued}`)
      : queueTransition(newState, counterpartyEntityId, { kind: 'submit', revision: workspace.revision, workspaceHash },
        `✅ Settlement submission queued ${queued}`)),
    settlementQueued: true,
  };
};

/**
 * settle_reject: Queue an exact workspace clear without executing
 */
export const handleSettleReject: EntityTxHandler<'settle_reject'> = (newState, { data }) => {
  const { counterpartyEntityId, reason } = data;
  const account = requireAccount(newState, counterpartyEntityId);
  const committed = committedWorkspace(account);
  if (!committed) return { newState, outputs: [] };
  const { workspace, workspaceHash } = committed;
  assertNoPendingSettlementTransition(account);
  if (hasSettlementEvidence(workspace)) throw refuse('SETTLEMENT_REJECT_SIGNED_FORBIDDEN');
  return queueTransition(newState, counterpartyEntityId, { kind: 'clear', revision: workspace.revision, workspaceHash },
    `❌ Settlement clear queued${reason ? `: ${reason}` : ''}`);
};

/**
 * An automatic counterparty approval is derived only after the upsert Account
 * frame commits. Before that point the workspace is merely local mempool intent
 * and must not be signed or used as canonical settlement state.
 */
export const processCommittedSettlementTransitionFollowup = (
  account: AccountReplica,
  accountTx: AccountTx,
  committedFrame: AccountFrame,
  proposerIsLeft: boolean,
  counterpartyEntityId: string,
  entityState: EntityState,
  env: EntityRuntimeContext,
): void => {
  if (
    accountTx.type !== 'settle_transition' ||
    (accountTx.data.kind !== 'upsert' && accountTx.data.kind !== 'hanko')
  ) return;
  const transitionIndex = committedFrame.accountTxs.indexOf(accountTx);
  if (transitionIndex < 0) throw new Error('SETTLEMENT_COMMITTED_TX_NOT_IN_FRAME');
  const hasLaterTransition = committedFrame.accountTxs
    .slice(transitionIndex + 1)
    .some((tx) => tx.type === 'settle_transition');
  // Account transactions apply sequentially. A single valid frame may replace
  // a workspace more than once; only its final transition describes committed
  // post-state and may trigger a signature. Signing an earlier upsert against
  // final post-state would either fail the Entity frame or authorize stale ops.
  if (hasLaterTransition) return;
  const workspace = account.state.settlementWorkspace;
  if (!workspace) throw new Error('SETTLEMENT_COMMITTED_WORKSPACE_MISSING');
  const workspaceHash = assertCanonicalSettlementWorkspace(account.state, workspace);
  if (workspace.revision !== accountTx.data.revision) {
    throw new Error(`SETTLEMENT_COMMITTED_VERSION_MISMATCH:${workspace.revision}:${accountTx.data.revision}`);
  }
  const { iAmLeft } = getAccountPerspective(account.state, entityState.entityId);
  const staged = env.accountAuthorityEntityStage?.stagedAccountTxs(counterpartyEntityId) ?? [];
  if (hasPendingSettlementTransition(account, staged)) return;
  if (settlementSideHasSigned(workspace, iAmLeft)) return;
  // Our own proof already approved this exact frozen workspace; the executor's
  // proof is what the settlement Hanko was still waiting for.
  const releaseDue = Boolean(hankoOfSide(workspace.postSettlementDisputeProof, iAmLeft));
  if (!releaseDue && proposerIsLeft === iAmLeft) return;

  // A side may attach its Hanko automatically only when the exact ops are locally safe, or
  // when that side authored the already-committed workspace body. Forgiveness
  // therefore always waits for one explicit counterparty approval.
  const locallyAuthored = workspace.lastModifiedByLeft === iAmLeft;
  if (!releaseDue && !locallyAuthored && !canAutoApproveWorkspace(workspace, iAmLeft, account)) return;

  // The peer may replace its workspace while our approval still waits for an
  // idle Account. The older hash names a workspace that no longer exists, so
  // the newest committed workspace takes its slot; throwing here halted the
  // Runtime after the peer's frame had committed. Parity: Rust
  // apply_committed_settlement_followup (entity-kernel local_financial).
  deferSettlementApproval(entityState, counterpartyEntityId, workspaceHash);
  };

/**
 * Check if workspace ops are safe to auto-approve (compiles then checks)
 */
export function canAutoApproveWorkspace(
  workspace: SettlementWorkspace,
  iAmLeft: boolean,
  account: AccountReplica,
): boolean {
  // Forgiveness and rawDiff are explicit bilateral escape hatches. In
  // particular, rawDiff can move collateral ownership through ondelta while
  // leaving total collateral and reserves unchanged; no generic safety
  // predicate may turn that proposal into the counterparty's signature.
  if (workspace.ops.some((op) => op.type === 'forgive' || op.type === 'rawDiff')) return false;
  const { diffs } = compileOps(workspace.ops, workspace.lastModifiedByLeft);
  if (!diffs.every(diff => userAutoApprove(diff, iAmLeft))) return false;
  // Project settlement diffs against committed bilateral state: never auto-sign
  // away local collateral or expand unsecured peer credit — neither today nor
  // if the peer's already-committed outbound obligations (HTLC allowances,
  // non-workspace holds, and lending claims owed to us) settle against us.
  const projected = projectSettlementDeltaOverrides(account, diffs, []);
  return diffs.every((diff) => {
    const beforeDelta = account.state.deltas.get(diff.tokenId) ?? createSettlementDeltaValue(account, diff.tokenId);
    const afterDelta = projected.get(diff.tokenId);
    if (!afterDelta) return false;
    const before = deriveDelta(beforeDelta, iAmLeft);
    const after = deriveDelta(afterDelta, iAmLeft);
    if (after.outCollateral < before.outCollateral || after.outPeerCredit > before.outPeerCredit) {
      return false;
    }
    const peerBefore = deriveDelta(beforeDelta, !iAmLeft);
    const peerNonWorkspaceHold = deriveDelta(afterDelta, !iAmLeft).outTotalHold;
    let peerSubcontractObligation = 0n;
    for (const claim of account.state.subcontracts?.values() ?? []) {
      if ('kind' in claim) {
        if (claim.tokenId === diff.tokenId && claim.creditorIsLeft === iAmLeft) {
          peerSubcontractObligation += lendingMaximumAmount(claim);
        }
      }
    }
    let peerSwapWantObligation = 0n;
    for (const offer of account.state.swapOffers.values()) {
      if (offer.makerIsLeft === iAmLeft && offer.wantTokenId === diff.tokenId) {
        peerSwapWantObligation += offer.wantAmount;
      }
    }
    const obligationsToUs =
      peerBefore.outAllowance +
      peerNonWorkspaceHold +
      peerSubcontractObligation +
      peerSwapWantObligation;
    if (obligationsToUs <= 0n) return true;
    // Check all piecewise breakpoints of deriveDelta in (0, obligationsToUs] so an
    // untaken resting swapOffer want can never mask an unsafe intermediate shift.
    const dBefore = beforeDelta.ondelta + beforeDelta.offdelta;
    const dAfter = afterDelta.ondelta + afterDelta.offdelta;
    const breakpoints = new Set<bigint>([obligationsToUs]);
    const dir = iAmLeft ? 1n : -1n;
    for (const target of [
      -dBefore,
      beforeDelta.collateral - dBefore,
      -dAfter,
      afterDelta.collateral - dAfter,
    ]) {
      const s = target * dir;
      if (s > 0n && s < obligationsToUs) breakpoints.add(s);
    }
    for (const s of breakpoints) {
      const shift = deriveTransferOffdeltaChange(!iAmLeft, s);
      const beforeObligated = deriveDelta(beforeDelta, iAmLeft, shift);
      const afterObligated = deriveDelta(afterDelta, iAmLeft, shift);
      if (
        afterObligated.outCollateral < beforeObligated.outCollateral ||
        afterObligated.outPeerCredit > beforeObligated.outPeerCredit
      ) {
        return false;
      }
    }
    return true;
  });
}
