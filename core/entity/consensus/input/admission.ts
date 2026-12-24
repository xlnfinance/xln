import { haltRuntimeFailure } from "../../../protocol/errors/failure-taxonomy";

import { shortId } from '../../../support/logger';
import { nodeProcess } from '../../../support/process/runtime-process';
import type { EntityTx } from '../../../types/entity-tx';
import { hashSelfContinuationTx, isEntityProtocolTx, isSelfRuntimeContinuationOutput } from '../../auth/authorization';
import { prepareLocallyAuthoredEntityTxs } from '../../command';
import { appendDefaultProposerCrossJMaterializations } from '../../transition/cross-j-proposer-materialization';
import { commandRefusedEvents } from '../../tx/processing/command-refusal';
import { assertLocalJRebroadcastAllowed } from '../../tx/handlers/j-batch/j-rebroadcast';
import { EntityCommandRejectionError } from '../../tx/processing/invariant-errors';
import { prioritizeScheduledWakeTransactions } from './merge';
import type { EntityReplica } from '../../types';
import type { ApplyEntityInputContext } from './types';
import {
  getEntityQuorumSafetyWarning,
  getReplicaProposalLeader,
  hasEntityLeaderWork,
  isReplicaProposalLeader,
} from '../leader';
import { entityLog } from '../entity-log';
import { getNextAuthority } from '../authority/board-activation';
import { AccountInputReplayIndex } from './account-replays';
import { RecencyMemo } from '../../../support/collections/recency-memo';

type MempoolIndex = Readonly<{
  length: number;
  fingerprints: AccountInputReplayIndex;
}>;

// Bounded identity memo for immutable EntityReplica.mempool snapshots.
// Ownership of the index transfers on append (old key deleted before mutating),
// so repeated calls on the same snapshot stay pure while steady Hub ingress
// drops from O(N^2) index rebuilds to O(1) per admitted tx.
const mempoolIndexMemo = new RecencyMemo<readonly EntityTx[], MempoolIndex>(1_024);

const takeAccountInputIndex = (mempool: readonly EntityTx[]): AccountInputReplayIndex => {
  const cached = mempoolIndexMemo.get(mempool);
  if (cached && cached.length === mempool.length) {
    mempoolIndexMemo.delete(mempool);
    return cached.fingerprints;
  }
  const fingerprints = new AccountInputReplayIndex();
  for (const tx of mempool) if (tx.type === 'accountInput') fingerprints.admit(tx);
  return fingerprints;
};

export type EntityTransactionAdmission = {
  localCanPropose: boolean;
  trustedLocalEntityTxs: EntityTx[];
};

/**
 * A non-proposer may forward its retained mempool again while Entity consensus
 * is still certifying the frame. Exact Account inputs are transport retries,
 * not repeatable financial commands: their inner Account frame already owns
 * transaction multiplicity. Collapse only their complete wire fingerprint;
 * every other Entity transaction keeps its original order and multiplicity.
 * No committed-history set belongs here: a retry after commit must reach the
 * Account duplicate path so it can regenerate a peer ACK lost in transport.
 */
export const appendEntityMempoolTransactions = (
  mempool: readonly EntityTx[],
  admitted: readonly EntityTx[],
): EntityTx[] => {
  if (admitted.length === 0) return [...mempool];
  if (mempool.length === 0 && admitted.length === 1) return [...admitted];
  if (!admitted.some(tx => tx.type === 'accountInput')) {
    const appended = [...mempool, ...admitted];
    const cached = mempoolIndexMemo.get(mempool);
    if (cached && cached.length === mempool.length) {
      mempoolIndexMemo.delete(mempool);
      mempoolIndexMemo.set(appended, {
        length: appended.length,
        fingerprints: cached.fingerprints,
      });
    }
    return appended;
  }
  const seen = takeAccountInputIndex(mempool);
  const appended = [...mempool];
  for (const tx of admitted) {
    if (tx.type !== 'accountInput') {
      appended.push(tx);
      continue;
    }
    if (seen.admit(tx)) appended.push(tx);
  }
  mempoolIndexMemo.set(appended, { length: appended.length, fingerprints: seen });
  return appended;
};

/** What a person asked for on this device and the seat has not signed yet. Every other author sends signed commands. */
const waitsForSignature = (tx: EntityTx): boolean => !isEntityProtocolTx(tx);

/** A held seat that may have forgotten its votes may have forgotten its commands too, so it does not know the next number. */
const mayMissOwnCommands = ({ memberSync }: EntityReplica): boolean => memberSync !== undefined && !memberSync.knowsOwnVotes;

/**
 * A command with a used number does nothing. So on such a seat a request passes the checks of every command now, but its
 * signature is not kept: `signWaitingCommands` makes the one that counts when the hold ends.
 */
const queueUnsigned = ({ env, workingReplica }: ApplyEntityInputContext, admitted: readonly EntityTx[]): void => {
  const { mempool, signerId, state } = workingReplica;
  const commands = prepareLocallyAuthoredEntityTxs(env, state, signerId, admitted.filter(waitsForSignature));
  workingReplica.mempool = appendEntityMempoolTransactions(mempool, [
    ...admitted.filter(tx => !waitsForSignature(tx)),
    ...commands.flatMap(command => command.type === 'entityCommand' ? command.data.txs : [command]),
  ]);
};

/** Now the state shows every command of this seat. Each request is a command of its own: a refused one takes no other with it. */
export const signWaitingCommands = (context: ApplyEntityInputContext): void => {
  const { candidateEffects, env, workingReplica } = context;
  const { entityId, mempool, signerId, state } = workingReplica;
  const waiting = mempool.filter(waitsForSignature);
  if (waiting.length === 0) return;
  workingReplica.mempool = waiting.reduce<EntityTx[]>((queue, tx) => {
    try {
      return prepareLocallyAuthoredEntityTxs(env, state, signerId, [...queue, tx]);
    } catch (error) {
      // The seat has lost its place on the board since the request.
      if (!(error instanceof EntityCommandRejectionError)) throw error;
      candidateEffects.push(...commandRefusedEvents(entityId, tx, error.rejection));
      return queue;
    }
  }, mempool.filter(tx => !waitsForSignature(tx)));
  const { replica: authorityReplica } = getNextAuthority(env, workingReplica);
  forwardValidatorMempool(context, isReplicaProposalLeader(authorityReplica), authorityReplica);
};

const addAdmittedTransactions = (
  context: ApplyEntityInputContext,
  admitted: EntityTx[],
  supplied: EntityTx[],
  localCanPropose: boolean,
  trustedLocalCrossJurisdiction: boolean,
): EntityTx[] => {
  const { env, workingReplica } = context;
  const deduped = appendEntityMempoolTransactions([], admitted);
  if (deduped.length === 0) return [];
  const wasIdle =
    workingReplica.mempool.length === 0 &&
    !workingReplica.proposal &&
    !workingReplica.lockedFrame &&
    !hasEntityLeaderWork(workingReplica);
  if (!localCanPropose && (workingReplica.lastConsensusProgressAt === undefined || wasIdle)) {
    workingReplica.lastConsensusProgressAt = env.state.timestamp;
  }
  const voteCount = supplied.filter(tx => tx.type === 'vote').length;
  if (voteCount > 0) {
    entityLog.debug('vote.mempool', {
      signer: shortId(workingReplica.signerId),
      count: voteCount,
    });
  }
  if (trustedLocalCrossJurisdiction) {
    if (!localCanPropose) {
      throw haltRuntimeFailure("CROSS_J_LOCAL_COMMAND_PROPOSER_REQUIRED", `CROSS_J_LOCAL_COMMAND_PROPOSER_REQUIRED:` +
          `${workingReplica.entityId}:${workingReplica.signerId}`);
    }
    return prepareLocallyAuthoredEntityTxs(
      env,
      workingReplica.state,
      workingReplica.signerId,
      deduped,
    );
  }
  if (deduped.every(tx => tx.type === 'accountInput')) {
    // AccountInput is already authenticated/decoded at the Entity boundary and
    // is forbidden inside an EntityCommand. Old mempool entries were prepared
    // when first admitted; re-running the whole growing prefix through command
    // canonicalization made Hub ingress quadratic. Append the exact new
    // protocol delta and preserve FIFO order.
    workingReplica.mempool = appendEntityMempoolTransactions(
      workingReplica.mempool,
      deduped,
    );
    return [];
  }
  if (mayMissOwnCommands(workingReplica)) {
    queueUnsigned(context, deduped);
    return [];
  }
  workingReplica.mempool = prioritizeScheduledWakeTransactions(
    prepareLocallyAuthoredEntityTxs(
      env,
      workingReplica.state,
      workingReplica.signerId,
      appendEntityMempoolTransactions(workingReplica.mempool, deduped),
    ),
  );
  return [];
};

/**
 * The Entity's next work in the queue of a seat may be done already: a seat that took the full state from another one
 * did not run the frames between. Only what the state still counts stays. When a board change removed the seat that
 * committed the work, this seat answers for it.
 */
const keepOpenNextWork = ({ workingReplica }: ApplyEntityInputContext): void => {
  const { mempool, signerId, state } = workingReplica;
  const board = new Set(state.config.validators.map(validator => validator.toLowerCase()));
  let open = new Map(state.pendingSelfContinuations);
  workingReplica.mempool = mempool.flatMap((tx): EntityTx[] => {
    if (tx.type !== 'runtimeOutput') return [tx];
    const { sourceEntityId, sourceSignerId, targetEntityId, entityTxs } = tx.data;
    if (!isSelfRuntimeContinuationOutput(sourceEntityId, targetEntityId, entityTxs)) return [tx];
    const left = new Map(open);
    for (const hash of entityTxs.map(hashSelfContinuationTx)) {
      const count = left.get(hash) ?? 0;
      if (count === 0) return [];
      left.set(hash, count - 1);
    }
    open = left;
    return [board.has(sourceSignerId) ? tx : { ...tx, data: { ...tx.data, sourceSignerId: signerId.toLowerCase() } }];
  });
};

const isSiblingDisputeRequest = (tx: EntityTx): tx is Extract<EntityTx, { type: 'runtimeOutput' }> =>
  tx.type === 'runtimeOutput' && tx.data.entityTxs.every(({ type }) => type === 'crossJurisdictionForceSiblingDispute');

/**
 * The wallet beside this seat asks the company to dispute its half of a swap. No other device knows that wallet, and
 * only a signature travels, so the seat signs the request, and it goes on like any other command of a director.
 * Each one is a command of its own: a refused one takes no other with it.
 */
const signSiblingDisputeRequests = ({ env, workingReplica }: ApplyEntityInputContext): void => {
  const { mempool, signerId, state } = workingReplica;
  workingReplica.mempool = mempool.filter(isSiblingDisputeRequest).flatMap(request => request.data.entityTxs).reduce<EntityTx[]>(
    (queue, tx) => prepareLocallyAuthoredEntityTxs(env, state, signerId, [...queue, tx]),
    mempool.filter(tx => !isSiblingDisputeRequest(tx)),
  );
};

const forwardValidatorMempool = (
  context: ApplyEntityInputContext,
  localCanPropose: boolean,
  authorityReplica: typeof context.workingReplica,
): void => {
  if (localCanPropose) return;
  const { entityInput, entityOutbox, workingReplica } = context;
  // A Runtime takes a raw output from nobody but itself. The Entity's next work is in the queue of every seat.
  // A J range that this seat certified as the leader proves nothing for another one, which certifies its own.
  const entityTxs = workingReplica.mempool
    .filter(tx => tx.type !== 'runtimeOutput' && tx.type !== 'j_event' && !waitsForSignature(tx));
  if (entityTxs.length === 0) return;
  const proposerId = getReplicaProposalLeader(authorityReplica).activeValidatorId;
  if (!proposerId) {
    throw new Error(
      `ENTITY_CONSENSUS_FATAL_PROPOSER_MISSING:` +
        workingReplica.state.config.validators.join(','),
    );
  }
  entityOutbox.push({
    entityId: entityInput.entityId,
    signerId: proposerId,
    entityTxs,
  });
  entityLog.debug('mempool.forwarded_to_proposer', {
    txs: entityTxs.length,
    proposer: shortId(proposerId),
  });
};

export const admitEntityTransactions = async (
  context: ApplyEntityInputContext,
  trustedLocalCrossJurisdiction: boolean,
  accountWorkOnly = false,
): Promise<EntityTransactionAdmission> => {
  const { env, entityInput, workingReplica } = context;
  const supplied = entityInput.entityTxs ?? [];
  const { replica: authorityReplica, activationHeight, stalled } = getNextAuthority(env, workingReplica);
  const warning = getEntityQuorumSafetyWarning(authorityReplica.state.config);
  if (warning && workingReplica.state.height === 0) {
    entityLog.warn('board.quorum_safety', { warning });
  }
  const localCanPropose = isReplicaProposalLeader(authorityReplica);
  workingReplica.isProposer = localCanPropose;
  if (
    localCanPropose &&
    entityInput.entityTxs?.some(tx => tx.type === 'j_rebroadcast')
  ) {
    assertLocalJRebroadcastAllowed(workingReplica);
  }

  const admitted = accountWorkOnly
    ? []
    : appendDefaultProposerCrossJMaterializations(
        env,
        workingReplica,
        supplied,
      );
  if (nodeProcess?.env?.['XLN_STORAGE_DEBUG_REPLICA_META'] === '1') {
    entityLog.info('replica_meta.admission_debug', {
      entityId: workingReplica.entityId,
      entityHeight: workingReplica.state.height,
      runtimeHeight: env.state.height,
      supplied: supplied.map(tx => tx.type),
      admitted: admitted.map(tx => tx.type),
      mempoolBefore: workingReplica.mempool.map(tx => tx.type),
    });
  }
  const trustedLocalEntityTxs = addAdmittedTransactions(
    context,
    admitted,
    supplied,
    localCanPropose,
    trustedLocalCrossJurisdiction,
  );
  if (admitted.length > 0) {
    entityLog.debug('mempool.added', {
      added: admitted.length,
      external: workingReplica.mempool.length,
      localRuntime: trustedLocalEntityTxs.length,
    });
  }
  if (!accountWorkOnly) {
    const { config: { validators } } = workingReplica.state;
    if (validators.length > 1 && workingReplica.mempool.some(tx => tx.type === 'runtimeOutput')) {
      keepOpenNextWork(context);
      // A signature for the board that is on its way out would end with it, so a request waits for the new one.
      const onBoard = validators.some(validator => validator.toLowerCase() === workingReplica.signerId.toLowerCase());
      if (onBoard && !stalled && activationHeight === null && !mayMissOwnCommands(workingReplica)) {
        signSiblingDisputeRequests(context);
      }
    }
    forwardValidatorMempool(context, localCanPropose, authorityReplica);
  }
  return { localCanPropose, trustedLocalEntityTxs };
};
