import { haltRuntimeFailure } from "../../../protocol/errors/failure-taxonomy";

import {
  buildCertifiedJPrefixTx,
  buildJPrefixCertificate,
  entityRequiresJPrefixCertificate,
  hasPendingLocalJEvent,
  isFrozenBaseJPrefixRollAuthorized,
} from '../../../jurisdiction/machine/history/j-prefix-consensus';
import { nodeProcess } from '../../../support/process/runtime-process';
import type { EntityReplica } from '../../types';
import type { EntityRuntimeContext } from '../../runtime-context';
import type { EntityTx } from '../../../types/entity-tx';
import { getJAnchorLocalRefusal } from '../../tx/j-anchor/j-anchor-finality';
import { hasProposableAccount } from '../account/work-index';
import { prioritizeScheduledWakeTransactions } from '../input/merge';
import { getReplicaProposalLeader } from '../leader';
import { entityLog } from '../entity-log';
import { isSingleSignerEntity } from '../replica-validation';
import { selectProposableEntityTxs } from './policy';
import {
  getBoardHandoverFrameConfig,
  getPendingBoardHandoverConfig,
  withBoardAuthority,
} from '../authority/board-handover';
import { isCertifiedPrefixBeyondLocalHistory, projectCommittedJPrefixRound } from '../j-prefix/prefix-round';

export type EntityProposalSelection = {
  accountWorkOnly: boolean;
  hasProposableAccountMempool: boolean;
  isSingleSigner: boolean;
  proposalJPrefixCertificate: ReturnType<typeof buildJPrefixCertificate>;
  proposalSelection: Awaited<ReturnType<typeof selectProposableEntityTxs>>;
  proposalTxs: EntityTx[];
  requiredTxPrefixCount?: number;
  shouldRollFrozenBaseJPrefixRound: boolean;
};

export type EntityProposalSelectionOptions = {
  localCanPropose: boolean;
  trustedLocalCrossJurisdiction: boolean;
  trustedLocalEntityTxs: EntityTx[];
  accountWorkOnly: boolean;
  /** Runtime-authenticated atomic AccountInput that this staged frame must evaluate. */
  requiredEntityTx?: EntityTx;
  checkpoint(label: string): void;
};

const addCertifiedJRange = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  authorityReplica: EntityReplica,
  trustedLocalCrossJurisdiction: boolean,
  certificate: NonNullable<ReturnType<typeof buildJPrefixCertificate>>,
): Extract<EntityTx, { type: 'j_event' }> | null => {
  if (!replica.jPrefixRound) return null;
  replica.jPrefixRound.certificate = certificate;
  if (certificate.selected.scannedThroughHeight <= replica.state.lastFinalizedJHeight) {
    return null;
  }
  const certifiedRange = buildCertifiedJPrefixTx(
    env,
    authorityReplica,
    certificate,
    getReplicaProposalLeader(authorityReplica).activeValidatorId,
  );
  if (!trustedLocalCrossJurisdiction) {
    replica.mempool = prioritizeScheduledWakeTransactions([
      certifiedRange,
      ...replica.mempool.filter(tx => tx.type !== 'j_event'),
    ]);
  }
  return certifiedRange;
};

const logReplicaMetaSelection = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  proposalTxs: readonly EntityTx[],
  requiredTxIndex: number,
  reason: string | undefined,
): void => {
  if (nodeProcess?.env?.['XLN_STORAGE_DEBUG_REPLICA_META'] !== '1') return;
  entityLog.info('replica_meta.selection_debug', {
    entityId: replica.entityId,
    entityHeight: replica.state.height,
    runtimeHeight: env.state.height,
    mempool: replica.mempool.map(tx => tx.type),
    selected: proposalTxs.map(tx => tx.type),
    requiredTxPrefixCount: requiredTxIndex >= 0 ? requiredTxIndex + 1 : 0,
    reason: reason ?? null,
  });
};

const dropLocallyRefusedJAnchors = (replica: EntityReplica): void => {
  if (!replica.mempool.some(tx => tx.type === 'j_anchor')) return;
  const refusal = getJAnchorLocalRefusal(replica.state);
  if (!refusal) return;
  replica.mempool = replica.mempool.filter(tx => tx.type !== 'j_anchor');
  entityLog.warn('proposal.j_anchor_refused', { entityId: replica.entityId, reason: refusal });
};

const resolveFinalProposalJPrefix = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  pendingConfig: ReturnType<typeof getPendingBoardHandoverConfig>,
  proposalTxs: EntityTx[],
  proposalJPrefixCertificate: ReturnType<typeof buildJPrefixCertificate>,
): {
  handoverSelected: boolean;
  blockedByJPrefix: boolean;
  proposalTxs: EntityTx[];
  proposalJPrefixCertificate: ReturnType<typeof buildJPrefixCertificate>;
  shouldRollFrozenBaseJPrefixRound: boolean;
} => {
  const handoverSelected = Boolean(pendingConfig && getBoardHandoverFrameConfig(env, replica.state, proposalTxs));
  const finalJPrefixCertificate = !pendingConfig || handoverSelected
    ? proposalJPrefixCertificate
    : replica.jPrefixRound
      ? buildJPrefixCertificate(
          replica.state,
          projectCommittedJPrefixRound(replica.jPrefixRound, replica.state)?.attestations ?? new Map(),
        )
      : null;
  const shouldRoll = isFrozenBaseJPrefixRollAuthorized(replica, finalJPrefixCertificate);
  // The transactions carry the range that both boards certified. The current board alone may certify
  // another one, and a frame whose range and certificate differ halts the Runtime.
  const carriedThroughHeight = proposalTxs.find(tx => tx.type === 'j_event')?.data.scannedThroughHeight
    ?? replica.state.lastFinalizedJHeight;
  const blocked = Boolean(pendingConfig && !handoverSelected && !shouldRoll && (finalJPrefixCertificate
    ? finalJPrefixCertificate.selected.scannedThroughHeight !== carriedThroughHeight
    : entityRequiresJPrefixCertificate(replica.state)));
  return {
    handoverSelected,
    blockedByJPrefix: blocked,
    proposalTxs: blocked || shouldRoll ? [] : proposalTxs,
    proposalJPrefixCertificate: finalJPrefixCertificate,
    shouldRollFrozenBaseJPrefixRound: shouldRoll,
  };
};

const assertProposalSelectionInvariants = (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  proposalTxs: readonly EntityTx[],
  trustedProposalTxs: readonly EntityTx[],
  proposalSelectionReason: string | undefined,
  options: EntityProposalSelectionOptions,
): number => {
  const requiredTxIndex = options.requiredEntityTx
    ? proposalTxs.indexOf(options.requiredEntityTx)
    : -1;
  if (options.requiredEntityTx && requiredTxIndex < 0) {
    throw haltRuntimeFailure(
      'RUNTIME_CROSS_J_ATOMIC_ACCOUNT_INPUT_NOT_SELECTED',
      `RUNTIME_CROSS_J_ATOMIC_ACCOUNT_INPUT_NOT_SELECTED:${replica.entityId}:` +
        `mempool=${replica.mempool.length}:selected=${proposalTxs.length}:` +
        `reason=${proposalSelectionReason ?? 'none'}`,
    );
  }
  logReplicaMetaSelection(env, replica, proposalTxs, requiredTxIndex, proposalSelectionReason);
  if (
    options.trustedLocalCrossJurisdiction &&
    proposalTxs.length !== trustedProposalTxs.length
  ) {
    throw haltRuntimeFailure(
      'CROSS_J_LOCAL_COMMAND_PARTIAL_FRAME_FORBIDDEN',
      `CROSS_J_LOCAL_COMMAND_PARTIAL_FRAME_FORBIDDEN:${replica.entityId}:` +
        `selected=${proposalTxs.length}:required=${trustedProposalTxs.length}`,
    );
  }
  if (proposalSelectionReason) {
    entityLog.debug('proposal.authority_gate', {
      reason: proposalSelectionReason,
      selected: proposalTxs.map(tx => tx.type),
      pending: replica.mempool.map(tx => tx.type),
    });
  }
  return requiredTxIndex;
};

export const selectEntityProposal = async (
  env: EntityRuntimeContext,
  replica: EntityReplica,
  options: EntityProposalSelectionOptions,
): Promise<EntityProposalSelection> => {
  // Account work never carries a handover, so the current board alone decides it.
  const pendingConfig = options.accountWorkOnly ? null : getPendingBoardHandoverConfig(replica.state, replica.mempool);
  const authorityReplica = pendingConfig
    ? { ...replica, state: withBoardAuthority(replica.state, pendingConfig) }
    : replica;
  const hasProposableAccountMempool = hasProposableAccount(env, replica.state);
  const quorumJPrefixCertificate =
    options.localCanPropose && replica.jPrefixRound
      ? buildJPrefixCertificate(authorityReplica.state, replica.jPrefixRound.attestations)
      : null;
  const awaitingLocalHistory = isCertifiedPrefixBeyondLocalHistory(replica, quorumJPrefixCertificate);
  const proposalJPrefixCertificate = awaitingLocalHistory ? null : quorumJPrefixCertificate;
  const certifiedJRange = proposalJPrefixCertificate
    ? addCertifiedJRange(
        env,
        replica,
        authorityReplica,
        options.trustedLocalCrossJurisdiction,
        proposalJPrefixCertificate,
      )
    : null;
  const jPrefixProposalBlocked =
    options.localCanPropose &&
    !proposalJPrefixCertificate &&
    (awaitingLocalHistory ||
      entityRequiresJPrefixCertificate(authorityReplica.state) ||
      hasPendingLocalJEvent(replica.state, replica.jHistory));
  if (options.localCanPropose) dropLocallyRefusedJAnchors(replica);
  const preliminaryRoll = isFrozenBaseJPrefixRollAuthorized(
    replica,
    proposalJPrefixCertificate,
  );
  const trustedProposalTxs = certifiedJRange
    ? [certifiedJRange, ...options.trustedLocalEntityTxs]
    : options.trustedLocalEntityTxs;
  // A frame must carry its certified J range, and an Account-only retry carries
  // no transactions. The Account wakes the next ordinary frame, which takes both.
  const accountWorkAwaitsJRange = options.accountWorkOnly && certifiedJRange !== null;
  const proposalSelection =
    options.localCanPropose && !jPrefixProposalBlocked && !accountWorkAwaitsJRange
      ? await selectProposableEntityTxs(
          env,
          replica.state,
          options.accountWorkOnly
            ? []
            : options.trustedLocalCrossJurisdiction
              ? trustedProposalTxs
              : replica.mempool,
        )
      : {
          txs: [],
          currentAuthorityReady: false,
          ...(jPrefixProposalBlocked ? { reason: 'J_PREFIX_QUORUM_REQUIRED' } : {}),
          ...(accountWorkAwaitsJRange ? { reason: 'J_PREFIX_RANGE_FIRST' } : {}),
        };
  options.checkpoint('selection');

  // A frozen-base roll may only open the next J-prefix round. Mixing ordinary
  // work into it would advance Entity state past an honest observed J event.
  const resolvedJPrefix = resolveFinalProposalJPrefix(
    env,
    replica,
    pendingConfig,
    preliminaryRoll ? [] : proposalSelection.txs,
    proposalJPrefixCertificate,
  );
  const proposalTxs = resolvedJPrefix.proposalTxs;
  const finalJPrefixCertificate = resolvedJPrefix.proposalJPrefixCertificate;
  const finalRoll = resolvedJPrefix.shouldRollFrozenBaseJPrefixRound;
  const effectiveSelection = resolvedJPrefix.blockedByJPrefix
    ? { ...proposalSelection, txs: [], currentAuthorityReady: false, reason: 'J_PREFIX_QUORUM_REQUIRED' }
    : proposalSelection;
  const requiredTxIndex = assertProposalSelectionInvariants(
    env,
    replica,
    proposalTxs,
    trustedProposalTxs,
    effectiveSelection.reason,
    options,
  );
  return {
    accountWorkOnly: options.accountWorkOnly,
    hasProposableAccountMempool,
    isSingleSigner: isSingleSignerEntity(resolvedJPrefix.handoverSelected ? authorityReplica.state : replica.state),
    proposalJPrefixCertificate: finalJPrefixCertificate,
    proposalSelection: effectiveSelection,
    proposalTxs,
    ...(requiredTxIndex >= 0
      ? { requiredTxPrefixCount: requiredTxIndex + 1 }
      : {}),
    shouldRollFrozenBaseJPrefixRound: finalRoll,
  };
};

/**
 * Internal Account-work is a causal retry, not a timer frame. If the sibling
 * cross-j registration is not committed yet, the isolated preview creates no
 * Account proposal and must be discarded without advancing Entity height or
 * writing an empty frame to WAL. A later committed sibling registration is the
 * only event allowed to trigger another attempt.
 */
export const shouldKeepPreparedEntityFrame = (
  selection: Pick<
    EntityProposalSelection,
    'accountWorkOnly' | 'proposalTxs' | 'shouldRollFrozenBaseJPrefixRound'
  >,
  accountsToProposeFramesCount: number,
): boolean =>
  !selection.accountWorkOnly ||
  selection.proposalTxs.length > 0 ||
  selection.shouldRollFrozenBaseJPrefixRound ||
  accountsToProposeFramesCount > 0;
